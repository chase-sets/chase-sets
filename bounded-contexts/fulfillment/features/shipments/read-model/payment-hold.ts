import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PaymentHold } from "../domain/common";

/**
 * Whether a dispute of its payment holds an order: one is open, or was lost and none is open. An inquiry holds nothing,
 * because the bank has not taken the money. The pages and the refusals both ask here, so they can't disagree.
 */
const orderPaymentHoldSql = (orderId: string) => `(
    SELECT CASE WHEN bool_or(dispute.state = 'open') THEN 'open' WHEN bool_or(dispute.state = 'lost') THEN 'lost' END
    FROM fulfillment_payment_dispute_holds AS dispute
    WHERE dispute.order_ids @> ARRAY[${orderId}]
  )`;

/** The hold of a shipment page. A parcel that has left can't be held any more. */
export const shipmentPaymentHoldSql = `CASE
      WHEN page.dispatched_at IS NULL AND page.status NOT IN ('cancelled', 'delivered', 'returned')
      THEN ${orderPaymentHoldSql("page.order_id")}
    END`;

export async function readOrderPaymentHold(db: PgQueryable, orderId: string): Promise<PaymentHold | null> {
  const result = await db.query<{ payment_hold: PaymentHold | null }>(
    `SELECT ${orderPaymentHoldSql("$1::text")} AS payment_hold`,
    [orderId],
  );
  return result.rows[0]?.payment_hold ?? null;
}
