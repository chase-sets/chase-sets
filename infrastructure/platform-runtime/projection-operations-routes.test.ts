import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  createProjectionOperationsRoutes,
  loadBlockedProjectionState,
  type ProjectionOperationsRouteOptions,
} from "./projection-operations-routes";
import type { ResolvedActor } from "./auth";
import type { ApiHostRuntime } from "./api";
import type { PlatformControlPlane, ProjectionOperationKind, ProjectionOperationRecord } from "./control-plane";

const platformActor = {
  sessionId: "sess_1",
  tenantId: "tenant_1",
  userId: "user_1",
  accountId: "account_1",
  membershipId: "member_1",
  roleKey: "platform-admin",
  permissions: ["projection-operations.view", "projection-operations.operate", "projection-operations.rebuild"],
} satisfies ResolvedActor;

function createRouteApp(
  actor: ResolvedActor | null,
  runtime: ApiHostRuntime = createRuntime(),
  options: Partial<ProjectionOperationsRouteOptions> = {},
) {
  const app = new Hono<{ Variables: { actor: ResolvedActor | null } }>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route(
    "/",
    createProjectionOperationsRoutes(runtime, {
      deriveProjectionTriage: vi.fn(() => ({
        attentionItems: [],
        repairQueue: [],
        activeWorkerCount: 0,
        staleWorkerCount: 0,
      })),
      deriveWakeAttentionItems: vi.fn(() => []),
      ...options,
    }),
  );
  return app;
}

function createRuntime(projectionGroups: ApiHostRuntime["projectionGroups"] = []): ApiHostRuntime {
  return {
    accountCapabilityRegistry: [],
    mountedContexts: [],
    mountedModules: [],
    services: {},
    projectionGroups,
    subscriptionRunners: [],
  };
}

function createControlPlane(overrides: Partial<PlatformControlPlane> = {}): PlatformControlPlane {
  return {
    listProjectionStatusSnapshots: vi.fn(async () => []),
    listWorkerHeartbeats: vi.fn(async () => []),
    readWorkerHeartbeatHistory: vi.fn(async () => ({
      snapshotAt: new Date().toISOString(),
      workers: [],
      summary: {
        activeOrStaleCount: 0,
        expiredTotalCount: 0,
        expiredWithinDiagnosticWindowCount: 0,
        expiredReturnedCount: 0,
        expiredTruncated: false,
        expiredDiagnosticLimit: 100,
        diagnosticWindowMs: 604_800_000,
      },
    })),
    listRunnerStatuses: vi.fn(async () => []),
    listProjectionOperations: vi.fn(async () => []),
    summarizeProjectionOperations: vi.fn(async () => ({
      queuedCount: "0",
      runningCount: "0",
      failedCount: "0",
      cancelRequestedCount: "0",
      oldestQueuedAt: null,
      oldestRunningAt: null,
      averageDurationMs: null,
    })),
    ...overrides,
  } as unknown as PlatformControlPlane;
}

function projectionOperation(
  operationId: string,
  operationKind: ProjectionOperationKind = "retry-blocked-stream",
): ProjectionOperationRecord {
  return {
    operationId,
    operationKind,
    state: "queued",
    contextName: "catalog",
    projectionName: operationKind === "retry-blocked-stream" ? null : "catalog-item-projection",
    projectionKey: operationKind === "retry-blocked-stream" ? "catalog.projection" : null,
    streamId: operationKind === "retry-blocked-stream" ? "stream_1" : null,
    requestedByUserId: platformActor.userId,
    requestedByAccountId: platformActor.accountId,
    claimOwnerId: null,
    claimFencingToken: null,
    claimedUntil: null,
    attemptCount: 0,
    nextEligibleAt: "2026-06-29T00:00:00.000Z",
    progress: {},
    result: null,
    error: null,
    requestedAt: "2026-06-29T00:00:00.000Z",
    startedAt: null,
    updatedAt: "2026-06-29T00:00:00.000Z",
    completedAt: null,
  };
}

function identityConsentGroup(blockedStreamCount: number, poisonEventCount: number) {
  const status = {
    targetContextName: "identity",
    projectionName: "identity-consent-projection",
    projectionRevision: 1,
    storedProjectionRevision: 1,
    revisionStale: false,
    sourceContextNames: ["identity"],
    ownedTables: ["identity_consents"],
    requiredDuringBootstrap: false,
    initialized: true,
    caughtUp: false,
    state: blockedStreamCount > 0 || poisonEventCount > 0 ? "error" : "caught-up",
    lastError: null,
    outstandingEventCount: "0",
    blockedStreamCount,
    poisonEventCount,
    updatedAt: "2026-07-06T00:00:00.000Z",
    subscriptions: [
      {
        checkpointKey: "identity-consent-projection:identity:v1",
        subscriptionName: "identity-consent-projection",
        projectionName: "identity-consent-projection",
        sourceContextName: "identity",
        targetContextName: "identity",
        subscriptionVersion: 1,
        initialized: true,
        lastGlobalPosition: "1",
        sourceHeadGlobalPosition: "1",
        outstandingEventCount: "0",
        processedEvents: 0,
        state: "caught-up",
        lastError: null,
        blockedStreamCount,
        poisonEventCount,
        updatedAt: "2026-07-06T00:00:00.000Z",
      },
    ],
  };
  return {
    targetContextName: status.targetContextName,
    projectionName: status.projectionName,
    requiredDuringBootstrap: false,
    subscriptionRunners: [],
    refreshStatus: vi.fn(async () => status),
    getStatus: () => status,
  } as unknown as ApiHostRuntime["projectionGroups"][number];
}

