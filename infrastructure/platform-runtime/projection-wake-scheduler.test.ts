import {
  createProjectionDependencyWaitError,
  type ContextProjectionGroup,
  type ContextSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

import type { PlatformControlPlane } from "./control-plane";
import {
  createProjectionGroupWorkerRunner,
  createWorkerRunnerLoop,
  createProjectionDispatch,
  IDLE_HOST_PASS_INTERVAL_MS,
  ProjectionDispatchBusyError,
  ProjectionDispatchRecoveryRequiredError,
  ProjectionRebuildBlockedError,
  createProjectionDispatchRecovery,
  createNativeProjectionDispatchRecovery,
  createNativeProjectionDispatchRetry,
  startProjectionDispatchPump,
  type ProjectionPort,
  type ProjectionDispatch,
  DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
} from "./worker";
import {
  createProjectionWakeSchedulerRunners,
  createWorkSignalCleanupRunner,
  startProjectionWakePushDispatcher,
  type ProjectionWakeIntentCompletedEvent,
  type ProjectionWakeIntentLifecycleEvent,
  type ProjectionWakeIntentRetryEvent,
  type ProjectionWakeSchedulerObserver,
} from "./projection-wake-scheduler";
import {
  createWorkSignalEnvelope,
  type PostgresWorkSignalNotification,
  type PostgresWorkSignalWaiter,
  type WaitForPostgresWorkSignalInput,
  type WorkSignalWaitResult,
} from "./work-signal-composite";
import type {
  ClaimProjectionWakeIntentInput,
  CompleteProjectionWakeIntentInput,
  FailProjectionWakeIntentInput,
  DeferProjectionWakeIntentInput,
  ProjectionWakeIntentCompletionResult,
  ProjectionWakeIntentRecord,
  ProjectionWakeIntentWorkSignalPayload,
  RecordCheckpointReadyInput,
  RenewProjectionWakeIntentInput,
} from "./work-signal-store";
import { PROJECTION_WAKE_INTENT_WORK_SIGNAL_CHANNEL } from "./work-signal-store";
import { categoryHostFingerprint, type HostDatabases } from "./projection-socket";

const NOW = new Date("2026-06-10T12:00:05.000Z");
const CREATED_AT = new Date("2026-06-10T12:00:00.000Z");

function selectedProjection(
  input: {
    intent?: ProjectionWakeIntentRecord;
    renew?: boolean;
    maxRuns?: number;
    dispatch?: Pick<Parameters<typeof createProjectionDispatch>[0], "leaseHeld" | "now">;
    /** The group's cascade chunk size, which the binding repeats. */
    cascade?: number;
    handlerKind?: "projection" | "reaction";
    resetStrategy?: ContextProjectionGroup["resetStrategy"];
  } = {},
) {
  const projection = checkoutProjection({ position: 9n, headPosition: 20n });
  const { group: original } = projection;
  const state = {
    position: 9n,
    head: 20n,
    token: 1n,
    /** Null for a checkpoint with no recovery marker. */
    marker: 9n as bigint | null,
    owner: "old",
    /** Null for a group no build has bootstrapped (no generation row). */
    generation: "1" as string | null,
    revision: 1 as number | null,
    /** False for a group with no checkpoint row (no writer). */
    checkpoint: true,
    recovery: false,
    /** A rebuild in progress toward this revision, or none. */
    rebuilding: undefined as number | undefined,
    /** Blocked streams of the group's one subscription. */
    blocked: 0,
  };
  const markerRestores: unknown[] = [];
  const eventTypes = ["checkout.started"];
  const sub = {
    ...original.subscriptionRunners[0],
    eventTypes,
    handlers: { "checkout.started": async () => {} },
    handlerKind: input.handlerKind ?? ("projection" as const),
    ...(input.cascade === undefined ? {} : { projectionCascadeChunkSize: input.cascade }),
    refreshStatus: async () => ({
      ...(await original.subscriptionRunners[0].refreshStatus()),
      initialized: state.checkpoint,
      sourceHeadGlobalPosition: String(state.head > state.position ? state.head : state.position) as never,
    }),
  };
  const group: ContextProjectionGroup = {
    ...original,
    handlerKind: sub.handlerKind,
    ...(input.resetStrategy ? { resetStrategy: input.resetStrategy } : {}),
    subscriptionRunners: [sub],
    targetPool: {
      query: async () =>
        ({
          rows: [
            {
              position: state.checkpoint ? String(state.position) : null,
              marker: state.marker === null ? null : String(state.marker),
              owner: state.checkpoint ? state.owner : null,
              token: state.checkpoint ? String(state.token) : null,
            },
          ],
        }) as never,
      // Only restoring a lost zero marker opens a transaction here.
      connect: async () => ({
        query: async (sql: string, params?: readonly unknown[]) => {
          if (sql.startsWith("INSERT INTO event_projection_recovery_markers")) {
            markerRestores.push(params?.[0]);
            if (state.position === 0n) state.marker ??= 0n;
          }
          return { rows: [] } as never;
        },
        release: () => {},
      }),
    },
    refreshStatus: async () => ({
      ...original.getStatus(),
      storedProjectionRevision: state.revision,
      ...(state.generation === null
        ? { revisionSyncToken: null }
        : state.rebuilding === undefined
          ? { revisionSyncToken: { activeGeneration: state.generation } }
          : {
              revisionSyncToken: { generation: state.generation, startedAt: "2026-06-10 12:00:00+00" },
              rebuildingProjectionRevision: state.rebuilding,
            }),
      ...(state.recovery ? { recoveryRequired: true } : {}),
    }),
  };
  const binding = {
    ...sub,
    projectionRevision: 1,
    ...(input.cascade === undefined ? {} : { cascadeBudget: input.cascade }),
  };
  const database = (name: string) => ({ database: name, schema: name, role: name, server: "db.internal:5432" });
  const host = {
    build: "test",
    // The fixture's checkout group stands in for a hosted source: the fingerprint names whichever
    // source database the binding was configured with.
    databases: {
      checkout: database("checkout"),
      discovery: database("discovery"),
      control: database("control"),
    } as HostDatabases,
  };
  const fingerprint = categoryHostFingerprint({ ...host, binding });
  const applied = (position: bigint, processed = 0) => {
    state.position = state.marker = position;
    state.checkpoint = true;
    projection.setPosition(position);
    state.owner = "native-category-" + "a".repeat(32);
    return {
      kind: "applied" as const,
      checkpoint: position,
      processed,
      ownerId: state.owner,
      fencingToken: ++state.token,
    };
  };
  const port = {
    run: vi.fn<ProjectionPort["run"]>(async () => applied(10n)),
    probe: vi.fn<ProjectionPort["probe"]>(async () => {}),
    attest: vi.fn<ProjectionPort["attest"]>(async () => fingerprint),
    recover: vi.fn<NonNullable<ProjectionPort["recover"]>>(async () => ({ kind: "contended" as const })),
    retry: vi.fn<NonNullable<ProjectionPort["retry"]>>(async () => ({ kind: "contended" as const })),
  };
  const publish = vi.fn(async () => true);
  const dispatch = createProjectionDispatch({
    projectionGroups: [group],
    binding,
    port,
    publish,
    host,
    ...input.dispatch,
  });
  const store = recordingSchedulerStore([input.intent ?? claimedIntent({ requiredPosition: 10n })], {
    renewResult: input.renew,
  });
  const leases = recordingControlPlane();
  const lost = vi.fn();
  const [runner] = createProjectionWakeSchedulerRunners({
    workerId: "worker-a",
    controlPlane: leases.controlPlane,
    projectionGroups: [group],
    dispatches: [dispatch],
    workSignalStore: store.store,
    lanes: [{ lane: "hot", runnerCount: 1 }],
    maxClaimsPerRun: 1,
    maxRunsPerClaim: input.maxRuns,
    claimTtlMs: 3000,
    observer: { wakeIntentClaimLost: lost },
    now: () => NOW,
  });
  return {
    state,
    markerRestores,
    applied,
    projection,
    group,
    binding,
    host,
    fingerprint,
    port,
    publish,
    dispatch,
    store,
    leases,
    lost,
    runner,
  };
}

describe("delegated projection wakes", () => {
  it("routes each group's wakes to its own dispatcher and refuses one group dispatched twice", async () => {
    const f = selectedProjection();
    const original = f.group.subscriptionRunners[0]!;
    const sibling: ContextProjectionGroup = {
      ...f.group,
      projectionName: "checkout-sibling",
      subscriptionRunners: [
        { ...original, projectionName: "checkout-sibling", checkpointKey: "checkout-sibling:checkout:v1" },
      ],
    };
    const siblingDispatch = {
      group: sibling,
      binding: {
        sourceContextName: "checkout",
        targetContextName: "checkout",
        projectionName: "checkout-sibling",
        checkpointKey: "checkout-sibling:checkout:v1",
      },
      assertBound: vi.fn(),
      pass: vi.fn(async () => {
        throw new ProjectionDispatchBusyError();
      }),
      track: <T>(start: () => Promise<T>) => start(),
    } as unknown as ProjectionDispatch;
    const lane = (intent: ProjectionWakeIntentRecord, dispatches: readonly ProjectionDispatch[]) =>
      createProjectionWakeSchedulerRunners({
        workerId: "worker-a",
        controlPlane: recordingControlPlane().controlPlane,
        projectionGroups: [f.group, sibling],
        dispatches,
        workSignalStore: recordingSchedulerStore([intent]).store,
        lanes: [{ lane: "hot", runnerCount: 1 }],
        maxClaimsPerRun: 1,
        claimTtlMs: 3000,
        now: () => NOW,
      })[0]!;
    expect(() => lane(claimedIntent(), [f.dispatch, f.dispatch])).toThrow("handback");
    await lane(
      claimedIntent({
        requiredPosition: 10n,
        projectionName: "checkout-sibling",
        checkpointKey: "checkout-sibling:checkout:v1",
      }),
      [f.dispatch, siblingDispatch],
    ).runOnce();
    expect(siblingDispatch.pass).toHaveBeenCalledTimes(1);
    expect(f.port.run).not.toHaveBeenCalled();
    await lane(claimedIntent({ requiredPosition: 10n }), [f.dispatch, siblingDispatch]).runOnce();
    expect(f.port.run).toHaveBeenCalledTimes(1);
    expect(siblingDispatch.pass).toHaveBeenCalledTimes(1);
  });
  it("requires one exact mounted roster and immutable handler set", async () => {
    const { group, binding, host, fingerprint, port, publish, dispatch } = selectedProjection();
    expect(dispatch.fingerprint).toBe(fingerprint);
    for (const projectionGroups of [[], [group, group]])
      expect(() => createProjectionDispatch({ binding, projectionGroups, port, publish, host })).toThrow("handback");
    const unsafe = { ...host.databases.control, server: "db internal:5432" };
    for (const bad of [
      { ...host, build: "" },
      // A local build carries no replay semantics; only an explicit opt-in accepts it.
      { ...host, build: "unversioned" },
      { ...host, databases: { ...host.databases, control: unsafe } },
      { ...host, databases: { ...host.databases, discovery: { ...host.databases.discovery, role: "pg_read" } } },
    ])
      expect(() => createProjectionDispatch({ binding, projectionGroups: [group], port, publish, host: bad })).toThrow(
        "handback",
      );
    expect(
      createProjectionDispatch({
        binding,
        projectionGroups: [group],
        port,
        publish,
        host: { ...host, build: "unversioned", allowUnversioned: true },
      }).fingerprint,
    ).toContain(" build=unversioned ");
    for (const mismatch of [
      { order: 3 },
      { subscriptionVersion: 2 },
      { eventTypes: ["other"] },
      { projectionRevision: 2 },
      { sourceContextName: "other" },
    ]) {
      expect(() =>
        createProjectionDispatch({
          binding: { ...binding, ...mismatch },
          projectionGroups: [group],
          port,
          publish,
          host,
        }),
      ).toThrow("handback");
    }
    binding.eventTypes.push("drift");
    await expect(dispatch.pass()).rejects.toThrow("handback");
    expect(port.run).not.toHaveBeenCalled();
  });
  it("binds a group only the native host applies, which carries no handlers", () => {
    const { group, binding, host, port, publish } = selectedProjection();
    const [runner] = group.subscriptionRunners;
    const hosted = (handlers: Record<string, () => Promise<void>>) => ({
      ...group,
      subscriptionRunners: [{ ...runner!, nativeHost: true, handlers }],
    });
    const handlerless = hosted({});
    expect(createProjectionDispatch({ binding, projectionGroups: [handlerless], port, publish, host }).group).toBe(
      handlerless,
    );
    // A native-host group that still registers handlers, or omits a bound event, is refused.
    expect(() =>
      createProjectionDispatch({
        binding,
        projectionGroups: [hosted({ "checkout.started": async () => {} })],
        port,
        publish,
        host,
      }),
    ).toThrow("handback");
    expect(() =>
      createProjectionDispatch({
        binding: { ...binding, eventTypes: ["checkout.started", "checkout.other"] },
        projectionGroups: [handlerless],
        port,
        publish,
        host,
      }),
    ).toThrow("handback");
  });
  it("binds a group the API applies inline only when both sides declare it", () => {
    const { group, binding, host, port, publish } = selectedProjection();
    const [runner] = group.subscriptionRunners;
    const inline = { ...group, subscriptionRunners: [{ ...runner!, inlineApply: true }] };
    const bind = (projectionGroup: typeof group, declared: { inlineApply?: true }) =>
      createProjectionDispatch({
        binding: { ...binding, ...declared },
        projectionGroups: [projectionGroup],
        port,
        publish,
        host,
      });
    expect(bind(inline, { inlineApply: true }).group).toBe(inline);
    expect(() => bind(inline, {})).toThrow("handback");
    expect(() => bind(group, { inlineApply: true })).toThrow("handback");
  });
  it("skips the host on a caught-up poll, except once per idle interval and for wakes", async () => {
    let now = 1_000;
    const f = selectedProjection({ dispatch: { now: () => now } });
    f.port.run.mockImplementation(async () => f.applied(f.state.position));
    f.state.head = 9n;
    // No host pass has run yet, so even a caught-up poll runs one.
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    expect(await f.dispatch.pass()).toMatchObject({ kind: "satisfied", processed: 0 });
    now += IDLE_HOST_PASS_INTERVAL_MS - 1;
    expect(await f.dispatch.pass()).toMatchObject({ kind: "satisfied" });
    expect([f.port.run.mock.calls.length, f.publish.mock.calls.length]).toEqual([1, 1]);
    now += 1;
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    // A wake asks for a position beyond the checkpoint, so it always reaches the host.
    expect(await f.dispatch.pass({ requiredPosition: 11n })).toMatchObject({ kind: "applied" });
    f.state.head = 12n;
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    expect(f.port.run).toHaveBeenCalledTimes(4);
  });
  describe("while a group stays caught up", () => {
    // Every pass attests the host once, so attestations count passes.
    function quietGroup() {
      vi.useFakeTimers();
      const f = selectedProjection({ dispatch: { now: () => 0 } });
      f.state.head = 9n;
      f.port.run.mockImplementation(async () => f.applied(f.state.position));
      const readHead = vi.fn(async () => String(f.state.head) as never);
      Object.assign(f.group.subscriptionRunners[0]!, { readSharedSourceHead: readHead });
      const onFailure = vi.fn();
      const start = () =>
        startProjectionDispatchPump({
          dispatch: f.dispatch,
          workSignalStore: f.store.store,
          pollIntervalMs: 1000,
          onFailure,
          random: () => 0,
          now: () => Date.now(),
        });
      const passes = () => f.port.attest.mock.calls.length;
      return { ...f, readHead, onFailure, start, passes };
    }
    afterEach(() => {
      vi.useRealTimers();
    });
    it("compares only the source heads each second, and still passes every five", async () => {
      const f = quietGroup();
      const pump = f.start();
      // The host pass at 0 s, and at 1 s the pass that confirms the group caught up.
      await vi.advanceTimersByTimeAsync(1_000);
      expect([f.passes(), f.readHead.mock.calls.length]).toEqual([2, 0]);
      await vi.advanceTimersByTimeAsync(4_000);
      expect([f.passes(), f.readHead.mock.calls.length]).toEqual([2, 4]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect([f.passes(), f.readHead.mock.calls.length]).toEqual([3, 4]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect([f.passes(), f.readHead.mock.calls.length]).toEqual([4, 8]);
      expect(f.port.run).toHaveBeenCalledTimes(1);
      expect(await pump.stop()).toBe(true);
      expect(f.onFailure).not.toHaveBeenCalled();
    });
    it("applies a fact that sent no wake at the next poll", async () => {
      const f = quietGroup();
      const pump = f.start();
      await vi.advanceTimersByTimeAsync(2_500);
      f.state.head = 12n;
      f.port.run.mockImplementationOnce(async () => f.applied(12n, 3));
      await vi.advanceTimersByTimeAsync(499);
      expect(f.port.run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.port.run).toHaveBeenCalledTimes(2);
      // The pass that follows at once confirms position 12, and the heads are compared with that.
      await vi.advanceTimersByTimeAsync(1);
      const passes = f.passes();
      const reads = f.readHead.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3_000);
      expect([f.passes(), f.readHead.mock.calls.length]).toEqual([passes, reads + 3]);
      await pump.stop();
      expect(f.onFailure).not.toHaveBeenCalled();
    });
    it("finds a group that needs recovery while its sources are quiet", async () => {
      const f = quietGroup();
      const recover = vi.fn(async () => {
        f.state.recovery = false;
        return true;
      });
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: f.store.store,
        pollIntervalMs: 1000,
        onFailure: f.onFailure,
        recover,
        random: () => 0,
        now: () => Date.now(),
      });
      await vi.advanceTimersByTimeAsync(1_500);
      f.state.recovery = true;
      await vi.advanceTimersByTimeAsync(4_500);
      expect(recover).toHaveBeenCalledTimes(1);
      await pump.stop();
    });
    it.each([
      ["cannot be read", () => Promise.reject(new Error("source down")), 0],
      ["do not answer", () => new Promise<never>(() => {}), 5_000],
    ])("leaves the poll to a pass when the source heads %s", async (_, read, wait) => {
      const f = quietGroup();
      f.readHead.mockImplementation(read);
      const pump = f.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.passes()).toBe(2);
      await vi.advanceTimersByTimeAsync(1_000 + wait);
      expect(f.passes()).toBe(3);
      // One that never answers does not hold up the worker's shutdown.
      await vi.advanceTimersByTimeAsync(1_000);
      await pump.stop();
      expect(f.onFailure).not.toHaveBeenCalled();
    });
    describe("with the native host's idle check", () => {
      // What the check would read of the fixture's group, which vouches for it while that is so.
      function vouched() {
        const f = quietGroup();
        const seen: { lines: readonly string[]; forMs: number }[] = [];
        let vouches = true;
        let askedAt = Number.NEGATIVE_INFINITY;
        const stored = () => [
          `group checkout ${f.binding.projectionName} 1 active ${f.state.generation} -`,
          `head checkout ${f.state.head}`,
          `member checkout ${f.binding.checkpointKey} ${f.state.position} ${f.state.marker} ${f.state.token} ${f.state.blocked} 0`,
        ];
        const unchanged = vi.fn(async (rest: (typeof seen)[number]) => {
          seen.push(rest);
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, askedAt + 1_000 - Date.now())));
          askedAt = Date.now();
          return vouches && rest.lines.every((line) => stored().includes(line));
        });
        const start = (more: Partial<Parameters<typeof startProjectionDispatchPump>[0]> = {}) =>
          startProjectionDispatchPump({
            dispatch: f.dispatch,
            workSignalStore: f.store.store,
            pollIntervalMs: 1000,
            onFailure: f.onFailure,
            random: () => 0,
            now: () => Date.now(),
            idle: { unchanged },
            ...more,
          });
        return { ...f, seen, stored, unchanged, start, vouch: (value: boolean) => (vouches = value) };
      }
      it("neither passes nor reads while the check vouches for the group, until its host is due a pass", async () => {
        const f = vouched();
        // The dispatcher's clock stands at 0, so its host is always due in five minutes.
        const pump = f.start();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(f.passes()).toBe(2);
        await vi.advanceTimersByTimeAsync(299_000);
        expect([f.passes(), f.readHead.mock.calls.length]).toEqual([2, 0]);
        expect(f.unchanged.mock.calls.length).toBeGreaterThan(290);
        expect(f.unchanged.mock.calls.length).toBeLessThan(305);
        expect(f.seen[0]).toEqual({ lines: f.stored(), forMs: IDLE_HOST_PASS_INTERVAL_MS });
        await vi.advanceTimersByTimeAsync(2_000);
        expect([f.passes(), f.readHead.mock.calls.length]).toEqual([3, 0]);
        expect(await pump.stop()).toBe(true);
        expect(f.onFailure).not.toHaveBeenCalled();
      });
      it("applies a fact that sent no wake within the second", async () => {
        const f = vouched();
        const pump = f.start();
        await vi.advanceTimersByTimeAsync(20_500);
        f.state.head = 12n;
        f.port.run.mockImplementationOnce(async () => f.applied(12n, 3));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(f.port.run).toHaveBeenCalledTimes(2);
        await pump.stop();
        expect(f.onFailure).not.toHaveBeenCalled();
      });
      it("finds a group that changed while its sources are quiet as soon as without the check", async () => {
        const f = vouched();
        const recover = vi.fn(async () => {
          f.state.recovery = false;
          f.state.generation = "2";
          return true;
        });
        const pump = f.start({ recover });
        await vi.advanceTimersByTimeAsync(20_500);
        f.state.recovery = true;
        f.state.generation = "0";
        await vi.advanceTimersByTimeAsync(6_000);
        expect(recover).toHaveBeenCalledTimes(1);
        await pump.stop();
      });
      it("reads the sources each second and passes every five while the check vouches for nothing", async () => {
        const f = vouched();
        f.vouch(false);
        const pump = f.start();
        // As the first test here counts them without the check.
        await vi.advanceTimersByTimeAsync(11_000);
        expect([f.passes(), f.readHead.mock.calls.length]).toEqual([4, 8]);
        await pump.stop();
        expect(f.onFailure).not.toHaveBeenCalled();
      });
      it("keeps repeating the status it read while the check vouches for its counts", async () => {
        const f = vouched();
        const seen: number[] = [];
        const pump = f.start({ onStatus: () => seen.push(Date.now()) });
        await vi.advanceTimersByTimeAsync(1_000);
        const start = seen.length;
        await vi.advanceTimersByTimeAsync(298_000);
        expect(f.passes()).toBe(2);
        expect(seen.length - start).toBeGreaterThanOrEqual(9);
        await pump.stop();
      });
      it("stops while the check does not answer, and polls on when it fails", async () => {
        const f = vouched();
        f.unchanged.mockRejectedValueOnce(new Error("down")).mockImplementation(() => new Promise<never>(() => {}));
        const pump = f.start();
        await vi.advanceTimersByTimeAsync(1_000);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(f.unchanged).toHaveBeenCalledTimes(2);
        expect(f.readHead).toHaveBeenCalledTimes(1);
        expect(await pump.stop()).toBe(true);
        expect(f.onFailure).not.toHaveBeenCalled();
      });
      it("does not ask about a rebuild that a blocked stream holds open", async () => {
        const f = vouched();
        f.state.recovery = true;
        const status = f.group.getStatus();
        const recover = vi.fn(async (): Promise<boolean> => {
          throw new ProjectionRebuildBlockedError(status);
        });
        const pump = f.start({ recover });
        await vi.advanceTimersByTimeAsync(4_000);
        expect(recover).toHaveBeenCalled();
        expect(f.unchanged).not.toHaveBeenCalled();
        await pump.stop();
      });
    });
    it("passes every second while any source of the group is past its checkpoint", async () => {
      const f = quietGroup();
      f.port.run.mockResolvedValue({ kind: "contended" });
      f.state.head = 12n;
      const pump = f.start();
      await vi.advanceTimersByTimeAsync(4_500);
      expect([f.passes(), f.readHead.mock.calls.length]).toEqual([5, 0]);
      await pump.stop();
    });
  });
  it("keeps the poll cadence, without failures, while the host's passes are contended", async () => {
    vi.useFakeTimers();
    try {
      const f = selectedProjection();
      f.port.run.mockResolvedValue({ kind: "contended" });
      const onFailure = vi.fn();
      const onPass = vi.fn();
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: f.store.store,
        pollIntervalMs: 1000,
        onFailure,
        onPass,
      });
      await vi.advanceTimersByTimeAsync(10_500);
      await pump.stop();
      // Counted as failures, only the polls at 0, 1, 3 and 7 s would have run.
      expect(f.port.run).toHaveBeenCalledTimes(11);
      expect(onFailure).not.toHaveBeenCalled();
      expect(onPass).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("asks for recovery without calling the host while the group needs a reset", async () => {
    const f = selectedProjection();
    f.state.recovery = true;
    await expect(f.dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
    expect(f.port.run).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    // A wake defers without an attempt charge until the pump has recovered the group.
    await f.runner.runOnce();
    expect(f.store.deferrals[0].error?.reason).toBe("projection-group-recovering");
    expect(f.store.completions).toEqual([]);
    f.state.recovery = false;
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
  });
  it("asks for recovery on a group no build has bootstrapped, never on a revision without a generation", async () => {
    const f = selectedProjection();
    f.state.generation = null;
    f.state.revision = null;
    f.state.checkpoint = false;
    await expect(f.dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
    f.state.revision = 1;
    const orphan = f.dispatch.pass();
    await expect(orphan).rejects.toThrow("handback required");
    await expect(orphan).rejects.not.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
    expect(f.port.run).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });
  it("runs a group whose checkpoint never moved from 0 without a recovery marker, and refuses one past 0", async () => {
    const f = selectedProjection();
    // A source with no facts yet: the incumbent left its checkpoint at 0 and wrote no marker.
    f.state.position = 0n;
    f.state.marker = null;
    f.projection.setPosition(0n);
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    expect(f.port.run).toHaveBeenCalledTimes(1);
    // Past 0 the marker must cover the checkpoint.
    f.state.marker = null;
    await expect(f.dispatch.pass()).rejects.toThrow("handback required");
    expect(f.port.run).toHaveBeenCalledTimes(1);
  });
  it.each([
    { handlerKind: "projection", resetStrategy: "replay-only" },
    { handlerKind: "projection", resetStrategy: "truncate-owned-tables" },
    { handlerKind: "projection", resetStrategy: "generation-cutover" },
    { handlerKind: "reaction", resetStrategy: "replay-only" },
  ] as const)("starts a $handlerKind ($resetStrategy) whose version was raised at its first event", async (kind) => {
    const f = selectedProjection(kind);
    // No pass has saved the new checkpoint yet.
    f.state.position = 0n;
    f.state.marker = null;
    f.state.checkpoint = false;
    f.projection.setPosition(0n);
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    expect(f.markerRestores).toEqual([f.binding.checkpointKey]);
    expect(f.port.run).toHaveBeenCalledTimes(1);
    expect(f.port.recover).not.toHaveBeenCalled();
  });
  it("refuses a group that lost its checkpoint", async () => {
    // A marker past an absent checkpoint shows that the checkpoint was there.
    const lost = selectedProjection();
    lost.state.position = 0n;
    lost.state.marker = 7n;
    lost.state.checkpoint = false;
    lost.projection.setPosition(0n);
    await expect(lost.dispatch.pass()).rejects.toThrow("handback required");
    expect(lost.port.run).not.toHaveBeenCalled();
    // One that had not moved from 0 goes missing during a pass.
    const g = selectedProjection();
    g.state.position = g.state.head = g.state.marker = 0n;
    g.projection.setPosition(0n);
    g.port.run.mockImplementationOnce(async () => {
      const reply = g.applied(0n);
      g.state.checkpoint = false;
      return reply;
    });
    await expect(g.dispatch.pass()).rejects.toThrow("handback required");
  });
  it("restores a lost zero marker once, before the host runs and without needing it to", async () => {
    let now = 0;
    const f = selectedProjection({ dispatch: { now: () => now } });
    f.state.position = f.state.head = 0n;
    f.state.marker = 0n;
    f.projection.setPosition(0n);
    f.port.run.mockImplementation(async () => f.applied(0n));
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    expect(f.markerRestores).toEqual([]);
    // A crash truncates the marker while the source stays empty, so no pass calls the host.
    f.state.marker = null;
    now = IDLE_HOST_PASS_INTERVAL_MS - 1;
    expect(await f.dispatch.pass()).toMatchObject({ kind: "satisfied" });
    expect(f.state.marker).toBe(0n);
    expect(f.markerRestores).toEqual([f.binding.checkpointKey]);
    expect(await f.dispatch.pass()).toMatchObject({ kind: "satisfied" });
    expect(f.markerRestores).toHaveLength(1);
    expect(f.port.run).toHaveBeenCalledTimes(1);
    // A lost marker past 0 is the group recovery's to handle, never restored here.
    f.state.position = f.state.head = 5n;
    f.projection.setPosition(5n);
    f.state.marker = null;
    await expect(f.dispatch.pass()).rejects.toThrow("handback required");
    expect(f.markerRestores).toHaveLength(1);
  });
  it("asks for recovery on a seeded checkpoint with no generation or revision, which the leased reset replaces", async () => {
    const f = selectedProjection();
    f.state.generation = null;
    f.state.revision = null;
    await expect(f.dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
    expect(f.port.run).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });
  it("recovers only its own revision: a newer stored or rebuilding revision refuses instead", async () => {
    const f = selectedProjection();
    f.state.rebuilding = 1;
    await expect(f.dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
    // A rebuild an older build left unfinished is this build's to restart.
    f.state.rebuilding = 0;
    await expect(f.dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
    f.state.rebuilding = 2;
    const refused = f.dispatch.pass();
    await expect(refused).rejects.toThrow("handback required");
    await expect(refused).rejects.not.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
    f.state.rebuilding = undefined;
    f.state.revision = 2;
    f.state.recovery = true;
    const newer = f.dispatch.pass();
    await expect(newer).rejects.toThrow("handback required");
    await expect(newer).rejects.not.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
    expect(f.port.run).not.toHaveBeenCalled();
    const recover = createProjectionDispatchRecovery(f.dispatch, {
      controlPlane: f.leases.controlPlane,
      workerId: "worker-a",
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
    });
    // Even with the lease, a build never resets a revision newer than its own.
    await expect(recover(new AbortController().signal)).rejects.toThrow("belongs to another revision");
    expect(f.leases.released).toBe(1);
    expect(f.projection.resetCount()).toBe(0);
  });
  it("recovers natively in leased steps until completed, each with a fence above every earlier one", async () => {
    const f = selectedProjection();
    const step = (s: "reset" | "replayed" | "completed" | "current") => async () => ({
      kind: "recovery" as const,
      ownerId: "native-category-" + "a".repeat(32),
      fencingToken: ++f.state.token,
      step: s,
    });
    await expect(f.dispatch.recoverStep(new AbortController().signal)).rejects.toBeInstanceOf(
      ProjectionDispatchBusyError,
    );
    f.port.recover
      .mockImplementationOnce(step("reset"))
      .mockImplementationOnce(step("replayed"))
      .mockImplementationOnce(step("completed"));
    const recover = createNativeProjectionDispatchRecovery(f.dispatch);
    expect(await recover(new AbortController().signal)).toBe(true);
    expect(f.port.recover).toHaveBeenCalledTimes(3);
    expect(f.port.recover).toHaveBeenCalledWith(f.fingerprint, expect.anything(), "recover");
    expect(f.port.attest).toHaveBeenCalledTimes(3);
    expect(f.port.run).not.toHaveBeenCalled();
    // A pass afterwards needs a fence above the recovery's.
    const recovered = f.state.token;
    f.port.run.mockImplementationOnce(async () => ({ ...f.applied(10n), fencingToken: recovered }));
    await expect(f.dispatch.pass()).rejects.toThrow("handback required");
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    f.port.recover.mockImplementationOnce(step("current"));
    expect(await recover(new AbortController().signal)).toBe(true);
    // A step that reuses a fence, or a host attesting another build, is refused.
    f.port.recover.mockImplementationOnce(async () => ({
      ...(await step("reset")()),
      fencingToken: f.state.token - 1n,
    }));
    await expect(recover(new AbortController().signal)).rejects.toThrow("handback required");
    f.port.attest.mockResolvedValueOnce("fingerprint v1 build=other\n");
    const calls = f.port.recover.mock.calls.length;
    await expect(recover(new AbortController().signal)).rejects.toThrow("handback required");
    expect(f.port.recover).toHaveBeenCalledTimes(calls);
  });
  it("clears readiness on a native reset, records it once recovered, and fails a recovery that leaves the group unrecovered", async () => {
    const f = selectedProjection();
    const step = (s: "reset" | "replayed" | "completed" | "current") => async () => ({
      kind: "recovery" as const,
      ownerId: "native-category-" + "a".repeat(32),
      fencingToken: ++f.state.token,
      step: s,
    });
    const cleared: (readonly string[])[] = [];
    const workSignalStore = {
      ...f.store.store,
      clearCheckpointReadiness: async (input: Readonly<{ checkpointKeys: readonly string[] }>) => {
        cleared.push(input.checkpointKeys);
        return input.checkpointKeys.length;
      },
    };
    const recover = createNativeProjectionDispatchRecovery(f.dispatch, { workSignalStore });
    f.port.recover
      .mockImplementationOnce(step("reset"))
      .mockImplementationOnce(step("replayed"))
      .mockImplementationOnce(step("completed"));
    expect(await recover(new AbortController().signal)).toBe(true);
    expect(cleared).toEqual([[f.binding.checkpointKey]]);
    expect(f.store.readiness.map((r) => r.checkpointKey)).toEqual([f.binding.checkpointKey]);
    // A host that reports the group recovered while it still needs recovery fails
    // the call, so the pump backs off and retries; readiness is not recorded.
    // Any step that finds recovery due clears readiness, so a reset whose reply
    // was lost cannot leave a stale position behind.
    f.state.recovery = true;
    f.port.recover.mockImplementationOnce(step("completed"));
    await expect(recover(new AbortController().signal)).rejects.toThrow("left the group unrecovered");
    expect(cleared).toHaveLength(2);
    f.state.recovery = false;
    f.state.rebuilding = 1;
    f.port.recover.mockImplementationOnce(step("current"));
    await expect(recover(new AbortController().signal)).rejects.toThrow("left the group unrecovered");
    f.state.rebuilding = undefined;
    expect(f.store.readiness).toHaveLength(1);
    // A current group keeps its readiness; contention touches nothing.
    expect(cleared).toHaveLength(2);
    expect(await recover(new AbortController().signal)).toBe(false);
    expect(cleared).toHaveLength(2);
    // One reset per call (a second means the replay itself keeps failing), and
    // readiness is cleared once per call.
    f.port.recover.mockImplementationOnce(step("reset")).mockImplementationOnce(step("reset"));
    await expect(recover(new AbortController().signal)).rejects.toThrow("reset twice");
    expect(cleared).toHaveLength(3);
    // A failed first step fails the call with no TypeScript fallback and leaves
    // readiness to the retry, whose first step that finds recovery due clears it.
    f.port.recover.mockResolvedValueOnce({ kind: "failed" });
    await expect(recover(new AbortController().signal)).rejects.toThrow("step failed");
    expect(cleared).toHaveLength(3);
    f.port.recover.mockImplementationOnce(step("replayed")).mockImplementationOnce(step("completed"));
    expect(await recover(new AbortController().signal)).toBe(true);
    expect(cleared).toHaveLength(4);
    // Readiness is best-effort: a failing store never fails the recovery.
    workSignalStore.clearCheckpointReadiness = async () => {
      throw new Error("store down");
    };
    workSignalStore.recordCheckpointReady = async () => {
      throw new Error("store down");
    };
    f.port.recover.mockImplementationOnce(step("reset")).mockImplementationOnce(step("completed"));
    expect(await recover(new AbortController().signal)).toBe(true);
  });
  describe("while a blocked stream holds a finished replay's rebuild open", () => {
    const signal = () => new AbortController().signal;
    // The group's own status functions, over the fixture's state, as the runtime reports them.
    function blockedRebuild(input: Parameters<typeof selectedProjection>[0] = {}) {
      const f = selectedProjection(input);
      f.state.rebuilding = 1;
      f.state.blocked = 1;
      const [sub] = f.group.subscriptionRunners;
      // Nothing is known of the sources until the first read, as on a worker that just started.
      const seen = { position: 0n, head: 0n };
      const base = f.group.getStatus();
      const refresh = sub!.refreshStatus;
      Object.assign(sub!, {
        refreshStatus: async () => {
          Object.assign(seen, { position: f.state.position, head: f.state.head });
          return refresh();
        },
        readSharedSourceHead: async () => String(f.state.head) as never,
      });
      Object.assign(f.group, {
        getStatus: () => ({
          ...base,
          recoveryRequired: f.state.recovery,
          blockedStreamCount: f.state.blocked,
          subscriptions: base.subscriptions.map((status) => ({
            ...status,
            lastGlobalPosition: String(seen.position),
            sourceHeadGlobalPosition: String(seen.head),
          })),
        }),
      });
      const cleared: (readonly string[])[] = [];
      const workSignalStore = {
        ...f.store.store,
        clearCheckpointReadiness: async (cleaning: Readonly<{ checkpointKeys: readonly string[] }>) => {
          cleared.push(cleaning.checkpointKeys);
          return cleaning.checkpointKeys.length;
        },
      };
      // The host applies every other stream up to the head, then refuses to complete the rebuild.
      f.port.recover.mockImplementation(async () => {
        f.applied(f.state.head);
        return { kind: "failed" };
      });
      const ready = () => f.store.readiness.map((entry) => BigInt(entry.readyPosition));
      return { ...f, cleared, workSignalStore, ready };
    }
    it("records readiness for what it replayed, publishes the status and says so", async () => {
      const f = blockedRebuild();
      const publishBlocked = vi.fn(async () => {
        throw new Error("control plane down");
      });
      const recover = createNativeProjectionDispatchRecovery(f.dispatch, {
        workSignalStore: f.workSignalStore,
        publishBlocked,
      });
      const error = await recover(signal()).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(ProjectionRebuildBlockedError);
      expect((error as ProjectionRebuildBlockedError).status.subscriptions[0]?.lastGlobalPosition).toBe("20");
      expect([f.cleared.length, f.ready()]).toEqual([1, [20n]]);
      expect(publishBlocked).toHaveBeenCalledWith(
        expect.objectContaining({ blockedStreamCount: 1 }),
        expect.anything(),
      );
      // The same rebuild only moves forward, so its readiness stays and grows.
      await expect(recover(signal())).rejects.toBeInstanceOf(ProjectionRebuildBlockedError);
      f.state.head = 25n;
      await expect(recover(signal())).rejects.toBeInstanceOf(ProjectionRebuildBlockedError);
      expect([f.cleared.length, f.ready()]).toEqual([1, [20n, 25n]]);
      // Another reset starts another rebuild, whose positions say nothing about the last one's.
      f.state.generation = "2";
      await expect(recover(signal())).rejects.toBeInstanceOf(ProjectionRebuildBlockedError);
      expect([f.cleared.length, f.ready()]).toEqual([2, [20n, 25n, 25n]]);
      // Once the stream is retried, the next step completes the rebuild.
      f.state.blocked = 0;
      f.port.recover.mockImplementationOnce(async () => {
        f.state.rebuilding = undefined;
        return {
          kind: "recovery",
          ownerId: "native-category-" + "a".repeat(32),
          fencingToken: ++f.state.token,
          step: "completed",
        };
      });
      expect(await recover(signal())).toBe(true);
    });
    it("clears and records again after a readiness write failed", async () => {
      const f = blockedRebuild();
      const record = f.workSignalStore.recordCheckpointReady;
      f.workSignalStore.recordCheckpointReady = async () => {
        throw new Error("store down");
      };
      const recover = createNativeProjectionDispatchRecovery(f.dispatch, { workSignalStore: f.workSignalStore });
      await expect(recover(signal())).rejects.toBeInstanceOf(ProjectionRebuildBlockedError);
      f.workSignalStore.recordCheckpointReady = record;
      await expect(recover(signal())).rejects.toBeInstanceOf(ProjectionRebuildBlockedError);
      expect([f.cleared.length, f.ready()]).toEqual([2, [20n]]);
    });
    it("stops while the source heads are still being read", async () => {
      const f = blockedRebuild();
      Object.assign(f.group.subscriptionRunners[0]!, { refreshStatus: () => new Promise(() => {}) });
      const stop = new AbortController();
      const stopped = createNativeProjectionDispatchRecovery(f.dispatch)(stop.signal);
      stop.abort();
      await expect(stopped).rejects.toThrow("recovery stopped");
      expect(f.port.recover).not.toHaveBeenCalled();
    });
    it.each(["before the first step", "after a refused step", "after the last step"])(
      "fails when a status read hangs %s",
      async (when) => {
        vi.useFakeTimers();
        try {
          const f = blockedRebuild();
          const hang = () =>
            Object.assign(f.group.subscriptionRunners[0]!, { refreshStatus: () => new Promise(() => {}) });
          if (when === "before the first step") hang();
          else
            f.port.recover.mockImplementation(async () => {
              hang();
              return when === "after a refused step"
                ? { kind: "failed" }
                : { kind: "recovery", ownerId: "native", fencingToken: ++f.state.token, step: "completed" };
            });
          const failed = expect(createNativeProjectionDispatchRecovery(f.dispatch)(signal())).rejects.toThrow(
            "could not read the group's status in time",
          );
          await vi.advanceTimersByTimeAsync(30_000);
          await failed;
          // The abandoned read can still end, so the drain is uncertain.
          expect(await f.dispatch.stop()).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      },
    );
    it("fails the next step when the host no longer applies the other streams' facts", async () => {
      const f = blockedRebuild();
      const recover = createNativeProjectionDispatchRecovery(f.dispatch, { workSignalStore: f.workSignalStore });
      await expect(recover(signal())).rejects.toBeInstanceOf(ProjectionRebuildBlockedError);
      f.state.head = 25n;
      f.port.recover.mockResolvedValue({ kind: "failed" });
      await expect(recover(signal())).rejects.toThrow("step failed; handback required");
      expect(f.ready()).toEqual([20n]);
    });
    it.each<[string, (f: ReturnType<typeof blockedRebuild>) => void]>([
      ["no stream is blocked", (f) => (f.state.blocked = 0)],
      ["the replay stopped short of its sources", (f) => f.port.recover.mockResolvedValue({ kind: "failed" })],
      ["the group needs a reset", (f) => (f.state.recovery = true)],
      ["the group is not rebuilding", (f) => (f.state.rebuilding = undefined)],
      ["another build is rebuilding it", (f) => (f.state.rebuilding = 0)],
      ["readers do not see the rows it writes", (f) => Object.assign(f.group, { resetStrategy: "generation-cutover" })],
    ])("still fails the step when %s", async (_, change) => {
      const f = blockedRebuild();
      change(f);
      const publishBlocked = vi.fn(async () => {});
      const recover = createNativeProjectionDispatchRecovery(f.dispatch, {
        workSignalStore: f.workSignalStore,
        publishBlocked,
      });
      await expect(recover(signal())).rejects.toThrow("step failed; handback required");
      expect(f.ready()).toEqual([]);
      expect(publishBlocked).not.toHaveBeenCalled();
    });
    it("applies the other streams' new facts at the next poll and reports the state once", async () => {
      vi.useFakeTimers();
      try {
        const f = blockedRebuild({ dispatch: { now: () => 0 } });
        f.port.run.mockImplementation(async () => f.applied(f.state.position));
        const onFailure = vi.fn();
        const outcomes: string[] = [];
        const onPass = vi.fn();
        const onServed = vi.fn();
        const blockedStreams: number[] = [];
        const pump = startProjectionDispatchPump({
          dispatch: f.dispatch,
          workSignalStore: f.workSignalStore,
          pollIntervalMs: 1000,
          onFailure,
          recover: createNativeProjectionDispatchRecovery(f.dispatch, { workSignalStore: f.workSignalStore }),
          onPass,
          onServed,
          // Telemetry that throws must not stop the pump.
          onStatus: (status) => {
            blockedStreams.push(status.blockedStreamCount);
            throw new Error("telemetry");
          },
          onRecovery: (outcome) => outcomes.push(outcome),
          random: () => 0,
          now: () => Date.now(),
        });
        await vi.advanceTimersByTimeAsync(2_500);
        expect(f.port.recover).toHaveBeenCalledTimes(1);
        f.state.head = 25n;
        await vi.advanceTimersByTimeAsync(500);
        expect([f.port.recover.mock.calls.length, f.ready()]).toEqual([2, [20n, 25n]]);
        // Quiet sources leave the host alone, except every five seconds.
        await vi.advanceTimersByTimeAsync(4_500);
        expect(f.port.recover).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(500);
        expect(f.port.recover).toHaveBeenCalledTimes(3);
        // Another worker holding the lease for the same rebuild changes nothing to report.
        f.port.recover.mockResolvedValueOnce({ kind: "contended" });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(outcomes).toEqual(["blocked"]);
        // A rebuild held open has neither completed nor failed, but this worker's host is at it.
        expect(onPass).not.toHaveBeenCalled();
        expect(onServed).toHaveBeenCalled();
        expect(new Set(blockedStreams)).toEqual(new Set([1]));
        // That worker then completes the rebuild, and this one's next pass finds the group serving.
        f.state.rebuilding = undefined;
        f.state.blocked = 0;
        await vi.advanceTimersByTimeAsync(6_000);
        expect(outcomes).toEqual(["blocked", "recovered"]);
        expect(blockedStreams.at(-1)).toBe(0);
        await pump.stop();
        expect(onFailure).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
    it("completes a wake whose position the rebuild has reached, and defers a later one", async () => {
      const f = blockedRebuild();
      f.applied(12n);
      expect(await f.runner.runOnce()).toMatchObject({ processed: 1 });
      expect(f.store.completions).toHaveLength(1);
      expect(f.ready()).toEqual([12n]);
      expect(f.port.run).not.toHaveBeenCalled();
      const behind = blockedRebuild();
      await behind.runner.runOnce();
      expect(behind.store.completions).toEqual([]);
      expect(behind.store.deferrals[0].error?.reason).toBe("projection-group-recovering");
    });
    it.each<[string, (f: ReturnType<typeof blockedRebuild>) => void]>([
      ["needs a reset", (f) => (f.state.recovery = true)],
      ["has a receipt behind its checkpoint", (f) => (f.state.marker = 11n)],
      ["rebuilds rows readers do not see", (f) => Object.assign(f.group, { resetStrategy: "generation-cutover" })],
    ])("defers a wake whose group %s", async (_, change) => {
      const f = blockedRebuild();
      f.applied(12n);
      change(f);
      await f.runner.runOnce();
      expect(f.store.completions).toEqual([]);
      expect(f.store.deferrals[0].error?.reason).toBe("projection-group-recovering");
    });
  });
  it("rebuilds natively: the first step resets a serving group or continues a rebuild, later steps replay it", async () => {
    const f = selectedProjection();
    const step = (s: "reset" | "replayed" | "completed" | "current") => async () => ({
      kind: "recovery" as const,
      ownerId: "native-category-" + "a".repeat(32),
      fencingToken: ++f.state.token,
      step: s,
    });
    const rebuild = createNativeProjectionDispatchRecovery(f.dispatch);
    f.port.recover
      .mockImplementationOnce(step("reset"))
      .mockImplementationOnce(step("replayed"))
      .mockImplementationOnce(step("completed"));
    const progress = { started: false };
    expect(await rebuild(new AbortController().signal, "rebuild", progress)).toBe(true);
    expect(progress.started).toBe(true);
    expect(f.port.recover.mock.calls.map((call) => call[2])).toEqual(["rebuild", "recover", "recover"]);
    // A group already rebuilding continues on the first step instead of resetting.
    f.port.recover.mockClear();
    f.port.recover.mockImplementationOnce(step("replayed")).mockImplementationOnce(step("completed"));
    const continued = { started: false };
    expect(await rebuild(new AbortController().signal, "rebuild", continued)).toBe(true);
    expect(continued.started).toBe(true);
    expect(f.port.recover.mock.calls.map((call) => call[2])).toEqual(["rebuild", "recover"]);
    // A host that answers a rebuild as current (an older host) fails it, and no
    // recovery stands in for a rebuild never started; nor does one for a refusal.
    f.port.recover.mockImplementationOnce(step("current"));
    await expect(rebuild(new AbortController().signal, "rebuild")).rejects.toThrow("did not reset");
    f.port.recover.mockResolvedValueOnce({ kind: "failed" });
    await expect(rebuild(new AbortController().signal, "rebuild")).rejects.toThrow("step failed");
    f.port.recover.mockResolvedValueOnce({ kind: "failed", overran: true });
    await expect(rebuild(new AbortController().signal, "rebuild")).rejects.toThrow("ran out of time on its host");
    f.port.recover.mockResolvedValueOnce({ kind: "failed", waits: true });
    await expect(rebuild(new AbortController().signal, "rebuild")).rejects.toThrow("waits for another projection");
    // Once the rebuild started, a failed step fails the call but records the
    // start, so the caller's retry continues it as a recovery.
    const failed = { started: false };
    f.port.recover.mockImplementationOnce(step("reset")).mockResolvedValueOnce({ kind: "failed" });
    await expect(rebuild(new AbortController().signal, "rebuild", failed)).rejects.toThrow("step failed");
    expect(failed.started).toBe(true);
    // Contention before the rebuild starts leaves the group untouched.
    const untouched = { started: false };
    expect(await rebuild(new AbortController().signal, "rebuild", untouched)).toBe(false);
    expect(untouched.started).toBe(false);
  });
  it("retries a blocked stream natively inside exclusive(), with a fence above every earlier one", async () => {
    const f = selectedProjection();
    const owner = "native-category-" + "a".repeat(32);
    const retried =
      (state: "resolved" | "still-blocked", reason?: "deferred" | "cascade" | "deadline") => async () => ({
        kind: "retry" as const,
        ownerId: owner,
        fencingToken: ++f.state.token,
        inspected: 3,
        applied: 2,
        state,
        ...(reason ? { reason } : {}),
      });
    await expect(f.dispatch.retryStep(new AbortController().signal, "catalog.item-7")).rejects.toBeInstanceOf(
      ProjectionDispatchBusyError,
    );
    const onRetried = vi.fn();
    const retry = createNativeProjectionDispatchRetry(f.dispatch, { onRetried });
    // Contention touches nothing and reports false; the caller waits and asks again.
    expect(await retry(new AbortController().signal, "catalog.item-7")).toBe(false);
    expect(onRetried).not.toHaveBeenCalled();
    f.port.retry.mockImplementationOnce(retried("resolved"));
    expect(await retry(new AbortController().signal, "catalog.item-7")).toBe(true);
    expect(f.port.retry).toHaveBeenLastCalledWith(f.fingerprint, expect.anything(), "catalog.item-7");
    // A stream still blocked is a finished retry too, as the TypeScript retry reports it.
    f.port.retry.mockImplementationOnce(retried("still-blocked", "deferred"));
    expect(await retry(new AbortController().signal, "catalog.item-7")).toBe(true);
    // A step stopped at an unfinished cascade or the host's time limit is not
    // finished: it records that a step ran, and the caller calls again.
    for (const reason of ["cascade", "deadline"] as const) {
      const progress = { started: false };
      f.port.retry.mockImplementationOnce(retried("still-blocked", reason));
      expect(await retry(new AbortController().signal, "catalog.item-7", progress)).toBe(false);
      expect(progress.started).toBe(true);
    }
    expect(onRetried.mock.calls.map(([reply]) => [reply.state, reply.reason])).toEqual([
      ["resolved", undefined],
      ["still-blocked", "deferred"],
      ["still-blocked", "cascade"],
      ["still-blocked", "deadline"],
    ]);
    expect(f.port.run).not.toHaveBeenCalled();
    // A pass afterwards needs a fence above the retry's.
    const fence = f.state.token;
    f.port.run.mockImplementationOnce(async () => ({ ...f.applied(10n), fencingToken: fence }));
    await expect(f.dispatch.pass()).rejects.toThrow("handback required");
    // A failed retry, a reused fence or another build's host fails the call.
    f.port.retry.mockResolvedValueOnce({ kind: "failed" });
    await expect(retry(new AbortController().signal, "catalog.item-7")).rejects.toThrow("failed on its host");
    f.port.retry.mockImplementationOnce(async () => ({ ...(await retried("resolved")()), fencingToken: 1n }));
    await expect(retry(new AbortController().signal, "catalog.item-7")).rejects.toThrow("handback required");
    f.port.attest.mockResolvedValueOnce("fingerprint v1 build=other\n");
    const calls = f.port.retry.mock.calls.length;
    await expect(retry(new AbortController().signal, "catalog.item-7")).rejects.toThrow("handback required");
    expect(f.port.retry).toHaveBeenCalledTimes(calls);
    // A host without recovery offers no retry either.
    const { recover: _recover, retry: _retry, ...plainPort } = f.port;
    const plain = createProjectionDispatch({
      projectionGroups: [f.group],
      binding: f.binding,
      port: plainPort,
      publish: vi.fn(async () => true),
      host: f.host,
    });
    expect(() => createNativeProjectionDispatchRetry(plain)).toThrow("does not recover");
  });
  it("reports native contention, and fails a recovery whose native step fails, with no TypeScript fallback", async () => {
    const f = selectedProjection();
    const recover = createNativeProjectionDispatchRecovery(f.dispatch);
    expect(await recover(new AbortController().signal)).toBe(false);
    f.port.recover.mockResolvedValueOnce({ kind: "failed" });
    await expect(recover(new AbortController().signal)).rejects.toThrow("failed; handback required");
    // Nothing reset the group in TypeScript.
    expect(f.projection.resetCount()).toBe(0);
    // Local admission pressure is reported as such, not as a failed step.
    let release!: () => void;
    const held = f.dispatch.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
    await expect(recover(new AbortController().signal)).rejects.toBeInstanceOf(ProjectionDispatchBusyError);
    release();
    await held;
    const { recover: _, ...noRecovery } = f.port;
    const plain = createProjectionDispatch({
      projectionGroups: [f.group],
      binding: f.binding,
      port: noRecovery,
      publish: vi.fn(async () => true),
      host: f.host,
    });
    expect(() => createNativeProjectionDispatchRecovery(plain)).toThrow("does not recover");
  });
  it("waits for the group lease and holds this worker's passes off while it recovers", async () => {
    const f = selectedProjection();
    const busy = recordingControlPlane({ acquireLease: () => null });
    const contended = createProjectionDispatchRecovery(f.dispatch, {
      controlPlane: busy.controlPlane,
      workerId: "worker-a",
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
    });
    expect(await contended(new AbortController().signal)).toBe(false);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = f.dispatch.exclusive(() => gate);
    await expect(f.dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchBusyError);
    await expect(f.dispatch.exclusive(async () => {})).rejects.toBeInstanceOf(ProjectionDispatchBusyError);
    const runs = f.runner.runOnce();
    release();
    await held;
    await runs;
    expect(f.store.deferrals[0].error?.reason).toBe("projection-group-lease-busy");
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
  });
  it("adopts a newer generation only when a pass opens; a regression or a mid-pass change refuses", async () => {
    const f = selectedProjection();
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    // A leased recovery restarted the cursor in a newer generation.
    f.state.generation = "2";
    f.state.position = f.state.marker = 3n;
    f.projection.setPosition(3n);
    f.port.run.mockImplementationOnce(async () => f.applied(4n));
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied", after: { position: 4n } });
    f.state.generation = "1";
    await expect(f.dispatch.pass()).rejects.toThrow("handback required");
    f.state.generation = "2";
    f.port.run.mockImplementationOnce(async () => {
      f.state.generation = "3";
      return f.applied(5n);
    });
    await expect(f.dispatch.pass()).rejects.toThrow("handback required");
    expect(f.publish).toHaveBeenCalledTimes(2);
  });
  it("tells the worker which step of a failed pass stopped it, and why", async () => {
    vi.useFakeTimers();
    try {
      const f = selectedProjection();
      const failures: unknown[] = [];
      f.port.attest.mockResolvedValueOnce("other");
      f.port.run.mockResolvedValueOnce({ kind: "failed" });
      const steps: string[] = [];
      const recorded = vi
        .spyOn(f.store.store, "recordCheckpointReady")
        .mockRejectedValueOnce(Object.assign(new Error("Failing row contains (a@b.example)"), { code: "23514" }));
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: f.store.store,
        pollIntervalMs: 1000,
        onFailure: (failure) => failures.push(failure),
        // Telemetry that throws must not stop the pump.
        onPass: (step) => {
          steps.push(step);
          throw new Error("telemetry");
        },
      });
      await vi.advanceTimersByTimeAsync(3_100);
      await pump.stop();
      expect(recorded).toHaveBeenCalled();
      expect(failures).toEqual([
        { stage: "attest", cause: "refused" },
        { stage: "run", cause: "refused" },
        { stage: "readiness", cause: "database", code: "23514" },
      ]);
      // The last pass did complete; only its readiness was not recorded.
      expect(steps).toEqual(["failed", "failed", "completed"]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("repeats the last status read every 30 s while a pass takes long, for at most five minutes", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const f = selectedProjection({ dispatch: { now: () => 0 } });
      const seen: number[] = [];
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: f.store.store,
        pollIntervalMs: 1000,
        onFailure: vi.fn(),
        onStatus: () => seen.push(Date.now() / 1_000),
        now: () => Date.now(),
      });
      // The first pass finds the host busy; no later one gets an answer.
      f.port.run
        .mockResolvedValueOnce({ kind: "contended" })
        .mockImplementation(
          (_, signal) =>
            new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason))),
        );
      await vi.advanceTimersByTimeAsync(600_000);
      expect(seen).toEqual([0, 30, 60, 90, 120, 150, 180, 210, 240, 270]);
      await pump.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("hands a group that needs recovery to recover, then polls again at once", async () => {
    vi.useFakeTimers();
    try {
      const f = selectedProjection({ dispatch: { now: () => 0 } });
      f.state.recovery = true;
      const onFailure = vi.fn();
      const outcomes: string[] = [];
      const steps: string[] = [];
      const recover = vi
        .fn<(signal: AbortSignal) => Promise<boolean>>()
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error("blocked"))
        .mockImplementationOnce(async () => {
          f.state.recovery = false;
          return true;
        });
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: f.store.store,
        pollIntervalMs: 1000,
        random: () => 0,
        onFailure,
        recover,
        onRecovery: (outcome) => outcomes.push(outcome),
        onPass: (step) => steps.push(step),
      });
      // A contended attempt pauses for 2 polls or more, a failed one backs off (1 s); a recovery polls at once.
      await vi.advanceTimersByTimeAsync(3_100);
      await pump.stop();
      expect(outcomes).toEqual(["contended", "failed", "recovered"]);
      expect(steps.slice(0, 2)).toEqual(["failed", "completed"]);
      expect(f.port.run).toHaveBeenCalledTimes(1);
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps asking for a contended recovery every few polls instead of backing off", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const f = selectedProjection({ dispatch: { now: () => 0 } });
      f.state.recovery = true;
      const asked: number[] = [];
      let spread = 0;
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: f.store.store,
        pollIntervalMs: 1000,
        random: () => spread,
        onFailure: vi.fn(),
        recover: async () => {
          asked.push(Date.now() / 1_000);
          if (asked.length === 6) spread = 1;
          return false;
        },
      });
      await vi.advanceTimersByTimeAsync(22_500);
      await pump.stop();
      expect(asked).toEqual([0, 2, 4, 6, 8, 10, 16, 22]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps asking every few polls for a recovery that waits for another projection", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const f = selectedProjection({ dispatch: { now: () => 0 } });
      f.state.recovery = true;
      const asked: number[] = [];
      const outcomes: string[] = [];
      const onServed = vi.fn();
      f.port.recover.mockImplementation(async () => {
        asked.push(Date.now() / 1_000);
        return { kind: "failed", waits: true };
      });
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: f.store.store,
        pollIntervalMs: 1000,
        onFailure: vi.fn(),
        recover: createNativeProjectionDispatchRecovery(f.dispatch, { onStep: onServed }),
        onRecovery: (outcome) => outcomes.push(outcome),
        onServed,
      });
      await vi.advanceTimersByTimeAsync(18_000);
      await pump.stop();
      expect(onServed).not.toHaveBeenCalled();
      expect(asked).toEqual([0, 1, 3, 7, 12, 17]);
      expect(outcomes).toEqual(asked.map(() => "failed"));
    } finally {
      vi.useRealTimers();
    }
  });
  it("forgets the failures of an outage once a recovery finds the host only busy", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const f = selectedProjection({ dispatch: { now: () => 0 } });
      const attest = f.port.attest.getMockImplementation()!;
      f.port.attest.mockRejectedValue(new Error("connection refused"));
      const failed: number[] = [];
      const asked: number[] = [];
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: f.store.store,
        pollIntervalMs: 1000,
        random: () => 0,
        onFailure: () => failed.push(Date.now() / 1_000),
        recover: async () => {
          asked.push(Date.now() / 1_000);
          return false;
        },
      });
      await vi.advanceTimersByTimeAsync(64_000);
      expect(failed).toEqual([0, 1, 3, 7, 15, 31, 63]);
      f.port.attest.mockImplementation(attest);
      f.state.recovery = true;
      await vi.advanceTimersByTimeAsync(64_500);
      await pump.stop();
      expect(asked).toEqual([123, 125, 127]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("reports contention without calling the host while another owner holds the lease", async () => {
    const leaseHeld = vi.fn(async () => true);
    const f = selectedProjection({ dispatch: { leaseHeld } });
    expect(await f.dispatch.pass()).toMatchObject({ kind: "contended", processed: 0 });
    expect(f.port.run).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    await f.runner.runOnce();
    expect(f.store.deferrals[0].error?.reason).toBe("projection-group-lease-busy");
    expect(f.store.completions).toEqual([]);
    leaseHeld.mockResolvedValue(false);
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied" });
    expect(f.port.run).toHaveBeenCalledTimes(1);
  });
  it("confirms a filtered idle tail against the frozen claim without a TS lease or reset", async () => {
    const f = selectedProjection({
      intent: { ...claimedIntent({ requiredPosition: 20n }), claimedRequiredPosition: 10n },
    });
    expect(await f.runner.runOnce()).toMatchObject({ processed: 1 });
    expect(f.store.readiness[0].readyPosition).toBe(10n);
    expect(f.store.completions).toHaveLength(1);
    expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({ fencingToken: 2n, processed: 0 }));
    expect(f.leases.acquiredLeaseNames).toEqual([]);
    expect([f.projection.runCount(), f.projection.resetCount()]).toEqual([0, 0]);
  });
  it("waits for the current poll, then rechecks before a wake; one pending slot, no borrowed receipt", async () => {
    const f = selectedProjection();
    let release!: () => void;
    let begin!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      begin = resolve;
    });
    f.port.run.mockImplementationOnce(async () => {
      begin();
      await gate;
      return f.applied(10n);
    });
    const pump = startProjectionDispatchPump({
      dispatch: f.dispatch,
      workSignalStore: f.store.store,
      pollIntervalMs: 60000,
      onFailure: vi.fn(),
    });
    try {
      await entered;
      const wake = f.runner.runOnce();
      await Promise.resolve();
      await expect(f.dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchBusyError);
      release();
      await wake;
      expect(f.port.run).toHaveBeenCalledTimes(1);
      // The poll pass and the wake pass each attest before reading.
      expect(f.port.attest).toHaveBeenCalledTimes(2);
      expect(f.store.readiness.map((r) => [r.metadata?.recordedBy, r.readyPosition])).toEqual([
        ["projection-poll", "10"],
        ["projection-wake-scheduler", 10n],
      ]);
      expect(f.store.completions).toHaveLength(1);
      expect(f.leases.acquiredLeaseNames).toEqual([]);
    } finally {
      release();
      await pump.stop();
    }
  });
  it("defers a wake on local queue pressure without charging an attempt or contacting the host", async () => {
    const f = selectedProjection({ intent: { ...claimedIntent({ requiredPosition: 10n }), attemptCount: 10 } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.port.run.mockImplementationOnce(async () => {
      await gate;
      return f.applied(10n);
    });
    const running = f.dispatch.pass();
    const queued = f.dispatch.pass();
    try {
      await f.runner.runOnce();
      expect(f.store.deferrals).toHaveLength(1);
      expect(f.store.deferrals[0].error?.reason).toBe("projection-group-lease-busy");
      expect([f.store.failures, f.store.completions]).toEqual([[], []]);
    } finally {
      release();
      await Promise.allSettled([running, queued]);
    }
    expect(f.port.run).toHaveBeenCalledTimes(2);
  });
  it("reports an uncertain drain while an abandoned read or publication can still land", async () => {
    const stalled = new Promise<never>(() => {});
    for (const phase of ["read", "publication"] as const) {
      const f = selectedProjection();
      let begin!: () => void;
      const entered = new Promise<void>((resolve) => {
        begin = resolve;
      });
      if (phase === "read") {
        const group = f.group as { refreshStatus: typeof f.group.refreshStatus };
        group.refreshStatus = () => {
          begin();
          return stalled;
        };
      } else
        f.publish.mockImplementation(() => {
          begin();
          return stalled;
        });
      const pass = f.dispatch.pass();
      await entered;
      expect(await f.dispatch.stop()).toBe(false);
      await expect(pass).rejects.toThrow("handback");
    }
    const quiet = selectedProjection();
    await quiet.dispatch.pass();
    expect(await quiet.dispatch.stop()).toBe(true);
  });
  it("releases a cancelled queued caller at once and never runs its pass", async () => {
    const f = selectedProjection();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.port.run.mockImplementationOnce(async () => {
      await gate;
      return f.applied(10n);
    });
    const running = f.dispatch.pass();
    const cancel = new AbortController();
    const queued = f.dispatch.pass({ signal: cancel.signal });
    cancel.abort();
    await expect(queued).rejects.toThrow("unavailable");
    release();
    await running;
    expect(await f.dispatch.stop()).toBe(true);
    expect(f.port.run).toHaveBeenCalledTimes(1);
  });
  it("bounds a stalled durable readback by the pass limit without a receipt", async () => {
    vi.useFakeTimers();
    try {
      const g = selectedProjection();
      const gGroup = g.group as { refreshStatus: typeof g.group.refreshStatus };
      g.port.run.mockImplementation(async () => {
        const reply = g.applied(10n);
        gGroup.refreshStatus = () => new Promise<never>(() => {});
        return reply;
      });
      const result = g.runner.runOnce();
      await vi.advanceTimersByTimeAsync(166_000);
      await result;
      expect(g.store.failures).toHaveLength(1);
      expect([g.store.completions, g.store.readiness]).toEqual([[], []]);
      expect(g.publish).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(["readiness", "completion"] as const)(
    "abandons a wake whose %s write outlives the deadline and never renews past it",
    async (phase) => {
      vi.useFakeTimers();
      try {
        const f = selectedProjection();
        const stalled = () => new Promise<never>(() => {});
        if (phase === "readiness") f.store.store.recordCheckpointReady = stalled;
        else f.store.store.completeProjectionWakeIntent = stalled;
        const ends: number[] = [];
        const renew = f.store.store.renewProjectionWakeIntent;
        f.store.store.renewProjectionWakeIntent = (input) => {
          ends.push(Date.now() + input.claimTtlMs);
          return renew(input);
        };
        const startedAt = Date.now();
        const result = f.runner.runOnce();
        await vi.advanceTimersByTimeAsync(331_000);
        await result;
        const renewed = f.store.renewals.length;
        expect(renewed).toBeGreaterThan(300);
        // The claim is renewed right up to, and never past, the delegated deadline.
        expect(Math.max(...ends)).toBe(startedAt + 330_000);
        expect(f.lost).toHaveBeenCalledOnce();
        expect([f.store.completions, f.store.failures, f.store.deferrals]).toEqual([[], [], []]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.store.renewals).toHaveLength(renewed);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(330_000);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.each([
    ["readiness", "recordCheckpointReady"],
    ["completion", "completeProjectionWakeIntent"],
    ["deferral", "deferProjectionWakeIntent"],
    ["failure", "failProjectionWakeIntent"],
  ] as const)("keeps the drain uncertain while a delegated %s write is held", async (phase, method) => {
    const f = selectedProjection();
    if (phase === "deferral") f.port.run.mockResolvedValue({ kind: "contended" });
    if (phase === "failure") f.port.run.mockRejectedValue(new Error("host unavailable"));
    let begin!: () => void;
    const entered = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let settle!: () => void;
    const held = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const store = f.store.store as unknown as Record<string, (input: unknown) => Promise<unknown>>;
    const original = store[method].bind(store);
    store[method] = async (input) => {
      begin();
      await held;
      return original(input);
    };
    const run = f.runner.runOnce();
    await entered;
    expect(await f.dispatch.stop()).toBe(false);
    settle();
    await run;
    expect(await f.dispatch.stop()).toBe(true);
  });
  it("keeps the drain uncertain while a delegated claim renewal is held", async () => {
    vi.useFakeTimers();
    try {
      const f = selectedProjection();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.port.run.mockImplementationOnce(async () => {
        await gate;
        return f.applied(10n);
      });
      let settle!: () => void;
      const held = new Promise<void>((resolve) => {
        settle = resolve;
      });
      let renewing = 0;
      const renew = f.store.store.renewProjectionWakeIntent;
      f.store.store.renewProjectionWakeIntent = async (input) => {
        renewing++;
        await held;
        return renew(input);
      };
      const run = f.runner.runOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(renewing).toBe(1);
      release();
      await run;
      expect(f.store.completions).toHaveLength(1);
      // The pass finished, but the renewal it started can still land.
      expect(await f.dispatch.stop()).toBe(false);
      settle();
      await vi.advanceTimersByTimeAsync(0);
      expect(await f.dispatch.stop()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("stops the pump while its readiness write is still held", async () => {
    const f = selectedProjection();
    let begin!: () => void;
    const entered = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let settle!: () => void;
    const held = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const record = f.store.store.recordCheckpointReady;
    f.store.store.recordCheckpointReady = async (input) => {
      begin();
      await held;
      return record(input);
    };
    const pump = startProjectionDispatchPump({
      dispatch: f.dispatch,
      workSignalStore: f.store.store,
      pollIntervalMs: 60000,
      onFailure: vi.fn(),
    });
    await entered;
    // The held write can still land after a handback reset, so the drain is uncertain.
    expect(await pump.stop()).toBe(false);
    await expect(f.dispatch.track(async () => true)).rejects.toThrow("handback");
    settle();
    await vi.waitFor(() => expect(f.store.readiness).toHaveLength(1));
    expect(await f.dispatch.stop()).toBe(true);
  });
  it("defers contention without charging or publishing", async () => {
    const f = selectedProjection();
    f.port.run.mockResolvedValue({ kind: "contended" });
    await f.runner.runOnce();
    expect(f.store.deferrals).toHaveLength(1);
    expect(f.store.failures).toHaveLength(0);
    expect(f.projection.subscriptionRefreshCount()).toBe(2);
    expect(f.publish).not.toHaveBeenCalled();
  });
  it.each([
    "host",
    "build",
    "binding",
    "invalid",
    "owner",
    "generation",
    "missing revision",
    "marker",
    "fence",
    "source",
    "replay",
    "processed",
  ])("fails closed on %s", async (fault) => {
    const f = selectedProjection({
      intent: {
        ...claimedIntent({ requiredPosition: 10n }),
        sourceContextName: fault === "source" ? "other" : "checkout",
      },
    });
    if (fault === "host") f.port.attest.mockRejectedValue(new Error("private data"));
    // A restarted host with another build or database binding is refused before any read.
    if (fault === "build") f.port.attest.mockResolvedValue(f.fingerprint.replace("build=test ", "build=other "));
    if (fault === "binding")
      f.port.attest.mockResolvedValue(
        f.fingerprint.replace("control=control.control.control", "control=other.control.control"),
      );
    if (fault === "missing revision") f.state.revision = 0;
    if (fault === "fence") f.publish.mockResolvedValue(false);
    f.port.run.mockImplementation(async () => {
      const reply = f.applied(10n);
      if (fault === "generation") f.state.generation = "2";
      if (fault === "marker") f.state.marker = 9n;
      if (fault === "owner") f.state.owner = "other";
      // A restarted dispatcher has no local high-water; the durable writer fence still applies.
      if (fault === "replay") {
        f.state.token = reply.fencingToken - 1n;
        f.state.owner = "old";
        f.state.position = f.state.marker = 9n;
        f.projection.setPosition(9n);
        return { ...reply, checkpoint: 9n, processed: 0, fencingToken: f.state.token };
      }
      if (fault === "processed") return { ...reply, processed: 2 };
      return fault === "invalid" ? { ...reply, checkpoint: 11n } : reply;
    });
    await f.runner.runOnce();
    expect(f.store.failures).toHaveLength(1);
    expect(f.store.failures[0].error?.message).toBe("Projection host pass not confirmed.");
    expect(f.store.completions).toEqual([]);
    expect(f.store.readiness).toEqual([]);
    expect([f.projection.runCount(), f.projection.resetCount()]).toEqual([0, 0]);
    if (["host", "build", "binding"].includes(fault)) {
      // Refused before any durable read or host run.
      expect(f.port.run).not.toHaveBeenCalled();
      expect(f.projection.subscriptionRefreshCount()).toBe(0);
    } else if (!["missing revision", "source"].includes(fault))
      expect(f.port.run).toHaveBeenCalledWith(f.fingerprint, expect.any(AbortSignal));
  });
  it("accepts a pass that stops partway through a cascade only within the bound group's budget", async () => {
    const f = selectedProjection({ cascade: 500 });
    // The event at 10 cascades: four refreshes commit, the checkpoint stays at 9.
    f.port.run.mockImplementation(async () => ({ ...f.applied(9n), processed: 4 }));
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied", processed: 4 });
    f.port.run.mockImplementation(async () => ({ ...f.applied(9n), processed: 500 }));
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied", processed: 500 });
    // One event before the cascading one, plus a full chunk.
    f.port.run.mockImplementation(async () => ({ ...f.applied(10n), processed: 501 }));
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied", processed: 501 });
    expect(f.publish).toHaveBeenCalledTimes(3);
    f.port.run.mockImplementation(async () => ({ ...f.applied(10n), processed: 501 }));
    await expect(f.dispatch.pass({ requiredPosition: 11n })).rejects.toThrow("handback");
    expect(f.publish).toHaveBeenCalledTimes(3);
    // A group without a budget accepts no refreshes beyond its events.
    const flat = selectedProjection();
    flat.port.run.mockImplementation(async () => ({ ...flat.applied(9n), processed: 1 }));
    await expect(flat.dispatch.pass()).rejects.toThrow("handback");
    expect(flat.publish).not.toHaveBeenCalled();
  });
  it("binds the cascade budget to the live group's chunk size", () => {
    const cascading = selectedProjection({ cascade: 500 });
    const flat = selectedProjection();
    for (const [f, budget] of [
      [cascading, undefined],
      [cascading, 499],
      [flat, 500],
      [cascading, 0],
      [cascading, 1.5],
    ] as const)
      expect(() =>
        createProjectionDispatch({
          binding: { ...f.binding, cascadeBudget: budget },
          projectionGroups: [f.group],
          port: f.port,
          publish: f.publish,
          host: f.host,
        }),
      ).toThrow("handback");
  });
  it("refuses a poll pass against a host attesting another binding before any read", async () => {
    const f = selectedProjection();
    f.port.attest.mockResolvedValue(f.fingerprint.replace("@db.internal:5432", "@db.restored:5432"));
    await expect(f.dispatch.pass()).rejects.toThrow("handback");
    expect(f.port.run).not.toHaveBeenCalled();
    expect(f.projection.subscriptionRefreshCount()).toBe(0);
  });
  it.each([false, true])("backs off after no progress or partial progress at the pass limit (%s)", async (progress) => {
    const f = selectedProjection({ intent: claimedIntent(), maxRuns: 2 });
    f.port.run.mockImplementation(async () => f.applied(f.state.position + (progress ? 1n : 0n)));
    await f.runner.runOnce();
    expect(f.port.run).toHaveBeenCalledTimes(progress ? 2 : 1);
    expect(f.store.failures[0].error?.reason).toBe(progress ? "checkpoint-progressing" : "checkpoint-not-ready");
    expect(f.store.failures[0].madeProgress).toBe(progress);
    expect(f.store.completions).toEqual([]);
  });
  it.each(["attestation", "pass", "publication"])(
    "renews through %s and discards the result on loss",
    async (phase) => {
      vi.useFakeTimers();
      try {
        const f = selectedProjection({ renew: false });
        const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 1100));
        if (phase === "attestation")
          f.port.attest.mockImplementation(async () => {
            await delay();
            return f.fingerprint;
          });
        if (phase === "pass")
          f.port.run.mockImplementation(async () => {
            await delay();
            return f.applied(10n);
          });
        if (phase === "publication")
          f.publish.mockImplementation(async () => {
            await delay();
            return true;
          });
        const result = f.runner.runOnce();
        await vi.advanceTimersByTimeAsync(1200);
        await result;
        expect(f.lost).toHaveBeenCalledOnce();
        expect(f.store.renewals).toHaveLength(1);
        expect([...f.store.readiness, ...f.store.completions, ...f.store.failures]).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("preserves byte-identical incumbent wake output when dispatch is absent", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      async function trace(opts: { dispatches?: readonly ProjectionDispatch[] }) {
        const { group } = checkoutProjection({ position: 9n, headPosition: 10n });
        const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 10n })]);
        const leases = recordingControlPlane();
        const [lane] = createProjectionWakeSchedulerRunners({
          workerId: "worker-a",
          projectionGroups: [group],
          controlPlane: leases.controlPlane,
          workSignalStore: store.store,
          ...opts,
        });
        const result = await lane.runOnce();
        expect(store.completions).toHaveLength(1);
        return JSON.stringify(
          [result, store, leases.acquiredLeaseNames, leases.released, vi.getTimerCount()],
          (_, value: unknown) => (typeof value === "bigint" ? String(value) : value),
        );
      }
      const ordinary = await trace({});
      expect(await trace({ dispatches: undefined })).toBe(ordinary);
      expect(await trace({ dispatches: [] })).toBe(ordinary);
      // Serialized by this fixture against the unmodified 7db2ead3 scheduler.
      expect(createHash("sha256").update(ordinary).digest("hex")).toBe(
        "2cc7732008c4c31a42f6f49aefa8170d3eb7d0c0a4aa94c87ea385875aba84ff",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("projection wake scheduler", () => {
  it.each(["api-wait", "relay", "reconciliation", "operator"] as const)(
    "idle-tail-wake-safety: %s settles idle checkpoints inside the leased run",
    async (origin) => {
      const contexts: Array<ProjectionRunContext | undefined> = [];
      const projection = checkoutProjection({
        position: 9n,
        headPosition: 10n,
        onRunContext: (context) => contexts.push(context),
      });
      const store = recordingSchedulerStore([{ ...claimedIntent({ requiredPosition: 10n }), origin }]);
      const [runner] = createProjectionWakeSchedulerRunners({
        workerId: "worker-a",
        controlPlane: recordingControlPlane().controlPlane,
        workSignalStore: store.store,
        projectionGroups: [projection.group],
        lanes: [{ lane: "hot", runnerCount: 1 }],
      });

      await runner.runOnce();

      expect(contexts).toHaveLength(1);
      expect(contexts[0]).toMatchObject({ settleIdleCheckpoints: true, fencingToken: "1" });
      expect(contexts[0]?.throwIfLeaseLost).toBeTypeOf("function");
      expect(store.completions).toHaveLength(1);
    },
  );

  it("idle-tail-wake-safety: a failed idle checkpoint save cannot publish readiness or completion", async () => {
    const projection = checkoutProjection({
      position: 9n,
      headPosition: 10n,
      onRun: (context) => {
        if (context?.settleIdleCheckpoints) throw new Error("idle checkpoint save failed");
      },
    });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 10n })]);
    const [runner] = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: recordingControlPlane().controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
    });

    await runner.runOnce();

    expect(store.completions).toEqual([]);
    expect(store.readiness).toEqual([]);
    expect(store.failures).toHaveLength(1);
    expect(store.failures[0].error).toMatchObject({ message: "idle checkpoint save failed" });
  });

  it("nudges a 60s-poll wake loop when a matching wake-intent notification arrives", async () => {
    const calls: string[] = [];
    const waiter = controllableWorkSignalWaiter();
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: loopControlPlane(),
      runners: [
        {
          name: "wake-claim-runner",
          kind: "job",
          runOnce: async () => {
            calls.push("wake-claim-runner");
            return { processed: 0, lastGlobalPosition: "0" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 60_000,
    });
    const dispatcher = startProjectionWakePushDispatcher({
      waiter: waiter.waiter,
      nudge: () => loop.nudge(),
      waitTimeoutMs: 60_000,
      targetContextNames: ["checkout"],
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1);
      });
      waiter.notify(
        wakeIntentNotification({
          targetContextName: "checkout",
          projectionName: "checkout-session-pages",
          checkpointKey: "checkout-session-pages:checkout:v1",
        }),
      );
      await vi.waitFor(
        () => {
          expect(calls).toHaveLength(2);
        },
        { timeout: 250 },
      );
    } finally {
      await dispatcher.stop();
      await loop.stop();
    }
  });

  it("does not nudge on listener-unavailable results and leaves poll as the backstop", async () => {
    const calls: string[] = [];
    const waitResults: WorkSignalWaitResult[] = [];
    let nudgeCount = 0;
    const waiter = scriptedWorkSignalWaiter(["listener-unavailable"]);
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: loopControlPlane(),
      runners: [
        {
          name: "wake-claim-runner",
          kind: "job",
          runOnce: async () => {
            calls.push("wake-claim-runner");
            return { processed: 0, lastGlobalPosition: "0" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 50,
    });
    const dispatcher = startProjectionWakePushDispatcher({
      waiter,
      nudge: () => {
        nudgeCount += 1;
        loop.nudge();
      },
      waitTimeoutMs: 100,
      targetContextNames: ["checkout"],
      observer: {
        waitEnded: (event) => waitResults.push(event.result),
      },
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(waitResults).toContain("listener-unavailable");
      });
      expect(nudgeCount).toBe(0);
      await vi.waitFor(
        () => {
          expect(calls.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 500 },
      );
    } finally {
      await dispatcher.stop();
      await loop.stop();
    }
  });

  it("claims lane-filtered intents for hosted targets and completes after a durable checkpoint advance", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n });
    const store = recordingSchedulerStore([
      claimedIntent({ requiredPosition: 102n, priorityLane: "hot", attemptCount: 1 }),
    ]);
    const controlPlane = recordingControlPlane();
    const completed: ProjectionWakeIntentCompletedEvent[] = [];
    const claimed: ProjectionWakeIntentLifecycleEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      observer: {
        wakeIntentClaimed: (event) => claimed.push(event),
        wakeIntentCompleted: (event) => completed.push(event),
      },
      now: () => NOW,
    });

    expect(runners).toHaveLength(1);
    expect(runners[0].name).toBe("projection-wake-scheduler.hot.lane-1");

    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 1, state: "running" });
    expect(store.claims[0]).toMatchObject({
      claimOwnerId: "worker-a:projection-wake-scheduler.hot.lane-1",
      maxAttempts: 10,
      priorityLanes: ["hot"],
      targetContextNames: ["checkout"],
    });
    expect(projection.runCount()).toBe(1);
    expect(controlPlane.acquiredLeaseNames).toEqual(["projection-group:checkout.checkout-session-pages"]);
    expect(controlPlane.released).toBe(1);
    expect(store.readiness[0]).toMatchObject({
      checkpointKey: "checkout-session-pages:checkout:v1",
      sourceContextName: "checkout",
      targetContextName: "checkout",
      projectionName: "checkout-session-pages",
      readyPosition: 120n,
      correlationId: "corr_1",
    });
    expect(store.completions).toHaveLength(1);
    expect(store.failures).toHaveLength(0);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ queueAgeMs: 5_000, priorityLane: "hot" });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      outcome: "ran",
      checkpointPosition: "120",
      requeued: false,
      processingDurationMs: 0,
    });
  });

  it("passes transaction timeouts into wake projection runs", async () => {
    const runIdleTimeouts: Array<number | undefined> = [];
    const runStatementTimeouts: Array<number | undefined> = [];
    const projection = checkoutProjection({
      position: 90n,
      headPosition: 120n,
      onRunContext: (context) => {
        runIdleTimeouts.push(context?.idleInTransactionSessionTimeoutMs);
        runStatementTimeouts.push(context?.statementTimeoutMs);
      },
    });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n, priorityLane: "hot" })]);
    const controlPlane = recordingControlPlane();

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      statementTimeoutMs: 12_345,
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 1 });
    expect(runIdleTimeouts).toEqual([DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS]);
    expect(runStatementTimeouts).toEqual([12_345]);
  });

  it("renews the wake intent claim while a projection drain is still running", async () => {
    vi.useFakeTimers();
    let releaseRun!: () => void;
    const runBlocked = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const projection = checkoutProjection({
      position: 90n,
      headPosition: 120n,
      onRun: () => runBlocked,
    });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })]);
    const controlPlane = recordingControlPlane();

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      claimTtlMs: 3_000,
      leaseRenewIntervalMs: 10_000,
      now: () => NOW,
    });

    const runPromise = runners[0].runOnce();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(store.renewals).toHaveLength(1);
    expect(store.renewals[0]).toMatchObject({
      wakeIntentId: "projection-wake-1",
      claimOwnerId: "worker-a:projection-wake-scheduler.hot.lane-1",
      claimFencingToken: 7n,
      claimTtlMs: 3_000,
    });

    releaseRun();
    await expect(runPromise).resolves.toMatchObject({ processed: 1 });
    vi.useRealTimers();
  });

  it("stops the wake run as claim-lost when claim renewal is fenced out", async () => {
    vi.useFakeTimers();
    const projection = checkoutProjection({
      position: 90n,
      headPosition: 120n,
      onRun: async (context) => {
        await new Promise<void>((resolve) =>
          context?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        context?.throwIfLeaseLost?.();
      },
    });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })], { renewResult: false });
    const controlPlane = recordingControlPlane();
    const lost: ProjectionWakeIntentLifecycleEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      claimTtlMs: 3_000,
      observer: { wakeIntentClaimLost: (event) => lost.push(event) },
      now: () => NOW,
    });

    const runPromise = runners[0].runOnce();
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(runPromise).resolves.toMatchObject({ processed: 0 });
    expect(store.renewals).toHaveLength(1);
    expect(store.failures).toHaveLength(0);
    expect(lost).toHaveLength(1);
    vi.useRealTimers();
  });

  it("drains multiple projection batches inside one claim until the required position is reached", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n, stepPerRun: 5n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })]);
    const controlPlane = recordingControlPlane();
    const completed: ProjectionWakeIntentCompletedEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      observer: { wakeIntentCompleted: (event) => completed.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 1 });
    expect(projection.runCount()).toBe(3);
    expect(projection.subscriptionRefreshCount()).toBe(1);
    expect(controlPlane.acquiredLeaseNames).toHaveLength(1);
    expect(completed[0]).toMatchObject({ outcome: "ran", checkpointPosition: "105" });
  });

  it("window A: completes from the claimed durable checkpoint after an older refresh overwrites shared status", async () => {
    const projection = checkoutProjection({ position: 0n, headPosition: 4n });
    const subscription = projection.group.subscriptionRunners[0];
    let durablePosition = 0n;
    let sharedPosition = 0n;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refreshStatus = vi.fn(async () => {
      const checkpoint = durablePosition;
      if (refreshStatus.mock.calls.length === 2) await refreshGate;
      sharedPosition = checkpoint;
      return subscriptionStatus(checkpoint, 0);
    });
    vi.spyOn(subscription, "refreshStatus").mockImplementation(refreshStatus);
    vi.spyOn(subscription, "getStatus").mockImplementation(() => subscriptionStatus(sharedPosition, 0));
    vi.spyOn(subscription, "runOnce").mockImplementation(async () => {
      const olderRefresh = subscription.refreshStatus();
      durablePosition = 4n;
      sharedPosition = 4n;
      releaseRefresh();
      await olderRefresh;
      expect(sharedPosition).toBe(0n);
      return { processed: 0, lastGlobalPosition: "4" as never, state: "caught-up" };
    });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 4n })]);
    const completed: ProjectionWakeIntentCompletedEvent[] = [];
    const [runner] = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: recordingControlPlane().controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      observer: { wakeIntentCompleted: (event) => completed.push(event) },
      now: () => NOW,
    });

    await runner.runOnce();

    expect(store.failures).toEqual([]);
    expect(store.deferrals).toEqual([]);
    expect(store.completions).toHaveLength(1);
    expect(store.readiness).toMatchObject([{ readyPosition: 4n, checkpointKey: subscription.checkpointKey }]);
    expect(completed).toMatchObject([{ outcome: "ran", checkpointPosition: "4" }]);
    expect(refreshStatus).toHaveBeenCalledTimes(3);
  });

  it("does not certify a behind claimed subscription from another subscription's higher group position", async () => {
    const projection = checkoutProjection({ position: 0n, headPosition: 0n, blockedStreamCount: 1 });
    const claimed = projection.group.subscriptionRunners[0];
    const unrelated: ContextSubscriptionRunner = {
      ...claimed,
      checkpointKey: "checkout-session-pages:catalog:v1",
      sourceContextName: "catalog",
      subscriptionName: "checkout.checkout-session-pages.catalog",
      runOnce: async () => ({ processed: 0, lastGlobalPosition: "9" as never, state: "caught-up" }),
      getStatus: () => ({ ...subscriptionStatus(9n, 0), checkpointKey: "checkout-session-pages:catalog:v1" }),
      refreshStatus: vi.fn(async () => subscriptionStatus(9n, 0)),
    };
    const group: ContextProjectionGroup = {
      ...projection.group,
      sourceContextNames: ["checkout", "catalog"],
      subscriptionRunners: [claimed, unrelated],
    };
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 4n })]);
    const [runner] = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: recordingControlPlane().controlPlane,
      workSignalStore: store.store,
      projectionGroups: [group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
    });

    await runner.runOnce();

    expect(store.completions).toEqual([]);
    expect(store.readiness).toEqual([]);
    expect(store.deferrals).toEqual([]);
    expect(store.failures).toMatchObject([
      {
        retryAfterMs: 1_000,
        error: { reason: "checkpoint-not-ready", checkpointPosition: "0", requiredPosition: "4" },
      },
    ]);
    expect(unrelated.refreshStatus).not.toHaveBeenCalled();
  });

  it("fails closed when the acquired run's post-run durable checkpoint read fails", async () => {
    const projection = checkoutProjection({ position: 0n, headPosition: 0n });
    const refreshStatus = vi
      .spyOn(projection.group.subscriptionRunners[0], "refreshStatus")
      .mockResolvedValueOnce(subscriptionStatus(0n, 0))
      .mockRejectedValueOnce(new Error("post-run checkpoint read failed"));
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 4n })]);
    const controlPlane = recordingControlPlane();
    const [runner] = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
    });

    await runner.runOnce();

    expect(store.completions).toEqual([]);
    expect(store.readiness).toEqual([]);
    expect(store.deferrals).toEqual([]);
    expect(store.failures).toMatchObject([
      { retryAfterMs: 1_000, error: { reason: "projection-run-failed", message: "post-run checkpoint read failed" } },
    ]);
    expect(controlPlane.released).toBe(1);
    expect(refreshStatus).toHaveBeenCalledTimes(2);
  });

  it("completes already-satisfied intents without running the projection group", async () => {
    const projection = checkoutProjection({ position: 200n, headPosition: 200n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })]);
    const controlPlane = recordingControlPlane();
    const completed: ProjectionWakeIntentCompletedEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "standard", runnerCount: 1 }],
      observer: { wakeIntentCompleted: (event) => completed.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 1 });
    expect(projection.runCount()).toBe(0);
    expect(projection.subscriptionRefreshCount()).toBe(1);
    expect(controlPlane.acquiredLeaseNames).toEqual([]);
    expect(store.completions).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      outcome: "already-satisfied",
      checkpointPosition: "200",
      processingDurationMs: 0,
    });
  });

  it("retries with exponential backoff when the checkpoint makes no progress", async () => {
    const projection = checkoutProjection({ position: 95n, headPosition: 95n, blockedStreamCount: 1 });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n, attemptCount: 3 })]);
    const controlPlane = recordingControlPlane();
    const notReady: ProjectionWakeIntentRetryEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "standard", runnerCount: 1 }],
      retryBackoffBaseMs: 1_000,
      retryBackoffMaxMs: 60_000,
      observer: { wakeIntentNotReady: (event) => notReady.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 0, state: "caught-up" });
    expect(projection.runCount()).toBe(1);
    expect(projection.subscriptionRefreshCount()).toBe(2);
    expect(store.completions).toHaveLength(0);
    expect(store.failures).toHaveLength(1);
    expect(store.failures[0]).toMatchObject({ retryAfterMs: 4_000 });
    expect(store.failures[0].error).toMatchObject({
      reason: "checkpoint-not-ready",
      checkpointPosition: "95",
      requiredPosition: "102",
      blockedStreamCount: 1,
    });
    expect(notReady).toHaveLength(1);
  });

  it("retries quickly without escalation while the checkpoint is progressing toward the target", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n, stepPerRun: 5n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n, attemptCount: 9 })]);
    const controlPlane = recordingControlPlane();
    const notReady: ProjectionWakeIntentRetryEvent[] = [];
    const exhausted: ProjectionWakeIntentLifecycleEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      maxRunsPerClaim: 1,
      deferredRetryMs: 750,
      maxAttempts: 9,
      observer: {
        wakeIntentNotReady: (event) => notReady.push(event),
        wakeIntentAttemptsExhausted: (event) => exhausted.push(event),
      },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 0 });
    expect(projection.runCount()).toBe(1);
    expect(projection.subscriptionRefreshCount()).toBe(2);
    expect(store.failures[0]).toMatchObject({ retryAfterMs: 750, madeProgress: true });
    expect(store.failures[0].error).toMatchObject({
      reason: "checkpoint-progressing",
      checkpointPosition: "95",
      requiredPosition: "102",
    });
    expect(notReady).toHaveLength(1);
    expect(exhausted).toHaveLength(0);
  });

  it("defers with a short retry when the projection group lease is busy", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })]);
    const controlPlane = recordingControlPlane({ acquireLease: () => null });
    const deferred: ProjectionWakeIntentRetryEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      deferredRetryMs: 750,
      observer: { wakeIntentDeferred: (event) => deferred.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 0 });
    expect(projection.runCount()).toBe(0);
    expect(store.failures).toHaveLength(0);
    expect(store.deferrals[0]).toMatchObject({ retryAfterMs: 750 });
    expect(store.deferrals[0].error).toMatchObject({ reason: "projection-group-lease-busy" });
    expect(deferred).toHaveLength(1);
  });

  it("completes after a lease-busy claim when a concurrent runner advanced the checkpoint", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })]);
    const controlPlane = recordingControlPlane({
      acquireLease: () => {
        projection.setPosition(110n);
        return null;
      },
    });
    const completed: ProjectionWakeIntentCompletedEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      observer: { wakeIntentCompleted: (event) => completed.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 1 });
    expect(projection.runCount()).toBe(0);
    expect(store.completions).toHaveLength(1);
    expect(completed[0]).toMatchObject({ outcome: "already-satisfied", checkpointPosition: "110" });
  });

  it("defers wake intents while the projection group has a stale revision pending rebuild", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n, revisionStale: true });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })]);
    const controlPlane = recordingControlPlane();
    const deferred: ProjectionWakeIntentRetryEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      revisionStaleRetryMs: 20_000,
      observer: { wakeIntentDeferred: (event) => deferred.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 0 });
    expect(projection.runCount()).toBe(0);
    expect(projection.resetCount()).toBe(0);
    expect(controlPlane.released).toBe(1);
    expect(store.failures[0]).toMatchObject({ retryAfterMs: 20_000 });
    expect(store.failures[0].error).toMatchObject({ reason: "projection-revision-rebuilding" });
    expect(deferred).toHaveLength(1);
  });

  it("lets the poller rebuild at the park cap despite newer stale-revision wakes", async () => {
    vi.useFakeTimers({ now: NOW });
    let finishRebuild!: () => void;
    const rebuild = new Promise<void>((resolve) => {
      finishRebuild = resolve;
    });
    const projection = checkoutProjection({
      position: 90n,
      headPosition: 120n,
      revisionStale: true,
      onRun: () => rebuild,
    });
    const intents = [102n, 103n].map((requiredPosition) => claimedIntent({ requiredPosition }));
    const store = recordingSchedulerStore(intents);
    const { controlPlane } = sharedFleetControlPlane();
    const rebuilt = vi.fn();
    const pollRunner = createProjectionGroupWorkerRunner(projection.group, {
      onCheckpointsReset: async () => rebuilt(),
    });
    const poller = createWorkerRunnerLoop({
      workerId: "synthetic-revision-poller",
      controlPlane,
      runners: [pollRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1_000,
    });
    const [wakeRunner] = createProjectionWakeSchedulerRunners({
      workerId: "synthetic-revision-wake",
      controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      revisionStaleRetryMs: 20_000,
      maxClaimsPerRun: 1,
      now: () => new Date(),
    });

    try {
      for (const [index, intent] of intents.entries()) {
        if (index > 0) await vi.advanceTimersByTimeAsync(20_000);
        poller.requestProjectionWakeLeaseHandoff(pollRunner.name, intent, intent.expiresAt.getTime());
        if (index === 0) poller.start();
        await wakeRunner.runOnce();
      }
      expect(store.failures.map(({ error }) => error?.reason)).toEqual([
        "projection-revision-rebuilding",
        "projection-revision-rebuilding",
      ]);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(projection.resetCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(rebuilt).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(25_000);
      poller.requestProjectionWakeLeaseHandoff(
        pollRunner.name,
        { ...intents[1], requiredPosition: 104n },
        intents[1].expiresAt.getTime(),
      );
      await vi.advanceTimersByTimeAsync(5_001);
      finishRebuild();
      await vi.advanceTimersByTimeAsync(1);
      expect(projection.runCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(rebuilt).toHaveBeenCalledTimes(1);
    } finally {
      finishRebuild();
      await poller.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    ["completes the intent when only another independent source of the group waits", true, true, 120n],
    ["fails the intent when its own source is the one that waits", true, false, 90n],
    ["fails the intent when a source before it waits in any other group", undefined, true, 90n],
  ])("%s", async (_, independentSources, applies, reaches) => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n });
    const claimed = projection.group.subscriptionRunners[0]!;
    const wait = createProjectionDependencyWaitError("other-projection has not applied evt_1 yet.", "evt_1");
    const refuse = { ...claimed, runOnce: async () => Promise.reject(wait) };
    const waiting = { ...refuse, checkpointKey: "checkout-session-pages:catalog:v1", sourceContextName: "catalog" };
    const own = applies ? { ...claimed, order: 1 } : { ...refuse, order: 1 };
    const completes = reaches === 120n;
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })]);
    const [runner] = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: recordingControlPlane().controlPlane,
      workSignalStore: store.store,
      projectionGroups: [
        {
          ...projection.group,
          independentSources,
          sourceContextNames: ["catalog", "checkout"],
          subscriptionRunners: [waiting, own],
        },
      ],
      lanes: [{ lane: "hot", runnerCount: 1 }],
    });
    await runner!.runOnce();
    expect(BigInt(claimed.getStatus().lastGlobalPosition)).toBe(reaches);
    expect(store.completions).toHaveLength(completes ? 1 : 0);
    expect(store.failures.map(({ error }) => error)).toMatchObject(
      completes ? [] : [{ reason: "projection-run-failed", message: wait.message }],
    );
  });

  it("fails the intent durably and ends the pass when the projection run fails", async () => {
    const projection = checkoutProjection({
      position: 90n,
      headPosition: 120n,
      runError: new Error("projection handler exploded"),
    });
    const store = recordingSchedulerStore([
      claimedIntent({ requiredPosition: 102n, attemptCount: 1 }),
      claimedIntent({ wakeIntentId: "projection-wake-2", requiredPosition: 103n }),
    ]);
    const controlPlane = recordingControlPlane();
    const failures: Array<ProjectionWakeIntentRetryEvent & { error: unknown }> = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      observer: { wakeIntentRunFailed: (event) => failures.push(event) },
      now: () => NOW,
    });

    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 0 });
    expect(store.claims).toHaveLength(1);
    expect(store.failures[0].error).toMatchObject({
      reason: "projection-run-failed",
      message: "projection handler exploded",
    });
    expect(failures).toHaveLength(1);
    expect(controlPlane.released).toBe(1);
  });

  it("fails unknown projection targets with the unknown-target retry and keeps claiming", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n });
    const store = recordingSchedulerStore([
      claimedIntent({
        wakeIntentId: "projection-wake-unknown",
        targetContextName: "ordering",
        projectionName: "missing-projection",
        checkpointKey: "missing-projection:checkout:v1",
        requiredPosition: 10n,
      }),
      claimedIntent({ requiredPosition: 102n }),
    ]);
    const controlPlane = recordingControlPlane();
    const unknown: ProjectionWakeIntentRetryEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      unknownTargetRetryMs: 15_000,
      observer: { wakeIntentUnknownTarget: (event) => unknown.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 1 });
    expect(unknown).toHaveLength(1);
    expect(store.failures[0]).toMatchObject({ wakeIntentId: "projection-wake-unknown", retryAfterMs: 15_000 });
    expect(store.failures[0].error).toMatchObject({ reason: "unknown-projection-group" });
    expect(store.completions).toHaveLength(1);
  });

  it("fails unknown checkpoint keys inside a hosted projection group", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n });
    const store = recordingSchedulerStore([
      claimedIntent({ checkpointKey: "checkout-session-pages:identity:v2", requiredPosition: 10n }),
    ]);
    const controlPlane = recordingControlPlane();

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      now: () => NOW,
    });
    await runners[0].runOnce();

    expect(store.failures[0].error).toMatchObject({ reason: "unknown-checkpoint-key" });
    expect(projection.runCount()).toBe(0);
  });

  it("bounds each pass to maxClaimsPerRun", async () => {
    const projection = checkoutProjection({ position: 200n, headPosition: 200n });
    const store = recordingSchedulerStore([
      claimedIntent({ wakeIntentId: "projection-wake-a", requiredPosition: 10n }),
      claimedIntent({ wakeIntentId: "projection-wake-b", requiredPosition: 11n }),
      claimedIntent({ wakeIntentId: "projection-wake-c", requiredPosition: 12n }),
    ]);
    const controlPlane = recordingControlPlane();

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      maxClaimsPerRun: 2,
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 2 });
    expect(store.claims).toHaveLength(2);
  });

  it("stops claiming when the pass is aborted", async () => {
    const projection = checkoutProjection({ position: 200n, headPosition: 200n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 10n })]);
    const controlPlane = recordingControlPlane();

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      now: () => NOW,
    });
    const result = await runners[0].runOnce({ signal: AbortSignal.abort() } as ProjectionRunContext);

    expect(result).toMatchObject({ processed: 0, state: "caught-up" });
    expect(store.claims).toHaveLength(0);
  });

  it("emits attempts-exhausted once when the configured attempt budget is reached without progress", async () => {
    const projection = checkoutProjection({ position: 95n, headPosition: 95n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n, attemptCount: 5 })]);
    const controlPlane = recordingControlPlane();
    const exhausted: ProjectionWakeIntentLifecycleEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "standard", runnerCount: 1 }],
      maxAttempts: 5,
      observer: { wakeIntentAttemptsExhausted: (event) => exhausted.push(event) },
      now: () => NOW,
    });
    await runners[0].runOnce();

    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toMatchObject({ attemptCount: 5 });
  });

  it("does not re-emit attempts-exhausted past the attempt budget", async () => {
    const projection = checkoutProjection({ position: 95n, headPosition: 95n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n, attemptCount: 6 })]);
    const controlPlane = recordingControlPlane();
    const exhausted: ProjectionWakeIntentLifecycleEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "standard", runnerCount: 1 }],
      maxAttempts: 5,
      observer: { wakeIntentAttemptsExhausted: (event) => exhausted.push(event) },
      now: () => NOW,
    });
    await runners[0].runOnce();

    expect(exhausted).toHaveLength(0);
  });

  it("reports requeued completions when newer work arrived during the run", async () => {
    const projection = checkoutProjection({ position: 200n, headPosition: 200n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })], {
      completeResult: "requeued",
    });
    const controlPlane = recordingControlPlane();
    const completed: ProjectionWakeIntentCompletedEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      observer: { wakeIntentCompleted: (event) => completed.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 1 });
    expect(completed[0]).toMatchObject({ outcome: "already-satisfied", requeued: true });
  });

  it("reports a lost claim when completion is fenced out", async () => {
    const projection = checkoutProjection({ position: 200n, headPosition: 200n });
    const store = recordingSchedulerStore([claimedIntent({ requiredPosition: 102n })], {
      completeResult: "lost",
    });
    const controlPlane = recordingControlPlane();
    const lost: ProjectionWakeIntentLifecycleEvent[] = [];

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      observer: { wakeIntentClaimLost: (event) => lost.push(event) },
      now: () => NOW,
    });
    const result = await runners[0].runOnce();

    expect(result).toMatchObject({ processed: 0 });
    expect(lost).toHaveLength(1);
    expect(store.readiness).toHaveLength(1);
  });

  it("propagates work-signal store claim failures so the worker loop applies failure backoff", async () => {
    const projection = checkoutProjection({ position: 90n, headPosition: 120n });
    const controlPlane = recordingControlPlane();
    const store: Parameters<typeof createProjectionWakeSchedulerRunners>[0]["workSignalStore"] = {
      claimNextProjectionWakeIntent: async () => {
        throw new Error("work-signal store unavailable");
      },
      renewProjectionWakeIntent: async () => {
        throw new Error("not used");
      },
      completeProjectionWakeIntent: async () => {
        throw new Error("not used");
      },
      deferProjectionWakeIntent: async () => {
        throw new Error("not used");
      },
      failProjectionWakeIntent: async () => {
        throw new Error("not used");
      },
      recordCheckpointReady: async () => {
        throw new Error("not used");
      },
    };

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store,
      projectionGroups: [projection.group],
      lanes: [{ lane: "hot", runnerCount: 1 }],
      now: () => NOW,
    });

    await expect(runners[0].runOnce()).rejects.toThrow("work-signal store unavailable");
    expect(projection.runCount()).toBe(0);
    expect(controlPlane.acquiredLeaseNames).toEqual([]);
  });

  it("creates lane runner instances per configured count and skips empty lanes", () => {
    const projection = checkoutProjection({ position: 0n, headPosition: 0n });
    const store = recordingSchedulerStore([]);
    const controlPlane = recordingControlPlane();

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [
        { lane: "hot", runnerCount: 2 },
        { lane: "standard", runnerCount: 1 },
        { lane: "bulk", runnerCount: 0 },
      ],
    });

    expect(runners.map((runner) => runner.name)).toEqual([
      "projection-wake-scheduler.hot.lane-1",
      "projection-wake-scheduler.hot.lane-2",
      "projection-wake-scheduler.standard.lane-1",
    ]);
  });

  it("marks only hot-lane runners as reserved-capacity runners", () => {
    const projection = checkoutProjection({ position: 0n, headPosition: 0n });
    const store = recordingSchedulerStore([]);
    const controlPlane = recordingControlPlane();

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [projection.group],
      lanes: [
        { lane: "hot", runnerCount: 1 },
        { lane: "standard", runnerCount: 1 },
        { lane: "bulk", runnerCount: 1 },
      ],
    });

    expect(runners.map((runner) => ({ name: runner.name, reserved: runner.reservedCapacity === true }))).toEqual([
      { name: "projection-wake-scheduler.hot.lane-1", reserved: true },
      { name: "projection-wake-scheduler.standard.lane-1", reserved: false },
      { name: "projection-wake-scheduler.bulk.lane-1", reserved: false },
    ]);
  });

  it("completes hot-lane intents in the reserved slot while bulk passes occupy the shared wake capacity", async () => {
    const projection = checkoutProjection({ position: 200n, headPosition: 200n });
    const completed: ProjectionWakeIntentCompletedEvent[] = [];
    let releaseBulkClaims: (() => void) | null = null;
    const bulkClaimsBlocked = new Promise<void>((resolve) => {
      releaseBulkClaims = resolve;
    });
    const hotQueue = [claimedIntent({ requiredPosition: 102n, priorityLane: "hot" })];
    const store: Parameters<typeof createProjectionWakeSchedulerRunners>[0]["workSignalStore"] = {
      claimNextProjectionWakeIntent: async (input) => {
        if (input.priorityLanes?.includes("bulk")) {
          // A bulk pass wedges mid-claim for the whole test window, holding
          // its wake-loop slot exactly like a long backlog drain would.
          await bulkClaimsBlocked;
          return null;
        }
        return hotQueue.shift() ?? null;
      },
      renewProjectionWakeIntent: async () => true,
      completeProjectionWakeIntent: async () => "completed",
      deferProjectionWakeIntent: async () => true,
      failProjectionWakeIntent: async () => true,
      recordCheckpointReady: async () => ({}) as never,
    };
    const schedulerControlPlane = recordingControlPlane();
    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: schedulerControlPlane.controlPlane,
      workSignalStore: store,
      projectionGroups: [projection.group],
      lanes: [
        { lane: "bulk", runnerCount: 2 },
        { lane: "hot", runnerCount: 1 },
      ],
      observer: { wakeIntentCompleted: (event) => completed.push(event) },
      now: () => NOW,
    });
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: loopControlPlane(),
      runners,
      maxConcurrentRunners: 2,
      reservedRunnerSlots: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(completed).toHaveLength(1);
      });
    } finally {
      (releaseBulkClaims as (() => void) | null)?.();
      await loop.stop();
    }

    expect(completed[0]).toMatchObject({ priorityLane: "hot", outcome: "already-satisfied" });
    expect(loop.status()).toMatchObject({ reservedRunnerSlots: 1 });
  });

  it("returns no runners when the worker hosts no projection groups", () => {
    const store = recordingSchedulerStore([]);
    const controlPlane = recordingControlPlane();

    const runners = createProjectionWakeSchedulerRunners({
      workerId: "worker-a",
      controlPlane: controlPlane.controlPlane,
      workSignalStore: store.store,
      projectionGroups: [],
    });

    expect(runners).toHaveLength(0);
  });

  it("scopes each lane lease to the worker's hosted-context cohort so heterogeneous fleets do not collide", () => {
    const checkout = projectionGroupFor({ targetContextName: "checkout", position: 0n, headPosition: 0n });
    const ordering = projectionGroupFor({ targetContextName: "ordering", position: 0n, headPosition: 0n });
    const build = (groups: readonly ContextProjectionGroup[]) =>
      createProjectionWakeSchedulerRunners({
        workerId: "worker",
        controlPlane: recordingControlPlane().controlPlane,
        workSignalStore: recordingSchedulerStore([]).store,
        projectionGroups: groups,
        lanes: [{ lane: "hot", runnerCount: 1 }],
      })[0];

    const checkoutHostRunner = build([checkout.group]);
    const orderingHostRunner = build([ordering.group]);
    const checkoutHostReplica = build([checkout.group]);

    // Stable observability names never change; only the single-flight lease
    // identity carries the cohort so it never starves a context it cannot claim.
    expect(checkoutHostRunner.name).toBe("projection-wake-scheduler.hot.lane-1");
    expect(orderingHostRunner.name).toBe("projection-wake-scheduler.hot.lane-1");
    expect(checkoutHostRunner.leaseName).toContain("projection-wake-scheduler.hot.lane-1@ctx-");
    // Different hosted-context sets => different lease => independent lane.
    expect(checkoutHostRunner.leaseName).not.toBe(orderingHostRunner.leaseName);
    // Identical hosted-context sets => same lease => shared single-flight budget.
    expect(checkoutHostReplica.leaseName).toBe(checkoutHostRunner.leaseName);
  });

  it("does not starve a checkout hot intent when the hot lane is held by a worker that does not host checkout", async () => {
    // Regression for #4643: two workers share one wake store + control plane
    // (mixed DOKS revisions on one control DB). Worker A hosts
    // ONLY ordering and grabs the hot lane first; worker B hosts checkout. The
    // single queued checkout hot intent must still be claimed and completed by
    // worker B even while worker A owns a hot-lane lease. Before the cohort-
    // scoped lease fix, A's platform-wide `hot.lane-1` lease locked B out and
    // the checkout intent starved at attempt 0 forever.
    const fleetControlPlane = sharedFleetControlPlane();
    const store = sharedFleetWakeStore([
      queuedIntent({
        wakeIntentId: "wake-checkout-hot",
        targetContextName: "checkout",
        projectionName: "checkout-session-pages",
        checkpointKey: "checkout-session-pages:checkout:v1",
        priorityLane: "hot",
        requiredPosition: 12n,
      }),
    ]);

    // Worker A hosts ONLY ordering (its claim filter can never match checkout).
    const orderingHost = projectionGroupFor({ targetContextName: "ordering", position: 50n, headPosition: 50n });
    // Worker B hosts checkout, already past the required position (ready).
    const checkoutHost = projectionGroupFor({ targetContextName: "checkout", position: 50n, headPosition: 50n });

    const loopA = wakeLoopFor("worker-a", fleetControlPlane, store, [orderingHost.group]);
    const loopB = wakeLoopFor("worker-b", fleetControlPlane, store, [checkoutHost.group]);

    loopA.start();
    try {
      // Let worker A win a hot-lane lease first, exactly as it would in prod.
      await vi.waitFor(() => {
        expect(fleetControlPlane.heldLeaseNames().some((name) => name.includes("hot.lane-1"))).toBe(true);
      });

      loopB.start();
      await vi.waitFor(
        () => {
          expect(store.stateOf("wake-checkout-hot")).toBe("completed");
        },
        { timeout: 2_000 },
      );
    } finally {
      await loopA.stop();
      await loopB.stop();
    }

    // Two distinct hot-lane leases were granted — one per hosted-context cohort.
    const hotLeases = new Set(fleetControlPlane.grantedLeaseNames().filter((name) => name.includes("hot.lane-1")));
    expect(hotLeases.size).toBe(2);
    // Worker B (the checkout host) is the one that claimed and completed it.
    expect(store.claimOwnerHistory("wake-checkout-hot").some((owner) => owner.startsWith("worker-b:"))).toBe(true);
  });
});

