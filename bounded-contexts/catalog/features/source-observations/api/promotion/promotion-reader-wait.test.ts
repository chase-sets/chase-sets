import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPromotionReaderWait,
  PROMOTION_READER_CHECK_MS,
  PROMOTION_READER_STALLED_MS,
  PROMOTION_RESUME_AT_EVENTS,
  PROMOTION_WAIT_ABOVE_EVENTS,
  type PromotionReaderLag,
} from "./promotion-reader-wait";

const readers = ["catalog.admin-items", "discovery.search", "discovery.item-pages"] as const;

/** How far behind, or that with a checkpoint that stands still or a rebuild. */
type Reading = bigint | null | Readonly<{ behind: bigint; stuck?: boolean; rebuilding?: boolean }>;

function setup() {
  let at = 0;
  let reads = 0;
  let behind: readonly Reading[] | Error = [0n, 0n, 0n];
  const promotion = { left: true };
  const readLag = vi.fn(async (): Promise<readonly PromotionReaderLag[]> => {
    if (behind instanceof Error) throw behind;
    reads += 1;
    return behind.map((reading, index) => {
      const [targetContextName, projectionName] = readers[index]!.split(".") as [string, string];
      const reader = { targetContextName, projectionName };
      if (reading === null) return { ...reader, eventsBehind: null, checkpoint: null, rebuilding: false };
      const {
        behind: eventsBehind,
        stuck = false,
        rebuilding = false,
      } = typeof reading === "bigint" ? { behind: reading } : reading;
      // A reader moves between any two reads unless the case says it is stuck.
      return { ...reader, eventsBehind, checkpoint: stuck ? "7" : String(100 + reads), rebuilding };
    });
  });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const wait = createPromotionReaderWait({ readLag, logger, now: () => at });
  const logged = (level: "info" | "warn") => logger[level].mock.calls.map(([, fields]) => fields.type as string);
  return {
    wait,
    readLag,
    logger,
    logged,
    pass: (ms: number) => {
      at += ms;
    },
    /** The answer at the next check, with the worst reader this far behind. */
    async holdsAt(worst: bigint | readonly Reading[] | Error): Promise<boolean> {
      behind = typeof worst === "bigint" ? [0n, worst, 0n] : worst;
      at += PROMOTION_READER_CHECK_MS;
      return wait.holds(async () => promotion.left);
    },
    /** Whether a set's promotion is still queued or running. */
    promotion,
  };
}

