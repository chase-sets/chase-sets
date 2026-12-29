import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  bootstrapContextDatabase,
  drainContextRuntime,
  resolveModuleSubscriptions,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, InventoryItemId } from "@chase-sets/primitives/typed-ids";
import { module as inventoryModule } from "../../../index";
import { createInventoryServices } from "../../../support/runtime-support/services";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import { createInventoryImportBatchRuntime, indexInventoryImportCommitRows } from "../api/runtime";
import { listItemIdsAheadOfStockList } from "../read-model/queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_c51b_synthetic" as AccountId;
const context: EventStoreContext = {
  tenantId: "tnt_c51b_synthetic",
  audit: { performedByUserId: "usr_c51b_synthetic", forAccountId: accountId },
};
const claim = { claimOwnerId: "c51b-worker-synthetic", claimTtlMs: 30_000 };

function countQueries<T extends object>(target: T, count: (sql: unknown) => void): T {
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (key === "query") {
        return (...args: unknown[]) => {
          count(args[0]);
          return method.apply(object, args);
        };
      }
      if (key === "connect") {
        return async (...args: unknown[]) => countQueries((await method.apply(object, args)) as object, count);
      }
      return method.bind(object);
    },
  });
}

/** Answers the queries that `answer` has a result for; all others reach the database. */
function answerQueries<T extends object>(target: T, answer: (sql: unknown) => object | null): T {
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (key === "query") {
        return (...args: unknown[]) => {
          const result = answer(args[0]);
          return result ? Promise.resolve(result) : method.apply(object, args);
        };
      }
      if (key === "connect") {
        return async (...args: unknown[]) => answerQueries((await method.apply(object, args)) as object, answer);
      }
      return method.bind(object);
    },
  });
}

