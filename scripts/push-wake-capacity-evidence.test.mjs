import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPushWakeCapacityEvidence,
  kedaScalerSessions,
  loadPushWakeCapacityInputs,
  parseSourceContextWakeRegistryEntries,
  PUSH_WAKE_CAPACITY_EVIDENCE_VERSION,
  readApiWorkSignalPoolMax,
  readPendingRegistrationLockPoolMax,
  readSourceContextWakeRegistryShards,
  readWorkerWorkSignalPoolMax,
  renderPushWakeCapacityMarkdown,
} from "./push-wake-capacity-evidence.mjs";
import {
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
} from "./render-platform-helm-values.mjs";

const temporaryDirectories = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("push wake capacity evidence", () => {
  it("computes current staging and production connection-budget posture from checked-in sources", () => {
    const input = loadPushWakeCapacityInputs();
    const evidence = buildPushWakeCapacityEvidence({ ...input, checkedAt: "2026-06-24T00:00:00.000Z" });

    expect(evidence.schemaVersion).toBe(PUSH_WAKE_CAPACITY_EVIDENCE_VERSION);
    expect(evidence.terraformDefaults.directListenerContexts).toEqual([
      "checkout",
      "identity",
      "inventory",
      "marketplace",
      "ordering",
      "payments",
      "public-presence",
    ]);
    expect(evidence.terraformDefaults.apiWaiterContexts).toEqual(["catalog", "discovery", "inventory", "marketplace"]);
    expect(evidence.terraformDefaults.connectionBudgetUpgradeTriggerPercent).toBe(80);
    expect(evidence.terraformDefaults.activeRegistryRelayContexts).toEqual([
      "catalog",
      "checkout",
      "commercial-terms",
      "identity",
      "inventory",
      "marketplace",
      "ordering",
      "payments",
      "platform-operations",
      "public-presence",
      "settlement",
    ]);

    expect(evidence.environments.staging).toMatchObject({ upgradeTriggerPercent: 80, upgradeTrigger: 315 });
    expect(evidence.environments.staging.authPendingRegistrationLocks).toEqual({
      poolMax: 2,
      apiInstances: 2,
      steadyState: 4,
      deployOverlap: 8,
    });
    // The API's pool cap 6 on 2 replicas, one listener on each of KEDA's 2 workers, and
    // KEDA's own 2 sessions; a rollout runs two generations of each.
    expect(evidence.environments.staging.directWorkSignals).toEqual({
      apiPoolMax: 6,
      apiInstances: 2,
      api: 12,
      workerPoolMax: 1,
      workerInstances: 2,
      worker: 2,
      kedaScaler: 2,
      steadyState: 16,
      deployOverlap: 32,
    });
    expect(evidence.environments.staging.steadyState).toMatchObject({
      base: 71,
      locks: 4,
      total: 75,
      limit: 394,
      headroom: 319,
    });
    // Runtime-only rolling overlap: the envelope adds worker startup pools.
    expect(evidence.environments.staging.deployOverlap).toMatchObject({
      base: 102,
      locks: 8,
      total: 110,
      limit: 394,
      headroom: 284,
      upgradeTriggerHeadroom: 205,
      allowance: null,
      additionalDirectListenerContextsBeforeUpgradeTrigger: 102,
    });
    expect(evidence.terraformDefaults.doksStagingWorkerDatabasePoolMax).toBe(12);
    expect(evidence.environments.doksStaging).toMatchObject({
      queryConnectionMode: "transaction-pool",
      apiPoolDemand: 12,
      workerPoolDemand: 12,
      upgradeTriggerPercent: 80,
      upgradeTrigger: 315,
      apiWaiterListenerDemand: 8,
      workerCapacity: {
        previousDatabasePoolMax: 8,
        databasePoolMax: 12,
        configuredRunnerConcurrency: 12,
        wakeMaxConcurrentRunners: 3,
        wakeStandardLaneRunnerCount: 2,
        steadyStatePoolDelta: 0,
        deployOverlapPoolDelta: 0,
      },
      steadyState: { base: 71, locks: 4, total: 75, limit: 394, headroom: 319 },
      deployOverlap: {
        base: 102,
        locks: 8,
        total: 110,
        limit: 394,
        headroom: 284,
        allowance: null,
        additionalDirectListenerContextsBeforeUpgradeTrigger: 102,
      },
    });
    // #4655 converged production query traffic onto managed transaction pools:
    // production now uses the PgBouncer server-side allocation branch (summed
    // production pool sizes = 33) instead of direct database bindings, so
    // apiPoolDemand/workerPoolDemand are client-side only. What still grows with
    // instances is direct: per API process 4 waiters, 6 work-signal backends and
    // 2 Auth locks, and per worker 1 work-signal listener.
    expect(evidence.environments.production).toMatchObject({
      apiPoolDemand: 6,
      workerPoolDemand: 8,
      pgbouncerServerBackendAllocation: 33,
      upgradeTriggerPercent: 80,
      upgradeTrigger: 75,
      apiWaiterListenerDemand: 4,
      authPendingRegistrationLocks: { poolMax: 2, apiInstances: 1, steadyState: 2, deployOverlap: 4 },
      directWorkSignals: { api: 6, worker: 1, kedaScaler: 0, steadyState: 7, deployOverlap: 14 },
      steadyState: { base: 51, locks: 2, total: 53, limit: 94, headroom: 41 },
      deployOverlap: {
        base: 69,
        locks: 4,
        total: 73,
        limit: 94,
        headroom: 21,
        upgradeTriggerHeadroom: 2,
        allowance: null,
        additionalDirectListenerContextsAtCurrentTier: 10,
        additionalDirectListenerContextsBeforeUpgradeTrigger: 1,
      },
    });
  });

  it("drops below the pinned totals when either direct work-signal source is left out", () => {
    const input = loadPushWakeCapacityInputs();
    const totals = (overrides) => {
      const { environments } = buildPushWakeCapacityEvidence({
        ...input,
        defaults: { ...input.defaults, ...overrides },
      });
      return Object.fromEntries(
        ["doksStaging", "production"].map((name) => [
          name,
          [environments[name].steadyState.total, environments[name].deployOverlap.total],
        ]),
      );
    };
    expect(totals({})).toEqual({ doksStaging: [75, 110], production: [53, 73] });
    expect(totals({ apiWorkSignalPoolMax: 0 })).toEqual({ doksStaging: [63, 86], production: [47, 61] });
    expect(totals({ workerWorkSignalPoolMax: 0 })).toEqual({ doksStaging: [73, 106], production: [52, 71] });
    expect(totals({ stagingKedaScalerSessions: 0 })).toEqual({ doksStaging: [73, 106], production: [53, 73] });
    for (const key of [
      "apiWorkSignalPoolMax",
      "workerWorkSignalPoolMax",
      "stagingKedaScalerSessions",
      "productionKedaScalerSessions",
    ]) {
      expect(() => totals({ [key]: NaN }), key).toThrow("work-signal demand is unverified");
      expect(() => totals({ [key]: undefined }), key).toThrow("work-signal demand is unverified");
    }
  });

  it("reads each work-signal pool cap only from the construction it budgets", () => {
    const contextPoolsSource = readFileSync(resolve("infrastructure/platform-runtime/context-pools.ts"), "utf8");
    const api = { contextPoolsSource, directUrlBound: true, databasePoolMax: 6 };
    expect(readApiWorkSignalPoolMax(api)).toBe(6);
    // Without the direct URL the pool is the pooled control one.
    expect(readApiWorkSignalPoolMax({ ...api, directUrlBound: false })).toBe(0);
    expect(readApiWorkSignalPoolMax({ ...api, databasePoolMax: NaN })).toBeNaN();
    expect(
      readApiWorkSignalPoolMax({
        ...api,
        contextPoolsSource: contextPoolsSource.replace("workSignal: resolvePool(", "workSignal: createOtherPool("),
      }),
    ).toBeNaN();

    const workerSource = readFileSync(resolve("deployables/platform-worker/src/database-pools.ts"), "utf8");
    expect(readWorkerWorkSignalPoolMax(workerSource)).toBe(1);
    expect(
      readWorkerWorkSignalPoolMax(
        workerSource.replace("max: WORKER_WORK_SIGNAL_LISTENER_POOL_MAX,", "max: config.pool.max,"),
      ),
    ).toBeNaN();
  });

  it("counts two KEDA sessions per rendered PostgreSQL trigger and none where autoscaling is off", () => {
    const base = buildPlatformHelmValues();
    const staging = buildPlatformHelmStagingValues();
    expect(kedaScalerSessions(base, staging)).toBe(2);
    expect(kedaScalerSessions(base, buildPlatformHelmProductionValues())).toBe(0);
    expect(kedaScalerSessions(base, undefined)).toBe(0);
    // Helm keeps the base trigger list when an environment only switches autoscaling on.
    const enabled = { components: { "platform-worker": { autoscaling: { enabled: true } } } };
    expect(kedaScalerSessions(base, enabled)).toBe(2);
    const [trigger] = staging.components["platform-worker"].autoscaling.triggers;
    const withTriggers = (triggers) => ({
      components: { "platform-worker": { autoscaling: { enabled: true, triggers } } },
    });
    expect(kedaScalerSessions(base, withTriggers([trigger, trigger, { type: "cron" }]))).toBe(4);
    expect(() => kedaScalerSessions(base, withTriggers([]))).toThrow("without a trigger list");
  });

  it("records the wave-2 listener tier decision without claiming live volume proof", () => {
    const input = loadPushWakeCapacityInputs();
    const evidence = buildPushWakeCapacityEvidence({ ...input, checkedAt: "2026-06-24T00:00:00.000Z" });

    expect(evidence.registryToInfrastructureGap.activeRelayContextsWithoutDirectListenerUrls).toEqual([
      "catalog",
      "commercial-terms",
      "platform-operations",
      "settlement",
    ]);
    expect(evidence.registryToInfrastructureGap.wave2ContextsWithoutDirectListenerUrls).toEqual([
      "catalog",
      "commercial-terms",
      "fulfillment",
    ]);
    // Three more contexts fit the 94 limit but take a production rollout past its 75 trigger.
    expect(evidence.expansionDecision.posture).toBe("hold-wave-2-direct-listeners-until-tier-or-overlap-decision");
    expect(evidence.expansionDecision.wave2DirectListenerExpansion).toMatchObject({
      additionalListenerContextCount: 3,
      additionalOverlapDemand: 6,
      expandedOverlapDemand: 79,
      fitsCurrentTier: true,
      upgradeTrigger: 75,
      fitsUpgradeTrigger: false,
      requiredDatabaseSize: "db-s-4vcpu-8gb",
    });
    expect(evidence.volumeLoadProofPosture.posture).toBe("not-proven-by-this-ci-evidence");

    const markdown = renderPushWakeCapacityMarkdown(evidence);
    expect(markdown).toContain(
      "Rolling-deploy overlap: 73/94 (base 69 + 4 Auth pending-registration direct locks; headroom 21)",
    );
    expect(markdown).toContain(
      "Rolling-deploy overlap: 110/394 (base 102 + 8 Auth pending-registration direct locks; headroom 284)",
    );
    expect(markdown).toContain(
      "Direct work-signal backends: 7 steady, 14 rolling (API 6 × 1, worker 1 × 1, KEDA scaler 0; two generations while rolling)",
    );
    expect(markdown).toContain(
      "Direct work-signal backends: 16 steady, 32 rolling (API 6 × 2, worker 1 × 2, KEDA scaler 2; two generations while rolling)",
    );
    expect(markdown).toContain("Wave-2 rolling-deploy overlap: 79/94 (above the 75 tier-upgrade trigger)");
    expect(markdown).toContain("Tier-upgrade trigger: 315/394 (80%; headroom 205, no allowance)");
    expect(markdown).toContain("Worker pool: 8 -> 12; wake max 3; standard lane 2");
    expect(markdown).toContain("Query connection mode: `transaction-pool`");
    expect(markdown).toContain("Tier-upgrade trigger: 75/94 (80%; headroom 2, no allowance)");
    expect(markdown).toContain("Posture: **hold-wave-2-direct-listeners-until-tier-or-overlap-decision**");
    expect(markdown).toContain("Production-like volume load proof for #1363 still requires live load evidence");
  });

  it("shows that staging no longer fits a four GiB deployment, whose allowance covers only locks", () => {
    const input = loadPushWakeCapacityInputs();
    const evidence = buildPushWakeCapacityEvidence({
      ...input,
      defaults: { ...input.defaults, stagingDatabaseSize: "db-s-2vcpu-4gb" },
    });
    expect(evidence.environments.doksStaging.deployOverlap).toMatchObject({
      total: 110,
      limit: 94,
      fits: false,
      upgradeTriggerHeadroom: -27,
      additionalDirectListenerContextsBeforeUpgradeTrigger: 0,
      allowance: "Auth pending-registration direct locks",
    });
    expect(renderPushWakeCapacityMarkdown(evidence)).toContain(
      "Tier-upgrade trigger: 75/94 (80%; non-lock headroom -27, allowance `Auth pending-registration direct locks`)",
    );
    expect(evidence.environments.production.deployOverlap.allowance).toBeNull();
  });

  it("budgets the verified sixteen GiB staging tier", () => {
    const input = loadPushWakeCapacityInputs();
    const evidence = buildPushWakeCapacityEvidence({
      ...input,
      defaults: { ...input.defaults, stagingDatabaseSize: "db-s-6vcpu-16gb" },
    });
    expect(evidence.environments.staging).toMatchObject({
      limit: 394,
      upgradeTrigger: 315,
    });
  });

  it("counts the Auth lock pool only from a factory that applies its cap after every override", () => {
    const source = readFileSync(resolve("deployables/platform-api/src/database-pools.ts"), "utf8");
    expect(readPendingRegistrationLockPoolMax(source)).toBe(2);
    expect(
      readPendingRegistrationLockPoolMax(
        source.replace(
          "...defined, max: PENDING_REGISTRATION_LOCK_POOL_MAX }",
          "max: PENDING_REGISTRATION_LOCK_POOL_MAX, ...defined }",
        ),
      ),
    ).toBeNaN();
    expect(
      readPendingRegistrationLockPoolMax(
        source.replace("PENDING_REGISTRATION_LOCK_POOL_MAX = 2;", "PENDING_REGISTRATION_LOCK_POOL_MAX = 0;"),
      ),
    ).toBeNaN();

    const input = loadPushWakeCapacityInputs();
    expect(() =>
      buildPushWakeCapacityEvidence({
        ...input,
        defaults: { ...input.defaults, authPendingRegistrationLockPoolMax: NaN },
      }),
    ).toThrow("lock pool cap is unverified");
    const threeLocks = buildPushWakeCapacityEvidence({
      ...input,
      defaults: { ...input.defaults, authPendingRegistrationLockPoolMax: 3 },
    });
    expect(threeLocks.environments.doksStaging.deployOverlap).toMatchObject({ base: 102, locks: 12, total: 114 });
    expect(threeLocks.environments.production.deployOverlap).toMatchObject({ base: 69, locks: 6, total: 75 });
  });

  it("parses registry entries without importing TypeScript runtime code", () => {
    const entries = parseSourceContextWakeRegistryEntries(`
      registryEntry({
        sourceContextName: "catalog",
        rolloutState: "staging-enabled",
        rolloutWave: "wave-2-commerce-dependencies",
        enablement: {
          eventStoreWakeNotifications: true,
          relayFanOut: true,
        },
      }),
      registryEntry({
        sourceContextName: "auth",
        rolloutState: "not-eligible",
        rolloutWave: "wave-4-deferred-or-not-eligible",
        enablement: {
          eventStoreWakeNotifications: false,
          relayFanOut: false,
        },
      }),
    `);

    expect(entries).toEqual([
      {
        sourceContextName: "catalog",
        rolloutState: "staging-enabled",
        rolloutWave: "wave-2-commerce-dependencies",
        eventStoreWakeNotificationsEnabled: true,
        relayFanOutEnabled: true,
      },
      {
        sourceContextName: "auth",
        rolloutState: "not-eligible",
        rolloutWave: "wave-4-deferred-or-not-eligible",
        eventStoreWakeNotificationsEnabled: false,
        relayFanOutEnabled: false,
      },
    ]);
  });

  it("parses a per-context shard module whose entry is bound to an export", () => {
    // Shards assign the call to a named export, so the entry no longer starts
    // a line. The grammar must key off the `registryEntry({` call alone.
    expect(
      parseSourceContextWakeRegistryEntries(
        [
          'import { registryEntry } from "../source-context-wake-registry-entry";',
          "",
          "export const catalogWakeRegistryEntry = registryEntry({",
          '  sourceContextName: "catalog",',
          '  rolloutState: "staging-enabled",',
          '  rolloutWave: "wave-2-commerce-dependencies",',
          "  enablement: {",
          "    eventStoreWakeNotifications: true,",
          "    relayFanOut: true,",
          "  },",
          "});",
          "",
        ].join("\n"),
      ),
    ).toEqual([
      {
        sourceContextName: "catalog",
        rolloutState: "staging-enabled",
        rolloutWave: "wave-2-commerce-dependencies",
        eventStoreWakeNotificationsEnabled: true,
        relayFanOutEnabled: true,
      },
    ]);
  });

  it("reads every checked-in registry shard module from the shard directory", () => {
    const shardSources = readSourceContextWakeRegistryShards(
      resolve("infrastructure/platform-runtime/source-context-wake-registry"),
    );
    const entries = shardSources.flatMap((shardSource) => parseSourceContextWakeRegistryEntries(shardSource));

    expect(shardSources.length).toBeGreaterThan(0);
    expect(entries).toHaveLength(shardSources.length);
    expect(entries.map((entry) => entry.sourceContextName)).toContain("checkout");
    expect(new Set(entries.map((entry) => entry.sourceContextName)).size).toBe(entries.length);
  });

  it("writes a redacted JSON evidence record from the CLI", () => {
    const directory = mkdtempSync(join(tmpdir(), "push-wake-capacity-"));
    temporaryDirectories.push(directory);
    const outPath = join(directory, "evidence.json");

    execFileSync(
      process.execPath,
      ["./scripts/push-wake-capacity-evidence.mjs", "--checked-at", "2026-06-24T00:00:00.000Z", "--out", outPath],
      { stdio: "pipe" },
    );

    const evidence = JSON.parse(readFileSync(outPath, "utf8"));
    expect(evidence.redaction).toEqual({
      secrets: "not-read",
      databaseUrls: "not-read",
      liveEnvironmentAccess: "not-used",
    });
    expect(evidence.expansionDecision.recommendedDatabaseSize).toBe("db-s-4vcpu-8gb");
  });
});
