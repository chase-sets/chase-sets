import {
  loadSubscriptionWriterReceipt,
  restoreZeroSubscriptionRecoveryMarker,
  type ContextProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import type { createProjectionReceiptPublisher } from "./control-plane";
import {
  deadlineSignal,
  explainPassFailure,
  IDLE_HOST_PASS_INTERVAL_MS,
  ProjectionDispatchBusyError,
  ProjectionDispatchRecoveryRequiredError,
  projectionRecoveryOwned,
  raceAbort,
  rebuiltPositions,
  refuseFailed,
  restingMember,
  UNVERIFIED,
  whileHeld,
  writerReceiptCurrent,
  zeroMarkerMissing,
  type GroupBinding,
  type PassProgress,
  type ProjectionBinding,
  type ScheduleHold,
} from "./projection-dispatch";
import { restingLines, type ProjectionRest } from "./projection-idle-check";
import {
  groupHostFingerprint,
  type GroupHostSetting,
  type GroupProjectionPort,
  type GroupRecoveryReply,
  type HostDatabases,
  type RecoveryRequest,
  type RetryReply,
} from "./projection-socket";
import { createProjectionGroupRunnerName } from "./worker-lease";

function refuse(): never {
  throw new Error(UNVERIFIED);
}

// As for one subscription: a pass, including preflight, socket IPC and readback.
const PASS_LIMIT_MS = 165_000;

/**
 * The dispatcher of a group whose subscriptions read several sources under one
 * lease, served by the native host on one socket. It holds the host to the same
 * contract as createProjectionDispatch, member by member: the attested build,
 * replay contract and bindings before every call; each member's durable writer
 * receipt, checkpoint and recovery state before and after a pass; one generation
 * for the whole group; and a fence above every one seen. A member the host did
 * not run (after a blocked order, or deferred) must not have moved. Passes,
 * recovery and retries are serialized as there.
 *
 * A pass in which an event waits for another projection is `applied` with `waits`: what
 * it names is confirmed and published, but the group is not caught up.
 *
 * A pass reports the position, status and writer of one member, the one whose
 * checkpoint the caller names (a delegated wake for that subscription), or the
 * first; `members` carries every member's.
 */
export function createGroupProjectionDispatch(
  input: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    binding: GroupBinding;
    port: GroupProjectionPort;
    publish: ReturnType<typeof createProjectionReceiptPublisher>;
    leaseHeld?: (signal: AbortSignal) => Promise<boolean>;
    /** Present while the host schedules the group's passes itself. */
    hold?: ScheduleHold;
    now?: () => number;
    host: Readonly<{
      build: string;
      allowUnversioned?: boolean;
      databases: HostDatabases;
      /** A setting the group's runner reads, which the host attests (see groupHostFingerprint). */
      setting?: GroupHostSetting;
    }>;
  }>,
) {
  const { port, publish } = input;
  const members: readonly ProjectionBinding[] = Object.freeze(
    input.binding.members.map((member) =>
      Object.freeze({ ...member, eventTypes: Object.freeze([...member.eventTypes]) }),
    ),
  );
  const binding: GroupBinding = Object.freeze({ ...input.binding, members });
  if (input.host.build === "unversioned" && input.host.allowUnversioned !== true) refuse();
  if (members.length !== port.members) refuse();
  let fingerprint: string;
  try {
    fingerprint = groupHostFingerprint({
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
  const handlerKind = binding.handlerKind ?? "projection";
  const group = input.projectionGroups.find(matches) ?? refuse();
  const pool = group.targetPool ?? refuse();
  const subscriptions = members.map((member, i) => {
    const subscription = group.subscriptionRunners[i];
    if (subscription?.checkpointKey !== member.checkpointKey) refuse();
    return subscription;
  });
  const handlers = members.map((member, i) => member.eventTypes.map((type) => subscriptions[i]!.handlers?.[type]));
  const sameEvents = (expected: readonly string[], actual: readonly string[] | undefined) =>
    actual?.length === expected.length &&
    new Set(actual).size === actual.length &&
    expected.every((type) => actual.includes(type));
  const samePrefixes = (expected: readonly string[] | undefined, actual: readonly string[] | undefined) =>
    (actual ?? []).length === (expected ?? []).length && (actual ?? []).every((prefix, i) => prefix === expected?.[i]);
  // Each member is bound as createProjectionDispatch binds its one subscription.
  function memberBound(i: number) {
    const member = members[i]!;
    const subscription = subscriptions[i]!;
    return (
      group.subscriptionRunners[i] === subscription &&
      subscription.handlerKind === handlerKind &&
      subscription.targetContextName === binding.targetContextName &&
      subscription.projectionName === binding.projectionName &&
      member.targetContextName === binding.targetContextName &&
      member.projectionName === binding.projectionName &&
      member.projectionRevision === binding.projectionRevision &&
      subscription.subscriptionName === member.subscriptionName &&
      subscription.sourceContextName === member.sourceContextName &&
      subscription.subscriptionVersion === member.subscriptionVersion &&
      subscription.checkpointKey === member.checkpointKey &&
      subscription.order === member.order &&
      subscription.projectionCascadeChunkSize === member.cascadeBudget &&
      samePrefixes(member.streamPrefixes, subscription.streamPrefixes) &&
      !subscription.inlineApply &&
      member.eventTypes.length > 0 &&
      sameEvents(member.eventTypes, subscription.eventTypes) &&
      (subscription.nativeHost === true
        ? Object.keys(subscription.handlers ?? {}).length === 0
        : sameEvents(member.eventTypes, Object.keys(subscription.handlers ?? {})) &&
          member.eventTypes.every(
            (type, j) => typeof handlers[i]![j] === "function" && subscription.handlers?.[type] === handlers[i]![j],
          ))
    );
  }
  function assertBound(groups: readonly ContextProjectionGroup[]) {
    const found = groups.filter(matches);
    if (
      found.length !== 1 ||
      found[0] !== group ||
      group.targetPool !== pool ||
      group.projectionRevision !== binding.projectionRevision ||
      group.sourceContextNames.length !== members.length ||
      !members.every((member) => group.sourceContextNames.includes(member.sourceContextName)) ||
      group.subscriptionRunners.length !== members.length ||
      (group.handlerKind ?? "projection") !== handlerKind ||
      !members.every((_, i) => memberBound(i))
    )
      refuse();
  }
  assertBound(input.projectionGroups);
  const drain = new AbortController();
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
  const lastPositions = members.map(() => 0n);
  let lastToken = 0n;
  const clock = input.now ?? (() => performance.now());
  let lastHostPassAt = Number.NEGATIVE_INFINITY;
  type Admission = Readonly<{
    signal?: AbortSignal;
    check?: () => void;
    requiredPosition?: bigint;
    /** The member a delegated wake is for; its position answers requiredPosition. */
    checkpointKey?: string;
  }>;
  function memberIndex(checkpointKey: string | undefined) {
    if (checkpointKey === undefined) return 0;
    const index = members.findIndex((member) => member.checkpointKey === checkpointKey);
    return index < 0 ? refuse() : index;
  }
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
    const selected = memberIndex(admission.checkpointKey);
    function check() {
      if (signal.aborted) refuse();
      admission.check?.();
      assertBound(input.projectionGroups);
    }
    async function read(adopt = false) {
      check();
      const statuses: Awaited<ReturnType<(typeof subscriptions)[number]["refreshStatus"]>>[] = [];
      for (const subscription of subscriptions) {
        statuses.push(await bounded(subscription.refreshStatus(), signal));
        check();
      }
      const writers: Awaited<ReturnType<typeof loadSubscriptionWriterReceipt>>[] = [];
      for (const member of members) {
        writers.push(await bounded(loadSubscriptionWriterReceipt(pool, member.checkpointKey), signal));
        check();
      }
      const revision = await bounded(group.refreshStatus({ captureRevisionSyncToken: true }), signal);
      check();
      const token = revision.revisionSyncToken;
      // A group no build has bootstrapped starts with the leased recovery.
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
        statuses.some((status) => status.recoveryRequired)
      )
        throw new ProjectionDispatchRecoveryRequiredError(
          await rebuiltPositions(
            group,
            revision,
            members.map(({ checkpointKey }, i) => ({ checkpointKey, status: statuses[i]! })),
            (key) => bounded(loadSubscriptionWriterReceipt(pool, key), signal),
          ),
        );
      if (revision.storedProjectionRevision !== binding.projectionRevision) refuse();
      for (const [i, status] of statuses.entries()) {
        const writer = writers[i];
        if (!writer || status.initialized !== writer.saved || !writerReceiptCurrent(writer, status.lastGlobalPosition))
          refuse();
      }
      if (adopt && generation !== undefined && token.activeGeneration !== generation) {
        // A completed, leased recovery started a newer generation; every
        // member's cursor restarted with it.
        if (BigInt(token.activeGeneration) <= BigInt(generation)) refuse();
        generation = token.activeGeneration;
        lastPositions.fill(0n);
      }
      generation ??= token.activeGeneration;
      if (token.activeGeneration !== generation) refuse();
      const read = statuses.map((status, i) => {
        const writer = writers[i]!;
        const position = BigInt(writer.position);
        if (position < lastPositions[i]!) refuse();
        return Object.freeze({ status, position, writer });
      });
      const snapshot = group.getStatus();
      if (
        snapshot.subscriptions.length !== members.length ||
        statuses.some((status, i) => snapshot.subscriptions[i]?.lastGlobalPosition !== status.lastGlobalPosition) ||
        snapshot.recoveryRequired ||
        snapshot.revisionStale
      )
        refuse();
      for (const [i, member] of read.entries()) lastPositions[i] = member.position;
      const chosen = read[selected]!;
      return { ...chosen, snapshot, members: Object.freeze(read) };
    }
    check();
    if ((await port.attest(signal)) !== fingerprint) refuse();
    check();
    progress.stage = "before";
    const before = await read(true);
    for (const [i, { writer }] of before.members.entries()) {
      if (!zeroMarkerMissing(writer)) continue;
      await bounded(restoreZeroSubscriptionRecoveryMarker(pool, members[i]!.checkpointKey), signal);
      check();
    }
    check();
    if (admission.requiredPosition !== undefined && before.position >= admission.requiredPosition)
      return { kind: "satisfied" as const, before, after: before, processed: 0 };
    if (
      admission.requiredPosition === undefined &&
      before.members.every((member) => BigInt(member.status.sourceHeadGlobalPosition) <= member.position) &&
      clock() - lastHostPassAt < IDLE_HOST_PASS_INTERVAL_MS
    ) {
      const rest: ProjectionRest = {
        lines: restingLines(
          binding,
          generation!,
          before.members.map((read, i) => restingMember(members[i]!, read)),
        ),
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
    progress.stage = "run";
    const reply = await port.run(fingerprint, signal);
    check();
    if (reply.kind === "failed") refuseFailed(reply);
    progress.stage = "after";
    const after = await read();
    check();
    progress.stage = "confirm";
    if (reply.kind !== "applied") return { kind: "contended" as const, before, after, processed: 0 };
    // The fence outranks every member's durable writer fence. Each member that
    // ran reports its checkpoint and applied at most its new positions, plus, for
    // a cascading member, up to its budget of refreshes for the event it stopped
    // at; one that did not run has not moved.
    if (
      reply.fencingToken <= lastToken ||
      before.members.some(
        (member) => member.writer.token !== null && reply.fencingToken <= BigInt(member.writer.token),
      ) ||
      reply.members.length < 1 ||
      reply.members.length > members.length
    )
      refuse();
    let processed = 0;
    for (const [i, now] of after.members.entries()) {
      const was = before.members[i]!;
      if (was.writer.saved && !now.writer.saved) refuse();
      const ran = reply.members[i];
      if (!ran) {
        if (now.position !== was.position) refuse();
        continue;
      }
      if (
        ran.checkpoint !== now.position ||
        BigInt(ran.processed) > now.position - was.position + BigInt(members[i]!.cascadeBudget ?? 0) ||
        (now.position > was.position &&
          (now.writer.owner !== reply.ownerId || now.writer.token !== String(reply.fencingToken)))
      )
        refuse();
      processed += ran.processed;
    }
    if (
      !(await bounded(
        publish({
          runnerName: createProjectionGroupRunnerName(group),
          ownerId: reply.ownerId,
          fencingToken: reply.fencingToken,
          processed,
          status: after.snapshot,
        }),
        signal,
      ))
    )
      refuse();
    check();
    lastToken = reply.fencingToken;
    lastHostPassAt = clock();
    return { kind: "applied" as const, before, after, processed, waits: reply.waits === true };
  }

  // One leased recovery step of the whole group on the host, for a caller
  // holding exclusive(); the same attestation and fence rule as a pass.
  async function recoverStep(signal: AbortSignal, request: RecoveryRequest = "recover"): Promise<GroupRecoveryReply> {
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
      const reply = await port.recover(fingerprint, within, request);
      check();
      if (reply.kind === "recovery") {
        if (reply.fencingToken <= lastToken || (reply.members?.length ?? 0) > members.length) refuse();
        lastToken = reply.fencingToken;
      }
      return reply;
    } finally {
      limit.clear();
    }
  }

  // An operator's retry of one blocked stream of the member whose checkpoint
  // `checkpointKey` names; it moves no checkpoint. That member's blocked and
  // poison counts are refreshed afterwards, best-effort.
  async function retryStep(signal: AbortSignal, streamId: string, checkpointKey?: string): Promise<RetryReply> {
    const member = members.findIndex((candidate) => candidate.checkpointKey === checkpointKey);
    if (member < 0) refuse();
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
      const reply = await port.retry(fingerprint, within, member, streamId);
      check();
      if (reply.kind === "retry") {
        if (reply.fencingToken <= lastToken) refuse();
        lastToken = reply.fencingToken;
        await bounded(
          subscriptions[member]!.refreshStatus(),
          AbortSignal.any([within, AbortSignal.timeout(10_000)]),
        ).catch(() => {});
      }
      return reply;
    } finally {
      limit.clear();
    }
  }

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
    track,
    recoversNatively: true as const,
    recoverStep: (signal: AbortSignal, request?: RecoveryRequest) => {
      if (!exclusiveHeld) return Promise.reject<GroupRecoveryReply>(new ProjectionDispatchBusyError());
      return recoverStep(signal, request);
    },
    retryStep: (signal: AbortSignal, streamId: string, checkpointKey?: string) => {
      if (!exclusiveHeld) return Promise.reject<RetryReply>(new ProjectionDispatchBusyError());
      return retryStep(signal, streamId, checkpointKey);
    },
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
    stop: async () => {
      drain.abort();
      await tail;
      return detached === 0;
    },
  });
}
export type GroupProjectionDispatch = ReturnType<typeof createGroupProjectionDispatch>;
