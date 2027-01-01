import { type ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import { markTransactionPooledPgPool, type EventStoreWakeNotificationEnvelope } from "@chase-sets/event-core-postgres";
import { parseGlobalPosition } from "@chase-sets/event-core/storage";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { describe, expect, it, vi } from "vitest";

import {
  buildProjectionInterestIndex,
  markProjectionInterestIndexStale,
  ProjectionInterestIndexStaleError,
} from "./projection-interest-index";
import { createScheduledWakes } from "./projection-schedule-wakes";
import {
  fanOutEventStoreWakeNotification,
  type ProjectionInterestIndexLookupCompletedEvent,
  ProjectionWakeRelayNotificationRejectedError,
  runProjectionWakeRelayActiveSession,
  type ProjectionWakeRelayFanOutFailedEvent,
  type ProjectionWakeRelayFanOutSkippedEvent,
  type ProjectionWakeRelayFanOutSucceededEvent,
  type ProjectionWakeRelayLeaseEvent,
  type ProjectionWakeRelaySourceCatchUpCompletedEvent,
  type ProjectionWakeRelayNotificationRejectedEvent,
  type ProjectionWakeRelaySourceSkippedEvent,
} from "./projection-wake-relay";
import {
  listSourceContextWakeRelayConfigs,
  sourceContextWakeRegistry,
  type SourceContextWakeRegistryEntry,
} from "./source-context-wake-registry";
import {
  type EnqueueProjectionWakeIntentInput,
  type ProjectionWakeIntentRecord,
  type WorkSignalPriorityLane,
} from "./work-signal-store";

const GENERATED_AT = new Date("2026-06-10T12:00:00.000Z");
const NOW = new Date("2026-06-10T12:00:01.000Z");

describe("projection wake relay fan-out", () => {
  it("fans an enabled event-store wake into durable projection wake intents", async () => {
    const index = checkoutProjectionIndex({
      eventTypes: ["CheckoutSessionCreated"],
      streamPrefixes: ["checkout.session."],
    });
    const relayConfigs = checkoutRelayConfigs();
    const { store, inputs } = recordingWorkSignalStore();
    const succeeded: ProjectionWakeRelayFanOutSucceededEvent[] = [];
    const lookups: ProjectionInterestIndexLookupCompletedEvent[] = [];

    const result = await fanOutEventStoreWakeNotification({
      notification: checkoutWakeNotification(),
      projectionInterestIndex: index,
      workSignalStore: store,
      relayConfigs,
      observer: {
        interestIndexLookupCompleted: (event) => lookups.push(event),
        fanOutSucceeded: (event) => succeeded.push(event),
      },
    });

    expect(result).toMatchObject({
      status: "enqueued",
      skippedReason: null,
      sourceContextName: "checkout",
      streamCategory: "checkout.session",
      firstGlobalPosition: "101",
      lastGlobalPosition: "102",
      requiredCursor: "checkout:102",
      priorityLane: "hot",
      routingMode: "unspecified",
      projectionInterestIndexVersion: index.indexVersion,
      intentCount: 1,
      enqueuedCount: 1,
      enqueuedWakeIntentIds: ["projection-wake-1"],
    });
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0].notificationAgeMs === null || succeeded[0].notificationAgeMs >= 0).toBe(true);
    expect(lookups).toMatchObject([
      {
        sourceContextName: "checkout",
        targetContextName: "checkout",
        projectionName: "checkout-session-pages",
        priorityLane: "hot",
        projectionInterestIndexVersion: index.indexVersion,
        outcome: "matched",
        intentCount: 1,
      },
    ]);
    expect(lookups[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      sourceContextName: "checkout",
      targetContextName: "checkout",
      projectionName: "checkout-session-pages",
      checkpointKey: "checkout-session-pages:checkout:v1",
      requiredPosition: "102",
      requiredCursor: "checkout:102",
      priorityLane: "hot",
      origin: "relay",
      correlationId: "trace_checkout_1",
      schemaVersion: 1,
      payloadVersion: 1,
    });
    expect(inputs[0].metadata).toMatchObject({
      projectionWakeRelaySchemaVersion: 1,
      projectionWakeRelayMetadataVersion: 1,
      eventStoreWakeSource: "event-core-postgres",
      eventStoreWakeStreamCategory: "checkout.session",
      eventStoreWakeFirstGlobalPosition: "101",
      eventStoreWakeLastGlobalPosition: "102",
      eventStoreWakeEventCount: 2,
      eventStoreWakeEventTypes: ["CheckoutSessionCreated"],
      sourceContextWakeRolloutState: "staging-enabled",
      sourceContextWakeRolloutWave: "wave-1-checkout-hot-path",
      projectionWakeRoutingMode: "unspecified",
      projectionInterestIndexVersion: index.indexVersion,
    });
    expect(inputs[0].metadata).not.toHaveProperty("streamId");
    expect(inputs[0].metadata).not.toHaveProperty("eventPayload");
  });

  it("accepts additive event-store wake payload versions during relay fan-out", async () => {
    const { store, inputs } = recordingWorkSignalStore();

    const result = await fanOutEventStoreWakeNotification({
      notification: JSON.stringify({
        ...checkoutWakeNotification(),
        payloadVersion: 2,
        payload: {
          ...checkoutWakeNotification().payload,
          additiveRoutingHint: "safe-over-wake-only",
        },
        additiveEnvelopeHint: "ignored-by-current-relay",
      }),
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      relayConfigs: checkoutRelayConfigs(),
    });

    expect(result).toMatchObject({
      status: "enqueued",
      requiredCursor: "checkout:102",
      routingMode: "safe_over_wake",
      enqueuedCount: 1,
    });
    expect(inputs).toHaveLength(1);
    expect(inputs[0].metadata).toMatchObject({
      eventStoreWakeSchemaVersion: 1,
      eventStoreWakePayloadVersion: 2,
      eventStoreWakeLastGlobalPosition: "102",
      projectionWakeRoutingMode: "safe_over_wake",
    });
    expect(inputs[0].metadata).not.toHaveProperty("additiveRoutingHint");
    expect(inputs[0].metadata).not.toHaveProperty("additiveEnvelopeHint");
  });

  it("skips disabled source contexts without enqueueing work", async () => {
    const { store, inputs } = recordingWorkSignalStore();
    const skipped: ProjectionWakeRelaySourceSkippedEvent[] = [];

    const result = await fanOutEventStoreWakeNotification({
      notification: checkoutWakeNotification(),
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      relayConfigs: [],
      observer: {
        sourceSkipped: (event) => skipped.push(event),
      },
    });

    expect(result).toMatchObject({
      status: "skipped",
      skippedReason: "source-disabled",
      sourceContextName: "checkout",
      intentCount: 0,
      enqueuedCount: 0,
      priorityLane: null,
      routingMode: "unspecified",
    });
    expect(inputs).toEqual([]);
    expect(skipped).toMatchObject([
      {
        sourceContextName: "checkout",
        reason: "source-disabled",
        routingMode: "unspecified",
        relayFanOutEnabled: false,
        rolloutState: null,
      },
    ]);
  });

  it("rejects invalid notification envelopes before fan-out", async () => {
    const rejected: ProjectionWakeRelayNotificationRejectedEvent[] = [];
    const failures: ProjectionWakeRelayFanOutFailedEvent[] = [];

    await expect(
      fanOutEventStoreWakeNotification({
        notification: JSON.stringify({
          schemaVersion: 1,
          payloadVersion: 1,
          kind: "wrong.kind",
          source: "event-core-postgres",
          emittedAt: "2026-06-10T12:00:00.000Z",
          payload: {},
        }),
        projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
        workSignalStore: recordingWorkSignalStore().store,
        relayConfigs: checkoutRelayConfigs(),
        observer: {
          notificationRejected: (event) => rejected.push(event),
          fanOutFailed: (event) => failures.push(event),
        },
      }),
    ).rejects.toThrow(ProjectionWakeRelayNotificationRejectedError);

    expect(rejected[0].reason).toContain("unsupported kind");
    expect(failures).toMatchObject([{ reason: "invalid-notification", intentCount: 0, enqueuedCount: 0 }]);
  });

  it("rejects notifications whose position range runs backwards before fan-out", async () => {
    const rejected: ProjectionWakeRelayNotificationRejectedEvent[] = [];
    const { store, inputs } = recordingWorkSignalStore();

    await expect(
      fanOutEventStoreWakeNotification({
        notification: JSON.stringify(
          checkoutWakeNotification({
            firstGlobalPosition: parseGlobalPosition("102"),
            lastGlobalPosition: parseGlobalPosition("101"),
          }),
        ),
        projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
        workSignalStore: store,
        relayConfigs: checkoutRelayConfigs(),
        observer: {
          notificationRejected: (event) => rejected.push(event),
        },
      }),
    ).rejects.toThrow(ProjectionWakeRelayNotificationRejectedError);

    expect(rejected[0].reason).toContain("lastGlobalPosition must be >= firstGlobalPosition");
    expect(inputs).toEqual([]);
  });

  it("rejects breaking event-store wake schema versions before fan-out", async () => {
    const rejected: ProjectionWakeRelayNotificationRejectedEvent[] = [];
    const { store, inputs } = recordingWorkSignalStore();

    await expect(
      fanOutEventStoreWakeNotification({
        notification: JSON.stringify({
          ...checkoutWakeNotification(),
          schemaVersion: 2,
          payloadVersion: 1,
        }),
        projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
        workSignalStore: store,
        relayConfigs: checkoutRelayConfigs(),
        observer: {
          notificationRejected: (event) => rejected.push(event),
        },
      }),
    ).rejects.toThrow(ProjectionWakeRelayNotificationRejectedError);

    expect(rejected[0].reason).toContain("unsupported schemaVersion");
    expect(inputs).toEqual([]);
  });

  it("fails closed when the projection interest index is stale", async () => {
    const failures: ProjectionWakeRelayFanOutFailedEvent[] = [];

    await expect(
      fanOutEventStoreWakeNotification({
        notification: checkoutWakeNotification(),
        projectionInterestIndex: markProjectionInterestIndexStale(
          checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
          "runtime reload requested",
        ),
        workSignalStore: recordingWorkSignalStore().store,
        relayConfigs: checkoutRelayConfigs(),
        observer: {
          fanOutFailed: (event) => failures.push(event),
        },
      }),
    ).rejects.toThrow(ProjectionInterestIndexStaleError);

    expect(failures).toMatchObject([{ reason: "stale-interest-index", intentCount: 0, enqueuedCount: 0 }]);
  });

  it("skips enabled sources that have no interested projections", async () => {
    const { store, inputs } = recordingWorkSignalStore();
    const skipped: ProjectionWakeRelayFanOutSkippedEvent[] = [];
    const lookups: ProjectionInterestIndexLookupCompletedEvent[] = [];

    const result = await fanOutEventStoreWakeNotification({
      notification: checkoutWakeNotification({ eventTypes: ["CheckoutSessionCreated"] }),
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["OtherCheckoutEvent"] }),
      workSignalStore: store,
      relayConfigs: checkoutRelayConfigs(),
      observer: {
        interestIndexLookupCompleted: (event) => lookups.push(event),
        fanOutSkipped: (event) => skipped.push(event),
      },
    });

    expect(result).toMatchObject({
      status: "skipped",
      skippedReason: "no-interests",
      sourceContextName: "checkout",
      requiredCursor: "checkout:102",
      priorityLane: "hot",
      routingMode: "unspecified",
      intentCount: 0,
      enqueuedCount: 0,
    });
    expect(inputs).toEqual([]);
    expect(lookups).toMatchObject([
      {
        sourceContextName: "checkout",
        targetContextName: null,
        projectionName: null,
        priorityLane: "hot",
        outcome: "no-interests",
        intentCount: 0,
      },
    ]);
    expect(skipped).toMatchObject([
      { reason: "no-interests", sourceContextName: "checkout", routingMode: "unspecified" },
    ]);
  });

  it("reports enqueue failures after intent creation", async () => {
    const failures: ProjectionWakeRelayFanOutFailedEvent[] = [];
    const { store, inputs } = recordingWorkSignalStore({ failOnEnqueue: true });

    await expect(
      fanOutEventStoreWakeNotification({
        notification: checkoutWakeNotification(),
        projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
        workSignalStore: store,
        relayConfigs: checkoutRelayConfigs(),
        observer: {
          fanOutFailed: (event) => failures.push(event),
        },
      }),
    ).rejects.toThrow("control-plane unavailable");

    expect(inputs).toHaveLength(1);
    expect(failures).toMatchObject([{ reason: "enqueue-failed", intentCount: 1, enqueuedCount: 0 }]);
  });

  it("preserves core relay metadata and rejects unsafe metadata keys", async () => {
    const { store, inputs } = recordingWorkSignalStore();

    await fanOutEventStoreWakeNotification({
      notification: checkoutWakeNotification(),
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      relayConfigs: checkoutRelayConfigs(),
      metadata: {
        operatorNote: "proof-mode",
        projectionWakeRelaySchemaVersion: 999,
      },
    });

    expect(inputs[0].metadata).toMatchObject({
      operatorNote: "proof-mode",
      projectionWakeRelaySchemaVersion: 1,
    });

    await expect(
      fanOutEventStoreWakeNotification({
        notification: checkoutWakeNotification(),
        projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
        workSignalStore: recordingWorkSignalStore().store,
        relayConfigs: checkoutRelayConfigs(),
        metadata: {
          streamId: "checkout.session.chk_1",
        },
      }),
    ).rejects.toThrow(/metadata key 'streamId' is not allowed/);
  });
});

