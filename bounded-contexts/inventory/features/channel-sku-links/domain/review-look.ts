/**
 * A reviewer's look through the TCGplayer listings held on the account-level form question
 * (#12490). "The rest are raw" may confirm only what this reviewer was shown, so the server keeps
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
  /** Each SKU shown, at the link revision it was shown at. */
  seen: Readonly<Record<string, number>>;
  /** The cursor the latest page was read from; null for the first page. */
  pageCursor: string | null;
  /** The cursor the next page must be read from; null once the last page was shown. */
  nextCursor: string | null;
}>;

/** Who is looking, and under which form statement. */
export type ChannelSkuReviewLookScope = Readonly<{ accountId: string; actorId: string; assertionRevision: number }>;

function owns(look: ChannelSkuReviewLook, scope: ChannelSkuReviewLookScope): boolean {
  return (
    look.accountId === scope.accountId &&
    look.actorId === scope.actorId &&
    look.assertionRevision === scope.assertionRevision
  );
}

/**
 * Whether reading the page after `cursor` continues this reviewer's look: the next page in order,
 * or the latest page again (after an answer redraws it). Skipping ahead, another reviewer's look
 * or a statement that changed since starts nothing; the reviewer starts again from the first page.
 */
export function continuesChannelSkuReviewLook(
  look: ChannelSkuReviewLook | null,
  scope: ChannelSkuReviewLookScope,
  cursor: string,
): boolean {
  if (!look || !owns(look, scope)) return false;
  return cursor === look.nextCursor || (look.pageCursor !== null && cursor === look.pageCursor);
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
 * SKU the reviewer was shown and that has not changed since is confirmed; every other one is asked
 * about by itself, in Needs you. Without it (all raw cards), every held SKU is confirmed. An
 * ignored SKU is in neither: the seller set it aside, so it is asked about by itself only once
 * they include it again.
 */
export function partitionHeldChannelSkus(
  held: readonly HeldChannelSku[],
  seen: Readonly<Record<string, number>> | null,
): Readonly<{ confirm: readonly string[]; ask: readonly string[] }> {
  const confirm: string[] = [];
  const ask: string[] = [];
  for (const sku of held) {
    if (sku.ignored) continue;
    if (seen === null || (Object.hasOwn(seen, sku.skuId) && seen[sku.skuId] === sku.revision)) confirm.push(sku.skuId);
    else ask.push(sku.skuId);
  }
  return { confirm, ask };
}
