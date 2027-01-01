import { outboundWorkWaitingSql } from "@chase-sets/channels/server";
import { createWorkerRunnerLoop, type WorkerRunner, type WorkerRunnerLoop } from "@chase-sets/platform-runtime/worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDueListingSendersRead } from "../src/listing-senders";

const LANE = "job:channels.outbound-operations.lane-1";
const POLL_MS = 1_000;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup(answer: () => Promise<{ rows: unknown[] }>) {
  const query = vi.fn(async (_sql: string) => answer());
  const unread: string[] = [];
  const due = createDueListingSendersRead({ query } as never, [LANE], (error) => unread.push((error as Error).message));
  return { due, query, unread };
}

describe("whether the lanes that send listing changes are due", () => {
  it("is a yes while a change waits, and otherwise once every 15 seconds", async () => {
    let waits = false;
    const { due, query, unread } = setup(async () => ({ rows: waits ? [{}] : [] }));
    const answers: number[] = [];
    for (let second = 0; second <= 40; second += 1) {
      waits = second >= 20 && second < 23;
      if ((await due()).length) answers.push(second);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(answers).toEqual([0, 15, 20, 21, 22, 37]);
    expect(new Set(query.mock.calls.map(([sql]) => sql))).toEqual(new Set([outboundWorkWaitingSql]));
    expect(unread).toEqual([]);
  });

  it("is a yes when the question fails, which is reported once until it is answered again", async () => {
    let failing = true;
    const { due, unread } = setup(async () => {
      if (failing) throw new Error("synthetic refusal");
      return { rows: [] };
    });
    expect([await due(), await due()]).toEqual([[LANE], [LANE]]);
    expect(unread).toEqual(["synthetic refusal"]);
    failing = false;
    expect(await due()).toEqual([]);
    failing = true;
    expect(await due()).toEqual([LANE]);
    expect(unread).toHaveLength(2);
  });

  it("is a yes when the answer takes over 5 seconds, and takes no second connection to ask again", async () => {
    let answer!: (found: { rows: unknown[] }) => void;
    const { due, query, unread } = setup(() => new Promise((resolve) => (answer = resolve)));
    for (let asked = 0; asked < 2; asked += 1) {
      const first = due();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(await Promise.race([first, Promise.resolve("open")])).toBe("open");
      await vi.advanceTimersByTimeAsync(1);
      expect(await first).toEqual([LANE]);
    }
    expect(query).toHaveBeenCalledTimes(1);
    expect(unread).toHaveLength(1);
    const next = due();
    answer({ rows: [] });
    expect(await next).toEqual([]);
    void due();
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe("the worker's slot for listing changes", () => {
  const loops: WorkerRunnerLoop[] = [];
  const start = (runners: WorkerRunner[], dueRunners?: () => Promise<readonly string[]>) => {
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: {
        acquireLease: async ({ leaseName, ownerId }: { leaseName: string; ownerId: string }) => ({
          leaseName,
          ownerId,
          fencingToken: "1",
          expiresAt: new Date(Date.now() + 90_000).toISOString(),
        }),
        renewLease: async () => true,
        releaseLease: async () => undefined,
        recordRunnerStatus: async () => undefined,
      } as never,
      runners,
      maxConcurrentRunners: 1,
      leaseTtlMs: 90_000,
      leaseRenewIntervalMs: 30_000,
      pollIntervalMs: POLL_MS,
      skipIdleWaitAfterWork: true,
      dueRunners,
    });
    loops.push(loop);
    loop.start();
  };
  const job = (name: string, runOnce: () => Promise<number>): WorkerRunner => ({
    name,
    kind: "job",
    runOnce: async () => ({ processed: await runOnce(), lastGlobalPosition: "0" as never }),
  });

  it("sends each change within a poll while an import holds the slot of the other jobs", async () => {
    let endImport!: () => void;
    const imported = new Promise<void>((resolve) => (endImport = resolve));
    const waiting: number[] = [];
    const waits: number[] = [];
    const passes = vi.fn(async () => {
      const since = waiting.shift();
      if (since === undefined) return 0;
      waits.push(Date.now() - since);
      return 1;
    });
    const { due } = setup(async () => ({ rows: waiting.length ? [{}] : [] }));
    start([job("job:catalog.import", () => imported.then(() => 0))]);
    start([job(LANE, passes)], due);
    try {
      for (let change = 0; change < 6; change += 1) {
        await vi.advanceTimersByTimeAsync(10_300);
        waiting.push(Date.now());
      }
      // Two at once: the second follows the first without waiting for a poll.
      waiting.push(Date.now());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(waits).toHaveLength(7);
      expect(Math.max(...waits)).toBeLessThanOrEqual(POLL_MS);
      // With nothing waiting it runs only now and then.
      expect(passes.mock.calls.length).toBeLessThanOrEqual(7 + 7);
    } finally {
      endImport();
      await Promise.all(loops.splice(0).map((loop) => loop.stop()));
    }
  });
});
