/**
 * Bulk promotion of a set waits while the pages that show its cards are far behind.
 *
 * Every promoted card writes events that the admin item list, search and the item pages apply.
 * A queue of sets can write them faster than those readers apply them. So a lane claims no
 * further card of a bulk promotion while a reader is more than PROMOTION_WAIT_ABOVE_EVENTS behind,
 * and claims again once every reader is at or below PROMOTION_RESUME_AT_EVENTS. A card that is
 * already claimed finishes. Nothing else waits: imports, deferrals, rejections, reapplies, and a
 * single card promoted from its own page.
 *
 * A reader that cannot tell how far new events are from a buyer is not waited for: one this worker
 * does not mount, one that is being rebuilt, and one that is behind and does not move.
 */
export const PROMOTION_WAIT_ABOVE_EVENTS = 1_000n;
/**
 * Half the upper limit, so the wait does not end and begin again at every check: between two
 * checks two lanes write about a fifth of the 500 events between the limits, and the readers
 * apply part of that meanwhile. It is also far above what a level reader shows.
 */
export const PROMOTION_RESUME_AT_EVENTS = 500n;
/** One read for all lanes of a process at most this often, and none while no bulk promotion runs. */
export const PROMOTION_READER_CHECK_MS = 5_000;
/**
 * A reader that works moves its checkpoint within seconds while it is behind. One that has been
 * over the limit for this long without moving is stopped or broken, and promotion goes on without
 * it until it is within the upper limit again. The time starts when the reader is seen over the
 * limit, and starts again when it was level, could not be read or was not watched in between. A
 * reader that moves is waited for however long it takes.
 */
export const PROMOTION_READER_STALLED_MS = 5 * 60_000;
/** How long after a lane's last claimed card the readers are still watched. */
const PROMOTION_ACTIVE_MS = 60_000;
/** A read that takes longer counts as failed, so a lane never stands still on it. */
const READ_LIMIT_MS = 2_000;
const UNREAD_LOG_INTERVAL_MS = 60_000;
const STILL_WAITING_LOG_INTERVAL_MS = 5 * 60_000;

export type PromotionReaderLag = Readonly<{
  targetContextName: string;
  projectionName: string;
  /** Source positions the reader's checkpoint is behind; null when this process does not mount it. */
  eventsBehind: bigint | null;
  /** The reader's stored checkpoint, by which the wait sees whether it moves. */
  checkpoint: string | null;
  /** Its read model is being rebuilt, or has to be. */
  rebuilding: boolean;
}>;

/** Supplied by the worker host, which knows the readers of every context. */
export type ReadPromotionReaderLag = () => Promise<readonly PromotionReaderLag[]>;

export type PromotionReaderWait = Readonly<{
  /**
   * Whether a lane leaves bulk promotions unclaimed now. Never throws, and answers no when it cannot tell.
   * `promotionLeft` says whether a set's promotion is still queued or running; a wait with none left ends.
   */
  holds: (promotionLeft?: () => Promise<boolean>) => Promise<boolean>;
  /** A lane claimed a card of a bulk promotion. */
  claimed: () => void;
}>;

type PassedOver = "not-mounted" | "rebuilding" | "stalled";

