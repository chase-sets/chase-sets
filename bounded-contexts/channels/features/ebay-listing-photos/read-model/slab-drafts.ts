import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { slabIdentity, type StockChoice } from "../../ebay-listing-stock/domain/listing-stock";
import type { StockRow } from "../../ebay-listing-stock/read-model/store";

export type SlabDraft = Readonly<{ listingId: string; title: string | null; certificate: string; draftId: string }>;

/**
 * The drafts of slabs that came into inventory without the list, one card at a time. The last list names an eBay
 * listing's grading company and certificate, and only one listing here may have the same two: a draft, of the same
 * grade. A title never counts. What the list itself added keeps the draft it was given.
 */
export async function readSlabDrafts(
  db: PgQueryable,
  accountId: string,
  choices: readonly StockChoice[],
  rows: readonly StockRow[],
): Promise<readonly SlabDraft[]> {
  const taken = new Set(rows.flatMap(({ listingId, status }) => (status === "refused" ? [] : [listingId])));
  const own = new Set(rows.map(({ draftId }) => draftId));
  const open = choices.filter(({ listingId }) => !taken.has(listingId));
  if (!open.length) return [];
  const { rows: listed } = await db.query<{
    draftId: string;
    draft: boolean;
    company: string;
    grade: string | null;
    certificate: string;
  }>(
    `SELECT listing_id AS "draftId",listing_status='draft' AS draft,graded_card->>'gradingCompany' AS company,
       graded_card->>'grade' AS grade,graded_card->>'certificationNumber' AS certificate
     FROM channels_listing_publication_facts WHERE account_id=$1 AND listing_status<>'withdrawn'
       AND graded_card->>'gradingCompany' IS NOT NULL
       AND regexp_replace(regexp_replace(upper(normalize(graded_card->>'certificationNumber',NFKC)),'\\s','','g'),'^#','')
         =ANY($2::text[])`,
    [accountId, open.map(({ certificate }) => certificate)],
  );
  const bySlab = new Map<string, typeof listed>();
  for (const listing of listed) {
    const slab = slabIdentity(listing.company, listing.certificate);
    bySlab.set(slab, [...(bySlab.get(slab) ?? []), listing]);
  }
  return open.flatMap(({ listingId, title, company, grades, certificate }) => {
    const [only, ...more] = bySlab.get(slabIdentity(company, certificate)) ?? [];
    const sameGrade = grades.some(({ label }) => label.toUpperCase() === only?.grade?.trim().toUpperCase());
    return only?.draft && sameGrade && !more.length && !own.has(only.draftId)
      ? [{ listingId, title, certificate, draftId: only.draftId }]
      : [];
  });
}
