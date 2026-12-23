import { describe, expect, it, vi } from "vitest";
import type { CoordinatorResult } from "../domain/operation-coordinator";
import { backgroundFixture } from "./connector-background-test-support";
import { deferred } from "./extension-test-support";

const answered = { outcome: "ok", pollWindowSeconds: 60, readAgain: true } as const;
const nothingDue = { outcome: "ok", pollWindowSeconds: 60 } as const;

/** A paired connector whose platform has `answers` reads ready, each asked for by one coordination. */
function importing(answers: number) {
  const waits: number[] = [];
  const coordinate = vi.fn(async (): Promise<CoordinatorResult> => (answers-- > 0 ? answered : nothingDue));
  const f = backgroundFixture("paired-idle", { coordinate }, undefined, {
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  return { f, coordinate, waits };
}

// Issue: https://github.com/chase-sets/chase-sets/issues/13325
describe("a first import's reads", () => {
  it("asks for the next read a second after each answered one, until none is due", async () => {
    const { f, coordinate, waits } = importing(5);
    await f.alarm("connector-work");
    await vi.waitFor(() => expect(coordinate).toHaveBeenCalledTimes(6));
    await new Promise((resolve) => setTimeout(resolve));
    expect(coordinate).toHaveBeenCalledTimes(6);
    expect(waits).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
    expect(f.alarms.get("connector-work")).toEqual({ periodInMinutes: 1 });
  });

  it("leaves a read that was not answered to the next wake", async () => {
    const { f, coordinate, waits } = importing(0);
    await f.alarm("connector-work");
    await new Promise((resolve) => setTimeout(resolve));
    expect(coordinate).toHaveBeenCalledOnce();
    expect(waits).toEqual([]);
  });

  // Issue: https://github.com/chase-sets/chase-sets/issues/13508
  it("sends a day's order updates one after another, each after the platform's pause", async () => {
    const waits: number[] = [];
    let waiting = 3;
    const coordinate = vi.fn(
      async (): Promise<CoordinatorResult> =>
        waiting-- > 0 ? { outcome: "ok", waitingForWindow: true, resumeAfterMs: 10_500 } : nothingDue,
    );
    const f = backgroundFixture("paired-idle", { coordinate }, undefined, {
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    await f.alarm("connector-work");
    await vi.waitFor(() => expect(coordinate).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve));
    expect(coordinate).toHaveBeenCalledTimes(4);
    expect(waits).toEqual([10_500, 10_500, 10_500]);
  });

  it("stops as soon as the seller pauses it", async () => {
    const paused = deferred<void>();
    const coordinate = vi.fn(async (): Promise<CoordinatorResult> => answered);
    const f = backgroundFixture("paired-idle", { coordinate }, undefined, { wait: () => paused.promise });
    await f.alarm("connector-work");
    await f.command("pause");
    paused.resolve();
    await new Promise((resolve) => setTimeout(resolve));
    expect(coordinate).toHaveBeenCalledOnce();
  });

  it("keeps one run of reads when a wake lands in the middle of it", async () => {
    const { f, coordinate, waits } = importing(4);
    await Promise.all([f.alarm("connector-work"), f.alarm("connector-work"), f.background.boot()]);
    await vi.waitFor(() => expect(waits.length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(waits.length).toBeLessThanOrEqual(4);
    expect(coordinate.mock.calls.length).toBeLessThanOrEqual(4 + 3);
  });
});
