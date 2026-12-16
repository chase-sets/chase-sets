/**
 * A reviewer's look through the TCGplayer listings held on the account-level form question.
 * "The rest are raw" may confirm only what this reviewer was shown, so the server keeps
 * the look: every page it showed them, in order from the first, each SKU at the revision shown,
 * under the form statement revision it was read against. The answer names the look; a client
 * timestamp or another reviewer's link proves nothing.
 */
export type ChannelSkuReviewLook = Readonly<{
  lookId: string;
  accountId: string;
  actorId: string;
  /** The form statement revision the look was read under. */
  assertionRevision: number;
  /** Each SKU shown, at the link revision it was last shown at. */
  seen: Readonly<Record<string, number>>;
  /**
   * The cursor the page after everything shown is read from; null once the list's last page was
   * shown. What the look covers is always one unbroken run from the first page to here.
   */
  nextCursor: string | null;
}>;

/** Who is looking, and under which form statement. */
export type ChannelSkuReviewLookScope = Readonly<{ accountId: string; actorId: string; assertionRevision: number }>;

/** One page of the held list as it was shown: read after `cursor` (null for the first page). */
export type ChannelSkuReviewPageShown = Readonly<{
  cursor: string | null;
  seen: Readonly<Record<string, number>>;
  nextCursor: string | null;
}>;

function owns(look: ChannelSkuReviewLook, scope: ChannelSkuReviewLookScope): boolean {
  return (
    look.accountId === scope.accountId &&
    look.actorId === scope.actorId &&
    look.assertionRevision === scope.assertionRevision
  );
}

/** The list's order: SKU ids are digits, read shortest first, then by text (as the list query sorts). */
function later(a: string, b: string): string {
  return a.length !== b.length ? (a.length > b.length ? a : b) : a > b ? a : b;
}

/**
 * Whether a page read after `cursor` continues this reviewer's look: the first page, or a page that
 * starts right after a listing the look already showed them (the next page, or any page again, as
 * Back, a redraw after an answer or a reload reads it). Skipping ahead, another reviewer's look or a
 * statement that changed since continues nothing.
 */
export function continuesChannelSkuReviewLook(
  look: ChannelSkuReviewLook | null,
  scope: ChannelSkuReviewLookScope,
  cursor: string | null,
): boolean {
  if (!look || !owns(look, scope)) return false;
  return cursor === null || Object.hasOwn(look.seen, cursor);
}

/** The furthest SKU in the list's order that the look showed. */
function furthest(seen: Readonly<Record<string, number>>): string | null {
  let last: string | null = null;
  for (const skuId of Object.keys(seen)) last = last === null ? skuId : later(last, skuId);
  return last;
}

/**
 * The reviewer's look once `page` was shown to them. A page that continues their look adds to it,
 * and never takes back how far it reached: reading the first page or an earlier page again keeps
 * their progress. A look that had reached the end stops being complete when a page shows the list
 * now goes on past the last listing it showed (listings held after they finished). Without a look of theirs under this statement, only the first page starts one
 * (as `lookId`). Null when the page continues nothing; the reviewer's look stays as it was.
 */
export function recordChannelSkuReviewPage(
  look: ChannelSkuReviewLook | null,
  scope: ChannelSkuReviewLookScope,
  page: ChannelSkuReviewPageShown,
  lookId: string,
): ChannelSkuReviewLook | null {
  if (look && owns(look, scope)) {
    if (!continuesChannelSkuReviewLook(look, scope, page.cursor)) return null;
    // The page starts inside what the look covers, so together they are still one unbroken run.
    const shownTo = look.nextCursor === null ? furthest(look.seen) : null;
    const nextCursor =
      page.nextCursor === null
        ? null
        : look.nextCursor !== null
          ? later(look.nextCursor, page.nextCursor)
          : shownTo !== null && later(shownTo, page.nextCursor) === shownTo
            ? null
            : page.nextCursor;
    return { ...look, seen: { ...look.seen, ...page.seen }, nextCursor };
  }
  if (page.cursor !== null) return null;
  return { lookId, ...scope, seen: page.seen, nextCursor: page.nextCursor };
}

/** Whether this reviewer was shown every page of the held list, in order, under this statement. */
export function completesChannelSkuReviewLook(
  look: ChannelSkuReviewLook | null,
  scope: ChannelSkuReviewLookScope,
): boolean {
  return look !== null && owns(look, scope) && look.nextCursor === null;
}

export type HeldChannelSku = Readonly<{ skuId: string; revision: number; ignored: boolean }>;

/**
 * Splits the SKUs held on the form question for a raw answer. With `seen` (the rest are raw), a
 * SKU the reviewer was shown and that has not changed since is confirmed, one that changed after
 * they saw it is asked about by itself in Needs you, and one they were never shown is `unseen`:
 * the answer is refused until they have seen it. Without `seen` (all raw cards), every held SKU
 * is confirmed. An ignored SKU is in none: the seller set it aside, so it is asked about by itself
 * only once they include it again.
 */
export function partitionHeldChannelSkus(
  held: readonly HeldChannelSku[],
  seen: Readonly<Record<string, number>> | null,
): Readonly<{ confirm: readonly string[]; ask: readonly string[]; unseen: readonly string[] }> {
  const confirm: string[] = [];
  const ask: string[] = [];
  const unseen: string[] = [];
  for (const sku of held) {
    if (sku.ignored) continue;
    if (seen === null) confirm.push(sku.skuId);
    else if (!Object.hasOwn(seen, sku.skuId)) unseen.push(sku.skuId);
    else if (seen[sku.skuId] === sku.revision) confirm.push(sku.skuId);
    else ask.push(sku.skuId);
  }
  return { confirm, ask, unseen };
}
