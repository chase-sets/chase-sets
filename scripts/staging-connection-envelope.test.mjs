import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  enforceStagingConnectionEnvelope,
  loadStagingConnectionEnvelopeInputs,
  nativeHostPassSessions,
  pendingRegistrationLockAllowanceLedgerRow,
} from "./staging-connection-envelope.mjs";

// Retain the original trigger and exception boundary tests independently of the live tier.
const fourGiB = () => ({ ...loadStagingConnectionEnvelopeInputs(), limit: 94, trigger: 75 });

// The fleet before the native host: no host, and Kubernetes' default 30 s grace.
const incumbent = () => ({
  ...fourGiB(),
  nativeCategoryHost: false,
  productionNativeCategoryHost: false,
  workerTerminationGraceSeconds: 30,
  productionWorkerTerminationGraceSeconds: 30,
});

describe("staging aggregate direct backend envelope", () => {
  it("bounds the actual Job pools and separates rollout, seed, and quiesced bootstrap phases", () => {
    const input = loadStagingConnectionEnvelopeInputs();
    const envelope = enforceStagingConnectionEnvelope(input);

    expect(input.directUrls).toBe(21);
    expect(input.bootstrapPoolMax).toBe(1);
    expect(input.scenarioPoolMax).toBe(1);
    expect(input.seedPoolsCapped).toBe(true);
    expect(input.workerSettlementBootstrapPoolMax).toBe(1);
    expect(input.workerMaxConcurrentStarts).toBe(4);
    expect(input.productionWorkerMaxConcurrentStarts).toBe(2);
    expect(input.workerSettlementBootstrapBound).toBe(true);
    expect(input.nativeCategoryHost).toBe(true);
    expect(input.productionNativeCategoryHost).toBe(true);
    expect(input.nativeCategoryHostAdmitted).toBe(true);
    expect(input.workerTerminationGraceSeconds).toBe(180);
    expect(input.productionWorkerTerminationGraceSeconds).toBe(180);
    expect(input.bootstrapQuiesceTimeoutSeconds).toBe(45);
    expect(input.scenarioQuiesceTimeoutSeconds).toBe(45);
    expect(input.bootstrapUsesFullSpanLock).toBe(true);
    expect(input.serializedGroups).toEqual([
      "platform-staging-advisory-evidence",
      ...Array(4).fill("platform-deploy-staging"),
    ]);
    expect(input.serializedJobsDoNotCancel).toBe(true);
    expect(input.advisoryAwaitsSeedJobTermination).toBe(true);
    expect(input.advisoryResumesWorkerBeforeRbacRemoval).toBe(true);
    expect(input.lockPoolMax).toBe(2);
    expect(input.stagingApiReplicas).toBe(2);
    expect(input.productionApiReplicas).toBe(1);
    expect(input.allowance).toMatchObject({ name: "Auth pending-registration direct locks", verified: true });
    expect(envelope).toMatchObject({
      pooled: 40,
      relays: 7,
      waiters: 8,
      bootstrap: 22,
      seed: 26,
      categoryHost: 3,
      // Every quiesce stops waiting before a draining worker's 180 s grace ends, so
      // its Job can start beside that worker's relays and admitted host pass.
      drains: { advisory: 10, bootstrap: 10 },
      productionDrains: { bootstrap: 10 },
      trigger: 315,
      limit: 394,
      workerMaxConcurrentStarts: 4,
      productionWorkerMaxConcurrentStarts: 2,
      allowance: null,
      locks: { poolMax: 2, apiReplicas: 2, steady: 4, rolling: 8 },
      // One admitted holder: a host pass's three sessions, or one starting worker's.
      nonLockPhases: { steady: 58, rolling: 73, representative: 84, advisory: 80, bootstrap: 80 },
      phases: { steady: 62, rolling: 81, representative: 88, advisory: 84, bootstrap: 84 },
      headroom: { steady: 332, rolling: 313, representative: 306, advisory: 310, bootstrap: 310 },
      rollingTriggerHeadroom: 234,
      productionLocks: { poolMax: 2, apiReplicas: 1, steady: 2, rolling: 4 },
      // Production's single admitted holder replaces its two starting workers' sessions.
      nonLockProductionPhases: { steady: 47, rolling: 58, bootstrap: 69 },
      productionPhases: { steady: 49, rolling: 62, bootstrap: 71 },
      productionHeadroom: { steady: 45, rolling: 32, bootstrap: 23 },
      productionRollingTriggerHeadroom: 13,
      productionListenerExpansion: { additionalRollingDemand: 6, rolling: 68, fitsTrigger: true, fitsLimit: true },
    });
    // Base 573d1a15 had a per-URL bootstrap maximum of four; even with
    // phase exclusion, 40 pooled + 8 waiters + (21 * 4 + 1 lock) = 133.
    expect(() => enforceStagingConnectionEnvelope({ ...fourGiB(), bootstrapPoolMax: 4, scenarioPoolMax: 4 })).toThrow(
      "exceeds its tier trigger or hard budget",
    );
  });

  it("counts the incumbent fleet's starting workers without the native host", () => {
    const input = incumbent();
    expect(enforceStagingConnectionEnvelope(input)).toMatchObject({
      categoryHost: 0,
      nonLockPhases: { steady: 55, rolling: 74, representative: 85, advisory: 70, bootstrap: 70 },
      phases: { steady: 59, rolling: 82, representative: 89, advisory: 74, bootstrap: 74 },
      rollingTriggerHeadroom: 1,
      productionDrains: { bootstrap: 0 },
      nonLockProductionPhases: { steady: 44, rolling: 57, bootstrap: 59 },
      productionPhases: { steady: 46, rolling: 61, bootstrap: 61 },
    });
  });

  it("admits the native host's direct sessions only through one fleet-wide admission held across worker startup", () => {
    const input = loadStagingConnectionEnvelopeInputs();
    expect(() => enforceStagingConnectionEnvelope({ ...input, nativeCategoryHostAdmitted: false })).toThrow(
      "one fleet-wide admission",
    );
    expect(() =>
      enforceStagingConnectionEnvelope({ ...input, nativeCategoryHost: false, nativeCategoryHostAdmitted: false }),
    ).toThrow("one fleet-wide admission");
    // A starting worker's admitted Settlement bootstrap pool can be the larger holder.
    expect(enforceStagingConnectionEnvelope({ ...input, workerSettlementBootstrapPoolMax: 3 })).toMatchObject({
      categoryHost: 3,
      phases: { rolling: 81 },
    });
    expect(() => enforceStagingConnectionEnvelope({ ...fourGiB(), workerSettlementBootstrapPoolMax: 5 })).toThrow(
      '"rolling":83',
    );
    // Starting workers wait for the same admission, so more of them add no direct sessions.
    expect(enforceStagingConnectionEnvelope({ ...input, workerMaxConcurrentStarts: 6 })).toMatchObject({
      nonLockPhases: { rolling: 73 },
      phases: { rolling: 81 },
    });
  });

  it("counts an admitted host pass by the widest shared group each worker hands the host", () => {
    const input = loadStagingConnectionEnvelopeInputs();
    // Read from the rendered worker values; neither environment lists a group today.
    expect(input.nativeProjectionGroups).toBe("");
    expect(input.productionNativeProjectionGroups).toBe("");
    // Category, search, picker and a single-source group: a source, the target and control.
    expect(nativeHostPassSessions("", true)).toBe(3);
    expect(nativeHostPassSessions("allocation", true)).toBe(3);
    // A multi-source group's pass opens one session per source, plus the target and control.
    expect(nativeHostPassSessions("affected-line", true)).toBe(4);
    expect(nativeHostPassSessions(" allocation , sell-list ", true)).toBe(5);
    // Parsed as the worker parses it: an unknown, repeated or host-less group is refused, never counted as three.
    for (const groups of ["unregistered", "allocation,allocation"])
      expect(() => nativeHostPassSessions(groups, true), groups).toThrow("registered native groups");
    expect(() => nativeHostPassSessions("allocation", false)).toThrow("WORKER_DISCOVERY_CATEGORY_HOST=native");
    expect(() => enforceStagingConnectionEnvelope({ ...input, nativeProjectionGroups: "unregistered" })).toThrow(
      "registered native groups",
    );
    // The wider pass replaces the three-session holder in every phase that counts it.
    const base = enforceStagingConnectionEnvelope(input);
    const wide = enforceStagingConnectionEnvelope({
      ...input,
      nativeProjectionGroups: "sell-list",
      productionNativeProjectionGroups: "sell-list",
    });
    expect([wide.categoryHost, wide.productionCategoryHost]).toEqual([5, 5]);
    expect(wide.phases).toEqual(Object.fromEntries(Object.entries(base.phases).map(([k, v]) => [k, v + 2])));
    expect(wide.productionPhases).toEqual(
      Object.fromEntries(Object.entries(base.productionPhases).map(([k, v]) => [k, v + 2])),
    );
    // A Settlement bootstrap pool wider than the pass is still the holder.
    expect(
      enforceStagingConnectionEnvelope({
        ...input,
        nativeProjectionGroups: "sell-list",
        workerSettlementBootstrapPoolMax: 6,
      }).categoryHost,
    ).toBe(6);
  });

  it("counts a draining worker beside any Job whose quiesce stops waiting before the worker's grace ends", () => {
    const input = loadStagingConnectionEnvelopeInputs();
    // 180 s grace plus 15 s for the pod to leave the list.
    expect(
      enforceStagingConnectionEnvelope({
        ...input,
        bootstrapQuiesceTimeoutSeconds: 195,
        scenarioQuiesceTimeoutSeconds: 195,
      }),
    ).toMatchObject({
      drains: { advisory: 0, bootstrap: 0 },
      productionDrains: { bootstrap: 0 },
      phases: { advisory: 74, bootstrap: 74 },
      productionPhases: { bootstrap: 61 },
    });
    expect(enforceStagingConnectionEnvelope({ ...input, scenarioQuiesceTimeoutSeconds: 194 })).toMatchObject({
      drains: { advisory: 10, bootstrap: 10 },
    });
    // The incumbent production worker's default 30 s grace ends inside the 45 s
    // quiesce, but a longer one does not.
    const incumbentInput = incumbent();
    expect(enforceStagingConnectionEnvelope(incumbentInput)).toMatchObject({ productionDrains: { bootstrap: 0 } });
    expect(
      enforceStagingConnectionEnvelope({ ...incumbentInput, productionWorkerTerminationGraceSeconds: 31 }),
    ).toMatchObject({
      productionDrains: { bootstrap: 7 },
      productionPhases: { bootstrap: 68 },
    });
    for (const [key, value] of [
      ["workerTerminationGraceSeconds", 0],
      ["productionWorkerTerminationGraceSeconds", 1.5],
      ["bootstrapQuiesceTimeoutSeconds", NaN],
      ["scenarioQuiesceTimeoutSeconds", -1],
    ]) {
      expect(() => enforceStagingConnectionEnvelope({ ...input, [key]: value }), key).toThrow("positive whole seconds");
    }
  });

  it("rejects an uncapped Job and lost phase exclusions rather than warning", () => {
    // Without the native host, every starting worker counts its own direct session.
    const input = incumbent();
    expect(() => enforceStagingConnectionEnvelope({ ...input, bootstrapPoolMax: 4, scenarioPoolMax: 4 })).toThrow(
      "exceeds its tier trigger or hard budget",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, serializedGroups: ["other"] })).toThrow(
      "enforced phases",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, serializedJobsDoNotCancel: false })).toThrow(
      "enforced phases",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, scenarioQuiescesWorkers: false })).toThrow(
      "enforced phases",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, advisoryAwaitsSeedJobTermination: false })).toThrow(
      "await its Job termination",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, advisoryResumesWorkerBeforeRbacRemoval: false })).toThrow(
      "await its Job termination",
    );
    for (const guard of [
      "scenarioRestoresWorkers",
      "bootstrapQuiescesWorkers",
      "bootstrapBeforeRollout",
      "dispatchesWithinDeploy",
    ]) {
      expect(() => enforceStagingConnectionEnvelope({ ...input, [guard]: false })).toThrow("enforced phases");
    }
    expect(() => enforceStagingConnectionEnvelope({ ...input, bootstrapUsesDedicatedLockPool: false })).toThrow(
      "enforced phases",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, seedPoolsCapped: false })).toThrow("enforced phases");
    expect(() => enforceStagingConnectionEnvelope({ ...input, workerSettlementBootstrapBound: false })).toThrow(
      "worker Settlement bootstrap",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, workerSettlementBootstrapPoolMax: 13 })).toThrow(
      "tier trigger",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, workerSettlementBootstrapPoolMax: 2 })).toThrow(
      '"rolling":78',
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, workerMaxConcurrentStarts: 6 })).toThrow('"rolling":76');
    for (const workerMaxConcurrentStarts of [0, NaN, 1.5]) {
      expect(() => enforceStagingConnectionEnvelope({ ...input, workerMaxConcurrentStarts })).toThrow(
        "worker Settlement bootstrap",
      );
    }
    expect(() => enforceStagingConnectionEnvelope({ ...input, productionWorkerMaxConcurrentStarts: 0 })).toThrow(
      "worker Settlement bootstrap",
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, directUrls: 22 })).toThrow("direct URL inventory");
    expect(() => enforceStagingConnectionEnvelope({ ...input, productionPooled: 100 })).toThrow(
      "Production direct backend envelope",
    );
  });

  it("admits staging rolling demand above the trigger only through the named Auth lock allowance", () => {
    const input = incumbent();
    const enforce = (overrides) => () => enforceStagingConnectionEnvelope({ ...input, ...overrides });

    // A third lock connection per API process: 12 rolling locks exceed the allowance's 8.
    expect(enforce({ lockPoolMax: 3 })).toThrow('"locks":{"steady":6,"rolling":12}');
    // An extra API replica raises the same lock demand.
    expect(enforce({ stagingApiReplicas: 3 })).toThrow('"locks":{"steady":6,"rolling":12}');
    for (const lockPoolMax of [NaN, 0, 1.5]) {
      expect(enforce({ lockPoolMax })).toThrow("verified factory cap");
    }
    expect(enforce({ productionApiReplicas: 0 })).toThrow("positive canonical API replicas");

    // 75 non-lock + 8 locks = 83 exceeds the 82 rolling total.
    expect(enforce({ workerMaxConcurrentStarts: 5 })).toThrow('"rolling":83');
    // 76 non-lock rolling is refused even with only 4 lock backends (80 total).
    expect(enforce({ workerMaxConcurrentStarts: 6, lockPoolMax: 1 })).toThrow('"rolling":76');
    // A two-connection bootstrap Job puts the bootstrap phase at 95.
    expect(enforce({ bootstrapPoolMax: 2, scenarioPoolMax: 2 })).toThrow('"bootstrap":95');

    expect(enforce({ allowance: null })).toThrow("no allowance");
    expect(enforce({ allowance: { ...input.allowance, verified: false } })).toThrow("allowance is unverified");
    expect(enforce({ allowance: { ...input.allowance, name: "Auth direct locks" } })).toThrow(
      "allowance is unverified",
    );
    expect(enforce({ allowance: { ...input.allowance, maxRollingTotal: 83 } })).toThrow("allowance is unverified");
    expect(enforce({ allowance: { ...input.allowance, maxLockBackends: 0 } })).toThrow(
      "must bound counted lock backends",
    );
    expect(enforce({ allowance: { ...input.allowance, environment: "production" } })).toThrow("staging-only");

    // Without the allowance, staging rolling must fit under the trigger, locks included.
    expect(
      enforceStagingConnectionEnvelope({ ...input, allowance: null, lockPoolMax: 1, workerMaxConcurrentStarts: 1 }),
    ).toMatchObject({ allowance: null, phases: { rolling: 75 } });
    expect(enforce({ allowance: null, lockPoolMax: 1, workerMaxConcurrentStarts: 2 })).toThrow("no allowance");
  });

  it("verifies the allowance only against its exact connection-ledger row", () => {
    const row = pendingRegistrationLockAllowanceLedgerRow();
    expect(row).toBe(
      "| Auth pending-registration direct locks | staging only | non-lock rolling ≤ 75, locks ≤ 8, rolling total ≤ 82, every phase ≤ the tier limit |",
    );
    expect(readFileSync(resolve("docs/architecture/push-wake-connection-budget.md"), "utf8")).toContain(row);
    expect(
      pendingRegistrationLockAllowanceLedgerRow({
        name: "Auth pending-registration direct locks",
        environment: "staging",
        maxLockBackends: 8,
        maxNonLockRolling: 75,
        maxRollingTotal: 83,
      }),
    ).not.toBe(row);
  });
});
