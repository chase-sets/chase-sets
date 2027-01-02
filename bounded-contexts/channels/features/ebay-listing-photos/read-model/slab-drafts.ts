import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { slabIdentity, type StockChoice } from "../../ebay-listing-stock/domain/listing-stock";
import type { StockRow } from "../../ebay-listing-stock/read-model/store";

export type SlabDraft = Readonly<{
  listingId: string;
  title: string | null;
  company: string;
  certificate: string;
  draftId: string;
  /** The list added this card before, and the draft it was given then is gone. */
  again: boolean;
}>;

/**
 * The drafts of slabs that came into inventory without the list, one card at a time. The last list names an eBay
 * listing's grading company and certificate, and only one listing here may have the same two: a draft, of the same
 * grade. A title never counts. What the list itself added keeps the draft it was given.
 *
 * A seller who entered a card wrong removes its draft and adds the card again. So once the first draft is withdrawn, its
 * eBay listing is free for the new one, and the grade need not be eBay's: a withdrawn listing here had that one.
 */
export async function readSlabDrafts(
  db: PgQueryable,
  accountId: string,
  choices: readonly StockChoice[],
  rows: readonly StockRow[],
): Promise<readonly SlabDraft[]> {
  const taken = new Set(rows.flatMap(({ listingId, status }) => (status === "refused" ? [] : [listingId])));
  const open = choices.filter(({ listingId }) => !taken.has(listingId));
  const added = rows.filter(({ status, draftId }) => status === "added" && draftId);
  if (!open.length && !added.length) return [];
  const { rows: listed } = await db.query<{
    draftId: string;
    status: string;
    company: string | null;
    grade: string | null;
    certificate: string | null;
  }>(
    `SELECT listing_id AS "draftId",listing_status AS status,graded_card->>'gradingCompany' AS company,
       graded_card->>'grade' AS grade,graded_card->>'certificationNumber' AS certificate
     FROM channels_listing_publication_facts WHERE account_id=$1 AND (listing_id=ANY($3::text[])
       OR regexp_replace(regexp_replace(upper(normalize(graded_card->>'certificationNumber',NFKC)),'\\s','','g'),'^#','')
         =ANY($2::text[]))`,
    [
      accountId,
      [...open, ...added.map(({ listing }) => listing)].map(({ certificate }) => certificate),
      added.map(({ draftId }) => draftId),
    ],
  );
  const gone = new Set(listed.flatMap(({ draftId, status }) => (status === "withdrawn" ? [draftId] : [])));
  const again = added.filter(({ draftId }) => gone.has(draftId!));
  // A draft belongs to one card. One on eBay now comes before one that was added earlier.
  const given = new Set(rows.flatMap((row) => (gone.has(row.draftId!) ? [] : [row.draftId])));
  const bySlab = new Map<string, typeof listed>();
  for (const listing of listed) {
    if (!listing.company || !listing.certificate) continue;
    const slab = slabIdentity(listing.company, listing.certificate);
    bySlab.set(slab, [...(bySlab.get(slab) ?? []), listing]);
  }
  const slabs = [
    ...open.map((listing) => ({ listing, again: false })),
    // The same slab can have been added from two eBay listings. The one confirmed last comes first.
    ...again.map(({ listing }) => ({ listing, again: true })),
  ];
  return slabs.flatMap(({ listing: { listingId, title, company, grades, certificate }, again }) => {
    const same = bySlab.get(slabIdentity(company, certificate)) ?? [];
    const removed = same.filter(({ status }) => status === "withdrawn");
    const [only, ...more] = same.filter(({ status }) => status !== "withdrawn");
    if (only?.status !== "draft" || more.length || given.has(only.draftId)) return [];
    const named = new Set([only, ...removed].map(({ grade }) => grade?.trim().toUpperCase()));
    if (!again && !grades.some(({ label }) => named.has(label.toUpperCase()))) return [];
    given.add(only.draftId);
    return [{ listingId, title, company, certificate, draftId: only.draftId, again }];
  });
}
