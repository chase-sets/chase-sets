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
import { type PgQueryFunction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import { createPostgresDurableJobWorkUnitStore } from "@chase-sets/platform-runtime/durable-job-work-units";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { module as inventoryModule } from "../../../index";
import { createInventoryServices } from "../../../support/runtime-support/services";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import { createInventoryImportBatchRuntime } from "../api/runtime";
import { loadInventoryImportSnapshotPage, stageInventoryImportSnapshot } from "../api/safe-snapshot";
import { prepareInventoryImportSnapshot } from "../api/safe-snapshot";
import { migrateInventoryImportSource } from "../api/source-migration";
import { contractionLedgerRows, enterSourceFloor, rawSourceColumns } from "./source-floor-fixture";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for C3 import recovery DB proof.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_c3_synthetic" as AccountId;
const authority: EventStoreContext = {
  tenantId: "tnt_c3_synthetic",
  audit: { performedByUserId: "usr_c3_synthetic", forAccountId: accountId },
};
const params = {
  accountId,
  csvText: "catalogItemId,storageLocationId,totalQuantity\ncat_c3_synthetic,loc_c3_synthetic,2",
};
const claim = { claimOwnerId: "c3-worker-synthetic", claimTtlMs: 30_000 };

describeDb("issue-7169-c3-create-row-recovery", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "inventory_c3_recovery");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await pools.inventory.query(
      "INSERT INTO inventory_catalog_items (catalog_item_id, status) VALUES ('cat_c3_synthetic', 'active')",
    );
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id, account_id, name, ship_from_code)
      VALUES ('loc_c3_synthetic', $1, 'Synthetic shelf', 'MAIN')`,
      [accountId],
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });
  const services = () => createInventoryServices(pools.inventory);

  it("refuses conflicting eBay listings before recording any import, mutation attempt or stock", async () => {
    const inventory = services();
    const csvText = [
      "Item number,CD:Professional Grader - (ID: 27501),CDA:Certification Number - (ID: 27503),Available quantity",
      "101,TAG,#00123456,1",
      "102,TAG,00123456,1",
    ].join("\n");
    await expect(async () =>
      inventory.importBatches.enqueueCreateBatchJob(
        { accountId, sourceKey: "ebay-csv", csvText },
        withInventoryMutationAttempt(authority, randomUUID()),
      ),
    ).rejects.toMatchObject({ conflicts: [{ kind: "slab", first: 2, second: 3 }] });
    const counts = await pools.inventory.query(`SELECT
      (SELECT count(*)::integer FROM inventory_import_batches) AS batches,
      (SELECT count(*)::integer FROM inventory_import_batch_rows) AS rows,
      (SELECT count(*)::integer FROM inventory_import_batch_jobs) AS jobs,
      (SELECT count(*)::integer FROM inventory_import_batch_job_inputs) AS inputs,
      (SELECT count(*)::integer FROM inventory_import_snapshot_rows) AS sources,
      (SELECT count(*)::integer FROM inventory_mutation_attempts) AS attempts,
      (SELECT count(*)::integer FROM inventory_items) AS items,
      (SELECT count(*)::integer FROM event_store_events) AS events`);
    expect(counts.rows).toEqual([
      { batches: 0, rows: 0, jobs: 0, inputs: 0, sources: 0, attempts: 0, items: 0, events: 0 },
    ]);
  });

  it.each(["csv", "parsed", "normalized"])(
    "issue-7169-c3-safe-rollout: lossless %s legacy source conversion is replay-safe",
    async (kind) => {
      await enterSourceFloor(pools.inventory);
      const original = prepareInventoryImportSnapshot(params);
      const inputId = `input_legacy_${kind}_synthetic`;
      if (kind !== "normalized")
        await pools.inventory.query(
          `INSERT INTO inventory_import_batch_job_inputs
      (input_id, account_id, csv_text, parsed_rows, source_filename, created_at) VALUES ($1, $2, $3, $4::jsonb, 'private-synthetic.csv', now())`,
          [
            inputId,
            accountId,
            kind === "csv" ? params.csvText : null,
            kind === "parsed"
              ? JSON.stringify([
                  {
                    rowNumber: 2,
                    values: {
                      catalogItemId: "cat_c3_synthetic",
                      storageLocationId: "loc_c3_synthetic",
                      totalQuantity: "2",
                    },
                  },
                ])
              : null,
          ],
        );
      const fallback = { inputId, normalizedRows: original.rows };
      await pools.inventory.query(
        `INSERT INTO inventory_import_batch_jobs (job_id, job_kind, status, payload, progress, created_at, updated_at)
         VALUES ($1, 'create', 'queued', $2::jsonb, '{"phase":"queued","total":1}'::jsonb, now(), now())`,
        [
          `job_legacy_${kind}_synthetic`,
          JSON.stringify({ accountId, batchId: `imb_legacy_${kind}`, create: fallback }),
        ],
      );
      await bootstrapContextDatabase(inventoryModule, pools.inventory);
      await bootstrapContextDatabase(inventoryModule, pools.inventory);
      expect(await migrateInventoryImportSource(pools.inventory, inputId, accountId, fallback)).toEqual(
        original.header,
      );
      expect((await loadInventoryImportSnapshotPage(pools.inventory, inputId, accountId)).rows).toEqual(original.rows);
      const retained = await pools.inventory.query(
        "SELECT snapshot_version FROM inventory_import_batch_job_inputs WHERE input_id = $1",
        [inputId],
      );
      expect(retained.rows).toEqual([{ snapshot_version: 1 }]);
      expect(
        (
          await pools.inventory.query(
            "SELECT job_kind, payload #> '{create,normalizedRows}' AS rows FROM inventory_import_batch_jobs",
          )
        ).rows,
      ).toEqual([{ job_kind: "create-snapshot-v1", rows: null }]);
      expect(await rawSourceColumns(pools.inventory)).toEqual([]);
      expect(await contractionLedgerRows(pools.inventory)).toHaveLength(1);
    },
  );

  it("issue-7169-c3-safe-rollout: interrupted conversion preserves old work, then contracts after compatible readers", async () => {
    await enterSourceFloor(pools.inventory);
    const inventory = services();
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      params,
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    await pools.inventory.query(`DELETE FROM inventory_import_snapshot_rows WHERE input_id = $1`, [
      job.payload.create!.inputId,
    ]);
    await pools.inventory.query(
      `UPDATE inventory_import_batch_job_inputs SET snapshot_version = NULL,
      snapshot_hash = NULL, csv_text = $2, source_filename = 'private-synthetic.csv' WHERE input_id = $1`,
      [job.payload.create!.inputId, params.csvText],
    );
    let killed = false;
    const interrupted: PgTransactionalPool = {
      query: ((sql: string, values?: readonly unknown[]) => pools.inventory.query(sql, values)) as PgQueryFunction,
      connect: async () => {
        const client = await pools.inventory.connect();
        return {
          release: (error) => client.release(error),
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            const result = await client.query<Row>(sql, values);
            if (!killed && sql.includes("INSERT INTO inventory_import_snapshot_rows")) {
              killed = true;
              throw new Error("synthetic-conversion-kill");
            }
            return result;
          },
        };
      },
    };
    await expect(bootstrapContextDatabase(inventoryModule, interrupted)).rejects.toThrow("synthetic-conversion-kill");
    expect(
      (await pools.inventory.query("SELECT csv_text, snapshot_version FROM inventory_import_batch_job_inputs")).rows,
    ).toEqual([{ csv_text: params.csvText, snapshot_version: null }]);
    expect((await pools.inventory.query("SELECT row_number FROM inventory_import_snapshot_rows")).rows).toEqual([]);
    expect(await rawSourceColumns(pools.inventory)).toHaveLength(4);
    expect(await contractionLedgerRows(pools.inventory)).toEqual([]);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    expect(await rawSourceColumns(pools.inventory)).toEqual([]);
    expect(await contractionLedgerRows(pools.inventory)).toHaveLength(1);
    expect(
      (await loadInventoryImportSnapshotPage(pools.inventory, job.payload.create!.inputId, accountId)).rows,
    ).toHaveLength(1);
    await inventory.importBatches.processNextImportBatchJob(claim);
    expect((await inventory.importBatches.getImportBatchJob(job.jobId))?.status).toBe("completed");
    const beforeProbe = await pools.inventory.query<{ xmin: string }>(
      "SELECT xmin::text AS xmin FROM inventory_import_batch_rows ORDER BY row_id LIMIT 1",
    );
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    const afterProbe = await pools.inventory.query<{ xmin: string }>(
      "SELECT xmin::text AS xmin FROM inventory_import_batch_rows ORDER BY row_id LIMIT 1",
    );
    expect(afterProbe.rows).toEqual(beforeProbe.rows);
  });

  it("issue-7169-c3-safe-rollout: base workers ignore fenced jobs before and after legacy conversion", async () => {
    const inventory = services();
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      params,
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    const baseJobStore = createPostgresDurableJobStore<
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>
    >(pools.inventory, { jobsTable: "inventory_import_batch_jobs", eventsTable: "inventory_import_batch_job_events" });
    const baseUnitStore = createPostgresDurableJobWorkUnitStore<
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      { rowNumber: number },
      Record<string, unknown>
    >(
      pools.inventory,
      {
        jobsTable: "inventory_import_batch_jobs",
        eventsTable: "inventory_import_batch_job_events",
        workUnitsTable: "inventory_import_batch_work_units",
      },
      { workflowName: "inventory.import-batch" },
    );
    expect(
      (await pools.inventory.query("SELECT job_kind FROM inventory_import_batch_jobs WHERE job_id = $1", [job.jobId]))
        .rows,
    ).toEqual([{ job_kind: "create-snapshot-v1" }]);
    expect(
      (
        await baseUnitStore.claimNext({
          claimOwnerId: "base-old",
          claimTtlMs: 30_000,
          workflowMaxActiveClaims: 1,
          jobMaxActiveClaims: 1,
          jobKinds: ["create"],
        })
      ).claim,
    ).toBeNull();
    expect(
      await baseJobStore.claimNext({ claimOwnerId: "base-old", claimTtlMs: 30_000, jobKinds: ["create"] }),
    ).toBeNull();

    await enterSourceFloor(pools.inventory);
    await pools.inventory.query("DELETE FROM inventory_import_snapshot_rows WHERE input_id = $1", [
      job.payload.create!.inputId,
    ]);
    await pools.inventory.query(
      `UPDATE inventory_import_batch_job_inputs SET snapshot_version = NULL, snapshot_hash = NULL, csv_text = $2, source_filename = 'legacy.csv' WHERE input_id = $1`,
      [job.payload.create!.inputId, params.csvText],
    );
    await pools.inventory.query("UPDATE inventory_import_batch_jobs SET job_kind = 'create' WHERE job_id = $1", [
      job.jobId,
    ]);
    await pools.inventory.query("UPDATE inventory_import_batch_work_units SET unit_kind = 'create' WHERE job_id = $1", [
      job.jobId,
    ]);
    // A base rollback inside the floor window still writes a raw legacy source.
    await pools.inventory.query(
      `INSERT INTO inventory_import_batch_job_inputs (input_id, account_id, csv_text, parsed_rows, source_filename, created_at)
       VALUES ('input_rollback_synthetic', $1, $2, NULL, 'rollback.csv', now())`,
      [accountId, params.csvText],
    );
    expect(
      (
        await pools.inventory.query(
          "SELECT csv_text FROM inventory_import_batch_job_inputs WHERE input_id = 'input_rollback_synthetic'",
        )
      ).rows,
    ).toEqual([{ csv_text: params.csvText }]);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    expect(
      (await pools.inventory.query("SELECT job_kind FROM inventory_import_batch_jobs WHERE job_id = $1", [job.jobId]))
        .rows,
    ).toEqual([{ job_kind: "create-snapshot-v1" }]);
    expect(
      (
        await baseUnitStore.claimNext({
          claimOwnerId: "base-old-2",
          claimTtlMs: 30_000,
          workflowMaxActiveClaims: 1,
          jobMaxActiveClaims: 1,
          jobKinds: ["create"],
        })
      ).claim,
    ).toBeNull();
    expect(
      await baseJobStore.claimNext({ claimOwnerId: "base-old-2", claimTtlMs: 30_000, jobKinds: ["create"] }),
    ).toBeNull();
    expect(
      (
        await pools.inventory.query(
          "SELECT input_id, snapshot_version FROM inventory_import_batch_job_inputs ORDER BY input_id = $1 DESC",
          [job.payload.create!.inputId],
        )
      ).rows,
    ).toEqual([
      { input_id: job.payload.create!.inputId, snapshot_version: 1 },
      { input_id: "input_rollback_synthetic", snapshot_version: 1 },
    ]);
    expect(await rawSourceColumns(pools.inventory)).toEqual([]);
    // Rollback below the floor is unsupported once the raw columns are gone.
    await expect(
      pools.inventory.query(
        `INSERT INTO inventory_import_batch_job_inputs (input_id, account_id, csv_text, created_at)
         VALUES ('input_rollback_late_synthetic', $1, $2, now())`,
        [accountId, params.csvText],
      ),
    ).rejects.toMatchObject({ code: "42703" });
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    expect((await inventory.importBatches.getImportBatchJob(job.jobId))?.status).toBe("completed");
  });

  it("issue-7169-c3-create-status: fenced jobs derive validation, failure and ambiguity states", async () => {
    const inventory = services();
    const statusParams = {
      accountId,
      parsedRows: [
        {
          rowNumber: 1,
          values: { catalogItemId: "cat_c3_synthetic", storageLocationId: "loc_c3_synthetic", totalQuantity: "1" },
        },
        {
          rowNumber: 2,
          values: { catalogItemId: "cat_c3_synthetic", storageLocationId: "loc_c3_synthetic", totalQuantity: "1" },
        },
      ],
    } as const;
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      statusParams,
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    expect(job.jobKind).toBe("create-snapshot-v1");
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    expect((await inventory.importBatches.getBatch(job.payload.batchId!, accountId))?.status).toBe("validating");
    await expect(
      inventory.importBatches.commitBatch({ batchId: job.payload.batchId!, accountId }, authority),
    ).rejects.toThrow("Import validation must finish before committing rows.");
    await pools.inventory.query(
      `UPDATE inventory_import_batch_jobs
       SET status = 'failed', progress = jsonb_set(progress, '{phase}', '"failed"'::jsonb)
       WHERE job_id = $1`,
      [job.jobId],
    );
    expect((await inventory.importBatches.getBatch(job.payload.batchId!, accountId))?.status).toBe("failed-safe");
    await pools.inventory.query(
      `UPDATE inventory_import_batch_jobs
       SET status = 'completed', progress = jsonb_set(progress, '{total}', '999'::jsonb)
       WHERE job_id = $1`,
      [job.jobId],
    );
    expect((await inventory.importBatches.getBatch(job.payload.batchId!, accountId))?.status).toBe("ambiguous");
  });

  it("issue-7169-c3-safe-rollout: isolates poison retained records and continues valid work", async () => {
    await enterSourceFloor(pools.inventory);
    const inventory = services();
    const valid = await inventory.importBatches.enqueueCreateBatchJob(
      params,
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    await pools.inventory.query("DELETE FROM inventory_import_snapshot_rows WHERE input_id = $1", [
      valid.payload.create!.inputId,
    ]);
    await pools.inventory.query(
      `UPDATE inventory_import_batch_job_inputs SET snapshot_version = NULL, snapshot_hash = NULL, csv_text = $2 WHERE input_id = $1`,
      [valid.payload.create!.inputId, params.csvText],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_import_batches (batch_id, account_id, status, total_count, accepted_count, created_at, updated_at, source_key)
       VALUES ('imb_poison_synthetic', $1, 'uploaded', 1, 1, now(), now(), 'native-csv')`,
      [accountId],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_import_batch_rows (row_id, batch_id, row_number, status, raw_row, created_at, updated_at)
       VALUES ('imr_poison_synthetic', 'imb_poison_synthetic', 1, 'accepted', $1::jsonb, now(), now())`,
      [JSON.stringify({ rowNote: "restocked, see https://synthetic.invalid/listing" })],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_import_batch_job_inputs (input_id, account_id, csv_text, source_filename, created_at)
       VALUES ('input_poison_synthetic', $1, $2, 'legacy.csv', now())`,
      [accountId, "catalogItemId,totalQuantity\n" + "x".repeat(1_025)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_import_batches (batch_id, account_id, status, total_count, created_at, updated_at)
       VALUES ('imb_poison_job_synthetic', $1, 'uploaded', 1, now(), now())`,
      [accountId],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_import_batch_jobs
       (job_id, job_kind, status, payload, progress, created_at, updated_at)
       VALUES ('job_poison_synthetic', 'create', 'queued', $1::jsonb, $2::jsonb, now(), now())`,
      [
        JSON.stringify({
          accountId,
          batchId: "imb_poison_job_synthetic",
          create: { inputId: "input_poison_synthetic" },
        }),
        JSON.stringify({ phase: "queued", total: 1 }),
      ],
    );
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    const poisonedInput = await pools.inventory.query<{ input: Record<string, unknown> }>(
      "SELECT to_jsonb(input) AS input FROM inventory_import_batch_job_inputs AS input WHERE input_id = 'input_poison_synthetic'",
    );
    expect(poisonedInput.rows).toHaveLength(1);
    expect(poisonedInput.rows[0].input).toMatchObject({ snapshot_version: null });
    for (const column of ["csv_text", "parsed_rows", "source_filename"])
      expect(poisonedInput.rows[0].input).not.toHaveProperty(column);
    const retained = await pools.inventory.query<{ raw_row: Record<string, unknown> }>(
      "SELECT raw_row FROM inventory_import_batch_rows WHERE row_id = 'imr_poison_synthetic'",
    );
    expect(JSON.stringify(retained.rows[0].raw_row)).not.toContain("https://synthetic.invalid");
    expect(JSON.stringify(retained.rows[0].raw_row)).toContain("legacy import value redacted");
    expect(
      (
        await pools.inventory.query(
          "SELECT status, error_message FROM inventory_import_batch_jobs WHERE job_id = 'job_poison_synthetic'",
        )
      ).rows,
    ).toEqual([{ status: "failed", error_message: "import_job_failed_reconciliation_required" }]);
    expect((await services().importBatches.getBatch("imb_poison_job_synthetic", accountId))?.status).toBe(
      "failed-safe",
    );
    for (const table of [
      "inventory_import_batch_job_inputs",
      "inventory_import_batches",
      "inventory_import_batch_rows",
      "inventory_import_batch_jobs",
      "inventory_import_batch_work_units",
      "inventory_import_batch_job_events",
      "inventory_import_snapshot_rows",
      "inventory_import_source_cleanup",
      "inventory_import_account_sku_mappings",
    ]) {
      const scan = await pools.inventory.query<{ leaked: boolean }>(
        `SELECT to_jsonb(t)::text LIKE '%https://%' AS leaked FROM ${table} AS t`,
      );
      expect(
        scan.rows.some((row) => row.leaked),
        `${table} contains a URL`,
      ).toBe(false);
    }
    await inventory.importBatches.processNextImportBatchJob(claim);
    expect((await inventory.importBatches.getImportBatchJob(valid.jobId))?.status).toBe("completed");
  });

  it("issue-7169-c3-create-row-recovery: reads all 10k source rows in bounded pages and reaches a decisive row beyond the first page", async () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => ({
      rowNumber: index + 1,
      values: { catalogItemId: "cat_c3_synthetic", totalQuantity: "1", sellerSku: `SKU-${index}` },
    }));
    const snapshot = prepareInventoryImportSnapshot({ accountId, sourceKey: "saved-list", parsedRows: rows });
    await stageInventoryImportSnapshot(pools.inventory, "input_10k_synthetic", snapshot);
    let after = 0;
    let read = 0;
    let pages = 0;
    for (;;) {
      const page = await loadInventoryImportSnapshotPage(pools.inventory, "input_10k_synthetic", accountId, after);
      expect(page.rows.length).toBeLessThanOrEqual(100);
      if (!page.rows.length) break;
      read += page.rows.length;
      pages++;
      after = page.rows[page.rows.length - 1].rowNumber;
    }
    expect({ read, pages, after }).toEqual({ read: 10_000, pages: 100, after: 10_000 });
    expect(
      (await loadInventoryImportSnapshotPage(pools.inventory, "input_10k_synthetic", accountId, 0, 10_000)).rows[0]
        .values.sellerSku,
    ).toBe("SKU-9999");
    await expect(
      loadInventoryImportSnapshotPage(pools.inventory, "input_10k_synthetic", "acc_c3_other", 0, 10_000),
    ).rejects.toThrow();
    await pools.inventory.query(
      `INSERT INTO inventory_import_batches
      (batch_id, account_id, status, total_count, accepted_count, created_at, updated_at)
      VALUES ('imb_paged_synthetic', $1, 'uploaded', 10000, 10000, now(), now())`,
      [accountId],
    );
    await pools.inventory.query(`INSERT INTO inventory_import_batch_rows
      (row_id, batch_id, row_number, status, seller_sku, created_at, updated_at)
      SELECT 'imr_paged_synthetic_' || number, 'imb_paged_synthetic', number, 'accepted', 'SKU-' || number, now(), now()
      FROM generate_series(1, 10000) AS number`);
    const first = await services().importBatches.getBatch("imb_paged_synthetic", accountId);
    expect(first).toMatchObject({ total_count: 10_000, status: "ready-to-commit" });
    expect(first?.rows).toHaveLength(100);
    const last = await services().importBatches.getBatch("imb_paged_synthetic", accountId, {
      limit: 100,
      offset: 9_900,
    });
    expect(last?.rows).toHaveLength(100);
    expect(last?.rows[99].seller_sku).toBe("SKU-10000");
    expect(await services().importBatches.getBatch("imb_paged_synthetic", "acc_c3_other")).toBeNull();
  });

  it("issue-7169-c3-create-row-recovery: shutdown relinquishes a claim without losing the accepted source or writing a row", async () => {
    const inventory = services();
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      params,
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    const controller = new AbortController();
    const worker = createInventoryImportBatchRuntime({
      db: pools.inventory,
      items: inventory.items,
      catalogItems: {
        ...inventory.catalogItems,
        getCatalogItem: async (...args) => {
          const result = await inventory.catalogItems.getCatalogItem(...args);
          controller.abort();
          return result;
        },
      },
    });
    expect(await worker.processNextImportBatchJob({ ...claim, signal: controller.signal })).toBe(0);
    expect((await pools.inventory.query("SELECT row_id FROM inventory_import_batch_rows")).rows).toEqual([]);
    expect(
      (await pools.inventory.query("SELECT state, claim_owner_id FROM inventory_import_batch_work_units")).rows,
    ).toEqual([{ state: "queued", claim_owner_id: null }]);
    expect((await inventory.importBatches.getImportBatchJob(job.jobId))?.status).toBe("queued");
    expect((await pools.inventory.query("SELECT input_id FROM inventory_import_batch_job_inputs")).rows).toHaveLength(
      1,
    );
    await inventory.importBatches.processNextImportBatchJob(claim);
    expect((await inventory.importBatches.getImportBatchJob(job.jobId))?.status).toBe("completed");
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(0);
  });

  it("issue-7169-c3-upload-recovery: expiry retains active sources, receipts and diagnostics, then audits exact identity deletion", async () => {
    const inventory = services();
    const id = randomUUID();
    const context = withInventoryMutationAttempt(authority, id);
    const job = await inventory.importBatches.enqueueCreateBatchJob(params, context);
    await pools.inventory.query("UPDATE inventory_import_batch_job_inputs SET created_at = now() - interval '2 days'");
    expect((await inventory.importBatches.pruneImportBatchJobRetention()).stagedInputs).toBe(0);
    expect((await pools.inventory.query("SELECT input_id FROM inventory_import_batch_job_inputs")).rows).toHaveLength(
      1,
    );
    await inventory.importBatches.processNextImportBatchJob(claim);
    expect((await inventory.importBatches.pruneImportBatchJobRetention()).stagedInputs).toBe(1);
    expect((await inventory.importBatches.getBatch(job.payload.batchId!, accountId))?.status).toBe("expired");
    expect((await pools.inventory.query("SELECT row_id FROM inventory_import_batch_rows")).rows).toHaveLength(1);
    expect(
      (await pools.inventory.query("SELECT input_id, snapshot_hash FROM inventory_import_source_cleanup")).rows,
    ).toEqual([{ input_id: job.payload.create!.inputId, snapshot_hash: job.payload.create!.snapshotHash }]);
    expect((await inventory.mutations.read(id, context))?.result).toEqual(job);
    expect(await inventory.importBatches.enqueueCreateBatchJob(params, context)).toEqual(job);
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(0);
    expect((await inventory.importBatches.pruneImportBatchJobRetention()).stagedInputs).toBe(0);
  });

  it("container-only-complete: poisoned terminal units without row outcomes fail closed", async () => {
    const inventory = services();
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      params,
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    await pools.inventory.query(
      `UPDATE inventory_import_batch_work_units SET state = 'completed',
      result = '{"rowId":"missing-synthetic","status":"accepted"}'::jsonb WHERE job_id = $1`,
      [job.jobId],
    );
    await inventory.importBatches.processNextImportBatchJob(claim);
    expect((await inventory.importBatches.getImportBatchJob(job.jobId))?.status).toBe("failed");
    expect((await pools.inventory.query("SELECT row_id FROM inventory_import_batch_rows")).rows).toEqual([]);
  });

  it("checks every row of a file whose worker stopped while it was still listing them", async () => {
    const inventory = services();
    const rowCount = 101;
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      {
        accountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity",
          ...Array.from({ length: rowCount }, () => "cat_c3_synthetic,loc_c3_synthetic,1"),
        ].join("\n"),
      },
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    // A job converted from a legacy source has no work units until a worker lists its rows.
    await pools.inventory.query("DELETE FROM inventory_import_batch_work_units WHERE job_id = $1", [job.jobId]);
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const stoppedWorker = createInventoryImportBatchRuntime({
      db: {
        connect: () => pools.inventory.connect(),
        query: ((sql: string, values?: readonly unknown[]) => {
          const nextPage = sql.includes("FROM inventory_import_snapshot_rows") && Number(values?.[1]) > 0;
          if (!nextPage) return pools.inventory.query(sql, values);
          stop();
          return new Promise(() => undefined);
        }) as PgQueryFunction,
      } as PgTransactionalPool,
      items: inventory.items,
      catalogItems: inventory.catalogItems,
    });
    void stoppedWorker.processNextImportBatchJob({ ...claim, claimOwnerId: "c3-stopped-synthetic" });
    await stopped;
    // Its claim and the wait before another worker may try again are over.
    await pools.inventory.query(
      `UPDATE inventory_import_batch_jobs
       SET claimed_until = now() - interval '1 second', next_eligible_at = now() WHERE job_id = $1`,
      [job.jobId],
    );

    while ((await inventory.importBatches.processNextImportBatchJob(claim)) > 0);

    expect(await inventory.importBatches.getImportBatchJob(job.jobId)).toMatchObject({
      status: "completed",
      errorMessage: null,
    });
    expect(await inventory.importBatches.getBatch(job.payload.batchId!, accountId, { limit: 0 })).toMatchObject({
      total_count: rowCount,
      accepted_count: rowCount,
    });
    const units = await pools.inventory.query(
      "SELECT count(*)::integer AS units FROM inventory_import_batch_work_units WHERE job_id = $1",
      [job.jobId],
    );
    expect(units.rows).toEqual([{ units: rowCount }]);
  }, 60_000);

  it("counts each row of a file once as it is checked, and every row again after the last", async () => {
    const inventory = services();
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      {
        accountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity",
          "cat_c3_synthetic,loc_c3_synthetic,1",
          "cat_c3_unknown,loc_c3_synthetic,1",
          "cat_c3_synthetic,loc_c3_synthetic,2",
          "cat_c3_synthetic,loc_c3_synthetic,3",
        ].join("\n"),
      },
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    const seen = async () => {
      const [batch, now] = [
        await inventory.importBatches.getBatch(job.payload.batchId!, accountId, { limit: 0 }),
        await inventory.importBatches.getImportBatchJob(job.jobId),
      ];
      return {
        counts: [batch?.total_count, batch?.accepted_count, batch?.rejected_count],
        progress: [now?.progress.completed, now?.progress.total],
        status: now?.status,
      };
    };

    await inventory.importBatches.processNextImportBatchJob(claim);
    expect(await seen()).toEqual({ counts: [1, 1, 0], progress: [1, 4], status: "running" });
    await inventory.importBatches.processNextImportBatchJob(claim);
    expect(await seen()).toEqual({ counts: [2, 1, 1], progress: [2, 4], status: "running" });

    const stopping = new AbortController();
    const stopped = createInventoryImportBatchRuntime({
      db: pools.inventory,
      items: inventory.items,
      catalogItems: {
        ...inventory.catalogItems,
        getCatalogItem: async (...args) => {
          stopping.abort();
          return inventory.catalogItems.getCatalogItem(...args);
        },
      },
    });
    expect(await stopped.processNextImportBatchJob({ ...claim, signal: stopping.signal })).toBe(0);
    expect(await seen()).toMatchObject({ counts: [2, 1, 1], progress: [2, 4] });
    await inventory.importBatches.processNextImportBatchJob(claim);
    expect(await seen()).toEqual({ counts: [3, 2, 1], progress: [3, 4], status: "running" });

    // Whatever the counts say by then, the end goes by the rows.
    await pools.inventory.query(
      "UPDATE inventory_import_batches SET total_count = 0, accepted_count = 9 WHERE batch_id = $1",
      [job.payload.batchId!],
    );
    await inventory.importBatches.processNextImportBatchJob(claim);
    expect(await seen()).toEqual({ counts: [4, 3, 1], progress: [4, 4], status: "completed" });
  });

  it("fails the file for the one row whose claims kept running out, and the next file is checked", async () => {
    const inventory = services();
    const rows = ["cat_c3_synthetic,loc_c3_synthetic,1", "cat_c3_synthetic,loc_c3_synthetic,2"];
    const ask = (lines: readonly string[]) =>
      inventory.importBatches.enqueueCreateBatchJob(
        { accountId, csvText: ["catalogItemId,storageLocationId,totalQuantity", ...lines].join("\n") },
        withInventoryMutationAttempt(authority, randomUUID()),
      );
    const job = await ask([...rows, "cat_c3_synthetic,loc_c3_synthetic,3"]);
    const next = await ask(rows);
    // Nine workers in a row died with the first row and ten with the second. The heading is row 1.
    await pools.inventory.query(
      "UPDATE inventory_import_batch_jobs SET status = 'running', started_at = created_at WHERE job_id = $1",
      [job.jobId],
    );
    await pools.inventory.query(
      `UPDATE inventory_import_batch_work_units
       SET state = 'running', attempt_count = 10, claim_owner_id = 'lost-worker',
           claim_token = 'durable-job-claim_lost~' || CASE payload->>'rowNumber' WHEN '3' THEN 9 ELSE 8 END,
           claimed_until = now() - interval '1 hour'
       WHERE job_id = $1 AND payload->>'rowNumber' IN ('2', '3')`,
      [job.jobId],
    );

    while ((await inventory.importBatches.processNextImportBatchJob(claim)) > 0);

    const failed = "import_validation_failed_reconciliation_required";
    const units = await pools.inventory.query(
      `SELECT payload->>'rowNumber' AS row, state, error_message, attempt_count FROM inventory_import_batch_work_units
       WHERE job_id = $1 ORDER BY 1`,
      [job.jobId],
    );
    // A file is all or nothing: one row that cannot be checked fails it, as any row that fails does.
    expect(units.rows).toEqual([
      { row: "2", state: "completed", error_message: null, attempt_count: 11 },
      { row: "3", state: "failed", error_message: failed, attempt_count: 11 },
      { row: "4", state: "queued", error_message: null, attempt_count: 0 },
    ]);
    expect(await inventory.importBatches.getImportBatchJob(job.jobId)).toMatchObject({
      status: "failed",
      errorMessage: failed,
    });
    expect((await inventory.importBatches.getImportBatchJob(next.jobId))?.status).toBe("completed");
  });

  it("issue-7169-ac4-safe-import-create: concurrency, replay and response loss return one immutable private acceptance", async () => {
    const inventory = services();
    const id = randomUUID();
    const context = withInventoryMutationAttempt(authority, id);
    const jobs = await Promise.all(
      Array.from({ length: 8 }, () => inventory.importBatches.enqueueCreateBatchJob(params, context)),
    );
    expect(new Set(jobs.map((job) => job.jobId)).size).toBe(1);
    const initial = jobs[0];
    const counts = await pools.inventory.query(`SELECT
      (SELECT count(*)::integer FROM inventory_import_batch_jobs) AS jobs,
      (SELECT count(*)::integer FROM inventory_import_batch_job_inputs) AS inputs,
      (SELECT count(*)::integer FROM inventory_import_snapshot_rows) AS sources,
      (SELECT count(*)::integer FROM inventory_import_batch_work_units) AS units,
      (SELECT count(*)::integer FROM inventory_mutation_attempts) AS receipts,
      (SELECT count(*)::integer FROM event_store_events) AS stock_facts`);
    expect(counts.rows).toEqual([{ jobs: 1, inputs: 1, sources: 1, units: 1, receipts: 1, stock_facts: 0 }]);
    const formatted = { ...params, csvText: params.csvText.replaceAll("\n", "\r\n") + "\r\n" };
    expect(await inventory.importBatches.enqueueCreateBatchJob(formatted, context)).toEqual(initial);
    await expect(
      inventory.importBatches.enqueueCreateBatchJob(
        { ...params, csvText: params.csvText.replace(",2", ",3") },
        context,
      ),
    ).rejects.toThrow("conflicts");
    const stranger = withInventoryMutationAttempt(
      { ...authority, audit: { ...authority.audit, performedByUserId: "usr_c3_other" } },
      id,
    );
    expect(await inventory.mutations.read(id, stranger)).toBeNull();
    await expect(inventory.importBatches.enqueueCreateBatchJob(params, stranger)).rejects.toThrow("not authorized");
    await expect(
      loadInventoryImportSnapshotPage(pools.inventory, initial.payload.create!.inputId, "acc_c3_other"),
    ).rejects.toThrow("snapshot is invalid");
    await inventory.importBatches.processNextImportBatchJob(claim);
    const completed = await inventory.importBatches.getImportBatchJob(initial.jobId);
    expect(completed?.status).toBe("completed");
    const detail = await inventory.importBatches.getBatch(initial.payload.batchId!, accountId);
    expect(detail).toMatchObject({ total_count: 1, accepted_count: 1, rejected_count: 0 });
    expect(detail?.rows[0].status).toBe("accepted");
    expect(await inventory.importBatches.enqueueCreateBatchJob(params, context)).toEqual(initial);
    expect((await inventory.mutations.read(id, context))?.result).toEqual(initial);
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(0);
  });

  it("rolls back the validation fact with its fenced outcome and records a bounded real failure", async () => {
    const inventory = services();
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      params,
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    let killed = false;
    const pool: PgTransactionalPool = {
      ...pools.inventory,
      query: ((sql: string, values?: readonly unknown[]) => pools.inventory.query(sql, values)) as PgQueryFunction,
      connect: async () => {
        const client = await pools.inventory.connect();
        return {
          release: (error) => client.release(error),
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            const result = await client.query<Row>(sql, values);
            if (!killed && sql.includes("INSERT INTO inventory_import_batch_rows")) {
              killed = true;
              throw new Error("password=synthetic-must-not-be-retained");
            }
            return result;
          },
        };
      },
    };
    const worker = createInventoryImportBatchRuntime({
      db: pool,
      items: inventory.items,
      catalogItems: inventory.catalogItems,
    });
    expect(await worker.processNextImportBatchJob(claim)).toBe(1);
    expect(killed).toBe(true);
    expect((await pools.inventory.query("SELECT row_id FROM inventory_import_batch_rows")).rows).toEqual([]);
    expect(
      (await pools.inventory.query("SELECT state, error_message FROM inventory_import_batch_work_units")).rows,
    ).toEqual([{ state: "failed", error_message: "import_validation_failed_reconciliation_required" }]);
    expect((await worker.getImportBatchJob(job.jobId))?.status).toBe("failed");
    const retained = await pools.inventory.query<{ snapshot: string }>(
      "SELECT snapshot::text FROM inventory_import_batch_job_events",
    );
    expect(JSON.stringify(retained.rows)).not.toContain("synthetic-must-not-be-retained");
    expect((await pools.inventory.query("SELECT input_id FROM inventory_import_batch_job_inputs")).rows).toHaveLength(
      1,
    );
  });

  it("stale-create-claim cannot overwrite the current validation fact or first terminal", async () => {
    const inventory = services();
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      params,
      withInventoryMutationAttempt(authority, randomUUID()),
    );
    let entered!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const old = createInventoryImportBatchRuntime({
      db: pools.inventory,
      items: inventory.items,
      catalogItems: {
        ...inventory.catalogItems,
        getCatalogItem: async (...args) => {
          entered();
          await gate;
          const item = await inventory.catalogItems.getCatalogItem(...args);
          return item ? { ...item, status: "draft" } : null;
        },
      },
    });
    const stale = old.processNextImportBatchJob({ ...claim, claimOwnerId: "c3-old-synthetic" });
    const observed = stale.then(
      () => null,
      (error: unknown) => error,
    );
    await waiting;
    await pools.inventory.query(
      "UPDATE inventory_import_batch_work_units SET claimed_until = now() - interval '1 second' WHERE job_id = $1",
      [job.jobId],
    );
    try {
      await inventory.importBatches.processNextImportBatchJob({ ...claim, claimOwnerId: "c3-current-synthetic" });
    } finally {
      resume();
    }
    expect(await observed).toBeInstanceOf(Error);
    const detail = await inventory.importBatches.getBatch(job.payload.batchId!, accountId);
    expect(detail?.rows).toHaveLength(1);
    expect(detail?.rows[0]).toMatchObject({ status: "accepted", product_id: "cat_c3_synthetic::" });
    expect((await inventory.importBatches.getImportBatchJob(job.jobId))?.status).toBe("completed");
  });
});
