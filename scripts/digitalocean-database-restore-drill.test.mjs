import { execFile as execFileCallback } from "node:child_process";
import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_STAGING_DATABASE_CHECKS,
  DEFAULT_STAGING_RESTORE_DRILL_FORK_TIMEOUT_MS,
  STAGING_RESTORE_DRILL_PREFIX,
  buildStagingRestoreDrillName,
  databaseUrlForDatabase,
  discoverForkDatabaseChecks,
  parseDigitalOceanDatabaseRestoreDrillArgs,
  parseRecoveredDatabaseValidationArgs,
  performDigitalOceanDatabaseRestoreDrill,
  validateRecoveredDatabaseCluster,
} from "./digitalocean-database-restore-drill.mjs";

const SYNTHETIC_DOCTL_PATH = resolve("artifacts", "synthetic-provider-cli-issue-6497.exe");
const MISSING_DOCTL_PATH = resolve("artifacts", "missing-provider-cli-issue-6497.exe");
const SYNTHETIC_FORK_ID = "synthetic-fork-6497-status-read";
const realExecFile = promisify(execFileCallback);

const baseOptions = {
  doctlPath: SYNTHETIC_DOCTL_PATH,
  sourceClusterId: "db-staging",
  digitalOceanToken: "token-value",
  caPath: "/runner/temp/digitalocean-managed-postgres-ca.pem",
  environment: "staging",
  workflowRunId: "987654321",
  workflowRunAttempt: "2",
  commitSha: "a".repeat(40),
  checkedAt: "2026-07-03T07:23:00.000Z",
  databaseChecks: [
    { contextName: "catalog", databaseName: "chase_sets_staging_catalog", eventStoreTables: true },
    { contextName: "control", databaseName: "chase_sets_staging_control", eventStoreTables: false },
  ],
};

const recoveredOptions = Object.freeze({
  doctlPath: SYNTHETIC_DOCTL_PATH,
  clusterId: "db-recovered",
  digitalOceanToken: "token-value",
  caPath: "/runner/temp/recovery-ca.pem",
  environment: "production",
});

function trustedDependencies(overrides = {}) {
  const fakeExecFile = overrides.execFile;
  return {
    fetchManagedPostgresCa: async () => "-----BEGIN CERTIFICATE-----\ntest-ca\n-----END CERTIFICATE-----\n",
    writeManagedPostgresCa: async () => undefined,
    rm: async () => undefined,
    ...overrides,
    ...(fakeExecFile
      ? {
          execFile: async (command, args, options) => {
            expect(command).toBe(SYNTHETIC_DOCTL_PATH);
            return await fakeExecFile(command, args, options);
          },
        }
      : {}),
  };
}

