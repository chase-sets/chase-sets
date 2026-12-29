import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type PaymentFraudSignal =
  | Readonly<{
      event_id: string;
      kind: "warning" | "review-opened" | "review-closed";
      payment_id: string;
      order_ids: readonly string[];
      received_at: string;
    }>
  /** An event that does not hold what a signal needs. Nothing it holds is passed on. */
  | Readonly<{ event_id: string; kind: "unreadable"; received_at: string | null }>;

const fraudSignalKinds: Readonly<Record<string, "warning" | "review-opened" | "review-closed">> = {
  "payments.payment-fraud-warning-received": "warning",
  "payments.payment-fraud-review-opened": "review-opened",
  "payments.payment-fraud-review-closed": "review-closed",
};

const isFilledText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

type FraudSignalRow = Readonly<{
  event_id: string;
  event_type: string;
  payment_id: unknown;
  order_ids: unknown;
  occurred_at: Date | string | number;
  place: string | number;
}>;

function toPaymentFraudSignal(row: FraudSignalRow): PaymentFraudSignal {
  const time = new Date(row.occurred_at).getTime();
  const received_at = Number.isNaN(time) ? null : new Date(time).toISOString();
  const kind = fraudSignalKinds[row.event_type];
  const { event_id, payment_id, order_ids } = row;
  return kind && received_at && isFilledText(payment_id) && Array.isArray(order_ids) && order_ids.every(isFilledText)
    ? { event_id, kind, payment_id, order_ids, received_at }
    : { event_id, kind: "unreadable", received_at };
}

/**
 * The processor's fraud signals for staff, newest first: early fraud warnings
 * and closed reviews recorded since `receivedAfter`, and reviews opened since
 * `openReviewAfter` that have not closed. Read from Payments' own events, so a
 * projection replay cannot repeat one. The processor's texts and references and
 * the buyer are left out.
 *
 * It reads at most the newest `perKind` events of each of the three types,
 * plus one that tells whether the reading stopped inside the asked time; then
 * `complete` is false. Each type has its own bound, so many warnings cannot
 * push out a review that is still open.
 */
export async function listPaymentFraudSignals(
  db: PgQueryable,
  params: Readonly<{ receivedAfter: string; openReviewAfter: string; perKind: number }>,
): Promise<Readonly<{ items: readonly PaymentFraudSignal[]; complete: boolean }>> {
  // Each type is written into its own part, so PostgreSQL knows that it is rare and reads it by the type index
  // instead of walking the whole store backwards.
  const newestOfEachKind = Object.keys(fraudSignalKinds)
    .map(
      (eventType) => `(
       SELECT event.*, row_number() OVER (ORDER BY event.global_position DESC) AS place
       FROM event_store_events AS event
       WHERE event.event_type = '${eventType}'
       ORDER BY event.global_position DESC
       LIMIT $3::integer + 1
     )`,
    )
    .join(" UNION ALL ");
  const result = await db.query<FraudSignalRow>(
    `SELECT
       signal.event_id,
       signal.event_type,
       signal.payload -> 'paymentId' AS payment_id,
       signal.payload -> 'orderIds' AS order_ids,
       signal.occurred_at,
       signal.place
     FROM (${newestOfEachKind}) AS signal
     WHERE (
         NOT isfinite(signal.occurred_at)
         OR signal.occurred_at >= CASE signal.event_type
           WHEN 'payments.payment-fraud-review-opened' THEN $2::timestamptz
           ELSE $1::timestamptz
         END
       )
       AND (
         signal.place > $3::integer
         OR signal.event_type <> 'payments.payment-fraud-review-opened'
         OR NOT EXISTS (
           SELECT 1
           FROM event_store_events AS closed
           WHERE closed.stream_id = signal.stream_id
             AND closed.stream_version > signal.stream_version
             AND closed.event_type = 'payments.payment-fraud-review-closed'
             AND closed.payload ->> 'providerReviewId' = signal.payload ->> 'providerReviewId'
         )
       )
     ORDER BY signal.global_position DESC`,
    [params.receivedAfter, params.openReviewAfter, params.perKind],
  );
  const read = result.rows.filter((row) => Number(row.place) <= params.perKind);
  return { items: read.map(toPaymentFraudSignal), complete: read.length === result.rows.length };
}
