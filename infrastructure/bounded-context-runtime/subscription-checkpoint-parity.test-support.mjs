import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import {
  loadSubscriptionCheckpointRecoveryState,
  readSourceHeadGlobalPosition,
  saveSubscriptionCheckpoint,
} from "./subscription-store.ts";

const binary = process.argv[2];
assert.ok(binary && isAbsolute(binary), "Pass the absolute compiled checkpoint parity example.");

const subscription = { projectionName: "catalog.items", sourceContextName: "catalog", subscriptionVersion: 3 };
const cases = ["ok", "lost-before", "lost-after-lock", "lost-after-save", "stale", "write-error", "commit-error"];
const staleMessage = "Subscription checkpoint 'catalog.items:catalog:v3' rejected stale lease fencing token.";
const position = "9007199254740995";
const token = "9007199254740993";
const rust = (...args) =>
  execFileSync(binary, args, { encoding: "utf8", env: {}, timeout: 5_000 })
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.split("\t"));

// The native statement bounds its own wait for the fence and is otherwise the incumbent's.
const boundedHead = (sql) =>
  sql.replace(
    "WITH append_fence AS MATERIALIZED ( SELECT pg_advisory_xact_lock($1::bigint) )",
    "WITH patience AS MATERIALIZED ( SELECT set_config('lock_timeout', '5s', true) ), append_fence AS MATERIALIZED ( SELECT pg_advisory_xact_lock($1::bigint) FROM patience )",
  );

for (const scenario of cases) {
  const trace = [];
  let active = scenario !== "lost-before";
  const connection = {
    async query(statement, params = []) {
      // The local Rust fixture has no production adapter. Compare the
      // transactional operations and preserve the incumbent's timeout setup
      // as an explicit adapter requirement, rather than modeling a real timer.
      if (!statement.startsWith("SELECT set_config(")) {
        trace.push(["sql", statement.trim().replace(/\s+/g, " "), ...params.map(String)]);
      }
      if (statement.includes("pg_advisory_xact_lock") && scenario === "lost-after-lock") active = false;
      if (statement.startsWith("WITH saved_checkpoint")) {
        if (scenario === "stale") return { rowCount: 0, rows: [] };
        if (scenario === "write-error") throw new Error("write-error");
        if (scenario === "lost-after-save") active = false;
      }
      if (statement === "COMMIT" && scenario === "commit-error") throw new Error("commit-error");
      return { rowCount: 1, rows: [] };
    },
    release() {},
  };
  const pool = {
    async connect() {
      return connection;
    },
    query() {
      throw new Error("The checkpoint must use the same transaction for the lock and save.");
    },
  };
  const outcome = await saveSubscriptionCheckpoint(pool, subscription, position, {
    ownerId: "worker-fixture",
    fencingToken: token,
    throwIfLeaseLost() {
      if (!active) throw new Error("lease-lost");
    },
  }).then(
    () => "committed",
    (error) => {
      if (error.message === staleMessage) return "stale";
      if (error.message === "commit-error") return "commit-unconfirmed";
      return error.message;
    },
  );
  trace.push(["outcome", outcome]);
  assert.deepEqual(rust(scenario), trace, scenario);
}
assert.deepEqual(rust("invalid"), [["outcome", "invalid"]], "an invalid fence must not use the unfenced path");
assert.deepEqual(rust("stale-and-rollback-error").at(-1), ["outcome", "stale", "rollback-error"]);
console.log(`Subscription checkpoints: ${cases.length} incumbent/Rust traces plus invalid fence and rollback failure.`);

