import { loadSubscriptionWriterReceipt, type ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import type { createProjectionReceiptPublisher } from "./control-plane";
import type { ProjectionPort } from "./projection-socket";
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
}>;

function refuse(): never {
  throw new Error("Unverified projection dispatch; handback required.");
}

export function createProjectionDispatch(
  input: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    binding: ProjectionBinding;
    port: ProjectionPort;
    publish: ReturnType<typeof createProjectionReceiptPublisher>;
  }>,
) {
  const { port, publish } = input;
  const binding = Object.freeze({ ...input.binding, eventTypes: Object.freeze([...input.binding.eventTypes]) });
  const matches = (candidate: ContextProjectionGroup) =>
    candidate.targetContextName === binding.targetContextName && candidate.projectionName === binding.projectionName;
  const group = input.projectionGroups.find(matches) ?? refuse();
  const pool = group.targetPool ?? refuse();
  const subscription = group.subscriptionRunners[0] ?? refuse();
  const handlers = binding.eventTypes.map((type) => subscription.handlers?.[type]);
  const sameEvents = (actual: readonly string[] | undefined) =>
    actual?.length === binding.eventTypes.length &&
    new Set(actual).size === actual.length &&
    binding.eventTypes.every((type) => actual.includes(type));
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
      (group.handlerKind ?? "projection") !== "projection" ||
      subscription.handlerKind !== "projection" ||
      subscription.targetContextName !== binding.targetContextName ||
      subscription.projectionName !== binding.projectionName ||
      subscription.subscriptionName !== binding.subscriptionName ||
      subscription.sourceContextName !== binding.sourceContextName ||
      subscription.subscriptionVersion !== binding.subscriptionVersion ||
      subscription.checkpointKey !== binding.checkpointKey ||
      subscription.order !== binding.order ||
      subscription.streamPrefixes?.length ||
      subscription.inlineApply ||
      !binding.eventTypes.length ||
      !sameEvents(subscription.eventTypes) ||
      !sameEvents(Object.keys(subscription.handlers ?? {})) ||
      !binding.eventTypes.every(
        (type, i) => typeof handlers[i] === "function" && subscription.handlers?.[type] === handlers[i],
      )
    )
      refuse();
  }
  assertBound(input.projectionGroups);
  const drain = new AbortController();
  let generation: string | undefined;
  let lastPosition = 0n;
  let lastToken = 0n;
  type Admission = Readonly<{ signal?: AbortSignal; check?: () => void; requiredPosition?: bigint }>;
  async function execute(admission: Admission) {
    const signal = admission.signal ? AbortSignal.any([admission.signal, drain.signal]) : drain.signal;
    function check() {
      if (signal.aborted) refuse();
      admission.check?.();
      assertBound(input.projectionGroups);
    }
    async function read() {
      check();
      const status = await subscription.refreshStatus();
      check();
      const writer = await loadSubscriptionWriterReceipt(pool, binding.checkpointKey);
      check();
      const revision = await group.refreshStatus({ captureRevisionSyncToken: true });
      check();
      const token = revision.revisionSyncToken;
      if (
        !token ||
        !("activeGeneration" in token) ||
        revision.revisionStale ||
        revision.recoveryRequired ||
        revision.storedProjectionRevision !== binding.projectionRevision ||
        !status.initialized ||
        status.recoveryRequired ||
        !writer ||
        writer.position !== writer.marker ||
        writer.position !== status.lastGlobalPosition
      )
        refuse();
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
    if (admission.requiredPosition !== undefined) {
      await port.probe("ready", signal);
      check();
    }
    const before = await read();
    check();
    if (admission.requiredPosition !== undefined && before.position >= admission.requiredPosition)
      return { kind: "satisfied" as const, before, after: before, processed: 0 };
    const reply = await port.run(signal);
    check();
    if (reply.kind === "failed") refuse();
    const after = await read();
    check();
    if (reply.kind === "contended") return { kind: "contended" as const, before, after, processed: 0 };
    if (
      reply.kind !== "applied" ||
      reply.checkpoint !== after.position ||
      reply.fencingToken <= lastToken ||
      (after.position > before.position &&
        (after.writer.owner !== reply.ownerId || after.writer.token !== String(reply.fencingToken)))
    )
      refuse();
    if (
      !(await publish({
        runnerName: createProjectionGroupRunnerName(group),
        ownerId: reply.ownerId,
        fencingToken: reply.fencingToken,
        processed: reply.processed,
        status: after.snapshot,
      }))
    )
      refuse();
    check();
    lastToken = reply.fencingToken;
    return { kind: "applied" as const, before, after, processed: reply.processed };
  }

  // Serialize the entire pass, including its durable readback. A wake admitted
  // during a poll cannot borrow that poll's (possibly earlier) source horizon.
  let tail = Promise.resolve();
  let admitted = 0;
  function pass(admission: Admission = {}) {
    if (drain.signal.aborted || admitted >= 2)
      return Promise.reject<Awaited<ReturnType<typeof execute>>>(new Error("Projection dispatch unavailable."));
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
    return result;
  }
  return Object.freeze({
    group,
    binding,
    assertBound,
    pass,
    stop: () => {
      drain.abort();
      return tail;
    },
  });
}
export type ProjectionDispatch = ReturnType<typeof createProjectionDispatch>;
