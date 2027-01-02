import {
  loadSubscriptionWriterReceipt,
  restoreZeroSubscriptionRecoveryMarker,
  type ContextProjectionGroup,
  type ContextProjectionGroupStatus,
  type RefreshedContextProjectionGroupStatus,
} from "@chase-sets/bounded-context-runtime";
import type { createProjectionReceiptPublisher } from "./control-plane";
import { databaseFailureCode, isConnectTimeout } from "./database-failure";
import { restingLines, type ProjectionRest } from "./projection-idle-check";
import {
  categoryHostFingerprint,
  PROJECTION_HOST_UNAVAILABLE,
  ProjectionRequestNotRunError,
  type HostDatabases,
  type HostRefusal,
  type HostSetting,
  type ProjectionPort,
  type RecoveryReply,
  type RecoveryRequest,
  type RetryReply,
} from "./projection-socket";
import type { GroupProjectionDispatch } from "./projection-group-dispatch";
import { createProjectionGroupRunnerName } from "./worker-lease";

export type ProjectionBinding = Readonly<{
  targetContextName: string;
  projectionName: string;
  projectionRevision: number;
  subscriptionName: string;
  sourceContextName: string;
  subscriptionVersion: number;
  checkpointKey: string;
  order: number;
  eventTypes: readonly string[];
  /**
   * The bound events the incumbent subscribes to but has no handler for: it reads
   * past them without claiming them, and so must the host. Absent when it handles
   * every bound event.
   */
  unhandledEventTypes?: readonly string[];
  /**
   * The most cascade refreshes one pass may commit without moving the checkpoint
   * (the group's `projectionCascadeChunkSize`). Absent for a group that does not
   * cascade.
   */
  cascadeBudget?: number;
  /** True where only the host cascades: the subscription then declares no chunk size. */
  cascadesNatively?: true;
  /**
   * The stream prefixes the group's subscription reads, exactly; absent for one
   * that reads every stream of its source. The host attests them.
   */
  streamPrefixes?: readonly string[];
  /**
   * `reaction` when the handlers append events to the target, which the host
   * attests; absent means a projection.
   */
  handlerKind?: "projection" | "reaction";
  /**
   * True when the API also applies this group's facts as it commits them. Each
   * side claims a fact in the application ledger and passes over one the other
   * applied, so the two may run at once.
   */
  inlineApply?: boolean;
  /**
   * The contexts the host opens further sessions on, one at a time: the one whose
   * request terminals it settles, and those its handler reads. None is the source
   * or the target, and the host attests each after them, in this order.
   */
  furtherContextNames?: readonly string[];
}>;

/**
 * A group whose subscriptions read several sources under the group's one lease:
 * each member's binding, in manifest order, all sharing the group's target,
 * projection and revision. A member cascades only by its own `cascadeBudget`.
 */
export type GroupBinding = Readonly<{
  targetContextName: string;
  projectionName: string;
  projectionRevision: number;
  /** `reaction` when every member's handlers append to the target, which the host attests; absent means a projection. */
  handlerKind?: "projection" | "reaction";
  /**
   * The contexts the members' handlers read over sessions of their own, never the
   * target. One that is a member's source is attested as that source, and the
   * others after the target in this order.
   */
  furtherContextNames?: readonly string[];
  members: readonly ProjectionBinding[];
}>;

export const UNVERIFIED = "Unverified projection dispatch; handback required.";
function refuse(): never {
  throw new Error(UNVERIFIED);
}
const OVERRAN = "Projection pass ran out of time on its host.";
/** A pass the host did not finish, by its reply. */
export function refuseFailed(reply: Extract<HostRefusal, { kind: "failed" }>): never {
  if (reply.waits) throw new ProjectionHostWaitError();
  throw new Error(reply.overran ? OVERRAN : UNVERIFIED);
}

/** An event waits for another projection to apply it first. Independent sources had nothing else left to apply. */
export class ProjectionHostWaitError extends Error {
  constructor(message = "Projection pass waits for another projection.") {
    super(message);
    this.name = "ProjectionHostWaitError";
  }
}