describe("projection wake relay active runtime", () => {
  it("catches up from durable source rows and advances the source cursor after fan-out", async () => {
    const abortController = new AbortController();
    const { store, inputs } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane();
    const completed: ProjectionWakeRelaySourceCatchUpCompletedEvent[] = [];

    const result = await runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane,
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: eventStoreWithRows([
            storedEvent({ position: "101", eventType: "CheckoutSessionCreated" }),
            storedEvent({ position: "102", eventType: "CheckoutSessionCreated" }),
          ]),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        sourceCatchUpCompleted: (event) => {
          completed.push(event);
          abortController.abort();
        },
      },
    });

    expect(result).toMatchObject({
      status: "stopped",
      sourceContextNames: ["checkout"],
      caughtUpEventCount: 2,
      cursorAdvanceCount: 1,
    });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({
      sourceContextName: "checkout",
      requiredPosition: "102",
      requiredCursor: "checkout:102",
      origin: "relay",
    });
    expect(controlPlane.advances).toMatchObject([
      {
        sourceContextName: "checkout",
        lastFanOutPosition: "102",
        lastRequiredCursor: "checkout:102",
        lease: expect.objectContaining({
          leaseName: "projection-wake-relay:active",
          ownerId: "worker-a",
          fencingToken: "1",
        }),
      },
    ]);
    expect(completed).toMatchObject([{ reason: "startup", eventCount: 2, cursorAdvanceCount: 1 }]);
    expect(completed[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(controlPlane.released).toBe(1);
  });

  it("does not advance the source cursor when durable fan-out fails", async () => {
    const { store } = recordingWorkSignalStore({ failOnEnqueue: true });
    const controlPlane = recordingRelayControlPlane();

    await expect(
      runProjectionWakeRelayActiveSession({
        workerId: "worker-a",
        controlPlane,
        projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
        workSignalStore: store,
        sources: [
          {
            sourceContextName: "checkout",
            eventStore: eventStoreWithRows([storedEvent({ position: "101", eventType: "CheckoutSessionCreated" })]),
          },
        ],
        relayConfigs: checkoutRelayConfigs(),
        leaseTtlMs: 30_000,
        leaseRenewIntervalMs: 10_000,
      }),
    ).rejects.toThrow("control-plane unavailable");

    expect(controlPlane.advances).toEqual([]);
    expect(controlPlane.released).toBe(1);
  });

  it("uses notifications as hints and serializes duplicate catch-up through the durable cursor", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient();
    const events = eventStoreWithRows([]);
    const { store, inputs } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane();
    const completed: ProjectionWakeRelaySourceCatchUpCompletedEvent[] = [];

    const resultPromise = runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane,
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: events,
          listenerPool: listenerPoolFromClients([listener]),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        sourceCatchUpCompleted: (event) => {
          completed.push(event);
          if (event.reason === "startup") {
            events.rows.push(storedEvent({ position: "101", eventType: "CheckoutSessionCreated" }));
            listener.emit("platform_event_store_commits", "{}");
            listener.emit("platform_event_store_commits", "{}");
            return;
          }
          // Stop once both duplicate notifications have caught up: a catch-up queued after the
          // abort reads nothing.
          if (completed.filter((completedEvent) => completedEvent.reason === "notification").length === 2) {
            abortController.abort();
          }
        },
      },
    });

    const result = await resultPromise;

    expect(listener.queries).toContain("LISTEN platform_event_store_commits");
    expect(listener.queries).toContain("UNLISTEN platform_event_store_commits");
    expect(inputs).toHaveLength(1);
    expect(controlPlane.advances).toHaveLength(1);
    expect(controlPlane.advances[0]).toMatchObject({
      sourceContextName: "checkout",
      lastFanOutPosition: "101",
    });
    expect(completed.filter((event) => event.reason === "notification")).toHaveLength(2);
    expect(result).toMatchObject({
      status: "stopped",
      caughtUpEventCount: 1,
      cursorAdvanceCount: 1,
    });
  });

  it("keeps old and new live wake envelopes interoperable through durable catch-up during rolling deploy", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient();
    const events = eventStoreWithRows([]);
    const { store, inputs } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane();
    const completed: ProjectionWakeRelaySourceCatchUpCompletedEvent[] = [];

    const resultPromise = runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane,
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: events,
          listenerPool: listenerPoolFromClients([listener]),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        sourceCatchUpCompleted: (event) => {
          completed.push(event);
          if (event.reason === "startup") {
            events.rows.push(storedEvent({ position: "101", eventType: "CheckoutSessionCreated" }));
            listener.emit("platform_event_store_commits", JSON.stringify(checkoutWakeNotification({ eventCount: 1 })));
            return;
          }
          if (completed.filter((entry) => entry.reason === "notification").length === 1) {
            events.rows.push(storedEvent({ position: "102", eventType: "CheckoutSessionCreated" }));
            listener.emit(
              "platform_event_store_commits",
              JSON.stringify({
                ...checkoutWakeNotification({
                  firstGlobalPosition: parseGlobalPosition("102"),
                  lastGlobalPosition: parseGlobalPosition("102"),
                  eventCount: 1,
                }),
                payloadVersion: 2,
                payload: {
                  ...checkoutWakeNotification({
                    firstGlobalPosition: parseGlobalPosition("102"),
                    lastGlobalPosition: parseGlobalPosition("102"),
                    eventCount: 1,
                  }).payload,
                  additiveRoutingHint: "safe-over-wake-only",
                },
              }),
            );
            return;
          }
          if (completed.filter((entry) => entry.reason === "notification").length === 2) {
            abortController.abort();
          }
        },
      },
    });

    const result = await resultPromise;

    expect(completed.map((event) => [event.reason, event.eventCount])).toEqual([
      ["startup", 0],
      ["notification", 1],
      ["notification", 1],
    ]);
    expect(inputs).toHaveLength(2);
    expect(inputs.map((input) => input.requiredCursor)).toEqual(["checkout:101", "checkout:102"]);
    expect(controlPlane.advances).toMatchObject([
      { sourceContextName: "checkout", lastFanOutPosition: "101" },
      { sourceContextName: "checkout", lastFanOutPosition: "102" },
    ]);
    expect(result).toMatchObject({ status: "stopped", caughtUpEventCount: 2, cursorAdvanceCount: 2 });
  });

  it("reconnects listener connections and catches up durable rows after reconnect", async () => {
    const abortController = new AbortController();
    const firstListener = new FakeRelayListenerClient();
    const secondListener = new FakeRelayListenerClient();
    const events = eventStoreWithRows([]);
    const { store, inputs } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane();
    const connected: string[] = [];
    const completed: ProjectionWakeRelaySourceCatchUpCompletedEvent[] = [];

    const resultPromise = runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane,
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: events,
          listenerPool: listenerPoolFromClients([firstListener, secondListener]),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      reconnectBackoffMs: 1,
      signal: abortController.signal,
      observer: {
        listenerConnected: (event) => {
          connected.push(event.sourceContextName);
          if (connected.length === 1) {
            firstListener.fail(new Error("connection lost"));
            return;
          }

          events.rows.push(storedEvent({ position: "101", eventType: "CheckoutSessionCreated" }));
        },
        sourceCatchUpCompleted: (event) => {
          completed.push(event);
          if (event.reason === "reconnect") {
            abortController.abort();
          }
        },
      },
    });

    const result = await resultPromise;

    expect(firstListener.queries).toContain("LISTEN platform_event_store_commits");
    expect(firstListener.queries).toContain("UNLISTEN platform_event_store_commits");
    expect(secondListener.queries).toContain("LISTEN platform_event_store_commits");
    expect(secondListener.queries).toContain("UNLISTEN platform_event_store_commits");
    expect(inputs).toHaveLength(1);
    expect(controlPlane.advances).toMatchObject([
      {
        sourceContextName: "checkout",
        lastFanOutPosition: "101",
      },
    ]);
    expect(completed.map((event) => event.reason)).toEqual(["startup", "reconnect"]);
    expect(result).toMatchObject({
      status: "stopped",
      caughtUpEventCount: 1,
      cursorAdvanceCount: 1,
    });
  });

  it("destroys a reconnect that completes after shutdown and releases the lease only after it settles", async () => {
    const abortController = new AbortController();
    const firstListener = new FakeRelayListenerClient();
    const lateListener = new FakeRelayListenerClient();
    const order: string[] = [];
    let lateConnectSettled: Promise<void> = Promise.resolve();
    let connects = 0;
    const listenerPool = {
      connect: async () => {
        connects += 1;
        if (connects === 1) {
          return firstListener;
        }
        // The reconnect is paused in the pool while the session shuts down.
        const pending = new Promise<FakeRelayListenerClient>((resolve) => {
          setTimeout(() => {
            order.push("late-connect-resolved");
            resolve(lateListener);
          }, 20);
        });
        lateConnectSettled = pending.then(() => undefined);
        abortController.abort();
        return pending;
      },
    };

    const result = await runProjectionWakeRelayActiveSession({
      ...stopTestSessionInput(abortController, listenerPool, order),
      observer: {
        sourceCatchUpCompleted: (event) => {
          if (event.reason === "startup") {
            firstListener.fail(new Error("connection lost"));
          }
        },
      },
    });
    await lateConnectSettled;
    await settleTimers();

    expect(result).toMatchObject({ status: "stopped" });
    expect(connects).toBe(2);
    // The late client never LISTENs, so no listener outlives the lease.
    expect(lateListener.queries).toEqual([]);
    expect(order).toEqual(["late-connect-resolved", "lease-released"]);
    expect(lateListener.releasedWith).toBe(true);
    expect(firstListener.queries).toEqual([
      "LISTEN platform_event_store_commits",
      "UNLISTEN platform_event_store_commits",
    ]);
  });

  it("releases the lease at the stop deadline when a reconnect never settles and destroys its late client", async () => {
    const abortController = new AbortController();
    const firstListener = new FakeRelayListenerClient();
    const lateListener = new FakeRelayListenerClient();
    const order: string[] = [];
    const listenerEvents: string[] = [];
    let resolveLateConnect: (client: FakeRelayListenerClient) => void = () => {};
    let connects = 0;
    const listenerPool = {
      connect: async () => {
        connects += 1;
        if (connects === 1) {
          return firstListener;
        }
        // The reconnect never settles on its own.
        abortController.abort();
        return new Promise<FakeRelayListenerClient>((resolve) => {
          resolveLateConnect = resolve;
        });
      },
    };

    const result = await runProjectionWakeRelayActiveSession({
      ...stopTestSessionInput(abortController, listenerPool, order),
      listenerStopTimeoutMs: 25,
      observer: {
        listenerConnected: () => listenerEvents.push("connected"),
        sourceCatchUpCompleted: (event) => {
          if (event.reason === "startup") {
            firstListener.fail(new Error("connection lost"));
          }
        },
      },
    });

    expect(result).toMatchObject({ status: "stopped" });
    expect(order).toEqual(["lease-released"]);
    expect(lateListener.released).toBe(false);

    // The pool hands the client over only after the lease is gone.
    resolveLateConnect(lateListener);
    await settleTimers();

    expect(connects).toBe(2);
    expect(lateListener.queries).toEqual([]);
    expect(lateListener.releasedWith).toBe(true);
    expect(listenerEvents).toEqual(["connected"]);
  });

  it("releases the lease at the stop deadline when a startup LISTEN never settles", async () => {
    const abortController = new AbortController();
    let finishListen: () => void = () => {};
    const listener = new FakeRelayListenerClient({
      listenGate: new Promise<void>((resolve) => {
        finishListen = resolve;
      }),
    });
    const order: string[] = [];
    const listenerEvents: string[] = [];
    const caughtUp: string[] = [];
    let cursorReads = 0;
    setTimeout(() => abortController.abort(), 5);
    const sessionInput = stopTestSessionInput(abortController, listenerPoolFromClients([listener]), order);

    const result = await runProjectionWakeRelayActiveSession({
      ...sessionInput,
      controlPlane: {
        ...sessionInput.controlPlane,
        getProjectionWakeRelayCursor: async (sourceContextName: string) => {
          cursorReads += 1;
          return sessionInput.controlPlane.getProjectionWakeRelayCursor(sourceContextName);
        },
      },
      listenerStopTimeoutMs: 25,
      observer: {
        listenerConnected: () => listenerEvents.push("connected"),
        sourceCatchUpStarted: (event) => caughtUp.push(event.reason),
      },
    });

    expect(result).toMatchObject({ status: "stopped" });
    expect(order).toEqual(["lease-released"]);
    // The hung client is destroyed, not returned to the pool for reuse, without queueing UNLISTEN.
    expect(listener.releasedWith).toBeInstanceOf(Error);
    expect(listener.queries).toEqual(["LISTEN platform_event_store_commits"]);
    expect(listener.isListening("notification")).toBe(false);

    finishListen();
    await settleTimers();

    // A LISTEN that completes on the destroyed client is not reported as a live listener.
    expect(listenerEvents).toEqual([]);
    // An aborted startup starts no catch-up, so no cursor read can hold the stop.
    expect(caughtUp).toEqual([]);
    expect(cursorReads).toBe(0);
  });

  it("releases the lease within the stop budget when a catch-up cursor read never settles", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient();
    const order: string[] = [];
    let cursorReads = 0;
    const sessionInput = stopTestSessionInput(abortController, listenerPoolFromClients([listener]), order);

    const result = await runProjectionWakeRelayActiveSession({
      ...sessionInput,
      controlPlane: {
        ...sessionInput.controlPlane,
        getProjectionWakeRelayCursor: () => {
          cursorReads += 1;
          // The control database stops answering after the session is told to stop.
          abortController.abort();
          return new Promise<never>(() => {});
        },
      },
      listenerStopTimeoutMs: 25,
    });

    expect(result).toMatchObject({ status: "stopped" });
    expect(cursorReads).toBe(1);
    expect(order).toEqual(["lease-released"]);
    expect(listener.releasedWith).toBeDefined();
  });

  it("ends the session as lost when a lease renewal never answers before the lease runs out", async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const input = stopTestSessionInput(
        new AbortController(),
        listenerPoolFromClients([new FakeRelayListenerClient()]),
        order,
      );
      const renewLease = vi.fn(() => new Promise<never>(() => {}));
      const leaseLost = vi.fn();
      const session = runProjectionWakeRelayActiveSession({
        ...input,
        controlPlane: {
          ...input.controlPlane,
          acquireLease: async () => {
            // The lease runs from when it was asked for, not from this late answer.
            await new Promise((resolve) => setTimeout(resolve, 4_000));
            return input.controlPlane.acquireLease();
          },
          renewLease,
        },
        observer: { leaseLost },
      });

      await vi.advanceTimersByTimeAsync(29_999);
      expect(leaseLost).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(leaseLost).toHaveBeenCalledTimes(1);
      expect(renewLease).toHaveBeenCalledTimes(1);
      await expect(session).resolves.toMatchObject({ status: "lease-lost" });
      expect(order).toEqual(["lease-released"]);
    } finally {
      vi.useRealTimers();
    }
  }, 5_000);

  it("starts no cursor read for a catch-up queued after the session aborted", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient();
    const order: string[] = [];
    let cursorReads = 0;
    const sessionInput = stopTestSessionInput(abortController, listenerPoolFromClients([listener]), order);

    await runProjectionWakeRelayActiveSession({
      ...sessionInput,
      controlPlane: {
        ...sessionInput.controlPlane,
        getProjectionWakeRelayCursor: async (sourceContextName: string) => {
          cursorReads += 1;
          return sessionInput.controlPlane.getProjectionWakeRelayCursor(sourceContextName);
        },
      },
      listenerStopTimeoutMs: 25,
      observer: {
        sourceCatchUpCompleted: () => {
          // A notification arrives as the session stops; its queued catch-up reads nothing.
          abortController.abort();
          listener.emit("platform_event_store_commits", "{}");
        },
      },
    });

    expect(cursorReads).toBe(1);
    expect(order).toEqual(["lease-released"]);
  });

  it("destroys the listener client at the stop deadline when UNLISTEN never settles", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient({ unlistenGate: new Promise<void>(() => {}) });
    const order: string[] = [];

    const result = await runProjectionWakeRelayActiveSession({
      ...stopTestSessionInput(abortController, listenerPoolFromClients([listener]), order),
      listenerStopTimeoutMs: 25,
      observer: {
        sourceCatchUpCompleted: () => abortController.abort(),
      },
    });

    expect(result).toMatchObject({ status: "stopped" });
    expect(order).toEqual(["lease-released"]);
    expect(listener.queries).toEqual(["LISTEN platform_event_store_commits", "UNLISTEN platform_event_store_commits"]);
    expect(listener.releasedWith).toBeInstanceOf(Error);
  });

  it("keeps the listener error handler attached until the listener client is released", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient({ recordErrorListenerDuringUnlisten: true });
    const { store } = recordingWorkSignalStore();

    await runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane: recordingRelayControlPlane(),
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: eventStoreWithRows([]),
          listenerPool: listenerPoolFromClients([listener]),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        sourceCatchUpCompleted: () => abortController.abort(),
      },
    });

    expect(listener.hadErrorListenerDuringUnlisten).toBe(true);
    expect(listener.isListening("error")).toBe(false);
  });

  it("never LISTENs on a transaction-pooled listener pool and still catches up durable rows (#12534)", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient();
    const { store, inputs } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane();
    const listenerFailures: unknown[] = [];

    const result = await runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane,
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: eventStoreWithRows([storedEvent({ position: "101", eventType: "CheckoutSessionCreated" })]),
          listenerPool: markTransactionPooledPgPool(listenerPoolFromClients([listener])),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        listenerUnavailable: (event) => listenerFailures.push(event.error),
        sourceCatchUpCompleted: () => abortController.abort(),
      },
    });

    expect(listener.queries).toEqual([]);
    expect(listenerFailures).toHaveLength(1);
    expect(inputs).toHaveLength(1);
    expect(result).toMatchObject({ status: "stopped", caughtUpEventCount: 1, cursorAdvanceCount: 1 });
  });

  it("continues durable startup catch-up when listener setup cleanup fails", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient({ failListen: true, failUnlisten: true });
    const { store, inputs } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane();
    const listenerFailures: unknown[] = [];

    const result = await runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane,
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: eventStoreWithRows([storedEvent({ position: "101", eventType: "CheckoutSessionCreated" })]),
          listenerPool: listenerPoolFromClients([listener]),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        listenerUnavailable: (event) => listenerFailures.push(event.error),
        listenerDisconnected: (event) => {
          if (event.error) {
            listenerFailures.push(event.error);
          }
        },
        sourceCatchUpCompleted: () => abortController.abort(),
      },
    });

    expect(listener.queries).toEqual(["LISTEN platform_event_store_commits", "UNLISTEN platform_event_store_commits"]);
    expect(listener.released).toBe(true);
    expect(listenerFailures).toHaveLength(2);
    expect(inputs).toHaveLength(1);
    expect(controlPlane.advances).toMatchObject([
      {
        sourceContextName: "checkout",
        lastFanOutPosition: "101",
      },
    ]);
    expect(result).toMatchObject({
      status: "stopped",
      caughtUpEventCount: 1,
      cursorAdvanceCount: 1,
    });
  });

  it("replays durable rows as a coalescable duplicate after a crash between durable enqueue and cursor advance", async () => {
    const controlPlaneOptions = { rejectCursorAdvance: true };
    const controlPlane = recordingRelayControlPlane(controlPlaneOptions);
    const { store, inputs } = recordingWorkSignalStore();
    const events = eventStoreWithRows([storedEvent({ position: "101", eventType: "CheckoutSessionCreated" })]);
    const index = checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] });

    // Session 1: the durable enqueue succeeds, then the relay dies before the
    // source cursor is persisted.
    await expect(
      runProjectionWakeRelayActiveSession({
        workerId: "worker-a",
        controlPlane,
        projectionInterestIndex: index,
        workSignalStore: store,
        sources: [{ sourceContextName: "checkout", eventStore: events }],
        relayConfigs: checkoutRelayConfigs(),
        leaseTtlMs: 30_000,
        leaseRenewIntervalMs: 10_000,
      }),
    ).rejects.toThrow("cursor advance was rejected");

    expect(inputs).toHaveLength(1);
    expect(controlPlane.advances).toEqual([]);

    // Session 2 (restart): catch-up replays from the unadvanced cursor. The
    // same durable rows fan out again so nothing is lost, and the duplicate
    // enqueue lands on the identical coalescing identity so the durable store
    // coalesces it instead of duplicating work.
    controlPlaneOptions.rejectCursorAdvance = false;
    const abortController = new AbortController();
    const result = await runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane,
      projectionInterestIndex: index,
      workSignalStore: store,
      sources: [{ sourceContextName: "checkout", eventStore: events }],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        sourceCatchUpCompleted: () => abortController.abort(),
      },
    });

    expect(result).toMatchObject({ status: "stopped", caughtUpEventCount: 1, cursorAdvanceCount: 1 });
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toMatchObject({
      checkpointKey: inputs[0].checkpointKey,
      requiredPosition: inputs[0].requiredPosition,
      requiredCursor: inputs[0].requiredCursor,
    });
    expect(
      createProjectionWakeIntentCoalescingKey({
        sourceContextName: inputs[1].sourceContextName,
        targetContextName: inputs[1].targetContextName,
        projectionName: inputs[1].projectionName,
        checkpointKey: inputs[1].checkpointKey,
        priorityLane: inputs[1].priorityLane ?? "standard",
      }),
    ).toBe(
      createProjectionWakeIntentCoalescingKey({
        sourceContextName: inputs[0].sourceContextName,
        targetContextName: inputs[0].targetContextName,
        projectionName: inputs[0].projectionName,
        checkpointKey: inputs[0].checkpointKey,
        priorityLane: inputs[0].priorityLane ?? "standard",
      }),
    );
    expect(controlPlane.advances).toMatchObject([{ sourceContextName: "checkout", lastFanOutPosition: "101" }]);
  });

  it("reads a source's events without their payloads, which a wake does not carry", async () => {
    const abortController = new AbortController();
    const events = eventStoreWithRows([storedEvent({ position: "101", eventType: "CheckoutSessionCreated" })]);
    const { store, inputs } = recordingWorkSignalStore();

    const result = await runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane: recordingRelayControlPlane(),
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [{ sourceContextName: "checkout", eventStore: events }],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        sourceCatchUpCompleted: () => abortController.abort(),
      },
    });

    expect(result).toMatchObject({ status: "stopped", caughtUpEventCount: 1, cursorAdvanceCount: 1 });
    expect(inputs).toHaveLength(1);
    expect(events.reads.map((read) => [read?.limit, read?.omitPayloads])).toEqual([[100, true]]);
  });

  it("treats stale out-of-order notifications as no-ops once the cursor has advanced past their positions", async () => {
    const abortController = new AbortController();
    const listener = new FakeRelayListenerClient();
    const events = eventStoreWithRows([
      storedEvent({ position: "101", eventType: "CheckoutSessionCreated" }),
      storedEvent({ position: "102", eventType: "CheckoutSessionCreated" }),
    ]);
    const { store, inputs } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane();
    const completed: ProjectionWakeRelaySourceCatchUpCompletedEvent[] = [];

    const result = await runProjectionWakeRelayActiveSession({
      workerId: "worker-a",
      controlPlane,
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: events,
          listenerPool: listenerPoolFromClients([listener]),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      signal: abortController.signal,
      observer: {
        sourceCatchUpCompleted: (event) => {
          completed.push(event);
          if (event.reason === "startup") {
            // A delayed notification referencing positions the cursor already
            // passed arrives after newer positions were fanned out.
            listener.emit(
              "platform_event_store_commits",
              JSON.stringify(
                checkoutWakeNotification({
                  firstGlobalPosition: parseGlobalPosition("101"),
                  lastGlobalPosition: parseGlobalPosition("101"),
                  eventCount: 1,
                }),
              ),
            );
            return;
          }
          abortController.abort();
        },
      },
    });

    expect(completed.map((event) => [event.reason, event.eventCount])).toEqual([
      ["startup", 2],
      ["notification", 0],
    ]);
    expect(inputs).toHaveLength(1);
    expect(controlPlane.advances).toMatchObject([{ sourceContextName: "checkout", lastFanOutPosition: "102" }]);
    expect(result).toMatchObject({ status: "stopped", caughtUpEventCount: 2, cursorAdvanceCount: 1 });
  });

  it("performs no listener, fan-out, or cursor work when the active lease is held by another relay", async () => {
    const listener = new FakeRelayListenerClient();
    const { store, inputs } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane({ missLease: true });
    const missed: ProjectionWakeRelayLeaseEvent[] = [];

    const result = await runProjectionWakeRelayActiveSession({
      workerId: "worker-b",
      controlPlane,
      projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
      workSignalStore: store,
      sources: [
        {
          sourceContextName: "checkout",
          eventStore: eventStoreWithRows([storedEvent({ position: "101", eventType: "CheckoutSessionCreated" })]),
          listenerPool: listenerPoolFromClients([listener]),
        },
      ],
      relayConfigs: checkoutRelayConfigs(),
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      observer: {
        leaseMissed: (event) => missed.push(event),
      },
    });

    expect(result).toMatchObject({
      status: "lease-missed",
      caughtUpEventCount: 0,
      cursorAdvanceCount: 0,
    });
    expect(missed).toMatchObject([{ leaseName: "projection-wake-relay:active", workerId: "worker-b" }]);
    expect(inputs).toEqual([]);
    expect(listener.queries).toEqual([]);
    expect(controlPlane.advances).toEqual([]);
    expect(controlPlane.released).toBe(0);
  });

  it("fails closed when cursor advancement is rejected by lease fencing", async () => {
    const { store } = recordingWorkSignalStore();
    const controlPlane = recordingRelayControlPlane({ rejectCursorAdvance: true });

    await expect(
      runProjectionWakeRelayActiveSession({
        workerId: "worker-a",
        controlPlane,
        projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
        workSignalStore: store,
        sources: [
          {
            sourceContextName: "checkout",
            eventStore: eventStoreWithRows([storedEvent({ position: "101", eventType: "CheckoutSessionCreated" })]),
          },
        ],
        relayConfigs: checkoutRelayConfigs(),
        leaseTtlMs: 30_000,
        leaseRenewIntervalMs: 10_000,
      }),
    ).rejects.toThrow("cursor advance was rejected");
  });

  describe("beside the native host's schedule", () => {
    const CHECKPOINT = "checkout-session-pages:checkout:v1";

    // The relay session over a source with one scheduled group, until `end`.
    function relaying(options: { wakes: ReturnType<typeof createScheduledWakes>; failOnEnqueue?: boolean }) {
      const abortController = new AbortController();
      const listener = new FakeRelayListenerClient();
      const events = eventStoreWithRows([storedEvent({ position: "101", eventType: "CheckoutSessionCreated" })]);
      const signals = { failOnEnqueue: options.failOnEnqueue ?? false };
      const { store, inputs } = recordingWorkSignalStore(signals);
      const controlPlane = recordingRelayControlPlane();
      const skipped: string[] = [];
      const index = checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] });
      const session = runProjectionWakeRelayActiveSession({
        workerId: "worker-a",
        controlPlane,
        projectionInterestIndex: index,
        workSignalStore: store,
        sources: [
          { sourceContextName: "checkout", eventStore: events, listenerPool: listenerPoolFromClients([listener]) },
        ],
        relayConfigs: checkoutRelayConfigs(),
        leaseTtlMs: 30_000,
        leaseRenewIntervalMs: 10_000,
        reconnectBackoffMs: 100,
        scheduledWakes: options.wakes.relay,
        signal: abortController.signal,
        observer: { fanOutSkipped: (event) => void skipped.push(event.reason) },
      });
      return {
        signals,
        skipped,
        controlPlane,
        stored: () =>
          inputs.map(({ checkpointKey, requiredPosition, metadata }) => [
            checkpointKey,
            String(requiredPosition),
            metadata?.projectionWakeRelayCatchUpReason,
          ]),
        commit: (position: string) => {
          events.rows.push(storedEvent({ position, eventType: "CheckoutSessionCreated" }));
          listener.emit("platform_event_store_commits", "{}");
        },
        cursor: async () => (await controlPlane.getProjectionWakeRelayCursor("checkout"))?.lastFanOutPosition,
        end: async () => {
          abortController.abort();
          return session;
        },
      };
    }

    function scheduled(told: boolean) {
      const sent: string[] = [];
      const turns: unknown[] = [];
      const wakes = createScheduledWakes({
        told,
        send: (source) => void sent.push(source),
        onTurn: (turn) => void turns.push(turn),
        now: () => Date.parse("2026-06-10T12:00:00.250Z"),
      });
      const at = (lastGlobalPosition: string) =>
        ({ subscriptions: [{ checkpointKey: CHECKPOINT, lastGlobalPosition }] }) as unknown as Parameters<
          typeof wakes.add
        >[0];
      wakes.add(at("0"));
      return { wakes, sent, turns, at };
    }

    it("tells it of an event and stores no wake while it looks for itself", async () => {
      const { wakes, sent, turns, at } = scheduled(true);
      wakes.looked();
      const relay = relaying({ wakes });
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(101n));
      relay.commit("102");
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(102n));
      wakes.observed(at("102"));
      await relay.end();
      expect([relay.stored(), relay.skipped, sent]).toEqual([[], ["scheduled", "scheduled"], ["checkout"]]);
      expect(turns).toEqual([{ wake: "told", durationMs: 250 }]);
    });

    it("stores every wake as ever without the setting, and only measures", async () => {
      const { wakes, sent, turns, at } = scheduled(false);
      wakes.looked();
      const relay = relaying({ wakes });
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(101n));
      relay.commit("102");
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(102n));
      wakes.observed(at("102"));
      wakes.down();
      await settleTimers();
      await relay.end();
      expect(relay.stored()).toEqual([
        [CHECKPOINT, "101", "startup"],
        [CHECKPOINT, "102", "notification"],
      ]);
      expect([sent, turns]).toEqual([[], [{ wake: "stored", durationMs: 250 }]]);
    });

    it("stores one wake at its cursor once the schedule ends, though no further event comes", async () => {
      const { wakes } = scheduled(true);
      wakes.looked();
      const relay = relaying({ wakes, failOnEnqueue: true });
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(101n));
      relay.commit("102");
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(102n));
      expect(relay.stored()).toEqual([]);

      // The store fails first, and is asked again without anything else happening.
      wakes.down();
      await vi.waitFor(() => expect(relay.stored()).toHaveLength(1));
      relay.signals.failOnEnqueue = false;
      await vi.waitFor(() => expect(relay.stored()).toHaveLength(2));
      // From here on each event has its own wake, until the schedule looks again.
      relay.commit("103");
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(103n));
      wakes.looked();
      relay.commit("104");
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(104n));
      await relay.end();
      const owed = [CHECKPOINT, "102", "schedule-ended"];
      expect(relay.stored()).toEqual([owed, owed, [CHECKPOINT, "103", "notification"]]);
    });

    it("stores that wake too when it takes the relay over while its own schedule is down", async () => {
      const { wakes } = scheduled(true);
      wakes.down();
      const relay = relaying({ wakes });
      // What another worker's relay had passed by.
      await relay.controlPlane.advanceProjectionWakeRelayCursor({
        sourceContextName: "checkout",
        lastFanOutPosition: "101",
        lease: (await relay.controlPlane.acquireLease())!,
      });
      await vi.waitFor(() => expect(relay.stored().length).toBeGreaterThan(0));
      await relay.end();
      expect(relay.stored().at(-1)).toEqual([CHECKPOINT, "101", "startup"]);
    });

    it("owes nothing to a schedule that looks again before the store answers", async () => {
      const { wakes } = scheduled(true);
      wakes.looked();
      const relay = relaying({ wakes, failOnEnqueue: true });
      await vi.waitFor(async () => expect(await relay.cursor()).toBe(101n));
      wakes.down();
      await vi.waitFor(() => expect(relay.stored()).toHaveLength(1));
      wakes.looked();
      await new Promise((resolve) => setTimeout(resolve, 250));
      await relay.end();
      expect(relay.stored()).toHaveLength(1);
    });
  });

  it("does not acquire the active lease when no enabled source runtime is configured", async () => {
    const controlPlane = recordingRelayControlPlane();

    await expect(
      runProjectionWakeRelayActiveSession({
        workerId: "worker-a",
        controlPlane,
        projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
        workSignalStore: recordingWorkSignalStore().store,
        sources: [],
        relayConfigs: checkoutRelayConfigs(),
        leaseTtlMs: 30_000,
        leaseRenewIntervalMs: 10_000,
      }),
    ).resolves.toMatchObject({
      status: "no-enabled-sources",
      sourceContextNames: [],
    });
    expect(controlPlane.acquired).toBe(0);
  });
});

