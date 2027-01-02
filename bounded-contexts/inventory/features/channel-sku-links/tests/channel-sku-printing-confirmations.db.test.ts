import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { module as inventoryModule } from "../../..";
import { createInventoryCatalogItemRuntime } from "../../inventory-items/integrations/catalog/runtime";
import { createInventoryChannelSkuLinkRuntime } from "../api/runtime";
import { channelSkuPrintingConfirmationOptionId } from "../domain/resolution";

// phantom-SQL rule: exercised against a real Postgres sandbox, never mocked.
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["inventory"] as const;
const accountId = "acc_seller";

const schema = {
  canonicalDimensionOrder: [{ dimensionId: "dim_condition", dimensionName: "Condition" }],
  dimensions: [
    {
      dimensionId: "dim_condition",
      dimensionName: "Condition",
      required: true,
      appliesWhen: [],
      allowedOptions: [
        { optionId: "opt_nm", code: "near-mint", label: "Near Mint" },
        { optionId: "opt_ex", code: "excellent", label: "Excellent" },
      ],
    },
  ],
};

const withForm = {
  canonicalDimensionOrder: [{ dimensionId: "dim_form", dimensionName: "Form" }, ...schema.canonicalDimensionOrder],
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
    ...schema.dimensions,
  ],
};

type Sku = Readonly<{ skuId: string; card: string; printing: string; condition?: string }>;

