import type { WorkerRunner as CanonicalWorkerRunner } from "@chase-sets/bounded-context-module";
import {
  compactRuntimeSubscriptionLedgers,
  createProjectionAwarePool,
  cleanupRuntimeProjectionGenerations,
  projectionDependencyWaitEventId,
  rebuildAllContextProjectionGroups,
  rebuildContextProjectionGroup,
  resetProjectionGroup,
  retryProjectionBlockedStream,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
  sortSubscriptionRunners,
  type ContextProjectionGroup,
  type ContextProjectionGroupStatus,
  type ContextSubscriptionRunner,
  type MountedContextRuntimeEntry,
} from "@chase-sets/bounded-context-runtime";
import type { BcApiModule, BcHostPort } from "@chase-sets/bounded-context-module";
import type { ProjectionRunContext, ProjectorRunResult } from "@chase-sets/event-core/projector";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { isPgRetryableTransientError, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  DEFAULT_PROJECTION_OPERATION_MAX_ATTEMPTS,
  DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_BASE_MS,
  DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_MAX_MS,
  type PlatformControlPlane,
  type PlatformLease,
  type ProjectionOperationRecord,
} from "./control-plane";
import { randomUUID } from "node:crypto";
import {
  assertDispatchesBound,
  deadlineSignal,
  describePassFailure,
  dispatchFor,
  ProjectionDispatchBusyError,
  ProjectionDispatchRecoveryRequiredError,
  ProjectionHostWaitError,
  projectionPassFailure,
  ProjectionRebuildBlockedError,
  projectionRecoveryOwned,
  raceAbort,
  rebuildingInPlace,
  type PassFailure,
  type ProjectionDispatch,
} from "./projection-dispatch";
import type { ProjectionIdleCheck, ProjectionRest } from "./projection-idle-check";
import type { RecoveryRequest, RetryReply } from "./projection-socket";
export { createProjectionIdleCheck, type ProjectionIdleCheck } from "./projection-idle-check";
export {
  createProjectionDispatch,
  IDLE_HOST_PASS_INTERVAL_MS,
  ProjectionDispatchBusyError,
  ProjectionDispatchRecoveryRequiredError,
  ProjectionRebuildBlockedError,
  type GroupBinding,
  type ProjectionDispatch,
  type ProjectionBinding,
  type ScheduleHold,
} from "./projection-dispatch";
export {
  createNativeProjectionSchedule,
  type NativeProjectionSchedule,
  type NativeScheduleRun,
} from "./projection-schedule";
export { createNativeJobSchedule } from "./job-schedule";
export { createGroupProjectionDispatch, type GroupProjectionDispatch } from "./projection-group-dispatch";
export {
  categoryHostFingerprint,
  createCategoryProjectionSocket,
  createGroupProjectionSocket,
  createIdleSocket,
  createJobSocket,
  createProjectionSocket,
  createScheduleSocket,
  groupHostFingerprint,
  HOST_CASCADE_BUDGET,
  hostCascadeBudget,
  hostProjectionName,
  idleHostFingerprint,
  jobHostFingerprint,
  ProjectionRequestNotRunError,
  scheduleHostFingerprint,
  type CategoryHostDatabase,
  type GroupProjectionPort,
  type GroupProjectionReply,
  type GroupHostSetting,
  type GroupRecoveryReply,
  type HostDatabases,
  type HostPool,
  type HostProjection,
  type HostSource,
  type HostSetting,
  type IdlePort,
  type JobPort,
  type JobReply,
  type ProjectionPort,
  type ProjectionReply,
  type RecoveryRequest,
  type RetryReply,
  type SchedulePort,
  type StillBlockedReason,
} from "./projection-socket";
export { createProjectionReceiptPublisher } from "./control-plane";
import { attachRuntimeLifecycleRegistry, type RuntimeLifecycleRegistry } from "./runtime-lifecycle";
import type { NativeRecoveryOutcome } from "./native-recovery-health";
import type { PostgresWorkSignalStore } from "./work-signal-store";
import { runtimeProfileMatches, sourceRuntimeHostMatches } from "./host-runtime-selection";
import { stoppedByWorker, WorkerStoppedError } from "./worker-stop";
import {
  createProjectionGroupRunnerLeaseName,
  createProjectionGroupRunnerName,
  createWorkerRunnerLeaseName,
  DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
  keepLeaseRenewed,
  tryRunWithRenewedLease,
  WorkerLeaseLostError,
  type LeaseRenewal,
  type RunWithRenewedLeaseInput,
  type WorkerLeasePort,
} from "./worker-lease";

export {
  createProjectionGroupRunnerLeaseName,
  createProjectionGroupRunnerName,
  createWorkerRunnerLeaseName,
  DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
  tryRunWithRenewedLease,
  type RunWithRenewedLeaseInput,
} from "./worker-lease";

export type WorkerHostName = "platform-worker";
export type WorkerHostRuntimeProfile = "landing" | "proof" | "public";

export type WorkerContextManifest = Readonly<{
  contextName: string;
  runtimeDeployables?: readonly string[];
  workerRuntimeProfiles?: readonly string[];
  sourceRuntimeDeployables?: readonly string[];
  sourceRuntimeProfiles?: readonly string[];
  hostPorts?: readonly BcHostPort[];
}>;

export type WorkerContextRegistryEntry = Readonly<{
  contextName: string;
  packageName: string;
  manifest: WorkerContextManifest;
  module: BcApiModule;
}>;

export type WorkerContextRegistry = readonly WorkerContextRegistryEntry[];
export type WorkerHostContextName<TRegistry extends WorkerContextRegistry = WorkerContextRegistry> =
  TRegistry[number]["contextName"];

export type WorkerHostRuntime = Readonly<{
  mountedContexts: readonly MountedContextRuntimeEntry[];
  services: Readonly<Record<string, unknown>>;
  projectionGroups: ReturnType<typeof resolveModuleProjectionGroups>;
  subscriptionRunners: ReturnType<typeof resolveModuleSubscriptions>;
}>;

export type WorkerRunner = CanonicalWorkerRunner<ContextProjectionGroupStatus>;

type ProjectionWakeGeneration = Readonly<{ wakeIntentId: string; requiredPosition: bigint }>;

export type WorkerRunnerLoop = Readonly<{
  start: () => void;
  nudge: () => void;
  /**
   * Give verified pending hot demand precedence over new scheduled acquisitions,
   * and yield any productive holder at a successful pass boundary.
   */
  requestProjectionWakeLeaseHandoff: (runnerName: string, wake: ProjectionWakeGeneration, expiresAt: number) => void;
  /**
   * Completes a projection-group handoff after the matching hot wake reaches
   * an existing terminal signal. The lease-TTL fallback remains authoritative
   * when the signal is observed by another worker.
   */
  completeProjectionWakeLeaseHandoff: (runnerName: string, wake: ProjectionWakeGeneration) => void;
  stop: () => Promise<void>;
  status: () => Readonly<{
    workerId: string;
    activeRunnerCount: number;
    activeReservedSlotCount: number;
    reservedRunnerSlots: number;
    leaseMissCount: number;
    stopped: boolean;
  }>;
}>;

export type WorkerRuntimeObserver = Readonly<{
  leaseMissed?: (event: WorkerLeaseEvent) => void;
  leaseRenewFailed?: (event: WorkerLeaseEvent & Readonly<{ error?: unknown }>) => void;
  runnerCompleted?: (event: WorkerRunnerCompletedEvent) => void;
  projectionStatusObserved?: (status: ContextProjectionGroupStatus) => void;
  runnerFailed?: (event: WorkerRunnerFailedEvent) => void;
  projectionOperationStarted?: (event: WorkerProjectionOperationEvent) => void;
  projectionOperationCompleted?: (event: WorkerProjectionOperationEvent) => void;
  projectionOperationFailed?: (event: WorkerProjectionOperationEvent & Readonly<{ error: unknown }>) => void;
  holderLifecycle?: (event: WorkerHolderLifecycleEvent) => void;
}>;

export type WorkerHolderLifecycleOutcome = "success" | "error" | "cancelled" | "lease-lost";
export type WorkerHolderLifecycleDisposition = "retained" | "release-pending" | "lost";
export type WorkerHolderLifecycleReason = "idle" | "stop" | "renewal-loss";

type WorkerHolderLifecycleCommon = Readonly<{
  workerId: string;
  runnerName: string;
  leaseIntervalId: string;
  timestamp: string;
  elapsedMs: number;
}>;

type WorkerHolderLifecycleBoundary =
  | Readonly<{ phase: "acquired" }>
  | Readonly<{ phase: "pass-start"; passSeq: number }>
  | Readonly<{ phase: "run-start"; passSeq: number }>
  | Readonly<{ phase: "run-end"; passSeq: number; outcome: WorkerHolderLifecycleOutcome }>
  | Readonly<{
      phase: "pass-end";
      passSeq: number;
      outcome: WorkerHolderLifecycleOutcome;
      disposition: WorkerHolderLifecycleDisposition;
      processed?: number;
    }>
  | Readonly<{ phase: "released"; reason: WorkerHolderLifecycleReason }>
  | Readonly<{ phase: "release-failed"; reason: WorkerHolderLifecycleReason }>
  | Readonly<{ phase: "lost"; reason: "renewal-loss" }>;

export type WorkerHolderLifecycleEvent = WorkerHolderLifecycleCommon & WorkerHolderLifecycleBoundary;

export type WorkerLeaseEvent = Readonly<{
  workerId: string;
  runnerName: string;
  runnerKind: WorkerRunner["kind"];
  leaseName: string;
  ownerId?: string;
  fencingToken?: string;
}>;

export type WorkerRunnerCompletedEvent = WorkerLeaseEvent &
  Readonly<{
    processed: number;
    state?: ProjectorRunResult["state"];
    operationId?: string;
  }>;

export type WorkerRunnerFailedEvent = WorkerLeaseEvent &
  Readonly<{
    error: unknown;
    operationId?: string;
  }>;

export type WorkerProjectionOperationEvent = Readonly<{
  operationId: string;
  operationKind: ProjectionOperationRecord["operationKind"];
  operationState: ProjectionOperationRecord["state"];
  workerId: string;
  ownerId: string;
  fencingToken: string;
  contextName: string;
  projectionName: string | null;
  projectionKey: string | null;
  streamId: string | null;
}>;

type WorkerHostPools = Readonly<
  Record<string, PgTransactionalPool | Readonly<Record<string, PgTransactionalPool>> | undefined>
>;

const DEFAULT_WORKER_STATUS_HEARTBEAT_INTERVAL_MS = 60_000;
const PROJECTION_CLEANUP_INTERVAL_MS = 600_000;
export const DEFAULT_PROJECTION_OPERATION_TIMEOUT_MS = 600_000;
export const DEFAULT_PROJECTION_OPERATION_REBUILD_TIMEOUT_MS = 7_200_000;
const DEFAULT_PROJECTION_OPERATION_CLAIM_TTL_MS = 120_000;
const DEFAULT_PROJECTION_OPERATION_LEASE_TTL_MS = 120_000;
const DEFAULT_PROJECTION_OPERATION_LEASE_RENEW_INTERVAL_MS = 30_000;
const DEFAULT_PROJECTION_OPERATION_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_PROJECTION_OPERATION_CANCEL_POLL_INTERVAL_MS = 5_000;
const DEFAULT_PROJECTION_OPERATION_LEASE_ACQUIRE_TIMEOUT_MS = 15_000;
const DEFAULT_PROJECTION_OPERATION_LEASE_ACQUIRE_RETRY_INTERVAL_MS = 500;

/**
 * A projection operation could not acquire the projection-group runner lease
 * it targets (the scheduled group runner or another operation holds it). This
 * failure class is transient contention, not a broken operation: the worker
 * requeues the operation with backoff instead of dead-lettering it.
 */
export class ProjectionRunnerLeaseUnavailableError extends Error {
  readonly leaseName: string;

  constructor(leaseName: string) {
    super(`Projection runner lease '${leaseName}' is already active.`);
    this.name = "ProjectionRunnerLeaseUnavailableError";
    this.leaseName = leaseName;
  }
}

/**
 * A projection operation exceeded its execution deadline and was aborted so
 * the operation executor cannot be pinned by a hung operation. The claim is
 * still valid when this is thrown, so the failure is recorded with this
 * message instead of leaving the operation silently `running` forever.
 */
export class ProjectionOperationTimedOutError extends Error {
  constructor(operationId: string, timeoutMs: number) {
    super(`Projection operation '${operationId}' timed out after ${timeoutMs}ms and was aborted.`);
    this.name = "ProjectionOperationTimedOutError";
  }
}

/** A projection operation lost its claim or its run part way; the work itself did not fail. */
class ProjectionOperationInterruptedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProjectionOperationInterruptedError";
  }
}

/**
 * Failures that say nothing about the operation itself: contention, its
 * deadline, a lost lease or claim, and a database that was briefly unavailable.
 * They are retried within the attempt limit; anything else fails at once.
 */
function isRetryableProjectionOperationError(error: unknown): boolean {
  return (
    error instanceof ProjectionRunnerLeaseUnavailableError ||
    error instanceof ProjectionOperationTimedOutError ||
    error instanceof ProjectionOperationInterruptedError ||
    error instanceof WorkerLeaseLostError ||
    isPgRetryableTransientError(error) ||
    // A projection transaction rejects with its signal's abort reason, and a
    // fenced write with this message, when the group lease was lost.
    (error instanceof Error &&
      (error.name === "AbortError" || error.message.includes("rejected stale lease fencing token")))
  );
}

export { createDurableJobLaneRunners, type DurableJobLaneRunContext } from "./worker-jobs";

/** How long a loop that is told which runners are due waits for one of them before it starts the next. */
const DUE_RUNNER_START_LIMIT_MS = 5_000;
/** How long a loop waits for a runner to say whether it has work before it takes that for a no. */
const HAS_WORK_LIMIT_MS = 5_000;

type WorkerRunnerLoopOptions = Readonly<{
  workerId: string;
  controlPlane: PlatformControlPlane;
  runners: readonly WorkerRunner[];
  maxConcurrentRunners: number;
  /**
   * Slots reserved for `reservedCapacity` runners. Shared runners may occupy
   * at most `maxConcurrentRunners - reservedRunnerSlots` slots; reserved
   * runners fill the reserved slots first and also compete fairly in the
   * shared rotation. The effective reservation is clamped to the reserved
   * runner count and, whenever shared runners exist, to
   * `maxConcurrentRunners - 1`, so the shared class always keeps at least one
   * slot and can never be starved by the reservation itself.
   */
  reservedRunnerSlots?: number;
  leaseTtlMs: number;
  leaseRenewIntervalMs: number;
  projectionTransactionIdleTimeoutMs?: number;
  pollIntervalMs: number;
  failureBackoffBaseMs?: number;
  failureBackoffMaxMs?: number;
  statusHeartbeatIntervalMs?: number;
  /**
   * Interval at which the loop refreshes the cached backlog of idle runners
   * (those exposing `refreshPriority` whose current `priority()` reads 0) so a
   * group that fell behind without running is not permanently invisible to
   * backlog-priority selection. `0` (the default) disables the sweep, which
   * keeps loops whose runners expose no `refreshPriority` free of extra work.
   */
  priorityRefreshIntervalMs?: number;
  /**
   * After a runner that found work, give every other runner one turn without a
   * poll wait in between. Without it, a runner whose pass is one unit of work
   * finishes one unit per `pollIntervalMs` times the number of idle runners
   * sharing its slot. Turns are counted, so a loop with no work still polls.
   */
  skipIdleWaitAfterWork?: boolean;
  /**
   * Reads which runners are due, in the order in which they are to start. Then only those
   * are started, one after another: the next one once the run before it has ended or is only
   * `waiting`. So many can wait at the same time, and still no more than one of them uses a
   * pooled connection to get there, unless one has not got there within some seconds. While it
   * cannot be read, every runner is started and finds out by itself.
   */
  dueRunners?: () => Promise<readonly string[]>;
  observer?: WorkerRuntimeObserver;
  onError?: (error: unknown, runner: WorkerRunner) => void;
}>;