function checkoutWakeNotification(
  overrides: Partial<EventStoreWakeNotificationEnvelope["payload"]> = {},
): EventStoreWakeNotificationEnvelope {
  return {
    schemaVersion: 1,
    payloadVersion: 1,
    kind: "event-store.commit",
    source: "event-core-postgres",
    emittedAt: parseIsoUtcTimestamp("2026-06-10T12:00:00.000Z"),
    correlationId: "trace_checkout_1",
    payload: {
      sourceContextName: "checkout",
      streamCategory: "checkout.session",
      firstGlobalPosition: parseGlobalPosition("101"),
      lastGlobalPosition: parseGlobalPosition("102"),
      eventCount: 2,
      eventTypes: ["CheckoutSessionCreated"],
      ...overrides,
    },
  };
}

function checkoutRelayConfigs() {
  const registry: SourceContextWakeRegistryEntry[] = sourceContextWakeRegistry.map((entry) => {
    if (entry.sourceContextName !== "checkout") {
      return entry;
    }

    return {
      ...entry,
      rolloutState: "staging-enabled",
      enablement: {
        eventStoreWakeNotifications: true,
        relayFanOut: true,
      },
    };
  });

  return listSourceContextWakeRelayConfigs({ registry });
}

function checkoutProjectionIndex(
  input: Readonly<{ eventTypes: readonly string[]; streamPrefixes?: readonly string[] }>,
) {
  return buildProjectionInterestIndex({
    generatedAt: GENERATED_AT,
    projectionGroups: [
      projectionGroup({
        targetContextName: "checkout",
        projectionName: "checkout-session-pages",
        ownedTables: ["checkout_session_pages"],
        runners: [
          runner({
            sourceContextName: "checkout",
            targetContextName: "checkout",
            projectionName: "checkout-session-pages",
            eventTypes: input.eventTypes,
            streamPrefixes: input.streamPrefixes,
          }),
        ],
      }),
    ],
  });
}

