import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { isAbsolute } from "node:path";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), "Pass the absolute compiled Rust example path.");
const source = new URL("../../../infrastructure/platform-runtime/worker.ts", import.meta.url);
// worker.ts re-exports and uses the incumbent lease naming helpers. That module has no
// runtime imports, so the fixture links the real source instead of a stub.
const leaseSource = new URL("../../../infrastructure/platform-runtime/worker-lease.ts", import.meta.url);

const workerDependencies = {
  "@chase-sets/bounded-context-runtime": [
    "compactRuntimeSubscriptionLedgers",
    "createProjectionAwarePool",
    "cleanupRuntimeProjectionGenerations",
    "rebuildAllContextProjectionGroups",
    "rebuildContextProjectionGroup",
    "resetProjectionGroup",
    "retryProjectionBlockedStream",
    "resolveModuleProjectionGroups",
    "resolveModuleSubscriptions",
    "sortSubscriptionRunners",
  ],
  "@chase-sets/event-core/storage": ["ZERO_GLOBAL_POSITION"],
  "./control-plane": [
    "DEFAULT_PROJECTION_OPERATION_MAX_ATTEMPTS",
    "DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_BASE_MS",
    "DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_MAX_MS",
  ],
  "node:crypto": ["randomUUID"],
  "./runtime-lifecycle": ["attachRuntimeLifecycleRegistry"],
  "./host-runtime-selection": ["runtimeProfileMatches", "sourceRuntimeHostMatches"],
  "./worker-jobs": ["createDurableJobLaneRunners"],
};
const stripped = stripTypeScriptTypes(await readFile(source, "utf8"));
const strippedLease = stripTypeScriptTypes(await readFile(leaseSource, "utf8"));

