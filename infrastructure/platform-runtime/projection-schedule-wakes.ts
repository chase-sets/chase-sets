import type { ContextProjectionGroupStatus } from "@chase-sets/bounded-context-runtime";

/** What the wake relay does with the groups that the native host's schedule runs. */
export type ScheduledWakes = Readonly<{
  /** Has the host look at a source at once instead of within the second. */
  look: (sourceContextName: string) => void;
  /** Whether the schedule runs the group of this checkpoint. */
  has: (checkpointKey: string) => boolean;
  /**
   * Whether it finds the events of its groups by itself now, so that they need no stored wake. Not
   * before it has looked at their sources once, and not after its connection has ended.
   */
  isLooking: () => boolean;
  /** Whether its connection ended, or never came about, and it does not look again yet. */
  isDown: () => boolean;
  /** Calls `listener` each time it goes down; returns what ends that. */
  onDown: (listener: () => void) => () => void;
  /** An event at `position` of the checkpoint's source, stored at `storedAt`, is for its group. */
  expect: (checkpointKey: string, position: bigint | number | string, storedAt: string) => void;
}>;

/** From an event to the end of the turn that applied it, by how its group came to have that turn. */
export type EventToTurn = Readonly<{ wake: "stored" | "told"; durationMs: number }>;

// A group that took longer has another worker, a blocked stream or a rebuild before the event.
const EXPECTED_LIMIT_MS = 300_000;

/**
 * Follows the schedule's connection for the relay. With `told` the relay tells the host of events and
 * stores no wake for a scheduled group while the schedule looks for itself. Without it nothing
 * changes for the relay, and only the time from an event to its turn is measured, to compare the two.
 */
export function createScheduledWakes(
  input: Readonly<{
    told: boolean;
    /** Sends the source's name over the schedule's connection, if there is one. */
    send: (sourceContextName: string) => void;
    onTurn?: (turn: EventToTurn) => void;
    /** Wall clock milliseconds, as events are stored by it. */
    now?: () => number;
  }>,
) {
  const clock = input.now ?? Date.now;
  const checkpoints = new Set<string>();
  const listeners = new Set<() => void>();
  // Where a checkpoint stands and when that was first told.
  const reached = new Map<string, Readonly<{ position: bigint; at: number }>>();
  // One open event for each checkpoint: those that come meanwhile are mostly applied with it.
  const expected = new Map<string, Readonly<{ position: bigint; storedAt: number; wake: EventToTurn["wake"] }>>();
  let state: "starting" | "looking" | "down" | "stopped" = "starting";

  const isLooking = () => input.told && state === "looking";

  function report(wake: EventToTurn["wake"], durationMs: number) {
    try {
      input.onTurn?.({ wake, durationMs: Math.max(0, durationMs) });
    } catch {
      // Telemetry must not stop the schedule or the relay.
    }
  }

  const relay: ScheduledWakes = {
    look: (sourceContextName) => {
      if (isLooking()) input.send(sourceContextName);
    },
    has: (checkpointKey) => checkpoints.has(checkpointKey),
    isLooking,
    isDown: () => input.told && state === "down",
    onDown: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    expect: (checkpointKey, position, storedAt) => {
      const stored = Date.parse(storedAt);
      if (!checkpoints.has(checkpointKey) || !Number.isFinite(stored)) return;
      const open = expected.get(checkpointKey);
      if (open && clock() - open.storedAt < EXPECTED_LIMIT_MS) return;
      const wake = isLooking() ? "told" : "stored";
      const stands = reached.get(checkpointKey);
      if (stands && stands.position >= BigInt(position)) {
        // The turn was quicker than the relay's own reads.
        expected.delete(checkpointKey);
        return report(wake, stands.at - stored);
      }
      expected.set(checkpointKey, { position: BigInt(position), storedAt: stored, wake });
    },
  };

  return Object.freeze({
    relay,
    /** A group that the schedule will run. */
    add: (status: ContextProjectionGroupStatus) => {
      for (const member of status.subscriptions) checkpoints.add(member.checkpointKey);
    },
    /** It has looked at the sources of all its groups. */
    looked: () => {
      if (state !== "stopped") state = "looking";
    },
    /** Its connection ended or was refused. */
    down: () => {
      if (state === "down" || state === "stopped") return;
      state = "down";
      if (input.told) for (const listener of [...listeners]) listener();
    },
    /** This worker ends it, and with it its relay. */
    stopped: () => {
      state = "stopped";
    },
    /** `isAsked`: after a pass that this worker asked for, which need not have read every row again. */
    observed: (status: ContextProjectionGroupStatus, isAsked = false) => {
      for (const { checkpointKey, lastGlobalPosition } of status.subscriptions) {
        const position = BigInt(lastGlobalPosition);
        const before = reached.get(checkpointKey);
        if (before && (before.position === position || (isAsked && before.position > position))) continue;
        const at = clock();
        reached.set(checkpointKey, { position, at });
        const open = expected.get(checkpointKey);
        if (!open || position < open.position) continue;
        expected.delete(checkpointKey);
        if (at - open.storedAt < EXPECTED_LIMIT_MS) report(open.wake, at - open.storedAt);
      }
    },
  });
}