function recordingWorkSignalStore(options: { failOnEnqueue?: boolean } = {}) {
  const inputs: EnqueueProjectionWakeIntentInput[] = [];

  return {
    inputs,
    store: {
      enqueueProjectionWakeIntent: async (input: EnqueueProjectionWakeIntentInput) => {
        inputs.push(input);
        if (options.failOnEnqueue) {
          throw new Error("control-plane unavailable");
        }

        return wakeIntentRecord(input, inputs.length);
      },
    },
  };
}

function createProjectionWakeIntentCoalescingKey(input: {
  sourceContextName: string;
  targetContextName: string;
  projectionName: string;
  checkpointKey: string;
  priorityLane: WorkSignalPriorityLane;
}): string {
  return [
    "projection-wake",
    input.sourceContextName,
    input.targetContextName,
    input.projectionName,
    input.checkpointKey,
    input.priorityLane,
  ].join(":");
}

function recordingRelayControlPlane(options: { rejectCursorAdvance?: boolean; missLease?: boolean } = {}) {
  const lease = {
    leaseName: "projection-wake-relay:active",
    ownerId: "worker-a",
    fencingToken: "1",
    expiresAt: "2026-06-10T12:01:00.000Z",
  };
  const cursors = new Map<string, { lastFanOutPosition: bigint; lastRequiredCursor: string | null }>();
  const advances: Array<{
    sourceContextName: string;
    lastFanOutPosition: string;
    lastRequiredCursor: string | null;
    lease: typeof lease;
  }> = [];

  const controlPlane = {
    advances,
    acquired: 0,
    released: 0,
    acquireLease: async () => {
      if (options.missLease) {
        return null;
      }

      controlPlane.acquired += 1;
      return lease;
    },
    renewLease: async () => true,
    releaseLease: async () => {
      controlPlane.released += 1;
    },
    getProjectionWakeRelayCursor: async (sourceContextName: string) => {
      const cursor = cursors.get(sourceContextName);
      return cursor
        ? {
            sourceContextName,
            lastFanOutPosition: cursor.lastFanOutPosition,
            lastRequiredCursor: cursor.lastRequiredCursor,
            ownerId: lease.ownerId,
            fencingToken: lease.fencingToken,
            metadata: {},
            updatedAt: "2026-06-10T12:00:00.000Z",
          }
        : null;
    },
    advanceProjectionWakeRelayCursor: async (input: {
      sourceContextName: string;
      lastFanOutPosition: bigint | number | string;
      lastRequiredCursor?: string | null;
      lease: typeof lease;
    }) => {
      if (options.rejectCursorAdvance) {
        return null;
      }

      const nextPosition = BigInt(input.lastFanOutPosition);
      const existing = cursors.get(input.sourceContextName);
      const currentPosition = existing?.lastFanOutPosition ?? 0n;
      if (nextPosition > currentPosition) {
        cursors.set(input.sourceContextName, {
          lastFanOutPosition: nextPosition,
          lastRequiredCursor: input.lastRequiredCursor ?? null,
        });
        advances.push({
          sourceContextName: input.sourceContextName,
          lastFanOutPosition: nextPosition.toString(),
          lastRequiredCursor: input.lastRequiredCursor ?? null,
          lease: input.lease,
        });
      }

      return {
        sourceContextName: input.sourceContextName,
        lastFanOutPosition: cursors.get(input.sourceContextName)?.lastFanOutPosition ?? currentPosition,
        lastRequiredCursor:
          cursors.get(input.sourceContextName)?.lastRequiredCursor ?? existing?.lastRequiredCursor ?? null,
        ownerId: lease.ownerId,
        fencingToken: lease.fencingToken,
        metadata: {},
        updatedAt: "2026-06-10T12:00:00.000Z",
      };
    },
  };

  return controlPlane;
}

