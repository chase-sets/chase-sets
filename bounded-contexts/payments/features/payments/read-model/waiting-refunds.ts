import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** How long the longest-waiting refund has waited, in seconds, and zero where none does. */
export type WaitingRefundAges = Readonly<{
  /** Reserved or resumed here, and no try to ask the payment processor for it has ended since. */
  reservedSeconds: number;
  /** At least one try ended without the processor confirming it. Counted from its reservation. A resumed
   * refund keeps its old failure, so it counts here from the first new claim on. */
  askedSeconds: number;
}>;

/**
 * Reads the refunds that wait to be made. A pass claims many operations before it sends the first, so a claim
 * alone does not say that one was sent: only a try that ended leaves its failure there. Until then the
 * operation's `updated_at` is when it was reserved, or resumed by an operator. A parked refund has ended its
 * operation and is not among these, and neither are the refunds made because of a fraud warning.
 */
export async function readWaitingRefundAges(db: PgQueryable): Promise<WaitingRefundAges> {
  const result = await db.query<Readonly<{ reserved: number; asked: number }>>(
    `SELECT
       COALESCE(MAX(waited) FILTER (WHERE NOT asked), 0)::double precision AS reserved,
       COALESCE(MAX(waited) FILTER (WHERE asked), 0)::double precision AS asked
     FROM (
       SELECT GREATEST(EXTRACT(EPOCH FROM now() - CASE
                WHEN tried.asked THEN operation.created_at ELSE operation.updated_at
              END), 0) AS waited,
              tried.asked
       FROM payments_provider_operations AS operation
       CROSS JOIN LATERAL (
         SELECT EXISTS (
           SELECT 1 FROM payments_work_claims AS claim
           WHERE claim.work_kind = 'payment-webhook-effect'
             AND claim.entity_id = operation.operation_key
             AND claim.attempts > 0
             AND claim.last_error IS NOT NULL
         ) AS asked
       ) AS tried
       WHERE operation.status = 'pending'
         AND operation.operation_kind = 'refund-effect'
     ) AS waiting`,
  );
  const row = result.rows[0];
  return { reservedSeconds: Number(row?.reserved ?? 0), askedSeconds: Number(row?.asked ?? 0) };
}