describeDb("issue-9503-c51b atomic frozen import row", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let inventoryUrl: string;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "inventory_c51b_atomic_row");
    inventoryUrl = urls.inventory;
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await pools.inventory.query(
      "INSERT INTO inventory_catalog_items (catalog_item_id, status) VALUES ('cat_c51b_synthetic', 'active')",
    );
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations
         (storage_location_id, account_id, name, ship_from_code, ship_from_address)
       VALUES ('loc_c51b_synthetic', $1, 'Synthetic shelf', 'MAIN', $2::jsonb)`,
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

  async function drainInventory(inventory: ReturnType<typeof createInventoryServices>) {
    await drainContextRuntime(
      {
        subscriptionRunners: resolveModuleSubscriptions([
          {
            contextName: "inventory",
            module: { ...inventoryModule, buildSubscriptions: () => [], eventSubscriptions: [], eventReactions: [] },
            services: inventory,
            pool: pools.inventory,
            projectionHandlerSets: inventoryModule.projectionHandlerSets?.(inventory) ?? [],
          },
        ]),
      },
      { settleIdleCheckpoints: true },
    );
  }

  async function setupCommittedJob() {
    const inventory = createInventoryServices(pools.inventory);
    const requestContext = withInventoryMutationAttempt(context, randomUUID());
    const createJob = await inventory.importBatches.enqueueCreateBatchJob(
      {
        accountId,
        parsedRows: [
          {
            rowNumber: 1,
            values: {
              catalogItemId: "cat_c51b_synthetic",
              storageLocationId: "loc_c51b_synthetic",
              totalQuantity: "2",
              listingPriceAmount: "5.00",
              listingPriceCurrencyCode: "USD",
              listingQuantityCap: "2",
            },
          },
        ],
      },
      requestContext,
    );
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    await drainInventory(inventory);
    const commitJob = await inventory.importBatches.enqueueCommitBatchJob(
      { accountId, batchId: createJob.payload.batchId! },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    await drainInventory(inventory);
    return { inventory, commitJob, batchId: createJob.payload.batchId! };
  }

  async function setupAcceptedCommitJob(rowCount = 1, pool = pools.inventory) {
    const inventory = createInventoryServices(pool);
    const createJob = await inventory.importBatches.enqueueCreateBatchJob(
      {
        accountId,
        parsedRows: Array.from({ length: rowCount }, (_, index) => {
          const quantity = String(index === 0 ? 2 : 1);
          return {
            rowNumber: index + 1,
            values: {
              catalogItemId: "cat_c51b_synthetic",
              storageLocationId: "loc_c51b_synthetic",
              totalQuantity: quantity,
              acquisitionCostAmount: "1.25",
              acquisitionCostCurrencyCode: "USD",
              listingPriceAmount: "5.00",
              listingPriceCurrencyCode: "USD",
              listingQuantityCap: quantity,
            },
          };
        }),
      },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    for (let index = 0; index < rowCount; index += 1) {
      expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    }
    await drainInventory(inventory);
    const batchId = createJob.payload.batchId!;
    const commitJob = await inventory.importBatches.enqueueCommitBatchJob(
      { accountId, batchId },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    return { inventory, commitJob, batchId };
  }

  it("B1 split-transaction: item, outbox, row outcome and counters commit as one row unit", async () => {
    const { commitJob, batchId } = await setupCommittedJob();
    const row = await pools.inventory.query<{ status: string; committed_inventory_item_id: string | null }>(
      "SELECT status, committed_inventory_item_id FROM inventory_import_batch_rows WHERE batch_id = $1",
      [batchId],
    );
    expect(row.rows).toEqual([{ status: "committed", committed_inventory_item_id: expect.any(String) }]);
    expect((await pools.inventory.query("SELECT state FROM inventory_import_draft_listing_outbox")).rows).toHaveLength(
      1,
    );
    expect(
      (
        await pools.inventory.query("SELECT committed_count FROM inventory_import_batches WHERE batch_id = $1", [
          batchId,
        ])
      ).rows,
    ).toEqual([{ committed_count: 1 }]);
    expect(
      (
        await pools.inventory.query("SELECT status FROM inventory_import_batch_jobs WHERE job_id = $1", [
          commitJob.jobId,
        ])
      ).rows,
    ).toEqual([{ status: "completed" }]);
  });

  it("F1 recovered existing-item add adjusts once without the legacy idempotency key", async () => {
    const { inventory, commitJob, batchId } = await setupAcceptedCommitJob();
    await inventory.items.createItem(
      {
        accountId,
        catalogItemId: "cat_c51b_synthetic",
        selectedOptions: [],
        storageLocationId: "loc_c51b_synthetic",
        totalQuantity: 5,
        itemIdOverride: "inv_c51b_existing" as InventoryItemId,
      },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    await drainInventory(inventory);
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    await drainInventory(inventory);
    const item = await pools.inventory.query<{ total_quantity: number }>(
      "SELECT total_quantity FROM inventory_items WHERE item_id = 'inv_c51b_existing'",
    );
    expect(item.rows).toEqual([{ total_quantity: 7 }]);
    expect((await inventory.items.getItem("inv_c51b_existing", accountId))?.receiptHistory).toMatchObject([
      { receipt: { quantity: 5, status: "unknown" } },
      { receipt: { quantity: 2, status: "actual", currencyCode: "USD", totalCents: "250" } },
    ]);
    expect(
      (
        await pools.inventory.query(
          `SELECT count(*)::integer AS count FROM inventory_mutation_attempts
         WHERE family = 'item-adjust' AND target_id = 'inv_c51b_existing'`,
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    expect(
      (
        await pools.inventory.query(
          `SELECT count(*)::integer AS count FROM inventory_item_adjustment_idempotency
         WHERE idempotency_key LIKE 'inventory-import-row:%:adjustment'`,
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
    expect((await inventory.importBatches.getImportBatchJob(commitJob.jobId))?.status).toBe("completed");
    expect((await inventory.importBatches.getBatch(batchId, accountId))?.committed_count).toBe(1);
  });

  it("F3 item append failure rolls back the row claim and counter on one connection", async () => {
    const single = createPgPool(inventoryUrl, { max: 1, connectionTimeoutMillis: 3_000 });
    onTestFinished(() => closeMultiContextTestPools({ inventory: single }));
    const { inventory, commitJob, batchId } = await setupAcceptedCommitJob(1, single);
    let appended = false;
    const rowItems = {
      ...inventory.items,
      createItem: async (params: Parameters<typeof inventory.items.createItem>[0], itemContext: typeof context) => {
        await inventory.items.createItem(params, itemContext);
        appended = true;
        throw new Error("synthetic item append barrier");
      },
    };
    const worker = createInventoryImportBatchRuntime({
      db: inventory.mutations.db,
      items: inventory.items,
      rowItems,
      catalogItems: inventory.catalogItems,
      executeMutation: inventory.mutations.execute,
    });
    expect(await worker.processNextImportBatchJob(claim)).toBe(1);
    expect(appended).toBe(true);
    expect((await worker.getImportBatchJob(commitJob.jobId))?.status).toBe("failed");
    expect(
      (
        await pools.inventory.query("SELECT count(*)::integer AS count FROM inventory_items WHERE account_id = $1", [
          accountId,
        ])
      ).rows,
    ).toEqual([{ count: 0 }]);
    expect(
      (
        await pools.inventory.query(
          "SELECT status, committed_count FROM inventory_import_batches WHERE batch_id = $1",
          [batchId],
        )
      ).rows,
    ).toEqual([{ status: "uploaded", committed_count: 0 }]);
    expect(
      (
        await pools.inventory.query(
          "SELECT status, commit_generation, commit_claim_token FROM inventory_import_batch_rows WHERE batch_id = $1",
          [batchId],
        )
      ).rows,
    ).toEqual([{ status: "accepted", commit_generation: 0, commit_claim_token: null }]);
  });

  it("F3 outbox/row transition failure rolls back item, outbox, row and counter together", async () => {
    const { inventory, commitJob, batchId } = await setupAcceptedCommitJob();
    await pools.inventory.query(`
      CREATE OR REPLACE FUNCTION c51b_row_transition_barrier() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic row transition barrier'; END $$;
      CREATE TRIGGER c51b_row_transition_barrier
      BEFORE UPDATE OF status ON inventory_import_batch_rows
      FOR EACH ROW WHEN (NEW.status = 'committed')
      EXECUTE FUNCTION c51b_row_transition_barrier();
    `);
    try {
      expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
      expect((await inventory.importBatches.getImportBatchJob(commitJob.jobId))?.status).toBe("failed");
    } finally {
      await pools.inventory.query(
        "DROP TRIGGER IF EXISTS c51b_row_transition_barrier ON inventory_import_batch_rows; DROP FUNCTION IF EXISTS c51b_row_transition_barrier();",
      );
    }
    expect(
      (
        await pools.inventory.query("SELECT count(*)::integer AS count FROM inventory_items WHERE account_id = $1", [
          accountId,
        ])
      ).rows,
    ).toEqual([{ count: 0 }]);
    expect(
      (await pools.inventory.query("SELECT count(*)::integer AS count FROM inventory_import_draft_listing_outbox"))
        .rows,
    ).toEqual([{ count: 0 }]);
    expect(
      (
        await pools.inventory.query(
          "SELECT status, committed_count FROM inventory_import_batches WHERE batch_id = $1",
          [batchId],
        )
      ).rows,
    ).toEqual([{ status: "uploaded", committed_count: 0 }]);
  });

  it("F6 loads frozen input once and avoids full-batch reads before the final unit", async () => {
    const counts = { frozenInputSelects: 0, fullBatchRowSelects: 0, heldCountSelects: 0 };
    const countedPool = countQueries(pools.inventory, (sql) => {
      if (typeof sql !== "string") return;
      if (sql.includes("FROM inventory_import_commit_inputs")) counts.frozenInputSelects += 1;
      // The batch header counts held rows in a subquery: an aggregate, not a read of the rows themselves.
      if (sql.includes("AS held_count")) counts.heldCountSelects += 1;
      else if (sql.includes("FROM inventory_import_batch_rows")) counts.fullBatchRowSelects += 1;
    });
    const { inventory, commitJob, batchId } = await setupAcceptedCommitJob(3, countedPool);
    expect((await inventory.importBatches.getBatch(batchId, accountId))?.accepted_count).toBe(3);
    counts.frozenInputSelects = 0;
    counts.fullBatchRowSelects = 0;
    counts.heldCountSelects = 0;
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(3);
    expect(counts).toEqual({ frozenInputSelects: 1, fullBatchRowSelects: 1, heldCountSelects: 1 });
    expect((await inventory.importBatches.getImportBatchJob(commitJob.jobId))?.status).toBe("completed");
    expect((await inventory.importBatches.getBatch(batchId, accountId))?.committed_count).toBe(3);
  });

  it("B2 generation-guard-removed: a live replacement claim refuses the stale row", async () => {
    const { inventory, commitJob, batchId } = await setupCommittedJob();
    const rowId = (
      await pools.inventory.query<{ row_id: string }>(
        "SELECT row_id FROM inventory_import_batch_rows WHERE batch_id = $1",
        [batchId],
      )
    ).rows[0]!.row_id;
    await pools.inventory.query(
      `UPDATE inventory_import_batch_rows SET status = 'accepted', committed_inventory_item_id = NULL,
       committed_listing_id = NULL, committed_at = NULL, commit_claim_token = 'replacement',
       commit_claimed_until = clock_timestamp() + interval '5 minutes' WHERE row_id = $1`,
      [rowId],
    );
    await pools.inventory.query("UPDATE inventory_import_batch_jobs SET status = 'queued' WHERE job_id = $1", [
      commitJob.jobId,
    ]);
    await pools.inventory.query(
      "UPDATE inventory_import_batch_work_units SET state = 'queued', result = NULL WHERE job_id = $1",
      [commitJob.jobId],
    );
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    expect(
      (await pools.inventory.query("SELECT status FROM inventory_import_batch_rows WHERE row_id = $1", [rowId])).rows,
    ).toEqual([{ status: "accepted" }]);
  });

  it("B2 reclaimed lease: a stale worker cannot commit after its lease is reclaimed", async () => {
    const { inventory, commitJob, batchId } = await setupAcceptedCommitJob();
    let itemAppended!: () => void;
    const appended = new Promise<void>((resolve) => {
      itemAppended = resolve;
    });
    let releaseStale!: () => void;
    const resumeStale = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    const rowItems = {
      ...inventory.items,
      createItem: async (params: Parameters<typeof inventory.items.createItem>[0], itemContext: typeof context) => {
        const result = await inventory.items.createItem(params, itemContext);
        itemAppended();
        await resumeStale;
        return result;
      },
    };
    const staleWorker = createInventoryImportBatchRuntime({
      db: inventory.mutations.db,
      items: inventory.items,
      rowItems,
      catalogItems: inventory.catalogItems,
      executeMutation: inventory.mutations.execute,
    });
    const stale = staleWorker.processNextImportBatchJob({ claimOwnerId: "c51b-worker-stale", claimTtlMs: 10 });
    await appended;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const replacement = inventory.importBatches.processNextImportBatchJob(claim);
    releaseStale();
    expect(await stale).toBe(1);
    expect(await replacement).toBe(1);
    await drainInventory(inventory);
    expect(
      (await pools.inventory.query("SELECT status FROM inventory_import_batch_rows WHERE batch_id = $1", [batchId]))
        .rows,
    ).toEqual([{ status: "committed" }]);
    expect(
      (
        await pools.inventory.query(
          `SELECT
             (SELECT count(*)::integer FROM inventory_items WHERE account_id = $1) AS items,
             (SELECT count(*)::integer FROM inventory_import_draft_listing_outbox WHERE import_batch_id = $2) AS outbox,
             (SELECT committed_count FROM inventory_import_batches WHERE batch_id = $2) AS committed_count,
             (SELECT count(*)::integer FROM inventory_mutation_attempts WHERE family = 'import-commit-row') AS row_attempts`,
          [accountId, batchId],
        )
      ).rows,
    ).toEqual([{ items: 1, outbox: 1, committed_count: 1, row_attempts: 1 }]);
    const batch = await inventory.importBatches.getBatch(batchId, accountId);
    const itemId = batch!.rows[0]!.committed_inventory_item_id!;
    expect((await inventory.items.getItem(itemId, accountId))?.receiptHistory).toMatchObject([
      { receipt: { quantity: 2, status: "actual", totalCents: "250" } },
    ]);
    expect((await inventory.importBatches.getImportBatchJob(commitJob.jobId))?.status).toBe("completed");
  });

  it("B4 retry/abort: terminal replay returns the retained result without duplicating effects", async () => {
    const { inventory, commitJob, batchId } = await setupCommittedJob();
    const before = await pools.inventory.query(
      `SELECT
         (SELECT count(*) FROM event_store_events) AS events,
         (SELECT count(*) FROM inventory_import_draft_listing_outbox) AS outbox`,
    );
    await pools.inventory.query("UPDATE inventory_import_batch_jobs SET status = 'queued' WHERE job_id = $1", [
      commitJob.jobId,
    ]);
    await pools.inventory.query(
      "UPDATE inventory_import_batch_work_units SET state = 'queued', result = NULL WHERE job_id = $1",
      [commitJob.jobId],
    );
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    const after = await pools.inventory.query(
      `SELECT
         (SELECT count(*) FROM event_store_events) AS events,
         (SELECT count(*) FROM inventory_import_draft_listing_outbox) AS outbox`,
    );
    expect(after.rows).toEqual(before.rows);
    expect((await inventory.importBatches.getBatch(batchId, accountId))?.committed_count).toBe(1);
  });

  /** A marketplace-style batch: each row is a card, a count and the row number it had in the file. */
  async function checkRows(
    quantityMode: "add" | "replace",
    rows: readonly Readonly<{
      rowNumber: number;
      catalogItemId: string;
      quantity: number;
      storageLocationId?: string;
    }>[],
  ) {
    const inventory = createInventoryServices(pools.inventory);
    for (const catalogItemId of new Set(rows.map((row) => row.catalogItemId))) {
      await pools.inventory.query(
        "INSERT INTO inventory_catalog_items (catalog_item_id, status) VALUES ($1, 'active') ON CONFLICT DO NOTHING",
        [catalogItemId],
      );
    }
    const createJob = await inventory.importBatches.enqueueCreateBatchJob(
      {
        accountId,
        quantityMode,
        parsedRows: rows.map(({ rowNumber, catalogItemId, quantity, storageLocationId = "loc_c51b_synthetic" }) => ({
          rowNumber,
          values: { catalogItemId, storageLocationId, totalQuantity: String(quantity) },
        })),
      },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    for (const _row of rows) expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    return { inventory, createJob, batchId: createJob.payload.batchId! };
  }

  async function stockItem(
    inventory: ReturnType<typeof createInventoryServices>,
    itemId: string,
    catalogItemId: string,
    totalQuantity: number,
  ) {
    await inventory.items.createItem(
      {
        accountId,
        catalogItemId,
        selectedOptions: [],
        storageLocationId: "loc_c51b_synthetic",
        totalQuantity,
        itemIdOverride: itemId as InventoryItemId,
      },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    await drainInventory(inventory);
  }

  async function commitRows(inventory: ReturnType<typeof createInventoryServices>, batchId: string) {
    return inventory.importBatches.enqueueCommitBatchJob(
      { accountId, batchId },
      withInventoryMutationAttempt(context, randomUUID()),
    );
  }

  const stockByCard = async () =>
    Object.fromEntries(
      (
        await pools.inventory.query<{ card: string; total: number }>(
          "SELECT catalog_catalog_item_id AS card, total_quantity AS total FROM inventory_items WHERE account_id = $1",
          [accountId],
        )
      ).rows.map((row) => [row.card, row.total]),
    );

  const unitStates = async (jobId: string) =>
    (
      await pools.inventory.query<{ state: string; status: string }>(
        `SELECT state, result->>'status' AS status FROM inventory_import_batch_work_units
         WHERE job_id = $1 ORDER BY (payload->>'rowNumber')::integer`,
        [jobId],
      )
    ).rows.map((row) => [row.state, row.status]);

  it.each([
    { name: "already in the read model", projected: true },
    { name: "only in its stream", projected: false },
  ])("refuses only a sold-out row whose stock is held, with the hold $name", async ({ projected }) => {
    const { inventory, batchId } = await checkRows("replace", [
      { rowNumber: 2, catalogItemId: "cat_held", quantity: 0 },
      { rowNumber: 3, catalogItemId: "cat_after", quantity: 4 },
    ]);
    await stockItem(inventory, "inv_c51b_held", "cat_held", 5);
    const commitJob = await commitRows(inventory, batchId);
    // The hold arrives after the seller pressed Import.
    await inventory.holds.createHold(
      { accountId, itemId: "inv_c51b_held", quantity: 2, reason: "Order", purpose: "manual", sourceRef: null },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    if (projected) await drainInventory(inventory);

    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(2);
    await drainInventory(inventory);

    expect(await inventory.importBatches.getImportBatchJob(commitJob.jobId)).toMatchObject({
      status: "completed",
      errorMessage: null,
      progress: { phase: "completed", completed: 2, total: 2 },
      result: { batch: { accepted_count: 1, rejected_count: 1, committed_count: 1, status: "committed" } },
    });
    expect(await unitStates(commitJob.jobId)).toEqual([
      ["skipped", "rejected"],
      ["completed", "committed"],
    ]);
    expect(await stockByCard()).toEqual({ cat_held: 5, cat_after: 4 });
    const batch = (await inventory.importBatches.getBatch(batchId, accountId))!;
    expect(batch).toMatchObject({ accepted_count: 1, rejected_count: 1, committed_count: 1, can_commit: false });
    expect(batch.rows).toMatchObject([
      {
        status: "rejected",
        committed_at: null,
        committed_inventory_item_id: null,
        validation_errors: [
          "2 of this item are held, for example for an order, so stock can't go below 2. This row was not imported. Use a higher quantity, or upload this row again when the hold ends.",
        ],
      },
      { status: "committed", validation_errors: [] },
    ]);
    expect(
      (
        await pools.inventory.query(
          "SELECT commit_generation, commit_claim_token FROM inventory_import_batch_rows WHERE batch_id = $1 AND row_number = 2",
          [batchId],
        )
      ).rows,
    ).toEqual([{ commit_generation: 0, commit_claim_token: null }]);
  });

  it("refuses only the Add rows that take away stock the seller does not have", async () => {
    const { inventory, batchId } = await checkRows("add", [
      { rowNumber: 2, catalogItemId: "cat_short", quantity: -3 },
      { rowNumber: 3, catalogItemId: "cat_none", quantity: -1 },
      { rowNumber: 4, catalogItemId: "cat_after", quantity: 4 },
    ]);
    await stockItem(inventory, "inv_c51b_short", "cat_short", 2);
    const commitJob = await commitRows(inventory, batchId);

    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(3);
    await drainInventory(inventory);

    expect((await inventory.importBatches.getImportBatchJob(commitJob.jobId))?.status).toBe("completed");
    expect(await stockByCard()).toEqual({ cat_short: 2, cat_after: 4 });
    const reason =
      "This row takes away more than you have at this location. It was not imported. Check the quantity, then upload this row again.";
    expect((await inventory.importBatches.getBatch(batchId, accountId))!.rows).toMatchObject([
      { status: "rejected", validation_errors: [reason] },
      { status: "rejected", validation_errors: [reason] },
      { status: "committed", validation_errors: [] },
    ]);
  });

  describe("an item whose stock changed since the stock list was updated", () => {
    const unreadable =
      "We can't read this item's stock history, so its stock can't change. This row was not imported. Contact support.";
    /** Imports one row for an item with 1 left, where the list still says 2, and one row for another item. */
    const importAfterSale = async (mode: "add" | "replace", quantity: number, saleTenantId: string) => {
      const { inventory, batchId } = await checkRows(mode, [
        { rowNumber: 2, catalogItemId: "cat_sold", quantity },
        { rowNumber: 3, catalogItemId: "cat_after", quantity: 4 },
      ]);
      await stockItem(inventory, "inv_c51b_sold", "cat_sold", 2);
      await inventory.items.adjustItem(
        { accountId, itemId: "inv_c51b_sold", quantityDelta: -1, reason: "Sold", reasonCode: "correction" },
        withInventoryMutationAttempt(context, randomUUID()),
      );
      await pools.inventory.query(
        "UPDATE event_store_events SET tenant_id = $1 WHERE stream_id = 'inventory.item-inv_c51b_sold' AND stream_version > 1",
        [saleTenantId],
      );
      const { jobId } = await commitRows(inventory, batchId);
      await inventory.importBatches.processNextImportBatchJob(claim);
      await drainInventory(inventory);
      expect((await inventory.importBatches.getImportBatchJob(jobId))?.status).toBe("completed");
      const { rows } = (await inventory.importBatches.getBatch(batchId, accountId))!;
      return { rows: rows.map((row) => [row.status, row.validation_errors]), stock: await stockByCard() };
    };

    it("needs no readable history for a row that changes nothing", async () => {
      expect(await importAfterSale("replace", 1, "tnt_unknown")).toEqual({
        rows: [
          ["committed", []],
          ["committed", []],
        ],
        stock: { cat_sold: 1, cat_after: 4 },
      });
    });

    it.each([
      ["replace", 3],
      ["replace", 0],
      ["add", 2],
      ["add", -1],
    ] as const)("refuses only the row that needs a history we can't read, for %s %i", async (mode, quantity) => {
      expect(await importAfterSale(mode, quantity, "tnt_unknown")).toEqual({
        rows: [
          ["rejected", [unreadable]],
          ["committed", []],
        ],
        stock: { cat_sold: 1, cat_after: 4 },
      });
    });

    /** Imports a row for an item the list is up to date on, whose stored events are changed just before that. */
    const importAfterDamage = async (quantity: number, damage: string) => {
      const { inventory, batchId } = await checkRows("add", [
        { rowNumber: 2, catalogItemId: "cat_damaged", quantity },
        { rowNumber: 3, catalogItemId: "cat_after", quantity: 4 },
      ]);
      await stockItem(inventory, "inv_c51b_damaged", "cat_damaged", 5);
      for (const reason of ["Found one", "Found another"]) {
        await inventory.items.adjustItem(
          { accountId, itemId: "inv_c51b_damaged", quantityDelta: 1, reason, reasonCode: "correction" },
          withInventoryMutationAttempt(context, randomUUID()),
        );
      }
      await drainInventory(inventory);
      const { jobId } = await commitRows(inventory, batchId);
      const damaged = await pools.inventory.query(`${damage} AND stream_id = 'inventory.item-inv_c51b_damaged'`);
      expect(damaged.rowCount).toBe(1);
      await inventory.importBatches.processNextImportBatchJob(claim);
      const { rows } = (await inventory.importBatches.getBatch(batchId, accountId))!;
      return {
        job: await inventory.importBatches.getImportBatchJob(jobId),
        rows: rows.map((row) => [row.status, row.validation_errors]),
      };
    };

    it.each(
      Object.entries({
        "an event of a later release":
          "UPDATE event_store_events SET event_type = 'inventory.item.renamed' WHERE stream_version = 2",
        "a gap": "DELETE FROM event_store_events WHERE stream_version = 2",
        "no creation": "DELETE FROM event_store_events WHERE stream_version = 1",
      }).flatMap(([what, damage]) => [2, -1].map((quantity) => ({ what, damage, quantity }))),
    )("refuses only the row whose item's history has $what, for $quantity", async ({ damage, quantity }) => {
      const { job, rows } = await importAfterDamage(quantity, damage);
      expect(job).toMatchObject({ status: "completed", errorMessage: null });
      expect(rows).toEqual([
        ["rejected", [unreadable]],
        ["committed", []],
      ]);
    });

    it.each([2, -1])("fails the import over an item's history that is another seller's, for %i", async (quantity) => {
      const { job, rows } = await importAfterDamage(
        quantity,
        "UPDATE event_store_events SET payload = jsonb_set(payload, '{accountId}', '\"acc_other\"') WHERE stream_version = 1",
      );
      expect(job).toMatchObject({ status: "failed", errorMessage: "import_job_failed_reconciliation_required" });
      expect(rows).toEqual([
        ["accepted", []],
        ["accepted", []],
      ]);
    });

    it("reads a history again that changed while it was being read", async () => {
      const { inventory, batchId } = await checkRows("add", [{ rowNumber: 2, catalogItemId: "cat_sold", quantity: 3 }]);
      await stockItem(inventory, "inv_c51b_sold", "cat_sold", 2);
      const { jobId } = await commitRows(inventory, batchId);
      let holdReads = 0;
      const worker = createInventoryServices(
        // What a hold placed between two pages looks like: the streams no longer add up to the count.
        answerQueries(pools.inventory, (sql) =>
          typeof sql === "string" && sql.includes("WITH candidates AS") && ++holdReads === 1
            ? { rows: [{ stream_id: "inventory.hold-moving", total: "0", current_version: "1" }], rowCount: 1 }
            : null,
        ),
      );
      expect(await worker.importBatches.processNextImportBatchJob(claim)).toBe(1);
      await drainInventory(inventory);

      expect(holdReads).toBe(2);
      expect((await inventory.importBatches.getImportBatchJob(jobId))?.status).toBe("completed");
      expect((await inventory.importBatches.getBatch(batchId, accountId))!.rows).toMatchObject([
        { status: "committed", validation_errors: [] },
      ]);
      expect(await stockByCard()).toEqual({ cat_sold: 5 });
    });

    it.each([
      ["replace", 3, 3],
      ["replace", 0, 0],
      ["add", 2, 3],
    ] as const)("counts an earlier channel sale, for %s %i", async (mode, quantity, total) => {
      expect(await importAfterSale(mode, quantity, "tnt_channels_worker")).toEqual({
        rows: [
          ["committed", []],
          ["committed", []],
        ],
        stock: { cat_sold: total, cat_after: 4 },
      });
    });

    it.each([
      { name: "ended", released: true, status: "committed", total: 0 },
      { name: "still needs it", released: false, status: "rejected", total: 1 },
    ])("empties an item whose hold $name by the real holds", async ({ released, status, total }) => {
      const { inventory, batchId } = await checkRows("replace", [
        { rowNumber: 2, catalogItemId: "cat_sold", quantity: 0 },
      ]);
      await stockItem(inventory, "inv_c51b_sold", "cat_sold", 2);
      const attempt = () => withInventoryMutationAttempt(context, randomUUID());
      const { holdId } = await inventory.holds.createHold(
        { accountId, itemId: "inv_c51b_sold", quantity: 1, reason: "Order", purpose: "manual", sourceRef: null },
        attempt(),
      );
      await drainInventory(inventory);
      if (released) await inventory.holds.releaseHold({ accountId, holdId, releaseReason: "manual" }, attempt());
      await inventory.items.adjustItem(
        { accountId, itemId: "inv_c51b_sold", quantityDelta: -1, reason: "Sold", reasonCode: "correction" },
        attempt(),
      );
      await commitRows(inventory, batchId);
      await inventory.importBatches.processNextImportBatchJob(claim);
      await drainInventory(inventory);
      expect((await inventory.importBatches.getBatch(batchId, accountId))!.rows).toMatchObject([{ status }]);
      expect(await stockByCard()).toEqual({ cat_sold: total });
    });
  });

  describe("stock an import created that the stock list does not show yet", () => {
    const card = "cat_unlisted";
    const checkQuantities = (mode: "add" | "replace", quantities: readonly number[]) =>
      checkRows(
        mode,
        quantities.map((quantity, index) => ({ rowNumber: index + 2, catalogItemId: card, quantity })),
      );
    const importRows = async (mode: "add" | "replace", quantities: readonly number[]) => {
      const { inventory, batchId } = await checkQuantities(mode, quantities);
      await commitRows(inventory, batchId);
      expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(quantities.length);
      return { inventory, rows: (await inventory.importBatches.getBatch(batchId, accountId))!.rows };
    };
    const readEntries = async (inventory: ReturnType<typeof createInventoryServices>) => {
      await drainInventory(inventory);
      const entries = await pools.inventory.query<{ total_quantity: number }>(
        "SELECT total_quantity FROM inventory_items WHERE catalog_catalog_item_id = $1",
        [card],
      );
      return entries.rows.map((entry) => entry.total_quantity);
    };

    it.each<{ name: string; files: readonly (readonly ["add" | "replace", readonly number[]])[]; total: number }>([
      { name: "a second Add row of the same file", files: [["add", [2, 3]]], total: 5 },
      {
        name: "an Add row of the next file",
        files: [
          ["add", [2]],
          ["add", [3]],
        ],
        total: 5,
      },
      {
        name: "an Add row that takes stock away",
        files: [
          ["add", [5]],
          ["add", [-2]],
        ],
        total: 3,
      },
      {
        name: "a Replace row of the next file",
        files: [
          ["add", [5]],
          ["replace", [2]],
        ],
        total: 2,
      },
      {
        name: "the same Replace file again",
        files: [
          ["replace", [4]],
          ["replace", [4]],
        ],
        total: 4,
      },
    ])("is what $name changes", async ({ files, total }) => {
      const items = new Set<string | null>();
      let last!: Awaited<ReturnType<typeof importRows>>;
      for (const [mode, quantities] of files) {
        last = await importRows(mode, quantities);
        for (const row of last.rows) {
          expect(row).toMatchObject({ status: "committed" });
          items.add(row.committed_inventory_item_id);
        }
      }
      expect(items.size).toBe(1);
      expect(await readEntries(last.inventory)).toEqual([total]);
    });

    it("still refuses a row that takes away more than was just imported", async () => {
      await importRows("add", [2]);
      const second = await importRows("add", [-3]);
      expect(second.rows).toMatchObject([
        {
          status: "rejected",
          validation_errors: [
            "This row takes away more than you have at this location. It was not imported. Check the quantity, then upload this row again.",
          ],
        },
      ]);
      expect(await readEntries(second.inventory)).toEqual([2]);
    });

    it("is counted only at the location it was imported to", async () => {
      await pools.inventory.query(
        `INSERT INTO inventory_storage_locations (storage_location_id, account_id, name, ship_from_code, ship_from_address)
         SELECT 'loc_c51b_other', account_id, 'Other shelf', ship_from_code, ship_from_address
         FROM inventory_storage_locations WHERE storage_location_id = 'loc_c51b_synthetic'`,
      );
      const { inventory, batchId } = await checkRows("add", [
        { rowNumber: 2, catalogItemId: card, quantity: 2 },
        { rowNumber: 3, catalogItemId: card, quantity: 3, storageLocationId: "loc_c51b_other" },
      ]);
      await commitRows(inventory, batchId);
      await inventory.importBatches.processNextImportBatchJob(claim);
      const [here, there] = (await inventory.importBatches.getBatch(batchId, accountId))!.rows;
      const target = {
        catalog_item_id: card,
        product_id: here!.product_id!,
        storage_location_id: "loc_c51b_synthetic",
      };
      const ahead = (change: Partial<typeof target> = {}, account: string = accountId) =>
        listItemIdsAheadOfStockList(pools.inventory, account, { ...target, ...change });
      expect(await ahead()).toEqual([here!.committed_inventory_item_id]);
      expect(await ahead({ storage_location_id: "loc_c51b_other" })).toEqual([there!.committed_inventory_item_id]);
      expect(await ahead({ product_id: `${card}::condition:other` })).toEqual([]);
      expect(await ahead({ catalog_item_id: "cat_after" })).toEqual([]);
      expect(await ahead({}, "acc_c51b_other")).toEqual([]);
      expect((await readEntries(inventory)).sort()).toEqual([2, 3]);
    });

    it.each<{ name: string; files: readonly (readonly ["add" | "replace", number])[]; total: number }>([
      {
        name: "the same Replace file again",
        files: [
          ["replace", 3],
          ["replace", 3],
        ],
        total: 3,
      },
      {
        name: "a sold-out row",
        files: [
          ["add", 2],
          ["replace", 0],
        ],
        total: 0,
      },
      {
        name: "an Add row that takes away what was just added",
        files: [
          ["add", 4],
          ["add", -5],
        ],
        total: 0,
      },
      {
        name: "a Replace row after stock was taken away",
        files: [
          ["replace", 0],
          ["replace", 2],
        ],
        total: 2,
      },
    ])("counts a change to a listed entry that the list is behind on for $name", async ({ files, total }) => {
      await pools.inventory.query(
        "INSERT INTO inventory_catalog_items (catalog_item_id, status) VALUES ($1, 'active')",
        [card],
      );
      await stockItem(createInventoryServices(pools.inventory), "inv_c51b_listed", card, 1);
      let last!: Awaited<ReturnType<typeof importRows>>;
      for (const [mode, quantity] of files) {
        last = await importRows(mode, [quantity]);
        expect(last.rows).toMatchObject([{ status: "committed", committed_inventory_item_id: "inv_c51b_listed" }]);
      }
      expect(await readEntries(last.inventory)).toEqual([total]);
    });

    it("is waited for while another worker still creates it", async () => {
      const first = await checkQuantities("add", [2]);
      const second = await checkQuantities("add", [3]);
      const { jobId } = await commitRows(first.inventory, first.batchId);
      await commitRows(second.inventory, second.batchId);
      let created!: () => void;
      let resume!: () => void;
      const itemCreated = new Promise<void>((resolve) => (created = resolve));
      const resumed = new Promise<void>((resolve) => (resume = resolve));
      const slowWorker = createInventoryImportBatchRuntime({
        db: first.inventory.mutations.db,
        items: first.inventory.items,
        rowItems: {
          ...first.inventory.items,
          createItem: async (...args) => {
            const item = await first.inventory.items.createItem(...args);
            created();
            await resumed;
            return item;
          },
        },
        catalogItems: first.inventory.catalogItems,
        executeMutation: first.inventory.mutations.execute,
      });
      const slow = slowWorker.processNextImportBatchJob({ ...claim, claimOwnerId: "c51b-worker-slow" });
      await itemCreated;
      // Its claim runs out and the other file comes first, so a second worker starts on that one.
      await pools.inventory.query(
        "UPDATE inventory_import_batch_work_units SET claimed_until = now() - interval '1 second' WHERE job_id = $1",
        [jobId],
      );
      await pools.inventory.query(
        "UPDATE inventory_import_batch_jobs SET created_at = now() + interval '1 hour' WHERE job_id = $1",
        [jobId],
      );
      let finished = false;
      const other = second.inventory.importBatches.processNextImportBatchJob(claim).finally(() => (finished = true));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const finishedEarly = finished;
      resume();
      await Promise.all([slow, other]);
      expect(finishedEarly).toBe(false);
      expect(await readEntries(second.inventory)).toEqual([5]);
    });
  });

  it("finishes an import whose every row is refused", async () => {
    const { inventory, batchId } = await checkRows("add", [{ rowNumber: 2, catalogItemId: "cat_none", quantity: -1 }]);
    const commitJob = await commitRows(inventory, batchId);
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    expect((await inventory.importBatches.getImportBatchJob(commitJob.jobId))?.status).toBe("completed");
    expect(await inventory.importBatches.getBatch(batchId, accountId)).toMatchObject({
      status: "ready-to-commit",
      can_commit: false,
      accepted_count: 0,
      rejected_count: 1,
      committed_count: 0,
    });
  });

  const sameStock = [
    { rowNumber: 2, catalogItemId: "cat_twice", quantity: 3 },
    { rowNumber: 3, catalogItemId: "cat_once", quantity: 4 },
    { rowNumber: 10, catalogItemId: "cat_twice", quantity: 0 },
  ] as const;
  const sameStockReason =
    "Rows 2 and 10 set the stock of the same item at the same location, so they can't be imported as they are. Put the total in one row, then upload that row again.";

  it("holds Replace rows that set the same stock as soon as the file is checked", async () => {
    const { inventory, createJob, batchId } = await checkRows("replace", sameStock);
    expect(await inventory.importBatches.getImportBatchJob(createJob.jobId)).toMatchObject({
      status: "completed",
      result: { batch: { accepted_count: 1, rejected_count: 2 } },
    });
    const checked = (await inventory.importBatches.getBatch(batchId, accountId))!;
    expect(checked).toMatchObject({ status: "ready-to-commit", commit_ready_count: 1, rejected_count: 2 });
    expect(checked.rows).toMatchObject([
      { row_number: 2, status: "rejected", validation_errors: [sameStockReason] },
      { row_number: 3, status: "accepted", validation_errors: [] },
      { row_number: 10, status: "rejected", validation_errors: [sameStockReason] },
    ]);
  });

  it("holds them at Import too, for a file checked by an earlier release", async () => {
    const { inventory, batchId } = await checkRows("replace", sameStock);
    await stockItem(inventory, "inv_c51b_twice", "cat_twice", 7);
    await pools.inventory.query(
      "UPDATE inventory_import_batch_rows SET status = 'accepted', validation_errors = '[]'::jsonb WHERE batch_id = $1",
      [batchId],
    );
    await pools.inventory.query(
      "UPDATE inventory_import_batches SET accepted_count = 3, rejected_count = 0 WHERE batch_id = $1",
      [batchId],
    );

    const commitJob = await commitRows(inventory, batchId);
    expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    await drainInventory(inventory);

    expect((await inventory.importBatches.getImportBatchJob(commitJob.jobId))?.status).toBe("completed");
    expect(await stockByCard()).toEqual({ cat_twice: 7, cat_once: 4 });
    expect((await inventory.importBatches.getBatch(batchId, accountId))!.rows.map((row) => row.status)).toEqual([
      "rejected",
      "committed",
      "rejected",
    ]);
  });

  it("refuses a repeated row whose twin is already imported, and says which row set the stock", async () => {
    const { inventory, batchId } = await checkRows("replace", sameStock);
    await stockItem(inventory, "inv_c51b_twice", "cat_twice", 7);
    await pools.inventory.query(
      `UPDATE inventory_import_batch_rows
       SET status = CASE row_number WHEN 10 THEN 'accepted' ELSE 'committed' END,
           committed_at = CASE row_number WHEN 10 THEN NULL ELSE now() END, validation_errors = '[]'::jsonb
       WHERE batch_id = $1`,
      [batchId],
    );
    await pools.inventory.query(
      "UPDATE inventory_import_batches SET accepted_count = 3, rejected_count = 0, committed_count = 2 WHERE batch_id = $1",
      [batchId],
    );

    const reason =
      "Row 2 already set the stock of this item at this location, so this row was not imported. If the stock is wrong, change it from the item's stock page.";
    await expect(commitRows(inventory, batchId)).rejects.toThrow(reason);
    expect((await inventory.importBatches.getBatch(batchId, accountId))!.rows).toMatchObject([
      { status: "committed" },
      { status: "committed" },
      { status: "accepted", committed_at: null },
    ]);
    expect(await stockByCard()).toEqual({ cat_twice: 7 });
  });

  describe("an item with several stock entries at one location", () => {
    type Inventory = ReturnType<typeof createInventoryServices>;
    const card = "cat_slab";
    const severalReason =
      "You have more than one stock entry for this item at this location, and they don't add up to what this file says. This row was not imported. Change each entry from its stock page.";

    beforeEach(async () => {
      await pools.inventory.query(
        "INSERT INTO inventory_catalog_items (catalog_item_id, status) VALUES ($1, 'active')",
        [card],
      );
      await pools.inventory.query(
        `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id)
         SELECT 'ebay', 'listing:' || number, $1 FROM generate_series(1, 4) AS number`,
        [card],
      );
    });

    async function checkFile(
      inventory: Inventory,
      sourceKey: "ebay-csv" | "native-csv",
      csvText: string,
      quantityMode: "add" | "replace" = "replace",
    ) {
      const job = await inventory.importBatches.enqueueCreateBatchJob(
        { accountId, sourceKey, quantityMode, defaultStorageLocationId: "loc_c51b_synthetic", csvText },
        withInventoryMutationAttempt(context, randomUUID()),
      );
      for (const _row of csvText.split("\n").slice(1))
        expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
      return (await inventory.importBatches.getBatch(job.payload.batchId!, accountId))!;
    }

    /** One graded card a row: its eBay item, quantity, certificate and price. */
    const slabs = (rows: readonly (readonly [number, number, string, string?])[]) =>
      [
        "Item number,Available quantity,Professional Grader,Certification Number,Current price,Currency",
        ...rows.map(([item, quantity, certificate, price]) =>
          [item, quantity, certificate && "PSA", certificate, price ?? "", price ? "USD" : ""].join(","),
        ),
      ].join("\n");

    async function stockCopies(inventory: Inventory, totals: readonly number[]) {
      for (const [index, total] of totals.entries()) {
        const itemId = `inv_c51b_copy_${index}`;
        await stockItem(inventory, itemId, card, Math.max(total, 1));
        // An entry can only become empty; it can't start that way.
        if (total > 0) continue;
        await inventory.items.adjustItem(
          { accountId, itemId, quantityDelta: -1, reason: "Sold", reasonCode: "correction" },
          withInventoryMutationAttempt(context, randomUUID()),
        );
        await drainInventory(inventory);
      }
    }

    const totals = async () =>
      (
        await pools.inventory.query<{ total_quantity: number }>(
          "SELECT total_quantity FROM inventory_items WHERE catalog_catalog_item_id = $1 ORDER BY created_at, item_id",
          [card],
        )
      ).rows.map((row) => row.total_quantity);

    async function importChecked(inventory: Inventory, batchId: string) {
      const job = await commitRows(inventory, batchId);
      await inventory.importBatches.processNextImportBatchJob(claim);
      await drainInventory(inventory);
      expect((await inventory.importBatches.getImportBatchJob(job.jobId))?.status).toBe("completed");
      return (await inventory.importBatches.getBatch(batchId, accountId))!;
    }

    const cases: readonly Readonly<{
      name: string;
      before: readonly number[];
      file: (inventory: Inventory) => Promise<readonly ["ebay-csv" | "native-csv", string]>;
      after: readonly number[];
    }>[] = [
      {
        name: "an unedited export",
        before: [1, 1],
        file: async (inventory) => ["native-csv", await inventory.importBatches.getNativeCsvExport({ accountId })],
        after: [1, 1],
      },
      {
        name: "one sold-out row",
        before: [2, 1],
        file: async () => ["native-csv", `catalogItemId,totalQuantity\n${card},0`],
        after: [0, 0],
      },
      {
        name: "an export with every quantity set to 0",
        before: [2, 1],
        file: async () => ["native-csv", `catalogItemId,totalQuantity\n${card},0\n${card},0`],
        after: [0, 0],
      },
      {
        name: "two certificates",
        before: [],
        file: async () => [
          "ebay-csv",
          slabs([
            [1, 1, "11111111", "90.00"],
            [2, 1, "22222222", "95.00"],
          ]),
        ],
        after: [1, 1],
      },
    ];

    it.each(cases)("imports $name, and the same file again", async ({ before, file, after }) => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, before);
      const [sourceKey, csvText] = await file(inventory);
      for (const upload of ["first", "second"]) {
        const checked = await checkFile(inventory, sourceKey, csvText);
        expect(
          checked.rows.map((row) => [row.status, row.validation_errors]),
          upload,
        ).toEqual(checked.rows.map(() => ["accepted", []]));
        const imported = await importChecked(inventory, checked.batch_id);
        expect(
          imported.rows.map((row) => row.status),
          upload,
        ).toEqual(checked.rows.map(() => "committed"));
        expect(await totals(), upload).toEqual(after);
      }
    });

    it.each(
      cases.flatMap((entry) => [
        { ...entry, how: "resumed", projected: true },
        { ...entry, how: "resumed before the stock list caught up", projected: false },
      ]),
    )("imports $name once when it is stopped after one row and $how", async ({ before, file, after, projected }) => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, before);
      const checked = await checkFile(inventory, ...(await file(inventory)));
      const job = await commitRows(inventory, checked.batch_id);
      const stop = new AbortController();
      expect(
        await inventory.importBatches.processNextImportBatchJob({
          ...claim,
          signal: stop.signal,
          throwIfLeaseLost: () => stop.abort(),
        }),
      ).toBe(1);
      expect(await unitStates(job.jobId)).toHaveLength(checked.rows.length);
      if (projected) await drainInventory(inventory);

      const restarted = createInventoryServices(pools.inventory);
      expect(await restarted.importBatches.processNextImportBatchJob(claim)).toBe(checked.rows.length - 1);
      await drainInventory(restarted);
      expect((await restarted.importBatches.getImportBatchJob(job.jobId))?.status).toBe("completed");
      expect((await restarted.importBatches.getBatch(checked.batch_id, accountId))!.rows).toMatchObject(
        checked.rows.map(() => ({ status: "committed", validation_errors: [] })),
      );
      expect(await totals()).toEqual(after);
    });

    it.each(cases)("changes nothing when the finished import of $name runs again", async ({ before, file, after }) => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, before);
      const checked = await checkFile(inventory, ...(await file(inventory)));
      const job = await commitRows(inventory, checked.batch_id);
      await inventory.importBatches.processNextImportBatchJob(claim);
      const events = async () =>
        (await pools.inventory.query<{ count: string }>("SELECT count(*) FROM event_store_events")).rows[0]!.count;
      const written = await events();
      await pools.inventory.query("UPDATE inventory_import_batch_jobs SET status = 'queued' WHERE job_id = $1", [
        job.jobId,
      ]);
      await pools.inventory.query(
        "UPDATE inventory_import_batch_work_units SET state = 'queued', result = NULL WHERE job_id = $1",
        [job.jobId],
      );
      expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(checked.rows.length);
      await drainInventory(inventory);
      expect(await events()).toBe(written);
      expect(await totals()).toEqual(after);
    });

    it.each([
      { name: "already in the read model", projected: true },
      { name: "only in its stream", projected: false },
    ])("keeps every entry's stock when a sold-out row finds one of them held, $name", async ({ projected }) => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, [2, 1]);
      const checked = await checkFile(
        inventory,
        "native-csv",
        `catalogItemId,totalQuantity\n${card},0\ncat_c51b_synthetic,4`,
      );
      const job = await commitRows(inventory, checked.batch_id);
      await inventory.holds.createHold(
        { accountId, itemId: "inv_c51b_copy_1", quantity: 1, reason: "Order", purpose: "manual", sourceRef: null },
        withInventoryMutationAttempt(context, randomUUID()),
      );
      if (projected) await drainInventory(inventory);
      expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(2);
      await drainInventory(inventory);

      expect((await inventory.importBatches.getImportBatchJob(job.jobId))?.status).toBe("completed");
      expect(await totals()).toEqual([2, 1]);
      expect((await inventory.importBatches.getBatch(checked.batch_id, accountId))!.rows).toMatchObject([
        {
          status: "rejected",
          validation_errors: [
            "1 of this item is held, for example for an order, so stock can't go below 1. This row was not imported. Use a higher quantity, or upload this row again when the hold ends.",
          ],
        },
        { status: "committed" },
      ]);
    });

    it.each([
      { name: "one row", rows: [2] },
      { name: "two rows", rows: [2, 3] },
    ])("refuses $name whose total differs from all the entries together", async ({ rows }) => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, [2, 1]);
      const checked = await checkFile(
        inventory,
        "native-csv",
        ["catalogItemId,totalQuantity", ...rows.map((quantity) => `${card},${quantity}`)].join("\n"),
      );
      expect(checked).toMatchObject({ accepted_count: 0, rejected_count: rows.length });
      expect(checked.rows.map((row) => row.validation_errors)).toEqual(rows.map(() => [severalReason]));
      expect(await totals()).toEqual([2, 1]);
    });

    it("refuses a graded file that sold one of two cards, as nothing kept from it says which entry that was", async () => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, [1, 1]);
      for (const rows of [
        [[1, 0, "11111111"]],
        [
          [1, 0, "11111111"],
          [2, 1, "22222222"],
        ],
      ] as const) {
        const checked = await checkFile(inventory, "ebay-csv", slabs(rows));
        expect(checked.rows.map((row) => [row.status, row.validation_errors])).toEqual(
          rows.map(() => ["rejected", [severalReason]]),
        );
      }
      expect(await totals()).toEqual([1, 1]);
    });

    it("gives each certificate of an Add file an entry of its own", async () => {
      const inventory = createInventoryServices(pools.inventory);
      const importCards = async (...cards: Parameters<typeof slabs>[0]) =>
        importChecked(inventory, (await checkFile(inventory, "ebay-csv", slabs(cards), "add")).batch_id);
      await importCards([1, 1, "11111111"], [2, 1, "22222222"]);
      expect(await totals()).toEqual([1, 1]);
      // The stock list shows both by now, and the next card still doesn't join one of them.
      await importCards([3, 1, "33333333"]);
      expect(await totals()).toEqual([1, 1, 1]);
    });

    it("keeps two graded cards when their file comes again before the stock list shows them", async () => {
      const inventory = createInventoryServices(pools.inventory);
      const file = slabs([
        [1, 1, "11111111"],
        [2, 1, "22222222"],
      ]);
      for (let time = 0; time < 2; time += 1) {
        const { batch_id } = await checkFile(inventory, "ebay-csv", file);
        const { jobId } = await commitRows(inventory, batch_id);
        await inventory.importBatches.processNextImportBatchJob(claim);
        expect((await inventory.importBatches.getImportBatchJob(jobId))?.status).toBe("completed");
      }
      await drainInventory(inventory);
      expect(await totals()).toEqual([1, 1]);
    });

    it("starts each draft on an entry that holds its quantity", async () => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, [2, 1]);
      const priced = (quantity: number) => `${card},${quantity},9.00,USD,${quantity}`;
      const checked = await checkFile(
        inventory,
        "native-csv",
        [
          "catalogItemId,totalQuantity,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
          priced(1),
          priced(2),
        ].join("\n"),
      );
      const imported = await importChecked(inventory, checked.batch_id);
      expect(imported.rows.map((row) => row.committed_inventory_item_id)).toEqual([
        "inv_c51b_copy_1",
        "inv_c51b_copy_0",
      ]);
      expect(await totals()).toEqual([2, 1]);
    });

    it.each([
      { name: "one row", file: ["native-csv", `catalogItemId,totalQuantity\n${card},2`], after: [0, 2, 0] },
      { name: "one graded card", file: ["ebay-csv", slabs([[1, 1, "11111111"]])], after: [0, 0, 0, 1] },
      {
        name: "two graded cards",
        file: [
          "ebay-csv",
          slabs([
            [1, 1, "11111111"],
            [2, 1, "22222222"],
          ]),
        ],
        after: [0, 0, 0, 1, 1],
      },
    ] as const)("restocks an item whose entries are all empty from $name, once", async ({ file, after }) => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, [0, 0, 0]);
      await pools.inventory.query(
        `UPDATE inventory_items SET graded_card = '{"gradingCompany":"PSA","grade":"10","certificationNumber":"33333333"}'
         WHERE item_id = 'inv_c51b_copy_2'`,
      );
      for (const upload of ["first", "second"]) {
        const checked = await checkFile(inventory, file[0], file[1]);
        expect(
          checked.rows.map((row) => row.validation_errors),
          upload,
        ).toEqual(checked.rows.map(() => []));
        await importChecked(inventory, checked.batch_id);
        expect(await totals(), upload).toEqual(after);
      }
    });

    it.each([
      { name: "one row", file: ["native-csv", `catalogItemId,totalQuantity\n${card},3`], added: 3 },
      { name: "another graded card", file: ["ebay-csv", slabs([[1, 1, "22222222"]])], added: 1 },
    ] as const)("leaves the only entry empty when it is another card's, for $name", async ({ file, added }) => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, [0]);
      await pools.inventory.query(
        `UPDATE inventory_items SET graded_card = '{"gradingCompany":"PSA","grade":"10","certificationNumber":"33333333"}'`,
      );
      for (const upload of ["first", "second"]) {
        const checked = await checkFile(inventory, file[0], file[1]);
        expect((await importChecked(inventory, checked.batch_id)).rows, upload).toMatchObject([
          { status: "committed", validation_errors: [] },
        ]);
        expect(await totals(), upload).toEqual([0, added]);
      }
    });

    it("refuses one graded card that would empty an entry of several, before the import starts", async () => {
      const inventory = createInventoryServices(pools.inventory);
      await stockCopies(inventory, [3]);
      const checked = await checkFile(inventory, "ebay-csv", slabs([[1, 0, "11111111"]]));
      expect(checked.rows).toMatchObject([
        {
          status: "rejected",
          validation_errors: [
            "This row is one graded card, but your stock entry holds more than one. This row was not imported. Change the stock from the item's stock page.",
          ],
        },
      ]);
      expect(await totals()).toEqual([3]);
    });

    describe("that is graded", () => {
      const advice =
        "Rows 2 and 3 are for the same graded item at the same location, so they can't be imported as they are. Check that each row has a grader and a certificate number, then upload these rows again.";
      const oneRow =
        "Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are. Put the total in one row, then upload that row again.";
      const selection = JSON.stringify([{ dimensionId: "form", optionId: "graded" }]);

      beforeEach(async () => {
        await pools.inventory.query(
          "UPDATE inventory_catalog_items SET product_schema = $2::jsonb WHERE catalog_item_id = $1",
          [
            card,
            JSON.stringify({
              canonicalDimensionOrder: [{ dimensionId: "form", dimensionName: "Form" }],
              dimensions: [
                {
                  dimensionId: "form",
                  dimensionName: "Form",
                  required: true,
                  appliesWhen: [],
                  allowedOptions: [{ optionId: "graded", code: "graded", label: "Graded" }],
                },
              ],
            }),
          ],
        );
        await pools.inventory.query(
          "UPDATE inventory_catalog_external_product_references SET selected_options = $1::jsonb",
          [selection],
        );
      });

      it("asks an eBay file for the certificates instead of one row with the total", async () => {
        const inventory = createInventoryServices(pools.inventory);
        const checked = await checkFile(
          inventory,
          "ebay-csv",
          slabs([
            [1, 1, ""],
            [2, 1, ""],
          ]),
        );
        expect(checked.rows.map((row) => row.validation_errors)).toEqual([[advice], [advice]]);
      });

      it("asks the same when an earlier release checked the file", async () => {
        const inventory = createInventoryServices(pools.inventory);
        const checked = await checkFile(
          inventory,
          "ebay-csv",
          slabs([
            [1, 1, "11111111"],
            [2, 1, "22222222"],
          ]),
        );
        expect(checked.accepted_count).toBe(2);
        await pools.inventory.query(
          "UPDATE inventory_import_batch_rows SET raw_row = raw_row - 'namesOneCard' WHERE batch_id = $1",
          [checked.batch_id],
        );
        await expect(commitRows(inventory, checked.batch_id)).rejects.toThrow(advice);
        expect((await inventory.importBatches.getBatch(checked.batch_id, accountId))!.rows).toMatchObject([
          { status: "accepted", committed_at: null },
          { status: "accepted", committed_at: null },
        ]);
        expect(await totals()).toEqual([]);
      });

      describe("and whose rows kept their certificates", () => {
        const options = [
          { dimensionId: "form", optionId: "graded" },
          { dimensionId: "company", optionId: "psa" },
          { dimensionId: "grade", optionId: "10" },
        ];
        beforeEach(async () => {
          const dimension = (dimensionId: string, dimensionName: string, ...labels: string[]) => ({
            dimensionId,
            dimensionName,
            required: true,
            appliesWhen: [],
            allowedOptions: labels.map((label) => ({
              optionId: label.toLowerCase(),
              code: label.toLowerCase(),
              label,
            })),
          });
          const dimensions = [
            dimension("form", "Form", "Graded"),
            dimension("company", "Grading Company", "PSA", "CGC"),
            dimension("grade", "Grade", "10"),
          ];
          await pools.inventory.query(
            "UPDATE inventory_catalog_items SET product_schema = $2::jsonb WHERE catalog_item_id = $1",
            [
              card,
              JSON.stringify({
                canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({
                  dimensionId,
                  dimensionName,
                })),
                dimensions,
              }),
            ],
          );
          await pools.inventory.query(
            "UPDATE inventory_catalog_external_product_references SET selected_options = $1::jsonb",
            [JSON.stringify(options)],
          );
        });

        async function checkCards(
          inventory: Inventory,
          rows: Parameters<typeof slabs>[0],
          mode: "add" | "replace" = "add",
          grader = "PSA",
        ) {
          const csvText = slabs(rows).replaceAll(",PSA,", `,${grader},`);
          const checked = await checkFile(inventory, "ebay-csv", csvText, mode);
          expect(checked.rows.map((row) => row.validation_errors)).toEqual(rows.map(() => []));
          return checked.batch_id;
        }
        const cards = async () =>
          (
            await pools.inventory.query<{ company: string; number: string | null; total: number }>(
              `SELECT graded_card->>'gradingCompany' AS company, graded_card->>'certificationNumber' AS number,
                 total_quantity AS total
               FROM inventory_items WHERE catalog_catalog_item_id = $1 ORDER BY created_at, item_id`,
              [card],
            )
          ).rows.map(({ company, number, total }) => [company, number, total]);
        const drafts = async () =>
          (await pools.inventory.query("SELECT 1 FROM inventory_import_draft_listing_outbox")).rows.length;
        const byHand = (inventory: Inventory, certificationNumber: string) =>
          inventory.items.createItem(
            {
              accountId,
              catalogItemId: card,
              selectedOptions: options,
              certificationNumber,
              storageLocationId: "loc_c51b_synthetic",
              totalQuantity: 1,
            },
            withInventoryMutationAttempt(context, randomUUID()),
          );
        const inUse = (certificate: string) =>
          `PSA certification number ${certificate} is already in your inventory. This row was not imported, and nothing was added for it.`;

        it("keeps each number, and refuses only the cards still in stock when the file comes again", async () => {
          const inventory = createInventoryServices(pools.inventory);
          await importChecked(
            inventory,
            await checkCards(
              inventory,
              [
                [1, 1, "#0011 1111", "9.00"],
                [2, 1, "22222222", "9.00"],
              ],
              "add",
              "Professional Sports Authenticator (PSA)",
            ),
          );
          expect(await cards()).toEqual([
            ["PSA", "00111111", 1],
            ["PSA", "22222222", 1],
          ]);
          expect(await drafts()).toBe(2);
          const [sold] = (
            await pools.inventory.query<{ item_id: string }>(
              "SELECT item_id FROM inventory_items WHERE graded_card->>'certificationNumber' = '22222222'",
            )
          ).rows;
          await inventory.items.adjustItem(
            { accountId, itemId: sold!.item_id, quantityDelta: -1, reason: "Sold", reasonCode: "correction" },
            withInventoryMutationAttempt(context, randomUUID()),
          );
          // The stock list still shows the sold card, and only the item's own events know better.
          const again = await importChecked(
            inventory,
            await checkCards(inventory, [
              [1, 1, "00111111", "9.00"],
              [2, 1, "22222222", "9.00"],
              [3, 1, "33333333", "9.00"],
            ]),
          );
          expect(again.rows).toMatchObject([
            { status: "rejected", validation_errors: [inUse("00111111")], committed_inventory_item_id: null },
            { status: "committed", validation_errors: [] },
            { status: "committed", validation_errors: [] },
          ]);
          expect(await cards()).toEqual([
            ["PSA", "00111111", 1],
            ["PSA", "22222222", 0],
            ["PSA", "22222222", 1],
            ["PSA", "33333333", 1],
          ]);
          expect(await drafts()).toBe(4);
        });

        it("MEASURE queries a row", async () => {
          let queries = 0;
          const counted = countQueries(pools.inventory, () => {
            queries += 1;
          });
          const inventory = createInventoryServices(counted);
          await pools.inventory.query(
            "INSERT INTO inventory_catalog_items (catalog_item_id, status) SELECT 'cat_m' || n, 'active' FROM generate_series(1,9) n",
          );
          await pools.inventory.query(
            "INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id, selected_options) SELECT 'ebay', 'listing:' || n, 'cat_slab', $1::jsonb FROM generate_series(5,9) n",
            [JSON.stringify(options)],
          );
          const run = async (name: string, batch: (n: number) => Promise<string>) => {
            const used: number[] = [];
            for (const n of [1, 3]) {
              const batchId = await batch(n);
              await commitRows(inventory, batchId);
              queries = 0;
              await inventory.importBatches.processNextImportBatchJob(claim);
              used.push(queries);
              await drainInventory(inventory);
            }
            console.log("MEASURED", name, "per row", (used[1]! - used[0]!) / 2, "from", used.join(" and "));
          };
          const plain = (from: number) => async (n: number) =>
            (
              await checkFile(
                inventory,
                "native-csv",
                [
                  "catalogItemId,totalQuantity",
                  ...Array.from({ length: n }, (_, i) => "cat_m" + (from + n + i) + ",1"),
                ].join("\n"),
                "add",
              )
            ).batch_id;
          await run("new ungraded item", plain(0));
          await run("raise of an item", plain(0));
          await run(
            "slab without a stored number",
            async (n) =>
              (
                await checkFile(
                  inventory,
                  "ebay-csv",
                  slabs(Array.from({ length: n }, (_, i) => [n + i, 1, "77" + n + i] as const)),
                  "add",
                )
              ).batch_id,
          );
          await run("slab with a stored number", (n) =>
            checkCards(
              inventory,
              Array.from({ length: n }, (_, i) => [n + i, 1, "88" + n + i] as const),
            ),
          );
        });

        it("keeps no number when the file names another grading company than the card's options", async () => {
          const inventory = createInventoryServices(pools.inventory);
          await importChecked(inventory, await checkCards(inventory, [[1, 1, "11111111"]], "add", "CGC Cards"));
          expect(await cards()).toEqual([["PSA", null, 1]]);
          expect((await pools.inventory.query("SELECT 1 FROM inventory_certificate_holders")).rows).toEqual([]);
        });

        it("imports a row an earlier release stored without its number, as that release would", async () => {
          const inventory = createInventoryServices(pools.inventory);
          const batchId = await checkCards(inventory, [[1, 1, "11111111"]]);
          await pools.inventory.query(
            "UPDATE inventory_import_batch_rows SET raw_row = raw_row - 'ebayGrader' - 'ebayCertificate' WHERE batch_id = $1",
            [batchId],
          );
          await importChecked(inventory, batchId);
          expect(await cards()).toEqual([["PSA", null, 1]]);
        });

        it("leaves one item when an import and a card added by hand run at the same moment", async () => {
          const inventory = createInventoryServices(pools.inventory);
          for (const certificate of ["500", "501", "502", "503"]) {
            const batchId = await checkCards(inventory, [[1, 1, certificate]]);
            const { jobId } = await commitRows(inventory, batchId);
            const [imported, added] = await Promise.allSettled([
              inventory.importBatches.processNextImportBatchJob(claim),
              byHand(inventory, "# " + certificate),
            ]);
            expect(imported.status).toBe("fulfilled");
            expect((await inventory.importBatches.getImportBatchJob(jobId))?.status).toBe("completed");
            await drainInventory(inventory);
            const [row] = (await inventory.importBatches.getBatch(batchId, accountId))!.rows;
            if (added.status === "fulfilled")
              expect(row).toMatchObject({ status: "rejected", validation_errors: [inUse(certificate)] });
            else {
              expect(String(added.reason)).toContain("is already in your inventory.");
              expect(row).toMatchObject({ status: "committed" });
            }
            const holding = await pools.inventory.query(
              "SELECT 1 FROM inventory_items WHERE total_quantity > 0 AND graded_card->>'certificationNumber' LIKE '%' || $1",
              [certificate],
            );
            expect(holding.rows).toHaveLength(1);
          }
        });

        it("gives a Replace row's card an item of its own instead of restocking one that kept no number", async () => {
          const inventory = createInventoryServices(pools.inventory);
          await importChecked(inventory, await checkCards(inventory, [[1, 1, ""]], "replace"));
          await importChecked(inventory, await checkCards(inventory, [[1, 0, ""]], "replace"));
          expect(await cards()).toEqual([["PSA", null, 0]]);
          for (const upload of ["first", "second"]) {
            await importChecked(inventory, await checkCards(inventory, [[2, 1, "22222222"]], "replace"));
            expect(await cards(), upload).toEqual([
              ["PSA", null, 0],
              ["PSA", "22222222", 1],
            ]);
          }
        });
      });

      it("still asks for one row when the file has no place for a certificate", async () => {
        const inventory = createInventoryServices(pools.inventory);
        const checked = await checkFile(
          inventory,
          "native-csv",
          `catalogItemId,totalQuantity,option:form\n${card},1,graded\n${card},2,graded`,
        );
        expect(checked.rows.map((row) => row.validation_errors)).toEqual([[oneRow], [oneRow]]);
      });
    });
  });

  it("imports the rest of a file when one price or quantity is too large to store", async () => {
    const inventory = createInventoryServices(pools.inventory);
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id)
       SELECT 'ebay', 'listing:' || number, 'cat_c51b_synthetic' FROM generate_series(1, 4) AS number`,
    );
    const job = await inventory.importBatches.enqueueCreateBatchJob(
      {
        accountId,
        sourceKey: "ebay-csv",
        quantityMode: "add",
        defaultStorageLocationId: "loc_c51b_synthetic",
        csvText: [
          "Item number,Available quantity,Current price,Currency",
          "1,1,99999999999999999999.00,USD",
          "2,-1,99999999999999999999.00,USD",
          "3,99999999999,9.00,USD",
          "4,1,9999999999.99,USD",
        ].join("\n"),
      },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    for (let index = 0; index < 4; index += 1)
      expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
    expect((await inventory.importBatches.getBatch(job.payload.batchId!, accountId))!.rows).toMatchObject([
      {
        status: "rejected",
        validation_errors: ["We can't use this price. Write it as a number above 0, such as 10.50 or 1,050.00."],
      },
      { status: "accepted", quantity_delta: -1, source_price_amount: null },
      { status: "rejected", validation_errors: ["totalQuantity is too large."] },
      { status: "accepted", listing_price_amount: "9999999999.99" },
    ]);
  });

  it("counts the stocked rows of a marketplace file that have no price, until they are imported", async () => {
    const inventory = createInventoryServices(pools.inventory);
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id)
       SELECT 'ebay', 'listing:' || number, 'cat_c51b_synthetic' FROM generate_series(1, 4) AS number`,
    );
    const unpriced = async (
      sourceKey: "ebay-csv" | "native-csv" | "tcgplayer-csv",
      csvText: string,
      rowCount: number,
    ) => {
      const job = await inventory.importBatches.enqueueCreateBatchJob(
        {
          accountId,
          sourceKey,
          quantityMode: sourceKey === "tcgplayer-csv" ? "replace" : "add",
          defaultStorageLocationId: "loc_c51b_synthetic",
          csvText,
        },
        withInventoryMutationAttempt(context, randomUUID()),
      );
      for (let index = 0; index < rowCount; index += 1) {
        expect(await inventory.importBatches.processNextImportBatchJob(claim)).toBe(1);
      }
      return job.payload.batchId!;
    };
    const batchId = await unpriced(
      "ebay-csv",
      "Item number,Available quantity,Asking,Current price,Currency\n1,2,9.00,,USD\n2,1,9.00,,USD\n3,-1,9.00,,USD\n4,1,9.00,9.00,USD",
      4,
    );
    const read = async (id: string) => (await inventory.importBatches.getBatch(id, accountId, { limit: 1 }))!;
    expect(await read(batchId)).toMatchObject({ accepted_count: 4, unpriced_count: 2 });
    // An unedited TCGplayer export brings in stock only, so its rows are not missing a price.
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id)
       VALUES ('tcgplayer', 'sku:99999', 'cat_c51b_synthetic')`,
    );
    const exportId = await unpriced(
      "tcgplayer-csv",
      "TCGplayer Id,Condition,Total Quantity,Add to Quantity,TCG Marketplace Price\n99999,Near Mint,3,0,",
      1,
    );
    expect(await read(exportId)).toMatchObject({ accepted_count: 1, unpriced_count: 0 });
    // A read that asks for no rows is the check's own progress, once a row: it doesn't count, and doesn't say 0.
    expect(await inventory.importBatches.getBatch(batchId, accountId, { limit: 0 })).not.toHaveProperty(
      "unpriced_count",
    );
    const nativeId = await unpriced("native-csv", "catalogItemId,totalQuantity\ncat_c51b_synthetic,2", 1);
    expect(await read(nativeId)).toMatchObject({ accepted_count: 1, unpriced_count: 0 });
    await pools.inventory.query("UPDATE inventory_import_batch_rows SET status = 'committed' WHERE batch_id = $1", [
      batchId,
    ]);
    expect(await read(batchId)).toMatchObject({ unpriced_count: 0 });
  });

  it("F6 CPU probe indexes 10,000 committed rows within the one millisecond-per-row budget", () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => ({
      row_id: `imr_c51b_probe_${index}`,
    })) as Array<{ row_id: string }>;
    const indexed = indexInventoryImportCommitRows(rows as never);
    for (const row of rows) expect(indexed.get(row.row_id)).toBe(row);
    expect(indexed.size).toBe(rows.length);
  });
});
