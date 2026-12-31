import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * What each dispute of an order's payment was last reported as. An inquiry is the bank asking before it disputes: the
 * order can still ship. A withdrawn dispute or a closed inquiry counts as won.
 */
export const orderingPaymentDisputeSchemaSql = `CREATE TABLE IF NOT EXISTS ordering_order_payment_disputes (
  order_id text NOT NULL,
  provider_dispute_id text NOT NULL,
  payment_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('inquiry', 'open', 'won', 'lost')),
  opened_at timestamptz NOT NULL,
  reported_at timestamptz NOT NULL,
  ended_at timestamptz NULL,
  PRIMARY KEY (order_id, provider_dispute_id)
);`;

type PaymentDisputedPayload = Readonly<{
  paymentId: string;
  orderIds: readonly string[];
  providerDisputeId?: string | null;
  disputeMessage?: string | null;
  disputeLifecycleState?: string | null;
  disputedAt: string;
}>;

function disputeState(data: PaymentDisputedPayload): "inquiry" | "open" | "won" | "lost" {
  const state = data.disputeLifecycleState ?? data.disputeMessage;
  if (state === "won" || state === "warning_closed") return "won";
  if (state === "lost") return "lost";
  return data.disputeMessage?.startsWith("warning_") ? "inquiry" : "open";
}

/**
 * Reports of a dispute can arrive out of order. The newest one counts. Of two with the same time the outcome counts,
 * and then the dispute before its inquiry.
 */
const newer = `(EXCLUDED.reported_at > known.reported_at
  OR (EXCLUDED.reported_at = known.reported_at AND (
    known.state = 'inquiry'
    OR EXCLUDED.state IN ('won', 'lost')
    OR (known.state = 'open' AND EXCLUDED.state = 'open')
  )))`;

export function buildOrderingPaymentDisputeProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return defineProjectorHandlers<{ "payments.payment-disputed": PaymentDisputedPayload }>({
    "payments.payment-disputed": async ({ data }, context) => {
      const state = disputeState(data);
      await resolveProjectionDb(context, db).query(
        `INSERT INTO ordering_order_payment_disputes AS known (
           order_id,
           provider_dispute_id,
           payment_id,
           state,
           opened_at,
           reported_at,
           ended_at
         )
         SELECT order_id, $2, $3, $4, $5::timestamptz, $5::timestamptz, CASE WHEN $4 IN ('won', 'lost') THEN $5::timestamptz END
         FROM unnest($1::text[]) AS order_id
         ON CONFLICT (order_id, provider_dispute_id) DO UPDATE
         SET state = CASE WHEN ${newer} THEN EXCLUDED.state ELSE known.state END,
             opened_at = LEAST(known.opened_at, EXCLUDED.opened_at),
             reported_at = GREATEST(known.reported_at, EXCLUDED.reported_at),
             ended_at = CASE
               WHEN NOT ${newer} OR EXCLUDED.state = known.state THEN known.ended_at
               ELSE EXCLUDED.ended_at
             END`,
        [
          [...new Set(data.orderIds)],
          data.providerDisputeId ?? `${data.paymentId}-dispute`,
          data.paymentId,
          state,
          data.disputedAt,
        ],
      );
    },
  });
}