describe("bulk promotion waiting for its readers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads nothing while no card of a bulk promotion was claimed", async () => {
    const { wait, readLag, holdsAt } = setup();

    expect(await wait.holds()).toBe(false);
    expect(await holdsAt(50_000n)).toBe(false);
    expect(readLag).not.toHaveBeenCalled();
  });

  it("waits above the upper limit and not at it", async () => {
    const { wait, holdsAt, logged } = setup();
    wait.claimed();

    expect(await holdsAt(PROMOTION_WAIT_ABOVE_EVENTS)).toBe(false);
    expect(await holdsAt(PROMOTION_WAIT_ABOVE_EVENTS + 1n)).toBe(true);
    expect(logged("info")).toEqual(["catalog.promotion.reader_wait_started"]);
  });

  it("takes the reader that is furthest behind", async () => {
    const { wait, holdsAt } = setup();
    wait.claimed();

    expect(await holdsAt([1_001n, 0n, 0n])).toBe(true);
    expect(await holdsAt([0n, 0n, PROMOTION_RESUME_AT_EVENTS + 1n])).toBe(true);
    expect(await holdsAt([500n, 500n, 500n])).toBe(false);
  });

  it("goes on only at the lower limit, and then waits again only above the upper one", async () => {
    const { wait, holdsAt, logger, logged } = setup();
    wait.claimed();

    expect(await holdsAt(1_500n)).toBe(true);
    expect(await holdsAt(999n)).toBe(true);
    expect(await holdsAt(PROMOTION_RESUME_AT_EVENTS + 1n)).toBe(true);
    expect(await holdsAt(PROMOTION_RESUME_AT_EVENTS)).toBe(false);
    wait.claimed();
    expect(await holdsAt(999n)).toBe(false);
    expect(await holdsAt(1_000n)).toBe(false);
    expect(await holdsAt(1_001n)).toBe(true);

    expect(logged("info")).toEqual([
      "catalog.promotion.reader_wait_started",
      "catalog.promotion.reader_wait_ended",
      "catalog.promotion.reader_wait_started",
    ]);
    expect(logger.info.mock.calls[0]).toEqual([
      "Catalog bulk promotion is waiting for search and item pages to catch up.",
      {
        type: "catalog.promotion.reader_wait_started",
        readers: [
          { reader: "catalog.admin-items", eventsBehind: "0" },
          { reader: "discovery.search", eventsBehind: "1500" },
          { reader: "discovery.item-pages", eventsBehind: "0" },
        ],
        waitAboveEvents: "1000",
        resumeAtEvents: "500",
      },
    ]);
    expect(logger.info.mock.calls[1]![1]).toMatchObject({ waitedMs: 3 * PROMOTION_READER_CHECK_MS });
  });

  it("reads once for every lane that asks, and again only after the interval", async () => {
    const { wait, readLag, pass } = setup();
    wait.claimed();

    expect(await Promise.all([wait.holds(), wait.holds(), wait.holds()])).toEqual([false, false, false]);
    pass(PROMOTION_READER_CHECK_MS - 1);
    await wait.holds();
    expect(readLag).toHaveBeenCalledTimes(1);
    pass(1);
    await wait.holds();
    expect(readLag).toHaveBeenCalledTimes(2);
  });

  it("keeps reading while it waits although no card is claimed, and stops a minute after the last card", async () => {
    const { wait, readLag, holdsAt, pass, logged } = setup();
    wait.claimed();
    expect(await holdsAt(2_000n)).toBe(true);
    pass(30 * 60_000);

    // However long it takes, as long as the reader moves.
    expect(await holdsAt(2_000n)).toBe(true);
    expect(logged("info")).toEqual([
      "catalog.promotion.reader_wait_started",
      "catalog.promotion.reader_wait_continues",
    ]);
    expect(await holdsAt(100n)).toBe(false);
    const reads = readLag.mock.calls.length;
    expect(await holdsAt(2_000n)).toBe(false);
    expect(readLag).toHaveBeenCalledTimes(reads);

    // The first card after a quiet time is claimed unchecked; the next one is not.
    wait.claimed();
    expect(await holdsAt(2_000n)).toBe(true);
  });

  it("goes on when the readers cannot be read, says so once a minute, and waits again once they can", async () => {
    const { wait, holdsAt, logger, logged } = setup();
    wait.claimed();
    expect(await holdsAt(2_000n)).toBe(true);

    const unread = new Error("connection refused");
    // Nothing is held, so the lanes go on claiming cards, and the readers stay watched.
    for (let check = 0; check < 12; check += 1) {
      wait.claimed();
      expect(await holdsAt(unread)).toBe(false);
    }
    expect(logged("warn")).toEqual(["catalog.promotion.reader_lag_unread"]);
    expect(logger.warn.mock.calls[0]![1]).toMatchObject({ error: unread });
    expect(await holdsAt(unread)).toBe(false);
    expect(logged("warn")).toHaveLength(2);

    // The lanes claim cards again meanwhile, so the readers stay watched.
    wait.claimed();
    expect(await holdsAt(2_000n)).toBe(true);
  });

  it("goes on when the read does not answer, and starts no other read beside it", async () => {
    vi.useFakeTimers();
    let at = 0;
    const answers: ((lag: readonly PromotionReaderLag[]) => void)[] = [];
    const readLag = vi.fn(() => new Promise<readonly PromotionReaderLag[]>((answer) => answers.push(answer)));
    const logger = { info: vi.fn(), warn: vi.fn() };
    const wait = createPromotionReaderWait({ readLag, logger, now: () => at });
    const behind = [
      {
        targetContextName: "discovery",
        projectionName: "search",
        eventsBehind: 5_000n,
        checkpoint: "1",
        rebuilding: false,
      },
    ];
    wait.claimed();

    const first = wait.holds();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await first).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // The read still holds its connection. For as long as it does, no further one is started, and no lane waits.
    for (let check = 0; check < 40; check += 1) {
      at += PROMOTION_READER_CHECK_MS;
      wait.claimed();
      expect(await wait.holds()).toBe(false);
    }
    expect(readLag).toHaveBeenCalledTimes(1);

    // Once it has ended, whatever it answered so late is not used, and the next check reads again.
    answers[0]!(behind);
    await vi.advanceTimersByTimeAsync(0);
    at += PROMOTION_READER_CHECK_MS;
    wait.claimed();
    const next = wait.holds();
    expect(readLag).toHaveBeenCalledTimes(2);
    answers[1]!(behind);
    expect(await next).toBe(true);
  });

  it("starts no other read beside one that fails long after its limit", async () => {
    vi.useFakeTimers();
    let at = 0;
    const failures: ((error: Error) => void)[] = [];
    const readLag = vi.fn(() => new Promise<readonly PromotionReaderLag[]>((_, fail) => failures.push(fail)));
    const wait = createPromotionReaderWait({ readLag, logger: { info: vi.fn(), warn: vi.fn() }, now: () => at });
    wait.claimed();
    const first = wait.holds();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await first).toBe(false);

    at += PROMOTION_READER_CHECK_MS;
    expect(await wait.holds()).toBe(false);
    expect(readLag).toHaveBeenCalledTimes(1);
    failures[0]!(new Error("statement timeout"));
    await vi.advanceTimersByTimeAsync(0);

    at += PROMOTION_READER_CHECK_MS;
    void wait.holds();
    expect(readLag).toHaveBeenCalledTimes(2);
  });

  it("goes on without a reader that is behind and does not move, until it is within the limit again", async () => {
    const { wait, holdsAt, pass, logger, logged } = setup();
    const stopped = [0n, { behind: 9_000n, stuck: true }, 0n] as const;
    wait.claimed();
    expect(await holdsAt(stopped)).toBe(true);
    pass(PROMOTION_READER_STALLED_MS - 2 * PROMOTION_READER_CHECK_MS);
    expect(await holdsAt(stopped)).toBe(true);

    expect(await holdsAt(stopped)).toBe(false);
    expect(logged("warn")).toEqual(["catalog.promotion.reader_stalled"]);
    expect(logger.warn.mock.calls[0]![1]).toMatchObject({
      reader: "discovery.search",
      eventsBehind: "9000",
      checkpoint: "7",
      unmovedMs: PROMOTION_READER_STALLED_MS,
    });
    expect(logged("info")).toEqual(["catalog.promotion.reader_wait_started", "catalog.promotion.reader_wait_ended"]);
    // Nor when it moves again while it is still far behind: it would stop promotion at every step.
    for (let check = 0; check < 200; check += 1) {
      wait.claimed();
      expect(await holdsAt(check % 2 === 0 ? stopped : 8_000n)).toBe(false);
    }
    expect(logged("warn")).toHaveLength(1);

    // Repaired: from here on it is waited for like any other.
    wait.claimed();
    expect(await holdsAt(1_000n)).toBe(false);
    expect(logged("info").at(-1)).toBe("catalog.promotion.reader_wait_rearmed");
    expect(await holdsAt(1_001n)).toBe(true);
  });

  it("still waits for a reader that moves while another one stands still", async () => {
    const { wait, holdsAt, pass, logged } = setup();
    wait.claimed();
    expect(await holdsAt([2_000n, { behind: 9_000n, stuck: true }, 0n])).toBe(true);
    pass(PROMOTION_READER_STALLED_MS);

    expect(await holdsAt([2_000n, { behind: 9_000n, stuck: true }, 0n])).toBe(true);
    expect(logged("warn")).toEqual(["catalog.promotion.reader_stalled"]);
    expect(await holdsAt([PROMOTION_RESUME_AT_EVENTS, { behind: 9_000n, stuck: true }, 0n])).toBe(false);
  });

  it("goes on without a reader that stopped between the limits while promotion waited for it", async () => {
    const { wait, holdsAt, pass, logged } = setup();
    wait.claimed();
    expect(await holdsAt(1_200n)).toBe(true);
    expect(await holdsAt([0n, { behind: 700n, stuck: true }, 0n])).toBe(true);
    pass(PROMOTION_READER_STALLED_MS - PROMOTION_READER_CHECK_MS);

    expect(await holdsAt([0n, { behind: 700n, stuck: true }, 0n])).toBe(false);
    expect(logged("warn")).toEqual(["catalog.promotion.reader_stalled"]);
  });

  it("counts the time a reader stands still from when it is over the limit, not from when it was level", async () => {
    const { wait, holdsAt, pass, logged } = setup();
    const level = [0n, { behind: 900n, stuck: true }, 0n] as const;
    const over = [0n, { behind: 1_001n, stuck: true }, 0n] as const;
    wait.claimed();
    expect(await holdsAt(level)).toBe(false);
    pass(2 * PROMOTION_READER_STALLED_MS);
    wait.claimed();
    expect(await holdsAt(level)).toBe(false);

    // The same reader with the same checkpoint, now over the limit: the five minutes begin here.
    expect(await holdsAt(over)).toBe(true);
    pass(PROMOTION_READER_STALLED_MS - 2 * PROMOTION_READER_CHECK_MS);
    expect(await holdsAt(over)).toBe(true);
    expect(logged("warn")).toEqual([]);
    expect(await holdsAt(over)).toBe(false);
    expect(logged("warn")).toEqual(["catalog.promotion.reader_stalled"]);
  });

  it("counts that time anew after the readers could not be read", async () => {
    const { wait, holdsAt, pass, logged } = setup();
    const over = [0n, { behind: 9_000n, stuck: true }, 0n] as const;
    wait.claimed();
    expect(await holdsAt(over)).toBe(true);
    pass(PROMOTION_READER_STALLED_MS - 2 * PROMOTION_READER_CHECK_MS);
    expect(await holdsAt(new Error("connection refused"))).toBe(false);

    wait.claimed();
    expect(await holdsAt(over)).toBe(true);
    pass(PROMOTION_READER_STALLED_MS - 2 * PROMOTION_READER_CHECK_MS);
    expect(await holdsAt(over)).toBe(true);
    expect(logged("warn")).toEqual(["catalog.promotion.reader_lag_unread"]);
    expect(await holdsAt(over)).toBe(false);
  });

  it("counts that time anew after a time in which the readers were not watched", async () => {
    const { wait, holdsAt, pass, promotion, logged } = setup();
    const over = [0n, { behind: 9_000n, stuck: true }, 0n] as const;
    wait.claimed();
    // A reader that moves is waited for until the set's promotion is cancelled; it stops just then.
    expect(await holdsAt(9_000n)).toBe(true);
    pass(PROMOTION_READER_STALLED_MS);
    promotion.left = false;
    expect(await holdsAt(over)).toBe(false);
    pass(10 * 60_000);
    expect(await wait.holds()).toBe(false);

    // The next promotion finds it where it stopped. That it did not move while nobody looked does not count.
    promotion.left = true;
    wait.claimed();
    expect(await holdsAt(over)).toBe(true);
    pass(PROMOTION_READER_STALLED_MS - 2 * PROMOTION_READER_CHECK_MS);
    expect(await holdsAt(over)).toBe(true);
    expect(logged("warn")).toEqual([]);
    expect(await holdsAt(over)).toBe(false);
  });

  it("ends a wait for which no set's promotion is left, without saying that it still waits", async () => {
    const { wait, readLag, holdsAt, pass, promotion, logged } = setup();
    wait.claimed();
    expect(await holdsAt(2_000n)).toBe(true);
    promotion.left = false;
    pass(5 * 60_000);

    expect(await holdsAt(2_000n)).toBe(false);
    expect(logged("info")).toEqual(["catalog.promotion.reader_wait_started", "catalog.promotion.reader_wait_ended"]);
    // Nothing is read for a promotion that is no longer there.
    const reads = readLag.mock.calls.length;
    pass(60_000);
    expect(await holdsAt(2_000n)).toBe(false);
    expect(readLag).toHaveBeenCalledTimes(reads);
  });

  it("goes on waiting when it cannot tell whether a set's promotion is left", async () => {
    let at = 0;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const wait = createPromotionReaderWait({
      readLag: async () => [
        {
          targetContextName: "discovery",
          projectionName: "search",
          eventsBehind: 5_000n,
          checkpoint: String(at),
          rebuilding: false,
        },
      ],
      logger,
      now: () => at,
    });
    const unknown = async (): Promise<boolean> => {
      throw new Error("connection refused");
    };
    wait.claimed();
    expect(await wait.holds(unknown)).toBe(true);
    at += 5 * 60_000;

    expect(await wait.holds(unknown)).toBe(true);
    expect(logger.info.mock.calls.at(-1)![1]).toMatchObject({ type: "catalog.promotion.reader_wait_continues" });
  });

  it("goes on waiting, and keeps no lane, when the lookup of the promotions left does not answer", async () => {
    vi.useFakeTimers();
    let at = 0;
    const logger = { info: vi.fn(), warn: vi.fn() };
    const wait = createPromotionReaderWait({
      readLag: async () => [
        {
          targetContextName: "discovery",
          projectionName: "search",
          eventsBehind: 5_000n,
          checkpoint: String(at),
          rebuilding: false,
        },
      ],
      logger,
      now: () => at,
    });
    const promotionLeft = vi.fn(() => new Promise<boolean>(() => undefined));
    wait.claimed();
    expect(await wait.holds(promotionLeft)).toBe(true);
    expect(promotionLeft).not.toHaveBeenCalled();

    // Both lanes ask at once and share the check. They get their answer after the limit and can claim other work.
    at += 5 * 60_000;
    const lanes = Promise.all([wait.holds(promotionLeft), wait.holds(promotionLeft)]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await lanes).toEqual([true, true]);
    expect(logger.info.mock.calls.at(-1)![1]).toMatchObject({ type: "catalog.promotion.reader_wait_continues" });

    // The lookup still runs five minutes later: no second one starts, and no lane waits for it at all.
    at += 5 * 60_000;
    expect(await Promise.all([wait.holds(promotionLeft), wait.holds(promotionLeft)])).toEqual([true, true]);
    expect(promotionLeft).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls.filter(([, fields]) => fields.type.endsWith("reader_wait_continues"))).toHaveLength(
      2,
    );
  });

  it("does not wait for a reader that is being rebuilt, and waits for it again afterwards", async () => {
    const { wait, holdsAt, logger, logged } = setup();
    const rebuilt = { behind: 250_000n, rebuilding: true } as const;
    wait.claimed();

    expect(await holdsAt([0n, rebuilt, 0n])).toBe(false);
    expect(await holdsAt([0n, rebuilt, 0n])).toBe(false);
    expect(logged("info")).toEqual(["catalog.promotion.reader_rebuilding"]);
    expect(logger.info.mock.calls[0]![1]).toMatchObject({ reader: "discovery.search", eventsBehind: "250000" });
    expect(await holdsAt([1_001n, rebuilt, 0n])).toBe(true);
    expect(await holdsAt([0n, rebuilt, 0n])).toBe(false);

    wait.claimed();
    expect(await holdsAt([0n, 1_001n, 0n])).toBe(true);
    expect(logged("info").filter((type) => type === "catalog.promotion.reader_wait_rearmed")).toHaveLength(1);
  });

  it("does not wait for a reader this worker does not mount, and says so once", async () => {
    const { wait, holdsAt, logger, logged } = setup();
    wait.claimed();

    expect(await holdsAt([0n, null, 0n])).toBe(false);
    expect(await holdsAt([0n, null, 1_001n])).toBe(true);
    expect(await holdsAt([0n, null, 0n])).toBe(false);
    expect(logged("info").filter((type) => type === "catalog.promotion.reader_not_mounted")).toHaveLength(1);
    expect(logger.info.mock.calls[0]![1]).toEqual({
      type: "catalog.promotion.reader_not_mounted",
      reader: "discovery.search",
    });
    wait.claimed();
    expect(await holdsAt([null, null, null])).toBe(false);
  });

  it("answers no when even the log fails", async () => {
    let at = 0;
    const wait = createPromotionReaderWait({
      readLag: async () => [
        {
          targetContextName: "discovery",
          projectionName: "search",
          eventsBehind: 5_000n,
          checkpoint: "1",
          rebuilding: false,
        },
      ],
      logger: {
        info: () => {
          throw new Error("log sink closed");
        },
        warn: vi.fn(),
      },
      now: () => at,
    });
    wait.claimed();

    expect(await wait.holds()).toBe(false);
    at += PROMOTION_READER_CHECK_MS;
    await expect(wait.holds()).resolves.toBeTypeOf("boolean");
  });
});
