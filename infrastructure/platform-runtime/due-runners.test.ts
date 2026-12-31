import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDueScheduledRunnersRead } from "./control-plane";
import { createWorkerRunnerLoop, type WorkerRunner, type WorkerRunnerLoop } from "./worker";

/** A runner that asks for a while, then waits for its turn elsewhere until it is given one. */
function createWaitingRunner(name: string, askMs: number, events: string[], fails = false) {
  let give!: () => void;
  let runs = 0;
  let asking = false;
  const runner = {
    name,
    kind: "job",
    leaseName: `native-job:${name}`,
    runOnce: async (context?: ProjectionRunContext) => {
      runs += 1;
      asking = true;
      events.push(`${name} asks`);
      await new Promise((resolve) => setTimeout(resolve, askMs));
      asking = false;
      if (fails) throw new Error(`${name} failed`);
      context?.waiting?.();
      const turn = new Promise<string>((resolve) => (give = () => resolve("ran")));
      const signal = context!.signal!;
      const cut = new Promise<string>((resolve) => {
        if (signal.aborted) resolve("cut off");
        signal.addEventListener("abort", () => resolve("cut off"), { once: true });
      });
      const end = await Promise.race([turn, cut]);
      events.push(`${name} ${end}`);
      if (end !== "ran") throw new Error(end);
      return { processed: 0, lastGlobalPosition: "0" as never };
    },
  } as unknown as WorkerRunner;
  return { runner, give: () => give(), runs: () => runs, asking: () => asking };
}

describe("a loop that is told which runners are due", () => {
  let loop: WorkerRunnerLoop | undefined;
  let events: string[];
  let due: string[] | Error;
  let reads: number;
  let acquired: string[];
  let lostLeases: Set<string>;

  const start = (runners: readonly WorkerRunner[], maxConcurrentRunners = runners.length) => {
    loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: {
        acquireLease: async ({ leaseName, ownerId }: { leaseName: string; ownerId: string }) => {
          acquired.push(leaseName);
          return { leaseName, ownerId, fencingToken: "1", expiresAt: "2027-01-01T00:00:00.000Z" };
        },
        renewLease: async ({ leaseName }: { leaseName: string }) => !lostLeases.has(leaseName),
        releaseLease: async () => undefined,
        recordRunnerStatus: async () => undefined,
      } as never,
      runners,
      maxConcurrentRunners,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1_000,
      failureBackoffBaseMs: 5_000,
      dueRunners: async () => {
        reads += 1;
        if (due instanceof Error) throw due;
        return due;
      },
    });
    loop.start();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    [events, due, reads, acquired, lostLeases] = [[], [], 0, [], new Set()];
  });
  afterEach(async () => {
    await loop?.stop();
    vi.useRealTimers();
  });

  it("starts those alone, in the order it is given, each once the one before only waits", async () => {
    const waiting = ["a", "b", "c", "d"].map((name) => createWaitingRunner(name, 50, events));
    due = ["c", "a", "d"];
    start(waiting.map(({ runner }) => runner));
    for (let ms = 0; ms < 160; ms += 10) {
      expect(waiting.filter(({ asking }) => asking()).length).toBeLessThanOrEqual(1);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(events).toEqual(["c asks", "a asks", "d asks"]);
    expect(loop!.status().activeRunnerCount).toBe(3);
    // They wait together for as long as it takes, under the lease that each has anyway.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toHaveLength(3);
    expect(acquired).toEqual(["native-job:c", "native-job:a", "native-job:d"]);
    // One that falls due meanwhile joins them, and one that has run is not asked before it is due.
    due = ["c", "a", "d", "b"];
    waiting[2]!.give();
    await vi.advanceTimersByTimeAsync(0);
    due = ["a", "d", "b"];
    await vi.advanceTimersByTimeAsync(1_100);
    expect(events.slice(3)).toEqual(["c ran", "b asks"]);
    expect(waiting[2]!.runs()).toBe(1);
  });

  it("reads once a poll while nothing is due", async () => {
    start([createWaitingRunner("a", 1, events).runner]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(11);
    expect([events, acquired]).toEqual([[], []]);
  });

  it("ends every wait when it stops and starts none after", async () => {
    const waiting = ["a", "b", "c"].map((name) => createWaitingRunner(name, 50, events));
    due = ["a", "b", "c"];
    start(waiting.map(({ runner }) => runner));
    // The third has yet to be started, and the second has yet to wait.
    await vi.advanceTimersByTimeAsync(70);
    const stopped = loop!.stop();
    await vi.advanceTimersByTimeAsync(50);
    await stopped;
    expect(events).toEqual(["a asks", "b asks", "a cut off", "b cut off"]);
    expect(loop!.status().activeRunnerCount).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(events).toHaveLength(4);
  });

  it("ends the wait of a runner whose lease is lost, and no other's", async () => {
    const waiting = ["a", "b"].map((name) => createWaitingRunner(name, 1, events));
    due = ["a", "b"];
    start(waiting.map(({ runner }) => runner));
    await vi.advanceTimersByTimeAsync(5_000);
    due = [];
    lostLeases.add("native-job:a");
    await vi.advanceTimersByTimeAsync(5_100);
    expect(events).toEqual(["a asks", "b asks", "a cut off"]);
    expect(loop!.status().activeRunnerCount).toBe(1);
  });

  it("lets a failing runner rest while the others start, also when nobody can say what is due", async () => {
    const failing = createWaitingRunner("a", 1, events, true);
    const other = createWaitingRunner("b", 1, events);
    due = new Error("the control database is away");
    start([failing.runner, other.runner]);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(events).toEqual(["a asks", "b asks"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(failing.runs()).toBe(2);
    expect(other.runs()).toBe(1);
  });

  it("starts the others after a while when one hangs before it waits", async () => {
    const hangs = createWaitingRunner("a", 60_000, events);
    const other = createWaitingRunner("b", 1, events);
    due = ["a", "b"];
    start([hangs.runner, other.runner]);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(events).toEqual(["a asks"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(events).toEqual(["a asks", "b asks"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([hangs.runs(), other.runs()]).toEqual([1, 1]);
  });

  it("gives up a read that does not answer, and begins no second one beside it", async () => {
    let answer!: (result: { rows: { name: string }[] }) => void;
    const query = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    const read = createDueScheduledRunnersRead({ query } as never, "worker-a", [
      { name: "a", leaseName: "native-job:a" },
    ]);
    const first = expect(read()).rejects.toThrow("not read in time");
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    const second = read();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(query).toHaveBeenCalledOnce();
    answer({ rows: [{ name: "a" }] });
    await expect(second).resolves.toEqual(["a"]);
    void read();
    expect(query).toHaveBeenCalledTimes(2);
    answer({ rows: [] });
  });

  it("starts no more than it has slots for", async () => {
    const waiting = ["a", "b", "c"].map((name) => createWaitingRunner(name, 1, events));
    due = ["a", "b", "c"];
    start(
      waiting.map(({ runner }) => runner),
      2,
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(events).toEqual(["a asks", "b asks"]);
  });
});