function eventStoreWithRows(rows: ReturnType<typeof storedEvent>[]) {
  const reads: (Readonly<{ limit?: number; omitPayloads?: boolean | undefined }> | undefined)[] = [];
  return {
    rows,
    reads,
    readAll: async (input?: {
      afterGlobalPosition?: ReturnType<typeof parseGlobalPosition>;
      streamPrefixes?: readonly string[];
      limit?: number;
      omitPayloads?: boolean | undefined;
    }) => {
      reads.push(input);
      const after = BigInt(input?.afterGlobalPosition ?? "0");
      const prefixes = input?.streamPrefixes ?? [];
      const limit = input?.limit ?? 500;

      return rows
        .filter((event) => BigInt(event.globalPosition) > after)
        .filter((event) => prefixes.length === 0 || prefixes.some((prefix) => event.streamId.startsWith(prefix)))
        .slice(0, limit);
    },
  };
}

function storedEvent(input: { position: string; eventType: string }) {
  return {
    eventId: `evt_${input.position}` as never,
    streamId: `checkout.session-${input.position}`,
    streamVersion: Number(input.position),
    globalPosition: parseGlobalPosition(input.position),
    tenantId: "tnt_test" as never,
    eventType: input.eventType,
    payload: {},
    metadata: {},
    occurredAt: parseIsoUtcTimestamp("2026-06-10T12:00:00.000Z"),
    recordedAt: parseIsoUtcTimestamp("2026-06-10T12:00:00.000Z"),
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_test" as never,
    traceId: "trace_checkout_1" as never,
  };
}