type LeasedRunnerOutcome = Readonly<
  | {
      leaseAcquired: false;
    }
  | {
      leaseAcquired: true;
      result?: ProjectorRunResult;
    }
>;

type RunnerStatusPublication = Parameters<PlatformControlPlane["recordRunnerStatus"]>[0];
type ProjectionStatusPublication = Parameters<PlatformControlPlane["recordProjectionStatusSnapshot"]>[0];

type PublishedFingerprint = Readonly<{
  fingerprint: string;
  state?: string;
  publishedAtMs: number;
}>;

type WorkerStatusPublishState = {
  heartbeatIntervalMs: number;
  runnerStatuses: Map<string, PublishedFingerprint>;
  projectionSnapshots: Map<string, PublishedFingerprint>;
};

type HeldRunnerLease = {
  workerId: string;
  runner: WorkerRunner;
  leaseName: string;
  lease: PlatformLease;
  abortController: AbortController;
  renewal: LeaseRenewal;
  activeRunCount: number;
  lastPassSucceeded: boolean;
  releaseAfterActiveRun: boolean;
  leaseIntervalId: string;
  acquiredAtMonotonicMs: number;
  nextPassSeq: number;
  terminalEventEmitted: boolean;
  releasePromise?: Promise<void>;
};

type ProjectionWakePark = {
  parkUntil: number;
  wakes: Map<string, { requiredPosition: bigint; blockedUntil: number }>;
};

export function getWorkerHostEntries<TRegistry extends WorkerContextRegistry>(
  registry: TRegistry,
  hostName: WorkerHostName,
  runtimeProfile?: WorkerHostRuntimeProfile,
): readonly TRegistry[number][] {
  return registry.filter(
    (entry) =>
      isWorkerHostActive(entry.manifest, hostName, runtimeProfile) ||
      isWorkerHostSourceOnly(entry.manifest, hostName, runtimeProfile),
  );
}

export function getWorkerHostContextNames<TRegistry extends WorkerContextRegistry>(
  registry: TRegistry,
  hostName: WorkerHostName,
  runtimeProfile?: WorkerHostRuntimeProfile,
): readonly WorkerHostContextName<TRegistry>[] {
  return getWorkerHostEntries(registry, hostName, runtimeProfile).map((entry) => entry.contextName);
}

export function createWorkerHost(
  registry: WorkerContextRegistry,
  hostName: WorkerHostName,
  options: Readonly<{
    pools: WorkerHostPools;
    hostPorts?: Readonly<Record<string, unknown>>;
    runtimeProfile?: WorkerHostRuntimeProfile;
    runtimeLifecycle?: RuntimeLifecycleRegistry;
  }>,
): WorkerHostRuntime {
  const entries = getWorkerHostEntries(registry, hostName, options.runtimeProfile);
  const services = Object.fromEntries(
    entries.map((entry) => {
      const pool = getContextPool(options.pools, hostName, entry.contextName);
      const servicePool = attachRuntimeLifecycleRegistry(createProjectionAwarePool(pool), options.runtimeLifecycle);

      return [
        entry.contextName,
        entry.module.createServices(
          servicePool,
          getHostPortsForContext(entry.manifest, options.hostPorts ?? {}) as never,
          { notificationWaiterPool: servicePool },
        ),
      ];
    }),
  );

  const mountedContexts = entries.map((entry) => {
    const pool = getContextPool(options.pools, hostName, entry.contextName);
    const contextServices = services[entry.contextName];
    const mountRole = getWorkerHostMountRole(entry.manifest, hostName, options.runtimeProfile);

    return {
      contextName: entry.contextName,
      mountRole,
      module: entry.module,
      services: contextServices,
      pool,
      projectionHandlerSets:
        mountRole === "source-only" ? [] : (entry.module.projectionHandlerSets?.(contextServices as never) ?? []),
    };
  });
  const subscriptionRunners = resolveModuleSubscriptions(mountedContexts);
  const projectionGroups = resolveModuleProjectionGroups(mountedContexts, subscriptionRunners);

  return {
    mountedContexts,
    services,
    projectionGroups,
    subscriptionRunners,
  };
}

function getContextPool(pools: WorkerHostPools, hostName: WorkerHostName, contextName: string): PgTransactionalPool {
  const pool = pools[contextName];
  if (isPgTransactionalPool(pool)) {
    return pool;
  }

  throw new Error(`Worker host '${hostName}' is missing a pool for context '${contextName}'.`);
}

function isPgTransactionalPool(value: unknown): value is PgTransactionalPool {
  return Boolean(value && typeof value === "object" && "query" in value);
}

export function collectWorkerRunners(
  runtime: WorkerHostRuntime,
  options: Readonly<{
    /** Native dispatchers; each replaces the polling runner for its own group. */
    dispatches?: readonly ProjectionDispatch[];
    projectionTransactionIdleTimeoutMs?: number;
    workSignalStore?: Pick<PostgresWorkSignalStore, "recordCheckpointReady" | "clearCheckpointReadiness">;
  }> = {},
): readonly WorkerRunner[] {
  const onCheckpointsAdvanced = options.workSignalStore
    ? createCheckpointReadinessRecorder(options.workSignalStore)
    : undefined;
  const onCheckpointsReset = options.workSignalStore
    ? async (checkpointKeys: readonly string[]) => {
        await options.workSignalStore?.clearCheckpointReadiness({ checkpointKeys });
      }
    : undefined;

  assertDispatchesBound(options.dispatches, runtime.projectionGroups);
  const scheduled = runtime.projectionGroups.filter((group) => !dispatchFor(options.dispatches, group));
  return [
    ...scheduled.map((group) =>
      createProjectionGroupWorkerRunner(group, {
        idleInTransactionSessionTimeoutMs:
          options.projectionTransactionIdleTimeoutMs ?? DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
        onCheckpointsAdvanced,
        onCheckpointsReset,
      }),
    ),
    createProjectionCleanupRunner("projection-ledger-compaction", () => compactRuntimeSubscriptionLedgers(runtime)),
    createProjectionCleanupRunner("projection-generation-retention", () =>
      cleanupRuntimeProjectionGenerations(runtime),
    ),
  ];
}

/**
 * Recovers a natively hosted group the way its scheduled TypeScript runner would:
 * under the group lease it resets the group if recovery or a revision change
 * requires it, replays until caught up and marks the revision synced. Resolves
 * false when another holder has the lease. Crash recovery of the unlogged read
 * models depends on this, since no scheduled runner exists for a dispatched group.
 */
export function createProjectionDispatchRecovery(
  dispatch: ProjectionDispatch,
  options: Readonly<{
    controlPlane: WorkerLeasePort;
    workerId: string;
    leaseTtlMs: number;
    leaseRenewIntervalMs: number;
    projectionTransactionIdleTimeoutMs?: number;
    workSignalStore?: Pick<PostgresWorkSignalStore, "recordCheckpointReady" | "clearCheckpointReadiness">;
  }>,
) {
  const { group } = dispatch;
  const store = options.workSignalStore;
  const runner = createProjectionGroupWorkerRunner(group, {
    idleInTransactionSessionTimeoutMs:
      options.projectionTransactionIdleTimeoutMs ?? DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
    ...(store
      ? {
          onCheckpointsAdvanced: createCheckpointReadinessRecorder(store),
          onCheckpointsReset: async (checkpointKeys: readonly string[]) => {
            await store.clearCheckpointReadiness({ checkpointKeys });
          },
        }
      : {}),
  });
  // Serialized with this worker's own passes: wakes defer, uncharged, while it runs.
  return (signal: AbortSignal): Promise<boolean> => dispatch.exclusive(() => recover(signal));
  async function recover(signal: AbortSignal): Promise<boolean> {
    const outcome = await tryRunWithRenewedLease(
      options.controlPlane,
      {
        leaseName: createProjectionGroupRunnerLeaseName(group),
        ownerId: options.workerId,
        ttlMs: options.leaseTtlMs,
        renewIntervalMs: options.leaseRenewIntervalMs,
        signal,
        metadata: { origin: "native-dispatch-recovery" },
      },
      async (context) => {
        for (;;) {
          context.throwIfLeaseLost?.();
          // Under the lease, so no other build can change the revision meanwhile.
          const revision = await group.refreshStatus({ captureRevisionSyncToken: true });
          if (!projectionRecoveryOwned(revision, group.projectionRevision))
            throw new Error(`Projection group '${runner.name}' belongs to another revision; handback required.`);
          context.throwIfLeaseLost?.();
          const result = await runner.runOnce(context);
          const status = group.getStatus();
          if (result.processed > 0) continue;
          if (result.blockedStreams || status.recoveryRequired || status.revisionStale)
            throw new Error(`Projection group '${runner.name}' did not recover; handback required.`);
          return true;
        }
      },
    );
    return outcome.acquired && outcome.result;
  }
}

const RECOVERY_READ_LIMIT_MS = 30_000;

/**
 * Recovers a natively hosted group on its host: repeats leased reset-and-replay
 * steps until the host reports the group current or its rebuild completed, and
 * false when another holder has the lease. Serialized with this worker's passes.
 * Like the TypeScript runner it clears the group's checkpoint readiness and records
 * it again once recovered (both best-effort). It clears on the first step that
 * finds recovery due, not only on a reset, so a reset whose reply was lost, or a
 * later call that finishes the rebuild, cannot keep a position the crash erased. A
 * recovery that still leaves the group needing one, or resets it twice, fails. A
 * failed native step fails the recovery, with no TypeScript fallback; the caller
 * retries it with backoff, and a later call continues a rebuild the host started.
 * Readiness a failed step had not yet cleared stays until that later call's first
 * step finds recovery due.
 *
 * The host also reports a failed step when a rebuild has replayed everything and only a
 * blocked stream keeps it from completing. That call throws ProjectionRebuildBlockedError
 * instead, once the group's readiness covers the positions it reached; `publishBlocked`
 * then publishes the group's status, which no pass does while its rebuild is open.
 */
export function createNativeProjectionDispatchRecovery(
  dispatch: ProjectionDispatch,
  options: Readonly<{
    workSignalStore?: Pick<PostgresWorkSignalStore, "recordCheckpointReady" | "clearCheckpointReadiness">;
    /** Best-effort: a failure never changes the recovery's outcome. */
    publishBlocked?: (status: ContextProjectionGroupStatus, signal: AbortSignal) => Promise<void>;
  }> = {},
) {
  if (!dispatch.recoversNatively) throw new Error("Projection host does not recover its group.");
  const { group } = dispatch;
  const store = options.workSignalStore;
  const record = store ? createCheckpointReadinessRecorder(store) : undefined;
  // The rebuild the last call left blocked, and the positions whose readiness it recorded.
  let waiting: Readonly<{ rebuild: string; status: ContextProjectionGroupStatus }> | undefined;
  // `rebuild` is an operator's rebuild: its first step resets a serving group or
  // continues one already rebuilding. `progress` records, for the caller, that
  // the rebuild has started, so a later call continues it as a recovery.
  return (
    signal: AbortSignal,
    request: RecoveryRequest = "recover",
    progress: RecoveryProgress = { started: false },
  ): Promise<boolean> => dispatch.exclusive(() => recover(signal, request, progress));
  // The steps have their own time limit; a status read around them that hangs fails the recovery.
  async function readInTime<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    const limit = deadlineSignal(RECOVERY_READ_LIMIT_MS);
    try {
      return await raceAbort(
        dispatch.track(read),
        AbortSignal.any([signal, limit.signal]),
        () =>
          new Error(
            signal.aborted
              ? "Native projection group recovery stopped."
              : "Native projection group recovery could not read the group's status in time.",
          ),
      );
    } finally {
      limit.clear();
    }
  }
  async function clearReadiness() {
    try {
      await store?.clearCheckpointReadiness({
        checkpointKeys: group.subscriptionRunners.map((runner) => runner.checkpointKey),
      });
    } catch {
      // Best-effort, as for the TypeScript runner: the readiness TTL reaps it.
    }
  }
  async function recover(signal: AbortSignal, request: RecoveryRequest, progress: RecoveryProgress) {
    // The source heads before the first step, which a finished replay has reached. Read here
    // because an operator's rebuild can be this worker's first read of the group.
    for (const runner of group.subscriptionRunners) await readInTime(signal, () => runner.refreshStatus());
    const heads = group.getStatus().subscriptions.map((status) => BigInt(status.sourceHeadGlobalPosition));
    let resets = 0;
    let cleared = false;
    let next = request;
    for (;;) {
      if (signal.aborted) throw new Error("Native projection group recovery stopped.");
      const reply = await dispatch.recoverStep(signal, next);
      if (reply.kind !== "recovery") {
        if (reply.kind === "contended") return false;
        await throwIfBlocked(signal, heads, cleared);
        if (reply.overran)
          throw new Error("Native projection group recovery step ran out of time on its host; a later one goes on.");
        if (reply.waits)
          throw new ProjectionHostWaitError(
            "Native projection group recovery waits for another projection; a later step goes on.",
          );
        throw new Error("Native projection group recovery step failed; handback required.");
      }
      if (next === "rebuild" && reply.step === "current")
        throw new Error("Native projection group rebuild did not reset the group; handback required.");
      // Later steps replay the rebuild that the first one started or continued.
      if (next === "rebuild") progress.started = true;
      next = "recover";
      if (reply.step === "reset" && ++resets > 1)
        throw new Error("Native projection group recovery reset twice; handback required.");
      if (reply.step !== "current" && !cleared) {
        cleared = true;
        await clearReadiness();
      }
      if (reply.step === "current" || reply.step === "completed") return settled(signal);
    }
  }
  // Why the host refused the step, read back inside exclusive(). Anything but a finished
  // replay that a blocked stream holds open stays a failed step. Whatever else went wrong
  // while completing the rebuild, it could not have completed; a fault that stops new facts
  // from applying leaves the group behind its heads, so the next call fails.
  async function throwIfBlocked(signal: AbortSignal, heads: readonly bigint[], cleared: boolean): Promise<void> {
    const revision = await readInTime(signal, () => group.refreshStatus({ captureRevisionSyncToken: true }));
    // After the revision, so that a reset in between shows as positions behind the heads.
    for (const runner of group.subscriptionRunners) await readInTime(signal, () => runner.refreshStatus());
    if (signal.aborted) throw new Error("Native projection group recovery stopped.");
    const token = revision.revisionSyncToken;
    const status = group.getStatus();
    if (
      !token ||
      !("generation" in token) ||
      !rebuildingInPlace(group, revision, status.recoveryRequired === true) ||
      !projectionRecoveryOwned(revision, dispatch.binding.projectionRevision) ||
      status.blockedStreamCount === 0 ||
      !status.subscriptions.every((member, i) => BigInt(member.lastGlobalPosition) >= (heads[i] ?? 0n))
    )
      return;
    const rebuild = `${token.generation} ${token.startedAt}`;
    // A reset starts another rebuild, so an unchanged one has only moved forward since.
    const previous = !cleared && waiting?.rebuild === rebuild ? waiting.status : undefined;
    if (!cleared && !previous) await clearReadiness();
    waiting = undefined;
    try {
      await record?.(status, previous);
      waiting = { rebuild, status };
    } catch {
      // Best-effort; the next call clears and records every position again.
    }
    await options.publishBlocked?.(status, signal).catch(() => {});
    throw new ProjectionRebuildBlockedError(status);
  }
  // The dispatcher's own health read, still inside exclusive(): a group the host
  // reports recovered must no longer need recovery before passes resume.
  async function settled(signal: AbortSignal): Promise<true> {
    const revision = await readInTime(signal, () => group.refreshStatus({ captureRevisionSyncToken: true }));
    for (const runner of group.subscriptionRunners) await readInTime(signal, () => runner.refreshStatus());
    if (signal.aborted) throw new Error("Native projection group recovery stopped.");
    const token = revision.revisionSyncToken;
    const status = group.getStatus();
    if (
      !token ||
      !("activeGeneration" in token) ||
      !projectionRecoveryOwned(revision, dispatch.binding.projectionRevision) ||
      revision.storedProjectionRevision !== dispatch.binding.projectionRevision ||
      revision.revisionStale ||
      revision.recoveryRequired ||
      status.recoveryRequired
    )
      throw new Error("Native projection group recovery left the group unrecovered; handback required.");
    try {
      await record?.(status);
    } catch {
      // Readiness recording is best-effort and must never fail the recovery.
    }
    return true;
  }
}

