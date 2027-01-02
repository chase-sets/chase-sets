import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { MarketplaceListingFeeLock } from "../../listings/domain/fee-lock";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import { previewListing, totalPreview, type PreviewRow, type PreviewTotals } from "../domain/preview";
import type { EarningsRequest } from "../domain/rules";
import type { OrderSaleTerms } from "../domain/same-earnings";

/** Ordering's postage and Order Protection in force, read when a preview is asked for. */
export type OrderSaleTermsReader = () => Promise<OrderSaleTerms>;

/** The most Listings one preview works out. A seller with more sees how many were left out. */
export const PREVIEW_LISTINGS = 10_000;
const AT_ONCE = 500;

export type EarningsPreview = Readonly<{
  totals: PreviewTotals;
  listingsLeftOut: number;
  items: readonly PreviewRow[];
  nextOffset: number | null;
}>;

export class OrderSaleTermsUnavailableError extends Error {
  constructor() {
    super("Ordering's postage and Order Protection are not available here.");
    this.name = "OrderSaleTermsUnavailableError";
  }
}

type ListingRow = Readonly<{
  listing_id: string;
  item_title: string | null;
  product_summary: string | null;
  graded: boolean;
  quantity_cap: number;
  price_amount: string;
  price_currency_code: string | null;
  fee_locks: readonly MarketplaceListingFeeLock[];
  product_measure_snapshot: ProductMeasureSnapshot | null;
  listings: string;
}>;

export function createSameEarningsRuntime(
  deps: Readonly<{ db: PgQueryable; readOrderSaleTerms?: OrderSaleTermsReader }>,
) {
  return {
    /** Works every price out and changes nothing. The dearest Listings come first. */
    async preview(
      input: Readonly<{ accountId: string; request: EarningsRequest; limit: number; offset: number }>,
    ): Promise<EarningsPreview> {
      if (!deps.readOrderSaleTerms) throw new OrderSaleTermsUnavailableError();
      const terms = await deps.readOrderSaleTerms();
      const { rows: listings } = await deps.db.query<ListingRow>(
        `SELECT listing_id, item_title, product_summary, graded_card IS NOT NULL AS graded, quantity_cap,
                price_amount::text AS price_amount, price_currency_code, fee_locks, product_measure_snapshot,
                COUNT(*) OVER ()::text AS listings
           FROM marketplace_listing_pages
          WHERE account_id = $1 AND status IN ('draft', 'active', 'paused')
            AND pause_reason IS DISTINCT FROM 'quantity-sold'
          ORDER BY marketplace_listing_pages.price_amount DESC, listing_id
          LIMIT $2`,
        [input.accountId, PREVIEW_LISTINGS],
      );
      const rows: PreviewRow[] = [];
      for (const [index, listing] of listings.entries()) {
        // Other requests get their turn between two parts of a long list.
        if (index > 0 && index % AT_ONCE === 0) await new Promise((resolve) => setImmediate(resolve));
        rows.push(
          previewListing(
            {
              listingId: listing.listing_id,
              title: listing.item_title,
              summary: listing.product_summary,
              graded: listing.graded,
              units: listing.quantity_cap,
              priceAmount: listing.price_amount,
              currencyCode: listing.price_currency_code,
              feeLocks: listing.fee_locks,
              measure: listing.product_measure_snapshot,
            },
            terms,
            input.request,
          ),
        );
      }
      const end = input.offset + input.limit;
      return {
        totals: totalPreview(rows),
        listingsLeftOut: Number(listings[0]?.listings ?? 0) - rows.length,
        items: rows.slice(input.offset, end),
        nextOffset: end < rows.length ? end : null,
      };
    },
  };
}

export type SameEarningsServices = ReturnType<typeof createSameEarningsRuntime>;