class FakeRelayListenerClient {
  readonly queries: string[] = [];
  private readonly listeners = new Map<string, Set<(message?: unknown) => void>>();
  released = false;
  releasedWith: unknown = undefined;
  hadErrorListenerDuringUnlisten = false;

  constructor(
    private readonly options: Readonly<{
      failListen?: boolean;
      failUnlisten?: boolean;
      recordErrorListenerDuringUnlisten?: boolean;
      listenGate?: Promise<void>;
      unlistenGate?: Promise<void>;
    }> = {},
  ) {}

  async query(sql: string) {
    this.queries.push(sql);
    if (this.options.recordErrorListenerDuringUnlisten && sql.startsWith("UNLISTEN ")) {
      this.hadErrorListenerDuringUnlisten = this.isListening("error");
    }
    if (this.options.listenGate && sql.startsWith("LISTEN ")) {
      await this.options.listenGate;
    }
    if (this.options.unlistenGate && sql.startsWith("UNLISTEN ")) {
      await this.options.unlistenGate;
    }
    if (this.options.failListen && sql.startsWith("LISTEN ")) {
      throw new Error("LISTEN failed");
    }
    if (this.options.failUnlisten && sql.startsWith("UNLISTEN ")) {
      throw new Error("UNLISTEN failed");
    }

    return { rows: [], rowCount: 0 };
  }

