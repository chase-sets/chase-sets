import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { createEventConsumerAdmission } from "@chase-sets/platform-runtime/worker-event-capability";

const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), "Pass the absolute compiled Rust example path.");

const legacy = ["legacy.event"];
const capable = [...legacy, "new.event"];
const snapshotMs = Date.UTC(2026, 9, 14, 12);
const quiescedMs = snapshotMs - 600_000;
const worker = (workerId, startedMs, heartbeatMs, consumedEventTypes) => ({
  workerId,
  startedMs,
  heartbeatMs,
  metadata: consumedEventTypes === undefined ? {} : { consumedEventTypes },
});
const fresh = (consumed = capable) => worker("fresh", snapshotMs - 120_000, snapshotMs - 30_000, consumed);
const retired = (id) => worker(id, quiescedMs - 120_000, quiescedMs - 1, legacy);
const snapshot = (workers, leaseOwnerIds = [], cutover = quiescedMs) => ({
  snapshotMs,
  quiescedMs: cutover,
  workers,
  leaseOwnerIds,
});
const failure = { readError: true };
const cases = [
  { label: "closed switch does not read", open: false, observations: [failure] },
  { label: "missing control plane stays closed", hasStore: false, observations: [failure] },
  { label: "unavailable observation propagates the read error", observations: [failure] },
  { label: "missing snapshot row is a read error", observations: [{ missingRow: true }] },
  { label: "unreadable lease aggregate is a read error", observations: [snapshot([fresh()], {})] },
  { label: "no recorded quiesce", observations: [snapshot([fresh()], [], null)] },
  {
    label: "capable, then rollback reports an old worker, then recovery",
    observations: [
      snapshot([retired("retired"), fresh()]),
      snapshot([fresh(), worker("returned", snapshotMs - 1000, snapshotMs - 1, legacy)]),
      snapshot([fresh(), worker("unrelated", snapshotMs - 1000, snapshotMs - 1, [])]),
    ],
  },
  {
    label: "lease holders win before incapable workers, keep order and deduplicate",
    observations: [snapshot([fresh(legacy), retired("older"), retired("other")], ["other", "fresh", "older", "other"])],
  },
  {
    label: "stale or unreadable heartbeat is not retirement",
    observations: [
      snapshot([
        fresh(),
        worker("stale", snapshotMs - 10, snapshotMs - 900_000, legacy),
        worker("bad-time", quiescedMs - 1, "unreadable", legacy),
      ]),
    ],
  },
  {
    label: "strict quiesce timestamp boundary",
    observations: [
      snapshot([fresh(), worker("started-at-quiesce", quiescedMs, quiescedMs - 1, legacy)]),
      snapshot([fresh(), worker("beat-at-quiesce", quiescedMs - 1, quiescedMs, legacy)]),
    ],
  },
  {
    label: "legacy and malformed metadata block, unrelated and mixed arrays do not",
    observations: [
      snapshot([
        fresh([3, ...capable, null]),
        worker("unrelated", snapshotMs - 2000, snapshotMs - 1, ["unrelated"]),
        worker("missing", snapshotMs - 2000, snapshotMs - 1),
        worker("invalid", snapshotMs - 2000, snapshotMs - 1, "new.event"),
      ]),
    ],
  },
  {
    label: "freshness is inclusive at one minute",
    observations: [60_000, 60_001, -1].map((age) =>
      snapshot([worker("worker", quiescedMs + 1, snapshotMs - age, capable)]),
    ),
  },
  {
    label: "Postgres JSON timestamps use millisecond precision and respect UTC offsets",
    observations: ["2026-10-14T17:29:00.000999+05:30", "2026-10-14T17:28:59.999999+05:30"].map((heartbeat) =>
      snapshot([worker("with-offset", quiescedMs + 1, heartbeat, capable)]),
    ),
  },
  { label: "no active anchor worker", observations: [snapshot([fresh(["new.event"]), retired("retired")])] },
];
function rawObservation({ workers, ...rest }) {
  const timestamp = (value) => (typeof value === "number" ? new Date(value).toISOString() : value);
  return {
    ...rest,
    workers: workers?.map(({ workerId, startedMs, heartbeatMs, metadata }) => ({
      worker_id: workerId,
      started_at: timestamp(startedMs),
      heartbeat_at: timestamp(heartbeatMs),
      metadata,
    })),
  };
}
const run = (input) =>
  JSON.parse(execFileSync(executable, [], { input: JSON.stringify(input), env: {}, encoding: "utf8", timeout: 5_000 }));

let checks = 0;
for (const { label, open = true, hasStore = true, observations } of cases) {
  let observation;
  const queries = [];
  const db = {
    async query(statement, params) {
      queries.push({ statement: statement.trim().replace(/\s+/g, " "), params });
      assert.match(statement, /FROM platform_worker_quiesces/);
      assert.deepEqual(params, ["platform-worker", '["legacy.event","new.event"]']);
      if (observation.readError) throw new Error("fixture control-plane read failed");
      if (observation.missingRow) return { rows: [] };
      const { snapshotMs, quiescedMs, workers, leaseOwnerIds } = observation;
      return {
        rows: [
          {
            snapshot_at: new Date(snapshotMs),
            quiesced_at: quiescedMs === null ? null : new Date(quiescedMs),
            workers,
            lease_owner_ids: leaseOwnerIds,
          },
        ],
      };
    },
  };
  const incumbent = createEventConsumerAdmission({
    open,
    db: hasStore ? db : undefined,
    requirement: { anchorEventType: legacy[0], requiredEventTypes: ["new.event"] },
  });
  const decisions = [];
  const raw = observations.map(rawObservation);
  for (observation of raw) {
    decisions.push(
      await incumbent.check().catch((error) => {
        assert.ok(
          [
            "fixture control-plane read failed",
            "Worker quiesce cohort query did not return its snapshot row.",
            "Worker quiesce cohort query returned unreadable lease owners.",
          ].includes(error.message),
        );
        return { error: error.message };
      }),
    );
    checks++;
  }
  assert.equal(queries.length, open && hasStore ? observations.length : 0, label);
  assert.deepEqual(run({ open, hasStore, observations: raw }), { decisions, queries }, label);
}
const clean = rawObservation(snapshot([fresh()]));
const malformed = [
  { ...clean, workers: {} },
  { ...clean, workers: [...clean.workers, { metadata: {} }] },
  { ...clean, leaseOwnerIds: [null] },
];
const refused = run({ open: true, hasStore: true, observations: malformed });
assert.deepEqual(refused.decisions, [
  { error: "Worker quiesce cohort query returned unreadable workers." },
  { error: "Worker quiesce cohort query returned unreadable workers." },
  { error: "Worker quiesce cohort query returned unreadable lease owners." },
]);
assert.equal(refused.queries.length, malformed.length);
console.log(
  `Worker event admission: ${checks} incumbent/Rust decisions and queries matched; ${malformed.length} malformed snapshots failed closed.`,
);
