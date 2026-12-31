import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type CheckoutPaymentSummaryRow = Readonly<{
  payment_id: string;
  amount: string;
  currency_code: string;
  /** The fee the payment stored, part of `amount`. Null for a payment mirrored before Checkout kept it. */
  marketplace_checkout_fee_amount: string | null;
  status: string;
}>;

export async function getCheckoutPaymentSummary(
  db: PgQueryable,
  paymentId: string,
  buyerAccountId: string,
): Promise<CheckoutPaymentSummaryRow | null> {
  const result = await db.query<CheckoutPaymentSummaryRow>(
    `SELECT payment_id,
            amount,
            currency_code,
            marketplace_checkout_fee_amount,
            status
       FROM checkout_payment_summary_pages
      WHERE payment_id = $1 AND buyer_account_id = $2`,
    [paymentId, buyerAccountId],
  );

  return result.rows[0] ?? null;
}