/**
 * One step of an operator's retry of one blocked stream of a natively hosted
 * group, on its host, serialized with this worker's passes. True once the retry
 * is finished: the stream resolved, or is still blocked as the TypeScript retry
 * would leave it (a failure or events deferred meanwhile). False when another
 * holder has the lease, or when the host stopped at an unfinished cascade or its
 * time limit; the caller calls again and the host continues where it stopped.
 * `progress.started` records that a step ran. A failed step throws; the operation
 * is retried like any failed one. It moves no checkpoint, so readiness is
 * untouched.
 */
export function createNativeProjectionDispatchRetry(
  dispatch: ProjectionDispatch,
  options: Readonly<{ onRetried?: (reply: Extract<RetryReply, { kind: "retry" }>) => void }> = {},
) {
  if (!dispatch.recoversNatively) throw new Error("Projection host does not recover its group.");
  return async (
    signal: AbortSignal,
    streamId: string,
    progress: RecoveryProgress = { started: false },
    checkpointKey?: string,
  ): Promise<boolean> => {
    const reply = await dispatch.exclusive(() => dispatch.retryStep(signal, streamId, checkpointKey));
    if (reply.kind === "contended") return false;
    if (reply.kind !== "retry")
      throw new Error(
        reply.overran
          ? "Native projection stream retry ran out of time on its host."
          : "Native projection stream retry failed on its host.",
      );
    progress.started = true;
    options.onRetried?.(reply);
    return reply.reason !== "cascade" && reply.reason !== "deadline";
  };
}

// A pass reads the group's checkpoints, writer receipts, source heads and revision and
// attests the host, whether or not anything happened, and a worker polls every native
// group each second. So once a pass confirms a group caught up, a poll first compares the
// shared source heads with the positions it confirmed, and passes only when one moved.
// A pass still runs this often, since only it sees a group that needs recovery or that
// another build changed while its sources are quiet. The native host's idle check sees
// those too: while it answers that all a pass read of the group is still so, the group
// goes without a pass until its host is due one.
const IDLE_PASS_INTERVAL_MS = 5_000;
// A head read that takes longer leaves the poll to a pass, which has its own time limit.
const IDLE_HEAD_READ_LIMIT_MS = 5_000;
// The blocked-stream alert ignores counts observed over 120 s ago, but a pass can wait 75 s
// for the host and then run for 75 s, behind another one. So the last counts read are
// repeated meanwhile, though not by a pump that has read none for this long.
const STATUS_REPEAT_INTERVAL_MS = 30_000;
const STATUS_REPEAT_LIMIT_MS = 300_000;
// The longest between two passes of a group with an event that waits, in polls. What it waits for
// may be done at any moment, and other independent sources go on only with its passes.
const LONGEST_WAIT_POLLS = 5;

// This pump owns no lease: the socket host acquires and releases the group. A
// group that needs recovery is handed to `recover`, which the worker wires to the
// host's own leased reset and replay (createNativeProjectionDispatchRecovery); a
// failed recovery counts as a failure and backs off like a failed pass. One that found
// the group or the host's admission held only pauses for a few polls. A rebuild that
// only a blocked stream holds open is not one: each later recovery applies the other
// streams' new events, so it is polled like a caught-up group.
export function startProjectionDispatchPump(
  options: Readonly<{
    dispatch: ProjectionDispatch;
    pollIntervalMs: number;
    workSignalStore: Pick<PostgresWorkSignalStore, "recordCheckpointReady">;
    /** A pass failed, or its readiness could not be recorded; `failure` is safe to log. */
    onFailure: (failure: PassFailure) => void;
    recover?: (signal: AbortSignal) => Promise<boolean>;
    /** `blocked` is reported once, until the group's recovery ends another way. */
    onRecovery?: (outcome: NativeRecoveryOutcome, error?: unknown) => void;
    /**
     * A pass or recovery completed or failed, for the stalled-projection alert; contention is neither.
     * `positions`: where the group's subscriptions are, when it is not this worker that reads them.
     */
    onPass?: (step: "completed" | "failed", positions?: ContextProjectionGroupStatus["subscriptions"]) => void;
    /** The group's status as last read here, for the blocked-stream alert; repeated while a pass takes long. */
    onStatus?: (status: ContextProjectionGroupStatus) => void;
    /** The native host's idle check, asked about a caught-up group before anything else reads it. */
    idle?: Pick<ProjectionIdleCheck, "unchanged">;
    /** Spreads the idle passes of groups that went quiet together; defaults to Math.random. */
    random?: () => number;
    /** Monotonic milliseconds; defaults to performance.now(). */
    now?: () => number;
  }>,
) {
  const random = options.random ?? Math.random;
  const clock = options.now ?? (() => performance.now());
  const runners = options.dispatch.group.subscriptionRunners;
  const record = createCheckpointReadinessRecorder(options.workSignalStore);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  // Passes in a row that applied nothing while an event waits for another projection.
  let waits = 0;
  // Where the last pass confirmed every subscription caught up, and until when a poll may rely on it.
  let caughtUp:
    | Readonly<{ positions: readonly bigint[]; until: number; rest?: ProjectionRest; due: number }>
    | undefined;
  // Whether a blocked stream held the group's rebuild open when a recovery last ended here.
  let blocked = false;
  let current: Promise<void>;
  async function sourcesUnmoved(positions: readonly bigint[]): Promise<boolean> {
    const limit = deadlineSignal(IDLE_HEAD_READ_LIMIT_MS);
    try {
      const heads = await raceAbort(
        Promise.all(runners.map((runner) => runner.readSharedSourceHead?.())),
        AbortSignal.any([controller.signal, limit.signal]),
        () => new Error("Projection source heads were not read in time."),
      );
      return heads.every((head, i) => head !== undefined && BigInt(head) <= positions[i]!);
    } catch {
      // The pass that follows reads the same sources and reports why it cannot.
      return false;
    } finally {
      limit.clear();
    }
  }
  // The idle check paces itself. Whatever it cannot vouch for is read here as without it.
  async function unchanged(rest: ProjectionRest | undefined): Promise<boolean> {
    if (!rest || !options.idle) return false;
    try {
      return await raceAbort(
        options.idle.unchanged(rest),
        controller.signal,
        () => new Error("Projection dispatch pump stopped."),
      );
    } catch {
      return false;
    }
  }
  function idleUntil() {
    return clock() + IDLE_PASS_INTERVAL_MS * (1 - random() / 4);
  }
  function restAt(status: ContextProjectionGroupStatus, rest?: ProjectionRest) {
    caughtUp = {
      positions: status.subscriptions.map((member) => BigInt(member.lastGlobalPosition)),
      until: idleUntil(),
      rest,
      due: clock() + (rest?.forMs ?? 0),
    };
  }
  function report(step: "completed" | "failed") {
    try {
      options.onPass?.(step);
    } catch {
      // Telemetry must not stop the pump.
    }
  }
  let observed: Readonly<{ status: ContextProjectionGroupStatus; until: number }> | undefined;
  function repeatStatus() {
    if (!observed || clock() >= observed.until) return;
    try {
      options.onStatus?.(observed.status);
    } catch {
      // Telemetry must not stop the pump.
    }
  }
  function observe(status: ContextProjectionGroupStatus) {
    observed = { status, until: clock() + STATUS_REPEAT_LIMIT_MS };
    repeatStatus();
  }
  const repeating = setInterval(repeatStatus, STATUS_REPEAT_INTERVAL_MS);
  repeating.unref?.();
  function schedule(delay: number) {
    timer = setTimeout(() => {
      current = tick();
    }, delay);
    timer.unref?.();
  }
  async function tick() {
    let delay = Math.max(1, options.pollIntervalMs);
    if (caughtUp && clock() < caughtUp.until) {
      const askedAt = clock();
      const same = await unchanged(caughtUp.rest);
      if (controller.signal.aborted) return;
      if (same) {
        caughtUp = { ...caughtUp, until: Math.min(idleUntil(), caughtUp.due) };
        // The counts last read are among what is still so.
        if (observed) observed = { ...observed, until: clock() + STATUS_REPEAT_LIMIT_MS };
        return schedule(1);
      }
      delay = Math.max(1, delay - (clock() - askedAt));
      const unmoved = await sourcesUnmoved(caughtUp.positions);
      if (controller.signal.aborted) return;
      if (unmoved) return schedule(delay);
      delay = Math.max(1, options.pollIntervalMs);
    }
    caughtUp = undefined;
    let passed = false;
    let waited = false;
    try {
      const result = await options.dispatch.pass({ signal: controller.signal });
      passed = true;
      if (controller.signal.aborted) return;
      // Even a satisfied or contended pass read the group's status.
      observe(result.after.snapshot);
      const waiting = result.kind === "applied" && "waits" in result && result.waits && result.processed === 0;
      if (result.kind !== "contended") report(waiting ? "failed" : "completed");
      if (blocked && result.kind !== "contended") {
        // The rebuild completed on another worker, so no recovery here reported it.
        blocked = false;
        options.onRecovery?.("recovered");
      }
      if (result.kind === "applied") {
        // The dispatcher tracks this write until it settles, so stop() reports
        // an uncertain drain while it can still land.
        await raceAbort(
          options.dispatch.track(() => record(result.after.snapshot, result.before.snapshot)),
          controller.signal,
          () => new Error("Projection dispatch pump stopped."),
        );
        failures = 0;
        if (waiting) {
          waited = true;
          options.onFailure({ stage: "run", cause: "waiting" });
        } else if (result.processed > 0) delay = 1;
      } else if (result.kind === "satisfied") {
        // A poll is satisfied only when no source head is past its checkpoint.
        failures = 0;
        restAt(result.after.snapshot, result.rest);
      }
      // Contended: another owner holds the group or the host's admission. That is not
      // a failure, so the poll keeps its cadence. Groups that fell behind together and
      // backed off here retried in step, and most lost the admission again each time.
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ProjectionDispatchRecoveryRequiredError && options.recover) {
        let outcome: NativeRecoveryOutcome;
        let cause: unknown;
        try {
          outcome = (await options.recover(controller.signal)) ? "recovered" : "contended";
        } catch (recoveryError) {
          // Busy: a pass or another recovery is queued here; poll again normally.
          outcome =
            recoveryError instanceof ProjectionDispatchBusyError
              ? "contended"
              : recoveryError instanceof ProjectionRebuildBlockedError
                ? "blocked"
                : "failed";
          cause = recoveryError;
        }
        if (controller.signal.aborted) return;
        // A rebuild that a blocked stream holds open has neither completed nor failed.
        if (outcome === "recovered") report("completed");
        else if (outcome === "failed") report("failed");
        // Another worker applying the other streams leaves the rebuild as blocked as it was.
        const still = blocked && (outcome === "blocked" || outcome === "contended");
        blocked = still || outcome === "blocked";
        if (!still) options.onRecovery?.(outcome, cause);
        if (blocked) {
          failures = 0;
          if (cause instanceof ProjectionRebuildBlockedError) {
            observe(cause.status);
            restAt(cause.status);
          }
        } else if (outcome === "recovered") {
          failures = 0;
          delay = 1;
        } else if (cause instanceof ProjectionHostWaitError) {
          failures = 0;
          waited = true;
        } else if (outcome === "failed") failures++;
        // Contended: not a failure, as for a pass above. After a failover every group is here
        // and backing off kept most away from the host for longer than they had waited for it.
        // Each try reads the group again, so it pauses for 2 to 6 polls. That it was read ends
        // the outage in which its passes failed, so what those had backed off to goes too.
        else {
          failures = 0;
          delay *= 2 + 4 * random();
        }
      }
      // Queued wakes already cover this horizon; retry on the normal cadence.
      else if (!(error instanceof ProjectionDispatchBusyError)) {
        waited = error instanceof ProjectionHostWaitError;
        failures = waited ? 0 : failures + 1;
        if (!passed) report("failed");
        // A pass that was refused before it began explains nothing itself.
        options.onFailure(projectionPassFailure(error) ?? describePassFailure(error, passed ? "readiness" : "attest"));
      }
    }
    if (controller.signal.aborted) return;
    waits = waited ? waits + 1 : 0;
    if (failures) delay = Math.min(60_000, delay * 2 ** Math.min(6, failures - 1));
    else if (waits) delay *= Math.min(LONGEST_WAIT_POLLS, 2 ** Math.min(6, waits - 1));
    schedule(delay);
  }
  current = tick();
  return {
    /** Resolves true only when the dispatcher confirmed a quiescent drain. */
    stop: async () => {
      controller.abort();
      clearTimeout(timer);
      clearInterval(repeating);
      const drained = await options.dispatch.stop();
      await current;
      return drained;
    },
  };
}

/**
 * Projection operation executors run in their own runner group so queued
 * recovery operations are never starved by projection-group backlog priority
 * (a single shared-loop consumer would leave retry operations queued for
 * hours). Each runner claims one operation at a time; `runnerCount` scales
 * cluster-wide concurrency, and per-projection-group leases still serialize
 * operations that target the same group.
 */
