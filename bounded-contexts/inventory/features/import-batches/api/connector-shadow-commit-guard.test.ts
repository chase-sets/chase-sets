import { describe, expect, it, vi } from "vitest";
import type { PgQueryResult, PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { inventoryMutationFingerprint } from "../../../support/runtime-support/mutation-intent";

// The commit executor is the path a pre-change API pod can reach: it enqueues an ordinary commit job for a batch
// it cannot tell is a connector shadow, and this release's worker runs it. The work-unit store is replaced so one
// claimed commit unit reaches commitSingleRow without a database.
const store = vi.hoisted(() => ({
  claim: null as unknown,
  terminals: [] as Array<Record<string, unknown>>,
  released: [] as unknown[],
}));

vi.mock("@chase-sets/platform-runtime/durable-job-work-units", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPostgresDurableJobWorkUnitStore: () => ({
    claimNext: async () => {
      const claim = store.claim;
      store.claim = null;
      return { claim };
    },
    recordTerminal: async (input: Record<string, unknown>) => {
      store.terminals.push(input);
      return { accepted: true };
    },
    releaseClaim: async (input: unknown) => {
      store.released.push(input);
    },
  }),
}));

const { createInventoryImportBatchRuntime } = await import("./runtime");

const accountId = "acc_1" as AccountId;
const batchId = "imb_shadow_after_enqueue";
const context = {
  tenantId: "tnt_1",
  audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
} as EventStoreContext;
const rows = [
  {
    row_id: "imr_1",
    batch_id: batchId,
    row_number: 1,
    status: "accepted",
    catalog_item_id: "cat_1",
    product_id: "prd_1",
    storage_location_id: "loc_1",
    quantity_mode: "add",
    quantity_delta: 1,
    set_quantity: null,
    selected_options: [],
  },
];

function commitDb(marker: boolean) {
  const queries: string[] = [];
  const db: PgQueryable = {
    query: async <Row = Record<string, unknown>>(sql: string): Promise<PgQueryResult<Row>> => {
      queries.push(sql);
      const result = (found: unknown[]) => ({ rows: found as Row[], rowCount: found.length });
      if (sql.includes("FROM inventory_import_commit_inputs")) {
        return result([
          {
            tenant_id: "tnt_1",
            actor_user_id: "usr_1",
            account_id: accountId,
            batch_id: batchId,
            snapshot_version: 1,
            snapshot_hash: inventoryMutationFingerprint({ version: 1, accountId, batchId, rows }),
            row_count: rows.length,
            accepted_rows: rows,
          },
        ]);
      }
      if (sql.includes("SELECT source_key FROM inventory_import_batches")) return result([{ source_key: "tcgplayer" }]);
      if (sql.includes("FROM inventory_import_connector_shadows WHERE batch_id = $1 FOR SHARE")) {
        return result(marker ? [{ "?column?": 1 }] : []);
      }
      // Anything past the guard (the row claim, fences, item writes) is recorded and answers empty.
      return result([]);
    },
  };
  return { db, queries };
}

function claimCommitUnit() {
  store.terminals.length = 0;
  store.released.length = 0;
  store.claim = {
    claimOwnerId: "worker_1",
    claimToken: "tok_1",
    job: {
      jobId: "job_commit_1",
      jobKind: "commit",
      eventContext: context,
      payload: { accountId, batchId, commit: { inputId: "imc_1" } },
      progress: { phase: "processing", completed: 0, total: 1, currentRowId: null, message: "" },
      result: null,
    },
    unit: { unitId: "imr_1", unitKind: "commit-row-v1", payload: { rowNumber: 1 } },
  };
}

