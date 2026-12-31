import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkerRunnerLoop, type WorkerRunner, type WorkerRunnerLoop } from "./worker";

const POLL_MS = 1_000;
const OTHERS = Array.from({ length: 15 }, (_, index) => `other-${index + 1}`);
/** The sender's place in the round: eleven others come before it. */
const ORDER = [...OTHERS.slice(0, 11), "sender", ...OTHERS.slice(11)];

describe("a job that says it has work", () => {
  let loop: WorkerRunnerLoop | undefined;
  let runs: { name: string; at: number }[];
  let questions: number;
  let elsewhere: Set<string>;

  const start = (
    hasWork?: () => Promise<boolean>,
    run: (name: string) => number | Promise<number> = () => 0,
  ) => {
    const begun = Date.now();
    loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: {
        acquireLease: async ({ leaseName, ownerId }: { leaseName: string; ownerId: string }) =>
          elsewhere.has(leaseName)
            ? null
            : { leaseName, ownerId, fencingToken: "1", expiresAt: "2027-01-01T00:00:00.000Z" },
        renewLease: async () => true,
        releaseLease: async () => undefined,
        recordRunnerStatus: async () => undefined,
      } as never,
      runners: ORDER.map(
        (name): WorkerRunner => ({
          name,
          kind: "job",
          runOnce: async () => {
            runs.push({ name, at: Date.now() - begun });
            return { processed: await run(name), lastGlobalPosition: "0" as never };
          },
          ...(name === "sender" && hasWork
            ? {
                hasWork: () => {
                  questions += 1;
                  return hasWork();
                },
              }
            : {}),
        }),
      ),
      maxConcurrentRunners: 1,
      leaseTtlMs: 90_000,
      leaseRenewIntervalMs: 30_000,
      pollIntervalMs: POLL_MS,
      skipIdleWaitAfterWork: true,
    });
    loop.start();
  };
  const names = () => runs.map(({ name }) => name);
  const turns = (name: string) => runs.filter((run) => run.name === name);
  /** The longest that one of the others waited for its next turn. */
  const longestWait = () =>
    Math.max(...OTHERS.flatMap((name) => turns(name).map(({ at }, index, all) => at - (all[index - 1]?.at ?? 0))));

  beforeEach(() => {
    vi.useFakeTimers();
    [runs, questions, elsewhere] = [[], 0, new Set()];
  });
  afterEach(async () => {
    await loop?.stop();
    loop = undefined;
    vi.useRealTimers();
  });

  it("starts within a poll of its work, and the round goes on where it was", async () => {
    let queued = 0;
    start(
      async () => queued > 0,
      (name) => (name === "sender" && queued > 0 ? queued-- && 1 : 0),
    );
    await vi.advanceTimersByTimeAsync(2_500);
    expect(names()).toEqual(["other-1", "other-2", "other-3"]);
    queued = 1;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    // Work found gives each of the others a turn without the wait between them, as before.
    expect(queued).toBe(0);
    const early = names().indexOf("sender");
    expect(runs[early]!.at).toBeLessThanOrEqual(3_500);
    expect([3, 4]).toContain(early);
    expect(names().filter((name) => name !== "sender").slice(0, 13)).toEqual(OTHERS.slice(0, 13));
  });

  it("waited a whole round for its turn without the question", async () => {
    start();
    await vi.advanceTimersByTimeAsync(16_500);
    expect(turns("sender").map(({ at }) => at)).toEqual([11_000]);
  });

  it.each([
    ["finds nothing it may do", 0],
    ["has more work each time", 1],
  ])("keeps no other job waiting when it always says yes and %s", async (_, processed) => {
    start(
      async () => true,
      (name) => (name === "sender" ? processed : 0),
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // A round has 16 turns, and one early start may push it back by a poll.
    expect(longestWait()).toBeLessThanOrEqual(17 * POLL_MS);
    const least = Math.min(...OTHERS.map((name) => turns(name).length));
    expect(turns("sender").length).toBeLessThanOrEqual(2 * (least + 1));
    expect(turns("sender").length).toBeGreaterThan(least);
  });

  it("keeps no other job waiting while another worker has its lease", async () => {
    elsewhere.add("job:sender");
    start(async () => true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(turns("sender")).toEqual([]);
    expect(longestWait()).toBeLessThanOrEqual(17 * POLL_MS);
  });

  it.each<[string, () => Promise<boolean>]>([
    ["says no", async () => false],
    ["fails", async () => Promise.reject(new Error("no answer"))],
    [
      "fails at once",
      () => {
        throw new Error("no pool");
      },
    ],
    ["never answers", () => new Promise(() => undefined)],
  ])("keeps its own turn in the round when the question %s", async (_, hasWork) => {
    start(hasWork);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(questions).toBeGreaterThan(0);
    expect(runs).toEqual(
      Array.from({ length: 41 }, (_, index) => ({ name: ORDER[index % ORDER.length], at: index * POLL_MS })),
    );
  });

  it("is next once the job that has the slot is done", async () => {
    let end: (() => void) | undefined;
    start(
      async () => runs.length > 0,
      async (name) => {
        if (name === "other-1") await new Promise<void>((resolve) => (end = resolve));
        return 0;
      },
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(names()).toEqual(["other-1"]);
    end?.();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(names().slice(0, 2)).toEqual(["other-1", "sender"]);
  });

  it("is asked no more once the loop has stopped", async () => {
    start(async () => false);
    await vi.advanceTimersByTimeAsync(3_500);
    await loop?.stop();
    const asked = questions;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(questions).toBe(asked);
    expect(asked).toBe(3);
  });
});