export function collectProjectionOperationRunners(
  runtime: WorkerHostRuntime,
  options: Readonly<{
    dispatches?: readonly ProjectionDispatch[];
    rebuildDispatch?: NativeProjectionRebuild;
    retryDispatch?: NativeProjectionRetry;
    controlPlane: PlatformControlPlane;
    runnerCount?: number;
    claimTtlMs?: number;
    leaseTtlMs?: number;
    leaseRenewIntervalMs?: number;
    projectionTransactionIdleTimeoutMs?: number;
    statementTimeoutMs?: number;
    cancelPollIntervalMs?: number;
    operationTimeoutMs?: number;
    rebuildOperationTimeoutMs?: number;
    maxAttempts?: number;
    retryBackoffBaseMs?: number;
    retryBackoffMaxMs?: number;
    leaseAcquireTimeoutMs?: number;
    leaseAcquireRetryIntervalMs?: number;
    workSignalStore?: Pick<PostgresWorkSignalStore, "clearCheckpointReadiness">;
    observer?: WorkerRuntimeObserver;
  }>,
): readonly WorkerRunner[] {
  const onCheckpointsReset = options.workSignalStore
    ? async (checkpointKeys: readonly string[]) => {
        await options.workSignalStore?.clearCheckpointReadiness({ checkpointKeys });
      }
    : undefined;
  assertDispatchesBound(options.dispatches, runtime.projectionGroups);
  const runnerOptions: ProjectionOperationRunnerOptions = {
    ...(options.dispatches?.length ? { dispatches: options.dispatches } : {}),
    ...(options.rebuildDispatch ? { rebuildDispatch: options.rebuildDispatch } : {}),
    ...(options.retryDispatch ? { retryDispatch: options.retryDispatch } : {}),
    controlPlane: options.controlPlane,
    claimTtlMs: options.claimTtlMs ?? DEFAULT_PROJECTION_OPERATION_CLAIM_TTL_MS,
    leaseTtlMs: options.leaseTtlMs ?? DEFAULT_PROJECTION_OPERATION_LEASE_TTL_MS,
    leaseRenewIntervalMs: options.leaseRenewIntervalMs ?? DEFAULT_PROJECTION_OPERATION_LEASE_RENEW_INTERVAL_MS,
    idleInTransactionSessionTimeoutMs:
      options.projectionTransactionIdleTimeoutMs ?? DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
    statementTimeoutMs: options.statementTimeoutMs ?? DEFAULT_PROJECTION_OPERATION_STATEMENT_TIMEOUT_MS,
    cancelPollIntervalMs: options.cancelPollIntervalMs ?? DEFAULT_PROJECTION_OPERATION_CANCEL_POLL_INTERVAL_MS,
    operationTimeoutMs: options.operationTimeoutMs ?? DEFAULT_PROJECTION_OPERATION_TIMEOUT_MS,
    rebuildOperationTimeoutMs: options.rebuildOperationTimeoutMs ?? DEFAULT_PROJECTION_OPERATION_REBUILD_TIMEOUT_MS,
    maxAttempts: options.maxAttempts ?? DEFAULT_PROJECTION_OPERATION_MAX_ATTEMPTS,
    retryBackoffBaseMs: options.retryBackoffBaseMs ?? DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_BASE_MS,
    retryBackoffMaxMs: options.retryBackoffMaxMs ?? DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_MAX_MS,
    leaseAcquireTimeoutMs: options.leaseAcquireTimeoutMs ?? DEFAULT_PROJECTION_OPERATION_LEASE_ACQUIRE_TIMEOUT_MS,
    leaseAcquireRetryIntervalMs:
      options.leaseAcquireRetryIntervalMs ?? DEFAULT_PROJECTION_OPERATION_LEASE_ACQUIRE_RETRY_INTERVAL_MS,
    onCheckpointsReset,
    observer: options.observer,
  };
  const runnerCount = Math.max(1, Math.floor(options.runnerCount ?? 1));

  return Array.from({ length: runnerCount }, (_, index) =>
    createProjectionOperationWorkerRunner(
      runtime,
      runnerOptions,
      index === 0 ? "projection-operations" : `projection-operations-${index + 1}`,
    ),
  );
}

export function createWorkerRunnerLoop(options: WorkerRunnerLoopOptions): WorkerRunnerLoop {
  const active = new Set<Promise<void>>();
  const activeAbortControllers = new Map<Promise<void>, AbortController>();
  const activeRunnerNames = new Set<string>();
  const failedRunnerBackoffs = new Map<string, Readonly<{ attempt: number; eligibleAt: number }>>();
  const reservedRunners = options.runners.filter((runner) => runner.reservedCapacity === true);
  const reservedRunnerSlots = clampReservedRunnerSlots(
    options.reservedRunnerSlots ?? 0,
    options.maxConcurrentRunners,
    reservedRunners.length,
    options.runners.length - reservedRunners.length,
  );
  const sharedRunnerSlots = options.maxConcurrentRunners - reservedRunnerSlots;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextReservedRunnerIndex = 0;
  let nextRunnerIndex = 0;
  let activeReservedSlotCount = 0;
  let activeSharedSlotCount = 0;
  let leaseMissCount = 0;
  let scheduleQueued = false;
  let turnsWithoutIdleWait = 0;
  let scheduling = false;
  let scheduleAgainAfterCurrentPass = false;
  const requestedLeaseYields = new Set<string>();
  const projectionRunnerNames = new Set(
    options.runners.filter((runner) => runner.kind === "projection-group").map((runner) => runner.name),
  );
  const pendingProjectionWakes = new Map<string, ProjectionWakePark>();
  const heldRunnerLeases = new Map<string, HeldRunnerLease>();
  const retainedProjectionLeases = new Set<HeldRunnerLease>();
  const failureBackoffBaseMs = Math.max(0, Math.floor(options.failureBackoffBaseMs ?? options.pollIntervalMs * 5));
  const failureBackoffMaxMs = Math.max(failureBackoffBaseMs, Math.floor(options.failureBackoffMaxMs ?? 30_000));
  const refreshableRunners = options.runners.filter((runner) => runner.refreshPriority);
  const priorityRefreshIntervalMs = Math.max(0, Math.floor(options.priorityRefreshIntervalMs ?? 0));
  let priorityRefreshTimer: ReturnType<typeof setInterval> | null = null;
  let priorityRefreshing = false;
  const askedRunners = options.dueRunners ? [] : options.runners.filter((runner) => runner.hasWork);
  const withWork = new Set<string>();
  const startedEarly = new Set<string>();
  const unanswered = new Set<string>();
  const turnsTaken = new Map<string, number>();
  let workTimer: ReturnType<typeof setInterval> | null = null;
  let askingForWork = false;
  let holderLifecycleErrorReported = false;
  const notifyHolderLifecycle = (runner: WorkerRunner, event: WorkerHolderLifecycleEvent): void => {
    if (runner.kind !== "projection-group" || !options.observer?.holderLifecycle) {
      return;
    }
    try {
      options.observer.holderLifecycle(event);
    } catch (error) {
      if (holderLifecycleErrorReported) {
        return;
      }
      holderLifecycleErrorReported = true;
      try {
        options.onError?.(error, runner);
      } catch {
        // Observer failures must never alter runner control flow.
      }
    }
  };
  const statusPublishState: WorkerStatusPublishState = {
    heartbeatIntervalMs: Math.max(
      0,
      Math.floor(options.statusHeartbeatIntervalMs ?? DEFAULT_WORKER_STATUS_HEARTBEAT_INTERVAL_MS),
    ),
    runnerStatuses: new Map(),
    projectionSnapshots: new Map(),
  };

  const queueImmediateSchedule = () => {
    if (stopped) {
      return;
    }
    if (scheduling) {
      scheduleAgainAfterCurrentPass = true;
      return;
    }
    if (scheduleQueued) {
      return;
    }

    scheduleQueued = true;
    const immediate = setImmediate(() => {
      scheduleQueued = false;
      schedule();
    });
    immediate.unref?.();
  };

  const releaseHeldRunnerLease = async (
    heldLease: HeldRunnerLease,
    scheduleAfterRelease = false,
    reason: WorkerHolderLifecycleReason = "stop",
  ): Promise<void> => {
    heldLease.renewal.stop();
    heldLease.abortController.abort();

    if (!heldLease.releasePromise) {
      heldLease.releasePromise = options.controlPlane.releaseLease(heldLease.lease).finally(() => {
        if (heldRunnerLeases.get(heldLease.leaseName) === heldLease) {
          heldRunnerLeases.delete(heldLease.leaseName);
        }
      });
    }

    try {
      await heldLease.releasePromise;
    } catch (error) {
      if (!heldLease.terminalEventEmitted) {
        heldLease.terminalEventEmitted = true;
        notifyHolderLifecycle(heldLease.runner, holderLifecycleEvent(heldLease, { phase: "release-failed", reason }));
      }
      throw error;
    }
    if (!heldLease.terminalEventEmitted) {
      heldLease.terminalEventEmitted = true;
      notifyHolderLifecycle(heldLease.runner, holderLifecycleEvent(heldLease, { phase: "released", reason }));
    }
    if (scheduleAfterRelease) {
      queueImmediateSchedule();
    }
  };

  const pendingWakeParkFor = (runnerName: string, now: number) => {
    const park = pendingProjectionWakes.get(runnerName);
    if (!park) return undefined;
    for (const [wakeIntentId, wake] of park.wakes) {
      if (wake.blockedUntil <= now) park.wakes.delete(wakeIntentId);
    }
    if (park.wakes.size > 0) return park;
    pendingProjectionWakes.delete(runnerName);
    requestedLeaseYields.delete(runnerName);
    return undefined;
  };

  const leaseYieldRequested = (runnerName: string) =>
    requestedLeaseYields.has(runnerName) && pendingWakeParkFor(runnerName, Date.now()) !== undefined;

  const blocksNewProjectionAcquisition = (runner: WorkerRunner, now: number) => {
    const park = pendingWakeParkFor(runner.name, now);
    return (
      park !== undefined &&
      now < park.parkUntil &&
      !heldRunnerLeases.get(createWorkerRunnerLeaseName(runner))?.renewal.isHeld()
    );
  };

  const dropHeldRunnerLeaseAfterRenewalFailure = (heldLease: HeldRunnerLease, error?: unknown): void => {
    heldLease.abortController.abort();
    notifyHolderLifecycle(heldLease.runner, holderLifecycleEvent(heldLease, { phase: "lost", reason: "renewal-loss" }));
    options.observer?.leaseRenewFailed?.({
      ...leaseEvent(options.workerId, heldLease.runner, heldLease.lease),
      ...(error === undefined ? {} : { error }),
    });
    if (heldLease.activeRunCount > 0) {
      heldLease.releaseAfterActiveRun = true;
      return;
    }

    void releaseHeldRunnerLease(heldLease, true, "renewal-loss").catch((releaseError: unknown) => {
      options.onError?.(releaseError, heldLease.runner);
    });
  };

  const acquireHeldRunnerLease = async (runner: WorkerRunner): Promise<HeldRunnerLease | null> => {
    const leaseName = createWorkerRunnerLeaseName(runner);
    const existingLease = heldRunnerLeases.get(leaseName);
    if (existingLease?.renewal.isHeld() && !existingLease.abortController.signal.aborted) {
      return existingLease;
    }
    if (existingLease) {
      await releaseHeldRunnerLease(existingLease, false, "renewal-loss");
    }

    if (blocksNewProjectionAcquisition(runner, Date.now())) return null;

    const sentAtMs = performance.now();
    const lease = await options.controlPlane.acquireLease({
      leaseName,
      ownerId: options.workerId,
      ttlMs: options.leaseTtlMs,
      metadata: { runnerKind: runner.kind },
    });
    if (!lease) {
      options.observer?.leaseMissed?.({
        workerId: options.workerId,
        runnerName: runner.name,
        runnerKind: runner.kind,
        leaseName,
      });
      return null;
    }

    const heldLease: HeldRunnerLease = {
      workerId: options.workerId,
      runner,
      leaseName,
      lease,
      abortController: new AbortController(),
      renewal: keepLeaseRenewed({
        ttlMs: options.leaseTtlMs,
        renewIntervalMs: options.leaseRenewIntervalMs,
        confirmedAtMs: sentAtMs,
        renew: () => options.controlPlane.renewLease(lease, options.leaseTtlMs),
        onLost: (error) => dropHeldRunnerLeaseAfterRenewalFailure(heldLease, error),
      }),
      activeRunCount: 0,
      releaseAfterActiveRun: false,
      lastPassSucceeded: true,
      leaseIntervalId: runner.kind === "projection-group" ? randomUUID() : "",
      acquiredAtMonotonicMs: performance.now(),
      nextPassSeq: 0,
      terminalEventEmitted: false,
    };
    heldRunnerLeases.set(leaseName, heldLease);
    notifyHolderLifecycle(runner, holderLifecycleEvent(heldLease, { phase: "acquired" }));
    return heldLease;
  };

  const scheduleTimer = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(schedule, options.pollIntervalMs);
    timer.unref?.();
  };

  /** `started`: the run has ended or is only waiting. */
  const startRunner = (runner: WorkerRunner, slotPool: "reserved" | "shared", started?: () => void) => {
    if (runner.hasWork) turnsTaken.set(runner.name, (turnsTaken.get(runner.name) ?? 0) + 1);
    const runAbortController = new AbortController();
    let completedResult: ProjectorRunResult | undefined;
    let leaseAcquired = false;
    let foundWork = false;
    let acquiredLease: HeldRunnerLease | null = null;
    const promise = acquireHeldRunnerLease(runner)
      .then<LeasedRunnerOutcome | void>((heldLease) => {
        if (!heldLease) return { leaseAcquired: false };
        const now = Date.now();
        const park = pendingWakeParkFor(runner.name, now);
        if (park) {
          // A wake may arrive while the fresh acquisition is in flight.
          if (now < park.parkUntil && heldLease.nextPassSeq === 0) {
            return releaseHeldRunnerLease(heldLease, false, "idle");
          }
          if (now >= park.parkUntil) {
            requestedLeaseYields.add(runner.name);
          }
        }
        acquiredLease = heldLease;
        return runLeasedRunner(
          options,
          runner,
          heldLease,
          releaseHeldRunnerLease,
          runAbortController.signal,
          statusPublishState,
          notifyHolderLifecycle,
          () => leaseYieldRequested(runner.name),
          started,
        );
      })
      .then((outcome) => {
        if (!outcome) return;
        if (!outcome.leaseAcquired) {
          leaseMissCount += 1;
          requestedLeaseYields.delete(runner.name);
          return;
        }
        leaseAcquired = true;
        completedResult = outcome.result;
        failedRunnerBackoffs.delete(runner.name);
      })
      .catch((error) => {
        requestedLeaseYields.delete(runner.name);
        const waits = projectionDependencyWaitEventId(error) !== null;
        const previous = failedRunnerBackoffs.get(runner.name);
        // Independent sources go on only with the group's passes.
        const attempt = waits && runner.independentSources ? 1 : (previous?.attempt ?? 0) + 1;
        const backoffMs =
          failureBackoffBaseMs <= 0
            ? 0
            : Math.min(failureBackoffMaxMs, failureBackoffBaseMs * 2 ** Math.min(attempt - 1, 10));
        failedRunnerBackoffs.set(runner.name, {
          attempt,
          eligibleAt: Date.now() + backoffMs,
        });
        // A pass held by another projection has nothing to protect while it backs off. Keeping its lease
        // would shut out the consumer that drains both projections in order, such as a release's seed.
        if (acquiredLease && runner.kind === "projection-group" && waits) {
          retainedProjectionLeases.add(acquiredLease);
        }
        options.onError?.(error, runner);
      })
      .finally(() => {
        active.delete(promise);
        activeAbortControllers.delete(promise);
        activeRunnerNames.delete(runner.name);
        if (slotPool === "reserved") {
          activeReservedSlotCount -= 1;
        } else {
          activeSharedSlotCount -= 1;
        }
        if (leaseAcquired) {
          const now = Date.now();
          const park = requestedLeaseYields.has(runner.name) ? pendingWakeParkFor(runner.name, now) : undefined;
          const yieldRequested = park !== undefined;
          // A projection-group runner that finished an idle pass (processed
          // nothing) must not keep holding the shared `projection-group:<name>`
          // lease. Two consumer classes acquire that exact lease, frequently
          // from another worker:
          // - blocked-stream retry / rebuild projection operations:
          //   while an idle holder keeps the lease, every retry fails with
          //   "Projection runner lease ... is already active" and parked poison
          //   can never be re-applied;
          // - projection WAKE runners: the hot/standard wake lanes run
          //   the group under this lease for read-after-write freshness. A
          //   hoarded idle lease forces every wake into claim/defer loops
          //   (observed live: a checkout hot intent deferred
          //   "lease was busy" every second for 3+ minutes, then completed
          //   already-satisfied) — the push-wake fast path degrades to the
          //   polling loop's rotation latency, which stretches to minutes
          //   during post-rollout replay.
          // Productive continuations reuse the lease; schedule releases a
          // retained holder only after selection leaves it inactive.
          if (
            acquiredLease &&
            (shouldYieldIdleProjectionGroupLease(runner, completedResult) ||
              (yieldRequested && acquiredLease.lastPassSucceeded))
          ) {
            // A pass at the cap gives surviving wakes a new turn from the release boundary,
            // even if the pass itself took longer than the park cap.
            if (park && now >= park.parkUntil) park.parkUntil = now + options.leaseTtlMs;
            // Release without an immediate reschedule: the group runner has no
            // work of its own, so let the normal poll tick re-run it while the
            // freed lease stays available for queued wakes and operations.
            void releaseHeldRunnerLease(acquiredLease, false, "idle").catch((error: unknown) => {
              options.onError?.(error, runner);
            });
            requestedLeaseYields.delete(runner.name);
          } else if (acquiredLease && runner.kind === "projection-group" && (completedResult?.processed ?? 0) > 0) {
            retainedProjectionLeases.add(acquiredLease);
            requestedLeaseYields.delete(runner.name);
          } else {
            requestedLeaseYields.delete(runner.name);
          }
          try {
            if (!yieldRequested && shouldRescheduleAfterCompletion(runner, completedResult)) {
              foundWork = true;
              queueImmediateSchedule();
            }
          } catch (error) {
            options.onError?.(error, runner);
          }
        }
        if (!options.skipIdleWaitAfterWork) return;
        if (foundWork) {
          turnsWithoutIdleWait = options.runners.length - 1;
        } else if (turnsWithoutIdleWait > 0) {
          // Idle, failed and leased-away passes all use up a turn.
          turnsWithoutIdleWait -= 1;
          queueImmediateSchedule();
        }
      })
      .finally(started);
    active.add(promise);
    activeAbortControllers.set(promise, runAbortController);
    activeRunnerNames.add(runner.name);
    if (slotPool === "reserved") {
      activeReservedSlotCount += 1;
    } else {
      activeSharedSlotCount += 1;
    }
  };

  // Idle-runner priority refresh (anti-starvation). A projection group that
  // fell behind WITHOUT running keeps a cached backlog of 0, so `priority()`
  // reads 0 and `selectNextRunner` never distinguishes it from a genuinely
  // caught-up group: it can only ever be a fallback, which never fires while
  // the discovery cascade holds positive priority. Re-reading the live source
  // head for such idle runners surfaces their real backlog as a positive
  // priority, so they re-enter the fair rotation and drain. This is read-only
  // (no lease, no event processing, no checkpoint advance), so exactly-once,
  // the idle-lease yield, and the wake-cohort anti-starvation are
  // all preserved.
  const refreshIdleRunnerPriorities = async (): Promise<void> => {
    if (stopped || priorityRefreshing || refreshableRunners.length === 0) {
      return;
    }
    priorityRefreshing = true;
    const now = Date.now();
    let surfacedBacklog = false;
    try {
      for (const runner of refreshableRunners) {
        if (stopped) {
          break;
        }
        // Draining runners refresh their own cache each pass, and backing-off
        // runners cannot be made eligible by a refresh, so skip both.
        if (activeRunnerNames.has(runner.name)) {
          continue;
        }
        const failedBackoff = failedRunnerBackoffs.get(runner.name);
        if (failedBackoff && failedBackoff.eligibleAt > now) {
          continue;
        }
        // Only groups that currently look caught-up (cached priority 0) can be
        // hiding orphaned backlog; positive-priority groups are already in the
        // rotation, so re-reading them would only add source-head load.
        if (resolveRunnerPriority(runner) > 0n) {
          continue;
        }
        try {
          await runner.refreshPriority?.();
        } catch (error) {
          options.onError?.(error, runner);
          continue;
        }
        if (resolveRunnerPriority(runner) > 0n) {
          surfacedBacklog = true;
        }
      }
    } finally {
      priorityRefreshing = false;
    }
    if (surfacedBacklog) {
      queueImmediateSchedule();
    }
  };

  const startPriorityRefreshTimer = () => {
    if (priorityRefreshIntervalMs <= 0 || refreshableRunners.length === 0 || priorityRefreshTimer) {
      return;
    }
    priorityRefreshTimer = setInterval(() => {
      void refreshIdleRunnerPriorities();
    }, priorityRefreshIntervalMs);
    priorityRefreshTimer.unref?.();
  };

  const mayStart = (runner: WorkerRunner) => {
    const now = Date.now();
    const eligibleAt = Math.max(failedRunnerBackoffs.get(runner.name)?.eligibleAt ?? 0, runner.notBefore?.() ?? 0);
    return !activeRunnerNames.has(runner.name) && eligibleAt <= now && !blocksNewProjectionAcquisition(runner, now);
  };

  const hasWork = async (runner: WorkerRunner): Promise<boolean> => {
    const answer = Promise.resolve()
      .then(() => runner.hasWork?.() ?? false)
      .catch(() => false)
      .finally(() => unanswered.delete(runner.name));
    unanswered.add(runner.name);
    let limit: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      limit = setTimeout(() => {
        resolve(false);
        options.onError?.(new Error("The runner did not say in time whether it has work."), runner);
      }, HAS_WORK_LIMIT_MS);
      limit.unref?.();
    });
    return await Promise.race([answer, late]).finally(() => clearTimeout(limit));
  };

  const askForWork = async (): Promise<void> => {
    if (stopped || askingForWork) return;
    askingForWork = true;
    let found = false;
    for (const runner of askedRunners) {
      const { name } = runner;
      if (stopped) break;
      if (withWork.has(name) || startedEarly.has(name) || unanswered.has(name) || !mayStart(runner)) continue;
      // Its own turn may come while the answer is on its way.
      const asked = turnsTaken.get(name);
      if (!(await hasWork(runner)) || asked !== turnsTaken.get(name)) continue;
      withWork.add(name);
      found = true;
    }
    askingForWork = false;
    if (found) queueImmediateSchedule();
  };

  /** Starts those that have work ahead of the round, which goes on where it was. */
  const startEarly = () => {
    for (const runner of askedRunners) {
      if (activeSharedSlotCount >= sharedRunnerSlots) return;
      if (!withWork.delete(runner.name) || !mayStart(runner)) continue;
      startedEarly.add(runner.name);
      startRunner(runner, "shared");
    }
  };

  const dueCandidates = new Map(options.runners.map((runner) => [runner.name, runner]));
  let startingDue = false;
  let readDueAgain = false;
  const startDueRunners = async (dueRunners: () => Promise<readonly string[]>): Promise<void> => {
    if (startingDue) {
      readDueAgain = true;
      return;
    }
    startingDue = true;
    if (timer) clearTimeout(timer);
    const due = await dueRunners().catch(() => [...dueCandidates.keys()]);
    for (const name of due) {
      if (stopped || activeSharedSlotCount >= sharedRunnerSlots) break;
      const runner = dueCandidates.get(name);
      const eligibleAt = failedRunnerBackoffs.get(name)?.eligibleAt ?? 0;
      if (!runner || activeRunnerNames.has(name) || eligibleAt > Date.now()) continue;
      // One that hangs, on a lock say, keeps its slot but not the others from starting.
      await new Promise<void>((next) => {
        const limit = setTimeout(next, DUE_RUNNER_START_LIMIT_MS);
        limit.unref?.();
        startRunner(runner, "shared", () => {
          clearTimeout(limit);
          next();
        });
      });
    }
    startingDue = false;
    if (stopped) return;
    scheduleTimer();
    if (readDueAgain) {
      readDueAgain = false;
      queueImmediateSchedule();
    }
  };

  const schedule = () => {
    if (stopped) {
      return;
    }
    if (options.dueRunners) {
      void startDueRunners(options.dueRunners);
      return;
    }

    scheduling = true;
    const now = Date.now();
    try {
      // Reserved slots fill first and accept only reserved-capacity runners, so
      // a critical runner always finds capacity no matter how busy the shared
      // class is, and shared runners can never occupy the reserved slots.
      for (
        let attempts = 0;
        attempts < reservedRunners.length && activeReservedSlotCount < reservedRunnerSlots;
        attempts += 1
      ) {
        const selection = selectNextRunner(
          reservedRunners,
          activeRunnerNames,
          failedRunnerBackoffs,
          blocksNewProjectionAcquisition,
          nextReservedRunnerIndex,
          now,
        );
        if (!selection) {
          break;
        }
        nextReservedRunnerIndex = (selection.index + 1) % reservedRunners.length;
        startRunner(selection.runner, "reserved");
      }

      startEarly();

      // The shared slots keep the original fair rotation across every runner
      // class, so reserved runners beyond their reservation compete equally and
      // the shared class is never starved by the reservation itself.
      for (
        let attempts = 0;
        attempts < options.runners.length && activeSharedSlotCount < sharedRunnerSlots;
        attempts += 1
      ) {
        const selection = selectNextRunner(
          options.runners,
          activeRunnerNames,
          failedRunnerBackoffs,
          blocksNewProjectionAcquisition,
          nextRunnerIndex,
          now,
        );
        if (!selection) {
          break;
        }
        nextRunnerIndex = (selection.index + 1) % options.runners.length;
        startedEarly.delete(selection.runner.name);
        withWork.delete(selection.runner.name);
        startRunner(selection.runner, "shared");
      }

      for (const heldLease of retainedProjectionLeases) {
        if (activeRunnerNames.has(heldLease.runner.name) || !heldLease.renewal.isHeld()) {
          retainedProjectionLeases.delete(heldLease);
          continue;
        }
        // Another runner can share this lease, including one selected above
        // whose asynchronous acquisition has not incremented activeRunCount yet.
        if (
          heldLease.activeRunCount > 0 ||
          options.runners.some(
            (runner) =>
              activeRunnerNames.has(runner.name) && createWorkerRunnerLeaseName(runner) === heldLease.leaseName,
          )
        ) {
          continue;
        }
        retainedProjectionLeases.delete(heldLease);
        void releaseHeldRunnerLease(heldLease, false, "idle").catch((error: unknown) => {
          options.onError?.(error, heldLease.runner);
        });
      }
    } finally {
      scheduling = false;
    }

    scheduleTimer();
    if (scheduleAgainAfterCurrentPass) {
      scheduleAgainAfterCurrentPass = false;
      queueImmediateSchedule();
    }
  };

  return {
    start: () => {
      startPriorityRefreshTimer();
      if (askedRunners.length > 0 && !workTimer) {
        workTimer = setInterval(() => void askForWork(), options.pollIntervalMs);
        workTimer.unref?.();
      }
      schedule();
    },
    nudge: queueImmediateSchedule,
    requestProjectionWakeLeaseHandoff: (runnerName, wake, expiresAt) => {
      const now = Date.now();
      if (stopped || !projectionRunnerNames.has(runnerName) || !Number.isFinite(expiresAt) || expiresAt <= now) return;

      const park = pendingWakeParkFor(runnerName, now) ?? { parkUntil: now + options.leaseTtlMs, wakes: new Map() };
      const existing = park.wakes.get(wake.wakeIntentId);
      if (existing && existing.requiredPosition >= wake.requiredPosition) return;
      park.wakes.set(wake.wakeIntentId, {
        requiredPosition: wake.requiredPosition,
        blockedUntil: Math.min(expiresAt, now + options.leaseTtlMs),
      });
      pendingProjectionWakes.set(runnerName, park);

      const heldLease = [...heldRunnerLeases.values()].find(
        (candidate) => candidate.runner.name === runnerName && candidate.renewal.isHeld(),
      );
      if (activeRunnerNames.has(runnerName)) {
        requestedLeaseYields.add(runnerName);
      } else if (heldLease && heldLease.activeRunCount === 0 && heldLease.lastPassSucceeded) {
        retainedProjectionLeases.delete(heldLease);
        void releaseHeldRunnerLease(heldLease, false, "idle").catch((error: unknown) => {
          options.onError?.(error, heldLease.runner);
        });
      }
    },
    completeProjectionWakeLeaseHandoff: (runnerName, wake) => {
      const wakes = pendingWakeParkFor(runnerName, Date.now())?.wakes;
      if (wakes?.get(wake.wakeIntentId)?.requiredPosition === wake.requiredPosition) {
        wakes.delete(wake.wakeIntentId);
        if (wakes.size === 0) {
          pendingProjectionWakes.delete(runnerName);
          requestedLeaseYields.delete(runnerName);
          queueImmediateSchedule();
        }
      }
    },
    stop: async () => {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (priorityRefreshTimer) {
        clearInterval(priorityRefreshTimer);
        priorityRefreshTimer = null;
      }
      if (workTimer) {
        clearInterval(workTimer);
        workTimer = null;
      }
      for (const abortController of activeAbortControllers.values()) {
        abortController.abort(new WorkerStoppedError());
      }
      await Promise.allSettled([...active]);
      await Promise.allSettled([...heldRunnerLeases.values()].map((heldLease) => releaseHeldRunnerLease(heldLease)));
    },
    status: () => ({
      workerId: options.workerId,
      activeRunnerCount: active.size,
      activeReservedSlotCount: activeReservedSlotCount,
      reservedRunnerSlots,
      leaseMissCount,
      stopped,
    }),
  };
}

