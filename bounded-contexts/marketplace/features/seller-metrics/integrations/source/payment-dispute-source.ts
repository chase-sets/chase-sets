import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { refreshSellerBehavioralMetrics } from "../../read-model/projection";

/**
 * The disputes of payments, for the time an unshipped order was held by one: its seller could not ship then. An inquiry
 * is the bank asking before it disputes and holds nothing, so `disputed_at` stays empty until the first report of a
 * dispute. A withdrawn dispute or a closed inquiry counts as won.
 */
export const marketplaceSellerMetricsPaymentDisputeSchemaSql = `
CREATE TABLE IF NOT EXISTS marketplace_seller_metrics_payment_disputes (
  order_id text NOT NULL,
  provider_dispute_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('inquiry', 'open', 'won', 'lost')),
  disputed_at timestamptz NULL,
  reported_at timestamptz NOT NULL,
  ended_at timestamptz NULL,
  PRIMARY KEY (order_id, provider_dispute_id)
);
`;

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

export function buildSellerMetricsPaymentDisputeProjectionHandlers(
  fallbackDb: PgQueryable,
  options: Readonly<{ resolvePolicy?: PolicyRuntime["resolvePolicy"] }> = {},
): ProjectorHandlerMap {
  return defineProjectorHandlers<{ "payments.payment-disputed": PaymentDisputedPayload }>({
    "payments.payment-disputed": async ({ data }, context) => {
      const db = resolveProjectionDb(context, fallbackDb);
      const state = disputeState(data);
      const orderIds = [...new Set(data.orderIds)];
      await db.query(
        `INSERT INTO marketplace_seller_metrics_payment_disputes AS known (
           order_id,
           provider_dispute_id,
           state,
           disputed_at,
           reported_at,
           ended_at
         )
         SELECT order_id, $2, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz
         FROM unnest($1::text[]) AS order_id
         ON CONFLICT (order_id, provider_dispute_id) DO UPDATE
         SET state = CASE WHEN ${newer} THEN EXCLUDED.state ELSE known.state END,
             disputed_at = LEAST(known.disputed_at, EXCLUDED.disputed_at),
             reported_at = GREATEST(known.reported_at, EXCLUDED.reported_at),
             ended_at = CASE
               WHEN NOT ${newer} OR EXCLUDED.state = known.state THEN known.ended_at
               ELSE EXCLUDED.ended_at
             END`,
        [
          orderIds,
          data.providerDisputeId ?? `${data.paymentId}-dispute`,
          state,
          data.disputeMessage?.startsWith("warning_") ? null : data.disputedAt,
          data.disputedAt,
          state === "won" || state === "lost" ? data.disputedAt : null,
        ],
      );

      // A report can come after the parcel left or the seller cancelled. The window never moves back for an old report.
      const sellers = await db.query<{ seller_account_id: string; now: string }>(
        `SELECT source.seller_account_id,
                to_char(GREATEST($2::timestamptz, MAX(summary.computed_at)) AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now
         FROM marketplace_seller_metrics_order_sources AS source
         JOIN marketplace_seller_metrics_summary_pages AS summary USING (seller_account_id)
         WHERE source.order_id = ANY($1)
         GROUP BY source.seller_account_id
         ORDER BY source.seller_account_id`,
        [orderIds, data.disputedAt],
      );
      for (const seller of sellers.rows) {
        await refreshSellerBehavioralMetrics(db, seller.seller_account_id, seller.now, options.resolvePolicy);
      }
    },
  });
}
