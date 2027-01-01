import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** How long the longest-waiting refund has waited, in seconds, and zero where none does. */
export type WaitingRefundAges = Readonly<{
  /** Reserved here, and the payment processor was never asked for it. */
  reservedSeconds: number;
  /** The processor was asked at least once and has not confirmed it. */
  askedSeconds: number;
}>;

/**
 * Reads the refunds that wait to be made. A submission claims its operation first and counts the attempt
 * there, and a claim that is handed back unused takes the count back. A parked refund has ended its
 * operation and is not among these.
 */
export async function readWaitingRefundAges(db: PgQueryable): Promise<WaitingRefundAges> {
  const result = await db.query<Readonly<{ reserved: number; asked: number }>>(
    `SELECT
       COALESCE(MAX(waited) FILTER (WHERE NOT asked), 0)::double precision AS reserved,
       COALESCE(MAX(waited) FILTER (WHERE asked), 0)::double precision AS asked
     FROM (
       SELECT GREATEST(EXTRACT(EPOCH FROM now() - operation.created_at), 0) AS waited,
              EXISTS (
                SELECT 1 FROM payments_work_claims AS claim
                WHERE claim.work_kind = 'payment-webhook-effect'
                  AND claim.entity_id = operation.operation_key
                  AND claim.attempts > 0
              ) AS asked
       FROM payments_provider_operations AS operation
       WHERE operation.status = 'pending'
         AND operation.operation_kind = 'refund-effect'
     ) AS waiting`,
  );
  const row = result.rows[0];
  return { reservedSeconds: Number(row?.reserved ?? 0), askedSeconds: Number(row?.asked ?? 0) };
}