function shouldRescheduleAfterCompletion(runner: WorkerRunner, result?: ProjectorRunResult): boolean {
  if (!result) {
    return false;
  }

  return result.processed > 0 || runner.rescheduleOnCompletion?.(result) === true;
}

// Projection wake runners and blocked-stream retry / rebuild
// projection operations acquire the same `projection-group:<name>`
// lease that the continuously scheduled projection-group runner holds. A group
// runner whose pass processed nothing has no work of its own, so it must
// release that lease instead of hoarding it: a hoarded idle lease starves
// every wake into claim/defer loops (read-after-write freshness degrades to
// the polling loop's rotation latency, which stretches to minutes during
// post-rollout replay) and blocks queued recovery operations. This
// deliberately reverses the earlier hold-when-idle-and-healthy behavior —
// holding N idle leases costs a renewal per lease every renew interval while
// denying the wake fast path entirely, so releasing is cheaper AND correct. A
// group that actually advanced (processed > 0) keeps its lease and reschedules
// immediately, so active backlog draining is never churned.
function shouldYieldIdleProjectionGroupLease(runner: WorkerRunner, result?: ProjectorRunResult): boolean {
  return runner.kind === "projection-group" && result !== undefined && result.processed === 0;
}

function clampReservedRunnerSlots(
  requestedSlots: number,
  maxConcurrentRunners: number,
  reservedRunnerCount: number,
  sharedRunnerCount: number,
): number {
  const maxReservableSlots = sharedRunnerCount > 0 ? maxConcurrentRunners - 1 : maxConcurrentRunners;
  return Math.max(0, Math.min(Math.floor(requestedSlots), reservedRunnerCount, maxReservableSlots));
}

function selectNextRunner(
  runners: readonly WorkerRunner[],
  activeRunnerNames: ReadonlySet<string>,
  failedRunnerBackoffs: ReadonlyMap<string, Readonly<{ eligibleAt: number }>>,
  blocksNewProjectionAcquisition: (runner: WorkerRunner, now: number) => boolean,
  startIndex: number,
  now: number,
): Readonly<{ runner: WorkerRunner; index: number }> | null {
  let fallback: Readonly<{ runner: WorkerRunner; index: number }> | null = null;

  for (let offset = 0; offset < runners.length; offset += 1) {
    const index = (startIndex + offset) % runners.length;
    const runner = runners[index];
    if (activeRunnerNames.has(runner.name) || blocksNewProjectionAcquisition(runner, now)) {
      continue;
    }
    const failedBackoff = failedRunnerBackoffs.get(runner.name);
    if ((failedBackoff && failedBackoff.eligibleAt > now) || (runner.notBefore?.() ?? 0) > now) {
      continue;
    }

    const priority = resolveRunnerPriority(runner);
    if (priority > 0n) {
      return { runner, index };
    }

    if (!fallback) {
      fallback = { runner, index };
    }
  }

  return fallback;
}

function resolveRunnerPriority(runner: WorkerRunner): bigint {
  try {
    const priority = runner.priority?.() ?? 0;
    return BigInt(priority);
  } catch {
    return 0n;
  }
}

