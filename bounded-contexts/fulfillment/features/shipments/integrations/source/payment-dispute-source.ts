import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * The disputes of payments, as Fulfillment knows them. A shipment that has not left is held while one is open or was
 * lost (`read-model/payment-hold.ts`). An inquiry is the bank asking before it disputes, so `disputed_at` stays empty
 * until the first report of a dispute. A withdrawn dispute or a closed inquiry counts as won.
 */
export const fulfillmentPaymentDisputeSourceSchemaSql = `
CREATE TABLE IF NOT EXISTS fulfillment_payment_dispute_holds (
  provider_dispute_id text PRIMARY KEY,
  payment_id text NOT NULL,
  order_ids text[] NOT NULL,
  state text NOT NULL CHECK (state IN ('inquiry', 'open', 'won', 'lost')),
  amount numeric(12, 2) NOT NULL,
  disputed_at timestamptz NULL,
  reported_at timestamptz NOT NULL,
  ended_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS fulfillment_payment_dispute_holds_order_idx
  ON fulfillment_payment_dispute_holds USING gin (order_ids);
`;

type PaymentDisputedPayload = Readonly<{
  paymentId: string;
  orderIds: readonly string[];
  amount: string;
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

export function buildFulfillmentPaymentDisputeSourceProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return defineProjectorHandlers<{ "payments.payment-disputed": PaymentDisputedPayload }>({
    "payments.payment-disputed": async ({ data }, context) => {
      const state = disputeState(data);
      const ended = state === "won" || state === "lost";
      await resolveProjectionDb(context, db).query(
        `INSERT INTO fulfillment_payment_dispute_holds AS known (
           provider_dispute_id,
           payment_id,
           order_ids,
           state,
           amount,
           disputed_at,
           reported_at,
           ended_at
         ) VALUES ($1, $2, $3::text[], $4, $5::numeric, $6::timestamptz, $7::timestamptz, $8::timestamptz)
         ON CONFLICT (provider_dispute_id) DO UPDATE
         SET state = CASE WHEN ${newer} THEN EXCLUDED.state ELSE known.state END,
             amount = CASE WHEN ${newer} THEN EXCLUDED.amount ELSE known.amount END,
             disputed_at = LEAST(known.disputed_at, EXCLUDED.disputed_at),
             reported_at = GREATEST(known.reported_at, EXCLUDED.reported_at),
             ended_at = CASE
               WHEN NOT ${newer} OR EXCLUDED.state = known.state THEN known.ended_at
               ELSE EXCLUDED.ended_at
             END`,
        [
          data.providerDisputeId ?? `${data.paymentId}-dispute`,
          data.paymentId,
          [...new Set(data.orderIds)],
          state,
          data.amount,
          data.disputeMessage?.startsWith("warning_") ? null : data.disputedAt,
          data.disputedAt,
          ended ? data.disputedAt : null,
        ],
      );
    },
  });
}
