import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { setsPriceSql } from "../domain/answer-coverage";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// Every read here takes the seller it is for. There is deliberately no cross-seller read.

export type SellerMarketSale = Readonly<{
  condition: string;
  variant: string;
  language: string;
  listingType: string;
  quantity: number;
  unitPriceAmount: string;
  shippingAmount: string;
  soldAt: string;
}>;
export type SellerMarketAsk = Readonly<{
  sellerOrdinal: number;
  condition: string;
  variant: string;
  language: string;
  deliveredAmount: string;
}>;
export type SellerMarketEvidence = Readonly<{
  /** Each market sale once, even when several reads saw it, without the seller's own sales. */
  sales: readonly SellerMarketSale[];
  /** Market sales left out because they are the seller's own recorded TCGplayer sales. */
  ownSalesExcluded: number;
  /** The spans of time whose sales were all read, one for each read that can set a price. */
  salesWindows: readonly Readonly<{ from: string; to: string }>[];
  /** Competing asks from the seller's latest read of good listings, never including the seller's own. */
  supply: Readonly<{
    capturedAt: string;
    coverage: string;
    /** The only printing and language that read asked for; null when it asked for every one. */
    variant?: string | null;
    language?: string | null;
    asks: readonly SellerMarketAsk[];
  }> | null;
}>;

/** A TCGplayer sale and the seller's recorded order line for it are within this of each other. */
export const ownSaleMatchWindowMs = 86_400_000;

/** The most of a product's latest sales that TCGplayer returns. */
const marketSalesReturnedAtMost = 100;

type MatchSale = Readonly<{ quantity: number; unitPriceCents: number; soldAtMs: number }>;

/**
 * Which market sales are the seller's own, as indexes into `market`. This is a
 * heuristic: TCGplayer market sales carry no stable id, so an own sale can only be
 * matched to a market sale with the same quantity and unit price sold within the window.
 * Within each quantity and price group both lists are walked in time order and each own
 * sale takes the earliest unmatched market sale it can reach. Because every own sale's
 * window has the same width, this excludes as many market sales as any matching can,
 * and no market sale is excluded twice.
 */
export function matchOwnSales(
  market: readonly MatchSale[],
  own: readonly MatchSale[],
  windowMs: number = ownSaleMatchWindowMs,
): ReadonlySet<number> {
  const key = (sale: MatchSale) => `${sale.quantity}:${sale.unitPriceCents}`;
  const groups = new Map<string, { market: number[]; own: number[] }>();
  const group = (sale: MatchSale) => {
    let found = groups.get(key(sale));
    if (!found) groups.set(key(sale), (found = { market: [], own: [] }));
    return found;
  };
  market.forEach((sale, index) => group(sale).market.push(index));
  own.forEach((sale, index) => group(sale).own.push(index));
  const excluded = new Set<number>();
  for (const members of groups.values()) {
    const marketOrder = members.market.sort((a, b) => market[a]!.soldAtMs - market[b]!.soldAtMs || a - b);
    const ownOrder = members.own.sort((a, b) => own[a]!.soldAtMs - own[b]!.soldAtMs || a - b);
    let next = 0;
    for (const index of ownOrder) {
      const at = own[index]!.soldAtMs;
      // A market sale too early for this own sale is too early for every later one.
      while (next < marketOrder.length && market[marketOrder[next]!]!.soldAtMs < at - windowMs) next++;
      if (next < marketOrder.length && market[marketOrder[next]!]!.soldAtMs <= at + windowMs)
        excluded.add(marketOrder[next++]!);
    }
  }
  return excluded;
}

/**
 * One seller's private market evidence for one Catalog item. ADR 0028 keeps the
 * seller's own sales out of market evidence: TCGplayer lists them among recent sales
 * without saying whose they are, so recorded own sales are matched to market sales by
 * the heuristic in matchOwnSales and the matched market sales are left out. Sales and
 * listings are judged apart: a read whose listings contradict themselves can still have good sales.
 */
