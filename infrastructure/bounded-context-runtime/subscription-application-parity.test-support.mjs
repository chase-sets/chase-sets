import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { claimSubscriptionApplication, recordSubscriptionApplicationCompleted } from "./subscription-store.ts";

const binary = process.argv[2];
assert.ok(binary && isAbsolute(binary), "Pass the absolute compiled subscription application parity example.");
const key = "items:catalog:v3";
const event = {
  id: "evt_fixture",
  streamId: "catalog.items-1",
  streamVersion: 3,
  globalPosition: "9007199254740995",
  type: "ItemPublished",
};
const lease = { ownerId: "worker", fencingToken: "9007199254740993" };
const cases = [
  ["insert", "applied", 2],
  ["applied", "already-applied", 2],
  ["missing", "missing", 2],
  ["reclaim", "applied", 4],
  ["stale", "stale", 3],
  ["stale-completion", "stale", 4],
];
for (const [scenario, expected, statements] of cases) {
  const trace = [];
  const db = {
    async query(statement, params) {
      const sql = statement.trim().replace(/\s+/g, " ");
      trace.push([
        "sql",
        sql,
        ...params.map((value) => (Array.isArray(value) ? `[${value.join(",")}]` : String(value))),
      ]);
      if (sql.startsWith("INSERT")) return { rows: scenario === "insert" ? [{ status: "started" }] : [] };
      if (sql.startsWith("SELECT")) {
        const status = scenario === "applied" ? "applied" : "transient";
        return { rows: scenario === "missing" ? [] : [{ status }] };
      }
      if (sql.includes("SET status = 'started'")) return { rowCount: scenario === "stale" ? 0 : 1 };
      if (sql.includes("output_global_positions")) return { rowCount: scenario === "stale-completion" ? 0 : 1 };
      throw new Error("Unexpected application statement");
    },
  };
  let outcome;
  try {
    outcome = await claimSubscriptionApplication(db, key, event, lease);
    if (outcome === "claimed") {
      await recordSubscriptionApplicationCompleted(db, key, event.id, "applied", null, lease, ["9007199254740996"]);
      outcome = "applied";
    }
  } catch (error) {
    if (error.message === `Projection application '${key}:${event.id}' disappeared before it could be claimed.`) {
      outcome = "missing";
    } else if (
      error.message === `Projection application '${key}:${event.id}' rejected stale lease fencing token.` ||
      error.message === `Projection application '${key}:${event.id}' was not claimed before completion.`
    ) {
      outcome = "stale";
    } else {
      throw error;
    }
  }
  assert.equal(outcome, expected, scenario);
  assert.equal(trace.length, statements, scenario);
  const native = execFileSync(binary, [scenario], { encoding: "utf8", env: {}, timeout: 5_000 })
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.split("\t"));
  assert.deepEqual(native, [...trace, ["outcome", outcome]], scenario);
}
console.log(`Subscription applications: ${cases.length} incumbent/Rust claim and completion traces.`);