async function incumbentTrace(trace) {
  let now = 0;
  let immediates = [];
  const clock = createContext({
    AbortController,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    performance: { now: () => now },
    // Drive each scheduling pass explicitly, without exercising timer timing.
    setImmediate: (fn) => immediates.push(fn),
    setTimeout: () => ({}),
    clearTimeout: () => {},
    setInterval: () => ({}),
    clearInterval: () => {},
  });
  const module = new SourceTextModule(stripped, { context: clock, identifier: source.href });
  const lease = new SourceTextModule(strippedLease, { context: clock, identifier: leaseSource.href });
  await lease.link((specifier) => {
    throw new Error(`Unexpected lease fixture import: ${specifier}`);
  });
  await module.link((specifier) => {
    if (specifier === "./worker-lease") return lease;
    assert.ok(Object.hasOwn(workerDependencies, specifier), `Unexpected scheduler fixture import: ${specifier}`);
    const names = workerDependencies[specifier];
    return new SyntheticModule(
      names,
      function () {
        for (const name of names) {
          this.setExport(name, () => {
            if (name === "randomUUID") return "fixture-holder-interval";
            throw new Error(`Scheduler fixture called out-of-scope dependency: ${name}`);
          });
        }
      },
      { context: clock },
    );
  });
  await module.evaluate();
  const { createWorkerRunnerLoop, createWorkerRunnerLeaseName } = module.namespace;

  const pending = new Map();
  const starts = [];
  const failed = [];
  let positive = [];
  let previousParks = [];
  const runners = trace.runners.map(({ name, reserved }, index) => ({
    name,
    kind: "projection-group",
    reservedCapacity: reserved,
    priority: () => {
      if (name === "unavailable") throw new Error("fixture priority unavailable");
      return positive.includes(index) ? "9007199254740993" : -1n;
    },
    // A successful zero-work projection releases the lease; keep periodic
    // renewal and productive continuations outside this selection proof.
    runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" }),
  }));
  const byLease = new Map(runners.map((runner, index) => [createWorkerRunnerLeaseName(runner), index]));
  const loop = createWorkerRunnerLoop({
    workerId: "fixture-worker",
    runners,
    controlPlane: {
      acquireLease: ({ leaseName, ownerId }) => {
        const index = byLease.get(leaseName);
        assert.notEqual(index, undefined);
        assert.ok(!pending.has(index));
        const receipt = Promise.withResolvers();
        starts.push(index);
        pending.set(index, { ...receipt, leaseName, ownerId, fencingToken: 1n });
        return receipt.promise;
      },
      recordRunnerStatus: async () => {},
      releaseLease: async () => {},
    },
    maxConcurrentRunners: trace.capacity,
    reservedRunnerSlots: trace.reservation,
    pollIntervalMs: trace.poll,
    failureBackoffBaseMs: trace.base,
    failureBackoffMaxMs: trace.max,
    leaseTtlMs: 10_000,
    leaseRenewIntervalMs: 1_000,
    onError: (error) => failed.push(error.message),
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const wake = { wakeIntentId: "fixture-wake", requiredPosition: 1n };
  const observations = [];
  try {
    for (const [stepNumber, step] of trace.steps.entries()) {
      now = step.now;
      positive = step.positive;
      for (const index of previousParks.filter((index) => !step.parked.includes(index))) {
        loop.completeProjectionWakeLeaseHandoff(runners[index].name, wake);
      }
      for (const index of step.parked.filter((index) => !previousParks.includes(index))) {
        loop.requestProjectionWakeLeaseHandoff(runners[index].name, wake, now + 10_000);
      }
      previousParks = step.parked;
      for (const { index, outcome } of step.finish) {
        const receipt = pending.get(index);
        assert.ok(receipt, "Incumbent trace expected a pending lease.");
        pending.delete(index);
        if (outcome === "failed") receipt.reject(new Error("fixture acquire failure"));
        else if (outcome === "lease-miss") receipt.resolve(null);
        else
          receipt.resolve({
            leaseName: receipt.leaseName,
            ownerId: receipt.ownerId,
            fencingToken: receipt.fencingToken,
          });
      }
      await flush();
      assert.equal(loop.status().activeRunnerCount, pending.size, "Completed runs must drain before the next tick.");
      if (stepNumber === 0) loop.start();
      else {
        loop.nudge();
        const callbacks = immediates.splice(0);
        assert.equal(callbacks.length, 1, "Expected exactly one incumbent scheduling pass.");
        callbacks[0]();
      }
      await flush();
      const status = loop.status();
      observations.push({
        starts: starts.splice(0),
        active: status.activeRunnerCount,
        reserved: status.activeReservedSlotCount,
      });
    }
    assert.deepEqual(
      failed,
      trace.steps.flatMap(({ finish }) =>
        finish.filter(({ outcome }) => outcome === "failed").map(() => "fixture acquire failure"),
      ),
    );
    return observations;
  } finally {
    const stopped = loop.stop();
    for (const receipt of pending.values()) receipt.resolve(null);
    immediates = [];
    await stopped;
  }
}

const named = (name, reserved = false) => ({ name, reserved });
const step = (now, positive = [], parked = [], finish = []) => ({
  now,
  positive,
  parked,
  finish: finish.map(([index, outcome = "completed"]) => ({ index, outcome })),
});
const cases = [
  {
    label: "reserved slots fill first, and reserved overflow competes for shared capacity",
    runners: [named("bulk"), named("hot", true), named("standard"), named("overflow", true)],
    capacity: 3,
    reservation: 1,
    poll: 100,
    steps: [
      step(0, [0, 1, 3], [0]),
      step(1, [0, 1, 3]),
      step(2, [0, 1, 3], [], [[1], [2]]),
      step(3, [3], [], [[0], [1], [3]]),
    ],
    expected: [[1, 3, 2], [], [1, 0], [3, 1, 2]],
  },
  {
    label: "clamped reservation, greater-than-safe-integer priority, fallback and cursor wrap",
    runners: [named("unavailable", true), named("hot", true), named("shared")],
    capacity: 1,
    reservation: 99,
    poll: 100,
    steps: [
      step(0, [1, 2]),
      step(1, [1, 2], [], [[1]]),
      step(2, [], [], [[2]]),
      step(3, [], [], [[0]]),
      step(4, [], [], [[1]]),
    ],
    expected: [[1], [2], [0], [1], [2]],
  },
  {
    label: "a miss preserves failure count, ceiling applies, success resets backoff",
    runners: [named("projection")],
    capacity: 1,
    reservation: 0,
    poll: 4,
    max: 55,
    steps: [
      step(0),
      step(1, [], [], [[0, "failed"]]),
      step(20),
      step(21),
      step(22, [], [], [[0, "lease-miss"]]),
      step(23, [], [], [[0, "failed"]]),
      step(62),
      step(63),
      step(64, [], [], [[0, "failed"]]),
      step(118),
      step(119),
      step(120, [], [], [[0]]),
      step(121, [], [], [[0, "failed"]]),
      step(140),
      step(141),
    ],
    expected: [[0], [], [], [0], [0], [], [], [0], [], [], [0], [0], [], [], [0]],
  },
  {
    label: "zero configured backoff does not block a retry in the same clock tick",
    runners: [named("projection", true)],
    capacity: 1,
    reservation: 1,
    poll: 100,
    base: 0,
    steps: [step(0), step(0, [], [], [[0, "failed"]]), step(0, [], [], [[0, "failed"]])],
    expected: [[0], [0], [0]],
  },
];

let count = 0;
for (const trace of cases) {
  const incumbent = await incumbentTrace(trace);
  assert.deepEqual(
    incumbent.map(({ starts }) => starts),
    trace.expected,
    trace.label,
  );
  const native = JSON.parse(
    execFileSync(executable, [], {
      input: JSON.stringify(trace),
      env: {},
      encoding: "utf8",
      timeout: 5_000,
    }),
  );
  assert.deepEqual(native, incumbent, trace.label);
  count += incumbent.length;
}
console.log(`Worker runner scheduling: ${count} ticks across ${cases.length} real incumbent/Rust traces matched.`);
