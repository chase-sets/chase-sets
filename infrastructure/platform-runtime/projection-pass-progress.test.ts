import { createProjectionDependencyWaitError } from "@chase-sets/bounded-context-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlatformControlPlane } from "./control-plane";
import { createProjectionPassProgress } from "./projection-pass-progress";
import { createWorkerRunnerLoop, type WorkerRunner } from "./worker";

const GROUP = "catalog.catalog-item-projection";
const MINUTE = 60_000;

/** Plays an hour, one call a minute, and returns the longest and the last stall in seconds. */
function anHour(minute: (at: number, progress: ReturnType<typeof createProjectionPassProgress>) => void) {
  let now = 0;
  const progress = createProjectionPassProgress({ now: () => now });
  let longest = 0;
  let last = 0;
  for (let at = 0; at < 60; at += 1) {
    now = at * MINUTE;
    minute(at, progress);
    for (now = at * MINUTE; now < (at + 1) * MINUTE; now += 15_000) {
      last =
        progress.snapshot().find((group) => group.projectionName === "catalog-item-projection")?.stalledSeconds ?? 0;
      longest = Math.max(longest, last);
    }
  }
  return { longest, last };
}

const attempt = (
  progress: ReturnType<typeof createProjectionPassProgress>,
  step: "completed" | "deferred" | "failed",
  error?: unknown,
) => {
  progress.record(GROUP, "started");
  progress.record(GROUP, step, error);
};

describe("projection pass progress", () => {
  it("counts from the first failed attempt until a pass completes", () => {
    let now = 5_000;
    const progress = createProjectionPassProgress({ now: () => now });
    attempt(progress, "completed");
    for (now = 60_000; now <= 660_000; now += 60_000) attempt(progress, "failed", new Error("down"));
    now = 660_000;
    expect(progress.snapshot()).toEqual([
      {
        targetContextName: "catalog",
        projectionName: "catalog-item-projection",
        stalledSeconds: 600,
        completedAtSeconds: 5,
      },
    ]);
    attempt(progress, "completed");
    expect(progress.snapshot()[0]).toMatchObject({ stalledSeconds: 0, completedAtSeconds: 660 });
  });

  it("counts a pass that never ends, and a group that never completed one", () => {
    expect(anHour((at, progress) => at === 0 && progress.record(GROUP, "started")).last).toBeGreaterThan(3_500);
    expect(anHour((_, progress) => attempt(progress, "failed")).last).toBeGreaterThan(3_500);
    // A pass that ends in failure after a long run keeps the time it ran.
    expect(
      anHour((at, progress) => {
        if (at === 0) progress.record(GROUP, "started");
        if (at === 40) progress.record(GROUP, "failed");
      }).longest,
    ).toBeGreaterThan(40 * 60);
  });

  it.each<[string, Parameters<typeof anHour>[0], number]>([
    ["is caught up and waits for its turn", (at, progress) => at === 0 && attempt(progress, "completed"), 0],
    // The worker may not come back to a caught-up group for a long time after one error.
    ["failed once and has not been tried since", (at, progress) => at === 1 && attempt(progress, "failed"), 240],
    ["fails once every ten minutes", (at, progress) => at % 10 === 0 && attempt(progress, "failed"), 240],
    // An operator rebuild takes the lease, so this worker makes no more attempts.
    ["failed for ten minutes before its rebuild", (at, progress) => at < 10 && attempt(progress, "failed"), 780],
    ["is held by another owner", (_, progress) => attempt(progress, "deferred"), 0],
    // A native rebuild: the pass asks for recovery, which then runs for half an hour.
    ["is rebuilding on its host", (at, progress) => at % 30 === 0 && attempt(progress, "deferred"), 0],
    [
      "waits for later and later events of another projection",
      (at, progress) =>
        attempt(progress, "failed", createProjectionDependencyWaitError("wait", `event-${Math.floor(at / 10)}`)),
      600,
    ],
  ])("never nears the alert threshold while a group %s", (_, minute, atMost) => {
    expect(anHour(minute).longest).toBeLessThanOrEqual(atMost);
  });

  it("counts a wait for the same event, also when two subscriptions wait in turn", () => {
    const wait = (at: number) => createProjectionDependencyWaitError("wait", `event-${at % 2}`);
    expect(anHour((at, progress) => attempt(progress, "failed", wait(at))).last).toBeGreaterThan(3_400);
  });

  it("counts native recovery steps that keep failing, not the time between them", () => {
    // Every cycle is a pass that asks for recovery and a step that fails at its time limit.
    let now = 0;
    const progress = createProjectionPassProgress({ now: () => now });
    for (let cycle = 0; cycle < 20; cycle += 1) {
      attempt(progress, "deferred");
      now += 165_000;
      progress.record(GROUP, "failed");
      now += 60_000;
    }
    expect(progress.snapshot()[0]!.stalledSeconds).toBeGreaterThan(4_000);
  });
});

describe("projection pass progress of a worker loop", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function run(runOnce: WorkerRunner["runOnce"], controlPlane: Partial<PlatformControlPlane> = {}) {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000_000);
    const progress = createProjectionPassProgress();
    const runnerFailed = vi.fn();
    const holderLifecycle = vi.fn();
    const loop = createWorkerRunnerLoop({
      workerId: "worker",
      controlPlane: {
        acquireLease: async (input: Readonly<{ leaseName: string; ownerId: string; ttlMs: number }>) => ({
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: "1",
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        }),
        renewLease: async () => true,
        releaseLease: async () => {},
        recordRunnerStatus: async () => {},
        ...controlPlane,
      } as unknown as PlatformControlPlane,
      runners: [
        { name: GROUP, kind: "projection-group", runOnce },
        { name: "some.job", kind: "job", runOnce: async () => Promise.reject(new Error("a job, not a projection")) },
      ],
      maxConcurrentRunners: 2,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1_000,
      observer: progress.observe({ runnerFailed, holderLifecycle }),
    });
    return { loop, progress, runnerFailed, holderLifecycle };
  }

  it("follows failing passes through their backoff, and only projection groups", async () => {
    let down = true;
    const f = run(async () => {
      if (down) throw new Error("down");
      return { processed: 0, lastGlobalPosition: "0" as never };
    });
    f.loop.start();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(f.progress.snapshot()).toHaveLength(1);
    expect(f.progress.snapshot()[0]!.stalledSeconds).toBeGreaterThan(19 * 60);
    expect(f.runnerFailed).toHaveBeenCalled();
    expect(f.holderLifecycle).toHaveBeenCalled();
    down = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.progress.snapshot()[0]).toMatchObject({ projectionName: "catalog-item-projection", stalledSeconds: 0 });
    expect(f.progress.snapshot()[0]!.completedAtSeconds).toBeGreaterThan(1_000_000);
    await f.loop.stop();
  });

  it("follows a pass that never ends", async () => {
    let end!: () => void;
    const f = run(
      () => new Promise((resolve) => (end = () => resolve({ processed: 0, lastGlobalPosition: "0" as never }))),
    );
    f.loop.start();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(f.progress.snapshot()[0]!.stalledSeconds).toBeGreaterThan(19 * 60);
    end();
    await f.loop.stop();
  });

  it("stays silent while another holder keeps the group's lease", async () => {
    const runOnce = vi.fn();
    const f = run(runOnce, { acquireLease: async () => null });
    f.loop.start();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(runOnce).not.toHaveBeenCalled();
    expect(f.progress.snapshot()).toEqual([]);
    await f.loop.stop();
  });
});
