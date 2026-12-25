import type { RepricingActivityRow } from "./activity";

/** Marketplace's names for a seller's listings, read together. A listing it does not have is absent. */
export type SellerListingNamesReader = (
  accountId: string,
  listingIds: readonly string[],
) => Promise<
  ReadonlyMap<string, Readonly<{ title: string | null; subtitle: string | null; productSummary: string | null }>>
>;

/**
 * The listing an activity row is about. `missing` means Marketplace answered and has no such listing
 * of the seller's; `unavailable` means it could not be asked, which says nothing about the listing.
 */
export type RepricingActivityListing =
  | Readonly<{ status: "found"; title: string | null; subtitle: string | null; productSummary: string | null }>
  | Readonly<{ status: "missing" | "unavailable" }>;

/** Names a page's rows in one read. The activity is worth showing without names, so a failed read keeps it. */
export async function withListingNames<Row extends Pick<RepricingActivityRow, "listingId">>(
  accountId: string,
  rows: readonly Row[],
  readNames: SellerListingNamesReader | undefined,
): Promise<(Row & Readonly<{ listing: RepricingActivityListing }>)[]> {
  const names =
    readNames && rows.length
      ? await readNames(
          accountId,
          rows.map(({ listingId }) => listingId),
        ).catch((error: unknown) => {
          console.warn("pricing.repricing-activity.listing-names-read-failed", {
            errorName: error instanceof Error ? error.name : "unknown",
            errorCode: (error as Readonly<{ code?: unknown }> | null)?.code ?? null,
          });
          return undefined;
        })
      : undefined;
  return rows.map((row) => {
    const name = names?.get(row.listingId);
    return {
      ...row,
      listing: name
        ? { status: "found", title: name.title, subtitle: name.subtitle, productSummary: name.productSummary }
        : { status: names ? "missing" : "unavailable" },
    };
  });
}
