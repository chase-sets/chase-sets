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
import { connectorShadowIdentity, type InventoryConnectorLiveSnapshot } from "../api/connector-shadow";
import { createImportResolutionAttentionSourceFromReadModel } from "../read-model/seller-attention-source";
import { INVENTORY_IMPORT_CONNECTOR_SHADOW_JOB_KIND } from "../domain/job-kinds";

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

function snapshot(snapshotId: string, exportSequence: string, listings = 1): InventoryConnectorLiveSnapshot {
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
    rows: Array.from({ length: listings }, (_, index) => ({
      rowNumber: index + 2,
      values: Object.fromEntries(header.map((column) => [column, values[column] ?? ""])),
    })),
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

  /** Lets the time pass that a check ended early stays for. */
  const minutesLater = () =>
    pools.inventory.query(
      "UPDATE inventory_import_batch_jobs SET completed_at = completed_at - interval '6 minutes' WHERE status = 'failed'",
    );

  /** What is left of an export's check: its job, and how many of its rows were stored. */
  async function checkOf(of: InventoryConnectorLiveSnapshot) {
    const { batchId, jobId } = connectorShadowIdentity(of);
    const result = await pools.inventory.query<{ status: string; error: string | null; rows: number }>(
      `SELECT status, error_message AS error,
         (SELECT count(*)::integer FROM inventory_import_batch_rows WHERE batch_id = $2) AS rows
       FROM inventory_import_batch_jobs WHERE job_id = $1`,
      [jobId, batchId],
    );
    return result.rows[0] ?? null;
  }
  const replaced = { status: "failed", error: "import_check_replaced_by_newer_export" };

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
    // Read back from the row: no SKU link holds this listing, so its error is an ordinary one.
    expect(detail!.rows.map((row) => [row.status, row.held_reason])).toEqual([["rejected", null]]);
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

  it("records a listing the seller's TCGplayer listing review holds as a closed code on its row", async () => {
    await pools.inventory.query(
      `INSERT INTO inventory_channel_sku_links
         (account_id, provider_key, sku_id, connection_id, evidence_digest, listing, state, next_attempt_at, updated_at)
       VALUES ($1, 'tcgplayer', '7001001', 'conn_shadow', $2, '{}'::jsonb, 'matching', now(), now())`,
      [accountId, "d".repeat(64)],
    );
    const inventory = createInventoryServices(pools.inventory);
    const shadow = await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_held", "1"));
    await drain(inventory);
    const detail = await inventory.importBatches.getBatch(shadow.batchId, accountId);
    expect(detail!.rows.map((row) => [row.status, row.held_reason])).toEqual([
      ["rejected", "tcgplayer_listing_review"],
    ]);
    expect(detail!.held_count).toBe(1);
    // This catalog does not name the SKU, so the seller is told that rather than asked to wait.
    expect(detail!.rows[0]!.validation_errors[0]).toBe(
      "This item isn't in the Chase Sets catalog yet, so it isn't stocked.",
    );
    // An older release that resolves the row leaves the stored code in place; the read no longer counts it.
    await pools.inventory.query(
      `UPDATE inventory_import_batch_rows SET status = 'accepted', validation_errors = '[]'::jsonb WHERE batch_id = $1`,
      [shadow.batchId],
    );
    const stored = await pools.inventory.query<{ held_reason: string | null }>(
      `SELECT held_reason FROM inventory_import_batch_rows WHERE batch_id = $1`,
      [shadow.batchId],
    );
    expect(stored.rows).toEqual([{ held_reason: "tcgplayer_listing_review" }]);
    const resolved = await inventory.importBatches.getBatch(shadow.batchId, accountId);
    expect(resolved!.rows.map((row) => [row.status, row.held_reason])).toEqual([["accepted", null]]);
    expect(resolved!.held_count).toBe(0);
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
  /** A pool whose first ingest transaction stops right after its locked marker read, until released. */
  const pausingAfterMarkerRead = () =>
    pausingAfter((sql) => sql.includes("FROM inventory_import_connector_shadows") && sql.includes("FOR UPDATE"));

  /** A pool that stops right after its first statement of a kind, in or out of a transaction, until released. */
  function pausingAfter(kind: (sql: string) => boolean) {
    let reached!: () => void;
    let release!: () => void;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    let armed = true;
    const pause = async (sql: string) => {
      if (!armed || !kind(sql)) return;
      armed = false;
      reached();
      await released;
    };
    const pool: PgTransactionalPool = {
      ...pools.inventory,
      query: (async (sql: string, values?: readonly unknown[]) => {
        const result = await pools.inventory.query(sql, values);
        await pause(sql);
        return result;
      }) as PgQueryFunction,
      connect: async () => {
        const client = await pools.inventory.connect();
        return {
          release: (error) => client.release(error),
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            const result = await client.query<Row>(sql, values);
            await pause(sql);
            return result;
          },
        };
      },
    };
    return { pool, atGate, release };
  }

  function watch<T>(promise: Promise<T>) {
    let settled = false;
    void promise.then(
      () => (settled = true),
      () => (settled = true),
    );
    return () => settled;
  }

  async function batchesWithoutMarker() {
    const result = await pools.inventory.query<{ batch_id: string }>(
      `SELECT batch.batch_id FROM inventory_import_batches AS batch
       WHERE batch.account_id = $1
         AND NOT EXISTS (SELECT 1 FROM inventory_import_connector_shadows AS shadow WHERE shadow.batch_id = batch.batch_id)`,
      [accountId],
    );
    return result.rows.map((row) => row.batch_id);
  }

  it.each([
    ["a replay of the current export", true],
    ["two fresh exports", false],
  ])("serializes %s against a newer export on the connection's lock", async (_name, replay) => {
    const inventory = createInventoryServices(pools.inventory);
    const older = snapshot("cisn_older", "3");
    if (replay) {
      await inventory.importBatches.ingestConnectorLiveSnapshot(older);
      await drain(inventory);
    }
    // A stops inside its transaction, holding the lock, after reading X's marker as current.
    const gate = pausingAfterMarkerRead();
    const a = createInventoryServices(gate.pool).importBatches.ingestConnectorLiveSnapshot(older);
    await gate.atGate;
    // B ingests the newer Y and would supersede and remove X; it must wait for A's transaction.
    const b = inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_newer", "7"));
    const bSettled = watch(b);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bSettled()).toBe(false);
    gate.release();
    expect(await a).toMatchObject({ outcome: "queued" });
    expect(await b).toMatchObject({ outcome: "queued" });
    await drain(inventory);
    await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_newer", "7"));

    expect(await batchesWithoutMarker()).toEqual([]);
    expect((await inventory.importBatches.listBatches({ accountId })).items.map((batch) => batch.batch_id)).toEqual([
      connectorShadowIdentity(snapshot("cisn_newer", "7")).batchId,
    ]);
    // X is superseded and, once its check is over, removed with its job.
    await minutesLater();
    await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_newer", "7"));
    const x = connectorShadowIdentity(older);
    expect(await inventory.importBatches.getBatch(x.batchId, accountId)).toBeNull();
    const jobs = await pools.inventory.query(`SELECT 1 FROM inventory_import_batch_jobs WHERE job_id = $1`, [x.jobId]);
    expect(jobs.rows).toEqual([]);
  });

  it("never recreates a batch when a removed export is replayed after a newer one", async () => {
    const inventory = createInventoryServices(pools.inventory);
    const older = snapshot("cisn_removed", "3");
    await inventory.importBatches.ingestConnectorLiveSnapshot(older);
    await drain(inventory);
    await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_current", "7"));
    await drain(inventory);
    await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_current", "7"));
    const x = connectorShadowIdentity(older);
    expect(await inventory.importBatches.getBatch(x.batchId, accountId)).toBeNull();

    expect(await inventory.importBatches.ingestConnectorLiveSnapshot(older)).toEqual({
      batchId: x.batchId,
      outcome: "superseded",
    });
    expect(await inventory.importBatches.getBatch(x.batchId, accountId)).toBeNull();
    const jobs = await pools.inventory.query(`SELECT 1 FROM inventory_import_batch_jobs WHERE job_id = $1`, [x.jobId]);
    expect(jobs.rows).toEqual([]);
    expect(await batchesWithoutMarker()).toEqual([]);
  });

  it("stores a shape that releases before the marker read as not committable", async () => {
    const inventory = createInventoryServices(pools.inventory);
    const shadow = await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_old_pod", "1"));
    // From the header insert on, before validation writes any row or count.
    const header = await pools.inventory.query<{ status: string }>(
      `SELECT status FROM inventory_import_batches WHERE batch_id = $1`,
      [shadow.batchId],
    );
    expect(header.rows).toEqual([{ status: "expired" }]);
    await drain(inventory);
    const stored = await pools.inventory.query<{ status: string; job_kind: string }>(
      `SELECT batch.status, job.job_kind FROM inventory_import_batches AS batch
       JOIN inventory_import_batch_jobs AS job ON job.payload->>'batchId' = batch.batch_id
       WHERE batch.batch_id = $1`,
      [shadow.batchId],
    );
    // Older releases read the stored status first and refuse to commit or fix an expired batch, and their
    // workers never claim the shadow's job kind.
    expect(stored.rows).toEqual([{ status: "expired", job_kind: INVENTORY_IMPORT_CONNECTOR_SHADOW_JOB_KIND }]);
  });

  it("refuses inside the commit job when a batch gained its marker after the commit was queued", async () => {
    await pools.inventory.query(
      "INSERT INTO inventory_catalog_items (catalog_item_id, status) VALUES ('cat_shadow_synthetic', 'active')",
    );
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id, account_id, name, ship_from_code, ship_from_address)
       VALUES ('loc_shadow_synthetic', $1, 'Synthetic shelf', 'MAIN', $2::jsonb)`,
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
    const inventory = createInventoryServices(pools.inventory);
    const created = await inventory.importBatches.enqueueCreateBatchJob(
      {
        accountId,
        parsedRows: [
          {
            rowNumber: 1,
            values: {
              catalogItemId: "cat_shadow_synthetic",
              storageLocationId: "loc_shadow_synthetic",
              totalQuantity: "2",
            },
          },
        ],
      },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    const batchId = created.payload.batchId!;
    // A commit queued as any release would, before this batch is known to be a shadow.
    const commitJob = await inventory.importBatches.enqueueCommitBatchJob(
      { accountId, batchId },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    await pools.inventory.query(
      `INSERT INTO inventory_import_connector_shadows
         (batch_id, account_id, provider_key, connection_id, snapshot_id, export_sequence, job_id, input_id, captured_at)
       VALUES ($1, $2, 'tcgplayer', 'conn_shadow', 'cisn_late_marker', 1, 'job_unused', 'input_unused', now())`,
      [batchId, accountId],
    );

    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);

    const job = await pools.inventory.query<{ status: string; error_message: string | null }>(
      `SELECT status, error_message FROM inventory_import_batch_jobs WHERE job_id = $1`,
      [commitJob.jobId],
    );
    expect(job.rows).toEqual([{ status: "failed", error_message: "import_commit_refused_connector_shadow" }]);
    const rows = await pools.inventory.query<{ status: string; commit_claim_token: string | null }>(
      `SELECT status, commit_claim_token FROM inventory_import_batch_rows WHERE batch_id = $1`,
      [batchId],
    );
    expect(rows.rows).toEqual([{ status: "accepted", commit_claim_token: null }]);
    const batch = await pools.inventory.query<{ committed_count: number }>(
      `SELECT committed_count FROM inventory_import_batches WHERE batch_id = $1`,
      [batchId],
    );
    expect(batch.rows).toEqual([{ committed_count: 0 }]);
  });

  it("ends the checks a newer export replaces, and removes them once no worker can be on them", async () => {
    const inventory = createInventoryServices(pools.inventory);
    const running = snapshot("cisn_running", "3", 3);
    const queued = snapshot("cisn_queued", "5", 3);
    const newest = snapshot("cisn_newest", "7", 3);
    await inventory.importBatches.ingestConnectorLiveSnapshot(running);
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    expect(await checkOf(running)).toEqual({ status: "running", error: null, rows: 1 });

    await inventory.importBatches.ingestConnectorLiveSnapshot(queued);
    expect(await checkOf(running)).toEqual({ ...replaced, rows: 1 });
    await inventory.importBatches.ingestConnectorLiveSnapshot(newest);
    expect(await checkOf(queued)).toEqual({ ...replaced, rows: 0 });

    // Only the newest one's rows are left to check, and its own count is not touched by the others.
    for (let row = 0; row < 3; row += 1) expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(0);
    expect(await checkOf(newest)).toEqual({ status: "completed", error: null, rows: 3 });
    expect([await checkOf(running), await checkOf(queued)]).toEqual([
      { ...replaced, rows: 1 },
      { ...replaced, rows: 0 },
    ]);

    // Replayed right away, the newest removes neither: a worker may still hold one of their rows.
    await inventory.importBatches.ingestConnectorLiveSnapshot(newest);
    expect([await checkOf(running), await checkOf(queued)]).not.toContain(null);
    await minutesLater();
    await inventory.importBatches.ingestConnectorLiveSnapshot(newest);
    expect([await checkOf(running), await checkOf(queued)]).toEqual([null, null]);
    expect(await batchesWithoutMarker()).toEqual([]);
    const left = await pools.inventory.query<{ units: number; rows: number; reasons: string[] }>(
      `SELECT (SELECT count(*)::integer FROM inventory_import_batch_work_units) AS units,
         (SELECT count(*)::integer FROM inventory_import_batch_rows) AS rows,
         (SELECT array_agg(reason) FROM inventory_import_source_cleanup) AS reasons`,
    );
    expect(left.rows).toEqual([
      { units: 3, rows: 3, reasons: ["connector-shadow-superseded", "connector-shadow-superseded"] },
    ]);
  });

  it("ends checks that were replaced before, and leaves every other import alone", async () => {
    const inventory = createInventoryServices(pools.inventory);
    const older = snapshot("cisn_before", "3", 2);
    const newer = snapshot("cisn_after", "7", 2);
    const elsewhere = { ...snapshot("cisn_elsewhere", "1", 2), connectionId: "conn_other" };
    for (const one of [older, newer, elsewhere]) await inventory.importBatches.ingestConnectorLiveSnapshot(one);
    // A release before this one marked the older export replaced and left its check in the queue.
    await pools.inventory.query(
      `UPDATE inventory_import_batch_jobs SET status = 'queued', error_message = NULL, completed_at = NULL
       WHERE job_id = $1`,
      [connectorShadowIdentity(older).jobId],
    );
    const own = await inventory.importBatches.enqueueCreateBatchJob(
      { accountId, parsedRows: [{ rowNumber: 1, values: { catalogItemId: "cat_none", totalQuantity: "2" } }] },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    const maintain = () =>
      inventory.importBatches.pruneImportBatchJobRetention({
        completedBefore: "2000-01-01T00:00:00.000Z",
        stagedInputCreatedBefore: "2000-01-01T00:00:00.000Z",
      });

    expect((await maintain()).connectorShadows).toBe(0);
    expect(await checkOf(older)).toEqual({ ...replaced, rows: 0 });
    expect(await inventory.importBatches.getBatch(connectorShadowIdentity(older).batchId, accountId)).toMatchObject({
      connector_shadow: { superseded: true },
    });
    for (const open of [newer, elsewhere]) expect(await checkOf(open)).toMatchObject({ status: "queued" });
    expect(await inventory.importBatches.getImportBatchJob(own.jobId)).toMatchObject({ status: "queued" });

    await minutesLater();
    expect((await maintain()).connectorShadows).toBe(1);
    expect(await checkOf(older)).toBeNull();
    await drain(inventory);
    for (const open of [newer, elsewhere])
      expect(await checkOf(open)).toEqual({ status: "completed", error: null, rows: 2 });
    expect(await inventory.importBatches.getImportBatchJob(own.jobId)).toMatchObject({ status: "completed" });
  });

  it.each([
    // Its row is matched but not stored: nothing more goes into the batch.
    ["before it stores the row", (sql: string) => sql.includes("SELECT row.row_id, row.status FROM"), 0],
    // Its transaction holds the job, so the export waits for that one row.
    ["while it stores the row", (sql: string) => sql.includes("INSERT INTO inventory_import_batch_rows"), 1],
  ])("ends a check whose worker is on a row, %s", async (_name, at, stored) => {
    const inventory = createInventoryServices(pools.inventory);
    const older = snapshot("cisn_worked", "3", 2);
    await inventory.importBatches.ingestConnectorLiveSnapshot(older);
    const gate = pausingAfter(at);
    const working = createInventoryServices(gate.pool).importBatches.processNextImportBatchJob(claim);
    await gate.atGate;
    const ingest = inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_replacing", "7"));
    const ingested = watch(ingest);
    if (stored === 0) await ingest;
    else await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ingested()).toBe(stored === 0);
    gate.release();

    expect(await working).toBe(1);
    expect(await ingest).toMatchObject({ outcome: "queued" });
    expect(await checkOf(older)).toEqual({ ...replaced, rows: stored });
    await drain(inventory);
    expect(await checkOf(older)).toEqual({ ...replaced, rows: stored });
    expect(await checkOf(snapshot("cisn_replacing", "7"))).toEqual({ status: "completed", error: null, rows: 1 });
  });

  /** A pool whose ingest transactions refuse to wait on any row lock: a wait fails instead of passing slowly. */
  function refusingLockWaits() {
    const pool: PgTransactionalPool = {
      ...pools.inventory,
      query: ((sql: string, values?: readonly unknown[]) => pools.inventory.query(sql, values)) as PgQueryFunction,
      connect: async () => {
        const client = await pools.inventory.connect();
        return {
          release: (error) => client.release(error),
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            // The ingest's first statement, inside its transaction.
            if (sql.includes("pg_advisory_xact_lock")) await client.query("SET LOCAL lock_timeout = '2s'");
            return client.query<Row>(sql, values);
          },
        };
      },
    };
    return pool;
  }

  it("supersedes alongside the resume-window expiry of the same staged input without waiting on it", async () => {
    const inventory = createInventoryServices(pools.inventory);
    const older = snapshot("cisn_expiring", "3");
    const x = connectorShadowIdentity(older);
    await inventory.importBatches.ingestConnectorLiveSnapshot(older);
    await drain(inventory);
    const order: string[] = [];
    // The expiry's transaction holds X's staged input, as its statement does before it writes the audit key.
    const expiry = await pools.inventory.connect();
    try {
      await expiry.query("BEGIN");
      await expiry.query(
        `SELECT input.input_id FROM inventory_import_batch_job_inputs AS input
         WHERE input.input_id = $1 ORDER BY input.created_at ASC, input.input_id ASC FOR UPDATE OF input`,
        [x.inputId],
      );
      // The lock is held: anyone else asking for it now would have to wait.
      await expect(
        pools.inventory.query(`SELECT 1 FROM inventory_import_batch_job_inputs WHERE input_id = $1 FOR UPDATE NOWAIT`, [
          x.inputId,
        ]),
      ).rejects.toMatchObject({ code: "55P03" });
      // The newer export supersedes X. Its cleanup must skip the held input rather than wait: under its lock
      // timeout a wait would fail the ingest, so success means it never waited.
      const superseded = await createInventoryServices(refusingLockWaits()).importBatches.ingestConnectorLiveSnapshot(
        snapshot("cisn_after_expiry", "7"),
      );
      expect(superseded).toMatchObject({ outcome: "queued" });
      order.push("ingest committed");
      // The expiry goes on to its audit key and delete, which nothing else holds.
      await expiry.query(
        `INSERT INTO inventory_import_source_cleanup (input_id, snapshot_version, snapshot_hash, reason, deleted_at)
         SELECT input_id, snapshot_version, snapshot_hash, 'precommit-resume-window-expired', now()
         FROM inventory_import_batch_job_inputs WHERE input_id = $1
         ON CONFLICT (input_id) DO NOTHING`,
        [x.inputId],
      );
      await expiry.query(`DELETE FROM inventory_import_batch_job_inputs WHERE input_id = $1`, [x.inputId]);
      await expiry.query("COMMIT");
      order.push("expiry committed");
    } catch (error) {
      await expiry.query("ROLLBACK");
      throw error;
    } finally {
      expiry.release();
    }
    // The ingest committed while the expiry still held X's input.
    expect(order).toEqual(["ingest committed", "expiry committed"]);
    // X was superseded but left in place, since its input was held.
    expect(await inventory.importBatches.getBatch(x.batchId, accountId)).toMatchObject({
      connector_shadow: { superseded: true },
    });

    // The next pass removes X, whose input the expiry already audited and removed.
    await drain(inventory);
    await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot("cisn_after_expiry", "7"));
    expect(await inventory.importBatches.getBatch(x.batchId, accountId)).toBeNull();
    const audit = await pools.inventory.query<{ reason: string }>(
      `SELECT reason FROM inventory_import_source_cleanup WHERE input_id = $1`,
      [x.inputId],
    );
    expect(audit.rows).toEqual([{ reason: "precommit-resume-window-expired" }]);
    expect(await batchesWithoutMarker()).toEqual([]);
  });

  it("runs the periodic expiry and a superseding export concurrently without a deadlock", async () => {
    const inventory = createInventoryServices(pools.inventory);
    for (let round = 0; round < 5; round += 1) {
      await inventory.importBatches.ingestConnectorLiveSnapshot(snapshot(`cisn_race_${round}`, String(2 * round + 1)));
      await drain(inventory);
      const [pruned, ingested] = await Promise.allSettled([
        createInventoryServices(pools.inventory).importBatches.pruneImportBatchJobRetention({
          completedBefore: "2000-01-01T00:00:00.000Z",
          stagedInputCreatedBefore: "2999-01-01T00:00:00.000Z",
        }),
        inventory.importBatches.ingestConnectorLiveSnapshot(snapshot(`cisn_race_next_${round}`, String(2 * round + 2))),
      ]);
      expect([pruned.status, ingested.status]).toEqual(["fulfilled", "fulfilled"]);
      await drain(inventory);
    }
    expect(await batchesWithoutMarker()).toEqual([]);
  });
});
