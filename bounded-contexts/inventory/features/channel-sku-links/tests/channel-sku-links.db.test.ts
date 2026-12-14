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
import { createInventoryCatalogItemRuntime } from "../../inventory-items/integrations/catalog/runtime";
import { fenceChannelSkuImportGate } from "../api/import-gate";
import { channelSkuEvidenceDigest, createInventoryChannelSkuLinkRuntime, type ChannelSkuListing } from "../api/runtime";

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

  function links() {
    const db = pools.inventory;
    return createInventoryChannelSkuLinkRuntime({
      db,
      catalogItems: createInventoryCatalogItemRuntime({ db } as never),
      now,
    });
  }

  async function claimAll(accountId = "acc_seller") {
    return links().claimEnrichmentWork({ accountId, limit: 50, leaseSeconds: 600 });
  }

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
  });

  it("retries incomplete work after a backoff and after a lapsed lease", async () => {
    const service = links();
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
      excluded: 0,
      matching: 1,
    });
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
    expect(review.counts).toEqual({ matched: 1, needsYou: 1, excluded: 3, matching: 0 });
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
      counts: { matched: 2, needsYou: 0, excluded: 3, matching: 0 },
    });
    expect(
      (await service.readMatchedProducts({ accountId: "acc_seller", skuIds: skus })).map((row) => row.skuId).sort(),
    ).toEqual(["7001001", "7001002"]);
  });

  it("keeps links account scoped and drops results for changed or unknown evidence", async () => {
    const service = links();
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
      counts: { matched: 0, needsYou: 0, excluded: 0, matching: 0 },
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
});
