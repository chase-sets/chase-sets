/**
 * Bulk promotion of a set waits while the pages that show its cards are far behind.
 *
 * Every promoted card writes events that the admin item list, search and the item pages apply.
 * A queue of sets can write them faster than those readers apply them. So a lane claims no
 * further card of a bulk promotion while a reader is more than PROMOTION_WAIT_ABOVE_EVENTS behind,
 * and claims again once every reader is at or below PROMOTION_RESUME_AT_EVENTS. A card that is
 * already claimed finishes. Nothing else waits: imports, deferrals, rejections, reapplies, and a
 * single card promoted from its own page.
 */
export const PROMOTION_WAIT_ABOVE_EVENTS = 1_000n;
/**
 * Well below the upper limit, so the wait does not end and begin again at every check: two lanes
 * write far fewer than the 750 events between the limits from one check to the next. It is also
 * above what a caught-up reader shows, whose stored checkpoint may trail its source by about a
 * hundred positions while nothing it handles arrives.
 */
export const PROMOTION_RESUME_AT_EVENTS = 250n;
/** One read for all lanes of a process at most this often, and none while no bulk promotion runs. */
export const PROMOTION_READER_CHECK_MS = 5_000;
/**
 * A wait starts just above the upper limit, and the readers then need a minute or two to come
 * down again. This is long enough for them to clear ten times that, left by other work. A reader
 * that is still behind after it is stopped, being rebuilt or broken, and promotion goes on
 * without it, until that reader is within the upper limit again.
 */
export const PROMOTION_LONGEST_WAIT_MS = 15 * 60_000;
/** How long after a lane's last claimed card the readers are still watched. */
const PROMOTION_ACTIVE_MS = 60_000;
/** A read that takes longer counts as failed, so a lane never stands still on it. */
const READ_LIMIT_MS = 2_000;
const UNREAD_LOG_INTERVAL_MS = 60_000;

export type PromotionReaderLag = Readonly<{
  targetContextName: string;
  projectionName: string;
  /** Source positions the reader's checkpoint is behind; null when this process does not mount it. */
  eventsBehind: bigint | null;
}>;

/** Supplied by the worker host, which knows the readers of every context. */
export type ReadPromotionReaderLag = () => Promise<readonly PromotionReaderLag[]>;

export type PromotionReaderWait = Readonly<{
  /** Whether a lane leaves bulk promotions unclaimed now. Never throws, and answers no when it cannot tell. */
  holds: () => Promise<boolean>;
  /** A lane claimed a card of a bulk promotion. */
  claimed: () => void;
}>;

export function createPromotionReaderWait(input: {
  readLag: ReadPromotionReaderLag;
  logger: Readonly<Record<"info" | "warn", (message: string, fields?: Readonly<Record<string, unknown>>) => void>>;
  now?: () => number;
}): PromotionReaderWait {
  const now = input.now ?? (() => performance.now());
  // "overdue": the longest wait passed with a reader still behind, so nothing waits for it.
  let state: "open" | "waiting" | "overdue" = "open";
  let waitingSince = 0;
  let unread = false;
  let claimedAt: number | null = null;
  let checkedAt: number | null = null;
  let check: Promise<void> | null = null;
  let unreadLoggedAt: number | null = null;
  const unmounted = new Set<string>();
  const limits = {
    waitAboveEvents: String(PROMOTION_WAIT_ABOVE_EVENTS),
    resumeAtEvents: String(PROMOTION_RESUME_AT_EVENTS),
  };

  async function readWithinLimit(): Promise<readonly PromotionReaderLag[]> {
    const read = input.readLag();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Reader lag was not read within ${READ_LIMIT_MS} ms.`)), READ_LIMIT_MS);
      timer.unref?.();
    });
    // A read that fails after the limit has nobody left to tell.
    read.catch(() => undefined);
    try {
      return await Promise.race([read, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  function endOverlongWait(at: number, readers: readonly ReturnType<typeof describe>[] | null): void {
    if (state !== "waiting" || at - waitingSince < PROMOTION_LONGEST_WAIT_MS) return;
    state = "overdue";
    input.logger.warn("Catalog bulk promotion goes on although a reader is still behind.", {
      type: "catalog.promotion.reader_wait_given_up",
      waitedMs: Math.round(at - waitingSince),
      readers,
      ...limits,
    });
  }

  async function checkReaders(): Promise<void> {
    let lag: readonly PromotionReaderLag[];
    try {
      lag = await readWithinLimit();
    } catch (error) {
      const at = now();
      unread = true;
      if (unreadLoggedAt === null || at - unreadLoggedAt >= UNREAD_LOG_INTERVAL_MS) {
        unreadLoggedAt = at;
        input.logger.warn("Catalog bulk promotion goes on: how far its readers are behind could not be read.", {
          type: "catalog.promotion.reader_lag_unread",
          error,
        });
      }
      endOverlongWait(at, null);
      return;
    }
    const at = now();
    unread = false;
    for (const reader of lag.filter((candidate) => candidate.eventsBehind === null)) {
      const name = describe(reader).reader;
      if (unmounted.has(name)) continue;
      unmounted.add(name);
      input.logger.info("Catalog bulk promotion does not wait for a reader this worker does not mount.", {
        type: "catalog.promotion.reader_not_mounted",
        reader: name,
      });
    }
    const readers = lag.map(describe);
    const worst = lag.reduce(
      (most, reader) => (reader.eventsBehind !== null && reader.eventsBehind > most ? reader.eventsBehind : most),
      0n,
    );
    if (state === "open") {
      if (worst <= PROMOTION_WAIT_ABOVE_EVENTS) return;
      state = "waiting";
      waitingSince = at;
      input.logger.info("Catalog bulk promotion is waiting for search and item pages to catch up.", {
        type: "catalog.promotion.reader_wait_started",
        readers,
        ...limits,
      });
    } else if (state === "waiting") {
      if (worst > PROMOTION_RESUME_AT_EVENTS) return endOverlongWait(at, readers);
      state = "open";
      input.logger.info("Catalog bulk promotion goes on: search and item pages caught up.", {
        type: "catalog.promotion.reader_wait_ended",
        waitedMs: Math.round(at - waitingSince),
        readers,
        ...limits,
      });
    } else if (worst <= PROMOTION_WAIT_ABOVE_EVENTS) {
      state = "open";
      input.logger.info("Catalog bulk promotion waits for its readers again: they are within the limit.", {
        type: "catalog.promotion.reader_wait_rearmed",
        readers,
        ...limits,
      });
    }
  }

  return {
    claimed: () => {
      claimedAt = now();
    },
    holds: async () => {
      const at = now();
      const watched = state === "waiting" || (claimedAt !== null && at - claimedAt < PROMOTION_ACTIVE_MS);
      if (!watched) return false;
      if (!check && (checkedAt === null || at - checkedAt >= PROMOTION_READER_CHECK_MS)) {
        checkedAt = at;
        check = checkReaders()
          .catch(() => {
            unread = true;
          })
          .finally(() => {
            check = null;
          });
      }
      if (check) await check;
      return state === "waiting" && !unread;
    },
  };
}

function describe(reader: PromotionReaderLag) {
  return {
    reader: `${reader.targetContextName}.${reader.projectionName}`,
    eventsBehind: reader.eventsBehind === null ? null : String(reader.eventsBehind),
  };
}
