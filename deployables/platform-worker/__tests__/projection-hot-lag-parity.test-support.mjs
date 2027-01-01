import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { attributeProjectionHotLag } from "@chase-sets/platform-runtime/projection-hot-lag-evidence";

const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), "Pass the absolute compiled Rust example path.");

const hot = (fields) => ({ priorityLane: "hot", origin: "api-wait", state: "queued", intentCount: 2, ...fields });
const loop = (name, fields) => ({ name, activeRunnerCount: 2, maxConcurrentRunners: 2, ...fields });
const hotEnabled = { schedulerEnabled: true, laneRunnerCounts: { hot: 1 }, hotLaneReservedRunnerSlots: 1 };
const poolAvailable = {
  totalClients: 7,
  activeClients: 3,
  idleClients: 4,
  waitingClients: 0,
  waitingPoolCount: 0,
  saturatedPoolCount: 0,
};

let tooDeep = { state: "degraded", blockedStreamCount: 1 };
for (let depth = 0; depth < 8; depth++) tooDeep = { child: tooDeep };

const cases = [
  ["missing counters and unknown worker state", "no-hot-lag-evidence", { workers: [{ id: "unknown" }] }],
  [
    "stale workers outrank DB and projection pressure",
    "worker-absent-or-stale",
    { workers: [{ workerState: "stale" }, { worker_state: "expired" }], databasePoolPressure: { waitingClients: 2 } },
    { projectionStatus: { state: "degraded" } },
  ],
  [
    "a single pool flag outranks repairs and preserves final loop values in first-seen order",
    "database-pool-pressure",
    {
      databasePoolPressure: {
        counterAvailability: {
          status: "partial",
          unavailableReason: "fixture-no-provider",
          unavailableCounters: [3, "totalClients"],
        },
        pools: [{ waiting: true }],
      },
      loops: [loop("jobs", { activeRunnerCount: 0 }), loop("dispatch"), loop("jobs"), loop("projections")],
      capacity: { configuredRunnerConcurrency: 7, databasePoolMax: 6, overPoolCapacity: true },
    },
    { projectionStatus: { blockedStreamCount: 3, poisonEventCount: 1 } },
  ],
  [
    "count qualifying objects in both snapshots, once per field family, before contention",
    "projection-repair-needed",
    { groups: [{ blocked_stream_count: 2 }], runners: [{ lastError: "projection-group-lease-busy detail" }] },
    {
      projectionStatus: [
        {
          groups: {
            repair: { blockedStreamCount: 1, blocked_stream_count: 3, poison_event_count: 1, state: "degraded" },
          },
        },
      ],
    },
  ],
  ["do not attribute deeply nested unrelated objects", "no-hot-lag-evidence", {}, { projectionStatus: tooDeep }],
  [
    "sum deferred outcomes and matching errors without exposing text or counting background failures",
    "projection-group-lease-contention",
    {
      runners: [
        { last_error: "projection-group-lease-busy private-fixture-marker" },
        { last_error: "", lastError: "projection-group-lease-busy ignored" },
      ],
      projectionWakeIntentBreakdown: [
        hot({ state: "failed", intentCount: 1 }),
        hot({ priorityLane: "background", state: "failed", intentCount: 500 }),
      ],
    },
    {
      wakeOutcomes: [
        { reason: "deferred" },
        { outcome: "projection-group-lease-busy", count: 4 },
        { outcome: "ignored", count: 10 },
      ],
    },
  ],
  [
    "queued hot work without configured capacity and the timestamp fallback",
    "hot-lane-queueing",
    {
      projectionWakeIntents: { queuedCount: 30, failedCount: 2 },
      projectionWakeIntentBreakdown: [
        hot({ oldestCreatedAt: "2026-12-01T12:00:09.999Z" }),
        hot({ origin: "event", oldestCreatedAt: "2026-12-01T06:00:03.000-06:00" }),
        hot({ priorityLane: "background", oldestCreatedAt: "2026-09-01T00:00:00.000Z" }),
      ],
    },
  ],
  [
    "the live worker passes a Date, which the incumbent does not interpret as an age",
    "hot-lane-queueing",
    { projectionWakeIntentBreakdown: [hot({ oldestCreatedAt: new Date("2026-12-01T12:00:03.000Z") })] },
    { timestampSource: "live-worker" },
  ],
  [
    "occupied slot outranks background pressure; explicit age wins over older timestamp",
    "hot-lane-queueing",
    {
      projectionWakeControls: hotEnabled,
      projectionWakeIntentBreakdown: [
        hot({ oldestAgeMs: 9 }),
        hot({ oldestAgeMs: 17 }),
        hot({ oldestCreatedAt: "2026-12-01T12:00:00.000Z" }),
      ],
      loops: [
        loop("wakes", { activeReservedSlotCount: 0, reservedRunnerSlots: 1 }),
        loop("inventory-jobs"),
        loop("wakes", { activeReservedSlotCount: 1, reservedRunnerSlots: 1, leaseMissCount: 4 }),
      ],
    },
  ],
  [
    "background saturation attributes a hot queue when the reserved slot isn't busy",
    "background-work-pressure",
    { projectionWakeControls: hotEnabled, projectionWakeIntentBreakdown: [hot()], loops: [loop("scheduled")] },
  ],
  ["background saturation alone needs more evidence", "background-work-pressure", { loops: [loop("inventory-jobs")] }],
  ["the listing senders are background work", "background-work-pressure", { loops: [loop("outbound-jobs")] }],
  [
    "missing pool counters explain low-confidence queueing; future age clamps to zero",
    "hot-lane-queueing",
    {
      databasePoolPressure: { activeClients: 1, waitingClients: "2" },
      projectionWakeControls: hotEnabled,
      projectionWakeIntentBreakdown: [hot({ oldestCreatedAt: "2026-12-01T12:00:20.000Z" })],
    },
  ],
  [
    "available counters omit the unknown-pressure reason; invalid optional timestamp is absent",
    "hot-lane-queueing",
    {
      databasePoolPressure: poolAvailable,
      projectionWakeControls: hotEnabled,
      projectionWakeIntentBreakdown: [hot({ oldestCreatedAt: "invalid time" })],
      loops: [loop("dispatch", { maxConcurrentRunners: 0 })],
    },
  ],
];

for (const [label, cause, workerStatus, options] of cases) {
  const input = {
    checkedAt: "2026-12-01T12:00:10.000Z",
    timestampSource: "serialized-snapshot",
    workerStatus,
    ...options,
  };
  const incumbent = attributeProjectionHotLag(input);
  const native = JSON.parse(
    execFileSync(executable, [], {
      input: JSON.stringify(input),
      env: {},
      encoding: "utf8",
      timeout: 5_000,
    }),
  );
  assert.equal(incumbent.attribution.primaryCause, cause, label);
  assert.deepEqual(native, incumbent, label);
  if (input.timestampSource === "live-worker") {
    assert.equal(native.signals.hotLane.oldestHotQueuedAgeMs, null, label);
  }
  assert.ok(!JSON.stringify(native).includes("private-fixture-marker"), label);
}

console.log(`Projection hot-lag evidence: ${cases.length} complete incumbent/Rust JSON comparisons matched.`);
