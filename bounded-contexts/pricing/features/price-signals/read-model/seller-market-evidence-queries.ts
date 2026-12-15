import type { PgQueryable } from "@chase-sets/event-core-postgres";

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
  /** Competing asks from the seller's latest observed read, never including the seller's own. */
  supply: Readonly<{ capturedAt: string; coverage: string; asks: readonly SellerMarketAsk[] }> | null;
}>;

/** A TCGplayer sale and the seller's recorded order line for it are within this of each other. */
export const ownSaleMatchWindowMs = 86_400_000;

/**
 * One seller's private market evidence for one Catalog item. ADR 0028 keeps the
 * seller's own sales out of market evidence: TCGplayer lists them among recent sales
 * without saying whose they are, so each recorded own sale removes one matching
 * market sale (same quantity and unit price, sold within a day) and is never counted twice.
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
         AND capture.currency_code=$3 AND capture.captured_at <= $5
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
  const excluded = new Set<number>();
  for (const sale of own.rows) {
    const at = new Date(sale.sold_at).getTime();
    let best: number | null = null;
    for (const [index, candidate] of market.entries()) {
      if (
        excluded.has(index) ||
        candidate.quantity !== sale.requested_quantity ||
        cents(candidate.unitPriceAmount) !== cents(sale.unit_price_amount)
      )
        continue;
      const distance = Math.abs(Date.parse(candidate.soldAt) - at);
      if (distance > ownSaleMatchWindowMs) continue;
      if (best === null || distance < Math.abs(Date.parse(market[best]!.soldAt) - at)) best = index;
    }
    if (best !== null) excluded.add(best);
  }
  const [capture] = (
    await db.query<{ request_id: string; provider_product_id: number; captured_at: Date; listings_coverage: string }>(
      `SELECT capture.request_id, capture.provider_product_id, capture.captured_at, capture.listings_coverage
       FROM pricing_seller_market_captures AS capture
       WHERE capture.seller_account_id=$1 AND capture.catalog_item_id=$2 AND capture.currency_code=$3
         AND capture.listings_status='observed' AND capture.captured_at <= $4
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
    supply:
      capture && asks
        ? {
            capturedAt: new Date(capture.captured_at).toISOString(),
            coverage: capture.listings_coverage,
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
