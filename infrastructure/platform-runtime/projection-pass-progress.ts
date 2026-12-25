import { projectionDependencyWaitEventId } from "@chase-sets/bounded-context-runtime";
import type { WorkerRuntimeObserver } from "./worker";

/**
 * What became of one attempt to run a projection group. `deferred`: the attempt
 * ended without a verdict on the group, because another holder has it, the
 * worker is stopping, or its rebuild is running.
 */
export type ProjectionPassStep = "started" | "completed" | "deferred" | "failed";

export type ProjectionPassProgress = Readonly<{
  targetContextName: string;
  projectionName: string;
  /** How long this worker has kept trying without completing a pass; 0 when it is not trying. */
  stalledSeconds: number;
  /** Unix seconds of the last pass this worker completed; 0 before the first. */
  completedAtSeconds: number;
}>;

// A failing group is tried again within its backoff (60 s at most) plus one native pass
// or recovery step (165 s at most). A longer silence means the worker stopped trying,
// because the group is caught up, being rebuilt or run elsewhere, so the clock stops.
const RETRY_GAP_MS = 240_000;

type GroupState = {
  // Start of the first attempt since the last completed pass.
  openedAt: number | null;
  running: boolean;
  failedAt: number | null;
  // The events the group has waited for since its last completed pass.
  heldEventIds: Set<string>;
  completedAt: number;
};

/**
 * Tells a group whose passes keep failing, or whose pass never ends, from one that
 * has nothing to do. Time since the last completed pass cannot: a caught-up group can
 * wait a long time for its turn while others replay.
 */
export function createProjectionPassProgress(options: Readonly<{ now?: () => number }> = {}) {
  const now = options.now ?? (() => Date.now());
  const groups = new Map<string, GroupState>();

  const failedRecently = (state: GroupState, at: number) =>
    state.failedAt !== null && at - state.failedAt <= RETRY_GAP_MS;

  /** `runnerName` is createProjectionGroupRunnerName(group). */
  function record(runnerName: string, step: ProjectionPassStep, error?: unknown): void {
    const at = now();
    const state: GroupState = groups.get(runnerName) ?? {
      openedAt: null,
      running: false,
      failedAt: null,
      heldEventIds: new Set(),
      completedAt: 0,
    };
    groups.set(runnerName, state);
    const wasRunning = state.running;
    state.running = step === "started";
    if (step === "completed") {
      state.openedAt = null;
      state.failedAt = null;
      state.heldEventIds.clear();
      state.completedAt = at;
    } else if (step === "started") {
      if (state.openedAt === null || !failedRecently(state, at)) state.openedAt = at;
    } else if (step === "deferred") {
      if (!failedRecently(state, at)) state.openedAt = null;
    } else {
      if (state.openedAt === null || (!wasRunning && !failedRecently(state, at))) state.openedAt = at;
      // A group waiting for another projection moves on event by event as that one
      // catches up, so waiting for an event it has not waited for before is progress.
      const heldEventId = projectionDependencyWaitEventId(error);
      if (heldEventId !== null && !state.heldEventIds.has(heldEventId)) {
        state.openedAt = at;
        state.heldEventIds.add(heldEventId);
      }
      state.failedAt = at;
    }
  }

  function snapshot(): readonly ProjectionPassProgress[] {
    const at = now();
    return [...groups].map(([runnerName, state]) => {
      const separator = runnerName.indexOf(".");
      const trying = state.openedAt !== null && (state.running || failedRecently(state, at));
      return {
        targetContextName: runnerName.slice(0, separator),
        projectionName: runnerName.slice(separator + 1),
        stalledSeconds: trying ? Math.max(0, at - state.openedAt!) / 1_000 : 0,
        completedAtSeconds: state.completedAt / 1_000,
      };
    });
  }

  /** Follows the passes of the projection groups a worker loop runs. */
  function observe(observer: WorkerRuntimeObserver): WorkerRuntimeObserver {
    return {
      ...observer,
      holderLifecycle: (event) => {
        if (event.phase === "run-start") record(event.runnerName, "started");
        else if (event.phase === "run-end" && event.outcome === "success") record(event.runnerName, "completed");
        else if (event.phase === "run-end" && event.outcome !== "error") record(event.runnerName, "deferred");
        observer.holderLifecycle?.(event);
      },
      runnerFailed: (event) => {
        if (event.runnerKind === "projection-group") record(event.runnerName, "failed", event.error);
        observer.runnerFailed?.(event);
      },
    };
  }

  return { record, snapshot, observe };
}
