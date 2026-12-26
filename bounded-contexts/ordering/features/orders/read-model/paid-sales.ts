import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** One of a seller's paid orders. Money is in US cents. */
export type PaidSale = Readonly<{
  orderId: string;
  orderNumber: string;
  paidAt: string;
  quantity: number;
  /** The items and the shipping paid to the seller, without sales tax. */
  gross: number;
  /** The sales fee and the seller's part of Order Protection. The gross less these is the seller's payout. */
  fees: number;
}>;

type PaidSaleRow = {
  order_id: string;
  order_number: string;
  paid_at: Date;
  quantity: number;
  gross: number;
  fees: number;
};

/** The seller's orders paid in the last `days` days and not cancelled, newest first. */
export async function readPaidSales(
  db: PgQueryable,
  input: Readonly<{ sellerAccountId: string; days: number; limit: number }>,
): Promise<readonly PaidSale[]> {
  const { rows } = await db.query<PaidSaleRow>(
    `SELECT page.order_id, COALESCE(NULLIF(page.display_reference, ''), page.order_id) AS order_number,
            page.ready_for_fulfillment_at AS paid_at, sold.quantity,
            (100 * (page.seller_payout_amount + page.marketplace_sales_fee_amount
              + page.protection_allowance_amount))::int AS gross,
            (100 * (page.marketplace_sales_fee_amount + page.protection_allowance_amount))::int AS fees
       FROM ordering_order_pages page
       CROSS JOIN LATERAL (SELECT COALESCE(sum(line.quantity), 0)::int AS quantity
         FROM ordering_order_line_pages line WHERE line.order_id = page.order_id) sold
      WHERE page.seller_account_id = $1 AND page.status = 'ready-for-fulfillment'
        AND page.ready_for_fulfillment_at >= now() - make_interval(days => $2)
      ORDER BY page.ready_for_fulfillment_at DESC, page.order_id
      LIMIT $3`,
    [input.sellerAccountId, input.days, input.limit],
  );
  return rows.map((row) => ({
    orderId: row.order_id,
    orderNumber: row.order_number,
    paidAt: row.paid_at.toISOString(),
    quantity: row.quantity,
    gross: row.gross,
    fees: row.fees,
  }));
}
