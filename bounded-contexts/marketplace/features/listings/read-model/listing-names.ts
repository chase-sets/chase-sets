import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** What a listing sells, as its seller's own listing page names it. */
export type SellerListingName = Readonly<{
  title: string | null;
  subtitle: string | null;
  /** The chosen options, such as "Form: Raw | Condition: Near Mint", or the grading company and grade. */
  productSummary: string | null;
}>;

/**
 * The names of a seller's listings, in one read however many are asked for. A withdrawn listing keeps
 * its name; one that is absent from the answer is not this seller's, or no longer exists.
 */
export async function readSellerListingNames(
  db: PgQueryable,
  accountId: string,
  listingIds: readonly string[],
): Promise<ReadonlyMap<string, SellerListingName>> {
  if (!listingIds.length) return new Map();
  const { rows } = await db.query<{
    listing_id: string;
    item_title: string | null;
    item_subtitle: string | null;
    product_summary: string | null;
  }>(
    `SELECT listing_id, item_title, item_subtitle, product_summary FROM marketplace_listing_pages
     WHERE account_id = $1 AND listing_id = ANY($2::text[])`,
    [accountId, listingIds],
  );
  return new Map(
    rows.map((row) => [
      row.listing_id,
      { title: row.item_title, subtitle: row.item_subtitle, productSummary: row.product_summary },
    ]),
  );
}
