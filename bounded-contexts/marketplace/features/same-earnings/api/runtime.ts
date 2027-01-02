import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { MarketplaceListingFeeLock } from "../../listings/domain/fee-lock";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import { previewListing, totalPreview, type PreviewRow, type PreviewTotals, type WorkedOut } from "../domain/preview";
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
  units: number;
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
        // Units left as the seller's own listing pages count them: what stock covers, less what is held.
        `SELECT listing.listing_id, listing.item_title, listing.product_summary,
                listing.graded_card IS NOT NULL AS graded, LEAST(listing.quantity_cap, stock.available) AS units,
                listing.price_amount::text AS price_amount, listing.price_currency_code, listing.fee_locks,
                listing.product_measure_snapshot, COUNT(*) OVER ()::text AS listings
           FROM marketplace_listing_pages AS listing
           JOIN LATERAL (
             SELECT item.total_quantity - COALESCE((
                      SELECT SUM(supply_hold.quantity)
                        FROM marketplace_supply_holds AS supply_hold
                       WHERE supply_hold.item_id = item.item_id AND supply_hold.status = 'active'
                    ), 0)::integer AS available
               FROM marketplace_supply_items AS item
              WHERE item.item_id = listing.inventory_item_id
           ) AS stock ON stock.available > 0
          WHERE listing.account_id = $1 AND listing.status IN ('draft', 'active', 'paused')
            AND listing.pause_reason IS DISTINCT FROM 'quantity-sold' AND listing.quantity_cap > 0
          ORDER BY listing.price_amount DESC, listing.listing_id
          LIMIT $2`,
        [input.accountId, PREVIEW_LISTINGS],
      );
      const worked: WorkedOut[] = [];
      for (const [index, listing] of listings.entries()) {
        // Other requests get their turn between two parts of a long list.
        if (index > 0 && index % AT_ONCE === 0) await new Promise((resolve) => setImmediate(resolve));
        worked.push(
          previewListing(
            {
              listingId: listing.listing_id,
              title: listing.item_title,
              summary: listing.product_summary,
              graded: listing.graded,
              units: listing.units,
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
        totals: totalPreview(worked),
        listingsLeftOut: Number(listings[0]?.listings ?? 0) - worked.length,
        items: worked.slice(input.offset, end).map(({ row }) => row),
        nextOffset: end < worked.length ? end : null,
      };
    },
  };
}

export type SameEarningsServices = ReturnType<typeof createSameEarningsRuntime>;
