import { describe, expect, it } from "vitest";
import { drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import { createTestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { CatalogServices } from "../../../support/authoring-support/services";
import { itemProductsSql } from "../../product-measures/read-model/item-products.test-support";
import { useSeededCatalogDatabase } from "../../source-observations/tests/seeded-catalog-database";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}

const { blueprints, categories, dimensions, fields } = catalogSeedIds;
const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_catalog_operator", forAccountId: "acc_identity_system" },
} as EventStoreContext;
const text = (en: string) => ({ defaultLocale: "en", values: { en } });

(databaseBaseUrl ? describe : describe.skip)("a card or sticker of no trading card game (db)", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;

  useSeededCatalogDatabase(
    (prepare) => createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "catalog_collectible_cards", prepare),
    (fresh) => void ({ pool, services } = fresh),
  );

  async function send(itemId: string, command: object) {
    await services.items.commandHandler({ streamId: `catalog.item-${itemId}`, command: command as never, context });
  }

  async function make(itemId: string, languageCode: string, values: readonly (readonly [fieldId: string, unknown])[]) {
    const title = text("As the operator typed it");
    await send(itemId, { type: "CreateCatalogItem", itemId, languageCode, title, description: text("") });
    await send(itemId, { type: "AssignBlueprintToCatalogItem", blueprintId: blueprints.collectibleCard });
    for (const [fieldId, value] of values) await send(itemId, { type: "SetCatalogItemFieldValue", fieldId, value });
    await send(itemId, { type: "AssignCatalogItemToCategory", categoryId: categories.collectibleCards });
    await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
  }

  it.each([
    [
      "a sticker",
      "en",
      [
        [fields.cardName, text("Pikachu")],
        [fields.cardNumber, "25"],
        [fields.publisher, "Merlin"],
        [fields.setName, text("Pok\u00e9mon Stickers")],
        [fields.releaseYear, 1998],
        [fields.productKind, "Sticker"],
      ],
      "Pikachu 25",
      "1998 Merlin Pok\u00e9mon Stickers, Sticker",
    ],
    [
      "a playing card without a number",
      "ja",
      [
        [fields.cardName, text("Queen of Hearts")],
        [fields.publisher, "Nintendo"],
        [fields.setName, text("Pok\u00e9mon Playing Cards")],
        [fields.releaseYear, 1996],
        [fields.productKind, "Playing card"],
      ],
      "Queen of Hearts",
      "1996 Nintendo Pok\u00e9mon Playing Cards, Playing card",
    ],
    [
      "an Old Maid card whose maker and year are not known",
      "en",
      [
        [fields.cardName, text("Steve Stunt")],
        [fields.setName, text("Old Maid")],
        [fields.productKind, "Card game card"],
      ],
      "Steve Stunt",
      "Old Maid, Card game card",
    ],
  ] as const)(
    "is published, named and measured raw and graded: %s",
    async (_what, language, values, title, subtitle) => {
      const itemId = "cat_collectible";
      await make(itemId, language, values);
      await send(itemId, { type: "PublishCatalogItem" });
      await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
      await services.productMeasures.resolveCatalogItemMeasures(itemId);

      const item = await pool.query(
        `SELECT item.status, item.language_code, item.category_ids, page.title, page.subtitle
       FROM catalog_items item JOIN catalog_admin_catalog_item_list_pages page USING (catalog_item_id)
       WHERE item.catalog_item_id = $1`,
        [itemId],
      );
      expect(item.rows).toEqual([
        { status: "active", language_code: language, category_ids: [categories.collectibleCards], title, subtitle },
      ]);

      const { rows: measured } = await pool.query<{
        selected_options: readonly { dimensionId: string; optionId: string }[];
        measure_snapshot: { measureVersion: string };
      }>(itemProductsSql, [itemId]);
      const chosen = (measureVersion: string, dimensionId: string) =>
        measured
          .filter(({ measure_snapshot: measure }) => measure.measureVersion === measureVersion)
          .flatMap(({ selected_options: options }) => options.filter((option) => option.dimensionId === dimensionId))
          .map(({ optionId }) => optionId);
      // Every condition and every company is measured, each by its own profile and nothing by another.
      const raw = chosen("collectible-card-raw-single:v1", dimensions.condition.dimensionId);
      const slabs = chosen("collectible-card-graded-slab:v1", dimensions.gradingCompany.dimensionId);
      expect(raw.sort()).toEqual(Object.values(dimensions.condition.optionIds).sort());
      expect([...new Set(slabs)].sort()).toEqual(Object.values(dimensions.gradingCompany.optionIds).sort());
      expect(raw.length + slabs.length).toBe(measured.length);
    },
  );

  it("is not published before it says what it is", async () => {
    await make("cat_unsaid", "en", [
      [fields.cardName, text("Pikachu")],
      [fields.setName, text("Pok\u00e9mon Stickers")],
    ]);
    await expect(send("cat_unsaid", { type: "PublishCatalogItem" })).rejects.toThrow(
      "Missing required field values: Product Kind.",
    );
  });
});
