import type { IdlePort } from "./projection-socket";

/**
 * What the native host reads of a group while nothing happens to it, as the lines its idle
 * check answers. A pass that found the group caught up wrote them down; the group may go
 * without another pass only while every one of them comes back as it was.
 */
export type ProjectionRest = Readonly<{
  lines: readonly string[];
  /** How long the group may still go without a pass of its host. */
  forMs: number;
}>;

type RestingMember = Readonly<{
  sourceContextName: string;
  checkpointKey: string;
  position: string;
  /** The fence of the checkpoint's last writer. */
  token: string | null;
  blockedStreams: number;
  poisonEvents: number;
}>;

/**
 * Each source's events end at the member's checkpoint, the recovery marker is there too,
 * the group is active in the same generation and revision, and as many streams are blocked.
 */
export function restingLines(
  group: Readonly<{ targetContextName: string; projectionName: string; projectionRevision: number }>,
  generation: string,
  members: readonly RestingMember[],
): readonly string[] {
  const target = group.targetContextName;
  return [
    `group ${target} ${group.projectionName} ${group.projectionRevision} active ${generation} -`,
    ...members.flatMap((member) => [
      `head ${member.sourceContextName} ${member.position}`,
      `member ${target} ${member.checkpointKey} ${member.position} ${member.position} ${member.token ?? "-"} ${member.blockedStreams} ${member.poisonEvents}`,
    ]),
  ];
}

/** One question reads every context once, so this is also how often each is read. */
const IDLE_CHECK_INTERVAL_MS = 1_000;
const NOTHING: ReadonlySet<string> = new Set();

/**
 * Asks the native host what is stored of its groups, once a second for all of them
 * together. It only ever says that a group is unchanged. A host that does not answer, a
 * context it could not read and a group that moved all say nothing, and the caller then
 * finds out for itself as it would without the check.
 */
export function createProjectionIdleCheck(
  input: Readonly<{
    port: IdlePort;
    /** What the host must attest to be asked. */
    fingerprint: string;
    /**
     * The contexts that went unread, whenever they change: all of them, as undefined,
     * when the host did not answer.
     */
    onUnread?: (contexts: readonly string[] | undefined) => void;
    /** Monotonic milliseconds; defaults to performance.now(). */
    now?: () => number;
  }>,
) {
  const clock = input.now ?? (() => performance.now());
  const stopped = new AbortController();
  let startedAt = Number.NEGATIVE_INFINITY;
  let previous: Promise<unknown> = Promise.resolve();
  let next: Promise<ReadonlySet<string>> | undefined;
  let unread = "";
  function report(contexts: readonly string[] | undefined) {
    const now = contexts?.join(" ") ?? "all";
    if (now === unread || stopped.signal.aborted) return;
    unread = now;
    try {
      input.onUnread?.(contexts);
    } catch {
      // Telemetry must not stop the check.
    }
  }
  // Whoever asks shares the next question to be sent, never one already under way, whose
  // answer could be older than what the asker saw.
  function ask() {
    if (next) return next;
    const question = previous.then(async () => {
      await pause(startedAt + IDLE_CHECK_INTERVAL_MS - clock(), stopped.signal);
      next = undefined;
      if (stopped.signal.aborted) return NOTHING;
      startedAt = clock();
      try {
        const lines = await input.port.check(input.fingerprint, stopped.signal);
        report(lines.filter((line) => line.startsWith("unread ")).map((line) => line.slice("unread ".length)));
        return new Set(lines);
      } catch {
        report(undefined);
        return NOTHING;
      }
    });
    next = question;
    previous = question;
    return question;
  }
  return Object.freeze({
    /** Whether all that a confirmed pass read of the group is still so, read after this call. */
    unchanged: async (rest: ProjectionRest): Promise<boolean> => {
      if (stopped.signal.aborted || rest.lines.length === 0) return false;
      const answer = await ask();
      return rest.lines.every((line) => answer.has(line));
    },
    /** Resolves once no question is under way. */
    stop: async () => {
      stopped.abort();
      await previous;
    },
  });
}
export type ProjectionIdleCheck = ReturnType<typeof createProjectionIdleCheck>;

function pause(ms: number, signal: AbortSignal) {
  if (!(ms > 0) || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}