describe("a commit job that reaches a connector shadow (issue 12490 criterion 4)", () => {
  it("ends refused inside the row's commit and writes no row", async () => {
    const { db, queries } = commitDb(true);
    claimCommitUnit();
    const services = createInventoryImportBatchRuntime({ db, catalogItems: {} as never, items: {} as never });

    expect(await services.processNextImportBatchJob({ claimOwnerId: "worker_1", claimTtlMs: 30_000 })).toBe(1);

    expect(store.terminals).toHaveLength(1);
    expect(store.terminals[0]).toMatchObject({
      state: "failed",
      failJob: true,
      errorMessage: "import_commit_refused_connector_shadow",
      unitResult: { rowId: "imr_1", status: "rejected" },
    });
    expect(String((store.terminals[0]!.parentProgress as { message: string }).message)).toContain(
      "checked automatically from your TCGplayer listings",
    );
    expect(queries.some((sql) => sql.includes("UPDATE inventory_import_batch_rows"))).toBe(false);
    expect(queries.some((sql) => sql.includes("UPDATE inventory_import_batches"))).toBe(false);
  });

  it("goes on to claim the row of an ordinary batch", async () => {
    const { db, queries } = commitDb(false);
    claimCommitUnit();
    const services = createInventoryImportBatchRuntime({ db, catalogItems: {} as never, items: {} as never });

    expect(await services.processNextImportBatchJob({ claimOwnerId: "worker_1", claimTtlMs: 30_000 })).toBe(1);

    // The empty fake loses the row claim, so the unit fails for an ordinary reason after reaching the claim.
    expect(queries.some((sql) => sql.includes("UPDATE inventory_import_batch_rows"))).toBe(true);
    expect(store.terminals[0]).toMatchObject({ errorMessage: "import_job_failed_reconciliation_required" });
  });
});

describe("a commit job that finishes its batch", () => {
  it("keeps the finished batch as its result without looking up item names", async () => {
    const { db: inputDb, queries } = commitDb(false);
    const unit = {
      unit_id: "imr_1",
      unit_kind: "commit-row-v1",
      state: "completed",
      payload: { rowNumber: 1 },
      result: { rowId: "imr_1", status: "committed" },
      claim_owner_id: null,
      claim_token: null,
      claimed_until: null,
    };
    const committed = {
      ...rows[0],
      status: "committed",
      commit_generation: 1,
      committed_at: "2026-11-01T00:00:00.000Z",
    };
    const frozen = {
      ordinal: 1,
      row_id: "imr_1",
      row_number: 1,
      expected_batch_id: batchId,
      expected_status: "accepted",
      unit,
      outcome: committed,
    };
    const answer = (sql: string, values: readonly unknown[]): unknown[] | undefined => {
      if (sql.includes("SET commit_generation = commit_generation + 1")) return [committed];
      if (sql.includes("AS pending")) return [{ pending: 0 }];
      // The census reads each list a page at a time until a page is empty.
      if (sql.includes("FROM jsonb_array_elements")) return values[2] === 0 ? [frozen] : [];
      if (sql.includes("SELECT unit_id, unit_kind, state")) return values[1] === "" ? [unit] : [];
      if (sql.includes("WHERE import_row.batch_id = $1")) return [committed];
      if (sql.includes("AS held_count")) {
        return [{ batch_id: batchId, account_id: accountId, status: "committed", source_key: "native-csv" }];
      }
      return undefined;
    };
    const db: PgQueryable = {
      query: async <Row = Record<string, unknown>>(sql: string, values: readonly unknown[] = []) => {
        const input = await inputDb.query<Row>(sql, values);
        const found = answer(sql, values);
        return found ? { rows: found as Row[], rowCount: found.length } : input;
      },
    };
    claimCommitUnit();
    const services = createInventoryImportBatchRuntime({ db, catalogItems: {} as never, items: {} as never });
    expect(await services.processNextImportBatchJob({ claimOwnerId: "worker_1", claimTtlMs: 30_000 })).toBe(1);

    const finish = store.terminals[0]!.resolveParentUpdate as (db: PgQueryable) => Promise<Record<string, unknown>>;
    expect(await finish(db)).toMatchObject({
      completeJob: true,
      parentResult: { batch: { batch_id: batchId, rows: [{ catalog_item_id: "cat_1", item_title: null }] } },
    });
    expect(queries.some((sql) => sql.includes("WHERE import_row.batch_id = $1"))).toBe(true);
    expect(queries.some((sql) => sql.includes("FROM inventory_catalog_items"))).toBe(false);
  });
});