// One pass, including queue-free preflight, socket IPC (160 s) and durable
// readback. Two serialized passes fit a 330 s delegated wake claim, unless they first wait for
// the native schedule's turn (60 s at most each); then the claim can lapse and is taken again.
const PASS_LIMIT_MS = 165_000;

// Every host pass opens three direct database sessions, so a poll that finds the
// group caught up skips the host. It still runs one this often while idle so the
// published status stays current.
export const IDLE_HOST_PASS_INTERVAL_MS = 300_000;

// A cleared timer, not AbortSignal.timeout, so no expired pass keeps a timer
// alive and fake clocks drive it in tests.
export function deadlineSignal(ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

// Stops waiting on abort. The work itself is not cancelled; callers that need
// quiescence must account for it separately.
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal, reason: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(reason());
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

// The group needs a reset and replay (a crash-truncated recovery marker, a stale
// revision or an unfinished rebuild). No pass calls the host for it; the caller
// runs that recovery under the group lease (natively through recoverStep, or in
// TypeScript), after which the next pass adopts the new generation.
export class ProjectionDispatchRecoveryRequiredError extends Error {
  /**
   * `rebuiltTo`: how far each subscription's rows are current, by checkpoint key, when all
   * that is left of the recovery is an unfinished rebuild (see rebuiltPositions).
   */
  constructor(readonly rebuiltTo?: ReadonlyMap<string, bigint>) {
    super("Projection dispatch needs group recovery; handback required.");
    this.name = "ProjectionDispatchRecoveryRequiredError";
  }
}

/**
 * Whether the group is part way through a rebuild toward this build's revision that writes
 * the rows readers see, and needs no reset first. Its rows are then current up to each
 * checkpoint, except on a blocked stream, as the TypeScript runner treats them. A
 * `generation-cutover` group rebuilds rows no reader sees yet, so it never counts.
 */
export function rebuildingInPlace(
  group: Pick<ContextProjectionGroup, "projectionRevision" | "resetStrategy">,
  revision: Pick<
    RefreshedContextProjectionGroupStatus,
    "recoveryRequired" | "rebuildingProjectionRevision" | "revisionSyncToken"
  >,
  recoveryRequired: boolean,
): boolean {
  const token = revision.revisionSyncToken;
  return (
    group.resetStrategy !== "generation-cutover" &&
    !recoveryRequired &&
    !revision.recoveryRequired &&
    revision.rebuildingProjectionRevision === group.projectionRevision &&
    token != null &&
    "generation" in token
  );
}

/**
 * The positions of a group that is rebuildingInPlace, or undefined when any receipt is not
 * current. `load` reads each receipt again, after the revision: a reset between the two
 * would otherwise pair the new rebuild with positions it has not reached.
 */
export async function rebuiltPositions(
  group: Pick<ContextProjectionGroup, "projectionRevision" | "resetStrategy">,
  revision: Parameters<typeof rebuildingInPlace>[1],
  members: readonly Readonly<{
    checkpointKey: string;
    status: Readonly<{ lastGlobalPosition: string; recoveryRequired?: boolean }>;
  }>[],
  load: (checkpointKey: string) => ReturnType<typeof loadSubscriptionWriterReceipt>,
): Promise<ReadonlyMap<string, bigint> | undefined> {
  if (
    !rebuildingInPlace(
      group,
      revision,
      members.some(({ status }) => status.recoveryRequired),
    )
  )
    return undefined;
  for (const { checkpointKey, status } of members) {
    const writer = await load(checkpointKey);
    if (!writer?.saved || !writerReceiptCurrent(writer, status.lastGlobalPosition)) return undefined;
  }
  return new Map(members.map(({ checkpointKey, status }) => [checkpointKey, BigInt(status.lastGlobalPosition)]));
}

/**
 * Whether a subscription's durable writer receipt matches its status: the
 * checkpoint is at the status position and its recovery marker covers it. A
 * checkpoint that no pass has saved yet, or that has never moved from 0, needs no
 * marker: the status read has already required recovery if events were applied without
 * one, so neither a source with no facts yet nor a crash that truncated the UNLOGGED
 * marker table leaves anything to recover.
 */
export function writerReceiptCurrent(
  writer: Readonly<{ position: string; marker: string | null }> | undefined,
  lastGlobalPosition: string,
): boolean {
  if (!writer || writer.position !== lastGlobalPosition) return false;
  return writer.marker === writer.position || zeroMarkerMissing(writer);
}

/**
 * Whether a checkpoint still at 0 has lost its marker. The pass may run without it, but
 * freshness reads that join the marker may not, and the native host writes none until the
 * checkpoint moves. So the dispatcher restores it.
 */
export function zeroMarkerMissing(writer: Readonly<{ position: string; marker: string | null }>): boolean {
  return writer.position === "0" && writer.marker === null;
}

/**
 * Whether this worker's revision may reset and replay the group: a crash or a
 * revision this build supersedes, never a newer revision another build is
 * serving or rebuilding. Two builds that each reset the other's revision during a
 * rolling deploy would truncate the group over and over; the older one refuses.
 */
export function projectionRecoveryOwned(
  revision: Readonly<{
    storedProjectionRevision: number | null;
    rebuildingProjectionRevision?: number | null;
  }>,
  projectionRevision: number,
) {
  const rebuilding = revision.rebuildingProjectionRevision;
  return (
    (revision.storedProjectionRevision === null || revision.storedProjectionRevision <= projectionRevision) &&
    // An interrupted rebuild toward this or an older revision (say, an old pod's
    // reset cut off by the rollout) is restarted toward this revision.
    (rebuilding === undefined || (rebuilding !== null && rebuilding <= projectionRevision))
  );
}

/**
 * Why a pass was not confirmed, in fixed words a log may carry: how far it got, and
 * what stopped it there. An error's own text is never among them, since a database
 * error can quote stored values.
 */
export type PassFailure = Readonly<{
  /** `readiness` is the caller's own record of an applied pass. */
  stage: "attest" | "before" | "lease" | "run" | "after" | "confirm" | "readiness";
  /**
   * `deadline`: the pass ran out of time here. `overrun`: it did on the host, which
   * stopped it and serves its other groups. `waiting`: an event waits for another
   * projection to apply it first; what the group's other sources had was applied.
   * `refused`: a check did not hold, or (at
   * `run`) the host reported a failed pass. `host`: the socket did not answer, or not
   * with a valid reply. `not-run`: the host did not get the request, or refused it.
   * `connect`: no database connection in time. `database`: a database error, with its code.
   */
  cause: "deadline" | "overrun" | "waiting" | "refused" | "host" | "not-run" | "connect" | "database" | "error";
  code?: string;
}>;
export type PassProgress = { stage: PassFailure["stage"] };

const passFailures = new WeakMap<object, PassFailure>();

export function describePassFailure(error: unknown, stage: PassFailure["stage"], expired = false): PassFailure {
  if (expired) return { stage, cause: "deadline" };
  if (!(error instanceof Error)) return { stage, cause: "error" };
  if (error.message === UNVERIFIED) return { stage, cause: "refused" };
  if (error.message === OVERRAN) return { stage, cause: "overrun" };
  if (error instanceof ProjectionHostWaitError) return { stage, cause: "waiting" };
  if (error instanceof ProjectionRequestNotRunError) return { stage, cause: "not-run" };
  if (error.message === PROJECTION_HOST_UNAVAILABLE) return { stage, cause: "host" };
  if (isConnectTimeout(error)) return { stage, cause: "connect" };
  const code = databaseFailureCode(error);
  return code ? { stage, cause: "database", code } : { stage, cause: "error" };
}

/** The same error, which projectionPassFailure then explains. */
export function explainPassFailure(error: unknown, stage: PassFailure["stage"], expired: boolean) {
  if (error instanceof Error) passFailures.set(error, describePassFailure(error, stage, expired));
  return error;
}

export function projectionPassFailure(error: unknown): PassFailure | undefined {
  return error instanceof Error ? passFailures.get(error) : undefined;
}

/** One subscription a pass found caught up, for restingLines. */
export function restingMember(
  binding: Pick<ProjectionBinding, "sourceContextName" | "checkpointKey">,
  read: Readonly<{
    writer: Readonly<{ position: string; token: string | null }>;
    status: Readonly<{ blockedStreamCount: number; poisonEventCount: number }>;
  }>,
) {
  return {
    sourceContextName: binding.sourceContextName,
    checkpointKey: binding.checkpointKey,
    position: read.writer.position,
    token: read.writer.token,
    blockedStreams: read.status.blockedStreamCount,
    poisonEvents: read.status.poisonEventCount,
  };
}

/**
 * A natively hosted group's rebuild has replayed everything but cannot complete while a
 * stream is blocked. Its other streams are current up to `status`, and each further
 * recovery applies what arrived since, as the TypeScript runner does in that state.
 */
export class ProjectionRebuildBlockedError extends Error {
  constructor(readonly status: ContextProjectionGroupStatus) {
    super("Native projection group rebuild cannot complete with blocked streams; retry them.");
    this.name = "ProjectionRebuildBlockedError";
  }
}

// Local admission pressure, not a host outcome: callers defer without charging.
export class ProjectionDispatchBusyError extends Error {
  constructor() {
    super("Projection dispatch busy; a pass is already queued.");
    this.name = "ProjectionDispatchBusyError";
  }
}

/**
 * Keeps the native host's own schedule away from a group until the returned function is
 * called. Undefined while the schedule cannot let go of it.
 */
export type ScheduleHold = (signal: AbortSignal) => Promise<(() => void) | undefined>;

/** Runs `work` while the host's schedule, if it has one, leaves the group alone. */
export async function whileHeld<T>(
  hold: ScheduleHold | undefined,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  if (!hold) return work();
  const release = await hold(signal);
  if (!release) throw new ProjectionDispatchBusyError();
  try {
    return await work();
  } finally {
    release();
  }
}

export function createProjectionDispatch(
  input: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    binding: ProjectionBinding;
    port: ProjectionPort;
    publish: ReturnType<typeof createProjectionReceiptPublisher>;
    /**
     * Whether another owner holds the group lease right now. While it does, a pass
     * reports contention without calling the host, which would only open sessions
     * to be refused.
     */
    leaseHeld?: (signal: AbortSignal) => Promise<boolean>;
    /** Present while the host schedules the group's passes itself. */
    hold?: ScheduleHold;
    /** Monotonic milliseconds; defaults to performance.now(). */
    now?: () => number;
    /**
     * The host this worker expects: the build it deployed and the databases it
     * configured the host with. An "unversioned" (local) build is refused unless
     * explicitly allowed, since it attests no replay semantics beyond the names.
     */
    host: Readonly<{
      build: string;
      allowUnversioned?: boolean;
      /** The setting the host attests for this projection, if it has one. */
      setting?: HostSetting;
      databases: HostDatabases;
    }>;
  }>,
) {
  const { port, publish } = input;
  const binding = Object.freeze({ ...input.binding, eventTypes: Object.freeze([...input.binding.eventTypes]) });
  if (input.host.build === "unversioned" && input.host.allowUnversioned !== true) refuse();
  const budget = binding.cascadeBudget;
  if (budget !== undefined && !(Number.isSafeInteger(budget) && budget > 0)) refuse();
  // Derived from the same binding assertBound checks, so the host is held to the
  // replay contract of the TypeScript group it replaces.
  let fingerprint: string;
  try {
    fingerprint = categoryHostFingerprint({
      build: input.host.build,
      binding,
      databases: input.host.databases,
      ...(input.host.setting === undefined ? {} : { setting: input.host.setting }),
    });
  } catch {
    refuse();
  }
  const matches = (candidate: ContextProjectionGroup) =>
    candidate.targetContextName === binding.targetContextName && candidate.projectionName === binding.projectionName;
  const group = input.projectionGroups.find(matches) ?? refuse();
  const pool = group.targetPool ?? refuse();
  const subscription = group.subscriptionRunners[0] ?? refuse();
  const handlerKind = binding.handlerKind ?? "projection";
  const unhandled = binding.unhandledEventTypes ?? [];
  if (new Set(unhandled).size !== unhandled.length || !unhandled.every((type) => binding.eventTypes.includes(type)))
    refuse();
  const handled = binding.eventTypes.filter((type) => !unhandled.includes(type));
  const handlers = handled.map((type) => subscription.handlers?.[type]);
  const sameEvents = (expected: readonly string[], actual: readonly string[] | undefined) =>
    actual?.length === expected.length &&
    new Set(actual).size === actual.length &&
    expected.every((type) => actual.includes(type));
  const samePrefixes = (actual: readonly string[] | undefined) =>
    (actual ?? []).length === (binding.streamPrefixes ?? []).length &&
    (actual ?? []).every((prefix, i) => prefix === binding.streamPrefixes?.[i]);
  function assertBound(groups: readonly ContextProjectionGroup[]) {
    const found = groups.filter(matches);
    if (
      found.length !== 1 ||
      found[0] !== group ||
      group.targetPool !== pool ||
      group.projectionRevision !== binding.projectionRevision ||
      group.sourceContextNames.length !== 1 ||
      group.sourceContextNames[0] !== binding.sourceContextName ||
      group.subscriptionRunners.length !== 1 ||
      group.subscriptionRunners[0] !== subscription ||
      (group.handlerKind ?? "projection") !== handlerKind ||
      subscription.handlerKind !== handlerKind ||
      subscription.targetContextName !== binding.targetContextName ||
      subscription.projectionName !== binding.projectionName ||
      subscription.subscriptionName !== binding.subscriptionName ||
      subscription.sourceContextName !== binding.sourceContextName ||
      subscription.subscriptionVersion !== binding.subscriptionVersion ||
      subscription.checkpointKey !== binding.checkpointKey ||
      subscription.order !== binding.order ||
      subscription.projectionCascadeChunkSize !== (binding.cascadesNatively ? undefined : binding.cascadeBudget) ||
      !samePrefixes(subscription.streamPrefixes) ||
      (subscription.inlineApply === true) !== (binding.inlineApply === true) ||
      !binding.eventTypes.length ||
      !sameEvents(binding.eventTypes, subscription.eventTypes) ||
      // A group only the host applies carries no handlers; otherwise the incumbent's
      // handlers must cover exactly the bound events it handles and stay the ones bound.
      (subscription.nativeHost === true
        ? Object.keys(subscription.handlers ?? {}).length > 0
        : !sameEvents(handled, Object.keys(subscription.handlers ?? {})) ||
          !handled.every(
            (type, i) => typeof handlers[i] === "function" && subscription.handlers?.[type] === handlers[i],
          ))
    )
      refuse();
  }
  assertBound(input.projectionGroups);
  const drain = new AbortController();
  // Database calls this dispatcher, or a caller acting on its passes, started
  // and may stop waiting for but cannot cancel. stop() reports an uncertain
  // drain until every one has settled, and no new one starts once it begins.
  let detached = 0;
  function track<T>(start: () => Promise<T>): Promise<T> {
    if (drain.signal.aborted) return Promise.reject(new Error("Projection dispatch stopped; handback required."));
    const work = start();
    detached++;
    work.then(
      () => detached--,
      () => detached--,
    );
    return work;
  }
  function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    detached++;
    work.then(
      () => detached--,
      () => detached--,
    );
    return raceAbort(work, signal, () => new Error(UNVERIFIED));
  }
  let generation: string | undefined;
  let lastPosition = 0n;
  let lastToken = 0n;
  const clock = input.now ?? (() => performance.now());
  let lastHostPassAt = Number.NEGATIVE_INFINITY;
  type Admission = Readonly<{
    signal?: AbortSignal;
    check?: () => void;
    requiredPosition?: bigint;
    /** The subscription a delegated wake is for: this group's one. */
    checkpointKey?: string;
  }>;
  async function execute(admission: Admission) {
    let limit: ReturnType<typeof deadlineSignal> | undefined;
    const progress: PassProgress = { stage: "attest" };
    const signal = AbortSignal.any([...(admission.signal ? [admission.signal] : []), drain.signal]);
    try {
      return await whileHeld(input.hold, signal, () => {
        // The wait for a scheduled turn to end has a limit of its own.
        limit = deadlineSignal(PASS_LIMIT_MS);
        return executeWithin(admission, AbortSignal.any([signal, limit.signal]), progress);
      });
    } catch (error) {
      throw explainPassFailure(error, progress.stage, limit?.signal.aborted ?? false);
    } finally {
      limit?.clear();
    }
  }
  async function executeWithin(admission: Admission, signal: AbortSignal, progress: PassProgress) {
    if (admission.checkpointKey !== undefined && admission.checkpointKey !== binding.checkpointKey) refuse();
    function check() {
      if (signal.aborted) refuse();
      admission.check?.();
      assertBound(input.projectionGroups);
    }
    // `adopt` is set only for the read that opens a pass: it may take up a newer
    // active generation that a completed, leased recovery left behind. The read
    // after the host replies must see the generation the pass started in.
    async function read(adopt = false) {
      check();
      const status = await bounded(subscription.refreshStatus(), signal);
      check();
      const writer = await bounded(loadSubscriptionWriterReceipt(pool, binding.checkpointKey), signal);
      check();
      const revision = await bounded(group.refreshStatus({ captureRevisionSyncToken: true }), signal);
      check();
      const token = revision.revisionSyncToken;
      // A group no build has bootstrapped yet (a new database: no generation row and
      // no revision) starts with the leased recovery, which rebuilds it from the
      // start, as the incumbent's first sync does. Its checkpoint may already exist:
      // a seed drain writes one without a generation or revision. The recovery takes
      // the group lease, which outranks that checkpoint's fence, so the reset costs
      // only a replay; a revision without a generation is refused below.
      if (
        token === null &&
        revision.storedProjectionRevision === null &&
        revision.rebuildingProjectionRevision === undefined
      )
        throw new ProjectionDispatchRecoveryRequiredError();
      if (!token || !projectionRecoveryOwned(revision, binding.projectionRevision)) refuse();
      if (
        !("activeGeneration" in token) ||
        revision.revisionStale ||
        revision.recoveryRequired ||
        status.recoveryRequired
      )
        throw new ProjectionDispatchRecoveryRequiredError(
          await rebuiltPositions(group, revision, [{ checkpointKey: binding.checkpointKey, status }], (key) =>
            bounded(loadSubscriptionWriterReceipt(pool, key), signal),
          ),
        );
      if (
        revision.storedProjectionRevision !== binding.projectionRevision ||
        !writer ||
        status.initialized !== writer.saved ||
        !writerReceiptCurrent(writer, status.lastGlobalPosition)
      )
        refuse();
      if (adopt && generation !== undefined && token.activeGeneration !== generation) {
        // Generations only move forward, through a reset and replay under the
        // group lease that ends healthy (checked above). The cursor restarted
        // with it, so the position floor restarts too.
        if (BigInt(token.activeGeneration) <= BigInt(generation)) refuse();
        generation = token.activeGeneration;
        lastPosition = 0n;
      }
      generation ??= token.activeGeneration;
      const position = BigInt(writer.position);
      if (token.activeGeneration !== generation || position < lastPosition) refuse();
      const snapshot = group.getStatus();
      if (
        snapshot.subscriptions[0]?.lastGlobalPosition !== status.lastGlobalPosition ||
        snapshot.recoveryRequired ||
        snapshot.revisionStale
      )
        refuse();
      lastPosition = position;
      return { status, position, writer, snapshot };
    }
    check();
    // Every pass first proves the host runs this build and replay contract against
    // these databases; a restarted or misconfigured host is refused before any read.
    if ((await port.attest(signal)) !== fingerprint) refuse();
    check();
    progress.stage = "before";
    const before = await read(true);
    if (zeroMarkerMissing(before.writer))
      await bounded(restoreZeroSubscriptionRecoveryMarker(pool, binding.checkpointKey), signal);
    check();
    if (admission.requiredPosition !== undefined && before.position >= admission.requiredPosition)
      return { kind: "satisfied" as const, before, after: before, processed: 0 };
    if (
      admission.requiredPosition === undefined &&
      BigInt(before.status.sourceHeadGlobalPosition) <= before.position &&
      clock() - lastHostPassAt < IDLE_HOST_PASS_INTERVAL_MS
    ) {
      const rest: ProjectionRest = {
        lines: restingLines(binding, generation!, [restingMember(binding, before)]),
        forMs: lastHostPassAt + IDLE_HOST_PASS_INTERVAL_MS - clock(),
      };
      return { kind: "satisfied" as const, before, after: before, processed: 0, rest };
    }
    if (input.leaseHeld) {
      progress.stage = "lease";
      const held = await bounded(input.leaseHeld(signal), signal);
      check();
      if (held) return { kind: "contended" as const, before, after: before, processed: 0 };
    }
    // The run frame repeats the expectation, so a host that replaced the attested
    // one between attestation and this request refuses instead of running.
    progress.stage = "run";
    const reply = await port.run(fingerprint, signal);
    check();
    if (reply.kind === "failed") refuseFailed(reply);
    progress.stage = "after";
    const after = await read();
    check();
    progress.stage = "confirm";
    if (reply.kind === "contended") return { kind: "contended" as const, before, after, processed: 0 };
    // A new acquisition always outranks the durable writer fence, even across a
    // dispatcher restart. Each processed event occupies its own position in
    // (before, after]; a cascading group may also have committed up to its budget
    // of refreshes for the event it stopped at, without moving the checkpoint.
    const priorToken = before.writer.token === null ? 0n : BigInt(before.writer.token);
    if (
      reply.kind !== "applied" ||
      (before.writer.saved && !after.writer.saved) ||
      reply.checkpoint !== after.position ||
      reply.fencingToken <= lastToken ||
      reply.fencingToken <= priorToken ||
      BigInt(reply.processed) > after.position - before.position + BigInt(binding.cascadeBudget ?? 0) ||
      (after.position > before.position &&
        (after.writer.owner !== reply.ownerId || after.writer.token !== String(reply.fencingToken)))
    )
      refuse();
    if (
      !(await bounded(
        publish({
          runnerName: createProjectionGroupRunnerName(group),
          ownerId: reply.ownerId,
          fencingToken: reply.fencingToken,
          processed: reply.processed,
          status: after.snapshot,
        }),
        signal,
      ))
    )
      refuse();
    check();
    lastToken = reply.fencingToken;
    lastHostPassAt = clock();
    return { kind: "applied" as const, before, after, processed: reply.processed };
  }

  // One leased recovery step on the host, for a caller holding exclusive().
  // The host proves the same attestation as for a pass; each step acquires the
  // group lease anew, so its fence must exceed every fence seen so far. The
  // next pass rereads the group and adopts the rebuilt generation.
  async function recoverStep(signal: AbortSignal, request: RecoveryRequest = "recover"): Promise<RecoveryReply> {
    const recover = port.recover ?? refuse();
    const limit = deadlineSignal(PASS_LIMIT_MS);
    try {
      const within = AbortSignal.any([signal, drain.signal, limit.signal]);
      const check = () => {
        if (within.aborted) refuse();
        assertBound(input.projectionGroups);
      };
      check();
      if ((await port.attest(within)) !== fingerprint) refuse();
      check();
      const reply = await recover(fingerprint, within, request);
      check();
      if (reply.kind === "recovery") {
        if (reply.fencingToken <= lastToken) refuse();
        lastToken = reply.fencingToken;
      }
      return reply;
    } finally {
      limit.clear();
    }
  }

  // An operator's leased retry of one blocked stream on the host, for a caller
  // holding exclusive(), with the same attestation and fence rule as a recovery
  // step. It moves no checkpoint, so the next pass needs nothing adopted. The
  // subscription's blocked and poison counts are refreshed afterwards, as the
  // TypeScript retry refreshes them; that read is best-effort.
  async function retryStep(signal: AbortSignal, streamId: string, checkpointKey?: string): Promise<RetryReply> {
    const retry = port.retry ?? refuse();
    if (checkpointKey !== undefined && checkpointKey !== binding.checkpointKey) refuse();
    const limit = deadlineSignal(PASS_LIMIT_MS);
    try {
      const within = AbortSignal.any([signal, drain.signal, limit.signal]);
      const check = () => {
        if (within.aborted) refuse();
        assertBound(input.projectionGroups);
      };
      check();
      if ((await port.attest(within)) !== fingerprint) refuse();
      check();
      const reply = await retry(fingerprint, within, streamId);
      check();
      if (reply.kind === "retry") {
        if (reply.fencingToken <= lastToken) refuse();
        lastToken = reply.fencingToken;
        await bounded(subscription.refreshStatus(), AbortSignal.any([within, AbortSignal.timeout(10_000)])).catch(
          () => {},
        );
      }
      return reply;
    } finally {
      limit.clear();
    }
  }

  // Serialize the entire pass, including its durable readback. A wake admitted
  // during a poll cannot borrow that poll's (possibly earlier) source horizon.
  let tail = Promise.resolve();
  let admitted = 0;
  let exclusiveHeld = false;
  function pass(admission: Admission = {}) {
    if (drain.signal.aborted)
      return Promise.reject<Awaited<ReturnType<typeof execute>>>(new Error("Projection dispatch unavailable."));
    if (admitted >= 2 || exclusiveHeld)
      return Promise.reject<Awaited<ReturnType<typeof execute>>>(new ProjectionDispatchBusyError());
    admitted++;
    const result = tail
      .then(() => execute(admission))
      .finally(() => {
        admitted--;
      });
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    // A queued caller stops waiting as soon as it is cancelled; its callback
    // later refuses at its first check without touching the host.
    return admission.signal
      ? raceAbort(result, admission.signal, () => new Error("Projection dispatch unavailable."))
      : result;
  }
  return Object.freeze({
    group,
    binding,
    fingerprint,
    assertBound,
    pass,
    /** Starts a store write on behalf of a pass; refused once stop() begins. */
    track,
    /** Whether the host recovers this group itself (see recoverStep). */
    recoversNatively: port.recover !== undefined,
    /**
     * One native recovery step; call only inside exclusive(). `rebuild` is an
     * operator's rebuild, which resets even a current group.
     */
    recoverStep: (signal: AbortSignal, request?: RecoveryRequest) => {
      if (!exclusiveHeld) return Promise.reject<RecoveryReply>(new ProjectionDispatchBusyError());
      return recoverStep(signal, request);
    },
    /** An operator's retry of one blocked stream on the host; call only inside exclusive(). */
    retryStep: (signal: AbortSignal, streamId: string, checkpointKey?: string) => {
      if (!exclusiveHeld) return Promise.reject<RetryReply>(new ProjectionDispatchBusyError());
      return retryStep(signal, streamId, checkpointKey);
    },
    /**
     * Runs work (a leased recovery) after the queued passes, with no pass admitted
     * until it settles; stop() waits for it like a pass.
     */
    exclusive: <T>(work: () => Promise<T>): Promise<T> => {
      if (drain.signal.aborted) return Promise.reject<T>(new Error("Projection dispatch unavailable."));
      if (exclusiveHeld) return Promise.reject<T>(new ProjectionDispatchBusyError());
      exclusiveHeld = true;
      const result = tail
        .then(() => track(() => whileHeld(input.hold, drain.signal, work)))
        .finally(() => {
          exclusiveHeld = false;
        });
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    /** Resolves true only when no abandoned database call can still land. */
    stop: async () => {
      drain.abort();
      await tail;
      return detached === 0;
    },
  });
}
/** A native dispatcher: of a group with one subscription, or of one whose subscriptions read several sources. */
export type ProjectionDispatch = ReturnType<typeof createProjectionDispatch> | GroupProjectionDispatch;

/** Whether this dispatcher's group subscribes to this source under this checkpoint. */
export function dispatchSubscribes(dispatch: ProjectionDispatch, sourceContextName: string, checkpointKey: string) {
  const members = "members" in dispatch.binding ? dispatch.binding.members : [dispatch.binding];
  return members.some(
    (member) => member.sourceContextName === sourceContextName && member.checkpointKey === checkpointKey,
  );
}

/**
 * Holds each native dispatcher to the live groups and to a group of its own, so
 * no group is ever both scheduled and dispatched, or dispatched twice.
 */
export function assertDispatchesBound(
  dispatches: readonly ProjectionDispatch[] | undefined,
  groups: readonly ContextProjectionGroup[],
) {
  if (new Set(dispatches?.map((dispatch) => dispatch.group)).size !== (dispatches?.length ?? 0)) refuse();
  for (const dispatch of dispatches ?? []) dispatch.assertBound(groups);
}

/** The native dispatcher that owns this group, if any. */
export function dispatchFor(dispatches: readonly ProjectionDispatch[] | undefined, group: ContextProjectionGroup) {
  return dispatches?.find((dispatch) => dispatch.group === group);
}
