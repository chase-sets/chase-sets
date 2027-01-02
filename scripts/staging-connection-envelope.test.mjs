import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NATIVE_HOST_PASS_SESSIONS } from "./push-wake-capacity-evidence.mjs";
import {
  buildPlatformHelmProductionValues,
  buildPlatformHelmStagingValues,
  buildPlatformHelmValues,
} from "./render-platform-helm-values.mjs";
import {
  deriveWorkerWakeListeners,
  enforceStagingConnectionEnvelope,
  loadStagingConnectionEnvelopeInputs,
  nativeDispatchPassSessions,
  nativeHostPassSessions,
  pendingRegistrationLockAllowanceLedgerRow,
} from "./staging-connection-envelope.mjs";

const registryRelayContexts = [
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
];

// Staging as it rendered before its wake sources narrowed to Checkout: every relay source.
// The negative fixture; the phase tests read the actual rendered values.
const sevenSourceStagingValues = () => {
  const values = buildPlatformHelmStagingValues();
  return {
    ...values,
    global: {
      ...values.global,
      envOverrides: { ...values.global?.envOverrides, PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS: "*" },
    },
  };
};
const inputs = () => loadStagingConnectionEnvelopeInputs();

const checkoutStagingValues = () => {
  const values = buildPlatformHelmStagingValues();
  return {
    ...values,
    components: {
      ...values.components,
      "platform-worker": {
        ...values.components["platform-worker"],
        env: values.components["platform-worker"].env.map((entry) =>
          entry.name === "PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS" ? { ...entry, value: "checkout" } : entry,
        ),
      },
    },
  };
};

// These fixtures pin that tier's boundary arithmetic, which was recorded before the API's
// direct work-signal pool and KEDA's sessions were counted, and with one listener for each
// waiter context of each API replica. Keeping that count here keeps each boundary one step
// from its limit; the live totals count every listener.
const recordedListeners = {
  waiters: 8,
  productionWaiters: 4,
  apiWorkSignalPoolMax: 0,
  productionApiWorkSignalPoolMax: 0,
  kedaScalerSessions: 0,
  productionKedaScalerSessions: 0,
};

// Retain the original trigger and exception boundary tests independently of the live tier.
const fourGiB = () => ({
  ...loadStagingConnectionEnvelopeInputs(process.cwd(), { stagingValues: checkoutStagingValues() }),
  limit: 94,
  trigger: 75,
  ...recordedListeners,
  // That tier's fleet scaled to four workers.
  workerPods: 4,
  workerMaxConcurrentStarts: 4,
  // Its host ran groups of one source, a pass of which was that source, the target and control, and no jobs.
  nativeProjectionGroups: "",
  nativeJobs: "",
});

// The fleet before the native host: no host, and Kubernetes' default 30 s grace.
const incumbent = () => ({
  ...fourGiB(),
  nativeCategoryHost: false,
  productionNativeCategoryHost: false,
  // Without the host no worker hands it a shared group or a scheduled job.
  nativeProjectionGroups: "",
  productionNativeProjectionGroups: "",
  nativeJobs: "",
  productionNativeJobs: "",
  workerTerminationGraceSeconds: 30,
  productionWorkerTerminationGraceSeconds: 30,
});