describe("work signal cleanup runner", () => {
  it("cleans expired work signals when the scheduled claim succeeds", async () => {
    const cleanupCalls: Array<{ limit?: number }> = [];
    const scheduledClaims: Array<{ runnerName: string; intervalMs: number }> = [];
    const completions: string[] = [];
    const observed: Array<Parameters<NonNullable<ProjectionWakeSchedulerObserver["workSignalCleanupCompleted"]>>[0]> =
      [];

    const runner = createWorkSignalCleanupRunner({
      controlPlane: {
        claimScheduledRunner: async (input: { runnerName: string; intervalMs: number }) => {
          scheduledClaims.push(input);
          return true;
        },
        recordScheduledRunnerCompleted: async (input: { runnerName: string }) => {
          completions.push(input.runnerName);
        },
      } as never,
      workSignalStore: {
        cleanupExpiredWorkSignals: async (input?: { limit?: number }) => {
          cleanupCalls.push({ limit: input?.limit });
          return {
            expiredWakeIntents: 2,
            prunedWakeIntents: 3,
            prunedCheckpointReadiness: 4,
            prunedCheckpointWaiters: 1,
            reclaimedPinnedWakeIntents: 0,
            reclaimedOrphanTransactions: 0,
            remainingPinnedWakeIntents: 0,
          };
        },
      },
      intervalMs: 45_000,
      limit: 250,
      observer: { workSignalCleanupCompleted: (event) => observed.push(event) },
    });

    const result = await runner.runOnce();

    expect(result).toMatchObject({ processed: 10, state: "caught-up" });
    expect(scheduledClaims).toEqual([{ runnerName: "work-signals.cleanup", intervalMs: 45_000 }]);
    expect(cleanupCalls).toEqual([{ limit: 250 }]);
    expect(completions).toEqual(["work-signals.cleanup"]);
    expect(observed).toHaveLength(1);
  });

  it("skips cleanup when the scheduled interval has not elapsed", async () => {
    const runner = createWorkSignalCleanupRunner({
      controlPlane: {
        claimScheduledRunner: async () => false,
        recordScheduledRunnerCompleted: async () => {
          throw new Error("should not record completion without a claim");
        },
      } as never,
      workSignalStore: {
        cleanupExpiredWorkSignals: async () => {
          throw new Error("should not clean without a claim");
        },
      },
    });

    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0, state: "caught-up" });
  });
});