describeDb("confirming which printing a card's TCGplayer SKUs are (#15377)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  const now = () => "2026-12-31T12:00:00.000Z";

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "inventory_sku_printings");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.inventory.query(inventoryModule.schemaSql);
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id, account_id, name, ship_from_code)
       VALUES ('loc_1', $1, 'Shelf', 'SHELF')`,
      [accountId],
    );
    for (const [id, number, productId] of [
      ["cat_dragon", "TST-EN001", "610001"],
      ["cat_wizard", "TST-EN002", "610002"],
      ["cat_knight", "TST-EN003", "610003"],
      ["cat_tin", "MP18-EN131", "610131"],
    ] as const) {
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_items
           (catalog_item_id, language_code, title, subtitle, status, product_schema, card_number)
         VALUES ($1, 'en', $2, 'Test Set', 'active', $3::jsonb, $4)`,
        [id, `Card ${number}`, JSON.stringify(schema), number],
      );
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
         VALUES ('tcgplayer', $1, $2)`,
        [`product:${productId}`, id],
      );
    }
  });

  const isYugiohCard = () =>
    pools.inventory.query("UPDATE inventory_catalog_items SET blueprint_id = $1 WHERE catalog_item_id = 'cat_tin'", [
      catalogSeedIds.blueprints.yugiohCardPrint,
    ]);

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  const numbers: Readonly<Record<string, readonly [number: string, productId: string]>> = {
    cat_dragon: ["TST-EN001", "610001"],
    cat_wizard: ["TST-EN002", "610002"],
    cat_knight: ["TST-EN003", "610003"],
    // Printed in 1st Edition only, which settles that edition without a question.
    cat_tin: ["MP18-EN131", "610131"],
  };

  function links() {
    return createInventoryChannelSkuLinkRuntime({
      db: pools.inventory,
      catalogItems: createInventoryCatalogItemRuntime({ db: pools.inventory } as never),
      now,
    });
  }

  async function list(skus: readonly Sku[], account = accountId) {
    await links().noteListedSkus({
      accountId: account,
      connectionId: "conn_1",
      listings: skus.map(({ skuId, card, printing, condition }) => ({
        skuId,
        listing: {
          productLine: "YuGiOh",
          setName: "Test Set",
          productName: `Card ${numbers[card]![0]}`,
          number: numbers[card]![0],
          condition: `${condition ?? "Near Mint"} ${printing}`,
        },
      })),
    });
  }

  /** Lists the SKUs and reads what TCGplayer says of them, so each asks which printing it is. */
  async function ask(skus: readonly Sku[], account = accountId) {
    await list(skus, account);
    const work = await links().claimEnrichmentWork({ accountId: account, limit: 50, leaseSeconds: 600 });
    await links().recordEnrichment({
      accountId: account,
      results: work.flatMap((entry) => {
        const sku = skus.find(({ skuId }) => skuId === entry.skuId);
        if (!sku) return [];
        return [
          {
            skuId: entry.skuId,
            evidenceDigest: entry.evidenceDigest,
            claim: entry.claim,
            outcome: {
              kind: "observed" as const,
              facts: {
                skuId: entry.skuId,
                productId: numbers[sku.card]![1],
                condition: sku.condition ?? "Near Mint",
                printing: sku.printing,
                language: "English",
              },
            },
          },
        ];
      }),
    });
  }

  async function asked(account = accountId) {
    const page = await links().readReviewItems({ accountId: account, group: "needs-you", limit: 100 });
    return page.items.map(({ skuId, revision }) => ({ skuId, revision }));
  }

  const confirm = (skus: readonly Readonly<{ skuId: string; revision: number }>[], account = accountId) =>
    links().confirmPrintings({ accountId: account, skus });

  async function answer(skuId: string, printing: string) {
    const link = (await asked()).find((entry) => entry.skuId === skuId)!;
    return links().answer({
      accountId,
      skuId,
      revision: link.revision,
      optionId: channelSkuPrintingConfirmationOptionId(printing),
    });
  }

  async function states() {
    const rows = await pools.inventory.query<{ sku_id: string; state: string; revision: string }>(
      "SELECT sku_id, state, revision FROM inventory_channel_sku_links ORDER BY account_id, sku_id",
    );
    return rows.rows.map((row) => [row.sku_id, row.state, Number(row.revision)]);
  }

  async function form(assertion: "all-raw" | null) {
    const { revision } = (await links().readReview({ accountId })).form;
    await links().setFormAssertion({ accountId, actorId: "usr_1", assertion, revision });
  }

  /** What a listing asks of the seller, with its revision. */
  async function question(skuId: string) {
    const rows = await pools.inventory.query<{ state: string; reason: string | null; revision: string }>(
      "SELECT state, reason, revision FROM inventory_channel_sku_links WHERE account_id = $1 AND sku_id = $2",
      [accountId, skuId],
    );
    const row = rows.rows[0]!;
    return { state: row.state, reason: row.reason, revision: Number(row.revision) };
  }

  const stock = (card: string, productId: string, quantity = 1) =>
    pools.inventory.query(
      `INSERT INTO inventory_items (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
       VALUES ($1, $2, $3, $4, 'loc_1', $5)`,
      [`itm_${card}_${quantity}`, accountId, card, productId, quantity],
    );

  it("confirms every card that has one printing and leaves a card with two for the seller", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_dragon", printing: "1st Edition", condition: "Lightly Played" },
      { skuId: "7003", card: "cat_wizard", printing: "1st Edition" },
      { skuId: "7004", card: "cat_wizard", printing: "Unlimited" },
      { skuId: "7005", card: "cat_knight", printing: "Unlimited" },
    ]);
    const shown = await asked();
    expect(shown).toHaveLength(5);

    expect(await confirm(shown)).toEqual({
      kind: "confirmed",
      confirmed: 3,
      changed: 0,
      needsLook: 2,
      skus: [
        { skuId: "7001", outcome: "confirmed" },
        { skuId: "7002", outcome: "confirmed" },
        { skuId: "7003", outcome: "another-printing" },
        { skuId: "7004", outcome: "another-printing" },
        { skuId: "7005", outcome: "confirmed" },
      ],
    });
    expect((await states()).map(([, state]) => state)).toEqual([
      "matched",
      "matched",
      "needs-you",
      "needs-you",
      "matched",
    ]);

    // Sent again, it changes nothing.
    const before = await states();
    expect(await confirm(shown)).toMatchObject({ confirmed: 0, changed: 3, needsLook: 2 });
    expect(await states()).toEqual(before);
  });

  it("refuses a single answer that would put a second printing on the card, and takes more of the first", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_dragon", printing: "Unlimited" },
      { skuId: "7003", card: "cat_dragon", printing: "1st Edition", condition: "Lightly Played" },
      { skuId: "7004", card: "cat_wizard", printing: "Unlimited" },
    ]);
    expect(await answer("7001", "1st Edition")).toMatchObject({ kind: "answered", state: "matched" });
    const before = await states();
    expect(await answer("7002", "Unlimited")).toEqual({ kind: "refused", reason: "another-printing" });
    expect(await states()).toEqual(before);
    expect(await answer("7003", "1st Edition")).toMatchObject({ kind: "answered", state: "matched" });
    expect(await answer("7004", "Unlimited")).toMatchObject({ kind: "answered", state: "matched" });
  });

  it("frees the card for the other printing once the seller starts the wrongly confirmed listing over", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_dragon", printing: "Unlimited" },
    ]);
    await answer("7001", "1st Edition");
    const [linked] = (await links().readReviewItems({ accountId, group: "answered" })).items;
    expect(linked).toMatchObject({ skuId: "7001", reason: "linked", answers: ["1st Edition"] });
    expect(await links().startOver({ accountId, skuId: "7001", revision: linked!.revision })).toMatchObject({
      kind: "answered",
      state: "needs-you",
    });
    expect(await question("7001")).toMatchObject({ state: "needs-you", reason: "choose-printing" });
    expect(await answer("7002", "Unlimited")).toMatchObject({ kind: "answered", state: "matched" });
    expect(await answer("7001", "1st Edition")).toEqual({ kind: "refused", reason: "another-printing" });
  });

  it.each([
    ["links it again", false],
    ["asks for it again when the card went to the other printing meanwhile", true],
  ] as const)(
    "keeps a confirmed printing while all raw answers the listing's form, and %s",
    async (_what, taken) => {
      await pools.inventory.query(
        "UPDATE inventory_catalog_items SET product_schema = $1::jsonb WHERE catalog_item_id = 'cat_dragon'",
        [JSON.stringify(withForm)],
      );
      await form("all-raw");
      await ask([
        { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
        { skuId: "7002", card: "cat_dragon", printing: "Unlimited" },
      ]);
      await answer("7001", "1st Edition");
      const setAside = async (ignored: boolean) => {
        const { revision } = await question("7001");
        return links().setIgnored({ accountId, skuId: "7001", revision, ignored });
      };
      // Taken back, set aside, and answered again while it is: only linking it again brings it back.
      await form(null);
      await setAside(true);
      await form("all-raw");
      await setAside(false);
      expect(await question("7001")).toMatchObject({ state: "matching" });
      if (taken) expect(await answer("7002", "Unlimited")).toMatchObject({ kind: "answered", state: "matched" });
      expect(await links().rematchKnownFacts()).toBe(1);
      const answers = (await links().readReviewItems({ accountId, group: "answered" })).items.map((item) => item.skuId);
      if (taken) {
        expect(await question("7001")).toMatchObject({ state: "needs-you", reason: "choose-printing" });
        expect(answers).toEqual(["7002"]);
        expect(await answer("7001", "1st Edition")).toEqual({ kind: "refused", reason: "another-printing" });
      } else {
        expect(await question("7001")).toMatchObject({ state: "matched", reason: null });
        expect(answers).toEqual(["7001"]);
      }
    },
  );

  it("keeps a second printing off the card after the first one was set aside", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_dragon", printing: "Unlimited" },
    ]);
    await answer("7001", "1st Edition");
    const matched = (await states()).find(([skuId]) => skuId === "7001")!;
    await links().setIgnored({ accountId, skuId: "7001", revision: Number(matched[2]), ignored: true });
    expect(await answer("7002", "Unlimited")).toEqual({ kind: "refused", reason: "another-printing" });
  });

  it("does not count a question the seller set aside", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_dragon", printing: "Unlimited" },
    ]);
    const [first, second] = await asked();
    await links().setIgnored({ accountId, ...second!, ignored: true });
    expect(await confirm([first!])).toMatchObject({ confirmed: 1, needsLook: 0 });
    // Taken back, it asks again, and the card keeps its one printing.
    await links().setIgnored({ accountId, skuId: "7002", revision: second!.revision + 1, ignored: false });
    expect(await answer("7002", "Unlimited")).toEqual({ kind: "refused", reason: "another-printing" });
  });

  it("lets only one of two printings answered at the same moment onto the card", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_dragon", printing: "Unlimited" },
    ]);
    // Both wait for the card's row and are let go together.
    const holder = await pools.inventory.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM inventory_catalog_items WHERE catalog_item_id = 'cat_dragon' FOR UPDATE");
      const answers = Promise.all([answer("7001", "1st Edition"), answer("7002", "Unlimited")]);
      for (let tries = 0; ; tries++) {
        const waiting = await pools.inventory.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        if (waiting.rows[0]!.count >= 2) break;
        if (tries > 500) throw new Error("The two answers never waited.");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await holder.query("COMMIT");
      expect((await answers).map((result) => result.kind).sort()).toEqual(["answered", "refused"]);
    } finally {
      holder.release();
    }
    expect((await states()).filter(([, state]) => state === "matched")).toHaveLength(1);
  });

  it("leaves what somebody else answered or changed meanwhile alone and says so", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_wizard", printing: "1st Edition" },
      { skuId: "7003", card: "cat_knight", printing: "1st Edition" },
    ]);
    const shown = await asked();
    await answer("7001", "1st Edition");
    await links().setIgnored({ accountId, ...shown[1]!, ignored: true });
    const before = await states();
    expect(await confirm([...shown, { skuId: "7999", revision: 1 }])).toMatchObject({
      confirmed: 1,
      changed: 3,
      needsLook: 0,
    });
    expect((await states()).slice(0, 2)).toEqual(before.slice(0, 2));
  });

  it("waits for a SKU of the card that is still being matched", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7003", card: "cat_wizard", printing: "1st Edition" },
    ]);
    // Same name and number as the dragon, not read yet; the wizard's other listing was proven another card's.
    await list([
      { skuId: "7002", card: "cat_dragon", printing: "Unlimited" },
      { skuId: "7004", card: "cat_wizard", printing: "Unlimited" },
    ]);
    await pools.inventory.query(
      "UPDATE inventory_channel_sku_links SET refused_product_ids = '{610002}' WHERE sku_id = '7004'",
    );
    expect((await confirm(await asked())).skus).toEqual([
      { skuId: "7001", outcome: "still-matching" },
      { skuId: "7003", outcome: "confirmed" },
    ]);
    // One whose details are known already is judged by its printing.
    await pools.inventory.query(
      `UPDATE inventory_channel_sku_links SET facts = jsonb_build_object('skuId', '7002', 'productId', '610001',
         'condition', 'Near Mint', 'printing', 'Unlimited', 'language', 'English') WHERE sku_id = '7002'`,
    );
    expect((await confirm(await asked())).skus).toEqual([{ skuId: "7001", outcome: "another-printing" }]);
    // The seller can still answer for the one listing.
    expect(await answer("7001", "1st Edition")).toMatchObject({ kind: "answered" });
  });

  it("counts a SKU that is being read for the card however its listing writes the number", async () => {
    await ask([{ skuId: "7001", card: "cat_dragon", printing: "1st Edition" }]);
    const link = (number: string) => ({
      accountId,
      connectionId: "conn_1",
      listings: [
        {
          skuId: "7002",
          listing: {
            productLine: "YuGiOh",
            setName: "Another Name For The Set",
            productName: "Card",
            number,
            condition: "Near Mint Unlimited",
          },
        },
      ],
    });
    // Another collector prefix is another card, until the product being read for the SKU is this card's.
    await links().noteListedSkus(link("OTH-001"));
    const claimed = await links().claimProductReadWork({ accountId, limit: 20, leaseSeconds: 120 });
    expect(claimed.map(({ skuId, productId }) => [skuId, productId])).toEqual([["7002", "610001"]]);
    expect((await confirm(await asked())).skus).toEqual([{ skuId: "7001", outcome: "still-matching" }]);
    await links().noteListedSkus(link("TST-001"));
    expect((await confirm(await asked())).skus).toEqual([{ skuId: "7001", outcome: "still-matching" }]);
    await links().noteListedSkus(link("OTH-001"));
    expect((await confirm(await asked())).skus).toEqual([{ skuId: "7001", outcome: "confirmed" }]);
  });

  it("leaves a card with stock that no TCGplayer SKU accounts for to a single answer", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_wizard", printing: "1st Edition" },
      { skuId: "7003", card: "cat_wizard", printing: "1st Edition", condition: "Lightly Played" },
      { skuId: "7004", card: "cat_knight", printing: "1st Edition" },
    ]);
    await answer("7002", "1st Edition");
    const [wizard] = await links().readMatchedProducts({ accountId, skuIds: ["7002"] });
    await stock("cat_dragon", "prod_by_hand");
    await stock("cat_wizard", wizard!.productId);
    await stock("cat_knight", "prod_sold_out", 0);
    expect((await confirm(await asked())).skus).toEqual([
      { skuId: "7001", outcome: "other-stock" },
      { skuId: "7003", outcome: "confirmed" },
      { skuId: "7004", outcome: "confirmed" },
    ]);
    expect(await answer("7001", "1st Edition")).toMatchObject({ kind: "answered", state: "matched" });
  });

  it("keeps a printing confirmed for another card off this one when Catalog moves the SKU", async () => {
    // TCGplayer lists both printings under the dragon's product; the wizard is the 1st Edition's own card.
    await pools.inventory.query(
      `UPDATE inventory_catalog_items SET product_schema = $1::jsonb, card_number = 'TST-EN001'
       WHERE catalog_item_id IN ('cat_dragon', 'cat_wizard')`,
      [JSON.stringify(withForm)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:610001:1st-edition', 'cat_wizard')`,
    );
    await form("all-raw");
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_dragon", printing: "Unlimited" },
    ]);
    expect(await answer("7001", "1st Edition")).toMatchObject({ kind: "answered", state: "matched" });
    expect(await answer("7002", "Unlimited")).toMatchObject({ kind: "answered", state: "matched" });
    await form(null);
    await pools.inventory.query(
      "DELETE FROM inventory_catalog_external_catalog_item_references WHERE catalog_item_id = 'cat_wizard'",
    );
    const held = await links().readReviewItems({ accountId, group: "awaiting-form" });
    const first = held.items.find((item) => item.skuId === "7001")!;
    const raw = { accountId, skuId: "7001", revision: first.revision, optionId: "opt_raw" };
    expect(await links().answer(raw)).toEqual({ kind: "refused", reason: "another-printing" });
    expect((await states()).map(([, state]) => state)).toEqual(["needs-you", "needs-you"]);
  });

  it("counts a listing Catalog can no longer place as changed, not confirmed", async () => {
    await ask([
      { skuId: "7001", card: "cat_dragon", printing: "1st Edition" },
      { skuId: "7002", card: "cat_wizard", printing: "1st Edition" },
    ]);
    const shown = await asked();
    await pools.inventory.query(
      "DELETE FROM inventory_catalog_external_catalog_item_references WHERE catalog_item_id = 'cat_dragon'",
    );
    expect(await confirm(shown)).toMatchObject({ confirmed: 1, changed: 1, needsLook: 0 });
    expect((await states()).map(([, state]) => state)).toEqual(["excluded", "matched"]);
  });

  it("looks only at the seller's own SKUs", async () => {
    const sku = { card: "cat_dragon", printing: "Unlimited" };
    await ask([{ skuId: "7001", ...sku }], "acc_other");
    await ask([{ skuId: "7001", ...sku, printing: "1st Edition" }]);
    expect(await confirm(await asked("acc_other"), "acc_other")).toMatchObject({ confirmed: 1 });
    expect(await confirm(await asked())).toMatchObject({ confirmed: 1 });
  });

  it("takes no more than a page of SKUs, each once", async () => {
    for (const skus of [
      [],
      Array.from({ length: 101 }, (_, index) => ({ skuId: String(7000 + index), revision: 1 })),
      [
        { skuId: "7001", revision: 1 },
        { skuId: "7001", revision: 2 },
      ],
      [{ skuId: "not-a-sku", revision: 1 }],
      [{ skuId: "7001", revision: 0 }],
    ]) {
      expect(await confirm(skus)).toEqual({ kind: "refused", reason: "invalid" });
    }
  });

  describe("a card whose only edition settles its printing without a question (#15425)", () => {
    const first = { skuId: "7001", card: "cat_tin", printing: "1st Edition" };
    const unlimited = { skuId: "7002", card: "cat_tin", printing: "Unlimited" };
    const asksPrinting = { state: "needs-you", reason: "choose-printing" };
    beforeEach(isYugiohCard);

    it("asks about that edition once the seller has another printing on the card", async () => {
      await ask([unlimited]);
      expect(await answer("7002", "Unlimited")).toMatchObject({ kind: "answered", state: "matched" });
      await ask([unlimited, first]);
      const asked = await question("7001");
      expect(asked).toMatchObject(asksPrinting);
      expect(await answer("7001", "1st Edition")).toEqual({ kind: "refused", reason: "another-printing" });

      // No later export takes the question back while the other printing is there.
      await list([unlimited, first]);
      expect(await links().rematchKnownFacts()).toBe(0);
      expect(await question("7001")).toEqual(asked);

      // Without it the card settles the question again.
      await pools.inventory.query("DELETE FROM inventory_channel_sku_links WHERE sku_id = '7002'");
      await list([first]);
      expect(await links().rematchKnownFacts()).toBe(1);
      expect(await question("7001")).toMatchObject({ state: "matched" });
    });

    it("refuses another printing once that edition is matched, and matches more of it", async () => {
      await ask([first, unlimited, { ...first, skuId: "7003", condition: "Lightly Played" }]);
      expect((await states()).map(([, state]) => state)).toEqual(["matched", "needs-you", "matched"]);
      expect(await answer("7002", "Unlimited")).toEqual({ kind: "refused", reason: "another-printing" });
    });

    it("takes TCGplayer's other names of an edition for the same printing", async () => {
      await ask([
        first,
        { ...first, skuId: "7003", printing: "First Edition" },
        { ...first, skuId: "7004", printing: "1st" },
      ]);
      expect((await states()).map(([, state]) => state)).toEqual(["matched", "matched", "matched"]);

      // The same for an edition the seller confirms.
      await pools.inventory.query("DELETE FROM inventory_channel_sku_links");
      await ask([unlimited, { ...unlimited, skuId: "7005", printing: "Unlimited Edition" }]);
      expect(await answer("7002", "Unlimited")).toMatchObject({ kind: "answered", state: "matched" });
      expect(await answer("7005", "Unlimited Edition")).toMatchObject({ kind: "answered", state: "matched" });
    });

    it("keeps one printing when a match and the seller's answer meet", async () => {
      for (let round = 0; round < 5; round++) {
        await pools.inventory.query("DELETE FROM inventory_channel_sku_links");
        await ask([unlimited]);
        await Promise.all([ask([unlimited, first]), answer("7002", "Unlimited")]);
        expect((await states()).filter(([, state]) => state === "matched")).toHaveLength(1);
      }
    });

    it("checks a listing that waited for the seller to say what is raw", async () => {
      await pools.inventory.query("UPDATE inventory_catalog_items SET product_schema = $1::jsonb", [
        JSON.stringify(withForm),
      ]);
      const more = { ...first, skuId: "7003", condition: "Lightly Played" };
      await ask([first, unlimited, more]);
      const raw = async (skuId: string) =>
        links().answer({ accountId, skuId, revision: (await question(skuId)).revision, optionId: "opt_raw" });
      await raw("7002");
      expect(await answer("7002", "Unlimited")).toMatchObject({ kind: "answered", state: "matched" });
      // By itself, and with all the others.
      expect(await raw("7001")).toMatchObject({ kind: "answered", state: "needs-you" });
      expect(await question("7001")).toMatchObject(asksPrinting);
      await form("all-raw");
      expect(await links().rematchKnownFacts()).toBe(1);
      expect(await question("7003")).toMatchObject(asksPrinting);
    });

    it("counts a match the seller's answer about raw cards holds back", async () => {
      await pools.inventory.query("UPDATE inventory_catalog_items SET product_schema = $1::jsonb", [
        JSON.stringify(withForm),
      ]);
      await form("all-raw");
      await ask([first, unlimited]);
      expect(await question("7001")).toMatchObject({ state: "matched" });
      await form(null);
      // The first is matched again as it was once the seller says so.
      expect(await question("7001")).toMatchObject({ state: "needs-you", reason: "confirm-raw-listings" });
      const held = await question("7002");
      if (held.reason !== "choose-printing")
        await links().answer({ accountId, skuId: "7002", revision: held.revision, optionId: "opt_raw" });
      expect(await answer("7002", "Unlimited")).toEqual({ kind: "refused", reason: "another-printing" });
      await form("all-raw");
      expect(await question("7001")).toMatchObject({ state: "matched" });
    });
  });
});
