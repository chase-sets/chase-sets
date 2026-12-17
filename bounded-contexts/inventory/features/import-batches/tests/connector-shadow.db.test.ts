import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { module as inventoryModule } from "../../../index";
import { createInventoryServices } from "../../../support/runtime-support/services";
import { connectorShadowIdentity, type InventoryConnectorLiveSnapshot } from "../api/connector-shadow";
import { createImportResolutionAttentionSourceFromReadModel } from "../read-model/seller-attention-source";

// phantom-SQL rule: the marker, supersede and cleanup statements run against a real Postgres sandbox.
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_connector_shadow_synthetic" as AccountId;
const context: EventStoreContext = {
  tenantId: "tnt_connector_shadow_synthetic",
  audit: { performedByUserId: "usr_connector_shadow_synthetic", forAccountId: accountId },
};
const claim = { claimOwnerId: "connector-shadow-worker-synthetic", claimTtlMs: 30_000 };
const header = [
  "TCGplayer Id",
  "Product Line",
  "Set Name",
  "Product Name",
  "Title",
  "Number",
  "Rarity",
  "Condition",
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "Total Quantity",
  "Add to Quantity",
  "TCG Marketplace Price",
  "Photo URL",
];

function snapshot(snapshotId: string, exportSequence: string): InventoryConnectorLiveSnapshot {
  const values: Record<string, string> = {
    "TCGplayer Id": "7001001",
    "Product Line": "Pokemon",
    "Product Name": "Eevee ex",
    Condition: "Near Mint",
    "Total Quantity": "2",
    "Add to Quantity": "0",
    "TCG Marketplace Price": "1.25",
  };
  return {
    accountId,
    connectionId: "conn_shadow",
    snapshotId,
    exportSequence,
    capturedAt: "2026-12-16T12:00:00.000Z",
    contentSha256: "c".repeat(64),
    rows: [{ rowNumber: 2, values: Object.fromEntries(header.map((column) => [column, values[column] ?? ""])) }],
  };
}

describeDb("connector Live export shadow batches (issue 12490 criterion 4)", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "inventory_connector_shadow");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function drain(inventory: ReturnType<typeof createInventoryServices>) {
    for (let pass = 0; pass < 10; pass += 1)
      if ((await inventory.importBatches.processNextImportBatchJob(claim)) === 0) return;
  }

  it("checks an export once per snapshot, refuses to apply it, and keeps only the newest per connection", async () => {
    const inventory = createInventoryServices(pools.inventory);
    const first = await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_first", "3"));
    const replay = await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_first", "3"));
    expect(replay).toEqual(first);
    expect(first).toEqual({ batchId: connectorShadowIdentity(snapshot("cisn_first", "3")).batchId, outcome: "queued" });
    await drain(inventory);

    const detail = await inventory.importBatches.getBatch(first.batchId, accountId);
    expect(detail).toMatchObject({
      source_key: "tcgplayer-csv",
      quantity_mode: "replace",
      total_count: 1,
      can_commit: false,
      connector_shadow: { captured_at: "2026-12-16T12:00:00.000Z", superseded: false },
    });
    await expect(inventory.importBatches.commitBatch({ batchId: first.batchId, accountId }, context)).rejects.toThrow(
      "checked automatically from your TCGplayer listings",
    );
    expect((await inventory.importBatches.listBatches({ accountId })).items.map((batch) => batch.batch_id)).toEqual([
      first.batchId,
    ]);

    const newer = await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_newer", "7"));
    const late = await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_late", "5"));
    expect([newer.outcome, late.outcome]).toEqual(["queued", "superseded"]);
    await drain(inventory);
    // Each pass removes finished superseded shadows with their job and staged input.
    await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_newer", "7"));

    expect((await inventory.importBatches.listBatches({ accountId })).items.map((batch) => batch.batch_id)).toEqual([
      newer.batchId,
    ]);
    expect(await inventory.importBatches.getBatch(first.batchId, accountId)).toBeNull();
    const left = await pools.inventory.query<{ snapshot_id: string; superseded: boolean }>(
      `SELECT snapshot_id, superseded_at IS NOT NULL AS superseded
       FROM inventory_import_connector_shadows WHERE account_id = $1 ORDER BY export_sequence`,
      [accountId],
    );
    expect(left.rows).toEqual([{ snapshot_id: "cisn_newer", superseded: false }]);
    const orphans = await pools.inventory.query<{ count: number }>(
      `SELECT
         (SELECT count(*) FROM inventory_import_batch_jobs WHERE payload->>'batchId' = $1)::integer
       + (SELECT count(*) FROM inventory_import_batch_job_inputs WHERE input_id = $2)::integer AS count`,
      [first.batchId, connectorShadowIdentity(snapshot("cisn_first", "3")).inputId],
    );
    expect(orphans.rows[0]!.count).toBe(0);
  });

  it("leaves seller attention to the imports a person started", async () => {
    const inventory = createInventoryServices(pools.inventory);
    const shadow = await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_attention", "1"));
    await drain(inventory);
    const held = await pools.inventory.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM inventory_import_batch_rows WHERE batch_id = $1 AND status = 'rejected'`,
      [shadow.batchId],
    );
    expect(held.rows[0]!.count).toBe(1);
    const source = createImportResolutionAttentionSourceFromReadModel(pools.inventory);
    expect(await source.load({ accountId, now: "2026-12-16T13:00:00.000Z" })).toEqual([]);
  });
});
