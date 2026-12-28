import { describe, expect, it } from "vitest";
import {
  enqueueAllCatalogItemAliasRecomputeWork,
  enqueueCatalogItemAliasRecomputeWork,
  getCatalogItemAliasRecomputeHealth,
  purgeCompletedCatalogItemAliasRecomputeWork,
} from "./alias-recompute";

describe("resolved alias recompute work", () => {
  it("enqueues work idempotently by target id", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const db = {
      async query(sql: string, params?: readonly unknown[]) {
        calls.push({ sql, params: params ?? [] });
        return { rows: [], rowCount: 0 };
      },
    };

    const count = await enqueueCatalogItemAliasRecomputeWork(db, ["cat_1", "cat_1", " cat_2 ", ""], "alias-accepted");

    expect(count).toBe(2);
    expect(calls[0]?.sql).toContain("INSERT INTO catalog_item_alias_recompute_work");
    expect(calls[0]?.sql).toContain("ON CONFLICT (catalog_item_id) DO UPDATE");
    expect(calls[0]?.params[0]).toEqual(["cat_1", "cat_2"]);
  });

  it("backfill enqueues every Catalog Item that carries a published alias", async () => {
    const enqueued: Array<readonly unknown[]> = [];
    const db = {
      async query(sql: string, params?: readonly unknown[]) {
        if (sql.includes("SELECT DISTINCT catalog_item_id FROM catalog_item_aliases")) {
          return { rows: [{ catalog_item_id: "cat_a" }, { catalog_item_id: "cat_b" }] };
        }
        if (sql.includes("INSERT INTO catalog_item_alias_recompute_work")) {
          enqueued.push(params ?? []);
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const count = await enqueueAllCatalogItemAliasRecomputeWork(db, "manual-backfill");

    expect(count).toBe(2);
    expect(enqueued[0]?.[0]).toEqual(["cat_a", "cat_b"]);
  });

  it("summarizes recompute health for operators", async () => {
    const db = {
      async query<T>(sql: string): Promise<{ rows: T[] }> {
        if (sql.includes("GROUP BY status")) {
          return {
            rows: [
              { status: "pending", count: "2" },
              { status: "completed", count: "5" },
            ] as T[],
          };
        }
        return {
          rows: [
            { pending_with_error: "1", oldest_pending_at: "2026-06-16T00:00:00.000Z", latest_failure_message: "boom" },
          ] as T[],
        };
      },
    };

    await expect(getCatalogItemAliasRecomputeHealth(db)).resolves.toEqual({
      pending: 2,
      running: 0,
      completed: 5,
      pendingWithError: 1,
      oldestPendingAt: "2026-06-16T00:00:00.000Z",
      latestFailureMessage: "boom",
    });
  });

  it("purges only completed recompute work older than the cutoff", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const db = {
      async query<T>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[]; rowCount: number }> {
        calls.push({ sql, params: params ?? [] });
        return { rows: [], rowCount: 4 };
      },
    };

    await expect(
      purgeCompletedCatalogItemAliasRecomputeWork(db, { completedBefore: "2026-06-01T00:00:00.000Z" }),
    ).resolves.toBe(4);
    expect(calls[0]?.sql).toContain("status = 'completed'");
    expect(calls[0]?.sql).toContain("completed_at < $1");
    expect(calls[0]?.params).toEqual(["2026-06-01T00:00:00.000Z"]);
  });
});