async function maybeRecordRunnerStatus(
  options: WorkerRunnerLoopOptions,
  publishState: WorkerStatusPublishState,
  input: RunnerStatusPublication,
  publishOptions: Readonly<{ force?: boolean }> = {},
): Promise<void> {
  const fingerprint = stableJsonFingerprint({
    runnerName: input.runnerName,
    runnerKind: input.runnerKind,
    state: input.state,
    lastProcessed: input.lastProcessed ?? null,
    lastError: input.lastError ?? null,
  });
  const previous = publishState.runnerStatuses.get(input.runnerName);
  const nowMs = Date.now();
  const heartbeatDue = previous !== undefined && nowMs - previous.publishedAtMs >= publishState.heartbeatIntervalMs;
  const shouldPublish =
    publishOptions.force === true ||
    previous === undefined ||
    heartbeatDue ||
    (input.state === "running"
      ? previous.state !== "running" && previous.state !== "caught-up"
      : previous.fingerprint !== fingerprint);

  if (!shouldPublish) {
    return;
  }

  await options.controlPlane.recordRunnerStatus(input);
  publishState.runnerStatuses.set(input.runnerName, {
    fingerprint,
    state: input.state,
    publishedAtMs: nowMs,
  });
}

async function maybeRecordProjectionStatusSnapshot(
  options: WorkerRunnerLoopOptions,
  publishState: WorkerStatusPublishState,
  input: ProjectionStatusPublication,
  publishOptions: Readonly<{ force?: boolean }> = {},
): Promise<void> {
  const fingerprint = stableJsonFingerprint({
    projectionKey: input.projectionKey,
    targetContextName: input.targetContextName,
    projectionName: input.projectionName,
    runnerName: input.runnerName,
    status: input.status,
  });
  const previous = publishState.projectionSnapshots.get(input.projectionKey);
  const nowMs = Date.now();
  const heartbeatDue = previous !== undefined && nowMs - previous.publishedAtMs >= publishState.heartbeatIntervalMs;
  if (
    publishOptions.force !== true &&
    previous !== undefined &&
    previous.fingerprint === fingerprint &&
    !heartbeatDue
  ) {
    return;
  }

  await options.controlPlane.recordProjectionStatusSnapshot(input);
  publishState.projectionSnapshots.set(input.projectionKey, {
    fingerprint,
    publishedAtMs: nowMs,
  });
}

function stableJsonFingerprint(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entryValue]) => [key, sortJsonValue(entryValue)]),
  );
}

async function runLeasedRunner(
  options: WorkerRunnerLoopOptions,
  runner: WorkerRunner,
  heldLease: HeldRunnerLease,
  releaseHeldRunnerLease: (
    heldLease: HeldRunnerLease,
    scheduleAfterRelease?: boolean,
    reason?: WorkerHolderLifecycleReason,
  ) => Promise<void>,
  runSignal?: AbortSignal,
  statusPublishState?: WorkerStatusPublishState,
  notifyHolderLifecycle?: (runner: WorkerRunner, event: WorkerHolderLifecycleEvent) => void,
  leaseYieldRequested?: () => boolean,
  waiting?: () => void,
): Promise<LeasedRunnerOutcome> {
  if (runSignal?.aborted) {
    return { leaseAcquired: true };
  }

  const lease = heldLease.lease;
  heldLease.activeRunCount += 1;
  const abortController = new AbortController();
  const abortForStop = () => abortController.abort(runSignal?.reason);
  const abortForLeaseLoss = () => abortController.abort();
  if (runSignal?.aborted) {
    abortForStop();
  } else {
    runSignal?.addEventListener("abort", abortForStop, { once: true });
  }
  if (heldLease.abortController.signal.aborted) {
    abortController.abort();
  } else {
    heldLease.abortController.signal.addEventListener("abort", abortForLeaseLoss, { once: true });
  }
  const stoppedCooperatively = () => runSignal?.aborted === true && abortController.signal.aborted;
  const heldLeaseLost = () => !heldLease.renewal.isHeld() || heldLease.abortController.signal.aborted;
  const throwIfLeaseLost = () => {
    if (heldLeaseLost() || abortController.signal.aborted) {
      throw new WorkerLeaseLostError(lease.leaseName);
    }
  };
  const publishState = statusPublishState ?? {
    heartbeatIntervalMs: DEFAULT_WORKER_STATUS_HEARTBEAT_INTERVAL_MS,
    runnerStatuses: new Map<string, PublishedFingerprint>(),
    projectionSnapshots: new Map<string, PublishedFingerprint>(),
  };
  const passSeq = ++heldLease.nextPassSeq;
  let passSucceeded = false;
  let result: ProjectorRunResult | undefined;
  // Cancellation wins over lease loss, which wins over the run result: a stop
  // or renewal loss during final status publication remains observable even
  // when the runner already returned successfully.
  const observedOutcome = (succeeded: boolean): WorkerHolderLifecycleOutcome =>
    stoppedCooperatively() ? "cancelled" : heldLeaseLost() ? "lease-lost" : succeeded ? "success" : "error";

  try {
    notifyHolderLifecycle?.(runner, holderLifecycleEvent(heldLease, { phase: "pass-start", passSeq }));
    await maybeRecordRunnerStatus(options, publishState, {
      runnerName: runner.name,
      runnerKind: runner.kind,
      state: "running",
      ownerId: lease.ownerId,
      fencingToken: lease.fencingToken,
    });

    throwIfLeaseLost();

    const runnerContext: ProjectionRunContext = {
      ownerId: lease.ownerId,
      fencingToken: lease.fencingToken,
      signal: abortController.signal,
      idleInTransactionSessionTimeoutMs:
        options.projectionTransactionIdleTimeoutMs ?? DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
      throwIfLeaseLost,
      ...(waiting ? { waiting } : {}),
    };
    notifyHolderLifecycle?.(runner, holderLifecycleEvent(heldLease, { phase: "run-start", passSeq }));
    try {
      result = await runner.runOnce(runnerContext);
    } finally {
      notifyHolderLifecycle?.(
        runner,
        holderLifecycleEvent(heldLease, { phase: "run-end", passSeq, outcome: observedOutcome(result !== undefined) }),
      );
    }
    throwIfLeaseLost();
    const projectionStatusSnapshot = runner.projectionStatusSnapshot?.();
    if (projectionStatusSnapshot) {
      try {
        options.observer?.projectionStatusObserved?.(projectionStatusSnapshot);
      } catch {
        // Telemetry must not fail an already-completed projection pass.
      }
    }
    options.observer?.runnerCompleted?.({
      ...leaseEvent(options.workerId, runner, lease),
      processed: result.processed,
      state: result.state,
      operationId: runnerContext.operationId,
    });
    const state = result.state === "degraded" ? "degraded" : result.processed > 0 ? "running" : "caught-up";

    throwIfLeaseLost();
    await maybeRecordRunnerStatus(
      options,
      publishState,
      {
        runnerName: runner.name,
        runnerKind: runner.kind,
        state,
        ownerId: lease.ownerId,
        fencingToken: lease.fencingToken,
        lastProcessed: result.processed,
        lastError:
          state === "degraded"
            ? `${projectionStatusSnapshot?.handlerKind === "reaction" ? "Reaction" : "Projection"} has ${
                result.blockedStreams ?? 0
              } blocked stream(s) and ${result.poisonEvents ?? 0} poison event(s).`
            : null,
      },
      { force: result.processed > 0 || state === "degraded" },
    );

    if (projectionStatusSnapshot) {
      throwIfLeaseLost();
      await maybeRecordProjectionStatusSnapshot(
        options,
        publishState,
        {
          projectionKey: `${projectionStatusSnapshot.targetContextName}.${projectionStatusSnapshot.projectionName}`,
          targetContextName: projectionStatusSnapshot.targetContextName,
          projectionName: projectionStatusSnapshot.projectionName,
          runnerName: runner.name,
          ownerId: lease.ownerId,
          fencingToken: lease.fencingToken,
          status: projectionStatusSnapshot as unknown as Record<string, unknown>,
        },
        { force: result.processed > 0 || state === "degraded" },
      );
    }
    passSucceeded = true;
    return { leaseAcquired: true, result };
  } catch (error) {
    if (stoppedCooperatively()) {
      return { leaseAcquired: true };
    }
    if (heldLeaseLost()) {
      return { leaseAcquired: true };
    }
    options.observer?.runnerFailed?.({
      ...leaseEvent(options.workerId, runner, lease),
      error,
    });
    if (!abortController.signal.aborted) {
      await maybeRecordRunnerStatus(
        options,
        publishState,
        {
          runnerName: runner.name,
          runnerKind: runner.kind,
          state: "error",
          ownerId: lease.ownerId,
          fencingToken: lease.fencingToken,
          lastError: error instanceof Error ? error.message : String(error),
        },
        { force: true },
      );
    }
    throw error;
  } finally {
    heldLease.lastPassSucceeded = passSucceeded;
    notifyHolderLifecycle?.(
      runner,
      holderLifecycleEvent(heldLease, {
        phase: "pass-end",
        passSeq,
        outcome: observedOutcome(passSucceeded),
        disposition: heldLeaseLost()
          ? "lost"
          : stoppedCooperatively() ||
              (passSucceeded &&
                (shouldYieldIdleProjectionGroupLease(runner, result) || leaseYieldRequested?.() === true))
            ? "release-pending"
            : "retained",
        ...(result === undefined ? {} : { processed: result.processed }),
      }),
    );
    runSignal?.removeEventListener("abort", abortForStop);
    heldLease.abortController.signal.removeEventListener("abort", abortForLeaseLoss);
    heldLease.activeRunCount = Math.max(0, heldLease.activeRunCount - 1);
    if (heldLease.releaseAfterActiveRun && heldLease.activeRunCount === 0) {
      await releaseHeldRunnerLease(heldLease, true, "renewal-loss");
    }
  }

  return { leaseAcquired: true };
}

export class ProjectionGroupRevisionStaleError extends Error {
  constructor(group: Pick<ContextProjectionGroup, "targetContextName" | "projectionName">) {
    super(
      `Projection group '${group.targetContextName}.${group.projectionName}' has a stale revision pending rebuild.`,
    );
    this.name = "ProjectionGroupRevisionStaleError";
  }
}

export function createCheckpointReadinessRecorder(
  workSignalStore: Pick<PostgresWorkSignalStore, "recordCheckpointReady">,
): (status: ContextProjectionGroupStatus, previousStatus?: ContextProjectionGroupStatus) => Promise<void> {
  return async (status, previousStatus) => {
    const previousPositions = new Map(
      (previousStatus?.subscriptions ?? []).map((subscription) => [
        subscription.checkpointKey,
        BigInt(subscription.lastGlobalPosition),
      ]),
    );

    for (const subscription of status.subscriptions) {
      const previousPosition = previousPositions.get(subscription.checkpointKey);
      if (previousPosition !== undefined && BigInt(subscription.lastGlobalPosition) <= previousPosition) {
        continue;
      }

      await workSignalStore.recordCheckpointReady({
        checkpointKey: subscription.checkpointKey,
        sourceContextName: subscription.sourceContextName,
        targetContextName: subscription.targetContextName,
        projectionName: subscription.projectionName,
        readyPosition: subscription.lastGlobalPosition,
        metadata: { recordedBy: "projection-poll" },
      });
    }
  };
}

export function createProjectionGroupWorkerRunner(
  group: ContextProjectionGroup,
  options: Readonly<{
    idleInTransactionSessionTimeoutMs?: number;
    revisionStaleBehavior?: "reset" | "reject";
    onCheckpointsAdvanced?: (
      status: ContextProjectionGroupStatus,
      previousStatus?: ContextProjectionGroupStatus,
    ) => Promise<void>;
    onCheckpointsReset?: (checkpointKeys: readonly string[]) => Promise<void>;
  }> = {},
): WorkerRunner {
  const revisionStaleBehavior = options.revisionStaleBehavior ?? "reset";
  const idleInTransactionSessionTimeoutMs =
    options.idleInTransactionSessionTimeoutMs ?? DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS;
  let revisionSyncToken: Parameters<ContextProjectionGroup["markRevisionSynced"]>[0];
  let hasRevisionSyncToken = false;

  return {
    name: createProjectionGroupRunnerName(group),
    kind: "projection-group",
    priority: () => BigInt(group.getStatus().outstandingEventCount),
    refreshPriority: async () => {
      // Re-read the live source head for every subscription so
      // `group.getStatus().outstandingEventCount` (this runner's priority)
      // reflects backlog that accrued while the group sat idle. Read-only,
      // mirroring `refreshProjectionGroupStatuses`; never runs a projection.
      await group.refreshStatus();
      for (const subscriptionRunner of group.subscriptionRunners) {
        await subscriptionRunner.refreshStatus();
      }
    },
    projectionStatusSnapshot: () => group.getStatus(),
    independentSources: group.independentSources,
    runOnce: async (context) => {
      const runContext: ProjectionRunContext = {
        ...context,
        // A tail with no events for this group is saved at once. Left unsaved, it reads as
        // backlog, so the loop leases and runs the group again until the save is due.
        settleIdleCheckpoints: context?.settleIdleCheckpoints ?? true,
        idleInTransactionSessionTimeoutMs:
          context?.idleInTransactionSessionTimeoutMs ?? idleInTransactionSessionTimeoutMs,
      };
      try {
        runContext.throwIfLeaseLost?.();
        const refreshedStatus = await group.refreshStatus({ captureRevisionSyncToken: true });
        if (!hasRevisionSyncToken) {
          revisionSyncToken = refreshedStatus.revisionSyncToken;
          hasRevisionSyncToken = true;
        }
        if (refreshedStatus.revisionStale && revisionStaleBehavior === "reject") {
          throw new ProjectionGroupRevisionStaleError(group);
        }
        let recoveryRequired = refreshedStatus.recoveryRequired === true;
        if (!recoveryRequired && group.getStatus().recoveryRequired) {
          // The members' cached flags can come from a refresh made without the lease, before another
          // worker recovered the group. Decide on what each reread returns, not on the cache: such a
          // refresh can still end after this one. A needless reset would repeat a reaction's effects.
          for (const subscriptionRunner of group.subscriptionRunners) {
            const member = await subscriptionRunner.refreshStatus();
            recoveryRequired = member.recoveryRequired === true || recoveryRequired;
          }
        }
        const status = { ...refreshedStatus, recoveryRequired };
        const resumableRebuild =
          refreshedStatus.rebuildingProjectionRevision === group.projectionRevision &&
          refreshedStatus.revisionSyncToken != null &&
          "generation" in refreshedStatus.revisionSyncToken;
        const rebuildRequired = status.revisionStale || refreshedStatus.rebuildingProjectionRevision !== undefined;
        if (status.recoveryRequired || (rebuildRequired && !resumableRebuild)) {
          runContext.throwIfLeaseLost?.();
          revisionSyncToken = await resetProjectionGroup(group, runContext);
          if (options.onCheckpointsReset) {
            try {
              await options.onCheckpointsReset(group.subscriptionRunners.map((runner) => runner.checkpointKey));
            } catch {
              // Readiness clearing is best-effort; the bounded readiness TTL
              // still reaps stale rows.
            }
          }
        }

        let processed = 0;
        let lastGlobalPosition = ZERO_GLOBAL_POSITION;
        let blockedStreams = 0;
        let poisonEvents = 0;

        const { results, wait } = group.independentSources
          ? await runIndependentSubscriptionRunners(group.subscriptionRunners, runContext)
          : { results: await runSubscriptionRunnersByOrder(group.subscriptionRunners, runContext), wait: undefined };
        for (const result of results) {
          processed += result.processed;
          lastGlobalPosition = maxGlobalPosition(lastGlobalPosition, result.lastGlobalPosition);
          blockedStreams += result.blockedStreams ?? 0;
          poisonEvents += result.poisonEvents ?? 0;
        }

        if (processed === 0 && blockedStreams === 0 && wait === undefined) {
          runContext.throwIfLeaseLost?.();
          await group.markRevisionSynced(revisionSyncToken, runContext);
          revisionSyncToken = undefined;
          hasRevisionSyncToken = false;
        }

        if ((processed > 0 || wait !== undefined) && options.onCheckpointsAdvanced) {
          try {
            await options.onCheckpointsAdvanced(group.getStatus(), status);
          } catch {
            // Readiness recording is best-effort and must never fail the run.
          }
        }
        // While its other sources have something to apply, the group goes on like any that is
        // behind. A pass that found nothing else ends as what it is.
        if (wait !== undefined && processed === 0) throw wait;

        return {
          processed,
          lastGlobalPosition,
          state: blockedStreams > 0 ? "degraded" : processed > 0 ? "running" : "caught-up",
          blockedStreams,
          poisonEvents,
        };
      } catch (error) {
        revisionSyncToken = undefined;
        hasRevisionSyncToken = false;
        throw error;
      }
    },
  };
}

