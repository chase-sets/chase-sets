import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** What an order took from its seller's wallet after the sale, in US cents. */
export type SaleCharges = Readonly<{
  /** Refunds and payment disputes, less what a dispute gave back. */
  refund: number;
  /** What the order's labels cost, or null while no label was charged or one of them is not settled. */
  postage: number | null;
}>;

/** What each of these orders of one seller was charged, by order. */
export async function readSaleCharges(
  db: PgQueryable,
  input: Readonly<{ sellerAccountId: string; orderIds: readonly string[] }>,
): Promise<ReadonlyMap<string, SaleCharges>> {
  if (!input.orderIds.length) return new Map();
  const asked = [input.sellerAccountId, input.orderIds];
  const [refunds, postage] = await Promise.all([
    db.query<{ order_id: string; cents: number }>(
      `SELECT order_id, (100 * sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END))::int AS cents
         FROM settlement_ledger_entry_pages
        WHERE account_id = $1 AND order_id = ANY($2::text[]) AND kind IN ('refund', 'adjustment')
        GROUP BY order_id`,
      asked,
    ),
    // A shipment uses one label. While two are without a refund answer, one was given up and its postage may
    // still come back. A label whose refund was refused stays paid, and one the wallet was never charged for
    // has no price known here.
    db.query<{ order_id: string; cents: number | null }>(
      `SELECT order_id, CASE WHEN bool_and(settled) THEN sum(cents)::int END AS cents
         FROM (SELECT source.order_id, source.shipment_id,
                      bool_and(label.outcome = 'debit-posted') AND bool_or(label.refund_ledger_entry_id IS NULL)
                        AND count(*) FILTER (
                          WHERE label.refund_ledger_entry_id IS NULL AND label.refund_status IS NULL) <= 1 AS settled,
                      sum(label.postage_amount_cents) FILTER (WHERE label.refund_ledger_entry_id IS NULL) AS cents
                 FROM settlement_order_fulfillment_sources source
                 JOIN settlement_marketplace_label_postage label USING (shipment_id)
                WHERE source.seller_account_id = $1 AND source.order_id = ANY($2::text[])
                GROUP BY source.order_id, source.shipment_id) shipment
        GROUP BY order_id`,
      asked,
    ),
  ]);
  const refunded = new Map(refunds.rows.map((row) => [row.order_id, row.cents]));
  const paid = new Map(postage.rows.map((row) => [row.order_id, row.cents]));
  return new Map(input.orderIds.map((id) => [id, { refund: refunded.get(id) ?? 0, postage: paid.get(id) ?? null }]));
}
