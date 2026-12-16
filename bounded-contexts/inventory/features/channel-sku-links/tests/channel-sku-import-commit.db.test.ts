import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryFunction, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { module as inventoryModule } from "../../../index";
import { createInventoryServices } from "../../../support/runtime-support/services";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";

// phantom-SQL rule: exercised against a real Postgres sandbox, never mocked.
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_sku_commit_synthetic" as AccountId;
const context: EventStoreContext = {
  tenantId: "tnt_sku_commit_synthetic",
  audit: { performedByUserId: "usr_sku_commit_synthetic", forAccountId: accountId },
};
const claim = { claimOwnerId: "sku-commit-worker-synthetic", claimTtlMs: 30_000 };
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
      ],
    },
  ],
};
const productId = "cat_eevee::dim_condition:opt_nm|dim_printing:opt_holo";
const header =
  "TCGplayer Id,Product Line,Set Name,Product Name,Title,Number,Rarity,Condition,TCG Market Price,TCG Direct Low,TCG Low Price With Shipping,TCG Low Price,Total Quantity,Add to Quantity,TCG Marketplace Price,Photo URL";

describeDb("stock commits through a seller's SKU link (#12490)", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "inventory_sku_commit");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema)
       VALUES ('cat_eevee', 'en', 'Eevee ex', 'active', $1::jsonb)`,
      [JSON.stringify(schema)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'product:610001', 'cat_eevee')`,
    );
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations
         (storage_location_id, account_id, name, ship_from_code, ship_from_address)
       VALUES ('loc_sku_commit', $1, 'Synthetic shelf', 'MAIN', $2::jsonb)`,
      [
        accountId,
        JSON.stringify({
          name: "Synthetic seller",
          line1: "1 Main St",
          line2: null,
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
          phone: null,
          email: null,
        }),
      ],
    );
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  /** A matched link for SKU 7001001, through the same service the connector's results reach. */
  async function linkSku(inventory: ReturnType<typeof createInventoryServices>) {
    await inventory.channelSkuLinks.noteListedSkus({
      accountId,
      connectionId: "conn_1",
      listings: [
        {
          skuId: "7001001",
          listing: {
            productLine: "Pokemon",
            setName: "Prismatic Evolutions",
            productName: "Eevee ex",
            number: "167/131",
            condition: "Near Mint",
          },
        },
      ],
    });
    const [work] = await inventory.channelSkuLinks.claimEnrichmentWork({ accountId, limit: 5, leaseSeconds: 600 });
    await inventory.channelSkuLinks.recordEnrichment({
      accountId,
      results: [
        {
          skuId: "7001001",
          evidenceDigest: work!.evidenceDigest,
          claim: work!.claim,
          outcome: {
            kind: "observed",
            facts: {
              skuId: "7001001",
              productId: "610001",
              condition: "Near Mint",
              printing: "Holofoil",
              language: "English",
            },
          },
        },
      ],
    });
  }

  async function linkRevision(): Promise<number> {
    const result = await pools.inventory.query<{ revision: string }>(
      `SELECT revision FROM inventory_channel_sku_links WHERE account_id = $1 AND sku_id = '7001001'`,
      [accountId],
    );
    return Number(result.rows[0]!.revision);
  }

  /** A validated TCGplayer CSV batch whose only row is SKU 7001001, stocked through its link. */
  async function acceptedBatch(inventory: ReturnType<typeof createInventoryServices>): Promise<string> {
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      {
        accountId,
        sourceKey: "tcgplayer-csv",
        defaultStorageLocationId: "loc_sku_commit",
        csvText: [
          header,
          "7001001,Pokemon,Prismatic Evolutions,Eevee ex,,167/131,Rare,Near Mint,1.00,,,1.00,2,0,1.00,",
        ].join("\n"),
      },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    const batchId = job.payload.batchId!;
    const batch = await inventory.importBatches.getBatch(batchId, accountId);
    expect(batch?.rows.map((row) => [row.status, row.product_id])).toEqual([["accepted", productId]]);
    return batchId;
  }

  async function rowOutcome(batchId: string) {
    const result = await pools.inventory.query<{ status: string; committed: boolean }>(
      `SELECT status, committed_inventory_item_id IS NOT NULL AS committed
       FROM inventory_import_batch_rows WHERE batch_id = $1`,
      [batchId],
    );
    return result.rows;
  }

  async function stockFacts(): Promise<number> {
    const result = await pools.inventory.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM event_store_events",
    );
    return result.rows[0]!.count;
  }

  /**
   * A pool whose transactions pause right after a stock commit has locked the SKU's link, so a
   * test can act while the commit's gate is held and before its stock write.
   */
  function pausingAtGate() {
    let reached!: () => void;
    let release!: () => void;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    let armed = true;
    const pool: PgTransactionalPool = {
      ...pools.inventory,
      query: ((sql: string, values?: readonly unknown[]) => pools.inventory.query(sql, values)) as PgQueryFunction,
      connect: async () => {
        const client = await pools.inventory.connect();
        return {
          release: (error) => client.release(error),
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            const result = await client.query<Row>(sql, values);
            if (armed && sql.includes("FROM inventory_channel_sku_links") && sql.includes("FOR UPDATE")) {
              armed = false;
              reached();
              await released;
            }
            return result;
          },
        };
      },
    };
    return { pool, atGate, release };
  }

  const pause = () => new Promise((resolve) => setTimeout(resolve, 300));
  function watch<T>(promise: Promise<T>) {
    let settled = false;
    void promise.then(
      () => (settled = true),
      () => (settled = true),
    );
    return () => settled;
  }

  it("holds a seller's link change until the commit that gated on it has written its stock", async () => {
    const inventory = createInventoryServices(pools.inventory);
    await linkSku(inventory);
    const batchId = await acceptedBatch(inventory);
    const before = await stockFacts();

    const gate = pausingAtGate();
    const committing = createInventoryServices(gate.pool).importBatches.commitBatch({ batchId, accountId }, context);
    const committed = watch(committing);
    await gate.atGate;
    const ignoring = inventory.channelSkuLinks.setIgnored({
      accountId,
      skuId: "7001001",
      revision: await linkRevision(),
      ignored: true,
    });
    const ignored = watch(ignoring);
    await pause();
    expect(ignored()).toBe(false);
    expect(committed()).toBe(false);
    gate.release();

    expect((await committing).rows.map((row) => [row.status, row.product_id])).toEqual([["committed", productId]]);
    expect(await ignoring).toMatchObject({ kind: "saved", ignored: true });
    expect(await rowOutcome(batchId)).toEqual([{ status: "committed", committed: true }]);
    expect(await stockFacts()).toBeGreaterThan(before);
  });

  it("refuses the whole row when a link change lands first, and writes no stock", async () => {
    const inventory = createInventoryServices(pools.inventory);
    await linkSku(inventory);
    const batchId = await acceptedBatch(inventory);
    const before = await stockFacts();

    // The seller ignores the SKU in a transaction still open when the commit reaches its gate.
    const writer = await pools.inventory.connect();
    let committing: Promise<unknown> | null = null;
    try {
      await writer.query("BEGIN");
      await writer.query(
        `UPDATE inventory_channel_sku_links SET ignored = true, revision = revision + 1
         WHERE account_id = $1 AND sku_id = '7001001'`,
        [accountId],
      );
      committing = inventory.importBatches.commitBatch({ batchId, accountId }, context);
      const committed = watch(committing);
      await pause();
      expect(committed()).toBe(false);
      await writer.query("COMMIT");
    } catch (error) {
      await writer.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      writer.release();
    }
    await expect(committing!).rejects.toThrow();
    expect(await rowOutcome(batchId)).toEqual([{ status: "accepted", committed: false }]);
    expect(await stockFacts()).toBe(before);

    // Reopened evidence holds the row as well: a link still matching never stocks.
    await inventory.channelSkuLinks.setIgnored({
      accountId,
      skuId: "7001001",
      revision: await linkRevision(),
      ignored: false,
    });
    await inventory.channelSkuLinks.noteListedSkus({
      accountId,
      connectionId: "conn_1",
      listings: [
        {
          skuId: "7001001",
          listing: {
            productLine: "Pokemon",
            setName: "Prismatic Evolutions",
            productName: "Eevee ex",
            number: "167/131",
            condition: "Lightly Played",
          },
        },
      ],
    });
    await expect(inventory.importBatches.commitBatch({ batchId, accountId }, context)).rejects.toThrow();
    expect(await rowOutcome(batchId)).toEqual([{ status: "accepted", committed: false }]);
    expect(await stockFacts()).toBe(before);
  });
});
