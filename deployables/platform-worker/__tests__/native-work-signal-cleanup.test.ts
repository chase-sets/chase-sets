import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPostgresWorkSignalStore } from "@chase-sets/platform-runtime/work-signal-store";

const host = readFileSync(new URL("../native/src/projections/work_signals.rs", import.meta.url), "utf8").replaceAll(
  "\r\n",
  "\n",
);
const squeezed = (sql: string) => sql.replace(/\s+/gu, " ").trim();
const statement = (name: string) => squeezed(new RegExp(`const ${name}: &str = "([^"]+)";`, "u").exec(host)![1]!);
const number = (name: string) =>
  Number(new RegExp(`const ${name}: i64 = ([\\d_]+);`, "u").exec(host)![1]!.replaceAll("_", ""));

describe("native work signal cleanup", () => {
  it("sends the statements and limits of the worker's own cleanup, in its order", async () => {
    const sent: { sql: string; values: readonly unknown[] }[] = [];
    const query = async (sql: string, values: readonly unknown[] = []) => {
      sent.push({ sql: squeezed(sql), values });
      return { rows: [], rowCount: 0 };
    };
    const now = new Date("2026-12-24T00:00:00.123Z");
    const store = createPostgresWorkSignalStore({ query } as unknown as PgTransactionalPool, { now: () => now });
    await store.cleanupExpiredWorkSignals();

    const order = ["RECLAIM", "EXPIRE", "PINNED", "PRUNE", "READINESS", "WAITERS"];
    expect(sent.map(({ sql }) => sql)).toEqual(order.map(statement));
    const limit = number("LIMIT");
    const orphaned = new Date(now.getTime() - number("ORPHAN_AGE_MS")).toISOString();
    const at = now.toISOString();
    expect(sent.map(({ values }) => values)).toEqual([
      [at, orphaned, number("ORPHANS"), number("TERMINATION_MS")],
      [at, limit],
      [at],
      [at, limit],
      [at, limit],
      [at, limit],
    ]);
    // Within its transaction the native pass sends them in the same order.
    const pass = host.slice(host.indexOf("async fn wake_intents("), host.indexOf("async fn expired("));
    const used = [...pass.matchAll(/\b(RECLAIM|EXPIRE|FORGET_ACTIVITY|PINNED|PRUNE)\b/gu)].map(([name]) => name);
    expect(used).toEqual(["RECLAIM", "EXPIRE", "FORGET_ACTIVITY", "PINNED", "PRUNE"]);
  });
});