  release(destroy?: unknown) {
    this.released = true;
    this.releasedWith = destroy;
  }

  on(event: "notification" | "error", listener: (message?: unknown) => void) {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
  }

  off(event: "notification" | "error", listener: (message?: unknown) => void) {
    this.listeners.get(event)?.delete(listener);
  }

  isListening(event: "notification" | "error") {
    return (this.listeners.get(event)?.size ?? 0) > 0;
  }

  emit(channel: string, payload: string) {
    for (const listener of this.listeners.get("notification") ?? []) {
      listener({ channel, payload });
    }
  }

  fail(error: unknown) {
    for (const listener of this.listeners.get("error") ?? []) {
      listener(error);
    }
  }
}

function stopTestSessionInput(
  abortController: AbortController,
  listenerPool: Pick<ReturnType<typeof listenerPoolFromClients>, "connect">,
  order: string[],
) {
  const controlPlane = recordingRelayControlPlane();
  return {
    workerId: "worker-a",
    controlPlane: {
      ...controlPlane,
      releaseLease: async () => {
        order.push("lease-released");
        await controlPlane.releaseLease();
      },
    },
    projectionInterestIndex: checkoutProjectionIndex({ eventTypes: ["CheckoutSessionCreated"] }),
    workSignalStore: recordingWorkSignalStore().store,
    sources: [{ sourceContextName: "checkout", eventStore: eventStoreWithRows([]), listenerPool }],
    relayConfigs: checkoutRelayConfigs(),
    leaseTtlMs: 30_000,
    leaseRenewIntervalMs: 10_000,
    reconnectBackoffMs: 1,
    signal: abortController.signal,
  };
}