function createIdentityConsentProjectionRuntime(
  projectionGroups: ApiHostRuntime["projectionGroups"] = [],
): ApiHostRuntime {
  const pool = {
    query: vi.fn(async <Row>(sql: string) => {
      if (sql.includes("FROM event_projection_blocked_streams")) {
        return {
          rows: [
            {
              projection_key: "identity-consent-projection:identity:v1",
              stream_id: "identity.legacy-fact-1",
              first_blocked_global_position: "1",
              first_blocked_stream_version: "1",
              last_seen_global_position: "1",
              deferred_event_count: "0",
              state: "blocked",
            } as Row,
          ],
          rowCount: 1,
        };
      }

      if (sql.includes("FROM event_projection_poison_events")) {
        return {
          rows: [
            {
              projection_key: "identity-consent-projection:identity:v1",
              event_id: "evt_identity_legacy_1",
              projection_name: "identity-consent-projection",
              projection_kind: "subscription",
              target_context_name: "identity",
              source_context_name: "identity",
              projection_revision: "0",
              subscription_version: "0",
              stream_id: "identity.legacy-fact-1",
              stream_version: "1",
              event_type: "identity.legacy-fact-recorded",
              global_position: "1",
              failure_kind: "poison",
              error_message: null,
              error_stack: null,
              state: "blocked",
              retry_count: "0",
              first_seen_at: "2026-07-06T00:00:00.000Z",
              last_seen_at: "2026-07-06T00:00:00.000Z",
              resolved_at: null,
            } as Row,
          ],
          rowCount: 1,
        };
      }

      throw new Error(`Unexpected projection operation SQL: ${sql}`);
    }),
  };

  return {
    mountedContexts: [
      {
        contextName: "identity",
        pool,
      },
    ],
    mountedModules: [],
    services: {},
    projectionGroups,
    subscriptionRunners: [
      {
        checkpointKey: "identity-consent-projection:identity:v1",
        targetContextName: "identity",
        projectionName: "identity-consent-projection",
      },
    ],
  } as unknown as ApiHostRuntime;
}

