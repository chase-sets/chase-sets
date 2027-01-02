import type { ContextProjectionGroupStatus } from "@chase-sets/bounded-context-runtime";
import {
  deadlineSignal,
  ProjectionRebuildBlockedError,
  type PassFailure,
  type ProjectionDispatch,
  type ScheduleHold,
} from "./projection-dispatch";
import { createScheduledWakes, type EventToTurn } from "./projection-schedule-wakes";
import type { SchedulePort, ScheduleRun } from "./projection-socket";
import type { startProjectionDispatchPump } from "./worker";

/** What one pass did on the host, without its wait for the admission. */
export type NativeScheduleRun = Readonly<{
  outcome: "applied" | "contended" | "failed";
  runMs: number;
  processed: number;
}>;

type Reports = Pick<
  Parameters<typeof startProjectionDispatchPump>[0],
  "dispatch" | "onFailure" | "onRecovery" | "onPass" | "onServed" | "onStatus"
>;

/**
 * Whether the host attests a group's contract now: undefined when it gave no answer. The host refuses a whole
 * schedule for one group it does not run as named, so a group it has not attested joins only once it has.
 */
export type LateAttestation = (signal: AbortSignal) => Promise<boolean | undefined>;

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
const ATTEST_LIMIT_MS = 5_000;
// The host says at least every 30 s that it still looks at its groups.
const SILENT_LIMIT_MS = 120_000;
/** The longest a wake or an operator's request waits for the group's scheduled turn to end. */
const HOLD_LIMIT_MS = 60_000;
// As the dispatch pump's: the alert ignores counts seen over 120 s ago, and the counts of a
// group that nothing has read for this long are repeated no more.
const STATUS_REPEAT_INTERVAL_MS = 30_000;
const STATUS_REPEAT_LIMIT_MS = 300_000;

/**
 * A host that ended is started again within seconds. Its groups count as failed only once
 * none has been served for this long, or a restart would look like a failure of each.
 */
const UNSERVED_LIMIT_MS = 60_000;

const STAGES: ReadonlySet<string> = new Set(["before", "lease", "run", "after", "confirm", "readiness"]);
const CAUSES: ReadonlySet<string> = new Set([
  "deadline",
  "overrun",
  "waiting",
  "refused",
  "host",
  "not-run",
  "connect",
  "database",
]);
const OUTCOMES: ReadonlySet<string> = new Set(["applied", "contended", "failed"]);

/** One line for the host: the group and what only this worker knows of it. */
export function scheduledGroupLine(name: string, dispatch: ProjectionDispatch): string {
  const { group, binding } = dispatch;
  const members = "members" in binding ? binding.members : [binding];
  return JSON.stringify({
    group: name,
    // The host resets a group as its own runner does; a replay-only group has no rows it may drop.
    resetStrategy:
      group.resetStrategy === "truncate-owned-tables" || group.resetStrategy === "generation-cutover"
        ? group.resetStrategy
        : "none",
    cascadeBudgets: members.map((member) => member.cascadeBudget ?? 0),
    status: group.getStatus(),
  });
}

/**
 * The native host's own schedule of its groups. In place of a dispatch pump for each group,
 * the host polls, passes and recovers all of them while one connection is open, and tells
 * over it what happened. Each group's `pump` hands that to the same functions its dispatch
 * pump would have called, so logs, metrics and alerts read as they did.
 *
 * A connection that ends, for whatever reason, is opened again after a while. Each group whose
 * turn it cut off counts as failed at once, and every group when that takes over a minute:
 * nothing polls them.
 */