const readCases = [
  ["absent", "null", ["null", "false"]],
  ["0", "null", ["0", "false"]],
  [position, "null", [position, "true"]],
  [position, "9007199254740994", [position, "true"]],
  [position, position, [position, "false"]],
  [position, "9223372036854775807", [position, "false"]],
  ["-1", "null", ["invalid-position"]],
  ["0", "-1", ["invalid-position"]],
  ["query-error", "null", ["query-error"]],
];
const readKey = "catalog.items:catalog:v3";
for (const [checkpoint, marker, expected] of readCases) {
  const trace = [];
  const database = {
    async query(statement, params) {
      trace.push(["sql", statement.trim().replace(/\s+/g, " "), ...params]);
      if (checkpoint === "query-error") throw new Error("query-error");
      return {
        rows:
          checkpoint === "absent"
            ? []
            : [{ last_global_position: checkpoint, recovery_global_position: marker === "null" ? null : marker }],
      };
    },
  };
  const outcome = await loadSubscriptionCheckpointRecoveryState(database, readKey).then(
    ({ checkpoint, recoveryRequired }) => [String(checkpoint), String(recoveryRequired)],
    (error) => [
      error.message === "GlobalPosition must be a canonical unsigned base-10 string."
        ? "invalid-position"
        : error.message,
    ],
  );
  const label = `${checkpoint}/${marker}`;
  assert.deepEqual(outcome, expected, label);
  assert.equal(trace.length, 1, label);
  assert.deepEqual(rust("read", readKey, checkpoint, marker), [...trace, ["outcome", ...outcome]], label);
}
console.log(`Subscription recovery: ${readCases.length} incumbent/Rust read traces against synthetic rows.`);

const headCases = [
  ["absent", "0"],
  ["null", "0"],
  ["0", "0"],
  ["9223372036854775807", "9223372036854775807"],
  ["-1", "invalid-position"],
  ["07", "invalid-position"],
  ["query-error", "query-error"],
];
for (const [head, expected] of headCases) {
  const trace = [];
  const source = {
    async query(statement, params) {
      trace.push(["sql", boundedHead(statement.trim().replace(/\s+/g, " ")), ...params.map(String)]);
      if (head === "query-error") throw new Error("query-error");
      return { rows: head === "absent" ? [] : [{ head: head === "null" ? null : head }] };
    },
  };
  const outcome = await readSourceHeadGlobalPosition(source).catch((error) =>
    error.message === "GlobalPosition must be a canonical unsigned base-10 string."
      ? "invalid-position"
      : error.message,
  );
  assert.equal(outcome, expected, head);
  assert.equal(trace.length, 1, head);
  assert.deepEqual(rust("head", head), [...trace, ["outcome", outcome]], head);
}
console.log(`Subscription source head: ${headCases.length} incumbent/Rust append-fence reads against synthetic rows.`);

const pageCases = [
  ["plain", {}, "queried"],
  [
    "scoped",
    {
      tenantId: "tenant-a",
      atOrBeforeGlobalPosition: position,
      eventTypes: ["Created", "Changed", "Created"],
      streamPrefixes: ["catalog.items_%\\", ".legacy", "plain", "catalog.items_%\\"],
    },
    "queried",
  ],
  ["past-fence", { atOrBeforeGlobalPosition: "9007199254740997" }, "past-fence"],
  ["invalid-limit", { limit: 501 }, "invalid-limit"],
];
for (const [variant, overrides, expected] of pageCases) {
  const trace = [];
  const pool = {
    async query(statement, params) {
      const sql = statement.trim().replace(/\s+/g, " ");
      if (sql.startsWith("WITH append_fence AS MATERIALIZED")) {
        trace.push(["sql", boundedHead(sql), ...params.map(String)]);
        return { rows: [{ head: "9007199254740996" }] };
      }
      trace.push(["sql", sql]);
      for (const param of params) {
        trace.push(
          Array.isArray(param)
            ? ["param", "text-array", ...param]
            : ["param", typeof param === "number" ? "integer" : "text", String(param)],
        );
      }
      return { rows: [] };
    },
  };
  const outcome = await createPostgresEventStore({ pool })
    .readAll({ afterGlobalPosition: token, limit: 100, ...overrides })
    .then(
      () => "queried",
      (error) => {
        if (error.message === "Event store read limit must be an integer between 1 and 500.") return "invalid-limit";
        if (
          error.message ===
          "Event store read horizon 9007199254740997 exceeds available global position 9007199254740996."
        )
          return "past-fence";
        throw error;
      },
    );
  assert.equal(outcome, expected, variant);
  assert.equal(
    trace.filter(([kind]) => kind === "sql").length,
    { queried: 2, "past-fence": 1, "invalid-limit": 0 }[expected],
  );
  assert.deepEqual(rust("page", variant), [...trace, ["outcome", outcome]], variant);
}
assert.deepEqual(rust("page", "empty-tenant"), [["outcome", "empty-tenant"]]);
console.log(`Event pages: ${pageCases.length} incumbent/Rust query traces plus explicit empty-tenant refusal.`);