describe("digitalocean database restore drill", () => {
  it("forks staging, validates expected databases, records timing, and deletes the fork", async () => {
    const calls = [];
    const trustCalls = [];
    const result = await performDigitalOceanDatabaseRestoreDrill(
      baseOptions,
      trustedDependencies({
        now: clock([0, 185000, 186000, 190000]),
        execFile: async (command, args) => {
          calls.push({ command, args });
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list") {
            return {
              stdout: "db-drill\tcs-stg-drill-20260703-987654321-2\tonline\t2026-07-03T07:26:05Z\n",
            };
          }
          if (args[1] === "connection") {
            return {
              stdout: "postgresql://doadmin:super-secret@fork.example.com:25060/defaultdb?sslmode=require\n",
            };
          }
          if (args[1] === "delete") {
            return { stdout: "" };
          }
          throw new Error(`Unexpected doctl command: ${args.join(" ")}`);
        },
        Client: fakeClientClass(),
        fetchManagedPostgresCa: async (options) => {
          trustCalls.push({ operation: "fetch", options });
          return "-----BEGIN CERTIFICATE-----\nca-secret-marker\n-----END CERTIFICATE-----\n";
        },
        writeManagedPostgresCa: async (path, certificate) => {
          trustCalls.push({ operation: "write", path, certificate });
        },
        rm: async (path, options) => trustCalls.push({ operation: "remove", path, options }),
      }),
    );

    expect(result.passesRestoreDrillGate).toBe(true);
    expect(result.record).toMatchObject({
      schemaVersion: "digitalocean-database-restore-drill/v1",
      environment: "staging",
      sourceClusterId: "db-staging",
      fork: {
        clusterId: "db-drill",
        name: "cs-stg-drill-20260703-987654321-2",
        status: "online",
      },
      timings: {
        forkStartedAt: "1970-01-01T00:00:00.000Z",
        forkAvailableAt: "1970-01-01T00:03:06.000Z",
        forkToAvailableMs: 186000,
      },
      validation: {
        expectedDatabaseCount: 2,
        checkedDatabaseCount: 2,
      },
      cleanup: {
        attempted: true,
        clusterId: "db-drill",
        status: "deleted",
      },
      result: "success",
      errors: [],
    });
    expect(result.record.validation.checks).toEqual([
      expect.objectContaining({
        contextName: "catalog",
        databaseName: "chase_sets_staging_catalog",
        status: "success",
        eventStore: {
          skipped: false,
          tables: ["event_store_streams", "event_store_events"],
          streamCount: "3",
          maxGlobalPosition: "42",
        },
      }),
      expect.objectContaining({
        contextName: "control",
        databaseName: "chase_sets_staging_control",
        status: "success",
        eventStore: {
          skipped: true,
          reason: "control database does not own bounded-context event-store tables.",
        },
      }),
    ]);
    expect(calls).toEqual([
      {
        command: SYNTHETIC_DOCTL_PATH,
        args: ["databases", "fork", "cs-stg-drill-20260703-987654321-2", "--restore-from-cluster-id", "db-staging"],
      },
      {
        command: SYNTHETIC_DOCTL_PATH,
        args: ["databases", "list", "--format", "ID,Name,Status,Created", "--no-header"],
      },
      {
        command: SYNTHETIC_DOCTL_PATH,
        args: ["databases", "connection", "db-drill", "--format", "URI", "--no-header"],
      },
      { command: SYNTHETIC_DOCTL_PATH, args: ["databases", "delete", "db-drill", "--force"] },
    ]);
    expect(JSON.stringify(result.record)).not.toContain("super-secret");
    expect(JSON.stringify(result.record)).not.toContain("fork.example.com");
    expect(JSON.stringify(result.record)).not.toContain("ca-secret-marker");
    expect(trustCalls).toEqual([
      {
        operation: "fetch",
        options: { clusterId: "db-drill", digitalOceanToken: "token-value" },
      },
      {
        operation: "write",
        path: "/runner/temp/digitalocean-managed-postgres-ca.pem",
        certificate: "-----BEGIN CERTIFICATE-----\nca-secret-marker\n-----END CERTIFICATE-----\n",
      },
      {
        operation: "remove",
        path: "/runner/temp/digitalocean-managed-postgres-ca.pem",
        options: { force: true },
      },
    ]);
  });

  it("deletes the fork and fails the gate when validation fails", async () => {
    const calls = [];
    const result = await performDigitalOceanDatabaseRestoreDrill(
      baseOptions,
      trustedDependencies({
        now: clock([0, 1000, 2000, 3000]),
        execFile: async (_command, args) => {
          calls.push(args);
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list") {
            return {
              stdout: "db-drill\tcs-stg-drill-20260703-987654321-2\tonline\t2026-07-03T07:26:05Z\n",
            };
          }
          if (args[1] === "connection") {
            return { stdout: "postgresql://doadmin:super-secret@fork.example.com:25060/defaultdb?sslmode=require\n" };
          }
          if (args[1] === "delete") {
            return { stdout: "" };
          }
          throw new Error(`Unexpected command: ${args.join(" ")}`);
        },
        Client: fakeClientClass({
          queryOverrides: {
            "SELECT to_regclass": [{ streams_table: "event_store_streams", events_table: null }],
          },
        }),
      }),
    );

    expect(result.passesRestoreDrillGate).toBe(false);
    expect(result.record.result).toBe("failure");
    expect(result.record.cleanup.status).toBe("deleted");
    expect(calls.at(-1)).toEqual(["databases", "delete", "db-drill", "--force"]);
    expect(result.record.errors).toEqual(
      expect.arrayContaining(['catalog: {"classification":"restore-drill-database-validation-failed"}']),
    );
  });

  it("bounds fork polling, records safe timeout diagnostics, and attempts cleanup", async () => {
    const calls = [];
    const sleeps = [];
    let currentMs = 0;
    const result = await performDigitalOceanDatabaseRestoreDrill(
      { ...baseOptions, forkTimeoutMs: 65_000, forkPollIntervalMs: 30_000 },
      trustedDependencies({
        now: () => currentMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          currentMs += ms;
        },
        execFile: async (_command, args) => {
          calls.push(args);
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list") {
            return {
              stdout: "db-drill\tcs-stg-drill-20260703-987654321-2\tforking\t2026-07-03T07:23:01Z\n",
            };
          }
          if (args[1] === "get") {
            return {
              stdout: "db-drill\tcs-stg-drill-20260703-987654321-2\tforking\t2026-07-03T07:23:01Z\n",
            };
          }
          if (args[1] === "delete") {
            return { stdout: "" };
          }
          throw new Error(`Unexpected doctl command: ${args.join(" ")}`);
        },
        Client: fakeClientClass(),
      }),
    );

    expect(result.passesRestoreDrillGate).toBe(false);
    expect(calls).toEqual([
      ["databases", "fork", "cs-stg-drill-20260703-987654321-2", "--restore-from-cluster-id", "db-staging"],
      ["databases", "list", "--format", "ID,Name,Status,Created", "--no-header"],
      ["databases", "get", "db-drill", "--format", "ID,Name,Status,Created", "--no-header"],
      ["databases", "get", "db-drill", "--format", "ID,Name,Status,Created", "--no-header"],
      ["databases", "get", "db-drill", "--format", "ID,Name,Status,Created", "--no-header"],
      ["databases", "delete", "db-drill", "--force"],
    ]);
    expect(sleeps).toEqual([30_000, 30_000, 5_000]);
    expect(result.record).toMatchObject({
      result: "failure",
      fork: {
        clusterId: "db-drill",
        name: "cs-stg-drill-20260703-987654321-2",
        status: "forking",
      },
      timings: {
        forkWaitMs: 65_000,
        forkAvailableAt: null,
        forkToAvailableMs: null,
      },
      cleanup: {
        attempted: true,
        clusterId: "db-drill",
        status: "deleted",
      },
    });
    expect(result.record.errors).toEqual([
      "Timed out waiting for staging restore drill fork 'cs-stg-drill-20260703-987654321-2' to become online.",
      "last observed cluster id: db-drill",
      "last observed status: forking",
    ]);
  });

  it("retries one allowlisted transient real-child status-read failure and deletes the synthetic fork exactly once", async () => {
    const calls = [];
    const sleeps = [];
    let currentMs = 0;
    let getAttempts = 0;

    const result = await performDigitalOceanDatabaseRestoreDrill(
      { ...baseOptions, sourceClusterId: "synthetic-source-6497", forkTimeoutMs: 65_000 },
      trustedDependencies({
        now: () => currentMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          currentMs += ms;
        },
        execFile: async (_command, args) => {
          calls.push(args);
          if (args[1] === "fork") return { stdout: "" };
          if (args[1] === "list") {
            return {
              stdout: `${SYNTHETIC_FORK_ID}\tcs-stg-drill-20260703-987654321-2\tforking\t2026-07-03T07:23:01Z\n`,
            };
          }
          if (args[1] === "get" && getAttempts++ === 0) {
            return await realDoctlFailure(
              "Error: GET https://api.synthetic.invalid/v2/databases/synthetic-secret: 503 Service Unavailable\n" +
                "token=synthetic-secret provider-body=private",
            );
          }
          if (args[1] === "get") {
            return {
              stdout: `${SYNTHETIC_FORK_ID}\tcs-stg-drill-20260703-987654321-2\tonline\t2026-07-03T07:23:01Z\n`,
            };
          }
          if (args[1] === "connection") {
            return { stdout: "postgresql://synthetic:secret@synthetic.invalid:25060/defaultdb?sslmode=require\n" };
          }
          if (args[1] === "delete") return { stdout: "" };
          throw new Error(`Unexpected synthetic command: ${args.join(" ")}`);
        },
        Client: fakeClientClass(),
      }),
    );

    expect(result.passesRestoreDrillGate).toBe(true);
    expect(sleeps).toEqual([30_000]);
    expect(calls.filter((args) => args[1] === "get")).toHaveLength(2);
    expect(calls.filter((args) => args[1] === "delete")).toEqual([
      ["databases", "delete", SYNTHETIC_FORK_ID, "--force"],
    ]);
    expect(result.record).toMatchObject({
      result: "success",
      fork: { clusterId: SYNTHETIC_FORK_ID, status: "online" },
      forkStatusReadFailure: {
        stage: "fork-status-read-failed",
        classification: "transient",
        outcome: "recovered",
        lastKnownStatus: "forking",
        attemptCount: 2,
        code: "doctl-http-503",
        pollingFinishedAt: "1970-01-01T00:00:30.000Z",
        pollingElapsedMs: 30_000,
      },
      validation: { checkedDatabaseCount: 2 },
      cleanup: { status: "deleted" },
    });
    expect(JSON.stringify(result.record)).not.toMatch(
      /synthetic-secret|provider-body|private|api\.synthetic\.invalid|Service Unavailable/,
    );
  });

  it.each([
    {
      name: "allowlisted permanent real-child exit",
      failure: () =>
        realDoctlFailure(
          "Error: GET https://api.synthetic.invalid/v2/databases/synthetic-secret: 403 Forbidden\n" +
            "token=synthetic-secret provider-body=private",
        ),
      code: "doctl-http-403",
      classification: "permanent",
    },
    {
      name: "real ENOENT",
      failure: () => realExecFile(MISSING_DOCTL_PATH, ["databases", "get", SYNTHETIC_FORK_ID]),
      code: "ENOENT",
      classification: "unknown",
    },
  ])("fails closed on a $name status-read failure with bounded evidence and exact cleanup", async (control) => {
    const calls = [];
    let currentMs = 12_000;

    const result = await performDigitalOceanDatabaseRestoreDrill(
      { ...baseOptions, sourceClusterId: "synthetic-source-6497" },
      trustedDependencies({
        now: () => currentMs,
        execFile: async (_command, args) => {
          calls.push(args);
          if (args[1] === "fork") return { stdout: "" };
          if (args[1] === "list") {
            currentMs += 1250;
            return {
              stdout: `${SYNTHETIC_FORK_ID}\tcs-stg-drill-20260703-987654321-2\tforking\t2026-07-03T07:23:01Z\n`,
            };
          }
          if (args[1] === "get") {
            currentMs += 750;
            return await control.failure();
          }
          if (args[1] === "delete") return { stdout: "" };
          throw new Error(`Unexpected synthetic command: ${args.join(" ")}`);
        },
      }),
    );

    expect(result.passesRestoreDrillGate).toBe(false);
    expect(result.record).toMatchObject({
      result: "failure",
      fork: { clusterId: SYNTHETIC_FORK_ID, status: "forking" },
      forkStatusReadFailure: {
        stage: "fork-status-read-failed",
        classification: control.classification,
        outcome: "failed",
        lastKnownStatus: "forking",
        attemptCount: 1,
        code: control.code,
        pollingElapsedMs: 750,
      },
      validation: { checkedDatabaseCount: 0, checks: [] },
      cleanup: { attempted: true, clusterId: SYNTHETIC_FORK_ID, status: "deleted" },
    });
    expect(result.record.forkStatusReadFailure.pollingFinishedAt).not.toBeNull();
    expect(result.record.errors).toContain(
      JSON.stringify({
        classification: "fork-status-read-failed",
        code: control.code,
      }),
    );
    expect(calls.filter((args) => args[1] === "delete")).toEqual([
      ["databases", "delete", SYNTHETIC_FORK_ID, "--force"],
    ]);
    expect(JSON.stringify(result.record)).not.toMatch(
      /validation-failed|synthetic-secret|provider-body|private|api\.synthetic\.invalid|Forbidden/,
    );
  });

  it("keeps the first status-read cause visible when synthetic fork cleanup also fails", async () => {
    let currentMs = 0;
    const cleanupFailure = Object.assign(new Error("cleanup token=synthetic-secret"), { status: 502 });
    const result = await performDigitalOceanDatabaseRestoreDrill(
      baseOptions,
      trustedDependencies({
        now: () => currentMs,
        execFile: async (_command, args) => {
          if (args[1] === "fork") return { stdout: "" };
          if (args[1] === "list") {
            return {
              stdout: `${SYNTHETIC_FORK_ID}\tcs-stg-drill-20260703-987654321-2\tforking\t2026-07-03T07:23:01Z\n`,
            };
          }
          if (args[1] === "get") {
            currentMs += 500;
            return await realDoctlFailure(
              "Error: GET https://api.synthetic.invalid/v2/databases/private: 403 Forbidden\n" +
                "token=synthetic-secret",
            );
          }
          if (args[1] === "delete") throw cleanupFailure;
          throw new Error(`Unexpected synthetic command: ${args.join(" ")}`);
        },
      }),
    );

    expect(result.record.forkStatusReadFailure).toMatchObject({
      stage: "fork-status-read-failed",
      classification: "permanent",
      outcome: "failed",
    });
    expect(result.record.cleanup).toMatchObject({ status: "delete-failed" });
    expect(result.record.errors).toEqual([
      '{"classification":"fork-status-read-failed","code":"doctl-http-403"}',
      '{"classification":"restore-drill-fork-delete-failed","status":502}',
    ]);
    expect(JSON.stringify(result.record)).not.toMatch(/api\.synthetic\.invalid|private|Forbidden|synthetic-secret/);
  });

  it("retains timeout semantics when transient status reads exhaust the existing deadline", async () => {
    const calls = [];
    const sleeps = [];
    let currentMs = 0;
    const result = await performDigitalOceanDatabaseRestoreDrill(
      { ...baseOptions, forkTimeoutMs: 65_000, forkPollIntervalMs: 30_000 },
      trustedDependencies({
        now: () => currentMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          currentMs += ms;
        },
        execFile: async (_command, args) => {
          calls.push(args);
          if (args[1] === "fork") return { stdout: "" };
          if (args[1] === "list") {
            return {
              stdout: `${SYNTHETIC_FORK_ID}\tcs-stg-drill-20260703-987654321-2\tforking\t2026-07-03T07:23:01Z\n`,
            };
          }
          if (args[1] === "get") {
            return await realDoctlFailure(
              "Error: GET https://api.synthetic.invalid/v2/databases/private: 503 Service Unavailable\n" +
                "token=synthetic-secret",
            );
          }
          if (args[1] === "delete") return { stdout: "" };
          throw new Error(`Unexpected synthetic command: ${args.join(" ")}`);
        },
      }),
    );

    expect(sleeps).toEqual([30_000, 30_000, 5_000]);
    expect(calls.filter((args) => args[1] === "get")).toHaveLength(3);
    expect(result.record.forkStatusReadFailure).toMatchObject({
      stage: "fork-status-read-failed",
      classification: "transient",
      outcome: "failed",
      lastKnownStatus: "forking",
      attemptCount: 3,
      code: "doctl-http-503",
      pollingElapsedMs: 65_000,
    });
    expect(result.record.errors).toEqual([
      "Timed out waiting for staging restore drill fork 'cs-stg-drill-20260703-987654321-2' to become online.",
      `last observed cluster id: ${SYNTHETIC_FORK_ID}`,
      "last observed status: forking",
    ]);
    expect(result.record.cleanup.status).toBe("deleted");
    expect(JSON.stringify(result.record)).not.toMatch(
      /api\.synthetic\.invalid|private|Service Unavailable|synthetic-secret/,
    );
  });

  it("fails closed before calling doctl outside staging", async () => {
    const result = await performDigitalOceanDatabaseRestoreDrill(
      { ...baseOptions, environment: "production" },
      trustedDependencies({
        execFile: async () => {
          throw new Error("doctl should not be called");
        },
      }),
    );

    expect(result.passesRestoreDrillGate).toBe(false);
    expect(result.record.cleanup.attempted).toBe(false);
    expect(result.record.errors).toContain(
      "DigitalOcean database restore drill is staging-only; DEPLOYMENT_ENVIRONMENT must be staging.",
    );
  });

  it("parses CLI and environment options", () => {
    const options = parseDigitalOceanDatabaseRestoreDrillArgs(["--source-cluster-id", "db-cli"], {
      DIGITALOCEAN_DATABASE_RESTORE_DRILL_OUT: "artifacts/database-restore-drill/evidence.json",
      DIGITALOCEAN_ACCESS_TOKEN: "token-value",
      MANAGED_POSTGRES_CA_PATH: "/runner/restore-drill-ca.pem",
      DEPLOYMENT_ENVIRONMENT: "staging",
      GITHUB_RUN_ID: "111",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SHA: "b".repeat(40),
      RESTORE_DRILL_DATABASE_CHECKS:
        "catalog:chase_sets_staging_catalog,control:chase_sets_staging_control:database-only",
    });

    expect(options).toMatchObject({
      outPath: "artifacts/database-restore-drill/evidence.json",
      sourceClusterId: "db-cli",
      digitalOceanToken: "token-value",
      caPath: "/runner/restore-drill-ca.pem",
      environment: "staging",
      workflowRunId: "111",
      workflowRunAttempt: "1",
      commitSha: "b".repeat(40),
      databaseChecks: [
        { contextName: "catalog", databaseName: "chase_sets_staging_catalog", eventStoreTables: true },
        { contextName: "control", databaseName: "chase_sets_staging_control", eventStoreTables: false },
      ],
    });
  });

  it("discovers default restore checks from the fork database catalog", async () => {
    const checks = await discoverForkDatabaseChecks({
      connectionUri:
        "postgresql://doadmin:super-secret@fork.example.com:25060/defaultdb?sslmode=verify-full&sslrootcert=%2Frunner%2Fca.pem&uselibpqcompat=true",
      certificate: "test-ca",
      ClientClass: fakeClientClass({
        queryOverrides: {
          "FROM pg_database": [
            { database_name: "chase_sets_staging_auth" },
            { database_name: "chase_sets_staging_control" },
            { database_name: "chase_sets_staging_platform_ops" },
            { database_name: "chase_sets_staging_public_presence" },
          ],
        },
      }),
    });

    expect(checks).toEqual([
      { contextName: "auth", databaseName: "chase_sets_staging_auth", eventStoreTables: true },
      { contextName: "control", databaseName: "chase_sets_staging_control", eventStoreTables: false },
      {
        contextName: "platform-operations",
        databaseName: "chase_sets_staging_platform_ops",
        eventStoreTables: true,
      },
      {
        contextName: "public-presence",
        databaseName: "chase_sets_staging_public_presence",
        eventStoreTables: true,
      },
    ]);
  });

  it("uses discovered fork databases for default validation instead of hardcoded topology", async () => {
    const result = await performDigitalOceanDatabaseRestoreDrill(
      { ...baseOptions, databaseChecks: null },
      trustedDependencies({
        now: clock([0, 1000, 2000, 3000]),
        execFile: async (_command, args) => {
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list") {
            return {
              stdout: "db-drill\tcs-stg-drill-20260703-987654321-2\tonline\t2026-07-03T07:26:05Z\n",
            };
          }
          if (args[1] === "connection") {
            return { stdout: "postgresql://doadmin:super-secret@fork.example.com:25060/defaultdb?sslmode=require\n" };
          }
          if (args[1] === "delete") {
            return { stdout: "" };
          }
          throw new Error(`Unexpected command: ${args.join(" ")}`);
        },
        Client: fakeClientClass({
          queryOverrides: {
            "FROM pg_database": [
              { database_name: "chase_sets_staging_auth" },
              { database_name: "chase_sets_staging_control" },
            ],
          },
        }),
      }),
    );

    expect(result.passesRestoreDrillGate).toBe(true);
    expect(result.record.validation).toMatchObject({
      expectedDatabaseCount: 2,
      checkedDatabaseCount: 2,
    });
    expect(result.record.validation.checks.map((check) => check.contextName)).toEqual(["auth", "control"]);
    expect(result.record.errors).toEqual([]);
  });

  it("defaults to a 75-minute fork availability budget", () => {
    expect(parseDigitalOceanDatabaseRestoreDrillArgs([], {}).forkTimeoutMs).toBe(75 * 60 * 1000);
    expect(DEFAULT_STAGING_RESTORE_DRILL_FORK_TIMEOUT_MS).toBe(75 * 60 * 1000);
  });

  it("keeps default staging database checks aligned with Terraform names", () => {
    expect(DEFAULT_STAGING_DATABASE_CHECKS.map((check) => check.contextName)).toEqual([
      "auth",
      "catalog",
      "checkout",
      "commercial-terms",
      "control",
      "discovery",
      "fulfillment",
      "identity",
      "inventory",
      "marketplace",
      "notifications",
      "ordering",
      "payments",
      "platform-operations",
      "pricing",
      "public-presence",
      "settlement",
    ]);
    expect(DEFAULT_STAGING_DATABASE_CHECKS).toContainEqual({
      contextName: "platform-operations",
      databaseName: "chase_sets_staging_platform_ops",
      eventStoreTables: true,
    });
  });

  it("builds bounded drill fork names and rewrites fork URLs per database", () => {
    expect(buildStagingRestoreDrillName(baseOptions)).toBe(`${STAGING_RESTORE_DRILL_PREFIX}20260703-987654321-2`);
    expect(
      databaseUrlForDatabase(
        "postgresql://doadmin:secret@fork.example.com:25060/defaultdb?sslmode=require",
        "chase_sets_staging_catalog",
      ),
    ).toBe("postgresql://doadmin:secret@fork.example.com:25060/chase_sets_staging_catalog?sslmode=require");
  });

  it("uses DigitalOcean-compatible TLS settings for restored fork validation", async () => {
    const configs = [];
    const result = await performDigitalOceanDatabaseRestoreDrill(
      baseOptions,
      trustedDependencies({
        now: clock([0, 1000, 2000, 3000]),
        execFile: async (_command, args) => {
          if (args[1] === "fork") {
            return { stdout: "" };
          }
          if (args[1] === "list") {
            return {
              stdout: "db-drill\tcs-stg-drill-20260703-987654321-2\tonline\t2026-07-03T07:26:05Z\n",
            };
          }
          if (args[1] === "connection") {
            return { stdout: "postgresql://doadmin:super-secret@fork.example.com:25060/defaultdb?sslmode=require\n" };
          }
          if (args[1] === "delete") {
            return { stdout: "" };
          }
          throw new Error(`Unexpected command: ${args.join(" ")}`);
        },
        Client: fakeClientClass({
          onConstruct: (config) => configs.push(config),
        }),
      }),
    );

    expect(result.passesRestoreDrillGate).toBe(true);
    expect(configs).toHaveLength(2);
    for (const config of configs) {
      expect(config.connectionString).toContain("sslmode=verify-full");
      expect(config.connectionString).toContain("sslrootcert=%2Frunner%2Ftemp%2Fdigitalocean-managed-postgres-ca.pem");
      expect(config.connectionString).toContain("uselibpqcompat=true");
      expect(config.ssl).toEqual({ rejectUnauthorized: true, ca: expect.stringContaining("BEGIN CERTIFICATE") });
    }
  });

  it("discovers production context databases only when production is named", async () => {
    const catalog = [
      { database_name: "chase_sets_production_auth" },
      { database_name: "chase_sets_production_control" },
      { database_name: "chase_sets_production_platform_ops" },
      { database_name: "chase_sets_staging_auth" },
    ];
    const discover = (environment) =>
      discoverForkDatabaseChecks({
        connectionUri: "postgresql://doadmin:super-secret@fork.example.com:25060/defaultdb?sslmode=require",
        certificate: "test-ca",
        environment,
        ClientClass: fakeClientClass({ queryOverrides: { "FROM pg_database": catalog } }),
      });

    expect(await discover("production")).toEqual([
      { contextName: "auth", databaseName: "chase_sets_production_auth", eventStoreTables: true },
      { contextName: "control", databaseName: "chase_sets_production_control", eventStoreTables: false },
      {
        contextName: "platform-operations",
        databaseName: "chase_sets_production_platform_ops",
        eventStoreTables: true,
      },
    ]);
    expect(await discover(undefined)).toEqual([
      { contextName: "auth", databaseName: "chase_sets_staging_auth", eventStoreTables: true },
    ]);
    await expect(discover("preview")).rejects.toThrow("supports only staging and production");
  });

  it("validates an existing production recovery cluster over verified TLS without creating or deleting anything", async () => {
    const doctlCalls = [];
    const configs = [];
    const caWrites = [];
    const caRemovals = [];
    const result = await validateRecoveredDatabaseCluster(
      { ...recoveredOptions },
      trustedDependencies({
        fetchManagedPostgresCa: async (request) => {
          expect(request).toEqual({ clusterId: "db-recovered", digitalOceanToken: "token-value" });
          return "-----BEGIN CERTIFICATE-----\ntest-ca\n-----END CERTIFICATE-----\n";
        },
        writeManagedPostgresCa: async (caPath) => caWrites.push(caPath),
        rm: async (caPath, options) => caRemovals.push([caPath, options]),
        execFile: async (_command, args) => {
          doctlCalls.push(args.slice(0, 2).join(" "));
          if (args[1] === "connection") {
            expect(args).toEqual(["databases", "connection", "db-recovered", "--format", "URI", "--no-header"]);
            return { stdout: "postgresql://doadmin:super-secret@fork.example.com:25060/defaultdb?sslmode=require\n" };
          }
          throw new Error(`Unexpected command: ${args.join(" ")}`);
        },
        Client: fakeClientClass({
          onConstruct: (config) => configs.push(config),
          queryOverrides: {
            "FROM pg_database": [
              { database_name: "chase_sets_production_catalog" },
              { database_name: "chase_sets_production_control" },
            ],
          },
        }),
      }),
    );

    expect(result.passesValidation).toBe(true);
    expect(result.record).toEqual({
      environment: "production",
      clusterId: "db-recovered",
      expectedDatabaseCount: 2,
      checkedDatabaseCount: 2,
      failures: [],
      errors: [],
      result: "success",
    });
    expect(doctlCalls).toEqual(["databases connection"]);
    expect(caWrites).toEqual([recoveredOptions.caPath]);
    expect(caRemovals).toEqual([[recoveredOptions.caPath, { force: true }]]);
    expect(configs).toHaveLength(3);
    for (const config of configs) {
      expect(config.connectionString).toContain("sslmode=verify-full");
      expect(config.connectionString).toContain("sslrootcert=%2Frunner%2Ftemp%2Frecovery-ca.pem");
      expect(config.ssl).toEqual({ rejectUnauthorized: true, ca: expect.stringContaining("BEGIN CERTIFICATE") });
    }
    expect(JSON.stringify(result.record)).not.toContain("super-secret");
  });

  it("fails a recovered cluster whose database is missing event-store tables, and one with no context databases", async () => {
    const execFile = async (_command, args) => {
      if (args[1] === "connection") {
        return { stdout: "postgresql://doadmin:super-secret@fork.example.com:25060/defaultdb?sslmode=require\n" };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    };
    const missingTables = await validateRecoveredDatabaseCluster(
      { ...recoveredOptions },
      trustedDependencies({
        execFile,
        Client: fakeClientClass({
          queryOverrides: {
            "FROM pg_database": [{ database_name: "chase_sets_production_catalog" }],
            to_regclass: [{ streams_table: "event_store_streams", events_table: null }],
          },
        }),
      }),
    );

    expect(missingTables.passesValidation).toBe(false);
    expect(missingTables.record.result).toBe("failure");
    expect(missingTables.record.failures).toEqual([
      {
        contextName: "catalog",
        databaseName: "chase_sets_production_catalog",
        errors: [JSON.stringify({ classification: "restore-drill-database-validation-failed" })],
      },
    ]);

    const stagingOnly = await validateRecoveredDatabaseCluster(
      { ...recoveredOptions },
      trustedDependencies({
        execFile,
        Client: fakeClientClass({
          queryOverrides: { "FROM pg_database": [{ database_name: "chase_sets_staging_catalog" }] },
        }),
      }),
    );

    expect(stagingOnly.passesValidation).toBe(false);
    expect(stagingOnly.record.errors).toEqual([JSON.stringify({ classification: "context-databases-not-discovered" })]);
    expect(JSON.stringify(stagingOnly.record)).not.toContain("super-secret");
  });

  it("refuses recovered-cluster validation before any provider call when its inputs are incomplete", async () => {
    const untouched = () => {
      throw new Error("no provider call expected");
    };
    const result = await validateRecoveredDatabaseCluster(
      { doctlPath: SYNTHETIC_DOCTL_PATH, environment: "preview" },
      { execFile: untouched, fetchManagedPostgresCa: untouched, writeManagedPostgresCa: untouched, rm: untouched },
    );

    expect(result.passesValidation).toBe(false);
    expect(result.record.errors).toEqual([
      "--environment must be staging or production.",
      "--cluster-id is required.",
      "DIGITALOCEAN_ACCESS_TOKEN is required.",
      "MANAGED_POSTGRES_CA_PATH or --ca-path is required.",
    ]);
  });

  it("parses recovered-cluster validation options without defaulting the environment", () => {
    expect(
      parseRecoveredDatabaseValidationArgs(
        ["--cluster-id", "db-recovered", "--environment", "production", "--ca-path", "/tmp/recovery-ca.pem"],
        { DIGITALOCEAN_ACCESS_TOKEN: "token-value", DEPLOYMENT_ENVIRONMENT: "staging" },
      ),
    ).toEqual({
      doctlPath: "doctl",
      clusterId: "db-recovered",
      digitalOceanToken: "token-value",
      caPath: "/tmp/recovery-ca.pem",
      environment: "production",
      databaseChecks: null,
    });
    expect(parseRecoveredDatabaseValidationArgs([], {}).environment).toBeNull();
  });
});

function fakeClientClass(options = {}) {
  const queryOverrides = options.queryOverrides ?? {};
  const onConstruct = options.onConstruct ?? (() => undefined);
  return class FakeClient {
    constructor(config) {
      onConstruct(config);
      this.config = config;
      this.databaseName = decodeURIComponent(new URL(config.connectionString).pathname.slice(1));
    }

    async connect() {}

    async query(sql) {
      const override = Object.entries(queryOverrides).find(([needle]) => sql.includes(needle));
      if (override) {
        return { rows: override[1] };
      }
      if (sql.includes("current_database()")) {
        return { rows: [{ database_name: this.databaseName }] };
      }
      if (sql.includes("to_regclass")) {
        return { rows: [{ streams_table: "event_store_streams", events_table: "event_store_events" }] };
      }
      if (sql.includes("COUNT(*)")) {
        return { rows: [{ row_count: "3" }] };
      }
      if (sql.includes("MAX(global_position)")) {
        return { rows: [{ max_global_position: "42" }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }

    async end() {}
  };
}

function clock(values) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

async function realDoctlFailure(stderr) {
  return await realExecFile(process.execPath, [
    "-e",
    `process.stderr.write(${JSON.stringify(stderr)}); process.exit(1);`,
  ]);
}
