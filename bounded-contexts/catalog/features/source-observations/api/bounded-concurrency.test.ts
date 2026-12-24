import { describe, expect, it, vi } from "vitest";
import { mapBounded } from "./bounded-concurrency";

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("mapBounded", () => {
  it("runs at most three items at once and returns the results in item order", async () => {
    let running = 0;
    let most = 0;
    const results = await mapBounded([5, 1, 4, 2, 3, 0], async (turns) => {
      most = Math.max(most, ++running);
      for (let turn = 0; turn < turns; turn += 1) await tick();
      running -= 1;
      return turns * 10;
    });

    expect(results).toEqual([50, 10, 40, 20, 30, 0]);
    expect(most).toBe(3);
    await expect(mapBounded([], async () => 1)).resolves.toEqual([]);
  });

  it("starts nothing after a failure and lets running items settle before it throws the first one", async () => {
    const settled: string[] = [];
    const run = vi.fn(async (item: string) => {
      if (item === "first") throw new Error("first failed");
      await tick();
      settled.push(item);
      if (item === "second") throw new Error("second failed");
    });

    await expect(mapBounded(["first", "second", "third", "fourth"], run)).rejects.toThrow("first failed");
    expect(settled).toEqual(["second", "third"]);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("starts nothing after an abort and throws its reason", async () => {
    const worker = new AbortController();
    const run = vi.fn(async (item: number) => {
      if (item === 2) worker.abort(new Error("worker stopped"));
      await tick();
    });

    await expect(mapBounded([1, 2, 3, 4, 5], run, worker.signal)).rejects.toThrow("worker stopped");
    expect(run.mock.calls.map(([item]) => item)).toEqual([1, 2]);
  });
});
