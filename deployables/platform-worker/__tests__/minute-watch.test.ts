import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { timedByTheirRow, watchEveryMinute } from "../src/minute-watch";

describe("the watch that reads for an alert", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("reads at once and every minute, one read at a time, and goes on after one that failed", async () => {
    const answers: Array<Readonly<{ resolve: (reading: number) => void; reject: (error: Error) => void }>> = [];
    const read = vi.fn(() => new Promise<number>((resolve, reject) => void answers.push({ resolve, reject })));
    const report = vi.fn();
    const onError = vi.fn();
    const stop = watchEveryMinute({ read, report, onError });
    expect(read).toHaveBeenCalledTimes(1);

    // The first read takes more than two minutes, and no other begins meanwhile.
    await vi.advanceTimersByTimeAsync(130_000);
    expect(read).toHaveBeenCalledTimes(1);
    answers[0]!.resolve(7);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(report.mock.calls).toEqual([[7]]);
    expect(read).toHaveBeenCalledTimes(2);

    const refused = new Error("no connection");
    answers[1]!.reject(refused);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onError.mock.calls).toEqual([[refused]]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(3);

    stop();
    answers[2]!.resolve(9);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(read).toHaveBeenCalledTimes(3);
  });
});

it("leaves out a job that goes by a clock of its own, unless the host runs it", () => {
  const runners = [
    "channels.ebay-account-deletion-consumer",
    "channels.ebay-account-deletion-receipt-expiry",
    "marketplace.review-window-sweep",
  ].map((name) => ({ name, kind: "job" as const, runOnce: vi.fn() }));
  const named = (hosted: readonly string[]) =>
    timedByTheirRow(runners, ({ name }) => hosted.includes(name)).map(({ name }) => name);
  expect(named([])).toEqual(["marketplace.review-window-sweep"]);
  expect(named(["channels.ebay-account-deletion-receipt-expiry"])).toEqual([
    "channels.ebay-account-deletion-receipt-expiry",
    "marketplace.review-window-sweep",
  ]);
});
