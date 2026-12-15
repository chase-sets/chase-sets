import { extractIdFromStreamId } from "@chase-sets/event-core";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { sellerMarketEvidenceRetentionSeconds } from "../../read-model/seller-market-evidence-retention-policy";

type Events = Pick<
  ChaseSetsEventPayloads,
  "channels.seller-market-evidence.admitted" | "channels.seller-market-evidence.withdrawn" | "identity.account.closed"
>;

/**
 * Projects a seller's admitted TCGplayer market evidence into rows owned by that
 * seller. Nothing here writes the shared provider evidence, estimates or curves.
 * Disconnect and account closure delete the rows; sales and asks cascade with their
 * capture. Evidence older than the retention window is never projected, so a replay
 * of the permanent event ledger cannot bring expired rows back.
 */
export function buildPricingSellerMarketEvidenceProjectionHandlers(
  db: PgQueryable,
  now: () => Date = () => new Date(),
): ProjectorHandlerMap {
  return defineProjectorHandlers<Events>({
    "channels.seller-market-evidence.withdrawn": async (event) => {
      const { accountId, connectionId } = event.data;
      if (typeof accountId !== "string" || accountId === "" || typeof connectionId !== "string")
        throw new Error(`${event.type} must name the account and connection.`);
      await db.query("DELETE FROM pricing_seller_market_captures WHERE seller_account_id=$1 AND connection_id=$2", [
        accountId,
        connectionId,
      ]);
    },
    "identity.account.closed": async (event) => {
      const accountId = extractIdFromStreamId(event.streamId, "identity.account-");
      // Identity and Channels events reach this projection through separate checkpoints,
      // so a rebuild can see the closure first. The watermark keeps earlier evidence out.
      await db.query(
        `INSERT INTO pricing_seller_market_account_erasures AS e (seller_account_id,erased_through) VALUES ($1,$2)
         ON CONFLICT (seller_account_id) DO UPDATE SET erased_through=GREATEST(e.erased_through,EXCLUDED.erased_through)`,
        [accountId, event.timing.recordedAt],
      );
      await db.query("DELETE FROM pricing_seller_market_captures WHERE seller_account_id=$1 AND recorded_at<=$2", [
        accountId,
        event.timing.recordedAt,
      ]);
    },
    "channels.seller-market-evidence.admitted": async (event) => {
      const data = event.data;
      if (typeof data.accountId !== "string" || data.accountId === "" || data.accountId !== event.audit.forAccountId)
        throw new Error(`${event.type} must belong to the account it names.`);
      if (Date.parse(data.capturedAt) < now().getTime() - sellerMarketEvidenceRetentionSeconds * 1000) return;
      const erased = await db.query(
        "SELECT 1 FROM pricing_seller_market_account_erasures WHERE seller_account_id=$1 AND erased_through>=$2",
        [data.accountId, event.timing.recordedAt],
      );
      if (erased.rows.length > 0) return;
      for (const product of data.products) {
        const key = [data.requestId, product.providerProductId] as const;
        const inserted = await db.query(
          `INSERT INTO pricing_seller_market_captures (request_id,provider_product_id,seller_account_id,connection_id,
             catalog_item_id,currency_code,captured_at,sales_status,sales_coverage,listings_status,listings_coverage,recorded_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (request_id,provider_product_id) DO NOTHING RETURNING request_id`,
          [
            ...key,
            data.accountId,
            data.connectionId,
            product.catalogItemId,
            data.currencyCode,
            data.capturedAt,
            product.sales.status,
            product.sales.coverage,
            product.listings.status,
            product.listings.coverage,
            event.timing.recordedAt,
          ],
        );
        // A replayed event leaves the first projection as it was.
        if (inserted.rows.length === 0) continue;
        const sales = product.sales.rows;
        if (sales.length > 0)
          await db.query(
            `INSERT INTO pricing_seller_market_sales (request_id,provider_product_id,sale_index,seller_account_id,catalog_item_id,
               provider_condition,provider_variant,provider_language,listing_type,quantity,unit_price_amount,shipping_amount,sold_at)
             SELECT $1,$2,row.ordinality-1,$3,$4,row.condition,row.variant,row.language,row.listing_type,row.quantity,
                    row.unit_price::numeric,row.shipping::numeric,row.sold_at::timestamptz
             FROM unnest($5::text[],$6::text[],$7::text[],$8::text[],$9::integer[],$10::text[],$11::text[],$12::text[])
               WITH ORDINALITY AS row(condition,variant,language,listing_type,quantity,unit_price,shipping,sold_at,ordinality)`,
            [
              ...key,
              data.accountId,
              product.catalogItemId,
              sales.map((sale) => sale.condition),
              sales.map((sale) => sale.variant),
              sales.map((sale) => sale.language),
              sales.map((sale) => sale.listingType),
              sales.map((sale) => sale.quantity),
              sales.map((sale) => sale.unitPriceAmount),
              sales.map((sale) => sale.shippingAmount),
              sales.map((sale) => sale.soldAt),
            ],
          );
        const asks = product.listings.rows;
        if (asks.length > 0)
          await db.query(
            `INSERT INTO pricing_seller_market_asks (request_id,provider_product_id,ask_index,seller_account_id,catalog_item_id,
               anonymous_capture_seller_ordinal,provider_condition,provider_variant,provider_language,delivered_amount)
             SELECT $1,$2,row.ordinality-1,$3,$4,row.ordinal,row.condition,row.printing,row.language,row.delivered::numeric
             FROM unnest($5::integer[],$6::text[],$7::text[],$8::text[],$9::text[])
               WITH ORDINALITY AS row(ordinal,condition,printing,language,delivered,ordinality)`,
            [
              ...key,
              data.accountId,
              product.catalogItemId,
              asks.map((ask) => ask.sellerOrdinal),
              asks.map((ask) => ask.condition),
              asks.map((ask) => ask.printing),
              asks.map((ask) => ask.language),
              asks.map((ask) => ask.deliveredAmount),
            ],
          );
      }
    },
  });
}