describe("projection operations routes", () => {
  it("requires an authenticated actor", async () => {
    const app = createRouteApp(null);

    const response = await app.request("/");

    expect(response.status).toBe(401);
  });

  it("requires platform operations permission", async () => {
    const app = createRouteApp({
      ...platformActor,
      permissions: ["catalog.view"],
    });

    const response = await app.request("/");

    expect(response.status).toBe(403);
  });

  it.each([
    { actor: null, status: 401 },
    { actor: { ...platformActor, permissions: ["catalog.view"] }, status: 403 },
  ])("does not invoke either deriver before the $status actor guard", async ({ actor, status }) => {
    const deriveProjectionTriage = vi.fn<ProjectionOperationsRouteOptions["deriveProjectionTriage"]>(() => ({
      attentionItems: [],
      repairQueue: [],
      activeWorkerCount: 0,
      staleWorkerCount: 0,
    }));
    const deriveWakeAttentionItems = vi.fn<ProjectionOperationsRouteOptions["deriveWakeAttentionItems"]>(() => []);
    const app = createRouteApp(actor, createRuntime(), { deriveProjectionTriage, deriveWakeAttentionItems });

    expect((await app.request("/")).status).toBe(status);
    expect((await app.request("/wake-status")).status).toBe(status);
    expect(deriveProjectionTriage).not.toHaveBeenCalled();
    expect(deriveWakeAttentionItems).not.toHaveBeenCalled();
  });

  it("forwards the exact composed projection body to its deriver and returns its fields", async () => {
    const triage = {
      attentionItems: [{ id: "synthetic-attention" }],
      repairQueue: [{ targetId: "synthetic-repair" }],
      activeWorkerCount: 7,
      staleWorkerCount: 3,
    };
    const deriveProjectionTriage = vi.fn<ProjectionOperationsRouteOptions["deriveProjectionTriage"]>(() => triage);
    const app = createRouteApp(platformActor, createRuntime(), {
      controlPlane: createControlPlane(),
      deriveProjectionTriage,
    });

    const response = await app.request("/");

    expect(response.status).toBe(200);
    expect(deriveProjectionTriage).toHaveBeenCalledTimes(1);
    const [body] = deriveProjectionTriage.mock.calls[0] ?? [];
    expect(body).toEqual({
      summary: {
        status: "ok",
        totalGroups: 0,
        caughtUpGroups: 0,
        behindGroups: 0,
        staleGroups: 0,
        runningGroups: 0,
        errorGroups: 0,
        outstandingEventCount: "0",
        contexts: [],
        initializedGroups: 0,
        requiredGroups: 0,
      },
      projectionGroups: [],
      blockedProjections: [],
      projectionStatusSource: "runtime-memory",
      workers: [],
      workerHeartbeatHistory: expect.any(Object),
      runners: [],
      operations: [],
      operationSummary: expect.any(Object),
    });
    const { attentionItems, repairQueue, activeWorkerCount, staleWorkerCount, ...rawBody } = await response.json();
    expect(rawBody).toEqual(body);
    expect({ attentionItems, repairQueue, activeWorkerCount, staleWorkerCount }).toEqual(triage);
  });

  it.each(["enabled", "disabled", "unavailable"] as const)(
    "forwards the exact %s wake body to its deriver and returns its fields",
    async (state) => {
      const attentionItems = [{ id: "synthetic-wake-attention" }];
      const deriveWakeAttentionItems = vi.fn<ProjectionOperationsRouteOptions["deriveWakeAttentionItems"]>(
        () => attentionItems,
      );
      const workSignalStore: ProjectionOperationsRouteOptions["workSignalStore"] =
        state === "unavailable"
          ? undefined
          : {
              summarizeProjectionWakeIntents: vi.fn(async () => ({
                queuedCount: 0,
                claimedCount: 0,
                failedCount: state === "enabled" ? 2 : 0,
                expiredCount: 0,
                staleClaimCount: 0,
                oldestQueuedAt: null,
                oldestClaimedAt: null,
              })),
              summarizeProjectionWakeIntentBreakdown: vi.fn(async () => []),
              summarizeCheckpointSignals: vi.fn(async () => ({
                readinessCount: 0,
                expiredReadinessCount: 0,
                latestReadyRecordedAt: null,
                pendingWaiterCount: 0,
                expiredPendingWaiterCount: 0,
                satisfiedWaiterCount: 0,
                oldestPendingWaiterAt: null,
                pendingWaiterOrigins: [],
              })),
            };
      const app = createRouteApp(platformActor, createRuntime(), { deriveWakeAttentionItems, workSignalStore });

      const response = await app.request("/wake-status");

      expect(response.status).toBe(200);
      expect(deriveWakeAttentionItems).toHaveBeenCalledTimes(1);
      const [body] = deriveWakeAttentionItems.mock.calls[0] ?? [];
      expect(body).toEqual(
        expect.objectContaining({
          generatedAt: expect.any(String),
          wakeStore: state === "unavailable" ? { available: false } : expect.objectContaining({ available: true }),
          relay: { available: false },
          schedulers: { available: false },
          rollout: expect.any(Object),
          migration: expect.any(Object),
        }),
      );
      const { attentionItems: returnedItems, ...rawBody } = await response.json();
      expect(rawBody).toEqual(body);
      expect(returnedItems).toEqual(attentionItems);
    },
  );

  it("reads wake status one control-pool query at a time", async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const read = <T>(name: string, value: T) =>
      vi.fn(async () => {
        order.push(name);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        return value;
      });
    const history = await createControlPlane().readWorkerHeartbeatHistory();
    const app = createRouteApp(platformActor, createRuntime(), {
      workSignalStore: {
        summarizeProjectionWakeIntents: read("intents", {
          queuedCount: 0,
          claimedCount: 0,
          failedCount: 0,
          expiredCount: 0,
          staleClaimCount: 0,
          oldestQueuedAt: null,
          oldestClaimedAt: null,
        }),
        summarizeProjectionWakeIntentBreakdown: read("breakdown", []),
        summarizeCheckpointSignals: read("checkpoints", {
          readinessCount: 0,
          expiredReadinessCount: 0,
          latestReadyRecordedAt: null,
          pendingWaiterCount: 0,
          expiredPendingWaiterCount: 0,
          satisfiedWaiterCount: 0,
          oldestPendingWaiterAt: null,
          pendingWaiterOrigins: [],
        }),
      },
      controlPlane: createControlPlane({
        listLeases: read("leases", []),
        listProjectionWakeRelayCursors: read("cursors", []),
        readWorkerHeartbeatHistory: read("heartbeats", history),
      }),
    });

    const response = await app.request("/wake-status");

    expect(response.status).toBe(200);
    expect(order).toEqual(["intents", "breakdown", "checkpoints", "leases", "cursors", "heartbeats"]);
    expect(peak).toBe(1);
  });

  it.each([
    {
      name: "fresh",
      snapshotAt: "2026-07-22T00:00:00.000Z",
      states: ["active", "stale", "expired", "unknown", "unknown"],
    },
    {
      name: "old",
      snapshotAt: "2026-07-22T01:00:00.000Z",
      states: ["expired", "expired", "expired", "unknown", "unknown"],
    },
    { name: "absent", snapshotAt: undefined, states: ["expired", "expired", "expired", "unknown", "unknown"] },
    { name: "partial", snapshotAt: "2026-07-22T", states: ["expired", "expired", "expired", "unknown", "unknown"] },
    { name: "invalid", snapshotAt: "invalid", states: ["expired", "expired", "expired", "unknown", "unknown"] },
  ])("classifies workers before derivation against the $name snapshotAt only", async ({ snapshotAt, states }) => {
    const workers = [
      { worker_id: "active", heartbeat_at: "2026-07-22T00:00:00.000Z" },
      { worker_id: "stale", heartbeat_at: "2026-07-21T23:50:00.000Z" },
      { worker_id: "expired", heartbeat_at: "2026-07-21T23:49:59.999Z" },
      { worker_id: "missing-heartbeat" },
      {},
    ];
    const history = await createControlPlane().readWorkerHeartbeatHistory();
    // The malformed cases exercise the untrusted storage boundary, not a new clock fallback.
    const controlPlane = createControlPlane({
      readWorkerHeartbeatHistory: vi.fn<PlatformControlPlane["readWorkerHeartbeatHistory"]>(async () => ({
        ...history,
        snapshotAt: snapshotAt as string,
        workers,
      })),
    });
    const deriveProjectionTriage = vi.fn<ProjectionOperationsRouteOptions["deriveProjectionTriage"]>(() => ({
      attentionItems: [],
      repairQueue: [],
      activeWorkerCount: 0,
      staleWorkerCount: 0,
    }));

    const response = await createRouteApp(platformActor, createRuntime(), {
      controlPlane,
      deriveProjectionTriage,
    }).request("/");

    expect(response.status).toBe(200);
    expect(deriveProjectionTriage).toHaveBeenCalledTimes(1);
    const body = deriveProjectionTriage.mock.calls[0]?.[0] as Record<string, unknown>;
    const returned = await response.json();
    expect(returned.workers.map((worker: Record<string, unknown>) => worker.worker_state)).toEqual(states);
    expect(returned.workers).toEqual(JSON.parse(JSON.stringify(body.workers)));
    expect(body).not.toHaveProperty("generatedAt");
    expect(returned).not.toHaveProperty("generatedAt");
    if (snapshotAt === "2026-07-22T00:00:00.000Z") {
      expect(returned.workers.map((worker: Record<string, unknown>) => worker.heartbeat_age_ms)).toEqual([
        0,
        600_000,
        600_001,
        null,
        null,
      ]);
    }
  });

  it("allows projection operations view actors to inspect the console", async () => {
    const app = createRouteApp({
      ...platformActor,
      permissions: ["projection-operations.view"],
    });

    const response = await app.request("/");

    expect(response.status).toBe(200);
  });

  it("requires operate permission for refresh, retry, and cancel actions", async () => {
    const controlPlane = createControlPlane({
      enqueueProjectionOperation: vi.fn(async () => projectionOperation("op_retry")),
      cancelProjectionOperation: vi.fn(async () => true),
    });
    const viewOnlyApp = createRouteApp(
      { ...platformActor, permissions: ["projection-operations.view"] },
      createRuntime(),
      {
        controlPlane,
      },
    );
    const operatorApp = createRouteApp(
      { ...platformActor, permissions: ["projection-operations.view", "projection-operations.operate"] },
      createRuntime(),
      { controlPlane },
    );

    expect((await viewOnlyApp.request("/refresh", { method: "POST" })).status).toBe(403);
    expect(
      (await viewOnlyApp.request("/catalog.projection/blocked-streams/stream_1/retry", { method: "POST" })).status,
    ).toBe(403);
    expect((await viewOnlyApp.request("/operations/op_1/cancel", { method: "POST" })).status).toBe(403);

    expect((await operatorApp.request("/refresh", { method: "POST" })).status).toBe(200);
    expect(
      (await operatorApp.request("/catalog.projection/blocked-streams/stream_1/retry", { method: "POST" })).status,
    ).toBe(202);
    expect((await operatorApp.request("/operations/op_1/cancel", { method: "POST" })).status).toBe(200);
  });

  it("coalesces concurrent projection status refreshes and briefly reuses the successful result", async () => {
    const status = {
      targetContextName: "auth",
      projectionName: "auth-identity-invitation-projection",
      projectionRevision: 1,
      storedProjectionRevision: 1,
      revisionStale: false,
      sourceContextNames: ["identity"],
      ownedTables: ["auth_identity_invitations"],
      requiredDuringBootstrap: true,
      initialized: true,
      caughtUp: true,
      state: "caught-up",
      lastError: null,
      outstandingEventCount: "0",
      blockedStreamCount: 0,
      poisonEventCount: 0,
      updatedAt: "2026-07-09T00:00:00.000Z",
      subscriptions: [],
    } as const;
    const refreshStatus = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return status;
    });
    const runtime = createRuntime([
      {
        targetContextName: status.targetContextName,
        projectionName: status.projectionName,
        requiredDuringBootstrap: true,
        subscriptionRunners: [],
        refreshStatus,
        getStatus: () => status,
      },
    ] as unknown as ApiHostRuntime["projectionGroups"]);
    const app = createRouteApp(platformActor, runtime);

    const responses = await Promise.all(Array.from({ length: 12 }, () => app.request("/refresh", { method: "POST" })));
    const cachedResponse = await app.request("/refresh", { method: "POST" });

    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(cachedResponse.status).toBe(200);
    expect(refreshStatus).toHaveBeenCalledTimes(1);
    await expect(cachedResponse.json()).resolves.toMatchObject({
      summary: { totalGroups: 1 },
      projectionGroups: [
        {
          targetContextName: "auth",
          projectionName: "auth-identity-invitation-projection",
        },
      ],
      projectionStatusSource: "live-refresh",
    });
  });

  it("refreshes projection status but returns only the requested authoritative checkpoint", async () => {
    const lastGlobalPosition = "9223372036854775807" as never;
    const status = {
      targetContextName: "auth",
      projectionName: "auth-identity-invitation-projection",
      projectionRevision: 1,
      storedProjectionRevision: 1,
      revisionStale: false,
      sourceContextNames: ["identity"],
      ownedTables: ["auth_identity_invitations"],
      requiredDuringBootstrap: true,
      initialized: true,
      caughtUp: true,
      state: "caught-up",
      lastError: null,
      outstandingEventCount: "0",
      blockedStreamCount: 0,
      poisonEventCount: 0,
      updatedAt: "2026-07-22T00:00:00.000Z",
      subscriptions: [
        {
          checkpointKey: "auth-identity-invitation-projection:identity:v1",
          subscriptionName: "auth-identity-invitation-projection",
          projectionName: "auth-identity-invitation-projection",
          sourceContextName: "identity",
          targetContextName: "auth",
          subscriptionVersion: 1,
          initialized: true,
          lastGlobalPosition,
          sourceHeadGlobalPosition: lastGlobalPosition,
          outstandingEventCount: "0",
          processedEvents: 0,
          state: "caught-up",
          lastError: null,
          blockedStreamCount: 0,
          poisonEventCount: 0,
          updatedAt: "2026-07-22T00:00:00.000Z",
        },
      ],
    } as const;
    const refreshStatus = vi.fn(async () => status);
    const runtime = createRuntime([
      {
        targetContextName: status.targetContextName,
        projectionName: status.projectionName,
        requiredDuringBootstrap: true,
        subscriptionRunners: [],
        refreshStatus,
        getStatus: () => status,
      },
    ] as unknown as ApiHostRuntime["projectionGroups"]);
    const app = createRouteApp(platformActor, runtime);

    const response = await app.request("/refresh-checkpoint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        targetContextName: "auth",
        projectionName: "auth-identity-invitation-projection",
        sourceContextName: "identity",
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({ lastGlobalPosition });
    expect(refreshStatus).toHaveBeenCalledTimes(1);
  });

  it("keeps checkpoint refresh authorization and request matching fail closed", async () => {
    const viewOnlyApp = createRouteApp({ ...platformActor, permissions: ["projection-operations.view"] });
    const operatorApp = createRouteApp(platformActor);
    const request = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        targetContextName: "auth",
        projectionName: "auth-identity-invitation-projection",
        sourceContextName: "identity",
      }),
    } as const;

    expect((await viewOnlyApp.request("/refresh-checkpoint", request)).status).toBe(403);
    expect(
      (
        await operatorApp.request("/refresh-checkpoint", {
          ...request,
          body: JSON.stringify({ targetContextName: "auth" }),
        })
      ).status,
    ).toBe(400);
    expect((await operatorApp.request("/refresh-checkpoint", request)).status).toBe(404);
  });

  it("preserves dotted projection names when enqueueing blocked-stream retries", async () => {
    const enqueueProjectionOperation = vi.fn(async () => projectionOperation("op_retry"));
    const app = createRouteApp(platformActor, createRuntime(), {
      controlPlane: createControlPlane({ enqueueProjectionOperation }),
    });

    const response = await app.request("/checkout.checkout.session-projection/blocked-streams/stream_1/retry", {
      method: "POST",
    });

    expect(response.status).toBe(202);
    expect(enqueueProjectionOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operationKind: "retry-blocked-stream",
        contextName: "checkout",
        projectionKey: "checkout.checkout.session-projection",
        streamId: "stream_1",
      }),
    );
  });

  it("serves identity blocked-stream details when legacy poison metadata is incomplete", async () => {
    const app = createRouteApp(platformActor, createIdentityConsentProjectionRuntime());

    const response = await app.request("/identity.identity-consent-projection/blocked-streams");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      projectionKey: "identity.identity-consent-projection",
      blockedStreams: [
        {
          projectionKey: "identity-consent-projection:identity:v1",
          streamId: "identity.legacy-fact-1",
          firstBlockedGlobalPosition: "1",
          firstBlockedStreamVersion: 1,
          state: "blocked",
        },
      ],
      poisonEvents: [
        {
          projectionKey: "identity-consent-projection:identity:v1",
          projectionName: "identity-consent-projection",
          projectionRevision: null,
          subscriptionVersion: null,
          errorMessage: "Projection failed without a recorded error message.",
        },
      ],
    });
  });

  it("requires rebuild permission and records actor attribution for destructive rebuilds", async () => {
    const enqueueProjectionOperation = vi.fn(async () => projectionOperation("op_rebuild", "rebuild-projection-group"));
    const controlPlane = createControlPlane({ enqueueProjectionOperation });
    const operatorApp = createRouteApp(
      { ...platformActor, permissions: ["projection-operations.view", "projection-operations.operate"] },
      createRuntime(),
      { controlPlane },
    );
    const rebuildApp = createRouteApp(
      {
        ...platformActor,
        permissions: ["projection-operations.view", "projection-operations.operate", "projection-operations.rebuild"],
      },
      createRuntime(),
      { controlPlane },
    );

    const operatorResponse = await operatorApp.request("/groups/catalog/catalog-item-projection/rebuild", {
      method: "POST",
      body: JSON.stringify({ confirm: "rebuild" }),
      headers: { "Content-Type": "application/json" },
    });
    const rebuildResponse = await rebuildApp.request("/groups/catalog/catalog-item-projection/rebuild", {
      method: "POST",
      body: JSON.stringify({ confirm: "rebuild" }),
      headers: { "Content-Type": "application/json" },
    });

    expect(operatorResponse.status).toBe(403);
    expect(rebuildResponse.status).toBe(202);
    expect(enqueueProjectionOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operationKind: "rebuild-projection-group",
        requestedByUserId: platformActor.userId,
        requestedByAccountId: platformActor.accountId,
      }),
    );
  });

  it("lists a stuck projection's blocked streams and poison events beside its counts", async () => {
    const runtime = createIdentityConsentProjectionRuntime([identityConsentGroup(1, 1)]);
    const deriveProjectionTriage = vi.fn<ProjectionOperationsRouteOptions["deriveProjectionTriage"]>(() => ({
      attentionItems: [],
      repairQueue: [],
      activeWorkerCount: 0,
      staleWorkerCount: 0,
    }));
    const app = createRouteApp(platformActor, runtime, { deriveProjectionTriage });

    const response = await app.request("/");

    expect(response.status).toBe(200);
    const expected = [
      {
        projectionKey: "identity-consent-projection:identity:v1",
        blockedStreamCount: 1,
        poisonEventCount: 1,
        blockedStreams: [expect.objectContaining({ streamId: "identity.legacy-fact-1", state: "blocked" })],
        poisonEvents: [
          expect.objectContaining({ eventId: "evt_identity_legacy_1", streamId: "identity.legacy-fact-1" }),
        ],
      },
    ];
    const body = await response.json();
    expect(body.blockedProjections).toEqual(expected);
    expect(deriveProjectionTriage.mock.calls[0]?.[0]).toMatchObject({ blockedProjections: expected });
    // Operations Attention reads the same state through this loader.
    await expect(loadBlockedProjectionState(runtime, undefined)).resolves.toMatchObject({
      blockedProjections: expected,
    });
  });

  it("reads no blocked details while every projection is healthy", async () => {
    const runtime = createIdentityConsentProjectionRuntime([identityConsentGroup(0, 0)]);
    const pool = (runtime.mountedContexts[0] as unknown as { pool: { query: ReturnType<typeof vi.fn> } }).pool;

    const state = await loadBlockedProjectionState(runtime, undefined);

    expect(state.blockedProjections).toEqual([]);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it("summarizes runtime-memory projection status", async () => {
    const app = createRouteApp(platformActor);

    const response = await app.request("/");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      summary: {
        status: "ok",
        totalGroups: 0,
      },
      projectionGroups: [],
      blockedProjections: [],
      projectionStatusSource: "runtime-memory",
      workers: [],
      runners: [],
    });
  });

  it("bounds a 20,000-row expired heartbeat fixture and publishes truncation metadata", async () => {
    const now = Date.now();
    const consumedEventTypes = Array.from(
      { length: 600 },
      (_, index) => `some-context.some-aggregate.changed-${index}`,
    );
    const expiredFixture = Array.from({ length: 20_000 }, (_, index) => ({
      worker_id: `expired-${String(index).padStart(5, "0")}`,
      worker_kind: "platform-worker",
      metadata: { process: index, consumedEventTypes },
      started_at: new Date(now - 24 * 60 * 60_000).toISOString(),
      heartbeat_at: new Date(now - 11 * 60_000 - index * 1_000).toISOString(),
    }));
    const returnedExpired = expiredFixture.slice(0, 100);
    const currentWorker = {
      worker_id: "current-worker",
      worker_kind: "platform-worker",
      metadata: {},
      started_at: new Date(now - 30_000).toISOString(),
      heartbeat_at: new Date(now).toISOString(),
    };
    const controlPlane = createControlPlane({
      readWorkerHeartbeatHistory: vi.fn(async () => ({
        snapshotAt: new Date(now).toISOString(),
        workers: [currentWorker, ...returnedExpired],
        summary: {
          activeOrStaleCount: 1,
          expiredTotalCount: expiredFixture.length,
          expiredWithinDiagnosticWindowCount: expiredFixture.length,
          expiredReturnedCount: returnedExpired.length,
          expiredTruncated: true,
          expiredDiagnosticLimit: returnedExpired.length,
          diagnosticWindowMs: 7 * 24 * 60 * 60_000,
        },
      })),
    });
    const response = await createRouteApp(platformActor, createRuntime(), { controlPlane }).request("/");

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      workers: Array<Record<string, unknown>>;
      workerHeartbeatHistory: Record<string, unknown>;
    };
    expect(body.workers).toHaveLength(101);
    expect(body.workers[0]).toMatchObject({ worker_id: "current-worker", worker_state: "active" });
    expect(body.workers[1]!.metadata).toEqual({ process: 0 });
    expect(body.workers.slice(1).map((worker) => worker.worker_id)).toEqual(
      returnedExpired.map((worker) => worker.worker_id),
    );
    expect(body.workerHeartbeatHistory).toMatchObject({
      expiredTotalCount: 20_000,
      expiredReturnedCount: 100,
      expiredTruncated: true,
    });
    expect(Buffer.byteLength(JSON.stringify(body), "utf8")).toBeLessThan(2 * 1024 * 1024);
  });

  it("classifies an exact staleness-boundary row with the database snapshot clock", async () => {
    const snapshotAt = Date.now() - 60_000;
    const boundaryWorker = {
      worker_id: "boundary-worker",
      worker_kind: "platform-worker",
      metadata: {},
      started_at: new Date(snapshotAt - 60 * 60_000).toISOString(),
      heartbeat_at: new Date(snapshotAt - 10 * 60_000).toISOString(),
    };
    const controlPlane = createControlPlane({
      readWorkerHeartbeatHistory: vi.fn(async () => ({
        snapshotAt: new Date(snapshotAt).toISOString(),
        workers: [boundaryWorker],
        summary: {
          activeOrStaleCount: 1,
          expiredTotalCount: 0,
          expiredWithinDiagnosticWindowCount: 0,
          expiredReturnedCount: 0,
          expiredTruncated: false,
          expiredDiagnosticLimit: 100,
          diagnosticWindowMs: 7 * 24 * 60 * 60_000,
        },
      })),
    });

    const response = await createRouteApp(platformActor, createRuntime(), { controlPlane }).request("/");
    const body = (await response.json()) as { workers: Array<Record<string, unknown>> };

    expect(body.workers).toHaveLength(1);
    expect(body.workers[0]).toMatchObject({
      worker_id: "boundary-worker",
      worker_state: "stale",
      heartbeat_age_ms: 10 * 60_000,
    });
  });

  it("serves worker snapshots without live refreshing runtime projection groups", async () => {
    const refreshStatus = vi.fn(async () => {
      throw new Error("Projection operations should not live refresh by default.");
    });
    const runtime = createRuntime([
      {
        targetContextName: "inventory",
        projectionName: "inventory-catalog-item-projection",
        refreshStatus,
        getStatus: () => ({
          targetContextName: "inventory",
          projectionName: "inventory-catalog-item-projection",
          projectionRevision: 1,
          storedProjectionRevision: 1,
          revisionStale: false,
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items"],
          requiredDuringBootstrap: true,
          initialized: false,
          caughtUp: false,
          state: "behind",
          lastError: null,
          outstandingEventCount: "10",
          blockedStreamCount: 0,
          poisonEventCount: 0,
          updatedAt: "2026-05-25T00:00:00.000Z",
          subscriptions: [],
        }),
      },
    ] as unknown as ApiHostRuntime["projectionGroups"]);
    const controlPlane = createControlPlane({
      listProjectionStatusSnapshots: vi.fn(async () => [
        {
          projection_key: "inventory.inventory-catalog-item-projection",
          target_context_name: "inventory",
          projection_name: "inventory-catalog-item-projection",
          runner_name: "inventory.inventory-catalog-item-projection",
          owner_id: "worker-a",
          status: {
            targetContextName: "inventory",
            projectionName: "inventory-catalog-item-projection",
            projectionRevision: 1,
            storedProjectionRevision: 1,
            revisionStale: false,
            sourceContextNames: ["catalog"],
            ownedTables: ["inventory_catalog_items"],
            requiredDuringBootstrap: true,
            initialized: true,
            caughtUp: false,
            state: "running",
            lastError: null,
            outstandingEventCount: "42",
            blockedStreamCount: 0,
            poisonEventCount: 0,
            updatedAt: "2026-05-25T00:00:00.000Z",
            subscriptions: [],
          },
          updated_at: new Date().toISOString(),
        },
      ]),
    });
    const app = createRouteApp(platformActor, runtime, { controlPlane });

    const response = await app.request("/");

    expect(response.status).toBe(200);
    expect(refreshStatus).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({
      projectionStatusSource: "worker-snapshot",
      projectionGroups: [
        {
          targetContextName: "inventory",
          projectionName: "inventory-catalog-item-projection",
          state: "running",
          outstandingEventCount: "42",
          snapshot: {
            runnerName: "inventory.inventory-catalog-item-projection",
            ownerId: "worker-a",
          },
        },
      ],
    });
  });

  it("publishes per-group freshness source and nested snapshot age for fresh, stale, and runtime groups", async () => {
    const now = Date.now();
    const runtime = createRuntime([
      {
        targetContextName: "catalog",
        projectionName: "fresh-projection",
        refreshStatus: vi.fn(),
        subscriptionRunners: [],
        getStatus: () => ({
          targetContextName: "catalog",
          projectionName: "fresh-projection",
          projectionRevision: 1,
          storedProjectionRevision: 1,
          revisionStale: false,
          sourceContextNames: ["catalog"],
          ownedTables: [],
          requiredDuringBootstrap: false,
          initialized: true,
          caughtUp: true,
          state: "caught-up",
          lastError: null,
          outstandingEventCount: "0",
          blockedStreamCount: 0,
          poisonEventCount: 0,
          updatedAt: new Date(now).toISOString(),
          subscriptions: [],
          subscriptionRunners: [],
        }),
      },
      {
        targetContextName: "catalog",
        projectionName: "stale-projection",
        refreshStatus: vi.fn(),
        subscriptionRunners: [],
        getStatus: () => ({
          targetContextName: "catalog",
          projectionName: "stale-projection",
          projectionRevision: 1,
          storedProjectionRevision: 1,
          revisionStale: false,
          sourceContextNames: ["catalog"],
          ownedTables: [],
          requiredDuringBootstrap: false,
          initialized: true,
          caughtUp: true,
          state: "caught-up",
          lastError: null,
          outstandingEventCount: "0",
          blockedStreamCount: 0,
          poisonEventCount: 0,
          updatedAt: new Date(now).toISOString(),
          subscriptions: [],
          subscriptionRunners: [],
        }),
      },
      {
        targetContextName: "catalog",
        projectionName: "runtime-projection",
        refreshStatus: vi.fn(),
        subscriptionRunners: [],
        getStatus: () => ({
          targetContextName: "catalog",
          projectionName: "runtime-projection",
          projectionRevision: 1,
          storedProjectionRevision: 1,
          revisionStale: false,
          sourceContextNames: ["catalog"],
          ownedTables: [],
          requiredDuringBootstrap: false,
          initialized: true,
          caughtUp: true,
          state: "caught-up",
          lastError: null,
          outstandingEventCount: "0",
          blockedStreamCount: 0,
          poisonEventCount: 0,
          updatedAt: new Date(now).toISOString(),
          subscriptions: [],
          subscriptionRunners: [],
        }),
      },
    ] as unknown as ApiHostRuntime["projectionGroups"]);
    const controlPlane = createControlPlane({
      listProjectionStatusSnapshots: vi.fn(async () => [
        {
          projection_key: "catalog.fresh-projection",
          status: {
            targetContextName: "catalog",
            projectionName: "fresh-projection",
            projectionRevision: 1,
            storedProjectionRevision: 1,
            revisionStale: false,
            sourceContextNames: ["catalog"],
            ownedTables: [],
            requiredDuringBootstrap: false,
            initialized: true,
            caughtUp: true,
            state: "caught-up",
            lastError: null,
            outstandingEventCount: "5",
            blockedStreamCount: 0,
            poisonEventCount: 0,
            updatedAt: new Date(now).toISOString(),
            subscriptions: [],
          },
          updated_at: new Date(now - 42).toISOString(),
        },
        {
          projection_key: "catalog.stale-projection",
          status: {
            targetContextName: "catalog",
            projectionName: "stale-projection",
            projectionRevision: 1,
            storedProjectionRevision: 1,
            revisionStale: false,
            sourceContextNames: ["catalog"],
            ownedTables: [],
            requiredDuringBootstrap: false,
            initialized: true,
            caughtUp: true,
            state: "caught-up",
            lastError: null,
            outstandingEventCount: "9",
            blockedStreamCount: 0,
            poisonEventCount: 0,
            updatedAt: new Date(now).toISOString(),
            subscriptions: [],
          },
          updated_at: new Date(now - 5 * 60_000).toISOString(),
        },
      ]),
    });

    const response = await createRouteApp(platformActor, runtime, { controlPlane }).request("/");

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      projectionGroups: Array<Record<string, unknown>>;
    };
    expect(body.projectionGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          projectionName: "fresh-projection",
          projectionStatusSource: "fresh-snapshot",
          snapshot: expect.objectContaining({ ageMs: expect.any(Number) }),
        }),
        expect.objectContaining({
          projectionName: "stale-projection",
          projectionStatusSource: "stale-snapshot",
          snapshot: expect.objectContaining({ ageMs: expect.any(Number) }),
        }),
        expect.objectContaining({
          projectionName: "runtime-projection",
          projectionStatusSource: "runtime-memory",
        }),
      ]),
    );
    expect(body.projectionGroups.find((group) => group.projectionName === "runtime-projection")).not.toHaveProperty(
      "snapshot",
    );
  });
});