export function createPromotionReaderWait(input: {
  readLag: ReadPromotionReaderLag;
  logger: Readonly<Record<"info" | "warn", (message: string, fields?: Readonly<Record<string, unknown>>) => void>>;
  now?: () => number;
}): PromotionReaderWait {
  const now = input.now ?? (() => performance.now());
  let state: "open" | "waiting" = "open";
  let waitingSince = 0;
  let waitLoggedAt = 0;
  let claimedAt: number | null = null;
  let checkedAt: number | null = null;
  let check: Promise<void> | null = null;
  let unreadLoggedAt: number | null = null;
  // The reads that run, one of a kind. Each stays here until it has ended, however long after its limit.
  const running = new Set<"reader lag" | "promotions left">();
  // Readers seen over the limit at every check since `since`, with the checkpoint they had then.
  const overLimit = new Map<string, Readonly<{ checkpoint: string | null; since: number }>>();
  const passedOver = new Map<string, PassedOver>();
  const limits = {
    waitAboveEvents: String(PROMOTION_WAIT_ABOVE_EVENTS),
    resumeAtEvents: String(PROMOTION_RESUME_AT_EVENTS),
  };

  /** The answer of a read if it comes within the limit, with one read of a kind running at a time. */
  async function readWithinLimit<Answer>(kind: "reader lag" | "promotions left", start: () => Promise<Answer>) {
    // A read that outlived its limit still holds its connection, so none is started beside it.
    if (running.has(kind)) throw new Error(`The earlier read of the ${kind} has not ended.`);
    const read = (async () => start())();
    running.add(kind);
    const ended = () => {
      running.delete(kind);
    };
    read.then(ended, ended);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`The ${kind} was not read within ${READ_LIMIT_MS} ms.`)),
        READ_LIMIT_MS,
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([read, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Why a reader is not waited for now, and says so when that changes. */
  function passOver(reader: PromotionReaderLag, at: number): PassedOver | undefined {
    const name = describe(reader).reader;
    const was = passedOver.get(name);
    const limit = state === "waiting" ? PROMOTION_RESUME_AT_EVENTS : PROMOTION_WAIT_ABOVE_EVENTS;
    let unmovedMs = 0;
    if (reader.eventsBehind === null || reader.rebuilding || reader.eventsBehind <= limit) {
      overLimit.delete(name);
    } else {
      const seen = overLimit.get(name);
      if (seen && seen.checkpoint === reader.checkpoint) unmovedMs = at - seen.since;
      else overLimit.set(name, { checkpoint: reader.checkpoint, since: at });
    }
    const reason: PassedOver | undefined =
      reader.eventsBehind === null
        ? "not-mounted"
        : reader.rebuilding
          ? "rebuilding"
          : (was === "stalled" && reader.eventsBehind > PROMOTION_WAIT_ABOVE_EVENTS) ||
              unmovedMs >= PROMOTION_READER_STALLED_MS
            ? "stalled"
            : undefined;
    if (reason === was) return reason;
    if (reason === undefined) {
      passedOver.delete(name);
      if (was !== "not-mounted") {
        input.logger.info("Catalog bulk promotion waits for a reader again.", {
          type: "catalog.promotion.reader_wait_rearmed",
          ...describe(reader),
        });
      }
      return reason;
    }
    passedOver.set(name, reason);
    if (reason === "stalled") {
      input.logger.warn("Catalog bulk promotion goes on without a reader that is behind and does not move.", {
        type: "catalog.promotion.reader_stalled",
        ...describe(reader),
        checkpoint: reader.checkpoint,
        unmovedMs: Math.round(unmovedMs),
        ...limits,
      });
    } else if (reason === "rebuilding") {
      input.logger.info("Catalog bulk promotion does not wait for a reader that is being rebuilt.", {
        type: "catalog.promotion.reader_rebuilding",
        ...describe(reader),
      });
    } else {
      input.logger.info("Catalog bulk promotion does not wait for a reader this worker does not mount.", {
        type: "catalog.promotion.reader_not_mounted",
        reader: name,
      });
    }
    return reason;
  }

  async function checkReaders(promotionLeft: (() => Promise<boolean>) | undefined): Promise<void> {
    let lag: readonly PromotionReaderLag[];
    try {
      lag = await readWithinLimit("reader lag", input.readLag);
    } catch (error) {
      const at = now();
      // Nothing waits on a guess, and a wait that cannot be judged must not keep the reads going.
      state = "open";
      overLimit.clear();
      if (unreadLoggedAt === null || at - unreadLoggedAt >= UNREAD_LOG_INTERVAL_MS) {
        unreadLoggedAt = at;
        input.logger.warn("Catalog bulk promotion goes on: how far its readers are behind could not be read.", {
          type: "catalog.promotion.reader_lag_unread",
          error,
        });
      }
      return;
    }
    const at = now();
    let worst = 0n;
    for (const reader of lag) {
      if (passOver(reader, at) === undefined && reader.eventsBehind! > worst) worst = reader.eventsBehind!;
    }
    const readers = lag.map(describe);
    if (state === "open") {
      if (worst <= PROMOTION_WAIT_ABOVE_EVENTS) return;
      state = "waiting";
      waitingSince = at;
      waitLoggedAt = at;
      input.logger.info("Catalog bulk promotion is waiting for search and item pages to catch up.", {
        type: "catalog.promotion.reader_wait_started",
        readers,
        ...limits,
      });
    } else if (worst > PROMOTION_RESUME_AT_EVENTS) {
      if (at - waitLoggedAt < STILL_WAITING_LOG_INTERVAL_MS) return;
      waitLoggedAt = at;
      // Cancelled or failed meanwhile: nothing waits, so nothing is said and nothing more is read.
      // Without an answer within the limit a promotion counts as left, and the wait goes on.
      if (promotionLeft && !(await readWithinLimit("promotions left", promotionLeft).catch(() => true))) {
        state = "open";
        input.logger.info("Catalog bulk promotion no longer waits for its readers: no set's promotion is left.", {
          type: "catalog.promotion.reader_wait_ended",
          waitedMs: Math.round(at - waitingSince),
          readers,
          ...limits,
        });
        return;
      }
      input.logger.info("Catalog bulk promotion is still waiting for search and item pages to catch up.", {
        type: "catalog.promotion.reader_wait_continues",
        waitedMs: Math.round(at - waitingSince),
        readers,
        ...limits,
      });
    } else {
      state = "open";
      input.logger.info("Catalog bulk promotion goes on: it waits for no reader now.", {
        type: "catalog.promotion.reader_wait_ended",
        waitedMs: Math.round(at - waitingSince),
        readers,
        ...limits,
      });
    }
  }

  return {
    claimed: () => {
      claimedAt = now();
    },
    holds: async (promotionLeft) => {
      const at = now();
      const watched = state === "waiting" || (claimedAt !== null && at - claimedAt < PROMOTION_ACTIVE_MS);
      if (!watched) {
        overLimit.clear();
        return false;
      }
      if (!check && (checkedAt === null || at - checkedAt >= PROMOTION_READER_CHECK_MS)) {
        checkedAt = at;
        check = checkReaders(promotionLeft)
          .catch(() => {
            state = "open";
          })
          .finally(() => {
            check = null;
          });
      }
      if (check) await check;
      return state === "waiting";
    },
  };
}

function describe(reader: PromotionReaderLag) {
  return {
    reader: `${reader.targetContextName}.${reader.projectionName}`,
    eventsBehind: reader.eventsBehind === null ? null : String(reader.eventsBehind),
  };
}