function claimedIntent(
  overrides: Partial<{
    wakeIntentId: string;
    targetContextName: string;
    projectionName: string;
    checkpointKey: string;
    requiredPosition: bigint;
    priorityLane: ProjectionWakeIntentRecord["priorityLane"];
    attemptCount: number;
  }> = {},
): ProjectionWakeIntentRecord {
  const requiredPosition = overrides.requiredPosition ?? 102n;
  return {
    wakeIntentId: overrides.wakeIntentId ?? "projection-wake-1",
    coalescingKey: "projection-wake:checkout:checkout:checkout-session-pages",
    sourceContextName: "checkout",
    targetContextName: overrides.targetContextName ?? "checkout",
    projectionName: overrides.projectionName ?? "checkout-session-pages",
    checkpointKey: overrides.checkpointKey ?? "checkout-session-pages:checkout:v1",
    requiredPosition,
    requiredCursor: `checkout:${requiredPosition}`,
    priorityLane: overrides.priorityLane ?? "hot",
    origin: "relay",
    schemaVersion: 1,
    payloadVersion: 1,
    correlationId: "corr_1",
    metadata: {},
    state: "claimed",
    claimOwnerId: "worker-a:projection-wake-scheduler.hot.lane-1",
    claimFencingToken: 7n,
    claimedRequiredPosition: requiredPosition,
    claimedRequiredCursor: `checkout:${requiredPosition}`,
    claimedUntil: new Date(NOW.getTime() + 120_000),
    nextEligibleAt: CREATED_AT,
    attemptCount: overrides.attemptCount ?? 1,
    lastError: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    expiresAt: new Date(NOW.getTime() + 300_000),
    completedAt: null,
  };
}