export async function readSellerMarketEvidence(
  db: PgQueryable,
  input: Readonly<{
    sellerAccountId: string;
    catalogItemId: string;
    currencyCode: string;
    since: string;
    asOf: string;
  }>,
): Promise<SellerMarketEvidence> {
  const scope = [input.sellerAccountId, input.catalogItemId, input.currencyCode] as const;
  const sales = await db.query<{
    provider_condition: string;
    provider_variant: string;
    provider_language: string;
    listing_type: string;
    quantity: number;
    unit_price_amount: string;
    shipping_amount: string;
    sold_at: Date;
    occurrences: number;
  }>(
    `SELECT counted.provider_condition, counted.provider_variant, counted.provider_language, counted.listing_type,
            counted.quantity, counted.unit_price_amount, counted.shipping_amount, counted.sold_at,
            max(counted.occurrences)::integer AS occurrences
     FROM (
       SELECT sale.request_id, sale.provider_condition, sale.provider_variant, sale.provider_language, sale.listing_type,
              sale.quantity, sale.unit_price_amount::text AS unit_price_amount, sale.shipping_amount::text AS shipping_amount,
              sale.sold_at, count(*) AS occurrences
       FROM pricing_seller_market_sales AS sale
       JOIN pricing_seller_market_captures AS capture USING (request_id, provider_product_id)
       WHERE sale.seller_account_id=$1 AND sale.catalog_item_id=$2 AND capture.seller_account_id=$1
         AND capture.currency_code=$3 AND capture.captured_at <= $5 AND capture.sales_coverage ${setsPriceSql}
         AND sale.sold_at >= $4 AND sale.sold_at <= $5
       GROUP BY sale.request_id, sale.provider_condition, sale.provider_variant, sale.provider_language,
                sale.listing_type, sale.quantity, sale.unit_price_amount, sale.shipping_amount, sale.sold_at
     ) AS counted
     GROUP BY counted.provider_condition, counted.provider_variant, counted.provider_language, counted.listing_type,
              counted.quantity, counted.unit_price_amount, counted.shipping_amount, counted.sold_at
     ORDER BY counted.sold_at, counted.unit_price_amount, counted.quantity, counted.provider_condition,
              counted.provider_variant, counted.provider_language, counted.listing_type, counted.shipping_amount`,
    [...scope, input.since, input.asOf],
  );
  // A complete read saw every sale TCGplayer shows, which go back further than any curve. Every other
  // read, and one that got as many sales as TCGplayer ever returns, saw all of them back to its oldest.
  const windows = await db.query<{ captured_at: Date; oldest: Date | null }>(
    `SELECT capture.captured_at,
            CASE WHEN capture.sales_coverage='complete' AND sale.count < $5::integer THEN $6::timestamptz ELSE sale.oldest END
              AS oldest
     FROM pricing_seller_market_captures AS capture
     CROSS JOIN LATERAL (
       SELECT count(*) AS count, min(sale.sold_at) AS oldest FROM pricing_seller_market_sales AS sale
       WHERE sale.request_id=capture.request_id AND sale.provider_product_id=capture.provider_product_id
     ) AS sale
     WHERE capture.seller_account_id=$1 AND capture.catalog_item_id=$2 AND capture.currency_code=$3
       AND capture.captured_at <= $4 AND capture.captured_at >= $6 AND capture.sales_status='observed'
       AND capture.sales_coverage ${setsPriceSql}
     ORDER BY capture.captured_at, capture.request_id`,
    [...scope, input.asOf, marketSalesReturnedAtMost, input.since],
  );
  const own = await db.query<{ requested_quantity: number; unit_price_amount: string; sold_at: Date }>(
    `SELECT own.requested_quantity, own.unit_price_amount::text AS unit_price_amount, own.sold_at
     FROM pricing_own_sale_observations AS own
     WHERE own.seller_account_id=$1 AND own.catalog_catalog_item_id=$2 AND own.currency_code=$3
       AND own.source='external-channel' AND own.provider_key='tcgplayer'
       AND own.sold_at IS NOT NULL AND own.unit_price_amount IS NOT NULL
       AND own.sold_at >= $4::timestamptz - make_interval(secs => $6::double precision / 1000)
       AND own.sold_at <= $5::timestamptz + make_interval(secs => $6::double precision / 1000)
     ORDER BY own.sold_at, own.sale_event_id`,
    [...scope, input.since, input.asOf, ownSaleMatchWindowMs],
  );
  const market = sales.rows.flatMap((row) =>
    Array.from({ length: row.occurrences }, () => ({
      condition: row.provider_condition,
      variant: row.provider_variant,
      language: row.provider_language,
      listingType: row.listing_type,
      quantity: row.quantity,
      unitPriceAmount: row.unit_price_amount,
      shippingAmount: row.shipping_amount,
      soldAt: new Date(row.sold_at).toISOString(),
    })),
  );
  const excluded = matchOwnSales(
    market.map((sale) => ({
      quantity: sale.quantity,
      unitPriceCents: cents(sale.unitPriceAmount),
      soldAtMs: Date.parse(sale.soldAt),
    })),
    own.rows.map((sale) => ({
      quantity: sale.requested_quantity,
      unitPriceCents: cents(sale.unit_price_amount),
      soldAtMs: new Date(sale.sold_at).getTime(),
    })),
  );
  const [capture] = (
    await db.query<{
      request_id: string;
      provider_product_id: number;
      captured_at: Date;
      listings_coverage: string;
      listings_printing: string | null;
      listings_language: string | null;
    }>(
      `SELECT capture.request_id, capture.provider_product_id, capture.captured_at, capture.listings_coverage,
              NULLIF(capture.listings_printing,'') AS listings_printing, NULLIF(capture.listings_language,'') AS listings_language
       FROM pricing_seller_market_captures AS capture
       WHERE capture.seller_account_id=$1 AND capture.catalog_item_id=$2 AND capture.currency_code=$3
         AND capture.listings_status='observed' AND capture.listings_coverage ${setsPriceSql} AND capture.captured_at <= $4
         AND capture.listings_printing IS NOT NULL AND capture.listings_language IS NOT NULL
       ORDER BY capture.captured_at DESC, capture.request_id DESC, capture.provider_product_id DESC LIMIT 1`,
      [...scope, input.asOf],
    )
  ).rows;
  const asks = capture
    ? await db.query<{
        anonymous_capture_seller_ordinal: number;
        provider_condition: string;
        provider_variant: string;
        provider_language: string;
        delivered_amount: string;
      }>(
        `SELECT ask.anonymous_capture_seller_ordinal, ask.provider_condition, ask.provider_variant,
                ask.provider_language, ask.delivered_amount::text AS delivered_amount
         FROM pricing_seller_market_asks AS ask
         WHERE ask.request_id=$1 AND ask.provider_product_id=$2 AND ask.seller_account_id=$3
         ORDER BY ask.ask_index`,
        [capture.request_id, capture.provider_product_id, input.sellerAccountId],
      )
    : null;
  return {
    sales: market.filter((_, index) => !excluded.has(index)),
    ownSalesExcluded: excluded.size,
    salesWindows: windows.rows.flatMap(({ captured_at: to, oldest: from }) =>
      from === null ? [] : [{ from: new Date(from).toISOString(), to: new Date(to).toISOString() }],
    ),
    supply:
      capture && asks
        ? {
            capturedAt: new Date(capture.captured_at).toISOString(),
            coverage: capture.listings_coverage,
            variant: capture.listings_printing,
            language: capture.listings_language,
            asks: asks.rows.map((row) => ({
              sellerOrdinal: row.anonymous_capture_seller_ordinal,
              condition: row.provider_condition,
              variant: row.provider_variant,
              language: row.provider_language,
              deliveredAmount: row.delivered_amount,
            })),
          }
        : null,
  };
}

function cents(amount: string): number {
  return Math.round(Number(amount) * 100);
}
