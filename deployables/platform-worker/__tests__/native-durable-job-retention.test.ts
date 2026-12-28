import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createIncumbentDurableJobRetention,
  DURABLE_JOB_RETENTION,
  durableJobContexts,
} from "./native-durable-job-retention-test-support";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const host = read("../native/src/projections/durable_jobs.rs");
const tasks = read("../../../infrastructure/bounded-context-runtime/native-projection-runner/src/postgres/tasks.rs");
const imports = read(
  "../../../bounded-contexts/inventory/features/import-batches/api/import-retention-runner/src/postgres.rs",
);
const squeezed = (sql: string) => sql.replace(/\s+/gu, " ").trim();
const PRUNED = /^WITH expired AS \( SELECT job_id FROM (\w+) WHERE status IN/u;

/** Every statement one pass of the worker's job sends, and to which context. */
async function incumbentStatements() {
  const sent: { context: string; sql: string; values: readonly unknown[] }[] = [];
  const pools = Object.fromEntries(
    durableJobContexts.map((context) => {
      const query = async (sql: string, values: readonly unknown[] = []) => {
        sent.push({ context, sql: squeezed(sql), values });
        // The scan of handoffs reads its window from its first row.
        const rows = sql.includes("AS scan_until")
          ? [{ scan_until: "2026-12-24T00:00:00.000000Z", lineage_started_at: null }]
          : [];
        return { rows, rowCount: 0 };
      };
      return [context, { query, connect: async () => ({ query, release: () => undefined }) }];
    }),
  ) as unknown as Readonly<Record<string, PgTransactionalPool>>;
  const claims: unknown[] = [];
  const completed: unknown[] = [];
  const { runner } = createIncumbentDurableJobRetention({
    pools,
    controlPlane: {
      claimScheduledRunner: async (claim: unknown) => {
        claims.push(claim);
        return true;
      },
      recordScheduledRunnerCompleted: async (done: unknown) => {
        completed.push(done);
      },
    } as unknown as Parameters<typeof createIncumbentDurableJobRetention>[0]["controlPlane"],
    warn: () => {
      throw new Error("nothing was held");
    },
  });
  // Only what the job itself sends.
  sent.length = 0;
  await runner.runOnce();
  expect(claims).toEqual([{ runnerName: DURABLE_JOB_RETENTION, intervalMs: 3_600_000 }]);
  expect(completed).toEqual([{ runnerName: DURABLE_JOB_RETENTION }]);
  return sent;
}

describe("native durable job retention", () => {
  it("prunes the tables, contexts, window and limit of the worker's own job", async () => {
    const before = Date.now();
    const sent = await incumbentStatements();
    const pruned = sent.flatMap(({ context, sql, values }) => {
      const table = PRUNED.exec(sql)?.[1];
      return table ? [{ context, table, values }] : [];
    });
    const native = [...host.matchAll(/terminal_jobs!\(\s*"([^"]+)",\s*"[^"]+",\s*"([^"]+)"\s*\)/gu)].map(
      ([, context, table]) => `${context} ${table}`,
    );
    expect(imports).toContain('prune_terminal_jobs_sql!("inventory_import_batch_jobs")');
    expect([...native, "inventory inventory_import_batch_jobs"].sort()).toEqual(
      pruned.map(({ context, table }) => `${context} ${table}`).sort(),
    );
    expect(new Set(sent.map(({ context }) => context))).toEqual(new Set(durableJobContexts));

    const hours = /TERMINAL_JOB_HOURS: i64 = (\d+) \* (\d+);/u.exec(tasks)!;
    const window = Number(hours[1]) * Number(hours[2]) * 60 * 60 * 1000;
    const limit = Number(/TERMINAL_JOB_LIMIT: i64 = (\d+);/u.exec(tasks)![1]);
    for (const { table, values } of pruned) {
      const cut = new Date(values[0] as string | Date).getTime() + window;
      expect(cut, table).toBeGreaterThanOrEqual(before);
      expect(cut, table).toBeLessThanOrEqual(Date.now());
      expect(values[1], table).toBe(limit);
      if (table !== "inventory_import_batch_jobs") expect(values[2], table).toEqual([]);
    }
  });

  it("has every statement the worker's job sends", async () => {
    const written = squeezed(imports.replaceAll('\\"', '"'));
    const others = (await incumbentStatements()).filter(({ sql }) => !PRUNED.test(sql));
    expect(others.map(({ context }) => context)).toEqual(others.map(() => "inventory"));
    // The scan's two, the commit jobs', the staged inputs', the exports' two and the shadows' two.
    expect(others).toHaveLength(8);
    for (const { sql } of others) expect(written).toContain(sql);
  });
});