function recordingSchedulerStore(
  intents: readonly ProjectionWakeIntentRecord[],
  options: { completeResult?: ProjectionWakeIntentCompletionResult; renewResult?: boolean } = {},
) {
  const queue = [...intents];
  const claims: ClaimProjectionWakeIntentInput[] = [];
  const renewals: RenewProjectionWakeIntentInput[] = [];
  const completions: CompleteProjectionWakeIntentInput[] = [];
  const deferrals: DeferProjectionWakeIntentInput[] = [];
  const failures: FailProjectionWakeIntentInput[] = [];
  const readiness: RecordCheckpointReadyInput[] = [];

  return {
    claims,
    renewals,
    completions,
    deferrals,
    failures,
    readiness,
    store: {
      claimNextProjectionWakeIntent: async (input: ClaimProjectionWakeIntentInput) => {
        claims.push(input);
        return queue.shift() ?? null;
      },
      renewProjectionWakeIntent: async (input: RenewProjectionWakeIntentInput) => {
        renewals.push(input);
        return options.renewResult ?? true;
      },
      completeProjectionWakeIntent: async (input: CompleteProjectionWakeIntentInput) => {
        completions.push(input);
        return options.completeResult ?? "completed";
      },
      deferProjectionWakeIntent: async (input: DeferProjectionWakeIntentInput) => {
        deferrals.push(input);
        return true;
      },
      failProjectionWakeIntent: async (input: FailProjectionWakeIntentInput) => {
        failures.push(input);
        return true;
      },
      recordCheckpointReady: async (input: RecordCheckpointReadyInput) => {
        readiness.push(input);
        return {} as never;
      },
    },
  };
}