export function createNativeProjectionSchedule(
  input: Readonly<{
    port: Omit<SchedulePort, "runJobs">;
    /** What the host must attest to be asked. */
    fingerprint: string;
    pollIntervalMs: number;
    /**
     * `small`: a group with little to do may have its turn beside another's. `any`: or one with much to
     * do. `one` at a time by default.
     */
    turns?: "one" | "small" | "any";
    /** `told`: the wake relay tells the host of events and stores no wakes for these groups; `stored` by default. */
    wakes?: "stored" | "told";
    /** Every pass the host ran, including those this worker asked for itself. */
    onRan?: (group: string, run: NativeScheduleRun) => void;
    /**
     * The contexts whose database refuses the host, first when a schedule starts and then whenever
     * they change. `misconfigured`: those among them that are not what the host's bindings say, or
     * do not take its login, which no wait mends.
     */
    onRefused?: (contexts: readonly string[], misconfigured: readonly string[]) => void;
    /** The contexts the host's schedule cannot read, whenever they change. */
    onUnread?: (contexts: readonly string[]) => void;
    /**
     * The host has looked at its groups again: the longest that one with something to do has gone
     * without a turn.
     */
    onLooked?: (waitedMs: number) => void;
    /** A group's turn has applied an event that the wake relay announced. */
    onEventToTurn?: (turn: EventToTurn) => void;
    /**
     * A schedule started, or ended without having been told to, or the host refused it: for `group`,
     * when one of those it was given is not as the host runs it.
     */
    onConnection?: (state: "started" | "lost" | "refused", group?: string) => void;
    /** Monotonic milliseconds; defaults to performance.now(). */
    now?: () => number;
  }>,
) {
  type Group = Reports & {
    readonly line: string;
    readonly contexts: readonly string[];
    joined: boolean;
    observed?: Readonly<{ status: ContextProjectionGroupStatus; until: number }>;
  };
  const clock = input.now ?? (() => performance.now());
  const groups = new Map<string, Group>();
  const late = new Map<string, LateAttestation>();
  const stopped = new AbortController();
  const wakes = createScheduledWakes({
    told: input.wakes === "told",
    send: (sourceContextName) => run?.look(sourceContextName),
    onTurn: input.onEventToTurn,
  });
  let run: ScheduleRun | undefined;
  // A group has joined since the schedule under way was given its groups.
  let renewing = false;
  let running: Promise<void> | undefined;
  let failures = 0;
  let heardAt = clock();
  // When a schedule last ran, and the groups whose pass or recovery step was under way then.
  let servedAt = clock();
  const turning = new Map<string, Group>();
  let unread: readonly string[] = [];
  // The contexts not yet seen to answer the host's passes, unknown until its first schedule starts,
  // and those its looks have not read yet, unknown until it has looked at each.
  let unverified: ReadonlySet<string> | undefined;
  let unseen: ReadonlySet<string> | undefined;
  let misconfigured: readonly string[] = [];
  let repeating: ReturnType<typeof setInterval> | undefined;

  // Telemetry must not stop the schedule.
  function tell(report: () => void) {
    try {
      report();
    } catch {
      // Whoever reports deals with its own failures.
    }
  }

  function observe(group: Group, status: ContextProjectionGroupStatus) {
    group.observed = { status, until: clock() + STATUS_REPEAT_LIMIT_MS };
    tell(() => wakes.observed(status));
    tell(() => group.onStatus?.(status));
  }

  function repeatStatuses() {
    if (run && clock() - heardAt > SILENT_LIMIT_MS) run.kill();
    for (const group of groups.values()) {
      const { observed } = group;
      if (observed && clock() < observed.until) tell(() => group.onStatus?.(observed.status));
    }
  }

  /** With how far the group got as last told, by which the alert tells a slow one from a stuck one. */
  function passed(group: Group, step: "completed" | "failed") {
    tell(() => group.onPass?.(step, (group.observed?.status ?? group.dispatch.group.getStatus()).subscriptions));
  }

  function fail(group: Group, failure: PassFailure) {
    if (failure.stage !== "readiness") passed(group, "failed");
    tell(() => group.onFailure(failure));
  }

  function recovered(group: Group, outcome: unknown, reason: unknown) {
    switch (outcome) {
      case "recovered":
      case "contended":
        return tell(() => group.onRecovery?.(outcome));
      case "blocked": {
        tell(() => group.onServed?.());
        const status = group.observed?.status ?? group.dispatch.group.getStatus();
        return tell(() => group.onRecovery?.(outcome, new ProjectionRebuildBlockedError(status)));
      }
      case "failed":
        passed(group, "failed");
        return tell(() => group.onRecovery?.(outcome, new Error(String(reason))));
      default:
        throw new Error("Unknown schedule recovery.");
    }
  }

  /** Throws on whatever this build does not know, which ends the connection. */
  function take(line: string) {
    const event = JSON.parse(line) as Record<string, unknown>;
    const contexts = (named = event.contexts) => {
      if (!Array.isArray(named) || !named.every((name) => typeof name === "string"))
        throw new Error("Unknown schedule contexts.");
      return named as readonly string[];
    };
    switch (event.event) {
      case "looked":
        if (!Number.isFinite(event.waitedMs)) throw new Error("Unknown schedule wait.");
        tell(() => input.onLooked?.(event.waitedMs as number));
        // The host looks at every group each time, so what it told of them still holds.
        for (const group of groups.values())
          if (group.observed && !group.contexts.some((name) => unread.includes(name)))
            group.observed = { ...group.observed, until: clock() + STATUS_REPEAT_LIMIT_MS };
        unseen = new Set(unread.filter((name) => !unseen || unseen.has(name)));
        wakes.looked();
        return;
      case "unread":
        unread = contexts();
        // One it reads again it has read.
        unseen = unseen && new Set(unread.filter((name) => unseen!.has(name)));
        return tell(() => input.onUnread?.(unread));
      case "refused": {
        const refused = contexts();
        misconfigured = contexts(event.misconfigured);
        unverified = new Set(refused.filter((name) => !unverified || unverified.has(name)));
        return tell(() => input.onRefused?.(refused, misconfigured));
      }
    }
    const name = String(event.group);
    const group = groups.get(name);
    if (!group) throw new Error("Unknown scheduled group.");
    switch (event.event) {
      case "turn":
        if (event.over === true) turning.delete(name);
        else if (event.over === false) turning.set(name, group);
        else throw new Error("Unknown schedule turn.");
        return;
      case "status":
        return observe(group, event.status as ContextProjectionGroupStatus);
      case "completed":
        return passed(group, "completed");
      case "failed":
        if (!STAGES.has(String(event.stage)) || !CAUSES.has(String(event.cause)))
          throw new Error("Unknown schedule failure.");
        return fail(group, {
          stage: event.stage as PassFailure["stage"],
          cause: event.cause as PassFailure["cause"],
          ...(typeof event.code === "string" ? { code: event.code } : {}),
        });
      case "recovery":
        return recovered(group, event.outcome, event.reason);
      case "recovering":
        return tell(() => group.onServed?.());
      case "ran":
        if (!OUTCOMES.has(String(event.outcome))) throw new Error("Unknown schedule pass.");
        if (event.outcome === "applied") tell(() => group.onServed?.());
        return tell(() =>
          input.onRan?.(name, {
            outcome: event.outcome as NativeScheduleRun["outcome"],
            runMs: Number(event.runMs),
            processed: Number(event.processed),
          }),
        );
      default:
        throw new Error("Unknown schedule event.");
    }
  }

  /** One connection, from its opening to its end; what the host answered when it did not start. */
  async function connect(): Promise<string | undefined> {
    let started = false;
    let answer: string | undefined;
    heardAt = clock();
    renewing = false;
    const connection = input.port.run(
      input.fingerprint,
      [
        ...[...groups.values()].filter((group) => group.joined).map((group) => group.line),
        JSON.stringify({ start: { pollMs: input.pollIntervalMs, turns: input.turns ?? "one" } }),
      ],
      (line) => {
        heardAt = clock();
        if (started) {
          try {
            take(line);
          } catch {
            connection.kill();
          }
        } else if (line === "started") {
          started = true;
          failures = 0;
          unread = [];
          tell(() => input.onConnection?.("started"));
        } else {
          answer = line;
          connection.kill();
        }
      },
    );
    run = connection;
    try {
      if (stopped.signal.aborted) connection.stop();
      await connection.ended;
    } finally {
      run = undefined;
      if (started) servedAt = clock();
    }
    return started ? undefined : (answer ?? "");
  }

  async function schedule() {
    while (!stopped.signal.aborted) {
      let answer: string | undefined = "";
      try {
        answer = await connect();
      } catch {
        // As a connection that could not be opened.
      }
      if (stopped.signal.aborted) return;
      // The host still ends the schedule of a connection that was lost.
      if (answer === "busy") {
        await pause(RECONNECT_MIN_MS, stopped.signal);
        continue;
      }
      // Nothing polls its groups now, and the relay may have stored no wake for their last events.
      wakes.down();
      const [refused, group] = answer?.split(" ", 2) ?? [];
      if (answer === undefined && !renewing) tell(() => input.onConnection?.("lost"));
      else if (refused === "refused") tell(() => input.onConnection?.("refused", group));
      // The host ended during their turns, and may have because of one of them.
      for (const group of turning.values()) fail(group, { stage: "run", cause: "host" });
      turning.clear();
      if (answer === undefined && renewing) continue;
      if (refused === "refused" || clock() - servedAt >= UNSERVED_LIMIT_MS)
        for (const group of groups.values())
          fail(group, { stage: "attest", cause: refused === "refused" ? "refused" : "host" });
      await backOff(Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(6, failures++)));
    }
  }

  /**
   * Asks for a group that the host has not attested, with growing waits, and then has the schedule begin again with
   * it. Until then, and for good once the host has attested something else, the group counts as failed.
   */
  async function join(group: Group, attest: LateAttestation) {
    let refused = false;
    for (let tries = 0; ; tries++) {
      await pause(Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(6, tries)), stopped.signal);
      if (stopped.signal.aborted) return;
      if (refused) {
        passed(group, "failed");
        continue;
      }
      const limit = deadlineSignal(ATTEST_LIMIT_MS);
      let attested: boolean | undefined;
      try {
        attested = await attest(AbortSignal.any([stopped.signal, limit.signal]));
      } catch {
        // No answer.
      } finally {
        limit.clear();
      }
      if (stopped.signal.aborted) return;
      if (attested) {
        group.joined = true;
        renewing = true;
        run?.stop();
        return;
      }
      refused = attested === false;
      fail(group, { stage: "attest", cause: refused ? "refused" : "host" });
    }
  }

  /** Ends early for a host that did not answer and does again: it has been started anew. */
  async function backOff(ms: number) {
    let silent = false;
    for (let left = ms; left > 0 && !stopped.signal.aborted; left -= RECONNECT_MIN_MS) {
      await pause(Math.min(left, RECONNECT_MIN_MS), stopped.signal);
      const limit = deadlineSignal(RECONNECT_MIN_MS);
      try {
        await input.port.attest(AbortSignal.any([stopped.signal, limit.signal]));
        if (silent) return;
      } catch {
        silent = true;
      } finally {
        limit.clear();
      }
    }
  }

  async function stop() {
    stopped.abort();
    wakes.stopped();
    clearInterval(repeating);
    // The turn under way ends first, with its read back and its receipt.
    run?.stop();
    await running;
  }

  return Object.freeze({
    /** Keeps a pass, recovery or retry that this worker asks for itself apart from the group's scheduled turns. */
    hold:
      (name: string): ScheduleHold =>
      async (signal) => {
        const limit = deadlineSignal(HOLD_LIMIT_MS);
        try {
          const release = await input.port.hold(input.fingerprint, name, AbortSignal.any([signal, limit.signal]));
          return (
            release &&
            (() => {
              // The schedule does not tell of a pass that this worker asked for before its next look.
              const group = groups.get(name);
              if (group) tell(() => wakes.observed(group.dispatch.group.getStatus(), true));
              release();
            })
          );
        } catch (error) {
          // Its turn takes long; whoever waits for it defers, uncharged.
          if (limit.signal.aborted && !signal.aborted) return undefined;
          throw error;
        } finally {
          limit.clear();
        }
      },
    /** Takes the place of the group's dispatch pump, once `start` is called. */
    pump: (name: string, options: Reports & Readonly<{ attest?: LateAttestation }>) => {
      if (running || groups.has(name)) throw new Error("Projection group already scheduled.");
      const { attest, dispatch, onFailure, onRecovery, onPass, onServed, onStatus } = options;
      const status = dispatch.group.getStatus();
      wakes.add(status);
      if (attest) late.set(name, attest);
      groups.set(name, {
        joined: !attest,
        dispatch,
        onFailure,
        onRecovery,
        onPass,
        onServed,
        onStatus,
        line: scheduledGroupLine(name, dispatch),
        contexts: [status.targetContextName, ...status.subscriptions.map((member) => member.sourceContextName)],
      });
      return {
        /** Ends the whole schedule. Resolves true only when the dispatcher confirmed a quiescent drain too. */
        stop: async () => {
          const [drained] = await Promise.all([dispatch.stop(), stop()]);
          return drained;
        },
      };
    },
    /** For the wake relay. */
    wakes: wakes.relay,
    /** Starts the schedule of every group that was given a pump. */
    start: () => {
      if (running || groups.size === 0) return;
      repeating = setInterval(repeatStatuses, STATUS_REPEAT_INTERVAL_MS);
      repeating.unref?.();
      running = schedule();
      for (const [name, attest] of late) void join(groups.get(name)!, attest);
    },
    /**
     * The contexts whose database has not answered the host yet, and those that are misconfigured
     * among them: undefined until the host has tried each. One that did and then refuses is not
     * among them.
     */
    unverified: () =>
      unverified &&
      unseen && {
        contexts: [...new Set([...unverified, ...unseen])],
        misconfigured: misconfigured.filter((name) => unverified!.has(name)),
      },
    /** The groups whose turn is under way, the one that began first in front. */
    turning: () => [...turning.keys()],
    stop,
  });
}
export type NativeProjectionSchedule = ReturnType<typeof createNativeProjectionSchedule>;

function pause(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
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
