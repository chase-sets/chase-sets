import { extractIdFromStreamId } from "@chase-sets/event-core";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { sellerMarketEvidenceRetentionSeconds } from "../../read-model/seller-market-evidence-retention-policy";

type Events = Pick<
  ChaseSetsEventPayloads,
  "channels.seller-market-evidence.admitted" | "channels.seller-market-evidence.withdrawn" | "identity.account.closed"
>;

/** Channels' answer for an evidence pseudonym: null once its connection disconnected or its account closed. */
export type SellerMarketEvidenceSubjectResolver = Readonly<{
  resolve(subject: string): Promise<Readonly<{ accountId: string; connectionId: string }> | null>;
}>;

/**
 * Projects a seller's admitted TCGplayer market evidence into rows owned by that
 * seller. Nothing here writes the shared provider evidence, estimates or curves.
 *
 * The permanent events carry only a pseudonym. Channels resolves it to the seller, and
 * deletes that link on disconnect and account closure, so a replay of an erased
 * seller's events projects nothing. The withdrawal and closure watermarks keep the
 * same evidence out when this projection sees them before a replayed admission.
 * Disconnect and account closure delete the rows; sales and asks cascade with their
 * capture. Evidence older than the retention window is never projected.
 *
 * Only a card's newest asks are ever read, by a pricing round as of the time it began. So a
 * read that saw the asks deletes those of the seller's reads of that card from more than a
 * day before it. A read whose listings failed part way or contradict themselves deletes none.
 * Captures and sales stay for the whole window.
 */
export function buildPricingSellerMarketEvidenceProjectionHandlers(
  db: PgQueryable,
  subjects: SellerMarketEvidenceSubjectResolver | undefined,
  now: () => Date = () => new Date(),
): ProjectorHandlerMap {
  return defineProjectorHandlers<Events>({
    "channels.seller-market-evidence.withdrawn": async (event) => {
      const { subject } = event.data;
      if (typeof subject !== "string" || subject === "") throw new Error(`${event.type} must name its subject.`);
      await db.query(
        `INSERT INTO pricing_seller_market_subject_withdrawals AS w (subject,withdrawn_through) VALUES ($1,$2)
         ON CONFLICT (subject) DO UPDATE SET withdrawn_through=GREATEST(w.withdrawn_through,EXCLUDED.withdrawn_through)`,
        [subject, event.timing.recordedAt],
      );
      await db.query("DELETE FROM pricing_seller_market_captures WHERE subject=$1 AND recorded_at<=$2", [
        subject,
        event.timing.recordedAt,
      ]);
    },
    "identity.account.closed": async (event) => {
      const accountId = extractIdFromStreamId(event.streamId, "identity.account-");
      // Closure is terminal. Identity and Channels events reach this projection through
      // separate checkpoints, so the closure can arrive before or after any admission.
      await db.query(
        `INSERT INTO pricing_seller_market_account_erasures AS e (seller_account_id,erased_through) VALUES ($1,$2)
         ON CONFLICT (seller_account_id) DO UPDATE SET erased_through=GREATEST(e.erased_through,EXCLUDED.erased_through)`,
        [accountId, event.timing.recordedAt],
      );
      await db.query("DELETE FROM pricing_seller_market_captures WHERE seller_account_id=$1", [accountId]);
    },
    "channels.seller-market-evidence.admitted": async (event) => {
      const data = event.data;
      if (typeof data.subject !== "string" || data.subject === "")
        throw new Error(`${event.type} must name its subject.`);
      if (Date.parse(data.capturedAt) < now().getTime() - sellerMarketEvidenceRetentionSeconds * 1000) return;
      const withdrawn = await db.query(
        "SELECT 1 FROM pricing_seller_market_subject_withdrawals WHERE subject=$1 AND withdrawn_through>=$2",
        [data.subject, event.timing.recordedAt],
      );
      if (withdrawn.rows.length > 0) return;
      if (!subjects) throw new Error("Seller market evidence needs the Channels subject resolver host port.");
      const owner = await subjects.resolve(data.subject);
      // Disconnected or closed: the seller's link to this evidence is gone.
      if (!owner) return;
      const erased = await db.query("SELECT 1 FROM pricing_seller_market_account_erasures WHERE seller_account_id=$1", [
        owner.accountId,
      ]);
      if (erased.rows.length > 0) return;
      for (const product of data.products) {
        const key = [data.requestId, product.providerProductId] as const;
        const inserted = await db.query(
          `INSERT INTO pricing_seller_market_captures (request_id,provider_product_id,seller_account_id,connection_id,
             subject,catalog_item_id,currency_code,captured_at,sales_status,sales_coverage,listings_status,listings_coverage,
             recorded_at,listings_printing,listings_language)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (request_id,provider_product_id) DO NOTHING RETURNING request_id`,
          [
            ...key,
            owner.accountId,
            owner.connectionId,
            data.subject,
            product.catalogItemId,
            data.currencyCode,
            data.capturedAt,
            product.sales.status,
            product.sales.coverage,
            product.listings.status,
            product.listings.coverage,
            event.timing.recordedAt,
            // Empty says the asks are of every one. The release before this leaves null: it dropped what the event said.
            product.listings.printing ?? "",
            product.listings.language ?? "",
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
              owner.accountId,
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
              owner.accountId,
              product.catalogItemId,
              asks.map((ask) => ask.sellerOrdinal),
              asks.map((ask) => ask.condition),
              asks.map((ask) => ask.printing),
              asks.map((ask) => ask.language),
              asks.map((ask) => ask.deliveredAmount),
            ],
          );
        const { status, coverage } = product.listings;
        if (status === "observed" && coverage !== "unknown" && coverage !== "inconsistent")
          await db.query(
            `DELETE FROM pricing_seller_market_asks AS ask USING pricing_seller_market_captures AS older
             WHERE older.seller_account_id=$1 AND older.catalog_item_id=$2 AND older.currency_code=$3
               AND older.captured_at < $4::timestamptz - make_interval(secs => 86400)
               AND ask.request_id=older.request_id AND ask.provider_product_id=older.provider_product_id`,
            [owner.accountId, product.catalogItemId, data.currencyCode, data.capturedAt],
          );
      }
    },
  });
}