function loopControlPlane(): PlatformControlPlane {
  return {
    acquireLease: async (input: { leaseName: string; ownerId: string; ttlMs: number }) => ({
      leaseName: input.leaseName,
      ownerId: input.ownerId,
      fencingToken: "1",
      expiresAt: new Date(NOW.getTime() + input.ttlMs).toISOString(),
    }),
    renewLease: async () => true,
    releaseLease: async () => {},
    recordRunnerStatus: async () => {},
    recordProjectionStatusSnapshot: async () => {},
  } as never;
}

function recordingControlPlane(
  options: {
    acquireLease?: () => Readonly<{
      leaseName: string;
      ownerId: string;
      fencingToken: string;
      expiresAt: string;
    }> | null;
  } = {},
) {
  const acquiredLeaseNames: string[] = [];
  const state = {
    controlPlane: null as unknown as PlatformControlPlane,
    acquiredLeaseNames,
    released: 0,
  };

  state.controlPlane = {
    acquireLease: async (input: { leaseName: string; ownerId: string }) => {
      const lease = options.acquireLease
        ? options.acquireLease()
        : {
            leaseName: input.leaseName,
            ownerId: input.ownerId,
            fencingToken: "1",
            expiresAt: new Date(NOW.getTime() + 30_000).toISOString(),
          };
      if (lease) {
        acquiredLeaseNames.push(input.leaseName);
      }
      return lease;
    },
    renewLease: async () => true,
    releaseLease: async () => {
      state.released += 1;
    },
  } as never;

  return state;
}

