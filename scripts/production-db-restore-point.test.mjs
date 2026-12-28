import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS,
  buildPreMigrateStateFingerprint,
  buildRestorePointName,
  createProductionDbRestorePoint as createRestorePoint,
  parseDoctlDatabaseSummaryOutput,
  parseDoctlForkOutput,
  parseProductionDbRestorePointArgs,
} from "./production-db-restore-point.mjs";

const baseStateKeyInput = `production-marker:${"f".repeat(40)}`;
const basePreMigrateStateKey = `${baseStateKeyInput}/helm-revision:1576`;
const basePreMigrateStateFingerprint = buildPreMigrateStateFingerprint(basePreMigrateStateKey);
const baseRestorePointName = `cs-prod-rp-${basePreMigrateStateFingerprint}-12345-2`;
const baseOptions = {
  sourceClusterId: "db-prod-1",
  releaseCommit: "a".repeat(40),
  preMigrateStateKey: baseStateKeyInput,
  workflowRunId: "12345",
  workflowRunAttempt: "2",
  releaseMode: "normal",
  bypass: false,
  doctlPath: "doctl",
  checkedAt: "2026-06-28T09:30:00.000Z",
};
const noRestorePointForks = JSON.stringify([
  {
    id: "db-prod-1",
    name: "chase-sets-production-postgres",
    status: "online",
    createdAt: "2026-01-01T00:00:00Z",
  },
]);

// Answers the Helm read behind every state key, so a test sees only its own doctl calls.
function createProductionDbRestorePoint(options, dependencies) {
  const doctl = typeof dependencies === "function" ? dependencies : dependencies.execFile;
  const execFile = async (command, ...rest) =>
    command === "helm" ? { stdout: '[{"revision":1576}]' } : doctl(command, ...rest);
  return createRestorePoint(options, typeof dependencies === "function" ? execFile : { ...dependencies, execFile });
}

