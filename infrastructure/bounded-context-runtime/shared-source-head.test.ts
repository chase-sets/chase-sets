import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSharedSourceHeadGlobalPosition } from "./subscription-store";

/** A source whose head reads settle when the test says so. */
function source() {
  const reads: { answer: (head: string) => void; fail: (error: Error) => void }[] = [];
  const pool = {
    query: () =>
      new Promise((resolve, reject) => {
        reads.push({ answer: (head) => resolve({ rows: [{ head }] }), fail: reject });
      }),
    connect: () => Promise.reject(new Error("unused")),
  } as unknown as PgTransactionalPool;
  return { pool, reads };
}

describe("readSharedSourceHeadGlobalPosition", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares a running read for a second and a finished one for 250 ms, per pool", async () => {
    const { pool, reads } = source();
    const other = source();
    const first = readSharedSourceHeadGlobalPosition(pool);
    void readSharedSourceHeadGlobalPosition(other.pool);
    expect([reads.length, other.reads.length]).toEqual([1, 1]);
    // A caller that arrives while the read runs joins it.
    vi.advanceTimersByTime(1_000);
    const joined = readSharedSourceHeadGlobalPosition(pool);
    reads[0]!.answer("7");
    expect(await Promise.all([first, joined])).toEqual(["7", "7"]);
    expect(reads).toHaveLength(1);

    const second = readSharedSourceHeadGlobalPosition(pool);
    reads[1]!.answer("8");
    expect(await second).toBe("8");
    vi.advanceTimersByTime(250);
    expect(await readSharedSourceHeadGlobalPosition(pool)).toBe("8");
    vi.advanceTimersByTime(1);
    const third = readSharedSourceHeadGlobalPosition(pool);
    reads[2]!.answer("9");
    expect(await third).toBe("9");
    expect(reads).toHaveLength(3);
  });

  it("reads again while an older read is stuck, which then changes nothing", async () => {
    const { pool, reads } = source();
    const stuck = readSharedSourceHeadGlobalPosition(pool);
    vi.advanceTimersByTime(1_001);
    const next = readSharedSourceHeadGlobalPosition(pool);
    expect(reads).toHaveLength(2);
    reads[1]!.answer("5");
    expect(await next).toBe("5");
    reads[0]!.fail(new Error("connection lost"));
    await expect(stuck).rejects.toThrow("connection lost");
    expect(await readSharedSourceHeadGlobalPosition(pool)).toBe("5");
    expect(reads).toHaveLength(2);
  });

  it("reads again after a failure", async () => {
    const { pool, reads } = source();
    const failed = readSharedSourceHeadGlobalPosition(pool);
    reads[0]!.fail(new Error("source down"));
    await expect(failed).rejects.toThrow("source down");
    const retried = readSharedSourceHeadGlobalPosition(pool);
    reads[1]!.answer("3");
    expect(await retried).toBe("3");
  });
});