function controllableWorkSignalWaiter() {
  let pending: Readonly<{
    input: WaitForPostgresWorkSignalInput;
    resolve: (result: WorkSignalWaitResult) => void;
  }> | null = null;
  let stopped = false;

  const waiter: PostgresWorkSignalWaiter = {
    wait: (input) => {
      if (stopped || input.signal?.aborted) {
        return Promise.resolve("aborted");
      }

      return new Promise<WorkSignalWaitResult>((resolve) => {
        const finish = (result: WorkSignalWaitResult) => {
          input.signal?.removeEventListener("abort", onAbort);
          if (pending?.resolve === resolve) {
            pending = null;
          }
          resolve(result);
        };
        const onAbort = () => finish("aborted");
        pending = { input, resolve: finish };
        input.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    stop: async () => {
      stopped = true;
      pending?.resolve("aborted");
      pending = null;
    },
  };

  return {
    waiter,
    notify: (notification: PostgresWorkSignalNotification) => {
      if (pending?.input.matches(notification)) {
        pending.resolve("notified");
      }
    },
  };
}

function scriptedWorkSignalWaiter(results: readonly WorkSignalWaitResult[]): PostgresWorkSignalWaiter {
  const remaining = [...results];
  let pendingResolve: ((result: WorkSignalWaitResult) => void) | null = null;

  return {
    wait: (input) => {
      if (input.signal?.aborted) {
        return Promise.resolve("aborted");
      }

      const next = remaining.shift();
      if (next) {
        return Promise.resolve(next);
      }

      return new Promise<WorkSignalWaitResult>((resolve) => {
        pendingResolve = resolve;
        input.signal?.addEventListener(
          "abort",
          () => {
            pendingResolve = null;
            resolve("aborted");
          },
          { once: true },
        );
      });
    },
    stop: async () => {
      pendingResolve?.("aborted");
      pendingResolve = null;
    },
  };
}

function wakeIntentNotification(
  payload: Partial<ProjectionWakeIntentWorkSignalPayload> = {},
): PostgresWorkSignalNotification {
  return {
    channel: PROJECTION_WAKE_INTENT_WORK_SIGNAL_CHANNEL,
    envelope: createWorkSignalEnvelope({
      kind: "projection.wake-intent",
      source: "test",
      payload: {
        outcome: "created",
        wakeIntentId: "projection-wake-1",
        sourceContextName: "catalog",
        targetContextName: "checkout",
        projectionName: "checkout-session-pages",
        checkpointKey: "checkout-session-pages:checkout:v1",
        requiredPosition: "12",
        requiredCursor: "catalog:12",
        priorityLane: "hot",
        origin: "relay",
        state: "queued",
        nextEligibleAt: NOW.toISOString(),
        ...payload,
      },
    }),
  };
}

function checkoutProjection(
  input: Readonly<{
    position: bigint;
    headPosition: bigint;
    stepPerRun?: bigint;
    blockedStreamCount?: number;
    runError?: Error;
    revisionStale?: boolean;
    onRunContext?: (context: ProjectionRunContext | undefined) => void;
    onRun?: (context: ProjectionRunContext | undefined) => void | Promise<void>;
  }>,
) {
  let position = input.position;
  let runCount = 0;
  let resetCount = 0;
  let subscriptionRefreshCount = 0;

  const subscriptionRunner: ContextSubscriptionRunner = {
    subscriptionName: "checkout.checkout-session-pages.checkout",
    projectionName: "checkout-session-pages",
    sourceContextName: "checkout",
    targetContextName: "checkout",
    subscriptionVersion: 1,
    checkpointKey: "checkout-session-pages:checkout:v1",
    order: 0,
    runOnce: async (context) => {
      input.onRunContext?.(context);
      await input.onRun?.(context);
      runCount += 1;
      if (input.runError) {
        throw input.runError;
      }

      const next = input.stepPerRun ? position + input.stepPerRun : input.headPosition;
      const advanced = next > input.headPosition ? input.headPosition : next;
      const processed = Number(advanced - position);
      position = advanced;
      return {
        processed,
        lastGlobalPosition: position.toString() as never,
        state: "caught-up",
        blockedStreams: input.blockedStreamCount ?? 0,
        poisonEvents: 0,
      };
    },
    getStatus: () => subscriptionStatus(position, input.blockedStreamCount ?? 0),
    refreshStatus: async () => {
      subscriptionRefreshCount += 1;
      return subscriptionStatus(position, input.blockedStreamCount ?? 0);
    },
    reset: async () => {
      resetCount += 1;
    },
    retryBlockedStream: async () => ({}) as never,
  };

  const group: ContextProjectionGroup = {
    projectionName: "checkout-session-pages",
    projectionRevision: 1,
    targetContextName: "checkout",
    sourceContextNames: ["checkout"],
    optionalSourceContextNames: [],
    ownedTables: ["checkout_session_pages"],
    requiredDuringBootstrap: false,
    subscriptionRunners: [subscriptionRunner],
    reset: async () => {
      resetCount += 1;
    },
    getStatus: () => groupStatus(position, input.blockedStreamCount ?? 0, input.revisionStale ?? false),
    refreshStatus: async () => groupStatus(position, input.blockedStreamCount ?? 0, input.revisionStale ?? false),
    markRevisionSynced: async () => {},
  };

  return {
    group,
    runCount: () => runCount,
    resetCount: () => resetCount,
    subscriptionRefreshCount: () => subscriptionRefreshCount,
    setPosition: (next: bigint) => {
      position = next;
    },
  };
}

function subscriptionStatus(position: bigint, blockedStreamCount: number) {
  return {
    checkpointKey: "checkout-session-pages:checkout:v1",
    subscriptionName: "checkout.checkout-session-pages.checkout",
    projectionName: "checkout-session-pages",
    sourceContextName: "checkout",
    targetContextName: "checkout",
    subscriptionVersion: 1,
    initialized: true,
    lastGlobalPosition: position.toString() as never,
    sourceHeadGlobalPosition: position.toString() as never,
    outstandingEventCount: "0",
    processedEvents: 0,
    state: "caught-up" as const,
    lastError: null,
    blockedStreamCount,
    poisonEventCount: 0,
    updatedAt: NOW.toISOString(),
  };
}

function groupStatus(position: bigint, blockedStreamCount: number, revisionStale: boolean) {
  return {
    projectionName: "checkout-session-pages",
    projectionRevision: 1,
    storedProjectionRevision: revisionStale ? 0 : 1,
    revisionStale,
    targetContextName: "checkout",
    sourceContextNames: ["checkout"],
    ownedTables: ["checkout_session_pages"],
    requiredDuringBootstrap: false,
    initialized: true,
    caughtUp: true,
    state: "caught-up" as const,
    lastError: null,
    outstandingEventCount: "0",
    blockedStreamCount,
    poisonEventCount: 0,
    updatedAt: NOW.toISOString(),
    subscriptions: [subscriptionStatus(position, blockedStreamCount)],
  };
}

// --- Heterogeneous-fleet starvation regression helpers (issue #4643) ---

function projectionGroupFor(
  input: Readonly<{
    targetContextName: string;
    projectionName?: string;
    checkpointKey?: string;
    position: bigint;
    headPosition: bigint;
  }>,
) {
  const projectionName = input.projectionName ?? `${input.targetContextName}-session-pages`;
  const checkpointKey = input.checkpointKey ?? `${projectionName}:${input.targetContextName}:v1`;
  const subscriptionName = `${input.targetContextName}.${projectionName}.${input.targetContextName}`;
  let position = input.position;

  const status = () => ({
    checkpointKey,
    subscriptionName,
    projectionName,
    sourceContextName: input.targetContextName,
    targetContextName: input.targetContextName,
    subscriptionVersion: 1,
    initialized: true,
    lastGlobalPosition: position.toString() as never,
    sourceHeadGlobalPosition: input.headPosition.toString() as never,
    outstandingEventCount: "0",
    processedEvents: 0,
    state: "caught-up" as const,
    lastError: null,
    blockedStreamCount: 0,
    poisonEventCount: 0,
    updatedAt: NOW.toISOString(),
  });

  const subscriptionRunner: ContextSubscriptionRunner = {
    subscriptionName,
    projectionName,
    sourceContextName: input.targetContextName,
    targetContextName: input.targetContextName,
    subscriptionVersion: 1,
    checkpointKey,
    order: 0,
    runOnce: async () => {
      position = input.headPosition;
      return {
        processed: 0,
        lastGlobalPosition: position.toString() as never,
        state: "caught-up",
        blockedStreams: 0,
        poisonEvents: 0,
      };
    },
    getStatus: status,
    refreshStatus: async () => status(),
    reset: async () => {},
    retryBlockedStream: async () => ({}) as never,
  };

  const group: ContextProjectionGroup = {
    projectionName,
    projectionRevision: 1,
    targetContextName: input.targetContextName,
    sourceContextNames: [input.targetContextName],
    optionalSourceContextNames: [],
    ownedTables: [`${input.targetContextName}_session_pages`],
    requiredDuringBootstrap: false,
    subscriptionRunners: [subscriptionRunner],
    reset: async () => {},
    getStatus: () => ({
      projectionName,
      projectionRevision: 1,
      storedProjectionRevision: 1,
      revisionStale: false,
      targetContextName: input.targetContextName,
      sourceContextNames: [input.targetContextName],
      ownedTables: [`${input.targetContextName}_session_pages`],
      requiredDuringBootstrap: false,
      initialized: true,
      caughtUp: true,
      state: "caught-up" as const,
      lastError: null,
      outstandingEventCount: "0",
      blockedStreamCount: 0,
      poisonEventCount: 0,
      updatedAt: NOW.toISOString(),
      subscriptions: [status()],
    }),
    refreshStatus: async () => group.getStatus(),
    markRevisionSynced: async () => {},
  };

  return { group };
}

function queuedIntent(
  overrides: Partial<{
    wakeIntentId: string;
    targetContextName: string;
    projectionName: string;
    checkpointKey: string;
    requiredPosition: bigint;
    priorityLane: ProjectionWakeIntentRecord["priorityLane"];
  }> = {},
): ProjectionWakeIntentRecord {
  const targetContextName = overrides.targetContextName ?? "checkout";
  const projectionName = overrides.projectionName ?? `${targetContextName}-session-pages`;
  const requiredPosition = overrides.requiredPosition ?? 12n;
  return {
    wakeIntentId: overrides.wakeIntentId ?? "projection-wake-1",
    coalescingKey: `projection-wake:${targetContextName}:${targetContextName}:${projectionName}`,
    sourceContextName: targetContextName,
    targetContextName,
    projectionName,
    checkpointKey: overrides.checkpointKey ?? `${projectionName}:${targetContextName}:v1`,
    requiredPosition,
    requiredCursor: `${targetContextName}:${requiredPosition}`,
    priorityLane: overrides.priorityLane ?? "hot",
    origin: "relay",
    schemaVersion: 1,
    payloadVersion: 1,
    correlationId: "corr_1",
    metadata: {},
    state: "queued",
    claimOwnerId: null,
    claimFencingToken: null,
    claimedRequiredPosition: null,
    claimedRequiredCursor: null,
    claimedUntil: null,
    nextEligibleAt: CREATED_AT,
    attemptCount: 0,
    lastError: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    expiresAt: new Date(NOW.getTime() + 300_000),
    completedAt: null,
  };
}

function sharedFleetControlPlane() {
  const held = new Map<string, string>();
  const granted: string[] = [];

  const controlPlane = {
    acquireLease: async (input: { leaseName: string; ownerId: string; ttlMs: number }) => {
      const owner = held.get(input.leaseName);
      if (owner && owner !== input.ownerId) {
        return null;
      }
      held.set(input.leaseName, input.ownerId);
      granted.push(input.leaseName);
      return {
        leaseName: input.leaseName,
        ownerId: input.ownerId,
        fencingToken: "1",
        expiresAt: new Date(NOW.getTime() + input.ttlMs).toISOString(),
      };
    },
    renewLease: async (lease: { leaseName: string; ownerId: string }) => held.get(lease.leaseName) === lease.ownerId,
    releaseLease: async (lease: { leaseName: string; ownerId: string }) => {
      if (held.get(lease.leaseName) === lease.ownerId) {
        held.delete(lease.leaseName);
      }
    },
    recordRunnerStatus: async () => {},
    recordProjectionStatusSnapshot: async () => {},
  } as unknown as PlatformControlPlane;

  return {
    controlPlane,
    heldLeaseNames: () => [...held.keys()],
    grantedLeaseNames: () => [...granted],
  };
}

function sharedFleetWakeStore(intents: readonly ProjectionWakeIntentRecord[]) {
  const records = intents.map((intent) => ({ ...intent }));
  const byId = new Map(records.map((record) => [record.wakeIntentId, record]));
  const ownerHistory = new Map<string, string[]>();
  const laneRank = (lane: ProjectionWakeIntentRecord["priorityLane"]) =>
    lane === "hot" ? 0 : lane === "standard" ? 1 : 2;
  const nowMs = NOW.getTime();

  const store = {
    claimNextProjectionWakeIntent: async (input: ClaimProjectionWakeIntentInput) => {
      if (input.targetContextNames && input.targetContextNames.length === 0) {
        return null;
      }
      const lanes: readonly string[] = input.priorityLanes?.length ? input.priorityLanes : ["hot", "standard", "bulk"];
      const contexts = input.targetContextNames?.length ? new Set(input.targetContextNames) : null;
      const maxAttempts = input.maxAttempts ?? Number.MAX_SAFE_INTEGER;
      const eligible = records
        .filter((record) => {
          const claimable =
            (record.state === "queued" && record.nextEligibleAt.getTime() <= nowMs) ||
            (record.state === "failed" &&
              record.attemptCount < maxAttempts &&
              record.nextEligibleAt.getTime() <= nowMs) ||
            (record.state === "claimed" &&
              record.attemptCount < maxAttempts &&
              (record.claimedUntil?.getTime() ?? 0) <= nowMs);
          return (
            claimable &&
            record.expiresAt.getTime() > nowMs &&
            lanes.includes(record.priorityLane) &&
            (!contexts || contexts.has(record.targetContextName))
          );
        })
        .sort(
          (left, right) =>
            laneRank(left.priorityLane) - laneRank(right.priorityLane) ||
            left.createdAt.getTime() - right.createdAt.getTime(),
        );

      const record = eligible[0];
      if (!record) {
        return null;
      }
      record.state = "claimed";
      record.attemptCount += 1;
      record.claimFencingToken = (record.claimFencingToken ?? 0n) + 1n;
      record.claimOwnerId = input.claimOwnerId;
      record.claimedRequiredPosition = record.requiredPosition;
      record.claimedRequiredCursor = record.requiredCursor;
      record.claimedUntil = new Date(nowMs + Math.max(1, input.claimTtlMs));
      const history = ownerHistory.get(record.wakeIntentId) ?? [];
      history.push(input.claimOwnerId);
      ownerHistory.set(record.wakeIntentId, history);
      return { ...record };
    },
    renewProjectionWakeIntent: async (input: RenewProjectionWakeIntentInput) => {
      const record = byId.get(input.wakeIntentId);
      return Boolean(
        record &&
        record.state === "claimed" &&
        record.claimOwnerId === input.claimOwnerId &&
        record.claimFencingToken === input.claimFencingToken,
      );
    },
    completeProjectionWakeIntent: async (
      input: CompleteProjectionWakeIntentInput,
    ): Promise<ProjectionWakeIntentCompletionResult> => {
      const record = byId.get(input.wakeIntentId);
      if (
        !record ||
        record.state !== "claimed" ||
        record.claimOwnerId !== input.claimOwnerId ||
        record.claimFencingToken !== input.claimFencingToken ||
        (record.claimedUntil?.getTime() ?? 0) <= nowMs
      ) {
        return "lost";
      }
      record.state = "completed";
      record.claimOwnerId = null;
      record.claimedUntil = null;
      record.completedAt = NOW;
      return "completed";
    },
    deferProjectionWakeIntent: async (input: DeferProjectionWakeIntentInput) => {
      const record = byId.get(input.wakeIntentId);
      if (!record) {
        return false;
      }
      record.state = "failed";
      record.claimOwnerId = null;
      record.claimedUntil = null;
      record.nextEligibleAt = new Date(nowMs + Math.max(0, input.retryAfterMs));
      return true;
    },
    failProjectionWakeIntent: async (input: FailProjectionWakeIntentInput) => {
      const record = byId.get(input.wakeIntentId);
      if (!record) {
        return false;
      }
      record.state = "failed";
      record.claimOwnerId = null;
      record.claimedUntil = null;
      record.nextEligibleAt = new Date(nowMs + Math.max(0, input.retryAfterMs));
      return true;
    },
    recordCheckpointReady: async (_input: RecordCheckpointReadyInput) => ({}) as never,
  };

  return {
    store,
    stateOf: (wakeIntentId: string) => byId.get(wakeIntentId)?.state ?? null,
    claimOwnerHistory: (wakeIntentId: string) => ownerHistory.get(wakeIntentId) ?? [],
  };
}

function wakeLoopFor(
  workerId: string,
  fleetControlPlane: ReturnType<typeof sharedFleetControlPlane>,
  store: ReturnType<typeof sharedFleetWakeStore>,
  groups: readonly ContextProjectionGroup[],
) {
  const runners = createProjectionWakeSchedulerRunners({
    workerId,
    controlPlane: fleetControlPlane.controlPlane,
    workSignalStore: store.store,
    projectionGroups: groups,
    lanes: [{ lane: "hot", runnerCount: 1 }],
    now: () => NOW,
  });

  return createWorkerRunnerLoop({
    workerId,
    controlPlane: fleetControlPlane.controlPlane,
    runners,
    maxConcurrentRunners: 1,
    leaseTtlMs: 1_000,
    leaseRenewIntervalMs: 100,
    pollIntervalMs: 5,
  });
}
