import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { TcgplayerSkuFacts } from "@chase-sets/tcgplayer-market-observations/sku-facts";
import { module as inventoryModule } from "../../..";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { buildInventoryCatalogCardSetProjectionHandlers } from "../../inventory-items/integrations/catalog/card-set-projection";
import { buildInventoryCatalogItemProjectionHandlers } from "../../inventory-items/integrations/catalog/projection";
import { createInventoryCatalogItemRuntime } from "../../inventory-items/integrations/catalog/runtime";
import { fenceChannelSkuImportGate, readChannelSkuImportGate } from "../api/import-gate";
import { channelSkuEvidenceDigest, createInventoryChannelSkuLinkRuntime, type ChannelSkuListing } from "../api/runtime";
import {
  channelSkuPrintingConfirmationDimensionId,
  channelSkuPrintingConfirmationOptionId,
} from "../domain/resolution";
import { channelSkuTriesBeforeHeld } from "../domain/seller-copy";

// phantom-SQL rule: exercised against a real Postgres sandbox, never mocked.
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["inventory"] as const;

const schema = {
  canonicalDimensionOrder: [
    { dimensionId: "dim_condition", dimensionName: "Condition" },
    { dimensionId: "dim_printing", dimensionName: "Printing" },
  ],
  dimensions: [
    {
      dimensionId: "dim_condition",
      dimensionName: "Condition",
      required: true,
      appliesWhen: [],
      allowedOptions: [{ optionId: "opt_nm", code: "near-mint", label: "Near Mint" }],
    },
    {
      dimensionId: "dim_printing",
      dimensionName: "Printing",
      required: true,
      appliesWhen: [],
      allowedOptions: [
        { optionId: "opt_normal", code: "normal", label: "Normal" },
        { optionId: "opt_holo", code: "holofoil", label: "Holofoil" },
        { optionId: "opt_cosmos", code: "cosmos-holo", label: "Cosmos Holo" },
      ],
    },
  ],
};

function listing(productName: string): ChannelSkuListing {
  return {
    productLine: "Pokemon",
    setName: "Prismatic Evolutions",
    productName,
    number: "167/131",
    condition: "Near Mint",
  };
}

function facts(skuId: string, overrides: Partial<TcgplayerSkuFacts> = {}): TcgplayerSkuFacts {
  return {
    skuId,
    productId: "610001",
    condition: "Near Mint",
    printing: "Holofoil",
    language: "English",
    ...overrides,
  };
}

