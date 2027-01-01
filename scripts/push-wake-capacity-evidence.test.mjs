import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPushWakeCapacityEvidence,
  kedaScalerSessions,
  loadPushWakeCapacityInputs,
  NATIVE_HOST_PASS_SESSIONS,
  parseSourceContextWakeRegistryEntries,
  PUSH_WAKE_CAPACITY_EVIDENCE_VERSION,
  readApiWaiterListeners,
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
    // Catalog holds three listeners per API process and each other waiter context one.
    expect(evidence.terraformDefaults.apiWaiterListenersPerProcess).toBe(6);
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
    // The API's listener pool cap 2 on 2 replicas, one listener on each of KEDA's 2 workers,
    // and KEDA's own 2 sessions; a rollout runs two generations of each.
    expect(evidence.environments.staging.directWorkSignals).toEqual({
      apiPoolMax: 2,
      apiInstances: 2,
      api: 4,
      workerPoolMax: 1,
      workerInstances: 2,
      worker: 2,
      kedaScaler: 2,
      steadyState: 8,
      deployOverlap: 16,
    });
    expect(evidence.environments.staging.steadyState).toMatchObject({
      base: 67,
      locks: 4,
      total: 71,
      limit: 394,
      headroom: 323,
    });
    // Runtime-only rolling overlap: the envelope adds worker startup pools.
    expect(evidence.environments.staging.deployOverlap).toMatchObject({
      base: 94,
      locks: 8,
      total: 102,
      limit: 394,
      headroom: 292,
      upgradeTriggerHeadroom: 213,
      allowance: null,
      additionalDirectListenerContextsBeforeUpgradeTrigger: 100,
    });
    expect(evidence.terraformDefaults.doksStagingWorkerDatabasePoolMax).toBe(14);
    expect(evidence.environments.doksStaging).toMatchObject({
      queryConnectionMode: "transaction-pool",
      apiPoolDemand: 12,
      workerPoolDemand: 14,
      upgradeTriggerPercent: 80,
      upgradeTrigger: 315,
      apiWaiterListenerDemand: 12,
      workerCapacity: {
        previousDatabasePoolMax: 10,
        databasePoolMax: 14,
        configuredRunnerConcurrency: 12,
        wakeMaxConcurrentRunners: 3,
        wakeStandardLaneRunnerCount: 2,
        steadyStatePoolDelta: 0,
        deployOverlapPoolDelta: 0,
      },
      steadyState: { base: 67, locks: 4, total: 71, limit: 394, headroom: 323 },
      deployOverlap: {
        base: 94,
        locks: 8,
        total: 102,
        limit: 394,
        headroom: 292,
        allowance: null,
        additionalDirectListenerContextsBeforeUpgradeTrigger: 100,
      },
    });
    // #4655 converged production query traffic onto managed transaction pools:
    // production now uses the PgBouncer server-side allocation branch (summed
    // production pool sizes = 33) instead of direct database bindings, so
    // apiPoolDemand/workerPoolDemand are client-side only. What still grows with
    // instances is direct: per API process 6 waiters, 2 work-signal listeners and
    // 2 Auth locks, and per worker 1 work-signal listener. The listener room also
    // leaves the native host its 14 sessions, so none fits before the trigger.
    expect(evidence.environments.production).toMatchObject({
      apiPoolDemand: 6,
      workerPoolDemand: 10,
      pgbouncerServerBackendAllocation: 33,
      upgradeTriggerPercent: 80,
      upgradeTrigger: 75,
      apiWaiterListenerDemand: 6,
      authPendingRegistrationLocks: { poolMax: 2, apiInstances: 1, steadyState: 2, deployOverlap: 4 },
      directWorkSignals: { api: 2, worker: 1, kedaScaler: 0, steadyState: 3, deployOverlap: 6 },
      steadyState: { base: 49, locks: 2, total: 51, limit: 94, headroom: 43 },
      deployOverlap: {
        base: 65,
        locks: 4,
        total: 69,
        limit: 94,
        headroom: 25,
        upgradeTriggerHeadroom: 6,
        allowance: null,
        additionalDirectListenerContextsAtCurrentTier: 6,
        additionalDirectListenerContextsBeforeUpgradeTrigger: 0,
      },
    });
  });

  it("drops below the pinned totals when any direct listener source is left out", () => {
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
    expect(totals({})).toEqual({ doksStaging: [71, 102], production: [51, 69] });
    expect(totals({ apiWaiterListeners: 0 })).toEqual({ doksStaging: [59, 78], production: [45, 57] });
    expect(totals({ apiWorkSignalPoolMax: 0 })).toEqual({ doksStaging: [67, 94], production: [49, 65] });
    expect(totals({ workerWorkSignalPoolMax: 0 })).toEqual({ doksStaging: [69, 98], production: [50, 67] });
    expect(totals({ stagingKedaScalerSessions: 0 })).toEqual({ doksStaging: [69, 98], production: [51, 69] });
    for (const apiWaiterListeners of [NaN, undefined, -1]) {
      expect(() => totals({ apiWaiterListeners })).toThrow("API waiter demand is unverified");
    }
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

  it("reads each listener pool cap only from the construction it budgets", () => {
    const contextPoolsSource = readFileSync(resolve("infrastructure/platform-runtime/context-pools.ts"), "utf8");
    const apiDatabasePoolsSource = readFileSync(resolve("deployables/platform-api/src/database-pools.ts"), "utf8");
    const api = { apiDatabasePoolsSource, contextPoolsSource, databasePoolMax: 6 };
    const waiterContexts = ["catalog", "discovery", "inventory", "marketplace"];
    const workSignals = (overrides = {}) => readApiWorkSignalPoolMax({ ...api, directUrlBound: true, ...overrides });
    const waiters = (overrides = {}) => readApiWaiterListeners({ ...api, waiterContexts, ...overrides });
    expect([workSignals(), waiters()]).toEqual([2, 6]);
    // Without the direct URL the listeners fall back to the pooled control pool.
    expect(workSignals({ directUrlBound: false })).toBe(0);
    // A smaller configured pool maximum still wins, and an unreadable one is unverified.
    expect([workSignals({ databasePoolMax: 1 }), waiters({ databasePoolMax: 1 })]).toEqual([1, 4]);
    expect([workSignals({ databasePoolMax: NaN }), waiters({ databasePoolMax: NaN })]).toEqual([NaN, NaN]);
    // A waiter URL for a context with no cap would open a pool of the full configured size.
    expect(waiters({ waiterContexts: [...waiterContexts, "payments"] })).toBeNaN();

    // Caps the registry does not pass, or the context pools do not apply, bound nothing.
    const changed = (source, from, to) => {
      expect(source).toContain(from);
      return source.replace(from, to);
    };
    for (const overrides of [
      {
        contextPoolsSource: changed(
          contextPoolsSource,
          "workSignal: resolveListenerPool(workSignalDatabaseUrl),",
          "workSignal: resolvePool(workSignalDatabaseUrl),",
        ),
      },
      {
        contextPoolsSource: changed(
          contextPoolsSource,
          "{ ...poolOptions, max } : poolOptions",
          "poolOptions : poolOptions",
        ),
      },
      { apiDatabasePoolsSource: changed(apiDatabasePoolsSource, "    listenerPoolMax: {", "    ignored: {") },
    ]) {
      expect([workSignals(overrides), waiters(overrides)]).toEqual([NaN, NaN]);
    }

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
    // With the native host's 14 sessions, three more contexts fit the 94 limit but take a
    // production rollout past its 75 trigger.
    expect(evidence.expansionDecision.nativeHostPassSessions).toBe(NATIVE_HOST_PASS_SESSIONS);
    expect(evidence.expansionDecision.posture).toBe("hold-wave-2-direct-listeners-until-tier-or-overlap-decision");
    expect(evidence.expansionDecision.wave2DirectListenerExpansion).toMatchObject({
      additionalListenerContextCount: 3,
      additionalOverlapDemand: 6,
      expandedOverlapDemand: 89,
      fitsCurrentTier: true,
      upgradeTrigger: 75,
      fitsUpgradeTrigger: false,
      requiredDatabaseSize: "db-s-4vcpu-8gb",
    });
    expect(evidence.volumeLoadProofPosture.posture).toBe("not-proven-by-this-ci-evidence");

    const markdown = renderPushWakeCapacityMarkdown(evidence);
    expect(markdown).toContain(
      "Rolling-deploy overlap: 69/94 (base 65 + 4 Auth pending-registration direct locks; headroom 25)",
    );
    expect(markdown).toContain(
      "Rolling-deploy overlap: 102/394 (base 94 + 8 Auth pending-registration direct locks; headroom 292)",
    );
    expect(markdown).toContain(
      "Direct work-signal backends: 3 steady, 6 rolling (API 2 × 1, worker 1 × 1, KEDA scaler 0; two generations while rolling)",
    );
    expect(markdown).toContain(
      "Direct work-signal backends: 8 steady, 16 rolling (API 2 × 2, worker 1 × 2, KEDA scaler 2; two generations while rolling)",
    );
    expect(markdown).toContain(
      "Wave-2 rolling-deploy overlap: 89/94 (above the 75 tier-upgrade trigger; counts 14 native host sessions the totals above leave out)",
    );
    expect(markdown).toContain("Tier-upgrade trigger: 315/394 (80%; headroom 213, no allowance)");
    expect(markdown).toContain("Worker pool: 10 -> 14; wake max 3; standard lane 2");
    expect(markdown).toContain("Query connection mode: `transaction-pool`");
    expect(markdown).toContain("Tier-upgrade trigger: 75/94 (80%; headroom 6, no allowance)");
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
      total: 102,
      limit: 94,
      fits: false,
      upgradeTriggerHeadroom: -19,
      additionalDirectListenerContextsBeforeUpgradeTrigger: 0,
      allowance: "Auth pending-registration direct locks",
    });
    expect(renderPushWakeCapacityMarkdown(evidence)).toContain(
      "Tier-upgrade trigger: 75/94 (80%; non-lock headroom -19, allowance `Auth pending-registration direct locks`)",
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
    expect(threeLocks.environments.doksStaging.deployOverlap).toMatchObject({ base: 94, locks: 12, total: 106 });
    expect(threeLocks.environments.production.deployOverlap).toMatchObject({ base: 65, locks: 6, total: 71 });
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
