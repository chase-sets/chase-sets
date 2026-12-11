import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { createPostgresPlatformControlPlane } from "../../../infrastructure/platform-runtime/control-plane.ts";
import {
  listConsumedEventTypes,
  WORKER_CONSUMED_EVENT_TYPES_METADATA_KEY,
} from "../../../infrastructure/platform-runtime/worker-event-capability.ts";

const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), "Pass the absolute compiled Rust example path.");

const cases = [
  { label: "older heartbeat with omitted metadata" },
  {
    label: "present empty capability list overwrites stale metadata",
    metadata: { consumedEventTypes: ["old"] },
    runners: [],
  },
  { label: "explicit empty filter suppresses handler keys", runners: [{ eventTypes: [], handlerKeys: ["not-read"] }] },
  {
    label: "deduplication, explicit choice, fallback, and JavaScript string ordering",
    metadata: { runtimeProfile: "public", runnerCount: 3, databasePoolPressure: { totalClients: null, pools: [] } },
    runners: [
      { eventTypes: ["Zed", "shared"], handlerKeys: ["not-read"] },
      { handlerKeys: ["shared", "Alpha", "\u{e000}", "\u{10000}"] },
      { handlerKeys: [] },
    ],
  },
  {
    label: "unchanged worker identity parameters and JSON values",
    workerId: "worker-ç'42",
    workerKind: "a:'b",
    metadata: { label: "backslash\\new\nline", names: ["a", "b"] },
  },
  { label: "statement failure returned to the startup retry layer", refuse: true },
];
for (const entry of cases) {
  const input = { workerId: "fixture-worker", workerKind: "platform-worker", ...entry };
  const { workerId, workerKind, metadata, runners, label, refuse } = input;
  const reported = runners
    ? {
        ...metadata,
        [WORKER_CONSUMED_EVENT_TYPES_METADATA_KEY]: listConsumedEventTypes(
          runners.map(({ eventTypes, handlerKeys }) => ({
            eventTypes,
            handlers: Object.fromEntries(handlerKeys.map((key) => [key, () => {}])),
          })),
        ),
      }
    : metadata;
  const calls = [];
  const failure = new Error("synthetic heartbeat failure");
  const controlPlane = createPostgresPlatformControlPlane({
    async query(statement, params) {
      calls.push({ statement, params });
      if (refuse) throw failure;
      return { rows: [] };
    },
    connect() {
      throw new Error("The heartbeat may make only the fixed recording query.");
    },
  });
  const outcome = await controlPlane.heartbeatWorker({ workerId, workerKind, metadata: reported }).then(
    () => "stored",
    (error) => {
      assert.equal(error, failure);
      return error.message;
    },
  );
  assert.equal(calls.length, 1, label);
  const result = execFileSync(executable, [], {
    input: JSON.stringify(input),
    env: {},
    encoding: "utf8",
    timeout: 5_000,
  })
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(result.length, 2, label);
  const [rust, rustOutcome] = result;
  const normalize = ({ statement, params: [id, kind, payload] }) => ({
    statement: statement.trim().replace(/\s+/g, " "),
    params: [id, kind, JSON.parse(payload)],
  });
  assert.deepEqual(normalize(rust), normalize(calls[0]), label);
  assert.deepEqual(rustOutcome, { outcome }, label);
}

console.log(`Worker heartbeat: ${cases.length} incumbent/Rust SQL, binding, and outcome comparisons matched.`);