function settleTimers() {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

function listenerPoolFromClients(clients: FakeRelayListenerClient[]) {
  return {
    connect: async () => {
      const client = clients.shift();
      if (!client) {
        throw new Error("No fake listener client available.");
      }

      return client;
    },
  };
}

function wakeIntentRecord(input: EnqueueProjectionWakeIntentInput, sequence: number): ProjectionWakeIntentRecord {
  const priorityLane: WorkSignalPriorityLane = input.priorityLane ?? "standard";

  return {
    wakeIntentId: `projection-wake-${sequence}`,
    coalescingKey: input.coalescingKey ?? `coalescing-${sequence}`,
    sourceContextName: input.sourceContextName,
    targetContextName: input.targetContextName,
    projectionName: input.projectionName,
    checkpointKey: input.checkpointKey,
    requiredPosition: BigInt(input.requiredPosition),
    requiredCursor: input.requiredCursor ?? null,
    priorityLane,
    origin: input.origin,
    schemaVersion: input.schemaVersion ?? 1,
    payloadVersion: input.payloadVersion ?? 1,
    correlationId: input.correlationId ?? null,
    metadata: input.metadata ?? {},
    state: "queued",
    claimOwnerId: null,
    claimFencingToken: null,
    claimedRequiredPosition: null,
    claimedRequiredCursor: null,
    claimedUntil: null,
    nextEligibleAt: NOW,
    attemptCount: 0,
    lastError: null,
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: new Date("2026-06-10T12:05:00.000Z"),
    completedAt: null,
  };
}

function projectionGroup(
  input: Readonly<{
    targetContextName: string;
    projectionName: string;
    ownedTables: readonly string[];
    runners: readonly ReturnType<typeof runner>[];
  }>,
): ContextProjectionGroup {
  return {
    projectionName: input.projectionName,
    projectionRevision: 1,
    targetContextName: input.targetContextName,
    sourceContextNames: input.runners.map((entry) => entry.sourceContextName),
    optionalSourceContextNames: [],
    ownedTables: input.ownedTables,
    requiredDuringBootstrap: false,
    subscriptionRunners: input.runners,
    reset: async () => {},
    getStatus: () => ({}) as never,
    refreshStatus: async () => ({}) as never,
    markRevisionSynced: async () => {},
  };
}

function runner(
  input: Readonly<{
    sourceContextName: string;
    targetContextName: string;
    projectionName: string;
    eventTypes?: readonly string[];
    streamPrefixes?: readonly string[];
  }>,
) {
  return {
    subscriptionName: `${input.targetContextName}.${input.projectionName}.${input.sourceContextName}`,
    projectionName: input.projectionName,
    sourceContextName: input.sourceContextName,
    targetContextName: input.targetContextName,
    subscriptionVersion: 1,
    checkpointKey: `${input.projectionName}:${input.sourceContextName}:v1`,
    eventTypes: input.eventTypes,
    streamPrefixes: input.streamPrefixes,
    order: 0,
    runOnce: async () => ({}) as never,
    getStatus: () => ({}) as never,
    refreshStatus: async () => ({}) as never,
    reset: async () => {},
    retryBlockedStream: async () => ({}) as never,
  };
}
