import type { TcgplayerMarketObservationPosture } from "@chase-sets/tcgplayer-market-observations";

// Issue: https://github.com/chase-sets/chase-sets/issues/12497
// How often a seller's own browser is asked to read TCGplayer market prices, and how much one
// request may read. Every number of that pace is here. The extension keeps its own, stricter
// limits: its spacing between requests, its concurrency and its stop on a refusal or slow-down.

/**
 * The gap the extension starts with between two pages of sales. Sales are the slowest read, so they
 * set the pace. The extension may shorten its gap after many good answers; nothing here relies on it.
 */
export const marketSalesPageSpacingMs = 10_000;
/**
 * Reads take at most one part in this many of what that gap allows. The seller may use the same
 * TCGplayer account elsewhere, so half is always left free.
 */
export const marketPaceShare = 2;
/**
 * The most sales pages one request may ask for. The extension reads a request to its end before it
 * asks for other work, so this is how long a listing change or a new order that arrives meanwhile can
 * wait on it: 40 seconds, less than the minute between two of the extension's visits.
 */
export const marketSalesPagesPerRequest = 4;

/** A full read: up to 100 of a card's latest sales, and its cheapest live asks. */
export const fullMarketRead = Object.freeze({ products: 1, salesPages: 4 });
/** Every other read: only the newest page of 25 sales of each card, and its cheapest live asks. */
export const newestMarketRead = Object.freeze({ products: 3, salesPages: 1 });

/**
 * A card is read again no sooner than this. A price may use evidence up to two days old, and the
 * seller's coverage report counts a day, so once a day keeps both, with time left to get around.
 */
export const marketRefreshAfterMs = 20 * 3_600_000;
/**
 * Every card gets a full read again after this long. Pricing keeps a read for 180 days, so sales that
 * only the first read saw are read again well before they go.
 */
export const marketFullReadAfterMs = 90 * 86_400_000;
/**
 * A later read keeps sales up to this much older than the newest sale already known, because a sale
 * can be listed late. Pricing counts a sale that two reads saw unchanged once.
 */
export const marketSalesOverlapMs = 86_400_000;
/**
 * While a long import of orders or card details has work, prices still get a turn this often. A read
 * holds the extension for up to about two minutes: 40 seconds of pages, and the wait for its next
 * visit. The import so keeps more than half of the time.
 */
export const marketTurnMs = 5 * 60_000;
/** After an answer that is missing or could not be read in full, wait this long before asking again. */
export const marketRequestIntervalMs = 15 * 60_000;
/**
 * For its first day a connection waits at least this long after any answer: 20 to 30 cards an hour. Nothing
 * is known yet of how TCGplayer takes these reads from this seller, who may run other tools beside them.
 */
export const marketFirstDayWaitMs = 90_000;
export const marketFirstDayMs = 86_400_000;
/** A card whose last request got no usable answer lets every other card go first for this long. */
export const marketUnansweredBackoffMs = 86_400_000;

/**
 * The endpoint policy of every issued request: recent sales and the cheapest live asks of
 * sellers TCGplayer has verified. Sales of listings with their own photo are left out, because such a listing is often
 * another card under this one's name. Price history is never requested, so the connector needs no
 * history host.
 */
export const sellerMarketEvidencePosture: TcgplayerMarketObservationPosture = Object.freeze({
  salesOffset: 0,
  salesLimit: 100,
  salesPageSize: 25,
  salesPageBudget: fullMarketRead.salesPages,
  salesConditions: [],
  salesLanguages: [],
  salesVariants: [],
  salesListingType: "ListingWithoutPhotos",
  listingsVerifiedOnly: true,
  listingsPageSize: 50,
  listingsPageBudget: 2,
  listingsDeliveredCeiling: "10000.00",
  historyRange: "annual",
  timeoutMs: 15_000,
});
/** The same policy with only the newest page of sales. */
export const newestSalesMarketEvidencePosture: TcgplayerMarketObservationPosture = Object.freeze({
  ...sellerMarketEvidencePosture,
  salesPageBudget: newestMarketRead.salesPages,
});

/**
 * When a connection may be issued its next request, from the time its answer was admitted. A full
 * answer is followed once the pace allows for the pages it read, and on the first day not before its own
 * wait; any other waits the whole interval.
 *
 * The wait never counts from the request: the extension may start a read late or be held up in it, and
 * then its last page is only just read, however old the request is. Counted from there, two reads
 * could follow each other at the extension's full pace.
 */
export function nextMarketRequestAt(
  admittedAt: Date,
  answer: Readonly<{ salesPages: number; allRead: boolean; firstDay: boolean }>,
): Date {
  const wait = answer.allRead
    ? Math.max(
        Math.max(1, answer.salesPages) * marketSalesPageSpacingMs * marketPaceShare,
        answer.firstDay ? marketFirstDayWaitMs : 0,
      )
    : marketRequestIntervalMs;
  return new Date(admittedAt.getTime() + wait);
}