describeDb("account-scoped channel SKU links (#12490)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let clock = Date.parse("2026-12-14T12:00:00.000Z");
  const now = () => new Date(clock).toISOString();

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "inventory_channel_sku");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    clock = Date.parse("2026-12-14T12:00:00.000Z");
    await resetMultiContextTestSchemas(pools);
    await pools.inventory.query(inventoryModule.schemaSql);
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema)
       VALUES ('cat_eevee', 'en', 'Eevee ex', 'active', $1::jsonb)`,
      [JSON.stringify(schema)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:610001', 'cat_eevee')`,
    );
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function links(db: PgTransactionalPool = pools.inventory) {
    return createInventoryChannelSkuLinkRuntime({
      db,
      catalogItems: createInventoryCatalogItemRuntime({ db } as never),
      now,
    });
  }

  async function claimAll(accountId = "acc_seller") {
    return links().claimEnrichmentWork({ accountId, limit: 50, leaseSeconds: 600 });
  }

  /** The Catalog names this SKU's product, so the connector can be asked to read it. */
  async function referenceSku(skuId: string, catalogItemId = "cat_eevee") {
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', $1, $2)`,
      [`sku:${skuId}`, catalogItemId],
    );
  }

  it("names a SKU's TCGplayer product only when the Catalog mirror names exactly one", async () => {
    const service = links();
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'sku:7001001', 'cat_eevee'), ('tcgplayer', 'sku:7001003', 'cat_two')`,
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:620001', 'cat_two'), ('tcgplayer', 'product:620002', 'cat_two')`,
    );
    expect(await service.hasEnrichmentWork({ accountId: "acc_seller" })).toBe(false);
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: ["7001001", "7001002", "7001003"].map((skuId) => ({ skuId, listing: listing("Eevee ex") })),
    });
    expect(await service.hasEnrichmentWork({ accountId: "acc_seller" })).toBe(true);
    expect(await service.hasEnrichmentWork({ accountId: "acc_other" })).toBe(false);
    // 7001002 has no SKU reference; 7001003's item names two products, so neither is guessed.
    expect((await claimAll()).map(({ skuId, productId }) => ({ skuId, productId }))).toEqual([
      { skuId: "7001001", productId: "610001" },
      { skuId: "7001002", productId: null },
      { skuId: "7001003", productId: null },
    ]);
    // Leased work is still waiting to be read.
    expect(await service.hasEnrichmentWork({ accountId: "acc_seller" })).toBe(true);
  });

  it("hands out one TCGplayer product's due SKUs per read claim", async () => {
    const service = links();
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'sku:7001001', 'cat_eevee'), ('tcgplayer', 'sku:7001002', 'cat_two'),
         ('tcgplayer', 'sku:7001003', 'cat_eevee')`,
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:620001', 'cat_two')`,
    );
    expect(await service.hasLinks({ accountId: "acc_seller" })).toBe(false);
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: ["7001001", "7001002", "7001003", "7001004"].map((skuId) => ({ skuId, listing: listing("Eevee ex") })),
    });
    const claim = () => service.claimProductReadWork({ accountId: "acc_seller", limit: 20, leaseSeconds: 120 });
    const named = async () => (await claim()).map(({ skuId, productId, claim }) => ({ skuId, productId, claim }));
    expect(await named()).toEqual([
      { skuId: "7001001", productId: "610001", claim: 1 },
      { skuId: "7001003", productId: "610001", claim: 1 },
    ]);
    expect(await named()).toEqual([{ skuId: "7001002", productId: "620001", claim: 1 }]);
    // Nothing can be read for a SKU the mirror does not reference, so it never takes a turn.
    expect(await claim()).toEqual([]);
    expect(await service.hasLinks({ accountId: "acc_seller" })).toBe(true);
    expect(await service.hasLinks({ accountId: "acc_other" })).toBe(false);
  });

  it("shows a listing the Catalog cannot name as not in the catalog until the Catalog names it", async () => {
    const service = links();
    const claim = () => service.claimProductReadWork({ accountId: "acc_seller", limit: 20, leaseSeconds: 120 });
    const gate = async (skuId: string) => {
      const read = await readChannelSkuImportGate(pools.inventory, "acc_seller", [
        { providerKey: "tcgplayer", externalKey: `sku:${skuId}` },
      ]);
      return read.kind === "held" ? read.reason : read.kind;
    };
    // 7001002's item names two TCGplayer products, so neither is guessed; 7001001 has no reference.
    await referenceSku("7001002", "cat_two");
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:620001', 'cat_two'), ('tcgplayer', 'product:620002', 'cat_two')`,
    );
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: ["7001001", "7001002"].map((skuId) => ({ skuId, listing: listing("Eevee ex") })),
    });

    expect(await service.hasEnrichmentWork({ accountId: "acc_seller" })).toBe(false);
    expect(await claim()).toEqual([]);
    // Nothing needs the seller, but nothing is linked either, so it is not reported as done.
    expect(await service.readReview({ accountId: "acc_seller" })).toMatchObject({
      status: "none-linked",
      counts: { matched: 0, needsYou: 0, awaitingForm: 0, excluded: 2, matching: 0 },
    });
    const held = await service.readReviewItems({ accountId: "acc_seller", group: "excluded" });
    expect(held.items.map((item) => [item.skuId, item.reason, item.action.kind])).toEqual([
      ["7001001", "not-in-catalog", "ignore"],
      ["7001002", "not-in-catalog", "ignore"],
    ]);
    expect(await gate("7001001")).toBe("not-in-catalog");

    // Catalog adds the reference: the SKU is due at once, with nothing listed again.
    await referenceSku("7001001");
    expect(await service.hasEnrichmentWork({ accountId: "acc_seller" })).toBe(true);
    expect(await service.readReview({ accountId: "acc_seller" })).toMatchObject({
      status: "matching",
      counts: { excluded: 1, matching: 1 },
    });
    expect(await gate("7001001")).toBe("matching");
    expect((await claim()).map(({ skuId, productId }) => ({ skuId, productId }))).toEqual([
      { skuId: "7001001", productId: "610001" },
    ]);
  });

  describe("listings that resemble a Catalog card whose SKUs the Catalog does not reference", () => {
    const claim = () => links().claimProductReadWork({ accountId: "acc_seller", limit: 20, leaseSeconds: 120 });
    const addCard = async (
      card: Readonly<{ id: string; title: string; subtitle: string; number: string | null; productId: string }>,
    ) => {
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_items
           (catalog_item_id, language_code, title, subtitle, status, product_schema, card_number)
         VALUES ($1, 'en', $2, $3, 'active', $4::jsonb, $5)`,
        [card.id, card.title, card.subtitle, JSON.stringify(schema), card.number],
      );
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
         VALUES ('tcgplayer', $1, $2)`,
        [`product:${card.productId}`, card.id],
      );
    };
    const list = (skuIds: readonly string[], overrides: Partial<ChannelSkuListing> = {}) =>
      links().noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: skuIds.map((skuId) => ({
          skuId,
          listing: { ...listing("Weedle (2)"), setName: "SM - Team Up", number: "2/181", ...overrides },
        })),
      });
    const answer = (
      work: Awaited<ReturnType<typeof claim>>,
      outcomeFor: (
        skuId: string,
      ) => Parameters<ReturnType<typeof links>["recordEnrichment"]>[0]["results"][number]["outcome"],
    ) =>
      links().recordEnrichment({
        accountId: "acc_seller",
        results: work.map(({ skuId, evidenceDigest, claim }) => ({
          skuId,
          evidenceDigest,
          claim,
          outcome: outcomeFor(skuId),
        })),
      });

    it("reads the card of the listing's own set first and links what its product lists", async () => {
      await addCard({
        id: "cat_other",
        title: "Weedle 2",
        subtitle: "Crown Zenith Common",
        number: "2",
        productId: "1",
      });
      await addCard({
        id: "cat_weedle",
        title: "Weedle 2",
        subtitle: "Team Up Common",
        number: "002",
        productId: "620001",
      });
      await list(["7001001", "7001002"]);
      expect(await links().hasEnrichmentWork({ accountId: "acc_seller" })).toBe(true);
      expect((await links().readReview({ accountId: "acc_seller" })).status).toBe("matching");

      const work = await claim();
      expect(work.map(({ skuId, productId }) => ({ skuId, productId }))).toEqual([
        { skuId: "7001001", productId: "620001" },
        { skuId: "7001002", productId: "620001" },
      ]);
      expect(
        await answer(work, (skuId) => ({ kind: "observed", facts: facts(skuId, { productId: "620001" }) })),
      ).toMatchObject({ matched: 2 });
      expect(
        (await links().readMatchedProducts({ accountId: "acc_seller", skuIds: ["7001001"] })).map(
          (match) => match.catalogItemId,
        ),
      ).toEqual(["cat_weedle"]);
    });

    it("never links a card whose product does not list the SKU, and tries the next one at once", async () => {
      await addCard({
        id: "cat_wrong",
        title: "Weedle 2",
        subtitle: "Crown Zenith Common",
        number: "2",
        productId: "1",
      });
      await addCard({ id: "cat_right", title: "Weedle 2", subtitle: "Guardians Rising", number: "2", productId: "22" });
      await list(["7001001"]);

      const first = await claim();
      expect(first.map((work) => work.productId)).toEqual(["1"]);
      expect(await answer(first, () => ({ kind: "sku-absent" }))).toMatchObject({ retrying: 1, excluded: 0 });
      // A repeated delivery of that answer changes nothing.
      expect(await answer(first, () => ({ kind: "sku-absent" }))).toMatchObject({ retrying: 0, stale: 1 });

      const second = await claim();
      expect(second.map((work) => work.productId)).toEqual(["22"]);
      expect(await answer(second, () => ({ kind: "sku-absent" }))).toMatchObject({ retrying: 1 });

      // Every card it resembles is refused: held out, with nothing left to read.
      expect(await claim()).toEqual([]);
      expect(await links().hasEnrichmentWork({ accountId: "acc_seller" })).toBe(false);
      expect(await links().readReview({ accountId: "acc_seller" })).toMatchObject({
        status: "none-linked",
        counts: { matched: 0, excluded: 1, matching: 0 },
      });

      // Catalog adds the real card: due again by itself.
      await addCard({ id: "cat_new", title: "Weedle 2", subtitle: "Team Up Common", number: "2", productId: "333" });
      expect((await claim()).map((work) => work.productId)).toEqual(["333"]);
    });

    it("does not link from another product's details, and reads the claimed product again", async () => {
      await addCard({ id: "cat_one", title: "Weedle 2", subtitle: "Team Up Common", number: "2", productId: "620001" });
      await addCard({ id: "cat_two", title: "Weedle 9", subtitle: "Team Up Common", number: "9", productId: "620009" });
      await list(["7001001"]);
      const counts = await answer(await claim(), (skuId) => ({
        kind: "observed",
        facts: facts(skuId, { productId: "620009" }),
      }));
      expect(counts).toMatchObject({ retrying: 1, matched: 0 });
      clock += 61_000;
      expect((await claim()).map((work) => work.productId)).toEqual(["620001"]);
    });

    it.each([
      ["Wrong Set", "", 8],
      ["Team Upgrade Common", "SM - Team Up", 8],
      ["Team Up Common", "SM - Team Up", 10],
    ])("reads ten cards of %s for a listing in set '%s' at most %i times", async (subtitle, setName, reads) => {
      for (let card = 1; card <= 10; card++)
        await addCard({ id: `cat_${card}`, title: "Weedle 2", subtitle, number: "2", productId: String(card) });
      await list(["7001001"], { setName });
      let read = 0;
      for (let work = await claim(); work.length > 0; work = await claim()) {
        read++;
        await answer(work, () => ({ kind: "sku-absent" }));
      }
      expect(read).toBe(reads);
    });

    it("keeps the same card after an incomplete read, and starts over when the listing changes", async () => {
      await addCard({ id: "cat_one", title: "Weedle 2", subtitle: "Team Up Common", number: "2", productId: "1" });
      await list(["7001001"]);
      expect(await answer(await claim(), () => ({ kind: "incomplete" }))).toMatchObject({ retrying: 1 });
      expect(await claim()).toEqual([]);
      clock += 61_000;
      const retried = await claim();
      expect(retried.map((work) => work.productId)).toEqual(["1"]);
      await answer(retried, () => ({ kind: "sku-absent" }));
      expect(await claim()).toEqual([]);
      await list(["7001001"], { condition: "Lightly Played" });
      expect((await claim()).map((work) => work.productId)).toEqual(["1"]);
    });

    it("ignores drafts, other numbers and cards that name no TCGplayer product", async () => {
      await addCard({ id: "cat_draft", title: "Weedle 2", subtitle: "Team Up", number: "2", productId: "1" });
      await pools.inventory.query(
        "UPDATE inventory_catalog_items SET status = 'draft' WHERE catalog_item_id = 'cat_draft'",
      );
      await addCard({ id: "cat_number", title: "Weedle 12", subtitle: "Team Up", number: "12", productId: "2" });
      await addCard({ id: "cat_unnamed", title: "Weedle 2", subtitle: "Team Up", number: "2", productId: "3" });
      await pools.inventory.query(
        "DELETE FROM inventory_catalog_external_catalog_item_references WHERE external_key = 'product:3'",
      );
      await list(["7001001"]);
      expect(await claim()).toEqual([]);
      expect((await links().readReview({ accountId: "acc_seller" })).status).toBe("none-linked");
    });

    it.each([
      ["Weedle (2)", "2/181", "Weedle 2", "002"],
      ["Litten - SM02 (General Mills Promo)", "SM02", "Litten", "SM02"],
      ["Flabébé", "083/182", "Flabebe 83", "83"],
      ["Monkey.D.Luffy (003)", "OP01-003", "Monkey.D.Luffy OP01-003", "OP01-003"],
      ["The First Chapter - Booster Box", "", "The First Chapter Booster Box Sealed Product", null],
    ])("finds %s numbered %s as the Catalog's %s", async (productName, number, title, cardNumber) => {
      await addCard({ id: "cat_card", title, subtitle: "Any set", number: cardNumber, productId: "77" });
      await list(["7001001"], { productName, number });
      expect((await claim()).map((work) => work.productId)).toEqual(["77"]);
    });
  });

  describe("listings of Japanese cards, found by their set's code and number", () => {
    const claim = () => links().claimProductReadWork({ accountId: "acc_seller", limit: 20, leaseSeconds: 120 });
    const record = async (
      id: string,
      name: string,
      attributes: Record<string, unknown>,
      events: readonly string[] = ["created", "published"],
      typeKeys: Readonly<{ created?: string; revised?: string }> = {},
    ) => {
      const handlers = buildInventoryCatalogCardSetProjectionHandlers(pools.inventory);
      for (const [index, kind] of events.entries()) {
        const type = `catalog.reference-record.${kind}`;
        const snapshot = {
          typeKey: (kind === "revised" ? typeKeys.revised : typeKeys.created) ?? "expansion",
          key: id,
          name: { defaultLocale: "en", values: { en: name } },
          description: "",
          attributes,
          relationships: [],
        };
        const data = kind === "created" ? { referenceRecordId: id, ...snapshot } : kind === "revised" ? snapshot : {};
        await handlers[type]!(
          buildTransportEvent(type, data, {
            id: `evt_${id}_${index}`,
            streamId: `catalog.reference-record-${id}`,
            streamVersion: index + 1,
            tenantId: "tnt_1",
            audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
            timing: { occurredAt: now(), recordedAt: now() },
          }),
        );
      }
    };
    const japanese = (code: string | null) => ({
      "language-editions": ["ja"],
      ...(code === null ? {} : { "official-set-code": code }),
    });
    const addCard = async (
      card: Readonly<{
        id: string;
        title?: string;
        set?: string;
        number?: string;
        language?: string;
        productId?: string;
      }>,
    ) => {
      const number = card.number ?? "103";
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_items
           (catalog_item_id, language_code, title, subtitle, status, product_schema, card_number)
         VALUES ($1, $2, $3, $4, 'active', $5::jsonb, $6)`,
        [
          card.id,
          card.language ?? "ja",
          card.title ?? "オモダカ",
          `${card.set ?? "黒炎の支配者"} #${number}`,
          JSON.stringify(schema),
          number,
        ],
      );
      if (card.productId)
        await pools.inventory.query(
          `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
           VALUES ('tcgplayer', $1, $2)`,
          [`product:${card.productId}`, card.id],
        );
    };
    const list = (overrides: Partial<ChannelSkuListing> = {}, skuId = "7001001") =>
      links().noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [
          {
            skuId,
            listing: {
              productLine: "Pokemon Japan",
              setName: "SV3: Ruler of the Black Flame",
              productName: "Geeta - 103/108",
              number: "103/108",
              condition: "Near Mint Holofoil - Japanese",
              ...overrides,
            },
          },
        ],
      });
    const answer = (
      work: Awaited<ReturnType<typeof claim>>,
      outcome: Parameters<ReturnType<typeof links>["recordEnrichment"]>[0]["results"][number]["outcome"],
    ) =>
      links().recordEnrichment({
        accountId: "acc_seller",
        results: work.map(({ skuId, evidenceDigest, claim: generation }) => ({
          skuId,
          evidenceDigest,
          claim: generation,
          outcome,
        })),
      });
    const reads = async () => (await claim()).map(({ skuId, productId }) => [skuId, productId]);
    const held = async () =>
      (await links().readReviewItems({ accountId: "acc_seller", group: "excluded" })).items.map((item) => [
        item.skuId,
        item.reason,
      ]);

    it("links a card whose title has no Latin word through its product's own SKU list", async () => {
      await record("ref_sv3", "黒炎の支配者", japanese("SV3"));
      await addCard({ id: "cat_geeta", productId: "520001" });
      await list();
      const work = await claim();
      expect(work.map(({ skuId, productId }) => [skuId, productId])).toEqual([["7001001", "520001"]]);
      expect(
        await answer(work, {
          kind: "observed",
          facts: facts("7001001", { productId: "520001", language: "Japanese" }),
        }),
      ).toMatchObject({ matched: 1 });
      expect(
        (await links().readMatchedProducts({ accountId: "acc_seller", skuIds: ["7001001"] })).map(
          (match) => match.catalogItemId,
        ),
      ).toEqual(["cat_geeta"]);
    });

    it("makes no link from a wrong product id on the card", async () => {
      await record("ref_sv3", "黒炎の支配者", japanese("SV3"));
      await addCard({ id: "cat_geeta", productId: "999999" });
      await list();
      const work = await claim();
      expect(work.map(({ productId }) => productId)).toEqual(["999999"]);
      expect(await answer(work, { kind: "sku-absent" })).toMatchObject({ matched: 0 });
      expect(await reads()).toEqual([]);
      expect(await held()).toEqual([["7001001", "not-in-catalog"]]);
      expect(await links().readMatchedProducts({ accountId: "acc_seller", skuIds: ["7001001"] })).toEqual([]);
    });

    it("reads nothing when two cards have the set's code and number, whether or not both name a product", async () => {
      await record("ref_sv3", "黒炎の支配者", japanese("SV3"));
      await addCard({ id: "cat_plain", productId: "520001" });
      await addCard({ id: "cat_mirror" });
      await list();
      expect(await links().hasEnrichmentWork({ accountId: "acc_seller" })).toBe(false);
      expect(await reads()).toEqual([]);
      expect(await held()).toEqual([["7001001", "not-in-catalog"]]);
      // Once one of them is gone, the other is the only card left.
      await pools.inventory.query(
        "UPDATE inventory_catalog_items SET status = 'archived' WHERE catalog_item_id = 'cat_mirror'",
      );
      expect(await reads()).toEqual([["7001001", "520001"]]);
    });

    it("compares a set's code within Japanese only", async () => {
      await record("ref_en", "Obsidian Flames", { "language-editions": ["en"], "official-set-code": "SV3" });
      await addCard({ id: "cat_en", language: "en", title: "オモダカ", set: "Obsidian Flames", productId: "1" });
      await addCard({ id: "cat_ja_en_set", set: "Obsidian Flames", productId: "2" });
      await list();
      expect(await reads()).toEqual([]);
      // An English listing never reaches the Japanese card either.
      await record("ref_sv3", "黒炎の支配者", japanese("SV3"));
      await addCard({ id: "cat_geeta", productId: "520001" });
      await list({ condition: "Near Mint Holofoil" }, "7001002");
      expect(await reads()).toEqual([["7001001", "520001"]]);
      expect(await held()).toEqual([["7001002", "not-in-catalog"]]);
    });

    it.each([
      ["another set", { setName: "SV4K: Ancient Roar" }],
      ["another number", { number: "104/108", productName: "Geeta - 104/108" }],
      ["no set code", { setName: "Ruler of the Black Flame" }],
      ["no number", { number: "" }],
    ] as const)("reads nothing for a listing with %s", async (_, overrides) => {
      await record("ref_sv3", "黒炎の支配者", japanese("SV3"));
      await addCard({ id: "cat_geeta", productId: "520001" });
      await list(overrides);
      expect(await reads()).toEqual([]);
    });

    it("passes over set records without a code, not published, or naming one set with two codes", async () => {
      await addCard({ id: "cat_geeta", productId: "520001" });
      await list();
      await record("ref_seed", "黒炎の支配者", japanese(null));
      await record("ref_sv3", "黒炎の支配者", japanese("SV3"), ["created"]);
      expect(await reads()).toEqual([]);
      await record("ref_sv3", "黒炎の支配者", japanese(" sv3 "), ["created", "revised", "published"]);
      await record("ref_other", "黒炎の支配者", japanese("SV3X"));
      expect(await reads()).toEqual([]);
      await record("ref_other", "黒炎の支配者", japanese("SV3X"), ["created", "published", "deprecated"]);
      // The set is known now: the waiting listing is due by itself, with nothing listed again.
      expect(await reads()).toEqual([["7001001", "520001"]]);
    });

    it.each([
      ["becomes a set after it was published", { created: "series" }, [["7001001", "520001"]]],
      ["stops being a set after it was published", { revised: "series" }, []],
    ] as const)("follows a record that %s", async (_, typeKeys, expected) => {
      await record("ref_sv3", "黒炎の支配者", japanese("SV3"), ["created", "published", "revised"], typeKeys);
      await addCard({ id: "cat_geeta", productId: "520001" });
      await list();
      expect(await reads()).toEqual(expected);
    });

    it("keeps its turn behind a listing that was due before it", async () => {
      await referenceSku("7001009");
      await links().noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [{ skuId: "7001009", listing: listing("Eevee ex") }],
      });
      clock += 1_000;
      await record("ref_sv3", "黒炎の支配者", japanese("SV3"));
      await addCard({ id: "cat_geeta", productId: "520001" });
      await list();
      expect(await reads()).toEqual([["7001009", "610001"]]);
      expect(await reads()).toEqual([["7001001", "520001"]]);
    });
  });

  it("never lets an older export reopen links a newer one already opened", async () => {
    const service = links();
    const note = (exportSequence: string, productName: string) =>
      service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [{ skuId: "7001001", listing: listing(productName) }],
        exportSequence,
      });
    expect(await note("5", "Eevee ex")).toEqual({ opened: 1 });
    expect(await note("4", "Eevee ex (Reprint)")).toEqual({ opened: 0, superseded: true });
    expect((await claimAll()).map((entry) => entry.evidenceDigest)).toEqual([
      channelSkuEvidenceDigest(listing("Eevee ex")),
    ]);
    // The same export again, and a newer one, still apply.
    expect(await note("5", "Eevee ex")).toEqual({ opened: 0 });
    expect(await note("6", "Eevee ex (Reprint)")).toEqual({ opened: 1 });
    // Another connection keeps its own order.
    expect(
      await service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_2",
        listings: [{ skuId: "7001009", listing: listing("Eevee ex") }],
        exportSequence: "1",
      }),
    ).toEqual({ opened: 1 });
    await expect(note("0", "Eevee ex")).rejects.toThrow();
  });

  describe("which SKU is read first", () => {
    const stock = (quantities: Readonly<Record<string, number>>, accountId = "acc_seller", productName = "Eevee ex") =>
      links().noteListedSkus({
        accountId,
        connectionId: "conn_1",
        listings: Object.entries(quantities).map(([skuId, quantity]) => ({
          skuId,
          listing: listing(productName),
          inStock: quantity > 0,
        })),
      });
    /** One read after another, as a connector asks for them: each SKU is a product of its own. */
    const readInTurn = async (accountId = "acc_seller") => {
      const read: string[] = [];
      for (;;) {
        const [work] = await links().claimProductReadWork({ accountId, limit: 1, leaseSeconds: 600 });
        if (!work) return read;
        read.push(work.skuId);
      }
    };
    const stored = async () =>
      (await pools.inventory.query("SELECT * FROM inventory_channel_sku_links ORDER BY account_id, sku_id")).rows;
    const skuIds = ["7001001", "7001002", "7001003", "7001004", "7001005"];
    beforeEach(async () => {
      for (const skuId of skuIds) await referenceSku(skuId);
    });

    it("takes the SKUs in stock before every sold-out one, also those of an earlier export", async () => {
      await stock({ "7001001": 0, "7001002": 2 });
      clock += 60_000;
      await stock({ "7001001": 0, "7001002": 2, "7001003": 0, "7001004": 1 });
      expect(await readInTurn()).toEqual(["7001002", "7001004", "7001001", "7001003"]);
    });

    it("moves a waiting SKU ahead once it comes into stock, and only it", async () => {
      await stock({ "7001001": 0, "7001002": 0, "7001003": 0 });
      await stock({ "7001003": 0 }, "acc_other");
      const before = await stored();
      clock += 60_000;
      expect(await stock({ "7001001": 0, "7001002": 0, "7001003": 4 })).toEqual({ opened: 0 });
      const after = await stored();
      // Its turn is all that changed: its evidence, revision and claim are the same.
      const isMoved = (row: (typeof before)[number]) => row.account_id === "acc_seller" && row.sku_id === "7001003";
      const turn = after.find(isMoved)!.next_attempt_at;
      expect(turn).not.toEqual(before.find(isMoved)!.next_attempt_at);
      expect(after).toEqual(before.map((row) => (isMoved(row) ? { ...row, next_attempt_at: turn } : row)));
      const [first, ...rest] = await readInTurn();
      expect(first).toBe("7001003");
      // The two sold-out ones are due at the same moment, so either may be next.
      expect(rest.sort()).toEqual(["7001001", "7001002"]);
    });

    it("changes nothing when the next export says the same", async () => {
      await stock({ "7001001": 0, "7001002": 2 });
      clock += 60_000;
      await stock({ "7001001": 3, "7001002": 2 });
      const before = await stored();
      clock += 60_000;
      expect(await stock({ "7001001": 3, "7001002": 2 })).toEqual({ opened: 0 });
      expect(await stock({ "7001001": 1, "7001002": 9 })).toEqual({ opened: 0 });
      expect(await stored()).toEqual(before);
    });

    it("leaves a lease, a retry that is not due, an answer and an ignored SKU as they are", async () => {
      await stock(Object.fromEntries(skuIds.map((skuId) => [skuId, 0])));
      const [leased] = await links().claimProductReadWork({ accountId: "acc_seller", limit: 1, leaseSeconds: 600 });
      const set = (skuId: string, change: string) =>
        pools.inventory.query(`UPDATE inventory_channel_sku_links SET ${change} WHERE sku_id = $1`, [skuId]);
      const [retry, answered, known, ignored] = skuIds.filter((skuId) => skuId !== leased!.skuId) as [
        string,
        string,
        string,
        string,
      ];
      await set(retry, "attempts = 3, next_attempt_at = '2026-12-14T12:08:00Z'");
      await set(answered, "state = 'matched', catalog_item_id = 'cat_eevee', product_id = 'prd_eevee'");
      await set(known, "facts = '{}'::jsonb");
      await set(ignored, "ignored = true");
      const before = await stored();
      clock += 60_000;
      await stock(Object.fromEntries(skuIds.map((skuId) => [skuId, 1])));
      expect(await stored()).toEqual(before);
      // Once the retry is due, the next export moves it ahead too, without forgetting its attempts.
      clock = Date.parse("2026-12-14T12:09:00.000Z");
      await stock({ [retry]: 1 });
      const due = (await stored()).find((row) => row.sku_id === retry)!;
      expect(due).toMatchObject({ attempts: 3, revision: "1" });
      expect(due.next_attempt_at).toEqual(new Date("1926-12-14T12:08:00.000Z"));
      expect((await readInTurn())[0]).toBe(retry);
    });

    it("lets a sold-out SKU have its turn before one in stock that was tried too often", async () => {
      await stock({ "7001001": 0, "7001002": 1, "7001003": 1 });
      const tried = (skuId: string, attempts: number) =>
        pools.inventory.query(
          "UPDATE inventory_channel_sku_links SET attempts = $2, next_attempt_at = '2026-12-14T12:08:00Z' WHERE sku_id = $1",
          [skuId, attempts],
        );
      await tried("7001002", channelSkuTriesBeforeHeld);
      await tried("7001003", channelSkuTriesBeforeHeld - 1);
      clock = Date.parse("2026-12-14T12:09:00.000Z");
      await stock({ "7001001": 0, "7001002": 1, "7001003": 1 });
      expect(await readInTurn()).toEqual(["7001003", "7001001", "7001002"]);
    });
  });

  it("enriches each listed SKU once and again only when its row evidence changes", async () => {
    const service = links();
    const listed = [
      { skuId: "7001001", listing: listing("Eevee ex") },
      { skuId: "7001002", listing: listing("Eevee ex") },
    ];
    expect(await service.noteListedSkus({ accountId: "acc_seller", connectionId: "conn_1", listings: listed })).toEqual(
      {
        opened: 2,
      },
    );
    expect(await service.noteListedSkus({ accountId: "acc_seller", connectionId: "conn_1", listings: listed })).toEqual(
      {
        opened: 0,
      },
    );

    const work = await claimAll();
    expect(work.map((entry) => entry.skuId)).toEqual(["7001001", "7001002"]);
    expect(work[0]).toEqual({
      skuId: "7001001",
      evidenceDigest: channelSkuEvidenceDigest(listing("Eevee ex")),
      claim: 1,
      productLine: "Pokemon",
      setName: "Prismatic Evolutions",
      // The mirror holds only a product reference for this item, so it cannot name the SKU's product.
      productId: null,
    });
    // Leased work is not handed out twice while the connector is still working on it.
    expect(await claimAll()).toEqual([]);

    const recorded = await service.recordEnrichment({
      accountId: "acc_seller",
      results: work.map((entry) => ({
        skuId: entry.skuId,
        evidenceDigest: entry.evidenceDigest,
        claim: entry.claim,
        outcome: { kind: "observed", facts: facts(entry.skuId) },
      })),
    });
    expect(recorded).toMatchObject({ matched: 2, stale: 0 });
    // A repeated delivery is inert: the SKU was enriched once.
    expect(
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: [
          {
            skuId: "7001001",
            evidenceDigest: work[0]!.evidenceDigest,
            claim: work[0]!.claim,
            outcome: { kind: "observed", facts: facts("7001001") },
          },
        ],
      }),
    ).toMatchObject({ matched: 0, stale: 1 });

    const changed = [{ skuId: "7001001", listing: listing("Eevee ex (Reprint)") }];
    expect(
      await service.noteListedSkus({ accountId: "acc_seller", connectionId: "conn_1", listings: changed }),
    ).toEqual({
      opened: 1,
    });
    expect((await claimAll()).map((entry) => entry.skuId)).toEqual(["7001001"]);
    expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: ["7001001", "7001002"] })).toEqual([
      {
        skuId: "7001002",
        catalogItemId: "cat_eevee",
        productId: "cat_eevee::dim_condition:opt_nm|dim_printing:opt_holo",
        selectedOptions: [
          { dimensionId: "dim_condition", optionId: "opt_nm" },
          { dimensionId: "dim_printing", optionId: "opt_holo" },
        ],
      },
    ]);
    // The reopened SKU names nothing until it is matched again; the matched one names its product for its seller only.
    const product = { catalogItemId: "cat_eevee", productId: "cat_eevee::dim_condition:opt_nm|dim_printing:opt_holo" };
    const products = [product, { catalogItemId: "cat_eevee", productId: "cat_eevee::other" }];
    const { condition, printing, language } = facts("7001002");
    expect(await service.readMatchedNames({ accountId: "acc_seller", products })).toEqual([
      { ...product, condition, printing, language },
    ]);
    expect(await service.readMatchedNames({ accountId: "acc_other", products })).toEqual([]);
    expect(await service.readMatchedNames({ accountId: "acc_seller", products: [] })).toEqual([]);
    const skuIds = ["7001001", "7001002"];
    const label = { sku: "7001002", productId: product.productId, printing, language };
    expect(await service.readLabels({ accountId: "acc_seller", skuIds })).toEqual([label]);
    expect(await service.readLabels({ accountId: "acc_other", skuIds })).toEqual([]);
    // Ignoring a listing stops managing it, but a card already sold from it is still picked.
    await pools.inventory.query("UPDATE inventory_channel_sku_links SET ignored=true WHERE sku_id='7001002'");
    expect(await service.readLabels({ accountId: "acc_seller", skuIds })).toEqual([label]);
  });

  it("retries incomplete work after a backoff and after a lapsed lease", async () => {
    const service = links();
    await referenceSku("7001001");
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: [{ skuId: "7001001", listing: listing("Eevee ex") }],
    });
    const [first] = await claimAll();
    expect(
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: [
          {
            skuId: "7001001",
            evidenceDigest: first!.evidenceDigest,
            claim: first!.claim,
            outcome: { kind: "incomplete" },
          },
        ],
      }),
    ).toMatchObject({ retrying: 1 });
    clock += 59_000;
    expect(await claimAll()).toEqual([]);
    clock += 2_000;
    expect((await claimAll()).map((entry) => entry.skuId)).toEqual(["7001001"]);
    // No answer at all: the lease lapses and the SKU is handed out again.
    clock += 601_000;
    expect((await claimAll()).map((entry) => entry.skuId)).toEqual(["7001001"]);
    expect((await service.readReview({ accountId: "acc_seller" })).counts).toEqual({
      matched: 0,
      needsYou: 0,
      awaitingForm: 0,
      excluded: 0,
      matching: 1,
      answered: 0,
    });
  });

  it("shows a listing whose details can't be read as held with a reason, keeps trying, and links it once they are read", async () => {
    const service = links();
    await referenceSku("7001001");
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: [{ skuId: "7001001", listing: listing("Eevee ex") }],
    });
    const gate = () =>
      readChannelSkuImportGate(pools.inventory, "acc_seller", [
        { providerKey: "tcgplayer", externalKey: "sku:7001001" },
      ]);
    const counts = async () => (await service.readReview({ accountId: "acc_seller" })).counts;
    const held = async () => (await service.readReviewItems({ accountId: "acc_seller", group: "excluded" })).items;
    const answer = async (outcome: Parameters<typeof service.recordEnrichment>[0]["results"][number]["outcome"]) => {
      const [work] = await claimAll();
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: [{ skuId: "7001001", evidenceDigest: work!.evidenceDigest, claim: work!.claim, outcome }],
      });
    };
    for (let tries = 1; tries < channelSkuTriesBeforeHeld; tries++) {
      await answer({ kind: tries % 2 ? "incomplete" : "unreadable" });
      clock += 6 * 3_600_000;
    }
    expect(await counts()).toMatchObject({ matching: 1, excluded: 0 });
    expect(await held()).toEqual([]);
    expect(await gate()).toMatchObject({ kind: "held", reason: "matching" });
    await answer({ kind: "incomplete" });
    expect(await counts()).toMatchObject({ matching: 0, excluded: 1 });
    expect(await held()).toMatchObject([{ skuId: "7001001", reason: "not-read", action: { kind: "ignore" } }]);
    expect(await gate()).toMatchObject({ kind: "held", reason: "not-read" });
    // It is still asked about, and a listing that changed starts over.
    clock += 6 * 3_600_000;
    expect(await service.hasEnrichmentWork({ accountId: "acc_seller" })).toBe(true);
    await answer({ kind: "observed", facts: facts("7001001") });
    expect(await counts()).toMatchObject({ matched: 1, matching: 0, excluded: 0 });
    expect(await held()).toEqual([]);
    await pools.inventory.query(
      "UPDATE inventory_channel_sku_links SET state='matching', facts=NULL, attempts=$1 WHERE sku_id='7001001'",
      [channelSkuTriesBeforeHeld],
    );
    expect(await held()).toHaveLength(1);
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: [{ skuId: "7001001", listing: listing("Eevee ex (Promo)") }],
    });
    expect(await counts()).toMatchObject({ matching: 1, excluded: 0 });
  });

  it("applies only the newest claim's result once a lapsed lease is claimed again", async () => {
    const service = links();
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: [{ skuId: "7001001", listing: listing("Eevee ex") }],
    });
    const [first] = await claimAll();
    clock += 601_000;
    const [second] = await claimAll();
    expect(second!.claim).toBe(first!.claim + 1);
    const late = (
      claim: number,
      outcome: Parameters<typeof service.recordEnrichment>[0]["results"][number]["outcome"],
    ) =>
      service.recordEnrichment({
        accountId: "acc_seller",
        results: [{ skuId: "7001001", evidenceDigest: first!.evidenceDigest, claim, outcome }],
      });
    // The first claimant answers late, with facts that would link a different printing: dropped.
    expect(
      await late(first!.claim, { kind: "observed", facts: facts("7001001", { printing: "Normal" }) }),
    ).toMatchObject({ matched: 0, stale: 1 });
    expect(await late(first!.claim, { kind: "incomplete" })).toMatchObject({ retrying: 0, stale: 1 });
    expect(await late(first!.claim, { kind: "sku-absent" })).toMatchObject({ excluded: 0, stale: 1 });
    expect(await late(second!.claim, { kind: "observed", facts: facts("7001001") })).toMatchObject({ matched: 1 });
    expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: ["7001001"] })).toMatchObject([
      { productId: "cat_eevee::dim_condition:opt_nm|dim_printing:opt_holo" },
    ]);
  });

  it("asks the seller one question, holds out what cannot be stocked, and reads summary first", async () => {
    // A card whose Catalog Item carries both Holofoil and Foil: TCGplayer's "Holofoil" names either.
    const foilSchema = {
      canonicalDimensionOrder: schema.canonicalDimensionOrder,
      dimensions: [
        schema.dimensions[0],
        {
          ...schema.dimensions[1],
          allowedOptions: [
            { optionId: "opt_m_normal", code: "normal", label: "Normal" },
            { optionId: "opt_m_holo", code: "holofoil", label: "Holofoil" },
            { optionId: "opt_m_foil", code: "foil", label: "Foil" },
          ],
        },
      ],
    };
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema)
       VALUES ('cat_foil', 'en', 'Foil card', 'active', $1::jsonb)`,
      [JSON.stringify(foilSchema)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:620002', 'cat_foil')`,
    );
    const service = links();
    const skus = ["7001001", "7001002", "7001003", "7001004", "7001005"];
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: skus.map((skuId) => ({ skuId, listing: listing(`Card ${skuId}`) })),
    });
    const work = await claimAll();
    const claimed = (skuId: string) => {
      const entry = work.find((candidate) => candidate.skuId === skuId)!;
      return { skuId, evidenceDigest: entry.evidenceDigest, claim: entry.claim };
    };
    await service.recordEnrichment({
      accountId: "acc_seller",
      results: [
        { ...claimed("7001001"), outcome: { kind: "observed", facts: facts("7001001") } },
        // A printing name that means two of the item's options: the seller says which.
        {
          ...claimed("7001002"),
          outcome: { kind: "observed", facts: facts("7001002", { productId: "620002" }) },
        },
        { ...claimed("7001003"), outcome: { kind: "observed", facts: facts("7001003", { productId: "999999" }) } },
        { ...claimed("7001004"), outcome: { kind: "sku-absent" } },
        // A known condition the item does not carry is held out, not asked about.
        { ...claimed("7001005"), outcome: { kind: "observed", facts: facts("7001005", { condition: "Damaged" }) } },
      ],
    });

    const review = await service.readReview({ accountId: "acc_seller" });
    expect(review.status).toBe("needs-you");
    expect(review.counts).toEqual({ matched: 1, needsYou: 1, awaitingForm: 0, excluded: 3, matching: 0, answered: 0 });
    expect(review.needsYou.items).toEqual([
      {
        skuId: "7001002",
        revision: expect.any(Number),
        listing: listing("Card 7001002"),
        reason: "choose-printing",
        action: {
          kind: "choose-option",
          dimensionId: "dim_printing",
          dimensionName: "Printing",
          options: [
            { optionId: "opt_m_holo", label: "Holofoil" },
            { optionId: "opt_m_foil", label: "Foil" },
          ],
        },
      },
    ]);
    const excluded = await service.readReviewItems({ accountId: "acc_seller", group: "excluded" });
    expect(excluded.items.map((item) => [item.skuId, item.reason, item.action.kind])).toEqual([
      ["7001003", "not-in-catalog", "ignore"],
      ["7001004", "not-found-on-channel", "ignore"],
      ["7001005", "condition-not-in-catalog", "ignore"],
    ]);

    const question = review.needsYou.items[0]!;
    // An unknown option, or a Catalog option the facts rule out, is not an answer.
    for (const optionId of ["opt_x", "opt_m_normal", "opt_holo"]) {
      expect(
        await service.answer({ accountId: "acc_seller", skuId: "7001002", revision: question.revision, optionId }),
      ).toEqual({ kind: "refused", reason: "option-not-allowed" });
    }
    expect(
      await service.answer({
        accountId: "acc_seller",
        skuId: "7001002",
        revision: question.revision,
        optionId: "opt_m_foil",
      }),
    ).toEqual({ kind: "answered", state: "matched", revision: question.revision + 1 });
    // The same answer against the old revision is refused instead of overwriting newer state.
    expect(
      await service.answer({
        accountId: "acc_seller",
        skuId: "7001002",
        revision: question.revision,
        optionId: "opt_m_holo",
      }),
    ).toEqual({ kind: "refused", reason: "changed" });

    const ignoredItem = (await service.readReviewItems({ accountId: "acc_seller", group: "excluded" })).items[0]!;
    expect(
      await service.setIgnored({
        accountId: "acc_seller",
        skuId: ignoredItem.skuId,
        revision: ignoredItem.revision,
        ignored: true,
      }),
    ).toEqual({ kind: "saved", ignored: true, revision: ignoredItem.revision + 1 });
    const after = await service.readReview({ accountId: "acc_seller" });
    expect(after).toMatchObject({
      status: "all-set",
      counts: { matched: 2, needsYou: 0, awaitingForm: 0, excluded: 3, matching: 0 },
    });
    expect(
      (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).map((row) => row.skuId).sort(),
    ).toEqual(["7001001", "7001002"]);
    // An ignored SKU is settled as none; one Catalog can't place yet is left out, so nothing is undone for it.
    const decided = await service.readDecidedProducts({ accountId: "acc_seller", skuIds: [...skus, "9999999"] });
    const matched = await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus });
    expect(new Map(decided.map((row) => [row.skuId, row.product]))).toEqual(
      new Map<string, unknown>([
        ...matched.map(
          (row) =>
            [row.skuId, { catalogItemId: row.catalogItemId, selectedOptions: row.selectedOptions }] as [
              string,
              unknown,
            ],
        ),
        [ignoredItem.skuId, null],
      ]),
    );
    expect(await service.readDecidedProducts({ accountId: "acc_other", skuIds: skus })).toEqual([]);
  });

  it("keeps links account scoped and drops results for changed or unknown evidence", async () => {
    const service = links();
    await referenceSku("7001001");
    for (const accountId of ["acc_seller", "acc_other"]) {
      await service.noteListedSkus({
        accountId,
        connectionId: "conn_1",
        listings: [{ skuId: "7001001", listing: listing("Eevee ex") }],
      });
    }
    const [work] = await claimAll();
    expect(
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: [
          {
            skuId: "7001001",
            evidenceDigest: "f".repeat(64),
            claim: work!.claim,
            outcome: { kind: "observed", facts: facts("7001001") },
          },
          {
            skuId: "7001001",
            evidenceDigest: work!.evidenceDigest,
            claim: work!.claim,
            outcome: { kind: "observed", facts: facts("7001009") },
          },
        ],
      }),
    ).toMatchObject({ matched: 0, retrying: 1, stale: 1 });
    expect((await service.readReview({ accountId: "acc_other" })).counts.matching).toBe(1);
    expect(await service.readReview({ accountId: "acc_nobody" })).toEqual({
      status: "nothing-yet",
      counts: { matched: 0, needsYou: 0, awaitingForm: 0, excluded: 0, matching: 0, answered: 0 },
      form: { assertion: null, assertedAt: null, revision: 0, awaiting: 0 },
      needsYou: { items: [], nextCursor: null },
    });
  });

  it("retires an outstanding claim when evidence reopens, even if it changes back", async () => {
    const service = links();
    const note = (productName: string) =>
      service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [{ skuId: "7001001", listing: listing(productName) }],
      });
    await note("Eevee ex");
    const [first] = await claimAll();
    // A -> B -> A: the digest matches the first claim's again, but that claim is retired.
    await note("Eevee ex (Reprint)");
    await note("Eevee ex");
    const replay = await service.recordEnrichment({
      accountId: "acc_seller",
      results: [
        {
          skuId: "7001001",
          evidenceDigest: first!.evidenceDigest,
          claim: first!.claim,
          outcome: { kind: "observed", facts: facts("7001001", { printing: "Normal" }) },
        },
      ],
    });
    expect(replay).toMatchObject({ matched: 0, stale: 1 });
    const [fresh] = await claimAll();
    expect(fresh).toMatchObject({ evidenceDigest: first!.evidenceDigest });
    expect(fresh!.claim).toBeGreaterThan(first!.claim + 1);
  });

  it("retires a claim on deferral, so replaying an incomplete result cannot push the retry out", async () => {
    const service = links();
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: [{ skuId: "7001001", listing: listing("Eevee ex") }],
    });
    const [work] = await claimAll();
    const incomplete = () =>
      service.recordEnrichment({
        accountId: "acc_seller",
        results: [
          {
            skuId: "7001001",
            evidenceDigest: work!.evidenceDigest,
            claim: work!.claim,
            outcome: { kind: "incomplete" },
          },
        ],
      });
    expect(await incomplete()).toMatchObject({ retrying: 1, stale: 0 });
    clock += 30_000;
    expect(await incomplete()).toMatchObject({ retrying: 0, stale: 1 });
    // Still due one backoff after the first deferral, not after the replay.
    clock += 31_000;
    expect((await claimAll()).map((entry) => entry.skuId)).toEqual(["7001001"]);
  });

  describe("one account-level answer about form instead of a question per SKU", () => {
    // A card blueprint like Catalog's seeded one: Form first, Condition only for raw cards.
    const graded = [{ dimensionId: "dim_form", optionIds: ["opt_graded"] }];
    const cardSchema = {
      canonicalDimensionOrder: [
        { dimensionId: "dim_form", dimensionName: "Form" },
        { dimensionId: "dim_condition", dimensionName: "Condition" },
        { dimensionId: "dim_grader", dimensionName: "Grading Company" },
        { dimensionId: "dim_grade", dimensionName: "Grade" },
      ],
      dimensions: [
        {
          dimensionId: "dim_form",
          dimensionName: "Form",
          required: true,
          appliesWhen: [],
          allowedOptions: [
            { optionId: "opt_raw", code: "raw", label: "Raw" },
            { optionId: "opt_graded", code: "graded", label: "Graded" },
          ],
        },
        {
          dimensionId: "dim_condition",
          dimensionName: "Condition",
          required: true,
          appliesWhen: [{ dimensionId: "dim_form", optionIds: ["opt_raw"] }],
          allowedOptions: [
            { optionId: "opt_nm", code: "near-mint", label: "Near Mint" },
            { optionId: "opt_ex", code: "excellent", label: "Excellent" },
          ],
        },
        {
          dimensionId: "dim_grader",
          dimensionName: "Grading Company",
          required: true,
          appliesWhen: graded,
          allowedOptions: [{ optionId: "opt_psa", code: "psa", label: "PSA" }],
        },
        {
          dimensionId: "dim_grade",
          dimensionName: "Grade",
          required: true,
          appliesWhen: graded,
          allowedOptions: [
            { optionId: "opt_10", code: "gem-mint-10", label: "Gem Mint 10" },
            { optionId: "opt_9", code: "mint-9", label: "Mint 9" },
          ],
        },
      ],
    };
    const skus = ["7002001", "7002002", "7002003"];

    beforeEach(async () => {
      await pools.inventory.query(
        // A Standard Set card: its Card Variant proves the Normal printing these SKUs report.
        `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema, card_variant)
         VALUES ('cat_card', 'en', 'Umbreon ex', 'active', $1::jsonb, 'Standard Set')`,
        [JSON.stringify(cardSchema)],
      );
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
         VALUES ('tcgplayer', 'product:630003', 'cat_card')`,
      );
    });

    async function listAndEnrich(service: ReturnType<typeof links>) {
      await service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: skus.map((skuId) => ({ skuId, listing: listing(`Card ${skuId}`) })),
      });
      const work = await claimAll();
      // TCGplayer reports only a condition: a raw Near Mint card and a PSA 10 slab a seller lists
      // under Near Mint or Lightly Played look the same, so none of them is stocked as raw yet.
      const conditions: Readonly<Record<string, string>> = {
        "7002001": "Near Mint",
        "7002002": "Near Mint",
        "7002003": "Lightly Played",
      };
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: work.map((entry) => ({
          skuId: entry.skuId,
          evidenceDigest: entry.evidenceDigest,
          claim: entry.claim,
          outcome: {
            kind: "observed" as const,
            facts: facts(entry.skuId, { productId: "630003", printing: "Normal", condition: conditions[entry.skuId]! }),
          },
        })),
      });
    }

    /** Pages through the awaiting list as `actorId`, `limit` SKUs a page, and returns the look it ended with. */
    async function lookThrough(service: ReturnType<typeof links>, actorId = "usr_1", limit = 20) {
      let page = await service.readReviewItems({ accountId: "acc_seller", group: "awaiting-form", actorId, limit });
      const shown = page.items.map((item) => item.skuId);
      while (page.nextCursor !== null) {
        page = await service.readReviewItems({
          accountId: "acc_seller",
          group: "awaiting-form",
          actorId,
          limit,
          cursor: page.nextCursor,
        });
        shown.push(...page.items.map((item) => item.skuId));
      }
      return { look: page.look ?? null, shown };
    }

    async function linkRow(skuId: string) {
      const result = await pools.inventory.query<{
        state: string;
        reason: string | null;
        product_id: string | null;
        form_evidence: unknown;
        raw_candidate: unknown;
        seller_marked_slab: boolean;
        claim_generation: string;
      }>(
        `SELECT state, reason, product_id, form_evidence, raw_candidate, seller_marked_slab, claim_generation
         FROM inventory_channel_sku_links
         WHERE account_id = 'acc_seller' AND sku_id = $1`,
        [skuId],
      );
      return result.rows[0]!;
    }

    /** Enriches every due SKU of the card with the facts `listAndEnrich` reports. */
    async function enrichDue(service: ReturnType<typeof links>) {
      const work = await claimAll();
      const conditions: Readonly<Record<string, string>> = {
        "7002001": "Near Mint",
        "7002002": "Near Mint",
        "7002003": "Lightly Played",
      };
      const results = work.map((entry) => ({
        skuId: entry.skuId,
        evidenceDigest: entry.evidenceDigest,
        claim: entry.claim,
        outcome: {
          kind: "observed" as const,
          facts: facts(entry.skuId, { productId: "630003", printing: "Normal", condition: conditions[entry.skuId]! }),
        },
      }));
      return { results, counts: await service.recordEnrichment({ accountId: "acc_seller", results }) };
    }

    /** Catalog sets (or, with null, clears) the card's variant, through Inventory's mirror projection. */
    async function setCardVariant(value: string | null) {
      const handlers = buildInventoryCatalogItemProjectionHandlers(pools.inventory);
      const type = value === null ? "catalog.catalog-item.field-value-cleared" : "catalog.catalog-item.field-value-set";
      const fieldId = catalogSeedIds.fields.cardVariant;
      clock += 1_000;
      await handlers[type]!(
        buildTransportEvent(type, value === null ? { fieldId } : { fieldId, value }, {
          id: `evt_variant_${clock}`,
          streamId: "catalog.item-cat_card",
          tenantId: "tnt_1",
          audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
          timing: { occurredAt: now(), recordedAt: now() },
        }),
      );
    }

    it("reopens the card's links and drops their raw Products when Catalog changes its variant", async () => {
      const service = links();
      await listAndEnrich(service);
      expect(await linkRow("7002001")).toMatchObject({
        state: "needs-you",
        reason: "confirm-raw-listings",
        raw_candidate: expect.objectContaining({ productId: expect.stringContaining("opt_raw") }),
      });
      const before = Number((await linkRow("7002001")).claim_generation);

      // Catalog now says this is the foil card: the raw Products computed for its Normal SKUs are stale.
      await setCardVariant("Standard Set Foil");
      for (const skuId of skus) {
        expect(await linkRow(skuId)).toMatchObject({
          state: "matching",
          reason: null,
          product_id: null,
          raw_candidate: null,
          form_evidence: null,
        });
      }
      expect(Number((await linkRow("7002001")).claim_generation)).toBe(before + 1);
      // Confirming raw listings now promotes nothing, and nothing reaches managed supply.
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 1,
        }),
      ).toEqual({ kind: "saved", revision: 2, moved: 0 });
      expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).toEqual([]);
      // Their facts are known, so nothing is read from TCGplayer again to match them.
      expect(await claimAll()).toEqual([]);
      expect(await service.hasEnrichmentWork({ accountId: "acc_seller" })).toBe(false);
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({
        matching: 3,
        excluded: 0,
      });
      // Matched again against the foil variant, the Normal SKUs are held out.
      expect(await service.rematchKnownFacts()).toBe(3);
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({ matched: 0, excluded: 3 });

      // An unchanged variant reopens nothing; Catalog correcting it back matches them again.
      await setCardVariant("Standard Set Foil");
      expect(await service.rematchKnownFacts()).toBe(0);
      await setCardVariant("Standard Set");
      expect(await service.rematchKnownFacts()).toBe(3);
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({ matched: 3, excluded: 0 });
      expect(await claimAll()).toEqual([]);
      expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).toHaveLength(3);
    });

    it("reopens matched links when Catalog clears the card's variant, so an earlier answer cannot land", async () => {
      const service = links();
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 0,
        }),
      ).toMatchObject({ kind: "saved" });
      await service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: skus.map((skuId) => ({ skuId, listing: listing(`Card ${skuId}`) })),
      });
      const first = await enrichDue(service);
      expect(first.counts).toMatchObject({ matched: 3 });

      await setCardVariant(null);
      expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).toEqual([]);
      // The earlier claim's result, replayed, is stale against the reopened links.
      expect(await service.recordEnrichment({ accountId: "acc_seller", results: first.results })).toMatchObject({
        matched: 0,
        stale: 3,
      });
      // With no variant nothing proves the Normal printing: each SKU asks the seller instead.
      expect(await service.rematchKnownFacts()).toBe(3);
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({ matched: 0, needsYou: 3 });
      expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).toEqual([]);
    });

    it("matches SKUs a raw answer reopens from the facts already read, without reading them again", async () => {
      const service = links();
      await setCardVariant(null);
      await listAndEnrich(service);
      // Nothing proves the printing, so the held SKUs have no raw Product to become.
      expect(await linkRow("7002001")).toMatchObject({ reason: "confirm-raw-listings", raw_candidate: null });
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 1,
        }),
      ).toEqual({ kind: "saved", revision: 2, moved: 3 });
      expect(await claimAll()).toEqual([]);
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({
        matching: 3,
        excluded: 0,
      });
      // A SKU set aside meanwhile waits until the seller includes it again.
      const revision = async (skuId: string) =>
        Number(
          (
            await pools.inventory.query<{ revision: string }>(
              "SELECT revision FROM inventory_channel_sku_links WHERE account_id = 'acc_seller' AND sku_id = $1",
              [skuId],
            )
          ).rows[0]!.revision,
        );
      const ignore = async (ignored: boolean) =>
        service.setIgnored({
          accountId: "acc_seller",
          skuId: "7002003",
          revision: await revision("7002003"),
          ignored,
        });
      expect(await ignore(true)).toMatchObject({ kind: "saved" });
      expect(await service.rematchKnownFacts()).toBe(2);
      expect(await service.rematchKnownFacts()).toBe(0);
      expect(await ignore(false)).toMatchObject({ kind: "saved" });
      expect(await service.rematchKnownFacts()).toBe(1);
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({
        needsYou: 3,
        matching: 0,
      });
      expect(await linkRow("7002001")).toMatchObject({ state: "needs-you", reason: "choose-printing" });
    });

    it("reads a SKU again when its stored facts are unreadable, and one failure keeps no other SKU waiting", async () => {
      const service = links();
      await listAndEnrich(service);
      await setCardVariant("Standard Set Foil");
      await pools.inventory.query(
        `UPDATE inventory_channel_sku_links SET facts = '{"skuId":"7002002"}'::jsonb WHERE sku_id = '7002002'`,
      );
      const catalogItems = createInventoryCatalogItemRuntime({ db: pools.inventory } as never);
      const failing = createInventoryChannelSkuLinkRuntime({
        db: pools.inventory,
        catalogItems: {
          getCatalogItem: catalogItems.getCatalogItem,
          getExternalCatalogItemReference: catalogItems.getExternalCatalogItemReference,
          getExternalProductReference: async (provider, key) => {
            if (key === "sku:7002001") throw new Error("synthetic catalog failure");
            return catalogItems.getExternalProductReference(provider, key);
          },
        },
        now,
      });
      await expect(failing.rematchKnownFacts()).rejects.toThrow("synthetic catalog failure");
      expect(await linkRow("7002001")).toMatchObject({ state: "matching" });
      expect(await linkRow("7002003")).toMatchObject({ state: "excluded" });
      expect((await claimAll()).map((work) => work.skuId)).toEqual(["7002002"]);
      // The failed SKU is leased, then due again by itself.
      expect(await service.rematchKnownFacts()).toBe(0);
      clock += 601_000;
      expect(await service.rematchKnownFacts()).toBe(1);
      expect(await linkRow("7002001")).toMatchObject({ state: "excluded" });
    });

    it("holds every SKU on one question until the seller says their listings are raw cards", async () => {
      const service = links();
      await listAndEnrich(service);
      const held = await service.readReview({ accountId: "acc_seller" });
      expect(held).toEqual({
        status: "needs-you",
        counts: { matched: 0, needsYou: 0, awaitingForm: 3, excluded: 0, matching: 0, answered: 0 },
        // Resolving the SKUs read the statement under lock, so its unanswered row now exists.
        form: { assertion: null, assertedAt: null, revision: 1, awaiting: 3 },
        needsYou: { items: [], nextCursor: null },
      });
      expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).toEqual([]);
      const awaiting = await service.readReviewItems({ accountId: "acc_seller", group: "awaiting-form" });
      expect(awaiting.items.map((item) => [item.skuId, item.reason])).toEqual(
        skus.map((skuId) => [skuId, "confirm-raw-listings"]),
      );

      // An answer against a statement that changed since it was read is refused.
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 7,
        }),
      ).toEqual({ kind: "refused", reason: "changed" });
      const before = Number((await linkRow("7002001")).claim_generation);
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 1,
        }),
      ).toEqual({ kind: "saved", revision: 2, moved: 3 });

      const confirmed = await service.readReview({ accountId: "acc_seller" });
      expect(confirmed).toMatchObject({
        status: "all-set",
        counts: { matched: 3, needsYou: 0, awaitingForm: 0, excluded: 0, matching: 0, answered: 0 },
        form: { assertion: "all-raw", assertedAt: now(), revision: 2, awaiting: 0 },
      });
      const matched = await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus });
      expect(new Map(matched.map((row) => [row.skuId, row.productId]))).toEqual(
        new Map([
          ["7002001", "cat_card::dim_form:opt_raw|dim_condition:opt_nm|dim_grader:-|dim_grade:-"],
          ["7002002", "cat_card::dim_form:opt_raw|dim_condition:opt_nm|dim_grader:-|dim_grade:-"],
          ["7002003", "cat_card::dim_form:opt_raw|dim_condition:opt_ex|dim_grader:-|dim_grade:-"],
        ]),
      );
      // The audit trail names the seller's dated statement, not an inference from the condition.
      expect(await linkRow("7002001")).toMatchObject({
        state: "matched",
        form_evidence: { source: "seller-confirmed-raw", assertion: "all-raw", assertedAt: now() },
      });
      expect(Number((await linkRow("7002001")).claim_generation)).toBe(before + 1);
    });

    async function stockGradedUnit() {
      await pools.inventory.query(
        `INSERT INTO inventory_storage_locations (storage_location_id, account_id, name, ship_from_code)
         VALUES ('loc_1', 'acc_seller', 'Case', 'home')`,
      );
      await pools.inventory.query(
        `INSERT INTO inventory_items
           (item_id, account_id, catalog_catalog_item_id, product_id, graded_card, storage_location_id, total_quantity)
         VALUES ('itm_slab', 'acc_seller', 'cat_card', 'cat_card::dim_form:opt_graded|dim_condition:-|dim_grader:opt_psa|dim_grade:opt_10',
           '{"company":"psa","grade":"10"}'::jsonb, 'loc_1', 1)`,
      );
    }

    it.each(["all-raw", "raw-except-marked"] as const)(
      "reopens every SKU %s matched, with a fresh claim generation, when the seller takes it back",
      async (assertion) => {
        const service = links();
        await listAndEnrich(service);
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion,
          revision: 0,
          look: (await lookThrough(service)).look,
        });
        expect((await service.readReview({ accountId: "acc_seller" })).counts.matched).toBe(3);
        const before = Number((await linkRow("7002003")).claim_generation);
        clock += 60_000;
        expect(
          await service.setFormAssertion({ accountId: "acc_seller", actorId: "usr_1", assertion: null, revision: 2 }),
        ).toEqual({ kind: "saved", revision: 3, moved: 3 });
        expect(await service.readReview({ accountId: "acc_seller" })).toMatchObject({
          status: "needs-you",
          counts: { matched: 0, awaitingForm: 3 },
          form: { assertion: null, assertedAt: null, revision: 3, awaiting: 3 },
        });
        expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).toEqual([]);
        expect(await linkRow("7002003")).toMatchObject({
          state: "needs-you",
          reason: "confirm-raw-listings",
          product_id: null,
          form_evidence: null,
        });
        expect(Number((await linkRow("7002003")).claim_generation)).toBe(before + 1);
        // Confirming again restores the same Products from what revocation kept.
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 3,
        });
        expect(
          (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: ["7002003"] })).map(
            (row) => row.productId,
          ),
        ).toEqual(["cat_card::dim_form:opt_raw|dim_condition:opt_ex|dim_grader:-|dim_grade:-"]);
      },
    );

    it("drops the kept raw Product when a revoked SKU's listing changes, so it never resolves from old evidence", async () => {
      const service = links();
      await listAndEnrich(service);
      await service.setFormAssertion({ accountId: "acc_seller", actorId: "usr_1", assertion: "all-raw", revision: 1 });
      await service.setFormAssertion({ accountId: "acc_seller", actorId: "usr_1", assertion: null, revision: 2 });
      // Revocation keeps each SKU's raw Product for a later confirmation.
      expect(await linkRow("7002001")).toMatchObject({
        state: "needs-you",
        reason: "confirm-raw-listings",
        raw_candidate: { productId: "cat_card::dim_form:opt_raw|dim_condition:opt_nm|dim_grader:-|dim_grade:-" },
      });
      // The listing changes: the kept Product came from the old evidence and goes with it.
      await service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [{ skuId: "7002001", listing: listing("Relisted 7002001") }],
      });
      expect(await linkRow("7002001")).toMatchObject({ state: "matching", raw_candidate: null, form_evidence: null });
      // Confirming raw now moves only the two SKUs still held; the changed one waits for its new facts.
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 3,
        }),
      ).toEqual({ kind: "saved", revision: 4, moved: 2 });
      expect(await linkRow("7002001")).toMatchObject({ state: "matching", product_id: null, raw_candidate: null });
      expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: ["7002001"] })).toEqual([]);
      // Its new facts (now Lightly Played) decide its Product, not the Near Mint one it had before.
      const [work] = await claimAll();
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: [
          {
            skuId: "7002001",
            evidenceDigest: work!.evidenceDigest,
            claim: work!.claim,
            outcome: {
              kind: "observed",
              facts: facts("7002001", { productId: "630003", printing: "Normal", condition: "Lightly Played" }),
            },
          },
        ],
      });
      expect(
        (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: ["7002001"] })).map(
          (row) => row.productId,
        ),
      ).toEqual(["cat_card::dim_form:opt_raw|dim_condition:opt_ex|dim_grader:-|dim_grade:-"]);
    });

    it("confirms the rest are raw only for what this reviewer was shown, in order, and asks about the rest", async () => {
      const service = links();
      await listAndEnrich(service);
      await service.setFormAssertion({
        accountId: "acc_seller",
        actorId: "usr_1",
        assertion: "some-graded",
        revision: 0,
      });
      const confirm = (actorId: string, look: string | null | undefined) =>
        service.setFormAssertion({
          accountId: "acc_seller",
          actorId,
          assertion: "raw-except-marked",
          revision: 2,
          look: look ?? null,
        });
      // Without a look nothing is confirmed, and an id that is not a look is none.
      expect(await confirm("usr_1", null)).toEqual({ kind: "refused", reason: "unseen" });
      expect(await confirm("usr_1", "not-a-look")).toEqual({ kind: "refused", reason: "unseen" });
      // A first manager looks through the list a page at a time.
      const first = await lookThrough(service, "usr_1", 1);
      expect(first.shown).toEqual(skus);
      // A second manager opens the first one's last-page link: they see only 7002003, and the
      // link proves nothing for them, with the first manager's look or without one.
      const lastPage = await service.readReviewItems({
        accountId: "acc_seller",
        group: "awaiting-form",
        actorId: "usr_2",
        limit: 1,
        cursor: "7002002",
      });
      expect(lastPage.items.map((item) => item.skuId)).toEqual(["7002003"]);
      expect(lastPage.look).toBeNull();
      expect(await confirm("usr_2", first.look)).toEqual({ kind: "refused", reason: "unseen" });
      // Nor does a look that skipped ahead or stopped before the last page.
      const started = await service.readReviewItems({
        accountId: "acc_seller",
        group: "awaiting-form",
        actorId: "usr_2",
        limit: 1,
      });
      const skipped = await service.readReviewItems({
        accountId: "acc_seller",
        group: "awaiting-form",
        actorId: "usr_2",
        limit: 1,
        cursor: "7002002",
      });
      expect(skipped.look).toBeNull();
      expect(await confirm("usr_2", started.look)).toEqual({ kind: "refused", reason: "unseen" });
      // The refusals changed nothing.
      expect(await service.readReview({ accountId: "acc_seller" })).toMatchObject({
        counts: { matched: 0, awaitingForm: 3 },
        form: { assertion: "some-graded", revision: 2 },
      });

      // A new listing is held on the question after the first manager looked.
      clock += 60_000;
      await service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [{ skuId: "7002004", listing: listing("Card 7002004") }],
      });
      const [work] = await claimAll();
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: [
          {
            skuId: "7002004",
            evidenceDigest: work!.evidenceDigest,
            claim: work!.claim,
            outcome: {
              kind: "observed",
              facts: facts("7002004", { productId: "630003", printing: "Normal", condition: "Near Mint" }),
            },
          },
        ],
      });
      const looked = await lookThrough(service, "usr_1", 20);
      expect(looked.shown).toContain("7002004");
      // Reading the list from its first page again adds to the first manager's look rather than
      // replacing it; it now shows 7002004 too, and confirms what it showed.
      expect(looked.look).toBe(first.look);
      await service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [{ skuId: "7002005", listing: listing("Card 7002005") }],
      });
      const [late] = await claimAll();
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: [
          {
            skuId: "7002005",
            evidenceDigest: late!.evidenceDigest,
            claim: late!.claim,
            outcome: {
              kind: "observed",
              facts: facts("7002005", { productId: "630003", printing: "Normal", condition: "Near Mint" }),
            },
          },
        ],
      });
      // 7002005 was held after the look: the answer is refused, changing nothing, and the look stays.
      expect(await confirm("usr_1", looked.look)).toEqual({ kind: "refused", reason: "unseen" });
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({
        matched: 0,
        awaitingForm: 5,
      });
      const seenAll = await lookThrough(service, "usr_1", 20);
      expect(seenAll.look).toBe(first.look);
      expect(seenAll.shown).toContain("7002005");
      expect(await confirm("usr_1", seenAll.look)).toEqual({ kind: "saved", revision: 3, moved: 5 });
      expect(
        (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: [...skus, "7002004", "7002005"] }))
          .map((row) => row.skuId)
          .sort(),
      ).toEqual([...skus, "7002004", "7002005"]);
      // A look is used once.
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "raw-except-marked",
          revision: 3,
          look: seenAll.look,
        }),
      ).toEqual({ kind: "refused", reason: "unseen" });
    });

    it.each(["all-raw", "raw-except-marked"] as const)(
      "never makes a listing the seller set aside raw with %s, and decides it by that answer once it is included again",
      async (assertion) => {
        const service = links();
        await listAndEnrich(service);
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "some-graded",
          revision: 0,
        });
        const [aside] = (await service.readReviewItems({ accountId: "acc_seller", group: "awaiting-form" })).items;
        expect(aside!.skuId).toBe("7002001");
        expect(
          await service.setIgnored({
            accountId: "acc_seller",
            skuId: "7002001",
            revision: aside!.revision,
            ignored: true,
          }),
        ).toMatchObject({ kind: "saved" });
        const looked = await lookThrough(service);
        expect(looked.shown).toEqual(["7002002", "7002003"]);
        expect(
          await service.setFormAssertion({
            accountId: "acc_seller",
            actorId: "usr_1",
            assertion,
            revision: 2,
            look: assertion === "raw-except-marked" ? looked.look : null,
          }),
        ).toEqual({ kind: "saved", revision: 3, moved: 2 });
        expect(await linkRow("7002001")).toMatchObject({
          state: "needs-you",
          reason: "confirm-raw-listings",
          product_id: null,
        });

        // Included again: asked about by itself, unless the seller said that every listing is raw.
        const [held] = (await service.readReviewItems({ accountId: "acc_seller", group: "excluded" })).items;
        expect(held!.skuId).toBe("7002001");
        expect(
          await service.setIgnored({
            accountId: "acc_seller",
            skuId: "7002001",
            revision: held!.revision,
            ignored: false,
          }),
        ).toMatchObject({ kind: "saved" });
        if (assertion === "all-raw") {
          expect(await linkRow("7002001")).toMatchObject({ state: "matching", reason: null, raw_candidate: null });
          expect(await service.rematchKnownFacts()).toBe(1);
          expect(await linkRow("7002001")).toMatchObject({
            state: "matched",
            form_evidence: { source: "seller-confirmed-raw", assertion: "all-raw" },
          });
          return;
        }
        expect(await linkRow("7002001")).toMatchObject({
          state: "needs-you",
          reason: "choose-form",
          raw_candidate: null,
        });
        expect(
          (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).map((row) => row.skuId).sort(),
        ).toEqual(["7002002", "7002003"]);
        const review = await service.readReview({ accountId: "acc_seller" });
        expect(review.needsYou.items.map((item) => [item.skuId, item.reason])).toEqual([["7002001", "choose-form"]]);
      },
    );

    /** Lists and enriches more SKUs of the same raw-or-slab card, so each is held on the question. */
    async function holdMore(service: ReturnType<typeof links>, skuIds: readonly string[]) {
      await service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: skuIds.map((skuId) => ({ skuId, listing: listing(`Card ${skuId}`) })),
      });
      const work = await claimAll();
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: work.map((entry) => ({
          skuId: entry.skuId,
          evidenceDigest: entry.evidenceDigest,
          claim: entry.claim,
          outcome: {
            kind: "observed" as const,
            facts: facts(entry.skuId, { productId: "630003", printing: "Normal", condition: "Near Mint" }),
          },
        })),
      });
    }

    it("stops a finished look from confirming once more listings are held, until the seller pages to the new end", async () => {
      const service = links();
      await listAndEnrich(service);
      await service.setFormAssertion({
        accountId: "acc_seller",
        actorId: "usr_1",
        assertion: "some-graded",
        revision: 0,
      });
      const read = (cursor: string | null) =>
        service.readReviewItems({
          accountId: "acc_seller",
          group: "awaiting-form",
          actorId: "usr_1",
          limit: 5,
          cursor,
        });
      const finished = await read(null);
      expect(finished).toMatchObject({ nextCursor: null, lookComplete: true });
      // Matching goes on during a first import: four more listings are held on the question.
      await holdMore(service, ["7002004", "7002005", "7002006", "7002007"]);
      // The first page is now full and goes on: the look is not complete, and "the rest are raw" is refused.
      const again = await read(null);
      expect(again).toMatchObject({ look: finished.look, nextCursor: "7002005", lookComplete: false });
      const confirm = () =>
        service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "raw-except-marked",
          revision: 2,
          look: finished.look ?? null,
        });
      expect(await confirm()).toEqual({ kind: "refused", reason: "unseen" });
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({ awaitingForm: 7 });
      // Paging on to the new end completes it, and then every listing is confirmed raw.
      expect(await read("7002005")).toMatchObject({ look: finished.look, nextCursor: null, lookComplete: true });
      expect(await confirm()).toEqual({ kind: "saved", revision: 3, moved: 7 });
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({
        matched: 7,
        needsYou: 0,
        awaitingForm: 0,
      });
    });

    it("puts a listing the raw answer asked about by itself back on the one question when the answer is taken back", async () => {
      const service = links();
      await listAndEnrich(service);
      await service.setFormAssertion({
        accountId: "acc_seller",
        actorId: "usr_1",
        assertion: "some-graded",
        revision: 0,
      });
      const looked = await lookThrough(service);
      // 7002001 changes after the seller saw it (set aside and included again), so it is asked about by itself.
      for (const ignored of [true, false]) {
        const { revision } = (
          await pools.inventory.query<{ revision: string }>(
            "SELECT revision FROM inventory_channel_sku_links WHERE account_id = 'acc_seller' AND sku_id = '7002001'",
          )
        ).rows[0]!;
        await service.setIgnored({ accountId: "acc_seller", skuId: "7002001", revision: Number(revision), ignored });
      }
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "raw-except-marked",
          revision: 2,
          look: looked.look,
        }),
      ).toEqual({ kind: "saved", revision: 3, moved: 3 });
      expect(await linkRow("7002001")).toMatchObject({ state: "needs-you", reason: "choose-form" });
      // Taking the answer back returns every listing to the one question, that one included.
      expect(
        await service.setFormAssertion({ accountId: "acc_seller", actorId: "usr_1", assertion: null, revision: 3 }),
      ).toEqual({ kind: "saved", revision: 4, moved: 3 });
      expect(await linkRow("7002001")).toMatchObject({ state: "needs-you", reason: "confirm-raw-listings" });
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({
        matched: 0,
        needsYou: 0,
        awaitingForm: 3,
      });
    });

    it("keeps a reviewer's progress when they read a page again or reload the first, until the look expires", async () => {
      const service = links();
      await listAndEnrich(service);
      await service.setFormAssertion({
        accountId: "acc_seller",
        actorId: "usr_1",
        assertion: "some-graded",
        revision: 0,
      });
      const read = (cursor: string | null) =>
        service.readReviewItems({
          accountId: "acc_seller",
          group: "awaiting-form",
          actorId: "usr_1",
          limit: 1,
          cursor,
        });
      const first = await read(null);
      expect(first).toMatchObject({ nextCursor: "7002001", lookComplete: false });
      // A hover or Back reads the first page again, then the seller pages on: the same look throughout.
      // (A page size that divides the list ends with an empty page, which reaches the end.)
      for (const cursor of [null, "7002001", null, "7002001", "7002002", "7002003"]) {
        const page = await read(cursor);
        expect(page.look).toBe(first.look);
        expect(page.lookComplete).toBe(cursor === "7002003");
      }
      // Reloading the review from its first page after reaching the end keeps the look complete.
      expect(await read(null)).toMatchObject({ look: first.look, lookComplete: true });
      expect(await read("7002001")).toMatchObject({ look: first.look, lookComplete: true });

      // A day after its last page the look has expired: it confirms nothing, and the first page starts a new one.
      clock += 25 * 60 * 60 * 1000;
      const confirm = (look: string | null | undefined) =>
        service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "raw-except-marked",
          revision: 2,
          look: look ?? null,
        });
      expect(await confirm(first.look)).toEqual({ kind: "refused", reason: "unseen" });
      expect(await read("7002001")).toMatchObject({ look: null });
      const again = await lookThrough(service, "usr_1", 1);
      expect(again.look).not.toBe(first.look);
      expect(
        Number(
          (await pools.inventory.query("SELECT count(*) AS n FROM inventory_channel_sku_review_looks")).rows[0]!.n,
        ),
      ).toBe(1);
      expect(await confirm(again.look)).toEqual({ kind: "saved", revision: 3, moved: 3 });
    });

    it("includes a set-aside listing again only under the statement as it commits, never stranding it", async () => {
      const service = links();
      await listAndEnrich(service);
      await service.setFormAssertion({
        accountId: "acc_seller",
        actorId: "usr_1",
        assertion: "some-graded",
        revision: 0,
      });
      const [aside] = (await service.readReviewItems({ accountId: "acc_seller", group: "awaiting-form" })).items;
      await service.setIgnored({
        accountId: "acc_seller",
        skuId: aside!.skuId,
        revision: aside!.revision,
        ignored: true,
      });
      const { revision } = (
        await pools.inventory.query<{ revision: string }>(
          "SELECT revision FROM inventory_channel_sku_links WHERE account_id = 'acc_seller' AND sku_id = $1",
          [aside!.skuId],
        )
      ).rows[0]!;
      // A raw statement is being made while the seller includes the listing again: the inclusion
      // waits for it and then has the listing matched by it, rather than leaving it on a question that
      // was already answered.
      const client = await pools.inventory.connect();
      let including: Promise<unknown> | null = null;
      let settled = false;
      try {
        await client.query("BEGIN");
        await client.query(
          `SELECT 1 FROM inventory_channel_sku_form_assertions WHERE account_id = 'acc_seller' FOR UPDATE`,
        );
        including = service.setIgnored({
          accountId: "acc_seller",
          skuId: aside!.skuId,
          revision: Number(revision),
          ignored: false,
        });
        void including.then(
          () => (settled = true),
          () => (settled = true),
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(settled).toBe(false);
        await client.query(
          `UPDATE inventory_channel_sku_form_assertions
           SET assertion = 'all-raw', asserted_at = $1, asserted_by = 'usr_2', revision = revision + 1
           WHERE account_id = 'acc_seller'`,
          [now()],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      // The answer names the revision the listing has now, so the seller can act on it again.
      expect(await including!).toEqual({ kind: "saved", ignored: false, revision: Number(revision) + 2 });
      expect(await linkRow(aside!.skuId)).toMatchObject({ state: "matching", reason: null, raw_candidate: null });
      expect(await service.rematchKnownFacts()).toBe(1);
      expect(await linkRow(aside!.skuId)).toMatchObject({ state: "matched" });
    });

    it("lets the seller mark the slabs and then confirm the rest are raw in one step", async () => {
      const service = links();
      await listAndEnrich(service);
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "some-graded",
          revision: 0,
        }),
      ).toEqual({ kind: "saved", revision: 2, moved: 0 });
      const awaiting = await service.readReviewItems({
        accountId: "acc_seller",
        group: "awaiting-form",
        actorId: "usr_1",
      });
      const slab = awaiting.items.find((item) => item.skuId === "7002003")!;
      expect(slab.action).toEqual({
        kind: "choose-option",
        dimensionId: "dim_form",
        dimensionName: "Form",
        options: [
          { optionId: "opt_raw", label: "Raw" },
          { optionId: "opt_graded", label: "Graded" },
        ],
      });
      expect(
        await service.answer({
          accountId: "acc_seller",
          skuId: "7002003",
          revision: slab.revision,
          optionId: "opt_graded",
        }),
      ).toMatchObject({ kind: "answered", state: "needs-you" });
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "raw-except-marked",
          revision: 2,
          look: awaiting.look ?? null,
        }),
      ).toEqual({ kind: "saved", revision: 3, moved: 2 });
      const review = await service.readReview({ accountId: "acc_seller" });
      expect(review.counts).toMatchObject({ matched: 2, needsYou: 1, awaitingForm: 0, excluded: 0, matching: 0 });
      // The marked slab now asks for its grading details; it was never stocked as raw.
      expect(
        review.needsYou.items.map((item) => [
          item.skuId,
          item.action.kind === "choose-option" && item.action.dimensionId,
        ]),
      ).toEqual([["7002003", "dim_grader"]]);
      expect(
        (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).map((row) => row.skuId).sort(),
      ).toEqual(["7002001", "7002002"]);
      expect(await linkRow("7002003")).toMatchObject({ seller_marked_slab: true });

      // The listings change (a display-only rename). Everything derived from the old evidence goes,
      // but the seller's slab mark stays: the marked PSA 10 is asked about again, never made raw.
      await service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: ["7002001", "7002003"].map((skuId) => ({ skuId, listing: listing(`Renamed ${skuId}`) })),
      });
      expect(await linkRow("7002001")).toMatchObject({
        state: "matching",
        product_id: null,
        form_evidence: null,
        raw_candidate: null,
        seller_marked_slab: false,
      });
      expect(await linkRow("7002003")).toMatchObject({
        state: "matching",
        form_evidence: null,
        raw_candidate: null,
        seller_marked_slab: true,
      });
      const work = await claimAll();
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: work.map((entry) => ({
          skuId: entry.skuId,
          evidenceDigest: entry.evidenceDigest,
          claim: entry.claim,
          outcome: {
            kind: "observed" as const,
            facts: facts(entry.skuId, {
              productId: "630003",
              printing: "Normal",
              condition: entry.skuId === "7002003" ? "Lightly Played" : "Near Mint",
            }),
          },
        })),
      });
      expect(await linkRow("7002001")).toMatchObject({
        state: "matched",
        form_evidence: { source: "seller-confirmed-raw", assertion: "raw-except-marked" },
      });
      expect(await linkRow("7002003")).toMatchObject({ state: "needs-you", reason: "choose-form", product_id: null });
      expect(
        (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).map((row) => row.skuId).sort(),
      ).toEqual(["7002001", "7002002"]);
    });

    it("rechecks graded stock when the seller confirms raw, so a cached raw Product is not promoted", async () => {
      const service = links();
      await listAndEnrich(service);
      expect((await service.readReview({ accountId: "acc_seller" })).counts.awaitingForm).toBe(3);
      const { look } = await lookThrough(service);
      // A graded unit of the card arrives after the SKUs were enriched, held and shown.
      await stockGradedUnit();
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "raw-except-marked",
          revision: 1,
          look,
        }),
      ).toEqual({ kind: "saved", revision: 2, moved: 3 });
      const review = await service.readReview({ accountId: "acc_seller" });
      expect(review.counts).toMatchObject({ matched: 0, needsYou: 3, awaitingForm: 0, excluded: 0, matching: 0 });
      expect(review.needsYou.items.map((item) => [item.reason, item.action.kind])).toEqual(
        skus.map(() => ["choose-form", "choose-option"]),
      );
      expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).toEqual([]);
      expect(await linkRow("7002001")).toMatchObject({ raw_candidate: null });
    });

    it("matches every listing of a card the seller also stocks graded once they say all are raw", async () => {
      const service = links();
      await stockGradedUnit();
      await listAndEnrich(service);
      // Nothing is said yet, so each of them may be that slab. One is marked, one is set aside.
      expect(await linkRow("7002003")).toMatchObject({ state: "needs-you", reason: "choose-form" });
      const items = (await service.readReview({ accountId: "acc_seller" })).needsYou.items;
      await service.answer({
        accountId: "acc_seller",
        skuId: "7002001",
        revision: items[0]!.revision,
        optionId: "opt_graded",
      });
      await service.setIgnored({
        accountId: "acc_seller",
        skuId: "7002002",
        revision: items[1]!.revision,
        ignored: true,
      });
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 1,
        }),
      ).toEqual({ kind: "saved", revision: 2, moved: 1 });
      expect(await service.rematchKnownFacts()).toBe(1);
      expect(await linkRow("7002003")).toMatchObject({
        state: "matched",
        form_evidence: { source: "seller-confirmed-raw", assertion: "all-raw" },
      });
      expect(await linkRow("7002001")).toMatchObject({ state: "needs-you", reason: "choose-details" });
      expect(await linkRow("7002002")).toMatchObject({ state: "needs-you", reason: "choose-form" });
      // What the connector reads later is matched at once.
      await holdMore(service, ["7002004"]);
      expect(await linkRow("7002004")).toMatchObject({ state: "matched" });
    });

    it("takes back, with the next export, the questions an earlier release asked after all raw", async () => {
      const service = links();
      await stockGradedUnit();
      await listAndEnrich(service);
      await pools.inventory.query(
        `UPDATE inventory_channel_sku_form_assertions SET assertion = 'all-raw', asserted_at = $1, asserted_by = 'usr_1'
         WHERE account_id = 'acc_seller'`,
        [now()],
      );
      await pools.inventory.query(
        "UPDATE inventory_channel_sku_links SET seller_marked_slab = true WHERE sku_id = '7002001'",
      );
      const exported = () =>
        service.noteListedSkus({
          accountId: "acc_seller",
          connectionId: "conn_1",
          listings: skus.map((skuId) => ({ skuId, listing: listing(`Card ${skuId}`) })),
        });
      expect(await exported()).toEqual({ opened: 0 });
      expect(await service.rematchKnownFacts()).toBe(2);
      const settled = await Promise.all(skus.map(linkRow));
      expect(settled.map((row) => [row.state, row.reason])).toEqual([
        ["needs-you", "choose-form"],
        ["matched", null],
        ["matched", null],
      ]);
      // Another export finds nothing to take back.
      await exported();
      expect(await Promise.all(skus.map(linkRow))).toEqual(settled);
    });

    it("leaves a question alone when the seller stops saying all raw while an export takes questions back", async () => {
      await stockGradedUnit();
      await listAndEnrich(links());
      const say = (assertion: string) =>
        pools.inventory.query(
          `UPDATE inventory_channel_sku_form_assertions
           SET assertion = $1, asserted_at = $2, asserted_by = 'usr_1', revision = revision + 1
           WHERE account_id = 'acc_seller'`,
          [assertion, now()],
        );
      await say("all-raw");
      const before = await Promise.all(skus.map(linkRow));
      let found = 0;
      const db = {
        query: async (text: string, params?: unknown[]) => {
          const result = await pools.inventory.query(text, params as never);
          if (text.includes("statement.assertion = 'all-raw'")) {
            found += result.rows.length;
            await say("raw-except-marked");
          }
          return result;
        },
        connect: () => pools.inventory.connect(),
      } as unknown as PgTransactionalPool;
      await links(db).noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: skus.map((skuId) => ({ skuId, listing: listing(`Card ${skuId}`) })),
      });
      expect(found).toBe(3);
      expect(await Promise.all(skus.map(linkRow))).toEqual(before);
    });

    it("lets the seller start a listing over, linked or not, and decides it without their earlier answers", async () => {
      const service = links();
      await listAndEnrich(service);
      const of = async (group: "needs-you" | "awaiting-form" | "answered", skuId: string) =>
        (await service.readReviewItems({ accountId: "acc_seller", group })).items.find((item) => item.skuId === skuId)!;
      const answer = async (group: "needs-you" | "awaiting-form", skuId: string, optionId: string) => {
        const { revision } = await of(group, skuId);
        return service.answer({ accountId: "acc_seller", skuId, revision, optionId });
      };
      const startOver = (skuId: string, revision: number) =>
        service.startOver({ accountId: "acc_seller", skuId, revision });

      // Nothing was answered yet, so there is nothing to take back.
      const held = await of("awaiting-form", "7002001");
      expect(held).not.toHaveProperty("answers");
      expect(await startOver("7002001", held.revision)).toEqual({ kind: "refused", reason: "not-asked" });

      // A wrong click: it says so, and setting it aside and back forgets nothing.
      await answer("awaiting-form", "7002001", "opt_graded");
      for (const ignored of [true, false]) {
        const revision = (await of("needs-you", "7002001"))?.revision ?? held.revision + 2;
        await service.setIgnored({ accountId: "acc_seller", skuId: "7002001", revision, ignored });
      }
      const wrong = await of("needs-you", "7002001");
      expect(wrong).toMatchObject({ reason: "choose-details", answers: ["Graded"] });
      expect(await startOver("7002001", wrong.revision)).toEqual({
        kind: "answered",
        state: "needs-you",
        revision: wrong.revision + 1,
      });
      expect(await linkRow("7002001")).toMatchObject({ reason: "confirm-raw-listings", seller_marked_slab: false });
      // The same request again changes nothing.
      expect(await startOver("7002001", wrong.revision)).toEqual({ kind: "refused", reason: "changed" });

      // Answered to the end, it is linked and listed with what was answered.
      await answer("awaiting-form", "7002001", "opt_graded");
      await answer("needs-you", "7002001", "opt_psa");
      await answer("needs-you", "7002001", "opt_10");
      await service.setFormAssertion({
        accountId: "acc_seller",
        actorId: "usr_1",
        assertion: "all-raw",
        revision: 1,
      });
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({ matched: 3, answered: 1 });
      const linked = (await service.readReviewItems({ accountId: "acc_seller", group: "answered" })).items;
      expect(linked).toEqual([
        {
          skuId: "7002001",
          revision: expect.any(Number),
          listing: listing("Card 7002001"),
          reason: "linked",
          action: { kind: "ignore" },
          answers: ["Graded", "PSA", "Gem Mint 10"],
        },
      ]);
      // All are raw by now, so without that answer it is raw as well.
      expect(await startOver("7002001", linked[0]!.revision)).toMatchObject({ kind: "answered", state: "matched" });
      expect(await linkRow("7002001")).toMatchObject({
        state: "matched",
        seller_marked_slab: false,
        form_evidence: { source: "seller-confirmed-raw" },
      });
      expect((await service.readReview({ accountId: "acc_seller" })).counts).toMatchObject({ matched: 3, answered: 0 });
      expect(await service.startOver({ accountId: "acc_other", skuId: "7002001", revision: 1 })).toEqual({
        kind: "refused",
        reason: "changed",
      });
    });

    /**
     * The Inventory pool, except that the first graded-stock read made outside a transaction waits
     * until released after it returns: the moment enrichment has read "no graded stock".
     */
    function pausedAfterGradedRead() {
      const base = pools.inventory;
      let markReached!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (markReached = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      let armed = true;
      const db = {
        query: async (text: string, params?: unknown[]) => {
          const result = await base.query(text, params as never);
          if (armed && typeof text === "string" && text.includes("graded_item")) {
            armed = false;
            markReached();
            await gate;
          }
          return result;
        },
        connect: () => base.connect(),
      } as unknown as PgTransactionalPool;
      return { db, reached, release };
    }

    it.each([
      ["before enrichment reads the statement", true],
      ["after enrichment has read it", false],
    ] as const)(
      "never matches raw when graded stock arrives during enrichment and the seller confirms raw %s",
      async (_when, confirmFirst) => {
        const service = links();
        await service.noteListedSkus({
          accountId: "acc_seller",
          connectionId: "conn_1",
          listings: [{ skuId: "7002001", listing: listing("Card 7002001") }],
        });
        if (confirmFirst) {
          expect(
            await service.setFormAssertion({
              accountId: "acc_seller",
              actorId: "usr_1",
              assertion: "raw-except-marked",
              revision: 0,
              look: (await lookThrough(service)).look,
            }),
          ).toMatchObject({ kind: "saved", moved: 0 });
        }
        const [work] = await claimAll();
        const paused = pausedAfterGradedRead();
        const enrichment = links(paused.db).recordEnrichment({
          accountId: "acc_seller",
          results: [
            {
              skuId: "7002001",
              evidenceDigest: work!.evidenceDigest,
              claim: work!.claim,
              outcome: {
                kind: "observed",
                facts: facts("7002001", { productId: "630003", printing: "Normal", condition: "Near Mint" }),
              },
            },
          ],
        });
        await paused.reached;
        // Enrichment has read "no graded stock"; a graded unit of the card now arrives.
        await stockGradedUnit();
        if (!confirmFirst) {
          // Nothing is held on the statement yet, so confirming raw moves no link.
          expect(
            await service.setFormAssertion({
              accountId: "acc_seller",
              actorId: "usr_1",
              assertion: "raw-except-marked",
              revision: 0,
              look: (await lookThrough(service)).look,
            }),
          ).toEqual({ kind: "saved", revision: 2, moved: 0 });
        }
        paused.release();
        expect(await enrichment).toMatchObject({ matched: 0, needsYou: 1 });
        expect(await linkRow("7002001")).toMatchObject({ state: "needs-you", reason: "choose-form", product_id: null });
        expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: ["7002001"] })).toEqual([]);
      },
    );

    it("takes a raw match out of managed supply when a renewed raw statement meets graded stock", async () => {
      const service = links();
      await listAndEnrich(service);
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "all-raw",
          revision: 1,
        }),
      ).toEqual({ kind: "saved", revision: 2, moved: 3 });
      const confirmedAt = now();
      await stockGradedUnit();
      clock += 60_000;
      expect(
        await service.setFormAssertion({
          accountId: "acc_seller",
          actorId: "usr_1",
          assertion: "raw-except-marked",
          revision: 2,
          look: (await lookThrough(service)).look,
        }),
      ).toEqual({ kind: "saved", revision: 3, moved: 3 });
      const review = await service.readReview({ accountId: "acc_seller" });
      expect(review.counts).toMatchObject({ matched: 0, needsYou: 3, awaitingForm: 0, excluded: 0, matching: 0 });
      expect(
        review.needsYou.items.map((item) => [
          item.reason,
          item.action.kind === "choose-option" && item.action.dimensionId,
        ]),
      ).toEqual(skus.map(() => ["choose-form", "dim_form"]));
      expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).toEqual([]);
      // The product is gone; the statement it was matched on stays as history.
      expect(await linkRow("7002003")).toMatchObject({
        state: "needs-you",
        product_id: null,
        raw_candidate: null,
        form_evidence: { source: "seller-confirmed-raw", assertion: "all-raw", assertedAt: confirmedAt },
      });
      // Answering Raw for one SKU is the seller's own evidence and stocks it again.
      const item = review.needsYou.items.find((candidate) => candidate.skuId === "7002001")!;
      expect(
        await service.answer({
          accountId: "acc_seller",
          skuId: "7002001",
          revision: item.revision,
          optionId: "opt_raw",
        }),
      ).toMatchObject({ kind: "answered", state: "matched" });
      expect(await linkRow("7002001")).toMatchObject({ state: "matched", form_evidence: { source: "seller-answer" } });
    });

    it("asks about a SKU itself when the seller already stocks a graded unit of that card", async () => {
      await stockGradedUnit();
      const service = links();
      await service.setFormAssertion({
        accountId: "acc_seller",
        actorId: "usr_1",
        assertion: "raw-except-marked",
        revision: 0,
        look: (await lookThrough(service)).look,
      });
      await listAndEnrich(service);
      const review = await service.readReview({ accountId: "acc_seller" });
      expect(review.counts).toMatchObject({ matched: 0, needsYou: 3, awaitingForm: 0 });
      expect(review.needsYou.items.every((item) => item.reason === "choose-form")).toBe(true);
    });
  });

  it("holds link creation and changes behind a stock commit's SKU fence, and the commit behind them", async () => {
    const service = links();
    const reference = { providerKey: "tcgplayer", externalKey: "sku:7001001" };
    const pause = () => new Promise((resolve) => setTimeout(resolve, 300));
    function watch<T>(promise: Promise<T>) {
      let settled = false;
      void promise.then(
        () => (settled = true),
        () => (settled = true),
      );
      return () => settled;
    }
    async function inTransaction(work: (client: PgQueryable) => Promise<void>) {
      const client = await pools.inventory.connect();
      try {
        await client.query("BEGIN");
        await work(client);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }

    // A commit gated the SKU while it had no link: the first link waits for the commit's stock write.
    let opening: Promise<Readonly<{ opened: number }>> | null = null;
    await inTransaction(async (commit) => {
      expect(await fenceChannelSkuImportGate(commit, "acc_seller", [reference])).toEqual({ kind: "unlinked" });
      opening = service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [{ skuId: "7001001", listing: listing("Eevee ex") }],
      });
      const opened = watch(opening);
      await pause();
      expect(opened()).toBe(false);
    });
    expect(await opening!).toEqual({ opened: 1 });

    const [work] = await claimAll();
    await service.recordEnrichment({
      accountId: "acc_seller",
      results: [
        {
          skuId: "7001001",
          evidenceDigest: work!.evidenceDigest,
          claim: work!.claim,
          outcome: { kind: "observed", facts: facts("7001001") },
        },
      ],
    });
    const revision = Number(
      (
        await pools.inventory.query<{ revision: string }>(
          "SELECT revision FROM inventory_channel_sku_links WHERE account_id = 'acc_seller' AND sku_id = '7001001'",
        )
      ).rows[0]!.revision,
    );

    // A seller's change to a link the commit admitted waits for that commit too.
    let ignoring: Promise<unknown> | null = null;
    await inTransaction(async (commit) => {
      expect(await fenceChannelSkuImportGate(commit, "acc_seller", [reference])).toMatchObject({ kind: "linked" });
      ignoring = service.setIgnored({ accountId: "acc_seller", skuId: "7001001", revision, ignored: true });
      const ignored = watch(ignoring);
      await pause();
      expect(ignored()).toBe(false);
    });
    expect(await ignoring!).toMatchObject({ kind: "saved", ignored: true });

    // A commit that gates while a link change is in flight waits for it and acts on the changed link.
    let gating: Promise<unknown> | null = null;
    await inTransaction(async (writer) => {
      await writer.query(
        `UPDATE inventory_channel_sku_links SET ignored = false, revision = revision + 1
         WHERE account_id = 'acc_seller' AND sku_id = '7001001'`,
      );
      gating = withPgTransaction(pools.inventory, (client) =>
        fenceChannelSkuImportGate(client, "acc_seller", [reference]),
      );
      const gated = watch(gating);
      await pause();
      expect(gated()).toBe(false);
    });
    expect(await gating!).toMatchObject({ kind: "linked", productId: expect.stringContaining("opt_holo") });
  });

  it("proves the printing of a card without a printing dimension from its mirrored Card Variant", async () => {
    const conditionOnly = {
      canonicalDimensionOrder: [schema.canonicalDimensionOrder[0]!],
      dimensions: [schema.dimensions[0]!],
    };
    for (const [itemId, productId] of [
      ["cat_pikachu_foil", "620001"],
      ["cat_pikachu_plain", "620002"],
    ] as const) {
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema)
         VALUES ($1, 'en', 'Pikachu ex', 'active', $2::jsonb)`,
        [itemId, JSON.stringify(conditionOnly)],
      );
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
         VALUES ('tcgplayer', $1, $2)`,
        [`product:${productId}`, itemId],
      );
    }
    // Catalog's own field fact, through Inventory's mirror projection.
    const handlers = buildInventoryCatalogItemProjectionHandlers(pools.inventory);
    await handlers["catalog.catalog-item.field-value-set"]!(
      buildTransportEvent(
        "catalog.catalog-item.field-value-set",
        { fieldId: catalogSeedIds.fields.cardVariant, value: "Standard Set Foil" },
        {
          id: "evt_variant",
          streamId: "catalog.item-cat_pikachu_foil",
          tenantId: "tnt_1",
          audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
          timing: { occurredAt: now(), recordedAt: now() },
        },
      ),
    );

    const service = links();
    const skus = [
      { skuId: "7003001", productId: "620001", printing: "Holofoil" },
      { skuId: "7003002", productId: "620001", printing: "Normal" },
      { skuId: "7003003", productId: "620002", printing: "Holofoil" },
      { skuId: "7003004", productId: "620002", printing: "Normal" },
    ];
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      listings: skus.map(({ skuId }) => ({ skuId, listing: listing("Pikachu ex") })),
    });
    const work = await claimAll();
    expect(
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: work.map((entry) => {
          const sku = skus.find((candidate) => candidate.skuId === entry.skuId)!;
          return {
            skuId: entry.skuId,
            evidenceDigest: entry.evidenceDigest,
            claim: entry.claim,
            outcome: {
              kind: "observed",
              facts: facts(entry.skuId, { productId: sku.productId, printing: sku.printing }),
            },
          };
        }),
      }),
    ).toMatchObject({ matched: 1, needsYou: 2, excluded: 1 });
    // The foil card takes only its Holofoil SKU. Nothing proves the printing of the card with no
    // variant, so neither of its SKUs is stocked as Normal: the seller confirms each listing's own.
    const matchedSkus = async () =>
      (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus.map((sku) => sku.skuId) }))
        .map((match) => [match.skuId, match.catalogItemId])
        .sort(([left], [right]) => left!.localeCompare(right!));
    expect(await matchedSkus()).toEqual([["7003001", "cat_pikachu_foil"]]);
    const asked = await service.readReviewItems({ accountId: "acc_seller", group: "needs-you" });
    expect(asked.items.map((item) => [item.skuId, item.reason, item.action])).toEqual([
      [
        "7003003",
        "choose-printing",
        {
          kind: "choose-option",
          dimensionId: channelSkuPrintingConfirmationDimensionId,
          dimensionName: "",
          options: [{ optionId: channelSkuPrintingConfirmationOptionId("Holofoil"), label: "Holofoil" }],
        },
      ],
      [
        "7003004",
        "choose-printing",
        {
          kind: "choose-option",
          dimensionId: channelSkuPrintingConfirmationDimensionId,
          dimensionName: "",
          options: [{ optionId: channelSkuPrintingConfirmationOptionId("Normal"), label: "Normal" }],
        },
      ],
    ]);
    const normal = asked.items[1]!;
    // Only the listing's own printing confirms it.
    expect(
      await service.answer({
        accountId: "acc_seller",
        skuId: normal.skuId,
        revision: normal.revision,
        optionId: channelSkuPrintingConfirmationOptionId("Holofoil"),
      }),
    ).toEqual({ kind: "refused", reason: "option-not-allowed" });
    expect(
      await service.answer({
        accountId: "acc_seller",
        skuId: normal.skuId,
        revision: normal.revision,
        optionId: channelSkuPrintingConfirmationOptionId("Normal"),
      }),
    ).toMatchObject({ kind: "answered", state: "matched" });
    expect(await matchedSkus()).toEqual([
      ["7003001", "cat_pikachu_foil"],
      ["7003004", "cat_pikachu_plain"],
    ]);
  });

  it("gives a foil SKU its card's own foil Item, once Catalog has an active one", async () => {
    const conditionOnly = {
      canonicalDimensionOrder: [schema.canonicalDimensionOrder[0]!],
      dimensions: [schema.dimensions[0]!],
    };
    const card = (itemId: string, cardVariant: string, status: string, externalKey: string) =>
      withPgTransaction(pools.inventory, async (db) => {
        await db.query(
          `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema, card_variant)
           VALUES ($1, 'en', 'Fury Sliver', $2, $3::jsonb, $4)`,
          [itemId, status, JSON.stringify(conditionOnly), cardVariant],
        );
        await db.query(
          `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
           VALUES ('tcgplayer', $1, $2)`,
          [externalKey, itemId],
        );
      });
    // TCGplayer sells the nonfoil and the foil under one product.
    await card("cat_sliver", "Nonfoil", "active", "product:14240");
    const service = links();
    const list = (skuIds: readonly string[]) =>
      service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: skuIds.map((skuId) => ({ skuId, listing: listing("Fury Sliver") })),
      });
    const enrich = async (printings: Readonly<Record<string, string>>) =>
      service.recordEnrichment({
        accountId: "acc_seller",
        results: (await claimAll()).map((work) => ({
          skuId: work.skuId,
          evidenceDigest: work.evidenceDigest,
          claim: work.claim,
          outcome: {
            kind: "observed",
            facts: facts(work.skuId, { productId: "14240", printing: printings[work.skuId]! }),
          },
        })),
      });
    const state = async () =>
      (
        await pools.inventory.query<{ sku_id: string; state: string; reason: string | null; item: string | null }>(
          `SELECT sku_id, state, reason, catalog_item_id AS item FROM inventory_channel_sku_links ORDER BY sku_id`,
        )
      ).rows.map((row) => [row.sku_id, row.state, row.reason, row.item]);
    const revisions = async () =>
      (
        await pools.inventory.query<{ revision: string }>(
          `SELECT revision FROM inventory_channel_sku_links ORDER BY sku_id`,
        )
      ).rows.map((row) => row.revision);

    await list(["7004001", "7004002"]);
    await enrich({ "7004001": "Normal", "7004002": "Foil" });
    const heldOut = [
      ["7004001", "matched", null, "cat_sliver"],
      ["7004002", "excluded", "printing-not-in-catalog", "cat_sliver"],
    ];
    expect(await state()).toEqual(heldOut);

    // Without a foil Item, or while Catalog has not published it, another export changes nothing.
    const settled = await revisions();
    await list(["7004001", "7004002"]);
    await card("cat_sliver_foil", "Foil", "draft", "product:14240:foil");
    await list(["7004001", "7004002"]);
    expect(await state()).toEqual(heldOut);
    expect(await revisions()).toEqual(settled);

    // The next export after it is published matches the foil SKU again, and only that one.
    await pools.inventory.query(
      "UPDATE inventory_catalog_items SET status = 'active' WHERE catalog_item_id = 'cat_sliver_foil'",
    );
    await list(["7004001", "7004002"]);
    expect(await state()).toEqual([heldOut[0], ["7004002", "matching", null, null]]);
    // From the facts already read: no TCGplayer read is asked for.
    expect(await claimAll()).toEqual([]);
    expect(await service.rematchKnownFacts()).toBe(1);
    const matched = [heldOut[0], ["7004002", "matched", null, "cat_sliver_foil"]];
    expect(await state()).toEqual(matched);

    // A foil SKU held out against the foil Item itself is not reopened by every export, while the
    // Item's label does not prove its printing or the Item models its printing itself.
    await pools.inventory.query(
      `UPDATE inventory_channel_sku_links SET state = 'excluded', reason = 'printing-not-in-catalog'
       WHERE sku_id = '7004002'`,
    );
    const again = await revisions();
    for (const [label, productSchema] of [
      ["Nonfoil", conditionOnly],
      [null, conditionOnly],
      ["Foil", schema],
    ] as const) {
      await pools.inventory.query(
        "UPDATE inventory_catalog_items SET card_variant = $1, product_schema = $2::jsonb WHERE catalog_item_id = 'cat_sliver_foil'",
        [label, JSON.stringify(productSchema)],
      );
      await list(["7004001", "7004002"]);
      expect(await revisions()).toEqual(again);
    }

    // Once the label proves the printing, the next export matches it again.
    await pools.inventory.query(
      "UPDATE inventory_catalog_items SET card_variant = 'Foil', product_schema = $1::jsonb WHERE catalog_item_id = 'cat_sliver_foil'",
      [JSON.stringify(conditionOnly)],
    );
    await list(["7004001", "7004002"]);
    expect(await service.rematchKnownFacts()).toBe(1);
    expect(await state()).toEqual(matched);

    // A foil listed for the first time goes straight to the foil Item.
    await list(["7004003"]);
    await enrich({ "7004003": "Foil" });
    expect((await state())[2]).toEqual(["7004003", "matched", null, "cat_sliver_foil"]);

    // A Catalog SKU reference that names the nonfoil disagrees with the foil Item, so neither is linked.
    await referenceSku("7004004", "cat_sliver");
    await list(["7004004"]);
    await enrich({ "7004004": "Foil" });
    expect((await state())[3]).toEqual(["7004004", "excluded", "catalog-reference-conflict", "cat_sliver"]);
  });

  it("gives each printing TCGplayer lists under one Pokemon product its own Item", async () => {
    const conditionOnly = {
      canonicalDimensionOrder: [schema.canonicalDimensionOrder[0]!],
      dimensions: [schema.dimensions[0]!],
    };
    const item = (itemId: string, cardVariant: string) =>
      pools.inventory.query(
        `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema, card_variant)
         VALUES ($1, 'en', 'Dark Raichu', 'active', $2::jsonb, $3)`,
        [itemId, JSON.stringify(conditionOnly), cardVariant],
      );
    const refer = (externalKey: string, itemId: string) =>
      pools.inventory.query(
        `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
         VALUES ('tcgplayer', $1, $2) ON CONFLICT (provider_key, external_key)
         DO UPDATE SET catalog_item_id = EXCLUDED.catalog_item_id`,
        [externalKey, itemId],
      );
    await item("cat_raichu", "Standard Set Foil");
    await item("cat_raichu_first", "1st Edition");
    // The product key first names the wrong card, as an earlier import left it.
    await refer("product:87370", "cat_raichu_first");
    const service = links();
    const printings: Readonly<Record<string, string>> = {
      "7006001": "Unlimited Holofoil",
      "7006002": "1st Edition Holofoil",
      "7006003": "Reverse Holofoil",
    };
    const list = () =>
      service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: Object.keys(printings).map((skuId) => ({ skuId, listing: listing("Dark Raichu") })),
      });
    const state = async () =>
      (
        await pools.inventory.query<{ sku_id: string; state: string; item: string | null }>(
          "SELECT sku_id, state, catalog_item_id AS item FROM inventory_channel_sku_links ORDER BY sku_id",
        )
      ).rows.map((row) => [row.sku_id, row.state, row.item]);
    await list();
    await service.recordEnrichment({
      accountId: "acc_seller",
      results: (await claimAll()).map((work) => ({
        skuId: work.skuId,
        evidenceDigest: work.evidenceDigest,
        claim: work.claim,
        outcome: {
          kind: "observed",
          facts: facts(work.skuId, { productId: "87370", printing: printings[work.skuId]! }),
        },
      })),
    });
    expect(await state()).toEqual([
      ["7006001", "excluded", "cat_raichu_first"],
      ["7006002", "matched", "cat_raichu_first"],
      ["7006003", "excluded", "cat_raichu_first"],
    ]);

    // Catalog gives the ordinary print the plain key and the 1st Edition its own.
    await refer("product:87370", "cat_raichu");
    await refer("product:87370:1st-edition", "cat_raichu_first");
    await list();
    expect(await service.rematchKnownFacts()).toBe(2);
    const placed = [
      ["7006001", "matched", "cat_raichu"],
      ["7006002", "matched", "cat_raichu_first"],
      ["7006003", "excluded", "cat_raichu"],
    ];
    expect(await state()).toEqual(placed);
    // The printing Catalog does not have stays held out, and no export reopens it.
    await list();
    expect(await service.rematchKnownFacts()).toBe(0);
    expect(await state()).toEqual(placed);

    // Its Item, once published, takes it.
    await item("cat_raichu_reverse", "Parallel Set - Reverse Foil");
    await refer("product:87370:reverse-holofoil", "cat_raichu_reverse");
    await list();
    expect(await service.rematchKnownFacts()).toBe(1);
    expect(await state()).toEqual([placed[0], placed[1], ["7006003", "matched", "cat_raichu_reverse"]]);
  });

  it("takes back a printing question once the card itself settles it, and nothing else", async () => {
    const conditionOnly = {
      canonicalDimensionOrder: [schema.canonicalDimensionOrder[0]!],
      dimensions: [schema.dimensions[0]!],
    };
    const { yugiohCardPrint, pokemonCardSingle } = catalogSeedIds.blueprints;
    // SKU, product, printed number, the SKU's edition, blueprint.
    const cards = [
      ["7007001", "MP18-EN131", "1st Edition", yugiohCardPrint], // a tin
      ["7007002", "SDWA-EN041", "1st Edition", yugiohCardPrint], // a structure deck
      ["7007003", "CRMS-EN023", "1st Edition", yugiohCardPrint], // printed in both editions
      ["7007004", "SRL-100", "Unlimited", yugiohCardPrint], // not listed
      ["7007005", "MP18-EN132", "Unlimited", yugiohCardPrint], // another edition than its only one
      ["7007006", "MP18-EN133", "1st Edition", pokemonCardSingle],
      ["7007007", "MP18-EN134", "Unlimited", yugiohCardPrint], // the seller confirms it
      ["7007008", "MP18-EN135", "1st Edition", yugiohCardPrint], // the seller ignores it
      ["7007009", "MP18-EN136", "1st Edition", yugiohCardPrint], // the seller answered something before
      ["7007010", "DB2-EN227", "Unlimited", yugiohCardPrint],
    ] as const;
    // The cards' numbers are not known yet, so every printing is asked about.
    for (const [skuId, , , blueprintId] of cards) {
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema, blueprint_id)
         VALUES ($1, 'en', 'A card', 'active', $2::jsonb, $3)`,
        [`cat_${skuId}`, JSON.stringify(conditionOnly), blueprintId],
      );
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
         VALUES ('tcgplayer', $1, $2)`,
        [`product:${skuId}`, `cat_${skuId}`],
      );
    }
    const service = links();
    const list = () =>
      service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: cards.map(([skuId, number]) => ({ skuId, listing: { ...listing("A card"), number } })),
      });
    const rows = async () =>
      (
        await pools.inventory.query<{ sku_id: string; state: string; reason: string | null; revision: string }>(
          "SELECT sku_id, state, reason, revision FROM inventory_channel_sku_links ORDER BY sku_id",
        )
      ).rows.map((row) => [row.sku_id, row.state, row.reason, Number(row.revision)] as const);
    await list();
    await service.recordEnrichment({
      accountId: "acc_seller",
      results: (await claimAll()).map((work) => ({
        skuId: work.skuId,
        evidenceDigest: work.evidenceDigest,
        claim: work.claim,
        outcome: {
          kind: "observed",
          facts: facts(work.skuId, {
            productId: work.skuId,
            printing: cards.find(([skuId]) => skuId === work.skuId)![2],
          }),
        },
      })),
    });
    expect(new Set((await rows()).map(([, state, reason]) => `${state} ${reason}`))).toEqual(
      new Set(["needs-you choose-printing"]),
    );
    const revisionOf = async (skuId: string) => (await rows()).find(([id]) => id === skuId)![3];
    await service.answer({
      accountId: "acc_seller",
      skuId: "7007007",
      revision: await revisionOf("7007007"),
      optionId: channelSkuPrintingConfirmationOptionId("Unlimited"),
    });
    await service.setIgnored({
      accountId: "acc_seller",
      skuId: "7007008",
      revision: await revisionOf("7007008"),
      ignored: true,
    });
    await pools.inventory.query(
      `UPDATE inventory_channel_sku_links SET seller_selection = '[{"dimensionId":"dim_form","optionId":"opt_raw"}]'::jsonb
       WHERE sku_id = '7007009'`,
    );
    const before = await rows();
    await list();
    expect(await rows()).toEqual(before);

    for (const [skuId, number] of cards) {
      await pools.inventory.query("UPDATE inventory_catalog_items SET card_number = $2 WHERE catalog_item_id = $1", [
        `cat_${skuId}`,
        number,
      ]);
    }
    await list();
    const settled = ["7007001", "7007002", "7007010"];
    expect(await rows()).toEqual(
      before.map((row) => (settled.includes(row[0]) ? [row[0], "matching", null, row[3] + 1] : row)),
    );
    // From the facts already read: no TCGplayer read is asked for.
    expect(await claimAll()).toEqual([]);
    expect(await service.rematchKnownFacts()).toBe(3);
    const after = await rows();
    expect(after).toEqual(
      before.map((row) => (settled.includes(row[0]) ? [row[0], "matched", null, expect.any(Number)] : row)),
    );
    expect(
      (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: settled }))
        .map(({ skuId }) => skuId)
        .sort(),
    ).toEqual(settled);

    // The next export finds nothing more to take back.
    await list();
    expect(await rows()).toEqual(after);
  });

  it("keeps a foil SKU the seller ignored out of stock when its foil Item appears", async () => {
    const service = links();
    const list = () =>
      service.noteListedSkus({
        accountId: "acc_seller",
        connectionId: "conn_1",
        listings: [{ skuId: "7005001", listing: listing("Fury Sliver") }],
      });
    await list();
    // Held out against the nonfoil, then ignored by the seller.
    await pools.inventory.query(
      `UPDATE inventory_channel_sku_links SET state = 'excluded', reason = 'printing-not-in-catalog', ignored = true,
         catalog_item_id = 'cat_eevee', facts = $1::jsonb WHERE sku_id = '7005001'`,
      [JSON.stringify(facts("7005001", { productId: "14240", printing: "Foil" }))],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema, card_variant)
       VALUES ('cat_sliver_foil', 'en', 'Fury Sliver', 'active', $1::jsonb, 'Foil')`,
      [JSON.stringify(schema)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:14240:foil', 'cat_sliver_foil')`,
    );
    await list();
    expect(await claimAll()).toEqual([]);
    expect(await service.rematchKnownFacts()).toBe(0);
    expect(await service.readMatchedProducts({ accountId: "acc_seller", skuIds: ["7005001"] })).toEqual([]);
    expect((await service.readReviewItems({ accountId: "acc_seller", group: "excluded" })).items).toMatchObject([
      { skuId: "7005001", reason: "ignored", action: { kind: "include-again" } },
    ]);
  });

  it("holds out a listing whose card number is not the Catalog card's", async () => {
    await pools.inventory.query(
      `UPDATE inventory_catalog_items SET card_number = '168/131' WHERE catalog_item_id = 'cat_eevee'`,
    );
    const service = links();
    await service.noteListedSkus({
      accountId: "acc_seller",
      connectionId: "conn_1",
      // The listing's number is 167/131.
      listings: [{ skuId: "7001001", listing: listing("Eevee ex") }],
    });
    const [work] = await claimAll();
    expect(
      await service.recordEnrichment({
        accountId: "acc_seller",
        results: [
          {
            skuId: "7001001",
            evidenceDigest: work!.evidenceDigest,
            claim: work!.claim,
            outcome: { kind: "observed", facts: facts("7001001") },
          },
        ],
      }),
    ).toMatchObject({ matched: 0, excluded: 1 });
    expect((await service.readReviewItems({ accountId: "acc_seller", group: "excluded" })).items).toMatchObject([
      { skuId: "7001001", reason: "catalog-reference-conflict" },
    ]);
  });
});
