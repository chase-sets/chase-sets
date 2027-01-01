import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import {
  assertRunnerCapacity,
  assertRunnerLaneIsolation,
  summarizeRunnerCapacity,
} from "@chase-sets/platform-runtime/worker-capacity";

const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), "Pass the absolute compiled Rust example path.");

const wake = (maxConcurrentRunners, reservedRunnerSlots, reservedRunnerCount, sharedRunnerCount = 2) => ({
  name: "wakes",
  runnerCount: reservedRunnerCount + sharedRunnerCount,
  maxConcurrentRunners,
  reservedRunnerSlots,
  reservedRunnerCount,
  sharedRunnerCount,
});
const normal = ["projections", "operations", "jobs", "inventory-jobs", "outbound-jobs", "dispatch", "scheduled"].map(
  (name) => ({
    ...wake(1, 0, 0, 1),
    name,
  }),
);
const fleet = [...normal, wake(3, 1, 1)];
const controls = [
  { name: "the full topology just fits", budget: 10, groups: fleet },
  { name: "operations contributes to over-capacity refusal", budget: 9, groups: fleet },
  { name: "explicit local pool override", budget: 9, groups: fleet, allow: true },
  { name: "no reserved runners", budget: 2, groups: [wake(2, 1, 0)] },
  { name: "no reserved slots", budget: 2, groups: [wake(2, 0, 1)] },
  { name: "more slots than reserved runners", budget: 3, groups: [wake(3, 2, 1)] },
  { name: "prevents shared work from blocking the hot lane", budget: 2, groups: [wake(1, 1, 1)] },
  { name: "pool override does not bypass lane isolation", budget: 0, groups: [wake(1, 1, 1)], allow: true },
  { name: "pure reserved lane needs no shared slot", budget: 1, groups: [wake(1, 1, 1, 0)] },
  { name: "capacity rejection wins before lane rejection", budget: 0, groups: [wake(1, 1, 1)] },
];
const fields = (group) => [
  group.runnerCount,
  group.maxConcurrentRunners,
  group.reservedRunnerSlots,
  group.reservedRunnerCount,
  group.sharedRunnerCount,
];
const runRust = (budget, allow, outcome, groups) =>
  execFileSync(
    executable,
    [String(budget), String(allow), outcome, ...groups.map((group) => [group.name, ...fields(group)].join(":"))],
    { env: {}, encoding: "utf8", timeout: 5_000 },
  )
    .trimEnd()
    .split(/\r?\n/);
const capacityTrace = (summary) => [
  [
    "capacity",
    summary.databasePoolMax,
    summary.configuredRunnerConcurrency,
    summary.reservedRunnerSlots,
    summary.overPoolCapacity,
  ].join(":"),
  ...Object.entries(summary.runnerGroups).map(([name, group]) => ["group", name, ...fields(group)].join(":")),
];

for (const { name, budget, allow = false, groups } of controls) {
  const input = { workerName: "Platform worker", allowOverPoolCapacity: allow };
  const incumbent = summarizeRunnerCapacity(budget, groups);
  let expected;
  try {
    assertRunnerCapacity(incumbent, input);
    assertRunnerLaneIsolation(incumbent, input);
    expected = [...capacityTrace(incumbent), "heartbeat:1", "start", "ready"];
  } catch (error) {
    expected = [`refused:${error.message}`];
  }
  assert.deepEqual(runRust(budget, allow, "ok", groups), expected, name);
}

const summary = capacityTrace(summarizeRunnerCapacity(10, fleet));
assert.deepEqual(runRust(10, false, "retry", fleet), [
  ...summary,
  "heartbeat:1",
  "sleep:5",
  "heartbeat:2",
  "start",
  "ready",
]);
assert.deepEqual(runRust(10, false, "refuse", fleet), [
  ...summary,
  "heartbeat:1",
  "sleep:5",
  "heartbeat:2",
  "refused:last failure",
]);
assert.deepEqual(runRust(9, false, "ok", [normal[0], normal[0]]), [
  "refused:Platform worker has duplicate runner group 'projections'.",
]);

console.log(
  `Worker startup admission: ${controls.length} incumbent capacity comparisons and 3 supplemental controls passed.`,
);
