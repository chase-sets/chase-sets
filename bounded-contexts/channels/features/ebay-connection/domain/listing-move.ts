// A confirmed move of listings into eBay's Inventory API, kept beside the check that asked for it. It goes to eBay
// one request at a time, so an interruption or an unclear answer leaves the other listings' answers as they are.

export const moveRequestSize = 5;
// Beyond this many requests without a clear answer, nothing more is asked for.
const maximumUnclearRequests = 2;
// What a check needs to read eBay again once nothing more is asked for.
const timeToLookMs = 180_000;
/** How often eBay is read again for listings it doesn't show as moved. */
export const maximumLooks = 3;

type Refusal = { listingId: string; errorId: number | null };

/** What eBay answered to one request. `limited` says that it took none of the listings because of its request limit. */
export type MoveAnswer = { moved: string[]; refused: Refusal[]; unclear: string[]; limited: boolean };

export type ListingMove = Readonly<{
  listings: readonly { id: string; title: string | null }[];
  // Written before the request and emptied with its answer: whoever finds listings here knows nobody heard it.
  sent: readonly string[];
  moved: readonly string[];
  refused: readonly Refusal[];
  // eBay may have moved these. They are not asked for again; the Inventory API showing one settles it.
  unclear: readonly string[];
  unclearRequests: number;
  stopped: boolean;
  // Every request is over once eBay is read again. This is the number of that reading, from 1.
  looks: number;
}>;

/** What the seller is told. Listings are named by their titles. */
export type MoveResult = {
  moved: number;
  refused: { title: string | null; errorId: number | null }[];
  // Never asked for: the seller can choose them again.
  left: { title: string | null }[];
  // Neither eBay's answer nor the check afterwards said whether these moved.
  unclear: { title: string | null }[];
};

export function startMove(listings: ListingMove["listings"]): ListingMove {
  return {
    listings,
    sent: [],
    moved: [],
    refused: [],
    unclear: [],
    unclearRequests: 0,
    stopped: false,
    looks: 0,
  };
}

function notAsked(move: ListingMove) {
  const asked = new Set([
    ...move.sent,
    ...move.moved,
    ...move.refused.map(({ listingId }) => listingId),
    ...move.unclear,
  ]);
  return move.listings.map(({ id }) => id).filter((id) => !asked.has(id));
}

/** The listings to ask eBay for next, or none once the move is over. */
export function nextMoveRequest(move: ListingMove, remainingMs: number): string[] {
  if (move.stopped || move.unclearRequests >= maximumUnclearRequests || remainingMs < timeToLookMs) return [];
  return notAsked(move).slice(0, moveRequestSize);
}

export function recordMoveAnswer(move: ListingMove, answer: MoveAnswer): ListingMove {
  return {
    ...move,
    sent: [],
    moved: [...move.moved, ...answer.moved],
    refused: [...move.refused, ...answer.refused],
    unclear: [...move.unclear, ...answer.unclear],
    unclearRequests: move.unclearRequests + (answer.unclear.length ? 1 : 0),
    stopped: move.stopped || answer.limited,
  };
}

/** The move without a request in flight: one that was sent and never answered may have moved its listings. */
export function withoutRequest(move: ListingMove): ListingMove {
  if (!move.sent.length) return move;
  return recordMoveAnswer(move, { moved: [], refused: [], unclear: [...move.sent], limited: false });
}

/** Listings eBay surely did not move: it refused them or was never asked. */
export function notMoved(move: ListingMove): string[] {
  return [...move.refused.map(({ listingId }) => listingId), ...notAsked(move)];
}

/**
 * Listings eBay may have moved that the Inventory API doesn't show. It can be behind, and the listing search has
 * listings of every origin, so nothing says that one of these did not move.
 */
export function unseenMoves(move: ListingMove, inside: ReadonlySet<string>) {
  return [...move.moved, ...move.unclear].filter((id) => !inside.has(id));
}

/** Counts the unclear listings that the Inventory API has as moved. */
export function settleMove(move: ListingMove, inside: ReadonlySet<string>): ListingMove {
  return {
    ...move,
    moved: [...move.moved, ...move.unclear.filter((id) => inside.has(id))],
    unclear: move.unclear.filter((id) => !inside.has(id)),
  };
}

export function moveResult(move: ListingMove): MoveResult {
  const ended = withoutRequest(move);
  const titles = new Map(ended.listings.map(({ id, title }) => [id, title]));
  const named = (ids: readonly string[]) => ids.map((id) => ({ title: titles.get(id) ?? null }));
  return {
    moved: ended.moved.length,
    refused: ended.refused.map(({ listingId, errorId }) => ({ title: titles.get(listingId) ?? null, errorId })),
    left: named(notAsked(ended)),
    unclear: named(ended.unclear),
  };
}