/** Set once an operator's rebuild has started (or continued) on the host. */
export type RecoveryProgress = { started: boolean };

/**
 * One native recovery call for a dispatched group (see
 * createNativeProjectionDispatchRecovery), as main.ts wires it with its fallback.
 */
export type NativeProjectionRebuild = (
  dispatch: ProjectionDispatch,
  signal: AbortSignal,
  request: RecoveryRequest,
  progress: RecoveryProgress,
) => Promise<boolean>;

/**
 * One native retry step of a blocked stream (see createNativeProjectionDispatchRetry);
 * `checkpointKey` names the subscription whose stream it is.
 */
export type NativeProjectionRetry = (
  dispatch: ProjectionDispatch,
  signal: AbortSignal,
  streamId: string,
  progress: RecoveryProgress,
  checkpointKey: string,
) => Promise<boolean>;

type ProjectionOperationRunnerOptions = Readonly<{
  dispatches?: readonly ProjectionDispatch[];
  /** Rebuilds a dispatched group on its host; without it, operations on one refuse. */
  rebuildDispatch?: NativeProjectionRebuild;
  /** Retries a blocked stream of a dispatched group on its host; without it, the retry refuses. */
  retryDispatch?: NativeProjectionRetry;
  controlPlane: PlatformControlPlane;
  claimTtlMs: number;
  leaseTtlMs: number;
  leaseRenewIntervalMs: number;
  idleInTransactionSessionTimeoutMs: number;
  statementTimeoutMs: number;
  cancelPollIntervalMs: number;
  operationTimeoutMs: number;
  rebuildOperationTimeoutMs: number;
  maxAttempts: number;
  retryBackoffBaseMs: number;
  retryBackoffMaxMs: number;
  leaseAcquireTimeoutMs: number;
  leaseAcquireRetryIntervalMs: number;
  onCheckpointsReset?: (checkpointKeys: readonly string[]) => Promise<void>;
  observer?: WorkerRuntimeObserver;
}>;

function createProjectionOperationWorkerRunner(
  runtime: WorkerHostRuntime,
  options: ProjectionOperationRunnerOptions,
  runnerName = "projection-operations",
): WorkerRunner {
  return {
    name: runnerName,
    kind: "job",
    priority: () => 0,
    runOnce: async (context) => {
      const ownerId = context?.ownerId ?? "projection-operation-worker";
      const operation = await options.controlPlane.claimProjectionOperation({
        ownerId,
        claimTtlMs: options.claimTtlMs,
        maxAttempts: options.maxAttempts,
        retryBackoffBaseMs: options.retryBackoffBaseMs,
        retryBackoffMaxMs: options.retryBackoffMaxMs,
      });

      if (!operation) {
        return {
          processed: 0,
          lastGlobalPosition: ZERO_GLOBAL_POSITION,
          state: "caught-up",
        };
      }

      if (!operation.claimFencingToken) {
        throw new Error(`Projection operation '${operation.operationId}' was claimed without a fencing token.`);
      }

      try {
        options.observer?.projectionOperationStarted?.(
          projectionOperationEvent(operation, ownerId, operation.claimFencingToken),
        );
        if (options.dispatches?.length) {
          assertDispatchesBound(options.dispatches, runtime.projectionGroups);
          // Preflight the whole context, before even the first sibling reset.
          const retried =
            operation.operationKind === "retry-blocked-stream"
              ? findProjectionGroupForProjectionKey(
                  runtime,
                  requireProjectionOperationField(operation, "projectionKey"),
                )
              : undefined;
          const touched = options.dispatches.filter((selected) =>
            operation.operationKind === "retry-blocked-stream"
              ? retried === selected.group
              : operation.contextName === selected.binding.targetContextName &&
                (operation.operationKind === "rebuild-context" ||
                  operation.projectionName === selected.binding.projectionName),
          );
          // A rebuild or a blocked-stream retry runs on the host when it
          // recovers the group itself.
          const native =
            (operation.operationKind === "retry-blocked-stream"
              ? options.retryDispatch !== undefined
              : options.rebuildDispatch !== undefined) && touched.every((selected) => selected.recoversNatively);
          if (touched.length > 0 && !native) throw new Error("Native projection selected: handback required.");
        }
        const runningProgress = {
          ...operation.progress,
          state: "running",
        };
        const claimSentAtMs = performance.now();
        await requireProjectionOperationClaim(
          options.controlPlane.recordProjectionOperationProgress({
            operationId: operation.operationId,
            ownerId,
            fencingToken: operation.claimFencingToken,
            claimTtlMs: options.claimTtlMs,
            progress: runningProgress,
          }),
          operation.operationId,
        );
        await runProjectionOperationWithRenewedClaim(
          runtime,
          options,
          operation,
          ownerId,
          runnerName,
          runningProgress,
          claimSentAtMs,
          context,
        );
        await requireProjectionOperationClaim(
          options.controlPlane.completeProjectionOperation({
            operationId: operation.operationId,
            ownerId,
            fencingToken: operation.claimFencingToken,
            result: {
              state: "completed",
            },
          }),
          operation.operationId,
        );
        options.observer?.projectionOperationCompleted?.(
          projectionOperationEvent({ ...operation, state: "succeeded" }, ownerId, operation.claimFencingToken),
        );

        return {
          processed: 1,
          lastGlobalPosition: ZERO_GLOBAL_POSITION,
          state: "running",
        };
      } catch (error) {
        const latestOperation = await options.controlPlane
          .getProjectionOperation(operation.operationId)
          .catch(() => null);
        if (latestOperation?.state === "cancel_requested") {
          const cancelled = await options.controlPlane
            .completeProjectionOperation({
              operationId: operation.operationId,
              ownerId,
              fencingToken: operation.claimFencingToken,
              result: {
                state: "cancelled",
                message: error instanceof Error ? error.message : String(error),
              },
            })
            .catch(() => false);
          if (cancelled) {
            options.observer?.projectionOperationCompleted?.(
              projectionOperationEvent({ ...operation, state: "cancelled" }, ownerId, operation.claimFencingToken),
            );
            return {
              processed: 1,
              lastGlobalPosition: ZERO_GLOBAL_POSITION,
              state: "degraded",
            };
          }
          throw error;
        }

        // Lease contention is transient (the group runner yields its lease
        // between idle passes) and an execution-deadline timeout is a symptom
        // of a slow-but-progressing pass (a large blocked stream, momentary DB
        // slowness), not a poison payload: both requeue with backoff so the
        // charged attempt budget bounds them and the dead-letter sweep
        // quarantines a persistently-hung operation once its attempts are
        // exhausted. Making a timeout retryable is what actually unpins the
        // executor in flight — a hung operation aborts at its deadline, frees
        // its claim + the shared projection-group lease, and lets younger
        // operations and the scheduled group runner proceed while it backs off.
        // A lost lease or claim and a transient database error are bounded the
        // same way. Every other failure is terminal.
        // A stopping worker (deploy, scale-down) hands the operation back and
        // refunds the attempt: the stop is not the operation's failure.
        const stopping = stoppedByWorker(context?.signal);
        const retryable =
          stopping || (isRetryableProjectionOperationError(error) && operation.attemptCount < options.maxAttempts);
        // The failure write is best-effort: if the claim was already lost
        // (expired TTL, fencing race, worker restart) the write returns false
        // and the operation stays reclaimable — its attempt was charged at
        // claim time, so the backoff horizon and attempt cap still bound it.
        // Never let a lost failure write mask the original error (a masked
        // claim-loss failure leaves the operation pinned in `running` with no
        // recorded error).
        const recorded = await options.controlPlane
          .failProjectionOperation({
            operationId: operation.operationId,
            ownerId,
            fencingToken: operation.claimFencingToken,
            error: {
              message: error instanceof Error ? error.message : String(error),
            },
            retryable,
            refundAttempt: stopping,
            retryBackoffBaseMs: options.retryBackoffBaseMs,
            retryBackoffMaxMs: options.retryBackoffMaxMs,
          })
          .catch(() => false);
        options.observer?.projectionOperationFailed?.({
          ...projectionOperationEvent(
            { ...operation, state: recorded && retryable ? "queued" : "failed" },
            ownerId,
            operation.claimFencingToken,
          ),
          error,
        });
        throw error;
      }
    },
  };
}

async function runProjectionOperationWithRenewedClaim(
  runtime: WorkerHostRuntime,
  options: ProjectionOperationRunnerOptions,
  operation: ProjectionOperationRecord,
  ownerId: string,
  runnerName: string,
  progress: Record<string, unknown>,
  claimSentAtMs: number,
  runnerContext?: ProjectionRunContext,
): Promise<void> {
  const fencingToken = operation.claimFencingToken;
  if (!fencingToken) {
    throw new Error(`Projection operation '${operation.operationId}' is missing its claim fencing token.`);
  }

  const abortController = new AbortController();
  const abortFromParent = () => abortController.abort();
  runnerContext?.signal?.addEventListener("abort", abortFromParent, { once: true });

  const throwIfOperationClaimLost = () => {
    runnerContext?.throwIfLeaseLost?.();
    if (!claim.isHeld() || abortController.signal.aborted) {
      throw new ProjectionOperationInterruptedError(`Projection operation '${operation.operationId}' claim was lost.`);
    }
  };
  const claim = keepLeaseRenewed({
    ttlMs: options.claimTtlMs,
    renewIntervalMs: Math.max(1_000, Math.min(options.leaseRenewIntervalMs, Math.floor(options.claimTtlMs / 3))),
    confirmedAtMs: claimSentAtMs,
    renew: async () => {
      throwIfOperationClaimLost();
      return options.controlPlane.recordProjectionOperationProgress({
        operationId: operation.operationId,
        ownerId,
        fencingToken,
        claimTtlMs: options.claimTtlMs,
        progress,
      });
    },
    onLost: () => abortController.abort(),
  });

  const operationContext: ProjectionRunContext = {
    ...runnerContext,
    signal: abortController.signal,
    throwIfLeaseLost: throwIfOperationClaimLost,
  };

  // Execution deadline: without one, a hung operation renews its claim
  // forever and pins its executor runner — the single-consumer jam class
  // where one operation stays `running` for hours while the queue backs
  // up. On timeout the claim stops renewing, the run context aborts, and the
  // still-valid claim records the timeout as the operation's failure.
  const operationTimeoutMs =
    operation.operationKind === "rebuild-projection-group" || operation.operationKind === "rebuild-context"
      ? options.rebuildOperationTimeoutMs
      : options.operationTimeoutMs;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    const workPromise = runProjectionOperation(runtime, options, operation, ownerId, runnerName, operationContext);
    // If the deadline wins the race, the leaked work promise settles later
    // (or never); mark its eventual rejection as handled so a hung apply path
    // cannot crash the process.
    workPromise.catch(() => undefined);
    await Promise.race([
      workPromise,
      new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => {
          abortController.abort();
          reject(new ProjectionOperationTimedOutError(operation.operationId, operationTimeoutMs));
        }, operationTimeoutMs);
        timeoutTimer.unref?.();
      }),
    ]);
    throwIfOperationClaimLost();
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    claim.stop();
    runnerContext?.signal?.removeEventListener("abort", abortFromParent);
    abortController.abort();
  }
}

async function runProjectionOperation(
  runtime: WorkerHostRuntime,
  options: ProjectionOperationRunnerOptions,
  operation: ProjectionOperationRecord,
  ownerId: string,
  runnerName: string,
  runnerContext?: ProjectionRunContext,
): Promise<void> {
  runnerContext?.throwIfLeaseLost?.();
  // Operation claims remain owned by the worker, while each operation runner
  // gets its own group-lease owner so a same-worker runner cannot fence a
  // scheduled pass or another operation runner.
  const groupLeaseOwnerId = `${ownerId}:${runnerName}`;

  if (operation.operationKind === "rebuild-projection-group") {
    const projectionName = requireProjectionOperationField(operation, "projectionName");
    const selected = options.dispatches?.find(
      (dispatch) =>
        dispatch.binding.targetContextName === operation.contextName &&
        dispatch.binding.projectionName === projectionName,
    );
    if (selected) {
      await rebuildDispatchedGroup(selected, operation.operationId, options, runnerContext);
      return;
    }
    await runWithRenewedLease(
      options.controlPlane,
      {
        leaseName: createProjectionGroupRunnerLeaseName({
          targetContextName: operation.contextName,
          projectionName,
        }),
        ownerId: groupLeaseOwnerId,
        ttlMs: options.leaseTtlMs,
        renewIntervalMs: options.leaseRenewIntervalMs,
        acquireTimeoutMs: options.leaseAcquireTimeoutMs,
        acquireRetryIntervalMs: options.leaseAcquireRetryIntervalMs,
        idleInTransactionSessionTimeoutMs: options.idleInTransactionSessionTimeoutMs,
        statementTimeoutMs: options.statementTimeoutMs,
        signal: runnerContext?.signal,
        shouldAbort: () => shouldAbortProjectionOperation(options.controlPlane, operation.operationId, runnerContext),
        abortPollIntervalMs: options.cancelPollIntervalMs,
        metadata: {
          operationId: operation.operationId,
          operationKind: operation.operationKind,
        },
      },
      async (context) => {
        await clearGroupCheckpointReadiness(runtime, operation.contextName, projectionName, options);
        return rebuildContextProjectionGroup(runtime, operation.contextName, projectionName, context);
      },
    );
    return;
  }

  if (operation.operationKind === "rebuild-context") {
    const groups = runtime.projectionGroups.filter((group) => group.targetContextName === operation.contextName);
    if (groups.length === 0) {
      throw new Error(`Runtime is missing projection groups for context '${operation.contextName}'.`);
    }

    for (const group of groups) {
      runnerContext?.throwIfLeaseLost?.();
      const selected = dispatchFor(options.dispatches, group);
      if (selected) {
        await rebuildDispatchedGroup(selected, operation.operationId, options, runnerContext);
        continue;
      }
      await runWithRenewedLease(
        options.controlPlane,
        {
          leaseName: createProjectionGroupRunnerLeaseName(group),
          ownerId: groupLeaseOwnerId,
          ttlMs: options.leaseTtlMs,
          renewIntervalMs: options.leaseRenewIntervalMs,
          acquireTimeoutMs: options.leaseAcquireTimeoutMs,
          acquireRetryIntervalMs: options.leaseAcquireRetryIntervalMs,
          idleInTransactionSessionTimeoutMs: options.idleInTransactionSessionTimeoutMs,
          statementTimeoutMs: options.statementTimeoutMs,
          signal: runnerContext?.signal,
          shouldAbort: () => shouldAbortProjectionOperation(options.controlPlane, operation.operationId, runnerContext),
          abortPollIntervalMs: options.cancelPollIntervalMs,
          metadata: {
            operationId: operation.operationId,
            operationKind: operation.operationKind,
          },
        },
        async (context) => {
          await clearGroupCheckpointReadiness(runtime, group.targetContextName, group.projectionName, options);
          return rebuildAllContextProjectionGroups(
            {
              projectionGroups: [group],
            },
            operation.contextName,
            {},
            context,
          );
        },
      );
    }
    return;
  }

  if (operation.operationKind === "retry-blocked-stream") {
    const projectionKey = requireProjectionOperationField(operation, "projectionKey");
    const streamId = requireProjectionOperationField(operation, "streamId");
    const group = findProjectionGroupForProjectionKey(runtime, projectionKey);
    const selected = dispatchFor(options.dispatches, group);
    if (selected) {
      await retryDispatchedStream(selected, operation.operationId, streamId, projectionKey, options, runnerContext);
      return;
    }
    await runWithRenewedLease(
      options.controlPlane,
      {
        leaseName: createProjectionGroupRunnerLeaseName(group),
        ownerId: groupLeaseOwnerId,
        ttlMs: options.leaseTtlMs,
        renewIntervalMs: options.leaseRenewIntervalMs,
        acquireTimeoutMs: options.leaseAcquireTimeoutMs,
        acquireRetryIntervalMs: options.leaseAcquireRetryIntervalMs,
        idleInTransactionSessionTimeoutMs: options.idleInTransactionSessionTimeoutMs,
        statementTimeoutMs: options.statementTimeoutMs,
        signal: runnerContext?.signal,
        shouldAbort: () => shouldAbortProjectionOperation(options.controlPlane, operation.operationId, runnerContext),
        abortPollIntervalMs: options.cancelPollIntervalMs,
        metadata: {
          operationId: operation.operationId,
          operationKind: operation.operationKind,
          projectionKey,
          streamId,
        },
      },
      (context) => retryProjectionBlockedStream(runtime, projectionKey, streamId, context),
    );
    return;
  }

  throw new Error(`Projection operation kind '${operation.operationKind}' is not implemented.`);
}