describe("staging aggregate direct backend envelope", () => {
  it("bounds the actual Job pools and separates rollout, seed, and quiesced bootstrap phases", () => {
    const input = inputs();
    const envelope = enforceStagingConnectionEnvelope(input);

    expect(input.directUrls).toBe(21);
    expect(input.bootstrapPoolMax).toBe(1);
    expect(input.scenarioPoolMax).toBe(1);
    expect(input.seedPoolsCapped).toBe(true);
    expect(input.workerSettlementBootstrapPoolMax).toBe(1);
    expect(input.workerMaxConcurrentStarts).toBe(2);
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
      ...Array(3).fill("platform-deploy-staging"),
    ]);
    expect(input.serializedJobsDoNotCancel).toBe(true);
    expect(input.advisoryAwaitsSeedJobTermination).toBe(true);
    expect(input.advisoryResumesWorkerBeforeRbacRemoval).toBe(true);
    expect(input.lockPoolMax).toBe(2);
    expect(input.stagingApiReplicas).toBe(2);
    expect(input.productionApiReplicas).toBe(1);
    expect(input.allowance).toMatchObject({ name: "Auth pending-registration direct locks", verified: true });
    expect(input.workerPods).toBe(2);
    expect(input.productionWorkerPods).toBe(1);
    expect(envelope).toMatchObject({
      pooled: 40,
      relays: 7,
      previousRelays: 7,
      relayListenerContexts: [
        "checkout",
        "identity",
        "inventory",
        "marketplace",
        "ordering",
        "payments",
        "public-presence",
      ],
      // One direct wake push dispatcher LISTEN per worker pod, two generations while rolling.
      dispatchers: { steady: 2, rolling: 4 },
      // Six waiter listeners per API process: Catalog three, and Discovery, Inventory and
      // Marketplace one each. Staging runs two replicas and production one.
      waiters: 12,
      productionWaiters: 6,
      // The API's listener pool cap 2 on 2 replicas, and KEDA's two sessions for staging's one trigger.
      workSignals: {
        api: { steady: 4, rolling: 8 },
        kedaScaler: { steady: 2, rolling: 4 },
        steady: 6,
        rolling: 12,
      },
      bootstrap: 22,
      seed: 26,
      // The widest host pass, and the pass of a long job that runs beside it.
      categoryHost: 21,
      // Every quiesce stops waiting before a draining worker's 180 s grace ends, so its
      // Job can start beside that fleet's relays, dispatchers and admitted host passes.
      drains: { advisory: 30, bootstrap: 30 },
      productionDrains: { bootstrap: 19 },
      trigger: 315,
      limit: 394,
      workerMaxConcurrentStarts: 2,
      productionWorkerMaxConcurrentStarts: 2,
      allowance: null,
      locks: { poolMax: 2, apiReplicas: 2, steady: 4, rolling: 8 },
      // One admitted holder, the widest host pass's sessions or one starting worker's, the long job's and the
      // dispatcher's.
      nonLockPhases: { steady: 88, rolling: 115, representative: 114, advisory: 110, bootstrap: 110 },
      phases: { steady: 92, rolling: 123, representative: 118, advisory: 114, bootstrap: 114 },
      headroom: { steady: 302, rolling: 271, representative: 276, advisory: 280, bootstrap: 280 },
      rollingTriggerHeadroom: 192,
      productionLocks: { poolMax: 2, apiReplicas: 1, steady: 2, rolling: 4 },
      // Production relays only public-presence, and its one worker holds one dispatcher.
      productionRelays: 1,
      productionRelayListenerContexts: ["public-presence"],
      productionDispatchers: { steady: 1, rolling: 2 },
      // Production's one API replica fills the same cap; it renders no ScaledObject.
      productionWorkSignals: {
        api: { steady: 2, rolling: 4 },
        kedaScaler: { steady: 0, rolling: 0 },
        steady: 2,
        rolling: 4,
      },
      // Production's admitted holder replaces its two starting workers' sessions, and its long job holds seven beside it.
      nonLockProductionPhases: { steady: 60, rolling: 70, bootstrap: 82 },
      productionPhases: { steady: 62, rolling: 74, bootstrap: 84 },
      productionHeadroom: { steady: 32, rolling: 20, bootstrap: 10 },
      productionRollingTriggerHeadroom: 1,
      productionListenerExpansion: { additionalRollingDemand: 6, rolling: 80, fitsTrigger: false, fitsLimit: true },
    });
    // The capacity evidence leaves the host out of its totals but counts these passes before
    // it calls any listener expansion a fit.
    expect(envelope.productionCategoryHost).toBe(NATIVE_HOST_PASS_SESSIONS);
    // Base 573d1a15 had a per-URL bootstrap maximum of four; even with
    // phase exclusion, 40 pooled + 8 waiters + (21 * 4 + 1 lock) = 133.
    expect(() => enforceStagingConnectionEnvelope({ ...fourGiB(), bootstrapPoolMax: 4, scenarioPoolMax: 4 })).toThrow(
      "exceeds its tier trigger or hard budget",
    );
  });

  it("derives relay listeners and per-worker dispatchers from each environment's rendered values", () => {
    const baseValues = buildPlatformHelmValues();
    const derive = (environmentValues) =>
      deriveWorkerWakeListeners({ baseValues, environmentValues, registryRelayContexts });

    const everyListenerSource = [
      "checkout",
      "identity",
      "inventory",
      "marketplace",
      "ordering",
      "payments",
      "public-presence",
    ];
    // The live staging render currently admits all seven listener sources. The narrowed
    // Checkout posture remains pinned as an explicit transition fixture below.
    expect(derive(buildPlatformHelmStagingValues())).toEqual({
      relayListenerContexts: [
        "checkout",
        "identity",
        "inventory",
        "marketplace",
        "ordering",
        "payments",
        "public-presence",
      ],
      dispatcherPerWorker: 1,
    });
    expect(derive(checkoutStagingValues())).toEqual({
      relayListenerContexts: ["checkout"],
      dispatcherPerWorker: 1,
    });
    // Unnarrowed, it relays every registry source that has a direct listener URL.
    expect(derive(sevenSourceStagingValues())).toEqual({
      relayListenerContexts: everyListenerSource,
      dispatcherPerWorker: 1,
    });
    expect(derive(buildPlatformHelmProductionValues())).toEqual({
      relayListenerContexts: ["public-presence"],
      dispatcherPerWorker: 1,
    });
    // Previews render the relay off; their workers still run a dispatcher.
    expect(derive(baseValues)).toEqual({ relayListenerContexts: [], dispatcherPerWorker: 1 });
    // A source with no listener URL only catches up, and push dispatch off opens no dispatcher.
    const narrowed = buildPlatformHelmStagingValues();
    narrowed.global = { envOverrides: { PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS: "catalog, checkout" } };
    narrowed.components["platform-worker"] = {
      ...narrowed.components["platform-worker"],
      env: [
        ...narrowed.components["platform-worker"].env,
        { name: "WORKER_WAKE_PUSH_DISPATCH_ENABLED", value: "false" },
      ],
    };
    expect(derive(narrowed)).toEqual({ relayListenerContexts: ["checkout"], dispatcherPerWorker: 0 });
    narrowed.components["platform-worker"].env.push({
      name: "WORKER_PROJECTION_WAKE_SCHEDULER_ENABLED",
      value: "maybe",
    });
    expect(() => derive(narrowed)).toThrow("non-boolean");
  });

  it("merges base and environment override maps per key, as Helm coalesces values files", () => {
    const baseValues = buildPlatformHelmValues();
    const worker = baseValues.components["platform-worker"];
    const staging = buildPlatformHelmStagingValues();
    expect(Object.keys(staging.components["platform-worker"].envOverrides ?? {})).not.toContain(
      "PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS",
    );
    // A base component override outranks the environment's global override even when the
    // environment sets other component overrides, so Helm renders every source here.
    const componentOverride = {
      ...baseValues,
      components: {
        ...baseValues.components,
        "platform-worker": {
          ...worker,
          envOverrides: { ...worker.envOverrides, PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS: "*" },
        },
      },
    };
    expect(
      deriveWorkerWakeListeners({ baseValues: componentOverride, environmentValues: staging, registryRelayContexts })
        .relayListenerContexts,
    ).toHaveLength(7);
    // Base and environment global overrides coalesce too: a key only the base sets survives an
    // environment that sets other global overrides.
    const baseGlobal = {
      ...baseValues,
      global: {
        ...baseValues.global,
        envOverrides: {
          ...baseValues.global?.envOverrides,
          PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS: "payments, checkout",
        },
      },
    };
    const otherGlobal = {
      ...staging,
      global: { envOverrides: { PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED: "true" } },
    };
    expect(
      deriveWorkerWakeListeners({ baseValues: baseGlobal, environmentValues: otherGlobal, registryRelayContexts }),
    ).toEqual({ relayListenerContexts: ["checkout", "payments"], dispatcherPerWorker: 1 });
  });

  it("counts one direct dispatcher per worker pod, two generations while rolling, in every phase workers run", () => {
    const input = inputs();
    const counted = enforceStagingConnectionEnvelope(input);
    const without = enforceStagingConnectionEnvelope({
      ...input,
      dispatchersPerWorker: 0,
      productionDispatchersPerWorker: 0,
    });
    const delta = (left, right) =>
      Object.fromEntries(Object.entries(left).map(([phase, total]) => [phase, total - right[phase]]));
    expect(delta(counted.phases, without.phases)).toEqual({
      steady: 2,
      rolling: 4,
      representative: 2,
      advisory: 2,
      bootstrap: 2,
    });
    expect(delta(counted.productionPhases, without.productionPhases)).toEqual({ steady: 1, rolling: 2, bootstrap: 1 });
    // KEDA's maximum is the pod bound, so a third worker adds one more listener.
    expect(enforceStagingConnectionEnvelope({ ...input, workerPods: 3 })).toMatchObject({
      dispatchers: { steady: 3, rolling: 6 },
      phases: { steady: 93, rolling: 125 },
    });
    for (const [key, value] of [
      ["workerPods", 0],
      ["productionWorkerPods", 1.5],
      ["dispatchersPerWorker", 2],
      ["relays", -1],
      ["previousRelays", 0.5],
      ["productionPreviousRelays", -1],
    ]) {
      expect(() => enforceStagingConnectionEnvelope({ ...input, [key]: value }), key).toThrow("whole counts");
    }
  });

  it("counts the API's direct listener pools in both environments and every phase", () => {
    const input = inputs();
    expect(input.apiWorkSignalPoolMax).toBe(2);
    expect(input.productionApiWorkSignalPoolMax).toBe(2);
    const counted = enforceStagingConnectionEnvelope(input);
    const without = enforceStagingConnectionEnvelope({
      ...input,
      apiWorkSignalPoolMax: 0,
      productionApiWorkSignalPoolMax: 0,
    });
    const delta = (left, right) =>
      Object.fromEntries(Object.entries(left).map(([phase, total]) => [phase, total - right[phase]]));
    // Cap 2 on each API replica (2 in staging, 1 in production), two generations while rolling.
    expect(delta(counted.phases, without.phases)).toEqual({
      steady: 4,
      rolling: 8,
      representative: 4,
      advisory: 4,
      bootstrap: 4,
    });
    expect(delta(counted.productionPhases, without.productionPhases)).toEqual({ steady: 2, rolling: 4, bootstrap: 2 });
    // The waiter pools add their six listeners per process the same way.
    const withoutWaiters = enforceStagingConnectionEnvelope({ ...input, waiters: 0, productionWaiters: 0 });
    expect(delta(counted.phases, withoutWaiters.phases)).toEqual({
      steady: 12,
      rolling: 24,
      representative: 12,
      advisory: 12,
      bootstrap: 12,
    });
    expect(delta(counted.productionPhases, withoutWaiters.productionPhases)).toEqual({
      steady: 6,
      rolling: 12,
      bootstrap: 6,
    });
    // A further listener per process adds two to production's rollout, which has room for one below its trigger.
    expect(() => enforceStagingConnectionEnvelope({ ...input, productionApiWorkSignalPoolMax: 3 })).toThrow(
      "Production direct backend envelope exceeds",
    );
    for (const key of ["apiWorkSignalPoolMax", "productionApiWorkSignalPoolMax"]) {
      for (const value of [NaN, undefined, -1, 1.5]) {
        expect(() => enforceStagingConnectionEnvelope({ ...input, [key]: value }), key).toThrow("cannot be budgeted");
      }
    }
  });

  it("counts KEDA's scaler sessions in every staging phase, and none where no ScaledObject renders", () => {
    const input = inputs();
    expect(input.kedaScalerSessions).toBe(2);
    expect(input.productionKedaScalerSessions).toBe(0);
    const counted = enforceStagingConnectionEnvelope(input);
    const without = enforceStagingConnectionEnvelope({ ...input, kedaScalerSessions: 0 });
    expect(
      Object.fromEntries(
        Object.entries(counted.phases).map(([phase, total]) => [phase, total - without.phases[phase]]),
      ),
    ).toEqual({ steady: 2, rolling: 4, representative: 2, advisory: 2, bootstrap: 2 });
    // Production would count a scaler as soon as it rendered one, and its rollout has no room for that: two
    // generations of one trigger's session pass the trigger.
    expect(() => enforceStagingConnectionEnvelope({ ...input, productionKedaScalerSessions: 1 })).toThrow(
      '"rolling":76',
    );
    for (const key of ["kedaScalerSessions", "productionKedaScalerSessions"]) {
      for (const value of [NaN, undefined, -1]) {
        expect(() => enforceStagingConnectionEnvelope({ ...input, [key]: value }), key).toThrow("cannot be budgeted");
      }
    }
  });

  it("names the decision when every staging wake source overflows the rolling trigger", () => {
    const decision =
      "Decision needed: reduce direct demand (narrow PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS or lower the worker maxReplicaCount)";
    // Every relay source on two workers: 40 + 14 relays + 16 waiters + 4 dispatchers + 3 host = 77 non-lock.
    const input = {
      ...loadStagingConnectionEnvelopeInputs(process.cwd(), { stagingValues: sevenSourceStagingValues() }),
      limit: 94,
      trigger: 75,
      ...recordedListeners,
      nativeProjectionGroups: "",
      nativeJobs: "",
    };
    expect(input.relays).toBe(7);
    expect(() => enforceStagingConnectionEnvelope(input)).toThrow('"rolling":77');
    expect(() => enforceStagingConnectionEnvelope(input)).toThrow(decision);
  });

  it("counts the outgoing relay generation beside the incoming one while wake sources change", () => {
    // The relay lease is released cooperatively, so narrowing from seven sources to Checkout
    // can briefly hold both: 40 + (7 + 1) relays + 16 waiters + 8 dispatchers + 3 host = 75
    // non-lock, + 8 Auth locks = 83, one over the allowance's 82 rolling total.
    const transition = { ...fourGiB(), previousRelays: 7 };
    expect(transition).toMatchObject({ relays: 1, previousRelays: 7 });
    expect(() => enforceStagingConnectionEnvelope(transition)).toThrow(
      '"nonLock":{"steady":56,"rolling":75,"representative":82,"advisory":84,"bootstrap":84}',
    );
    expect(() => enforceStagingConnectionEnvelope(transition)).toThrow('"rolling":83');
    expect(() => enforceStagingConnectionEnvelope(transition)).toThrow("Decision needed");
    // Once both generations relay Checkout, the rollout fits under the allowance.
    expect(enforceStagingConnectionEnvelope({ ...transition, previousRelays: 1 })).toMatchObject({
      nonLockPhases: { rolling: 69 },
      phases: { rolling: 77 },
    });
    // A draining old generation counts its own relays beside a pre-upgrade Job.
    expect(enforceStagingConnectionEnvelope({ ...transition, previousRelays: 3 })).toMatchObject({
      drains: { advisory: 10, bootstrap: 10 },
      nonLockPhases: { rolling: 71, bootstrap: 80 },
    });
  });

  it("counts the incumbent fleet's starting workers without the native host", () => {
    const input = incumbent();
    expect(enforceStagingConnectionEnvelope(input)).toMatchObject({
      categoryHost: 0,
      nonLockPhases: { steady: 53, rolling: 70, representative: 83, advisory: 70, bootstrap: 70 },
      phases: { steady: 57, rolling: 78, representative: 87, advisory: 74, bootstrap: 74 },
      rollingTriggerHeadroom: 5,
      productionDrains: { bootstrap: 0 },
      nonLockProductionPhases: { steady: 39, rolling: 47, bootstrap: 59 },
      productionPhases: { steady: 41, rolling: 51, bootstrap: 61 },
    });
  });

  it("admits the native host's direct sessions only through one fleet-wide admission held across worker startup", () => {
    const input = inputs();
    expect(() => enforceStagingConnectionEnvelope({ ...input, nativeCategoryHostAdmitted: false })).toThrow(
      "one fleet-wide admission",
    );
    expect(() =>
      enforceStagingConnectionEnvelope({ ...input, nativeCategoryHost: false, nativeCategoryHostAdmitted: false }),
    ).toThrow("one fleet-wide admission");
    // A starting worker's admitted Settlement bootstrap pool can be the larger holder.
    expect(enforceStagingConnectionEnvelope({ ...input, workerSettlementBootstrapPoolMax: 11 })).toMatchObject({
      categoryHost: 22,
      phases: { rolling: 124 },
    });
    // 75 non-lock + 8 locks = 83 exceeds the historical allowance's 82 rolling total.
    expect(() => enforceStagingConnectionEnvelope({ ...fourGiB(), workerSettlementBootstrapPoolMax: 9 })).toThrow(
      '"rolling":83',
    );
    // Starting workers wait for the same admission, so more of them add no direct sessions.
    expect(enforceStagingConnectionEnvelope({ ...input, workerMaxConcurrentStarts: 6 })).toMatchObject({
      nonLockPhases: { rolling: 115 },
      phases: { rolling: 123 },
    });
  });

  it("counts an admitted host pass by the widest shared group each worker hands the host", () => {
    const input = loadStagingConnectionEnvelopeInputs();
    // Read from the rendered worker values.
    // Staging lists production's groups and its own after them.
    expect(input.nativeProjectionGroups).toBe(
      [
        input.productionNativeProjectionGroups,
        "magic-link-email",
        "payment-source,coverage-reserve,coverage-recover",
        "desired-state,order-reserve,channel-sold,label-postage,case-delivery",
        "dispute-holds,dispute-orders,dispute-support,metrics-disputes,notice-disputes,offer-accept,offer-batch-end",
      ].join(","),
    );
    // The widest group has eight sources, the target and control. Those after it are market and market-trades, with six
    // sources.
    expect(nativeHostPassSessions(input.nativeProjectionGroups, true)).toBe(10);
    expect(nativeHostPassSessions("notice-facts", true)).toBe(10);
    expect(nativeHostPassSessions("market-trades", true)).toBe(8);
    expect(input.productionNativeProjectionGroups).toBe(
      "allocation,storage-location,item,item-ledger,hold,hold-collision,restock-decision,recovered-item,reservation,turnaround,identity-user,identity-account,membership,invitation,api-key,user-preferences,shipping-address,consent,consent-state,catalog-category,catalog-field,scope-mapping,dismissal,reference-data,dimension,blueprint,component,catalog-template,alias,admin-category,admin-component,admin-blueprint,catalog-item,measures,feed-row,auth-user,auth-account,auth-membership,auth-invitation,auth-capability,auth-session,terms-account,saved-list,list-picker,shared-page,list-catalog,cart,checkout-session,checkout-supply,checkout-offer,pay-affordance,payment-summary,cart-catalog,policy-feedback,csat-invitation,feedback-case,case-attention,csat-analytics,policy-discovery,market,item-detail,discovery-offer,listing-photo,alert-page,policy-market,listing-catalog,account-page,review-account,metrics-orders,metrics-ships,metrics-support,offer-policy,offer-payment,managed-offer,offer,review-hold,review,listing-page,authenticity,product-contents,admin-item,seller-accounts,sell-list,listing-options,list-valuation,economics,forecast-ledger,market-estimate,repricing-halt,repricing-eval,repricing-policy,recommendation,price-fulfill,price-market,price-orders,price-inventory,price-catalog,ship-evidence,market-trades,policy-identity,founder-claim,inv-catalog,turnaround-pub,scope-registry,postage-policy,policy-ordering,ordering-supply,ordering-account,review-opp,money-timeline,payment-page,policy-payments,dispute-evidence,payment-orders,refunds,wallet-funding,payments-risk,payout-readiness,coverage,payouts,support-hold,policy-settle,settle-risk,fulfill-account,channel-record,shipment-page,return-shipment,policy-ops,account-appeal,terms-attention,support-orders,return-label,ops-feedback,evidence-locator,support-page,affected-line,doc-review,risk-alert,reported-content,appeal-interest,compliance-sales,item-facts,channel-connect,sync-run,policy-channels,waitlist,policy-presence,wallets,cart-picture,listing-picture,policy-terms,seller-evidence,channel-catalog,channel-stock,channel-listing,channel-state,support-return,order-email,payout-email,payment-email,refund-email,shipment-email,support-email,waitlist-email,alert-notify,hold-reaction,scoring-reaction,moderate-review,moderate-listing,moderate-profile,founder-number,founders-window,payout-hold,order-page,ship-cancel,listing-supply,support-cancel,reserve-outcome,payment-capture,review-orders,review-ships,review-support,review-notice,case-opening,hold-facts,evidence-erasure,ebay-setup,order-source,fraud-hold,group-admission,shipment-source,collision-case,returned-stock,recovered-intake,channel-order,channel-shipped,shipped-outcome,balance-pause,buyer-instrument,instrument-check,offer-work,measure-publish,inventory-supply,repricing-signal,card-variant,listing-stock,observe-retry,order-webhook,account-closure,refund-basis,sold-quantity,quantity-claims,policy-pricing,hold-release,funding-source,order-dispatch,cancel-refund,support-refund,notice-facts",
    );
    expect(nativeHostPassSessions(input.productionNativeProjectionGroups, true)).toBe(10);
    // Category, search, picker and a single-source group: a source, the target and control.
    expect(nativeHostPassSessions("", true)).toBe(3);
    expect(nativeHostPassSessions("allocation", true)).toBe(3);
    // A multi-source group's pass opens one session per source, plus the target and control.
    expect(nativeHostPassSessions("affected-line", true)).toBe(4);
    expect(nativeHostPassSessions(" allocation , sell-list ", true)).toBe(5);
    // A single-source group that settles requests on another context's database opens a session there too.
    expect(nativeHostPassSessions("order-reserve", true)).toBe(4);
    expect(nativeHostPassSessions("order-dispatch", true)).toBe(4);
    // One that reads three further contexts opens their sessions one at a time.
    expect(nativeHostPassSessions("channel-order", true)).toBe(4);
    expect(nativeHostPassSessions("label-postage", true)).toBe(4);
    expect(nativeHostPassSessions("payment-source", true)).toBe(4);
    // So does a job among these passes, and one that runs apart is counted there.
    for (const job of ["pricing.evaluated-decision-recovery", "auth.agent-webhook-dispatcher"])
      expect(nativeHostPassSessions("", true, job), job).toBe(3);
    // The revocation recovery keeps Identity, control and its three further contexts open.
    expect(nativeHostPassSessions("", true, "auth.agent-grant-revocation-recovery")).toBe(5);
    expect(nativeHostPassSessions("market-trades", true, "auth.agent-grant-revocation-recovery")).toBe(8);
    expect(() => nativeHostPassSessions("", true, "auth.agent-grants")).toThrow("registered native jobs");
    // Parsed as the worker parses it: an unknown, repeated or host-less group is refused, never counted as three.
    for (const groups of ["unregistered", "allocation,allocation"])
      expect(() => nativeHostPassSessions(groups, true), groups).toThrow("registered native groups");
    expect(() => nativeHostPassSessions("allocation", false)).toThrow("WORKER_DISCOVERY_CATEGORY_HOST=native");
    expect(() => enforceStagingConnectionEnvelope({ ...input, nativeProjectionGroups: "unregistered" })).toThrow(
      "registered native groups",
    );
    // The wider pass replaces the three-session holder in every phase that counts it.
    const base = enforceStagingConnectionEnvelope({
      ...input,
      nativeJobs: "",
      productionNativeJobs: "",
      nativeProjectionGroups: "",
      productionNativeProjectionGroups: "",
    });
    const wide = enforceStagingConnectionEnvelope({
      ...input,
      nativeJobs: "",
      productionNativeJobs: "",
      nativeProjectionGroups: "sell-list",
      productionNativeProjectionGroups: "sell-list",
    });
    expect([wide.categoryHost, wide.productionCategoryHost]).toEqual([5, 5]);
    expect(wide.phases).toEqual(Object.fromEntries(Object.entries(base.phases).map(([k, v]) => [k, v + 2])));
    expect(wide.productionPhases).toEqual(
      Object.fromEntries(Object.entries(base.productionPhases).map(([k, v]) => [k, v + 2])),
    );
    // A job that keeps its contexts open can be the widest holder too, in each environment that lists it.
    const recovery = "auth.agent-grant-revocation-recovery";
    const recovering = { ...input, nativeProjectionGroups: "", productionNativeProjectionGroups: "" };
    expect(
      enforceStagingConnectionEnvelope({ ...recovering, nativeJobs: recovery, productionNativeJobs: "" }),
    ).toMatchObject({ categoryHost: 5, productionCategoryHost: 3 });
    expect(
      enforceStagingConnectionEnvelope({ ...recovering, nativeJobs: "", productionNativeJobs: recovery }),
    ).toMatchObject({ categoryHost: 3, productionCategoryHost: 5 });
    // A Settlement bootstrap pool wider than the pass is still the holder.
    expect(
      enforceStagingConnectionEnvelope({
        ...input,
        nativeJobs: "",
        nativeProjectionGroups: "sell-list",
        workerSettlementBootstrapPoolMax: 6,
      }).categoryHost,
    ).toBe(6);
  });

  it("counts the pass of a job that runs apart beside the host's own", () => {
    const input = inputs();
    // Staging hands the host twenty-nine long jobs and the ten dispatchers. Those and the two that ask Stripe wait on
    // another service. Production hands it sixteen of the long ones.
    expect(input.productionNativeJobs).not.toMatch(
      /notification-dispatcher|bulk-reprice-jobs|tcgplayer-orders|checkout-hold|measure-sweep|session-closure|carrier-event|refunded-order|interrupted-order|google-shopping|payment-deadline|payments\.reconciliation|liability-reconciliation/u,
    );
    expect(input.nativeJobs + input.productionNativeJobs).not.toMatch(
      /return-|postage-|embedding|provider-scope|webhook-dispatcher|evidence-operation|wallet-funding|payout-/u,
    );
    expect(input.nativeJobs.split(",").filter((name) => nativeDispatchPassSessions(name, true) > 0)).toHaveLength(39);
    // The long ones pass one at a time, the widest being the job that prices and lists unlisted stock, and a
    // dispatcher beside them.
    expect(nativeDispatchPassSessions(input.nativeJobs, true)).toBe(11);
    // Production's widest is the same one.
    expect(
      input.productionNativeJobs.split(",").filter((name) => nativeDispatchPassSessions(name, true) > 0),
    ).toHaveLength(16);
    expect(nativeDispatchPassSessions(input.productionNativeJobs, true)).toBe(7);
    expect(nativeDispatchPassSessions("", true)).toBe(0);
    expect(nativeDispatchPassSessions("retention-sweeps,settlement.liability-reconciliation", true)).toBe(0);
    // Its own context, control, the feed and the feedback cases; Notifications' own is the feed.
    expect(nativeDispatchPassSessions("auth.notification-dispatcher,retention-sweeps", true)).toBe(4);
    expect(nativeDispatchPassSessions("notifications.notification-dispatcher", true)).toBe(3);
    // A delivery runs beside a long job, but not beside another delivery.
    expect(nativeDispatchPassSessions("pricing.market-rollups-closer,auth.notification-dispatcher", true)).toBe(6);
    expect(nativeDispatchPassSessions("auth.agent-webhook-dispatcher,auth.notification-dispatcher", true)).toBe(4);
    // Its own context and control.
    expect(nativeDispatchPassSessions("pricing.market-rollups-closer", true)).toBe(2);
    expect(nativeDispatchPassSessions("fulfillment.return-shipment-deadline-sweep", true)).toBe(2);
    expect(nativeDispatchPassSessions("fulfillment.return-label-purchase-reconciliation", true)).toBe(2);
    expect(nativeDispatchPassSessions("settlement.payout-reconciliation", true)).toBe(3);
    expect(nativeDispatchPassSessions("job:settlement.payout-reconciliation-jobs.lane-1", true)).toBe(2);
    expect(nativeDispatchPassSessions("fulfillment.support-return-labels", true)).toBe(2);
    expect(nativeDispatchPassSessions("fulfillment.postage-operation-reconciliation", true)).toBe(2);
    expect(nativeDispatchPassSessions("discovery.search-embedding-enrichment", true)).toBe(2);
    expect(nativeDispatchPassSessions("job:discovery.google-shopping-full-sync-jobs.lane-1", true)).toBe(2);
    expect(nativeDispatchPassSessions("catalog.provider-scope-refresh", true)).toBe(2);
    // And the wallets.
    expect(nativeDispatchPassSessions("fulfillment.postage-label-void-reconciliation", true)).toBe(3);
    // And Payments and Identity, which say when money added by card can be spent.
    expect(nativeDispatchPassSessions("fulfillment.channel-label-purchase-reconciliation", true)).toBe(5);
    // And Marketplace, where the requests that hold an item's category end.
    expect(nativeDispatchPassSessions("job:catalog.authoring-bulk-jobs.lane-1", true)).toBe(3);
    expect(nativeDispatchPassSessions("job:catalog.source-observation-bulk-jobs.lane-1", true)).toBe(3);
    expect(nativeDispatchPassSessions("job:catalog.source-observation-integration-jobs.lane-1", true)).toBe(3);
    // Each lane that promotes sets runs beside the other one, an import and a delivery.
    const promotions = [1, 2].map((lane) => `job:catalog.source-observation-bulk-jobs.lane-${lane}`);
    expect(nativeDispatchPassSessions(promotions.join(","), true)).toBe(6);
    const beside = ["job:catalog.source-observation-integration-jobs.lane-1", "auth.notification-dispatcher"];
    expect(nativeDispatchPassSessions([...promotions, ...beside].join(","), true)).toBe(13);
    expect(nativeDispatchPassSessions(`${input.productionNativeJobs},${promotions.join(",")}`, true)).toBe(13);
    expect(nativeDispatchPassSessions("support-evidence-operation-cleanup", true)).toBe(2);
    // And the grants.
    expect(nativeDispatchPassSessions("auth.agent-webhook-dispatcher", true)).toBe(3);
    // Channels, control, Inventory and Marketplace. The drift job works in Channels alone.
    expect(nativeDispatchPassSessions("channels-tcgplayer-orders", true)).toBe(4);
    expect(nativeDispatchPassSessions("channels-live-export-snapshots", true)).toBe(4);
    expect(nativeDispatchPassSessions("channels-drift-reconciliation", true)).toBe(2);
    // Inventory, control and Marketplace, which takes the draft listings, with the two contexts that know their seller.
    expect(nativeDispatchPassSessions("job:inventory.import-batch-jobs.lane-1", true)).toBe(5);
    // Pricing, control, Marketplace and the fees Commercial Terms has.
    expect(nativeDispatchPassSessions("job:pricing.recommendation-jobs.lane-1", true)).toBe(4);
    // And Inventory, for the names of a seller's stock.
    expect(nativeDispatchPassSessions("job:pricing.repricing-evaluation-jobs.lane-1", true)).toBe(5);
    // Nor does an upload of prices ask more: Inventory has what a seller's SKUs stand for.
    expect(nativeDispatchPassSessions("job:pricing.bulk-reprice-jobs.lane-1", true)).toBe(5);
    // Marketplace, control, Pricing, the three that know the fees, the names and the seller, and Channels.
    expect(nativeDispatchPassSessions("marketplace.unlisted-stock-work", true)).toBe(7);
    // A dry run has no use for Marketplace's.
    expect(nativeDispatchPassSessions("job:pricing.repricing-dry-run-jobs.lane-1", true)).toBe(4);
    // The deletion consumer opens Marketplace's and Auth's beside Channels' and control's, the refresh no other.
    expect(nativeDispatchPassSessions("channels-ebay-orders", true)).toBe(4);
    expect(nativeDispatchPassSessions("channels.ebay-account-deletion-consumer", true)).toBe(4);
    expect(nativeDispatchPassSessions("channels.ebay-credential-refresh", true)).toBe(2);
    expect(nativeDispatchPassSessions("channels.ebay-seller-setup-reconciliation", true)).toBe(2);
    // Channels, control and Inventory.
    expect(nativeDispatchPassSessions("job:channels.outbound-operations.lane-1", true)).toBe(3);
    expect(nativeDispatchPassSessions("job:channels.ebay-listing-checks.lane-1", true)).toBe(3);
    expect(nativeDispatchPassSessions("job:channels.ebay-listing-labels.lane-1", true)).toBe(3);
    // Channels, control and Marketplace.
    expect(nativeDispatchPassSessions("job:channels.ebay-listing-photos.lane-1", true)).toBe(3);
    expect(nativeDispatchPassSessions("channels.ebay-card-origins", true)).toBe(3);
    // Channels and control.
    expect(nativeDispatchPassSessions("job:channels.ebay-listing-stock.lane-1", true)).toBe(2);
    expect(nativeDispatchPassSessions("channels.ebay-listing-comparison", true)).toBe(2);
    // The recovery shares the projections' admission, and keeps fewer sessions there than the widest group.
    expect(nativeDispatchPassSessions("auth.agent-grant-revocation-recovery", true)).toBe(0);
    expect(nativeHostPassSessions("", true, "auth.agent-grant-revocation-recovery")).toBe(5);
    expect(nativeHostPassSessions(input.nativeProjectionGroups, true, input.nativeJobs)).toBe(10);
    // These only queue work for Google, so they pass under the host's own admission.
    expect(
      nativeDispatchPassSessions("discovery.google-shopping-maintenance,discovery.google-shopping-diagnostics", true),
    ).toBe(0);
    // Ordering, control and Payments.
    expect(nativeDispatchPassSessions("ordering.payment-deadline-sweep", true)).toBe(3);
    expect(nativeDispatchPassSessions("ordering.refunded-order-cancellation", true)).toBe(3);
    expect(nativeDispatchPassSessions("ordering.interrupted-order-release", true)).toBe(2);
    // Payments, control and Settlement.
    expect(nativeDispatchPassSessions("payments.reconciliation", true)).toBe(3);
    expect(nativeDispatchPassSessions("payments.wallet-funding-reconciliation", true)).toBe(3);
    expect(() => nativeDispatchPassSessions("sms.notification-dispatcher", true)).toThrow("registered native jobs");
    const base = enforceStagingConnectionEnvelope({ ...input, nativeJobs: "", productionNativeJobs: "" });
    const jobs = "auth.notification-dispatcher,settlement.notification-dispatcher";
    const sending = enforceStagingConnectionEnvelope({ ...input, nativeJobs: jobs, productionNativeJobs: jobs });
    expect(sending.categoryHost).toBe(base.categoryHost + 4);
    expect(sending.productionCategoryHost).toBe(base.productionCategoryHost + 4);
    expect(sending.phases).toEqual(Object.fromEntries(Object.entries(base.phases).map(([k, v]) => [k, v + 4])));
    expect(sending.productionPhases).toEqual(
      Object.fromEntries(Object.entries(base.productionPhases).map(([k, v]) => [k, v + 4])),
    );
  });

  it("counts a draining worker beside any Job whose quiesce stops waiting before the worker's grace ends", () => {
    const input = inputs();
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
      phases: { advisory: 84, bootstrap: 84 },
      productionPhases: { bootstrap: 65 },
    });
    expect(enforceStagingConnectionEnvelope({ ...input, scenarioQuiesceTimeoutSeconds: 194 })).toMatchObject({
      drains: { advisory: 30, bootstrap: 30 },
    });
    // The incumbent production worker's default 30 s grace ends inside the 45 s
    // quiesce, but a longer one does not.
    const incumbentInput = incumbent();
    expect(enforceStagingConnectionEnvelope(incumbentInput)).toMatchObject({ productionDrains: { bootstrap: 0 } });
    expect(
      enforceStagingConnectionEnvelope({ ...incumbentInput, productionWorkerTerminationGraceSeconds: 31 }),
    ).toMatchObject({
      // Its one relay listener and one dispatcher; the incumbent fleet has no host pass.
      productionDrains: { bootstrap: 2 },
      productionPhases: { bootstrap: 63 },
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
    expect(() => enforceStagingConnectionEnvelope({ ...input, workerSettlementBootstrapPoolMax: 3 })).toThrow(
      '"rolling":78',
    );
    expect(() => enforceStagingConnectionEnvelope({ ...input, workerMaxConcurrentStarts: 10 })).toThrow('"rolling":76');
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
    expect(enforce({ workerMaxConcurrentStarts: 9 })).toThrow('"rolling":83');
    // 76 non-lock rolling is refused even with only 4 lock backends (80 total).
    expect(enforce({ workerMaxConcurrentStarts: 10, lockPoolMax: 1 })).toThrow('"rolling":76');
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
      enforceStagingConnectionEnvelope({ ...input, allowance: null, lockPoolMax: 1, workerMaxConcurrentStarts: 5 }),
    ).toMatchObject({ allowance: null, phases: { rolling: 75 } });
    expect(enforce({ allowance: null, lockPoolMax: 1, workerMaxConcurrentStarts: 6 })).toThrow("no allowance");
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