describe("production database restore point", () => {
  it("creates a DigitalOcean database fork restore point", async () => {
    const calls = [];
    const result = await createProductionDbRestorePoint(baseOptions, {
      now: () => Date.parse("2026-06-28T09:30:00.000Z"),
      execFile: async (command, args) => {
        calls.push({ command, args });
        if (args[1] === "fork") {
          return { stdout: "" };
        }
        if (args[1] === "list" && args.includes("--output")) {
          return { stdout: noRestorePointForks };
        }
        if (args[1] === "list") {
          return {
            stdout: `db-fork-1\t${baseRestorePointName}\tcreating\t2026-06-28T09:30:01Z\n`,
          };
        }
        if (args[1] === "get") {
          return {
            stdout: `db-fork-1\t${baseRestorePointName}\tonline\t2026-06-28T09:31:00Z\n`,
          };
        }
        throw new Error(`Unexpected doctl call: ${args.join(" ")}`);
      },
    });

    expect(result.passesRestorePointGate).toBe(true);
    expect(calls).toEqual([
      {
        command: "doctl",
        args: ["databases", "list", "--output", "json"],
      },
      {
        command: "doctl",
        args: ["databases", "list", "--output", "json"],
      },
      {
        command: "doctl",
        args: ["databases", "fork", baseRestorePointName, "--restore-from-cluster-id", "db-prod-1"],
      },
      {
        command: "doctl",
        args: ["databases", "list", "--format", "ID,Name,Status,Created", "--no-header"],
      },
      {
        command: "doctl",
        args: ["databases", "get", "db-fork-1", "--format", "ID,Name,Status,Created", "--no-header"],
      },
    ]);
    expect(result.record).toMatchObject({
      schemaVersion: "production-db-restore-point/v1",
      sourceClusterId: "db-prod-1",
      restorePoint: {
        type: "digitalocean-database-fork",
        clusterId: "db-fork-1",
        name: baseRestorePointName,
        status: "online",
        createdAt: "2026-06-28T09:31:00Z",
      },
      preMigrateState: {
        key: basePreMigrateStateKey,
        fingerprint: basePreMigrateStateFingerprint,
      },
      restorePointReuse: {
        status: "none",
        reused: false,
      },
      result: "success",
    });
  });

  it("reuses a healthy fresh fork for the same pre-migrate production state", async () => {
    const calls = [];
    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        workflowRunId: "12346",
        checkedAt: "2026-06-28T11:30:00.000Z",
      },
      async (command, args) => {
        calls.push({ command, args });
        return {
          stdout: JSON.stringify([
            {
              id: "db-reused-restore",
              name: `cs-prod-rp-${basePreMigrateStateFingerprint}-12345-2`,
              status: "online",
              createdAt: "2026-06-28T09:31:00Z",
            },
            {
              id: "db-unhealthy-restore",
              name: `cs-prod-rp-${basePreMigrateStateFingerprint}-12340-1`,
              status: "forking",
              createdAt: "2026-06-28T11:15:00Z",
            },
          ]),
        };
      },
    );

    expect(result.passesRestorePointGate).toBe(true);
    expect(calls).toEqual([{ command: "doctl", args: ["databases", "list", "--output", "json"] }]);
    expect(result.record).toMatchObject({
      result: "success",
      preMigrateState: {
        key: basePreMigrateStateKey,
        fingerprint: basePreMigrateStateFingerprint,
      },
      restorePoint: {
        clusterId: "db-reused-restore",
        name: `cs-prod-rp-${basePreMigrateStateFingerprint}-12345-2`,
        status: "online",
      },
      restorePointReuse: {
        status: "reused",
        reused: true,
        reusedClusterId: "db-reused-restore",
        freshnessHours: 2,
      },
    });
  });

  describe("keyed to the production marker and the Helm revision", () => {
    const markerCommit = "f".repeat(40);
    const markerOptions = {
      ...baseOptions,
      preMigrateStateKey: "",
      productionMarkerCommit: markerCommit,
      helmRelease: "chase-sets-platform",
      helmNamespace: "chase-sets-platform",
    };
    const history = (...entries) => entries.map(([revision, status]) => ({ revision, status }));
    const unusableHistory = "Helm returned no usable production release history";
    const keyAt = (revision) => `production-marker:${markerCommit}/helm-revision:${revision}`;

    // One provider and one Helm release shared by consecutive runs, as in production.
    function production(helmHistory) {
      const state = { history: helmHistory, forks: [], calls: [] };
      const run = (runId, checkedAt, overrides = {}) =>
        createRestorePoint(
          { ...markerOptions, workflowRunId: runId, checkedAt, ...overrides },
          {
            now: () => Date.parse(checkedAt),
            execFile: async (command, args) => {
              state.calls.push([command, ...args]);
              if (command === "helm") {
                if (state.history instanceof Error) throw state.history;
                return {
                  stdout: typeof state.history === "string" ? state.history : JSON.stringify(state.history),
                };
              }
              if (args[1] === "fork") {
                state.forks.push({ id: `db-${runId}`, name: args[2], status: "online", createdAt: checkedAt });
                return { stdout: "" };
              }
              if (args[1] === "list" && args.includes("--output")) {
                return { stdout: JSON.stringify(state.forks) };
              }
              if (args[1] === "list") {
                return {
                  stdout: state.forks.map((f) => [f.id, f.name, f.status, f.createdAt].join("\t")).join("\n"),
                };
              }
              throw new Error(`Unexpected call: ${command} ${args.join(" ")}`);
            },
          },
        );
      return { state, run };
    }

    it("takes a new fork after a release that reached Helm failed and was rolled back", async () => {
      const { state, run } = production(history([1575, "superseded"], [1576, "deployed"]));
      const first = await run("100", "2026-06-28T09:30:00.000Z");
      expect(first.record.preMigrateState.key).toBe(keyAt(1576));

      // Revision 1577 ran the migration hook and failed; 1578 restored the workloads. The marker did not move.
      state.history = history([1576, "superseded"], [1577, "failed"], [1578, "deployed"]);
      const second = await run("101", "2026-06-28T10:30:00.000Z");

      expect(second.passesRestorePointGate).toBe(true);
      expect(second.record.preMigrateState.key).toBe(keyAt(1578));
      expect(second.record.restorePointReuse).toMatchObject({ status: "none", reused: false });
      expect(second.record.restorePoint.clusterId).toBe("db-101");
      expect(state.forks.map((fork) => fork.id)).toEqual(["db-100", "db-101"]);
    });

    it("takes a new fork while an interrupted upgrade is still pending", async () => {
      const { state, run } = production(history([1576, "deployed"]));
      await run("100", "2026-06-28T09:30:00.000Z");
      state.history = history([1576, "deployed"], [1577, "pending-upgrade"]);
      const second = await run("101", "2026-06-28T10:30:00.000Z");
      expect(second.record.restorePoint.clusterId).toBe("db-101");
    });

    it("still reuses the fork after a release that failed before Helm", async () => {
      const { state, run } = production(history([1576, "deployed"]));
      await run("100", "2026-06-28T09:30:00.000Z");
      const second = await run("101", "2026-06-28T10:30:00.000Z");
      expect(second.record.restorePointReuse).toMatchObject({ reused: true, reusedClusterId: "db-100" });
      expect(state.forks).toHaveLength(1);
      expect(state.calls.find(([command]) => command === "helm")).toEqual([
        "helm",
        "history",
        "chase-sets-platform",
        "--namespace",
        "chase-sets-platform",
        "--output",
        "json",
      ]);
    });

    it.each([
      ["reuses a fork that is two hours old", "2026-06-28T11:30:00.000Z", "db-100"],
      ["takes a new fork once the last one is older than two hours", "2026-06-28T11:30:01.000Z", "db-101"],
    ])("%s", async (_case, checkedAt, expected) => {
      const { run } = production(history([1576, "deployed"]));
      await run("100", "2026-06-28T09:30:00.000Z");
      const second = await run("101", checkedAt);
      expect(second.record.restorePoint.clusterId).toBe(expected);
    });

    it.each([3, -1, Number.NaN])("refuses a reuse limit of %s hours", async (reuseFreshnessHours) => {
      const { state, run } = production(history([1576, "deployed"]));
      const result = await run("100", "2026-06-28T09:30:00.000Z", { reuseFreshnessHours });
      expect(result.passesRestorePointGate).toBe(false);
      expect(result.record.errors).toEqual([
        "PRODUCTION_DB_RESTORE_POINT_REUSE_FRESHNESS_HOURS must be from 0 to 2, so that cleanup cannot delete a fork its release still needs.",
      ]);
      expect(state.calls.filter(([command]) => command === "doctl")).toEqual([]);
    });

    it.each([
      [
        "the command fails",
        Object.assign(new Error("token=do-not-print"), { code: 1, stderr: "do-not-print", stdout: "do-not-print" }),
        "Production Helm history could not be read (helm exit code 1)",
      ],
      [
        "the command times out",
        Object.assign(new Error("do-not-print"), { code: null, killed: true, signal: "SIGTERM" }),
        "Production Helm history could not be read (helm signal SIGTERM)",
      ],
      ["the output is not JSON", "do-not-print", unusableHistory],
      ["the history is empty", "[]", unusableHistory],
      ["a revision is not a positive integer", '[{"revision":1576},{"revision":"1577"}]', unusableHistory],
    ])("refuses a required fork when %s", async (_case, helmHistory, problem) => {
      const { state, run } = production(helmHistory);
      const result = await run("100", "2026-06-28T09:30:00.000Z");
      expect(result.passesRestorePointGate).toBe(false);
      // The only error: a second one asking for a state key would lead an operator to switch the revision check off.
      expect(result.record.errors).toEqual([`${problem}, so the pre-migrate state is unknown.`]);
      expect(JSON.stringify(result.record)).not.toContain("do-not-print");
      expect(state.calls.filter(([command]) => command === "doctl")).toEqual([]);
    });

    it.each([
      ["a PITR release", { skip: true, skipReason: "pitr" }, "skipped"],
      ["an emergency bypass", { bypass: true, releaseMode: "emergency", emergencyReference: "incident" }, "bypassed"],
    ])("does not block %s on an unreadable Helm history", async (_case, overrides, expected) => {
      const { run } = production(new Error("unreachable"));
      const result = await run("100", "2026-06-28T09:30:00.000Z", overrides);
      expect(result.passesRestorePointGate).toBe(true);
      expect(result.record).toMatchObject({ result: expected, preMigrateState: { key: null, fingerprint: null } });
    });

    it("adds the Helm revision to a fixed state key, so a failed release still ends reuse", async () => {
      const fixed = { preMigrateStateKey: "operator-key" };
      const { state, run } = production(history([1576, "deployed"]));
      const first = await run("100", "2026-06-28T09:30:00.000Z", fixed);
      expect(first.record.preMigrateState.key).toBe("operator-key/helm-revision:1576");
      const rerun = await run("101", "2026-06-28T10:00:00.000Z", fixed);
      expect(rerun.record.restorePoint.clusterId).toBe("db-100");

      state.history = history([1576, "superseded"], [1577, "failed"], [1578, "deployed"]);
      const next = await run("102", "2026-06-28T10:30:00.000Z", fixed);
      expect(next.record.preMigrateState.key).toBe("operator-key/helm-revision:1578");
      expect(next.record.restorePoint.clusterId).toBe("db-102");
    });

    it("refuses a required fork with a fixed state key when Helm cannot be read", async () => {
      const { state, run } = production(new Error("unreachable"));
      const result = await run("100", "2026-06-28T09:30:00.000Z", { preMigrateStateKey: "operator-key" });
      expect(result.passesRestorePointGate).toBe(false);
      expect(result.record.preMigrateState.key).toBeNull();
      expect(state.calls.filter(([command]) => command === "doctl")).toEqual([]);
    });
  });

  it("fails closed when required deployment context is missing", async () => {
    const result = await createProductionDbRestorePoint(
      { ...baseOptions, sourceClusterId: "", releaseCommit: "main" },
      async () => {
        throw new Error("doctl should not be called");
      },
    );

    expect(result.passesRestorePointGate).toBe(false);
    expect(result.record.result).toBe("failure");
    expect(result.record.errors).toEqual([
      "RELEASE_COMMIT must be a 40-character Git commit SHA.",
      "PRODUCTION_DATABASE_CLUSTER_ID is required.",
    ]);
  });

  it("fails closed when a required restore point is not keyed to pre-migrate state", async () => {
    const result = await createProductionDbRestorePoint({ ...baseOptions, preMigrateStateKey: "" }, async () => {
      throw new Error("doctl should not be called");
    });

    expect(result.passesRestorePointGate).toBe(false);
    expect(result.record.errors).toContain(
      "The production marker did not resolve and PRODUCTION_DB_RESTORE_POINT_PRE_MIGRATE_STATE_KEY is not set.",
    );
  });

  it("records doctl fork failure diagnostics while keeping the gate closed", async () => {
    const failure = new Error("Command failed: doctl databases fork");
    failure.code = 2;
    failure.stderr = "Error: database fork quota exceeded\n";
    failure.stdout = '{"id":""}';

    let nowMs = 0;
    const result = await createProductionDbRestorePoint(baseOptions, {
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      execFile: async (_command, args) => {
        if (args[1] === "list") {
          return { stdout: noRestorePointForks };
        }
        throw failure;
      },
    });

    expect(result.passesRestorePointGate).toBe(false);
    expect(result.record.restorePoint).toMatchObject({
      name: baseRestorePointName,
      status: "create-failed",
    });
    expect(result.record.errors).toEqual([
      "doctl database fork failed before a restore-point cluster id was returned.",
      "exit code: 2",
      "stderr: Error: database fork quota exceeded",
      'stdout: {"id":""}',
      "Run the Platform Production Restore Point Cleanup workflow or dry-run/apply scripts before retrying production deploy; the cleanup helper keeps the default 6-hour guard unless an operator explicitly overrides it.",
    ]);
    expect(result.record.failure).toMatchObject({ type: "restore-point-quota-limit" });
    expect(result.record.remediation.workflow).toBe(".github/workflows/platform-production-restore-point-cleanup.yml");
  });

  describe("when an earlier release made two requests", () => {
    const firstName = `cs-prod-rp-${basePreMigrateStateFingerprint}-12344-1`;
    const first = { id: "db-first", name: firstName, status: "online", createdAt: "2026-06-28T08:05:00Z" };
    const second = { id: "db-second", name: `${firstName}-r2`, status: "online", createdAt: "2026-06-28T08:00:00Z" };

    async function restorePointWith(listed) {
      const clusters = [...JSON.parse(noRestorePointForks), ...listed];
      const result = await createProductionDbRestorePoint(baseOptions, async (_command, args) => {
        if (args[1] === "fork") {
          clusters.push({ id: "db-new", name: args[2], status: "online", createdAt: baseOptions.checkedAt });
          return { stdout: "" };
        }
        if (args[1] === "list") {
          return { stdout: JSON.stringify(clusters) };
        }
        throw new Error(`Unexpected doctl call: ${args.join(" ")}`);
      });
      expect(result.passesRestorePointGate).toBe(true);
      return result.record.restorePoint.clusterId;
    }

    it.each([
      ["both forks are online", [first, second]],
      ["the second fork is not online yet", [first, { ...second, status: "forking" }]],
      ["only the second fork is listed", [second]],
    ])("takes a new fork when %s", async (_case, listed) => {
      expect(await restorePointWith(listed)).toBe("db-new");
    });

    it("still reuses a fork from a release that made one request", async () => {
      const other = { ...first, id: "db-other", name: `cs-prod-rp-${basePreMigrateStateFingerprint}-12343-1` };
      expect(await restorePointWith([first, second, other])).toBe("db-other");
    });
  });

  it("preflights stale restore-point forks before attempting a new fork", async () => {
    const calls = [];
    const result = await createProductionDbRestorePoint(
      { ...baseOptions, checkedAt: "2026-07-02T12:00:00.000Z" },
      async (command, args) => {
        calls.push({ command, args });
        return {
          stdout: JSON.stringify([
            {
              id: "db-old-restore",
              name: "cs-prod-rp-191808d7-28563063323-1",
              status: "online",
              createdAt: "2026-07-01T03:37:18Z",
            },
          ]),
        };
      },
    );

    expect(result.passesRestorePointGate).toBe(false);
    expect(calls).toEqual([
      { command: "doctl", args: ["databases", "list", "--output", "json"] },
      { command: "doctl", args: ["databases", "list", "--output", "json"] },
    ]);
    expect(result.record).toMatchObject({
      result: "failure",
      restorePoint: {
        name: baseRestorePointName,
        status: "preflight-failed",
      },
      restorePointPreflight: {
        status: "cleanup-required",
        prefix: "cs-prod-rp-",
        minAgeHours: 6,
        cleanupCandidates: [
          {
            id: "db-old-restore",
            name: "cs-prod-rp-191808d7-28563063323-1",
          },
        ],
      },
      remediation: {
        workflow: ".github/workflows/platform-production-restore-point-cleanup.yml",
      },
    });
    expect(result.record.errors).toContain(
      "Restore-point preflight found 1 old cs-prod-rp- fork(s) eligible for the default 6-hour cleanup guard.",
    );
  });

  it("does not block on stale restore-point forks held for an active incident", async () => {
    const calls = [];
    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        checkedAt: "2026-07-02T12:00:00.000Z",
        preflightHoldNames: ["cs-prod-rp-held-incident"],
      },
      {
        now: () => Date.parse("2026-07-02T12:00:00.000Z"),
        execFile: async (command, args) => {
          calls.push({ command, args });
          if (args[1] === "list" && args.includes("--output")) {
            return {
              stdout: JSON.stringify([
                {
                  id: "db-held-restore",
                  name: "cs-prod-rp-held-incident",
                  status: "online",
                  createdAt: "2026-07-01T03:37:18Z",
                },
              ]),
            };
          }
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list") {
            return {
              stdout: `db-fork-1\t${baseRestorePointName}\tcreating\t2026-07-02T12:00:01Z\n`,
            };
          }
          if (args[1] === "get") {
            return {
              stdout: `db-fork-1\t${baseRestorePointName}\tonline\t2026-07-02T12:01:00Z\n`,
            };
          }
          throw new Error(`Unexpected doctl call: ${args.join(" ")}`);
        },
      },
    );

    expect(result.passesRestorePointGate).toBe(true);
    expect(result.record.restorePointPreflight).toMatchObject({
      status: "pass",
      held: [{ id: "db-held-restore", name: "cs-prod-rp-held-incident" }],
      cleanupCandidates: [],
    });
    expect(calls.map((call) => call.args[1])).toEqual(["list", "list", "fork", "list", "get"]);
  });

  it("fails with a typed timeout record when the fork stays unavailable", async () => {
    const calls = [];
    const sleeps = [];
    let nowMs = 0;

    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        forkTimeoutMs: 65_000,
        forkPollIntervalMs: 30_000,
      },
      {
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
        execFile: async (command, args) => {
          calls.push({ command, args });
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list" && args.includes("--output")) {
            return { stdout: noRestorePointForks };
          }
          if (args[1] === "list") {
            return {
              stdout: `db-fork-1\t${baseRestorePointName}\tcreating\t2026-06-28T09:30:01Z\n`,
            };
          }
          if (args[1] === "get") {
            return {
              stdout: `db-fork-1\t${baseRestorePointName}\tforking\t2026-06-28T09:30:01Z\n`,
            };
          }
          if (args[1] === "delete") {
            return { stdout: "" };
          }
          throw new Error(`Unexpected doctl call: ${args.join(" ")}`);
        },
      },
    );

    expect(result.passesRestorePointGate).toBe(false);
    expect(calls.map((call) => call.args)).toEqual([
      ["databases", "list", "--output", "json"],
      ["databases", "list", "--output", "json"],
      ["databases", "fork", baseRestorePointName, "--restore-from-cluster-id", "db-prod-1"],
      ["databases", "list", "--format", "ID,Name,Status,Created", "--no-header"],
      ["databases", "get", "db-fork-1", "--format", "ID,Name,Status,Created", "--no-header"],
      ["databases", "get", "db-fork-1", "--format", "ID,Name,Status,Created", "--no-header"],
      ["databases", "get", "db-fork-1", "--format", "ID,Name,Status,Created", "--no-header"],
      ["databases", "delete", "db-fork-1", "--force"],
    ]);
    expect(sleeps).toEqual([30_000, 30_000, 5_000]);
    expect(result.record).toMatchObject({
      result: "failure",
      restorePoint: {
        clusterId: "db-fork-1",
        name: baseRestorePointName,
        status: "forking",
      },
      failure: {
        type: "restore-point-fork-timeout",
        restorePointName: baseRestorePointName,
        clusterId: "db-fork-1",
        status: "forking",
        timeoutMs: 65_000,
        pollIntervalMs: 30_000,
        elapsedMs: 65_000,
      },
      restorePointCleanup: {
        attempted: true,
        clusterId: "db-fork-1",
        name: baseRestorePointName,
        status: "deleted",
      },
    });
    expect(result.record.errors).toEqual([
      `Timed out waiting for restore-point fork '${baseRestorePointName}' to become online.`,
      "last observed cluster id: db-fork-1",
      "last observed status: forking",
    ]);
  });

  describe("after a failed create", () => {
    const retryName = `${baseRestorePointName}-r2`;
    const requestId = "47064155-1ada-4e8d-a6b7-966435a12b40";
    const nameRefusal = `Error: Unprocessable Entity\ncluster name is not available\nstatus 422\nrequest ${requestId}\n→ run doctl databases fork --help\n`;

    function doctlError(stderr, fields = {}) {
      return Object.assign(new Error(`Command failed: doctl databases fork\n${stderr}`), {
        code: 1,
        stderr,
        ...fields,
      });
    }

    // `creates` holds one entry per fork request: the error to throw, and when a fork of that name becomes listed.
    // A request that `hangs` ends only when its time limit kills it. `reads` holds the first answers to status reads.
    async function runWithFakeDoctl(creates, { listing = (rows) => rows, status = "online", reads = [] } = {}) {
      let nowMs = 0;
      const calls = [];
      const forks = [];
      const result = await createProductionDbRestorePoint(baseOptions, {
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
        log: () => {},
        execFile: async (_command, args, execOptions) => {
          calls.push(args);
          const [, verb, target] = args;
          if (verb === "fork") {
            const { error, listedAfterMs, hangs } = creates.shift();
            if (listedAfterMs !== undefined) {
              forks.push({ id: `db-${target}`, name: target, listedAtMs: nowMs + listedAfterMs });
            }
            if (hangs) {
              if (!execOptions.timeout) {
                throw new Error("This request would never end.");
              }
              nowMs += execOptions.timeout;
              throw doctlError("", { code: null, killed: true, signal: "SIGTERM" });
            }
            if (error) {
              throw error;
            }
            return { stdout: "" };
          }
          if (verb === "list" && args.includes("--output")) {
            return { stdout: noRestorePointForks };
          }
          if (verb === "list") {
            const rows = [
              "db-prod-1\tchase-sets-production-postgres\tonline\t2026-01-01T00:00:00Z",
              ...forks
                .filter((fork) => fork.listedAtMs <= nowMs)
                .map((fork) => `${fork.id}\t${fork.name}\tcreating\t2026-06-28T09:30:01Z`),
            ];
            return { stdout: listing(rows).join("\n") };
          }
          if (verb === "get") {
            nowMs += 60_000;
            const read = reads.shift();
            if (read instanceof Error) {
              throw read;
            }
            if (read !== undefined) {
              return { stdout: read };
            }
            const fork = forks.find(({ id }) => id === target);
            return { stdout: `${fork.id}\t${fork.name}\t${status}\t2026-06-28T09:31:00Z\n` };
          }
          if (verb === "delete") {
            return { stdout: "" };
          }
          throw new Error(`Unexpected doctl call: ${args.join(" ")}`);
        },
      });
      return {
        result,
        record: result.record,
        requested: calls.filter(([, verb]) => verb === "fork").map((args) => args[2]),
        deleted: calls.filter(([, verb]) => verb === "delete").map((args) => args[2]),
        calls,
        elapsedMs: nowMs,
      };
    }

    it.each([
      ["the name is refused", doctlError(nameRefusal)],
      ["the API answers 5xx", doctlError("Error: Bad Gateway\nstatus 502\n")],
      ["the answer is lost", doctlError('Error: Post "https://api.digitalocean.com/v2/databases": EOF\n')],
      ["doctl is killed", doctlError("", { code: null, signal: "SIGTERM" })],
    ])("adopts the fork that exists under the exact name when %s", async (_case, error) => {
      const run = await runWithFakeDoctl([{ error, listedAfterMs: 45_000 }]);

      expect(run.result.passesRestorePointGate).toBe(true);
      expect(run.requested).toEqual([baseRestorePointName]);
      expect(run.deleted).toEqual([]);
      expect(run.record).toMatchObject({
        result: "success",
        restorePoint: { clusterId: `db-${baseRestorePointName}`, name: baseRestorePointName, status: "online" },
        restorePointCreate: {
          attempts: [{ name: baseRestorePointName, outcome: "unknown", lookup: "found" }],
          unusedForks: [],
        },
      });
    });

    it("requests one more fork under a distinct name when the first is absent", async () => {
      const run = await runWithFakeDoctl([{ error: doctlError(nameRefusal) }, { listedAfterMs: 0 }]);

      expect(run.result.passesRestorePointGate).toBe(true);
      expect(run.requested).toEqual([baseRestorePointName, retryName]);
      expect(retryName.startsWith(`cs-prod-rp-${basePreMigrateStateFingerprint}-`)).toBe(true);
      expect(run.record.restorePoint).toMatchObject({
        clusterId: `db-${retryName}`,
        name: retryName,
        status: "online",
      });
      expect(run.record.restorePointCreate).toMatchObject({
        attempts: [
          { name: baseRestorePointName, outcome: "unknown", lookup: "absent" },
          { name: retryName, outcome: "accepted", lookup: "found" },
        ],
        unusedForks: [],
      });
    });

    it("records a first fork that appears after the second was requested, without deleting it", async () => {
      const run = await runWithFakeDoctl([
        { error: doctlError(nameRefusal), listedAfterMs: 150_000 },
        { listedAfterMs: 0 },
      ]);

      expect(run.record.restorePoint.name).toBe(retryName);
      expect(run.deleted).toEqual([]);
      expect(run.record.restorePointCreate.unusedForks).toMatchObject([
        { clusterId: `db-${baseRestorePointName}`, name: baseRestorePointName },
      ]);
    });

    it("uses the first fork when it appears while the second request is refused", async () => {
      const run = await runWithFakeDoctl([
        { error: doctlError(nameRefusal), listedAfterMs: 120_001 },
        { error: doctlError(nameRefusal) },
      ]);

      expect(run.result.passesRestorePointGate).toBe(true);
      expect(run.record.restorePoint).toMatchObject({
        clusterId: `db-${baseRestorePointName}`,
        name: baseRestorePointName,
      });
    });

    it("stops after the second name and never reports the request id as a cluster id", async () => {
      const run = await runWithFakeDoctl([{ error: doctlError(nameRefusal) }, { error: doctlError(nameRefusal) }]);

      expect(run.result.passesRestorePointGate).toBe(false);
      expect(run.requested).toEqual([baseRestorePointName, retryName]);
      expect(run.elapsedMs).toBe(4 * 60 * 1000);
      expect(run.deleted).toEqual([]);
      expect(run.record.restorePoint).toMatchObject({ clusterId: null, name: retryName, status: "create-failed" });
      expect(run.calls.flat()).not.toContain(requestId);
    });

    it.each([
      ["is empty", () => []],
      ["omits the source cluster", (rows) => rows.slice(1)],
      [
        "cannot be read",
        () => {
          throw new Error("list failed");
        },
      ],
    ])("does not request a second fork when the listing %s", async (_case, listing) => {
      const run = await runWithFakeDoctl([{ error: doctlError(nameRefusal) }], { listing });

      expect(run.result.passesRestorePointGate).toBe(false);
      expect(run.requested).toEqual([baseRestorePointName]);
      expect(run.deleted).toEqual([]);
      expect(run.record.restorePointCreate.attempts).toMatchObject([{ lookup: "unknown" }]);
      expect(run.record.errors.at(-1)).toContain("Could not prove whether");
    });

    it.each([
      ["authentication", "Error: Unauthorized\nUnable to authenticate you\nstatus 401\n"],
      ["validation", `Error: Unprocessable Entity\ninvalid size\nstatus 422\nrequest ${requestId}\n`],
      ["a local doctl error", "Error: unknown flag: --restore-from-cluster-id\n"],
    ])("fails at once on a refusal: %s", async (_case, stderr) => {
      const run = await runWithFakeDoctl([{ error: doctlError(stderr) }]);

      expect(run.result.passesRestorePointGate).toBe(false);
      expect(run.requested).toEqual([baseRestorePointName]);
      expect(run.elapsedMs).toBe(0);
      expect(run.deleted).toEqual([]);
      expect(run.record.restorePoint).toMatchObject({ clusterId: null, status: "create-failed" });
      expect(run.calls.flat()).not.toContain(requestId);
    });

    it("keeps the gate closed and deletes only the adopted fork when it fails", async () => {
      const run = await runWithFakeDoctl([{ error: doctlError(nameRefusal), listedAfterMs: 0 }], { status: "failed" });

      expect(run.result.passesRestorePointGate).toBe(false);
      expect(run.deleted).toEqual([`db-${baseRestorePointName}`]);
    });

    describe.each([
      ["a quota refusal", "Error: Precondition Failed\nreached their limit\nstatus 412\n"],
      ["a rate limit", "Error: Too Many Requests\nstatus 429\n"],
    ])("after %s", (_case, stderr) => {
      it("uses the fork that an earlier try made", async () => {
        const run = await runWithFakeDoctl([{ error: doctlError(stderr), listedAfterMs: 45_000 }]);

        expect(run.result.passesRestorePointGate).toBe(true);
        expect(run.requested).toEqual([baseRestorePointName]);
        expect(run.record.restorePoint.clusterId).toBe(`db-${baseRestorePointName}`);
      });

      it("fails without a second request when no fork appears", async () => {
        const run = await runWithFakeDoctl([{ error: doctlError(stderr) }]);

        expect(run.result.passesRestorePointGate).toBe(false);
        expect(run.requested).toEqual([baseRestorePointName]);
        expect(run.elapsedMs).toBe(2 * 60 * 1000);
        expect(run.record.restorePoint).toMatchObject({ clusterId: null, status: "create-failed" });
      });
    });

    it("ends a request that hangs and uses the fork it made", async () => {
      const run = await runWithFakeDoctl([{ hangs: true, listedAfterMs: 0 }]);

      expect(run.result.passesRestorePointGate).toBe(true);
      expect(run.requested).toEqual([baseRestorePointName]);
      // More than doctl can spend waiting between the retries of its two API requests.
      expect(run.elapsedMs).toBeGreaterThan(2 * 5 * 30 * 1000);
    });

    const accepted = () => [{ listedAfterMs: 0 }];
    const badGateway = () => doctlError("Error: Bad Gateway\nstatus 502\n");

    it.each([
      ["a 5xx", badGateway()],
      ["a rate limit", doctlError("Error: Too Many Requests\nstatus 429\n")],
      ["a lost answer", doctlError('Error: Get "https://api.digitalocean.com/v2/databases/x": i/o timeout\n')],
      ["a killed read", doctlError("", { code: null, killed: true, signal: "SIGTERM" })],
      ["empty output", ""],
      ["cut-off JSON", '{"id":'],
      ["a line that is not the fork", "<html> 502 online gateway"],
    ])("keeps waiting after %s from a status read", async (_case, read) => {
      const run = await runWithFakeDoctl(accepted(), { reads: [read, read] });

      expect(run.result.passesRestorePointGate).toBe(true);
      expect(run.deleted).toEqual([]);
      expect(run.record.restorePoint).toMatchObject({ name: baseRestorePointName, status: "online" });
      expect(run.calls.filter(([, verb]) => verb === "get")).toHaveLength(3);
    });

    it("stops after ten unreadable statuses in a row and keeps the fork", async () => {
      const run = await runWithFakeDoctl(accepted(), { reads: Array.from({ length: 20 }, badGateway) });

      expect(run.result.passesRestorePointGate).toBe(false);
      expect(run.calls.filter(([, verb]) => verb === "get")).toHaveLength(10);
      expect(run.deleted).toEqual([]);
      expect(run.record).toMatchObject({
        result: "failure",
        restorePoint: { clusterId: `db-${baseRestorePointName}`, status: "status-check-failed" },
        restorePointCleanup: { attempted: false, status: "kept" },
      });
      expect(run.record.errors.join("\n")).toContain("status 502");
    });

    it("counts only failures in a row", async () => {
      const creating = `db-${baseRestorePointName}\t${baseRestorePointName}\tcreating\t2026-06-28T09:30:01Z\n`;
      const nine = () => Array.from({ length: 9 }, badGateway);
      const run = await runWithFakeDoctl(accepted(), { reads: [...nine(), creating, ...nine()] });

      expect(run.result.passesRestorePointGate).toBe(true);
    });

    it.each([401, 403, 404])("stops at once when a status read is refused with %i", async (httpStatus) => {
      const run = await runWithFakeDoctl(accepted(), {
        reads: [doctlError(`Error: Refused\nstatus ${httpStatus}\n`)],
      });

      expect(run.result.passesRestorePointGate).toBe(false);
      expect(run.calls.filter(([, verb]) => verb === "get")).toHaveLength(1);
      expect(run.record.restorePoint.status).toBe("status-check-failed");
    });

    it("waits for an accepted fork that is not listed yet", async () => {
      const run = await runWithFakeDoctl([{ listedAfterMs: 30_000 }]);

      expect(run.result.passesRestorePointGate).toBe(true);
      expect(run.requested).toEqual([baseRestorePointName]);
    });

    it("does not delete a cluster by an id quoted in doctl output", async () => {
      const quotedId = "7ac42cb3-2815-4203-bed0-09ae7a1732df";
      const run = await runWithFakeDoctl([
        { error: doctlError(`Error: timeout waiting for database (${quotedId}) to enter online state\n`) },
      ]);

      expect(run.result.passesRestorePointGate).toBe(false);
      expect(run.deleted).toEqual([]);
      expect(run.record.restorePoint.clusterId).toBeNull();
      expect(run.calls.flat()).not.toContain(quotedId);
    });
  });

  it("records cleanup failure diagnostics when a failed restore-point fork cannot be deleted", async () => {
    const deleteFailure = new Error("Command failed: doctl databases delete");
    deleteFailure.code = 1;
    deleteFailure.stderr = "Error: access_token=super-secret-token expired\n";
    let nowMs = 0;

    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        forkTimeoutMs: 1_000,
        forkPollIntervalMs: 1_000,
      },
      {
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
        execFile: async (_command, args) => {
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list" && args.includes("--output")) {
            return { stdout: noRestorePointForks };
          }
          if (args[1] === "list") {
            return {
              stdout: `db-fork-1\t${baseRestorePointName}\tcreating\t2026-06-28T09:30:01Z\n`,
            };
          }
          if (args[1] === "get") {
            return {
              stdout: `db-fork-1\t${baseRestorePointName}\tforking\t2026-06-28T09:30:01Z\n`,
            };
          }
          if (args[1] === "delete") {
            throw deleteFailure;
          }
          throw new Error(`Unexpected doctl call: ${args.join(" ")}`);
        },
      },
    );

    expect(result.passesRestorePointGate).toBe(false);
    expect(result.record.restorePointCleanup).toMatchObject({
      attempted: true,
      clusterId: "db-fork-1",
      name: baseRestorePointName,
      status: "delete-failed",
    });
    expect(result.record.errors).toEqual([
      `Timed out waiting for restore-point fork '${baseRestorePointName}' to become online.`,
      "last observed cluster id: db-fork-1",
      "last observed status: forking",
      "doctl database delete failed for the failed restore-point fork.",
      "exit code: 1",
      "stderr: Error: access_token=[redacted] expired",
    ]);
    expect(JSON.stringify(result.record)).not.toContain("super-secret-token");
  });

  it("records redacted diagnostics when status polling fails", async () => {
    const failure = new Error("Command failed: doctl databases get");
    failure.code = 1;
    failure.stderr = "Error: access_token=super-secret-token expired\n";

    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        forkTimeoutMs: 65_000,
        forkPollIntervalMs: 30_000,
      },
      {
        now: () => 0,
        execFile: async (_command, args) => {
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list" && args.includes("--output")) {
            return { stdout: noRestorePointForks };
          }
          if (args[1] === "list") {
            return {
              stdout: `db-fork-1\t${baseRestorePointName}\tcreating\t2026-06-28T09:30:01Z\n`,
            };
          }
          if (args[1] === "delete") {
            return { stdout: "" };
          }
          throw failure;
        },
      },
    );

    expect(result.passesRestorePointGate).toBe(false);
    expect(result.record.restorePoint).toMatchObject({
      clusterId: "db-fork-1",
      name: baseRestorePointName,
      status: "status-check-failed",
    });
    expect(result.record.restorePointCleanup).toMatchObject({
      attempted: true,
      clusterId: "db-fork-1",
      name: baseRestorePointName,
      status: "deleted",
    });
    expect(result.record.errors).toEqual([
      "doctl database fork status check failed before the restore-point cluster became available.",
      "exit code: 1",
      "stderr: Error: access_token=[redacted] expired",
    ]);
    expect(JSON.stringify(result.record)).not.toContain("super-secret-token");
  });

  it("allows restore-point bypass only for audited emergency releases", async () => {
    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        sourceClusterId: "",
        bypass: true,
        releaseMode: "emergency",
        emergencyReference: "INC-2026-06-28-001",
      },
      async () => {
        throw new Error("doctl should not be called for bypass");
      },
    );

    expect(result.passesRestorePointGate).toBe(true);
    expect(result.record).toMatchObject({
      result: "bypassed",
      sourceClusterId: "",
      bypass: {
        requested: true,
        allowed: true,
        emergencyReference: "INC-2026-06-28-001",
      },
    });
  });

  it("records routine PITR restore-point skips without calling doctl", async () => {
    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        sourceClusterId: "",
        skip: true,
        skipReason: "recovery mode pitr: routine deploy",
      },
      async () => {
        throw new Error("doctl should not be called for PITR skips");
      },
    );

    expect(result.passesRestorePointGate).toBe(true);
    expect(result.record).toMatchObject({
      result: "skipped",
      sourceClusterId: "",
      restorePoint: {
        type: "digitalocean-managed-pitr",
        clusterId: null,
        status: "not-created",
      },
      skip: {
        requested: true,
        reason: "recovery mode pitr: routine deploy",
      },
      bypass: {
        requested: false,
        allowed: false,
      },
    });
  });

  it("rejects restore-point bypass outside emergency mode", async () => {
    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        bypass: true,
        releaseMode: "normal",
        emergencyReference: "INC-2026-06-28-001",
      },
      async () => {
        throw new Error("doctl should not be called");
      },
    );

    expect(result.passesRestorePointGate).toBe(false);
    expect(result.record.errors).toContain("PRODUCTION_DB_RESTORE_POINT_BYPASS requires RELEASE_MODE=emergency.");
  });

  it("rejects ambiguous bypass and skip requests", async () => {
    const result = await createProductionDbRestorePoint(
      {
        ...baseOptions,
        bypass: true,
        skip: true,
        skipReason: "routine deploy",
        releaseMode: "emergency",
        emergencyReference: "INC-2026-06-28-001",
      },
      async () => {
        throw new Error("doctl should not be called");
      },
    );

    expect(result.passesRestorePointGate).toBe(false);
    expect(result.record.errors).toContain(
      "PRODUCTION_DB_RESTORE_POINT_BYPASS and PRODUCTION_DB_RESTORE_POINT_SKIP cannot both be true.",
    );
  });

  it("parses supported doctl JSON output shapes", () => {
    expect(parseDoctlForkOutput('[{"id":"db_1"}]')).toEqual({ id: "db_1" });
    expect(parseDoctlForkOutput('{"database":{"id":"db_2"}}')).toEqual({ id: "db_2" });
    expect(parseDoctlForkOutput('{"databases":[{"id":"db_3"}]}')).toEqual({ id: "db_3" });
  });

  it("parses allowlisted doctl database summary output", () => {
    expect(
      parseDoctlDatabaseSummaryOutput(
        "7ac42cb3-2815-4203-bed0-09ae7a1732df\tcs-prod-rp-c051382b-28617834359-1\tforking\t2026-07-02 20:08:49 +0000 UTC\n",
      ),
    ).toEqual({
      id: "7ac42cb3-2815-4203-bed0-09ae7a1732df",
      name: "cs-prod-rp-c051382b-28617834359-1",
      status: "forking",
      created_at: "2026-07-02 20:08:49 +0000 UTC",
    });
  });

  it("parses CLI and environment options", () => {
    const options = parseProductionDbRestorePointArgs(
      ["--source-cluster-id", "db_cli", "--fork-timeout-seconds", "90", "--fork-poll-seconds", "5"],
      {
        PRODUCTION_DB_RESTORE_POINT_OUT: "artifacts/release-health/restore.json",
        GITHUB_OUTPUT: "github-output.txt",
        RELEASE_COMMIT: "b".repeat(40),
        PRODUCTION_DB_RESTORE_POINT_PRE_MIGRATE_STATE_KEY: basePreMigrateStateKey,
        PRODUCTION_MARKER_COMMIT: "c".repeat(40),
        CHASE_SETS_HELM_RELEASE: "release-env",
        CHASE_SETS_KUBERNETES_NAMESPACE: "namespace-env",
        GITHUB_RUN_ID: "456",
        GITHUB_RUN_ATTEMPT: "1",
        PRODUCTION_DB_RESTORE_POINT_SKIP: "true",
        PRODUCTION_DB_RESTORE_POINT_SKIP_REASON: "pitr",
        PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_SECONDS: "1200",
        PRODUCTION_DB_RESTORE_POINT_FORK_POLL_SECONDS: "30",
      },
    );

    expect(options).toMatchObject({
      outPath: "artifacts/release-health/restore.json",
      githubOutputPath: "github-output.txt",
      sourceClusterId: "db_cli",
      releaseCommit: "b".repeat(40),
      preMigrateStateKey: basePreMigrateStateKey,
      productionMarkerCommit: "c".repeat(40),
      helmRelease: "release-env",
      helmNamespace: "namespace-env",
      workflowRunId: "456",
      workflowRunAttempt: "1",
      skip: true,
      skipReason: "pitr",
      forkTimeoutMs: 90_000,
      forkPollIntervalMs: 5_000,
      preflightPrefix: "cs-prod-rp-",
      preflightMinAgeHours: 6,
      reuseFreshnessHours: 2,
      preflightHoldNames: [],
    });
  });

  it("reads the state key inputs the way the deploy step passes them", () => {
    const options = parseProductionDbRestorePointArgs(
      [
        ...["--source-cluster-id", "", "--pre-migrate-state-key", ""],
        ...["--production-marker-commit", "c".repeat(40), "--helm-release", "release", "--helm-namespace", "namespace"],
      ],
      { PRODUCTION_DB_RESTORE_POINT_PRE_MIGRATE_STATE_KEY: "" },
    );
    expect(options.preMigrateStateKey || null).toBeNull();
    expect(options).toMatchObject({
      productionMarkerCommit: "c".repeat(40),
      helmRelease: "release",
      helmNamespace: "namespace",
    });
  });

  it("defaults to a 75-minute fork availability budget", () => {
    expect(parseProductionDbRestorePointArgs([], {}).forkTimeoutMs).toBe(75 * 60 * 1000);
    expect(DEFAULT_PRODUCTION_DB_RESTORE_POINT_FORK_TIMEOUT_MS).toBe(75 * 60 * 1000);
  });

  it("keeps fork names bounded and traceable", () => {
    expect(buildRestorePointName({ ...baseOptions, preMigrateStateKey: basePreMigrateStateKey })).toBe(
      baseRestorePointName,
    );
  });
});