/**
 * An operator's rebuild of a group the native host serves: the host resets it
 * under the group lease and replays it, inside the dispatcher's exclusive().
 * Until the rebuild starts, contention (another holder's lease, or this worker's
 * own pass or recovery) retries until the lease-acquire timeout and then requeues
 * the operation like the TypeScript path. Once it has started, later calls
 * continue it as a recovery and never reset it again; other workers may finish it
 * meanwhile, so contention then just waits, bounded by the operation's timeout.
 * The host never resets a group already rebuilding, so a reclaimed operation
 * continues an unfinished rebuild; one that finished before the reclaim is
 * rebuilt again, as the TypeScript path would. A cancel takes effect between
 * calls; a rebuild already started still completes, through the recovering pumps.
 */
async function rebuildDispatchedGroup(
  dispatch: ProjectionDispatch,
  operationId: string,
  options: ProjectionOperationRunnerOptions,
  runnerContext?: ProjectionRunContext,
): Promise<void> {
  const rebuild = options.rebuildDispatch;
  if (!rebuild || !dispatch.recoversNatively) throw new Error("Native projection selected: handback required.");
  const progress: RecoveryProgress = { started: false };
  await untilHostDone(
    dispatch,
    operationId,
    options,
    runnerContext,
    (signal) => rebuild(dispatch, signal, progress.started ? "recover" : "rebuild", progress),
    () => !progress.started,
    "Native projection group rebuild stopped.",
  );
}

/**
 * An operator's retry of one blocked stream of a group the native host serves:
 * leased steps on the host, each inside the dispatcher's exclusive(), until one
 * finishes the retry. Before the first step runs, contention retries until the
 * lease-acquire timeout and then requeues the operation, as the TypeScript path's
 * lease wait does; once a step has run, later steps continue it, bounded by the
 * operation timeout. A cancel takes effect between steps.
 */
async function retryDispatchedStream(
  dispatch: ProjectionDispatch,
  operationId: string,
  streamId: string,
  checkpointKey: string,
  options: ProjectionOperationRunnerOptions,
  runnerContext?: ProjectionRunContext,
): Promise<void> {
  const retry = options.retryDispatch;
  if (!retry || !dispatch.recoversNatively) throw new Error("Native projection selected: handback required.");
  const progress: RecoveryProgress = { started: false };
  await untilHostDone(
    dispatch,
    operationId,
    options,
    runnerContext,
    (signal) => retry(dispatch, signal, streamId, progress, checkpointKey),
    () => !progress.started,
    "Native projection stream retry stopped.",
  );
}

/**
 * Calls `attempt` on a dispatched group's host until it reports done. Contention
 * (another holder's lease, or this worker's own pass or recovery) waits and calls
 * again; while `acquiring()` holds, past the lease-acquire timeout it requeues the
 * operation with the retryable lease-unavailable error. The operation's cancel is
 * polled between calls at the TypeScript path's cadence; a failed read counts as
 * not cancelled.
 */
async function untilHostDone(
  dispatch: ProjectionDispatch,
  operationId: string,
  options: ProjectionOperationRunnerOptions,
  runnerContext: ProjectionRunContext | undefined,
  attempt: (signal: AbortSignal) => Promise<boolean>,
  acquiring: () => boolean,
  stopped: string,
): Promise<void> {
  const signal = runnerContext?.signal ?? new AbortController().signal;
  const deadline = Date.now() + options.leaseAcquireTimeoutMs;
  let cancelCheckedAt = -Infinity;
  for (;;) {
    runnerContext?.throwIfLeaseLost?.();
    if (Date.now() - cancelCheckedAt >= options.cancelPollIntervalMs) {
      cancelCheckedAt = Date.now();
      const cancelled = await isProjectionOperationCancelRequested(options.controlPlane, operationId).catch(
        () => false,
      );
      if (cancelled) throw new Error(`Projection operation '${operationId}' was cancelled.`);
    }
    let done = false;
    try {
      done = await attempt(signal);
    } catch (error) {
      if (signal.aborted) throw new ProjectionOperationInterruptedError(stopped, { cause: error });
      if (!(error instanceof ProjectionDispatchBusyError)) throw error;
    }
    if (done) return;
    if (acquiring() && Date.now() >= deadline)
      throw new ProjectionRunnerLeaseUnavailableError(
        createProjectionGroupRunnerLeaseName({
          targetContextName: dispatch.binding.targetContextName,
          projectionName: dispatch.binding.projectionName,
        }),
      );
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, options.leaseAcquireRetryIntervalMs);
      signal.addEventListener("abort", wake, { once: true });
    });
    if (signal.aborted) throw new ProjectionOperationInterruptedError(stopped);
  }
}

async function clearGroupCheckpointReadiness(
  runtime: Pick<WorkerHostRuntime, "projectionGroups">,
  targetContextName: string,
  projectionName: string,
  options: Readonly<{ onCheckpointsReset?: (checkpointKeys: readonly string[]) => Promise<void> }>,
): Promise<void> {
  if (!options.onCheckpointsReset) {
    return;
  }

  const group = runtime.projectionGroups.find(
    (candidate) => candidate.targetContextName === targetContextName && candidate.projectionName === projectionName,
  );
  if (!group) {
    return;
  }

  try {
    await options.onCheckpointsReset(group.subscriptionRunners.map((runner) => runner.checkpointKey));
  } catch {
    // Readiness clearing is best-effort; the bounded readiness TTL still
    // reaps stale rows.
  }
}

function findProjectionGroupForProjectionKey(
  runtime: Pick<WorkerHostRuntime, "projectionGroups" | "subscriptionRunners">,
  projectionKey: string,
): ContextProjectionGroup {
  const runner = runtime.subscriptionRunners.find((candidate) => candidate.checkpointKey === projectionKey);
  if (!runner) {
    throw new Error(`Runtime is missing subscription runner '${projectionKey}'.`);
  }

  const group = runtime.projectionGroups.find(
    (candidate) =>
      candidate.targetContextName === runner.targetContextName &&
      candidate.projectionName === runner.projectionName &&
      candidate.subscriptionRunners.some((subscriptionRunner) => subscriptionRunner.checkpointKey === projectionKey),
  );
  if (!group) {
    throw new Error(`Runtime is missing projection group for subscription runner '${projectionKey}'.`);
  }

  return group;
}

function requireProjectionOperationField(
  operation: ProjectionOperationRecord,
  fieldName: "projectionName" | "projectionKey" | "streamId",
): string {
  const value = operation[fieldName];
  if (!value) {
    throw new Error(`Projection operation '${operation.operationId}' is missing '${fieldName}'.`);
  }
  return value;
}

async function runWithRenewedLease<T>(
  controlPlane: PlatformControlPlane,
  input: RunWithRenewedLeaseInput,
  work: (context: ProjectionRunContext) => Promise<T>,
): Promise<T> {
  const outcome = await tryRunWithRenewedLease(controlPlane, input, work);
  if (!outcome.acquired) {
    throw new ProjectionRunnerLeaseUnavailableError(input.leaseName);
  }

  return outcome.result;
}

async function isProjectionOperationCancelRequested(
  controlPlane: PlatformControlPlane,
  operationId: string,
): Promise<boolean> {
  const operation = await controlPlane.getProjectionOperation(operationId);
  return operation?.state === "cancel_requested" || operation?.state === "cancelled";
}

async function shouldAbortProjectionOperation(
  controlPlane: PlatformControlPlane,
  operationId: string,
  context?: ProjectionRunContext,
): Promise<boolean> {
  if (context?.signal?.aborted) {
    return true;
  }

  try {
    context?.throwIfLeaseLost?.();
  } catch {
    return true;
  }

  return isProjectionOperationCancelRequested(controlPlane, operationId);
}

async function requireProjectionOperationClaim(succeeded: Promise<boolean> | boolean, operationId: string) {
  if (!(await succeeded)) {
    throw new ProjectionOperationInterruptedError(
      `Projection operation '${operationId}' claim was lost before the status update completed.`,
    );
  }
}

/**
 * Cleanup at the worker's start and then every ten minutes. It handles everything that is due in one round, so it
 * reports nothing processed: the loop would otherwise begin its next round at once. A failed round is tried again
 * after the loop's own backoff.
 */
function createProjectionCleanupRunner(name: string, cleanUp: () => Promise<unknown>): WorkerRunner {
  let dueAt = 0;
  return {
    name,
    kind: "job",
    priority: () => 0,
    notBefore: () => dueAt,
    runOnce: async () => {
      await cleanUp();
      dueAt = Date.now() + PROJECTION_CLEANUP_INTERVAL_MS;
      return { processed: 0, lastGlobalPosition: ZERO_GLOBAL_POSITION, state: "caught-up" };
    },
  };
}

function leaseEvent(workerId: string, runner: WorkerRunner, lease: PlatformLease): WorkerLeaseEvent {
  return {
    workerId,
    runnerName: runner.name,
    runnerKind: runner.kind,
    leaseName: lease.leaseName,
    ownerId: lease.ownerId,
    fencingToken: lease.fencingToken,
  };
}

function holderLifecycleEvent(
  heldLease: HeldRunnerLease,
  boundary: WorkerHolderLifecycleBoundary,
): WorkerHolderLifecycleEvent {
  return {
    workerId: heldLease.workerId,
    runnerName: heldLease.runner.name,
    leaseIntervalId: heldLease.leaseIntervalId,
    timestamp: new Date().toISOString(),
    elapsedMs: Math.max(0, performance.now() - heldLease.acquiredAtMonotonicMs),
    ...boundary,
  };
}

function projectionOperationEvent(
  operation: ProjectionOperationRecord,
  ownerId: string,
  fencingToken: string,
): WorkerProjectionOperationEvent {
  return {
    operationId: operation.operationId,
    operationKind: operation.operationKind,
    operationState: operation.state,
    workerId: ownerId,
    ownerId,
    fencingToken,
    contextName: operation.contextName,
    projectionName: operation.projectionName,
    projectionKey: operation.projectionKey,
    streamId: operation.streamId,
  };
}

async function runSubscriptionRunnersByOrder(
  runners: readonly ContextSubscriptionRunner[],
  context?: ProjectionRunContext,
): Promise<readonly ProjectorRunResult[]> {
  const results: ProjectorRunResult[] = [];
  const sortedRunners = sortSubscriptionRunners(runners);
  const runContext = {
    ...context,
    sourceHeadGlobalPositionCache: new Map<string, Promise<ProjectorRunResult["lastGlobalPosition"]>>(),
  } as ProjectionRunContext;

  for (let index = 0; index < sortedRunners.length; ) {
    const order = sortedRunners[index].order;
    const sameOrderRunners: ContextSubscriptionRunner[] = [];

    while (index < sortedRunners.length && sortedRunners[index].order === order) {
      sameOrderRunners.push(sortedRunners[index]);
      index += 1;
    }

    context?.throwIfLeaseLost?.();
    const orderResults = await Promise.all(sameOrderRunners.map((runner) => runner.runOnce(runContext)));
    results.push(...orderResults);
    if (orderResults.some((result) => (result.blockedStreams ?? 0) > 0)) break;
  }

  return results;
}

/**
 * Runs every subscription of a group with independent sources, one after the other in their
 * order. Neither a blocked stream nor an event that waits for another projection holds back
 * those after it; `wait` is the first such wait. Any other failure ends the run.
 */
async function runIndependentSubscriptionRunners(
  runners: readonly ContextSubscriptionRunner[],
  context?: ProjectionRunContext,
): Promise<Readonly<{ results: readonly ProjectorRunResult[]; wait: unknown }>> {
  const results: ProjectorRunResult[] = [];
  let wait: unknown;
  const runContext = {
    ...context,
    sourceHeadGlobalPositionCache: new Map<string, Promise<ProjectorRunResult["lastGlobalPosition"]>>(),
  } as ProjectionRunContext;

  for (const runner of sortSubscriptionRunners(runners)) {
    context?.throwIfLeaseLost?.();
    try {
      results.push(await runner.runOnce(runContext));
    } catch (error) {
      if (projectionDependencyWaitEventId(error) === null) throw error;
      wait ??= error;
      // The error does not say how far the pass came or what it found blocked.
      const status = await runner.refreshStatus();
      results.push({
        processed: 0,
        lastGlobalPosition: status.lastGlobalPosition,
        state: "running",
        blockedStreams: status.blockedStreamCount,
        poisonEvents: status.poisonEventCount,
      });
    }
  }

  return { results, wait };
}

function maxGlobalPosition(
  left: ProjectorRunResult["lastGlobalPosition"],
  right: ProjectorRunResult["lastGlobalPosition"],
) {
  return BigInt(left) >= BigInt(right) ? left : right;
}

function getHostPortsForContext(manifest: WorkerContextManifest, hostPorts: Readonly<Record<string, unknown>>) {
  const entries = manifest.hostPorts ?? [];
  if (entries.length === 0) {
    return undefined;
  }

  const resolvedPorts: Record<string, unknown> = {};
  for (const hostPort of entries) {
    resolvedPorts[hostPort.portName] = hostPorts[hostPort.portName];
  }

  return resolvedPorts;
}

function getWorkerHostMountRole(
  manifest: WorkerContextManifest,
  hostName: WorkerHostName,
  runtimeProfile?: WorkerHostRuntimeProfile,
): "active" | "source-only" {
  return isWorkerHostActive(manifest, hostName, runtimeProfile) ? "active" : "source-only";
}

function isWorkerHostActive(
  manifest: WorkerContextManifest,
  hostName: WorkerHostName,
  runtimeProfile?: WorkerHostRuntimeProfile,
): boolean {
  return Boolean(
    manifest.runtimeDeployables?.includes(hostName) &&
    runtimeProfileMatches(manifest.workerRuntimeProfiles, runtimeProfile),
  );
}

function isWorkerHostSourceOnly(
  manifest: WorkerContextManifest,
  hostName: WorkerHostName,
  runtimeProfile?: WorkerHostRuntimeProfile,
): boolean {
  return sourceRuntimeHostMatches(manifest, hostName, runtimeProfile);
}
