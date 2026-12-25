import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const refundResolutionTypes = new Set(["full-refund", "partial-refund", "return-for-refund", "cancel-order"]);

export function createSettlementSupportHoldId(supportRequestId: string): string {
  return `hold_${supportRequestId.replace(/^sup_/, "")}`;
}

function fraudHoldSourceId(params: Readonly<{ sourceId: string; orderId: string; sellerAccountId: string }>) {
  const raw = `fraud_${params.sourceId}_${params.orderId}_${params.sellerAccountId}`;
  return raw.replaceAll(/[^a-zA-Z0-9_]+/g, "_").replaceAll(/^_+|_+$/g, "");
}

async function insertFraudHolds(
  db: PgQueryable,
  params: Readonly<{
    sourceId: string;
    orderIds: readonly string[];
    buyerAccountId: string;
    sellerPayouts: readonly Readonly<{ orderId: string; sellerAccountId: string }>[];
    flowType: string;
    status: string;
    openedAt: string;
    streamVersion: number;
  }>,
) {
  const orderIds = new Set(params.orderIds);
  const sellerPayouts = params.sellerPayouts.filter((payout) => orderIds.has(payout.orderId));

  for (const payout of sellerPayouts) {
    const sourceId = fraudHoldSourceId({
      sourceId: params.sourceId,
      orderId: payout.orderId,
      sellerAccountId: payout.sellerAccountId,
    });
    await db.query(
      `INSERT INTO settlement_support_holds (
         support_request_id,
         hold_id,
         order_id,
         buyer_account_id,
         seller_account_id,
         flow_type,
         status,
         resolution_type,
         active,
         opened_at,
         updated_at,
         released_at,
         release_reason,
         last_stream_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, TRUE, $8, $8, NULL, NULL, $9)
       ON CONFLICT (support_request_id) DO UPDATE
       SET hold_id = EXCLUDED.hold_id,
           order_id = EXCLUDED.order_id,
           buyer_account_id = EXCLUDED.buyer_account_id,
           seller_account_id = EXCLUDED.seller_account_id,
           flow_type = EXCLUDED.flow_type,
           status = EXCLUDED.status,
           active = TRUE,
           updated_at = EXCLUDED.updated_at,
           released_at = NULL,
           release_reason = NULL,
           last_stream_version = EXCLUDED.last_stream_version
       WHERE settlement_support_holds.last_stream_version < EXCLUDED.last_stream_version`,
      [
        sourceId,
        createSettlementSupportHoldId(sourceId),
        payout.orderId,
        params.buyerAccountId,
        payout.sellerAccountId,
        params.flowType,
        params.status,
        params.openedAt,
        params.streamVersion,
      ],
    );
  }
}

async function releaseFraudReviewHolds(
  db: PgQueryable,
  params: Readonly<{ providerReviewId: string; releasedAt: string; streamVersion: number }>,
) {
  const sourcePrefix = fraudHoldSourceId({ sourceId: params.providerReviewId, orderId: "", sellerAccountId: "" });
  await db.query(
    `UPDATE settlement_support_holds
     SET status = 'closed',
         active = FALSE,
         updated_at = $2,
         released_at = $2,
         release_reason = 'stripe-review-approved',
         last_stream_version = $3
     WHERE support_request_id LIKE $1
       AND flow_type = 'stripe-radar-review'
       AND last_stream_version < $3`,
    [`${sourcePrefix}%`, params.releasedAt, params.streamVersion],
  );
}

/** Replaying the closing fact restates its row, so a win recorded before wins had their own reason gets it. */
async function releaseChargebackHolds(
  db: PgQueryable,
  params: Readonly<{ providerDisputeId: string; releasedAt: string; streamVersion: number; releaseReason: string }>,
) {
  const sourcePrefix = fraudHoldSourceId({ sourceId: params.providerDisputeId, orderId: "", sellerAccountId: "" });
  await db.query(
    `UPDATE settlement_support_holds
     SET status = 'won',
         active = FALSE,
         updated_at = $2,
         released_at = $2,
         release_reason = $4,
         last_stream_version = $3
     WHERE support_request_id LIKE $1
       AND flow_type = 'stripe-chargeback'
       AND last_stream_version <= $3`,
    [`${sourcePrefix}%`, params.releasedAt, params.streamVersion, params.releaseReason],
  );
}

/**
 * A won dispute settles what an early fraud warning on the same sale feared, so
 * the two never hold it together, whichever arrives first. An order has one paid
 * payment, so its order and seller name the sale. Another dispute, or the same
 * one reopened, holds the sale by its own row.
 */
async function releaseWarningsOfWonDisputes(
  db: PgQueryable,
  params: Readonly<{ orderIds: readonly string[]; releasedAt: string }>,
) {
  for (const orderId of params.orderIds) {
    await db.query(
      `UPDATE settlement_support_holds AS warning
       SET status = 'won',
           active = FALSE,
           updated_at = $2,
           released_at = $2,
           release_reason = 'stripe-dispute-won'
       WHERE warning.order_id = $1
         AND warning.flow_type = 'stripe-early-fraud-warning'
         AND warning.active
         AND EXISTS (
           SELECT 1
           FROM settlement_support_holds AS dispute
           WHERE dispute.order_id = warning.order_id
             AND dispute.seller_account_id = warning.seller_account_id
             AND dispute.flow_type = 'stripe-chargeback'
             AND dispute.release_reason = 'stripe-dispute-won'
         )`,
      [orderId, params.releasedAt],
    );
  }
}

/** A refund's cost is in the wallet: as the seller's own debit, or as the coverage settled for a support request. */
async function recordRefundPosting(
  db: PgQueryable,
  params: Readonly<{ postingId: string; supportRequestId: string | null; postedAt: string }>,
) {
  await db.query(
    `INSERT INTO settlement_support_hold_refunds (posting_id, support_request_id, posted_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (posting_id) DO UPDATE
     SET support_request_id = EXCLUDED.support_request_id,
         posted_at = EXCLUDED.posted_at`,
    [params.postingId, params.supportRequestId, params.postedAt],
  );
}

/**
 * Releases the support holds of a request or an order whose refund is in the wallet,
 * with whatever part of the sale was not refunded. Runs after each fact that can
 * complete the pair, so their order does not matter. The refund ids are the ones
 * Payments derives (`refundIdForSupportRequest`, `refundIdForCancelledOrder`), and a
 * refund of the order made for any other reason releases nothing.
 */
async function releaseRefundedSupportHolds(
  db: PgQueryable,
  params: Readonly<{ supportRequestId: string | null; orderId: string | null }>,
) {
  await db.query(
    `UPDATE settlement_support_holds AS hold
     SET active = FALSE,
         updated_at = GREATEST(hold.updated_at, refund.posted_at),
         released_at = GREATEST(hold.updated_at, refund.posted_at),
         release_reason = CASE WHEN refund.support_request_id IS NULL THEN 'support-refund-posted' ELSE 'coverage-reconciled' END
     FROM settlement_support_hold_refunds AS refund
     WHERE (hold.support_request_id = $1 OR hold.order_id = $2)
       AND hold.active
       AND hold.resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order')
       AND refund.posted_at IS NOT NULL
       AND (
         refund.support_request_id = hold.support_request_id
         OR (
           refund.order_id = hold.order_id
           AND refund.refund_id IN (
             hold.refund_id,
             'rfd_support_' || regexp_replace(hold.support_request_id, '^sup_', ''),
             CASE WHEN hold.resolution_type = 'cancel-order' THEN 'rfd_cancelled_' || regexp_replace(hold.order_id, '^ord_', '') END
           )
         )
       )`,
    [params.supportRequestId, params.orderId],
  );
}

export function buildSettlementSupportHoldProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "support.support-request.opened": async (event) => {
      const data = event.data as {
        supportRequestId: string;
        orderId: string;
        buyerAccountId: string;
        sellerAccountId: string;
        flowType: string;
        status: string;
        openedAt: string;
      };

      await db.query(
        `INSERT INTO settlement_support_holds (
           support_request_id,
           hold_id,
           order_id,
           buyer_account_id,
           seller_account_id,
           flow_type,
           status,
           resolution_type,
           active,
           opened_at,
           updated_at,
           released_at,
           release_reason,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, TRUE, $8, $8, NULL, NULL, $9)
         ON CONFLICT (support_request_id) DO UPDATE
         SET hold_id = EXCLUDED.hold_id,
             order_id = EXCLUDED.order_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             flow_type = EXCLUDED.flow_type,
             status = EXCLUDED.status,
             active = TRUE,
             updated_at = EXCLUDED.updated_at,
             released_at = NULL,
             release_reason = NULL,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE settlement_support_holds.last_stream_version < EXCLUDED.last_stream_version`,
        [
          data.supportRequestId,
          createSettlementSupportHoldId(data.supportRequestId),
          data.orderId,
          data.buyerAccountId,
          data.sellerAccountId,
          data.flowType,
          data.status,
          data.openedAt,
          event.streamVersion,
        ],
      );
    },
    "support.support-request.escalated": async (event) => {
      const data = event.data as {
        supportRequestId: string;
        escalatedAt: string;
      };

      await db.query(
        `UPDATE settlement_support_holds
         SET status = 'ready-for-support',
             updated_at = $2,
             last_stream_version = $3
         WHERE support_request_id = $1
           AND last_stream_version < $3`,
        [data.supportRequestId, data.escalatedAt, event.streamVersion],
      );
    },
    "support.support-request.resolved": async (event) => {
      const data = event.data as {
        supportRequestId: string;
        resolution: {
          resolutionType: string;
          resolvedAt: string;
        };
      };
      const keepHold = refundResolutionTypes.has(data.resolution.resolutionType);

      await db.query(
        `UPDATE settlement_support_holds
         SET status = 'resolved',
             resolution_type = $2,
             active = $3,
             updated_at = $4,
             released_at = CASE WHEN $3 THEN released_at ELSE $4 END,
             release_reason = CASE WHEN $3 THEN release_reason ELSE 'support-resolved' END,
             last_stream_version = $5
         WHERE support_request_id = $1
           AND last_stream_version < $5`,
        [
          data.supportRequestId,
          data.resolution.resolutionType,
          keepHold,
          data.resolution.resolvedAt,
          event.streamVersion,
        ],
      );
      if (keepHold) await releaseRefundedSupportHolds(db, { supportRequestId: data.supportRequestId, orderId: null });
    },
    "support.support-request.closed": async (event) => {
      const data = event.data as {
        supportRequestId: string;
        closedAt: string;
      };

      await db.query(
        `UPDATE settlement_support_holds
         SET status = 'closed',
             active = CASE
               WHEN resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order') THEN active
               ELSE FALSE
             END,
             updated_at = $2,
             released_at = CASE
               WHEN resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order') THEN released_at
               ELSE $2
             END,
             release_reason = CASE
               WHEN resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order') THEN release_reason
               ELSE 'support-closed'
             END,
             last_stream_version = $3
         WHERE support_request_id = $1
           AND last_stream_version < $3`,
        [data.supportRequestId, data.closedAt, event.streamVersion],
      );
    },
    "support.support-request.cancelled": async (event) => {
      const data = event.data as {
        supportRequestId: string;
        cancelledAt: string;
      };

      await db.query(
        `UPDATE settlement_support_holds
         SET status = 'cancelled',
             active = FALSE,
             updated_at = $2,
             released_at = $2,
             release_reason = 'support-cancelled',
             last_stream_version = $3
         WHERE support_request_id = $1
           AND last_stream_version < $3`,
        [data.supportRequestId, data.cancelledAt, event.streamVersion],
      );
    },
    "settlement.wallet.ledger-entry-posted": async (event) => {
      const data = event.data as {
        ledgerEntryId: string;
        kind: string;
        direction: string;
        orderId?: string | null;
        postedAt: string;
      };
      if (data.kind !== "refund" || data.direction !== "debit") return;

      await recordRefundPosting(db, {
        postingId: data.ledgerEntryId,
        supportRequestId: null,
        postedAt: data.postedAt,
      });
      await releaseRefundedSupportHolds(db, { supportRequestId: null, orderId: data.orderId ?? null });
    },
    "payments.payment-fraud-warning-received": async (event) => {
      const data = event.data as {
        orderIds: string[];
        buyerAccountId: string;
        sellerPayouts: readonly Readonly<{ orderId: string; sellerAccountId: string }>[];
        earlyFraudWarningId: string;
        receivedAt: string;
      };
      await insertFraudHolds(db, {
        sourceId: data.earlyFraudWarningId,
        orderIds: data.orderIds,
        buyerAccountId: data.buyerAccountId,
        sellerPayouts: data.sellerPayouts,
        flowType: "stripe-early-fraud-warning",
        status: "opened",
        openedAt: data.receivedAt,
        streamVersion: event.streamVersion,
      });
      await releaseWarningsOfWonDisputes(db, { orderIds: data.orderIds, releasedAt: data.receivedAt });
    },
    "payments.payment-fraud-review-opened": async (event) => {
      const data = event.data as {
        orderIds: string[];
        buyerAccountId: string;
        sellerPayouts: readonly Readonly<{ orderId: string; sellerAccountId: string }>[];
        providerReviewId: string;
        openedAt: string;
      };
      await insertFraudHolds(db, {
        sourceId: data.providerReviewId,
        orderIds: data.orderIds,
        buyerAccountId: data.buyerAccountId,
        sellerPayouts: data.sellerPayouts,
        flowType: "stripe-radar-review",
        status: "opened",
        openedAt: data.openedAt,
        streamVersion: event.streamVersion,
      });
    },
    "payments.payment-fraud-review-closed": async (event) => {
      const data = event.data as {
        providerReviewId: string;
        outcome: string | null;
        closedAt: string;
      };
      if (data.outcome === "approved") {
        await releaseFraudReviewHolds(db, {
          providerReviewId: data.providerReviewId,
          releasedAt: data.closedAt,
          streamVersion: event.streamVersion,
        });
      }
    },
    "payments.payment-disputed": async (event) => {
      const data = event.data as {
        orderIds: string[];
        buyerAccountId: string;
        sellerPayouts: readonly Readonly<{ orderId: string; sellerAccountId: string }>[];
        paymentId?: string | null;
        providerDisputeId?: string | null;
        disputeLifecycleState: string;
        disputeMessage?: string | null;
        disputedAt: string;
      };
      const providerDisputeId = data.providerDisputeId ?? data.paymentId ?? event.id;
      await insertFraudHolds(db, {
        sourceId: providerDisputeId,
        orderIds: data.orderIds,
        buyerAccountId: data.buyerAccountId,
        sellerPayouts: data.sellerPayouts,
        flowType: "stripe-chargeback",
        status: data.disputeLifecycleState,
        openedAt: data.disputedAt,
        streamVersion: event.streamVersion,
      });
      if (data.disputeLifecycleState !== "won") return;

      // An inquiry that closed without a chargeback reads as won too, but nothing was
      // decided in the seller's favor, so a fraud warning keeps its own hold.
      await releaseChargebackHolds(db, {
        providerDisputeId,
        releasedAt: data.disputedAt,
        streamVersion: event.streamVersion,
        releaseReason: data.disputeMessage === "won" ? "stripe-dispute-won" : "stripe-inquiry-closed",
      });
      await releaseWarningsOfWonDisputes(db, { orderIds: data.orderIds, releasedAt: data.disputedAt });
    },
    ...defineProjectorHandlers<
      Pick<
        ChaseSetsEventPayloads,
        | "support.support-request.refund-released.v1"
        | "settlement.protection-coverage.settled.v1"
        | "payments.payment-refunded"
      >
    >({
      "support.support-request.refund-released.v1": async (event) => {
        // A remedy the seller pays for alone settles no coverage, so its hold waits for
        // the refund Payments derives from the remedy (`refundIdForRemedy`).
        const { data } = event;
        if (data.coverageId) return;

        await db.query(
          `UPDATE settlement_support_holds
           SET refund_id = $2
           WHERE support_request_id = $1`,
          [data.supportRequestId, `rfd_${data.remedyId.replace(/^rmd_/, "")}`],
        );
        await releaseRefundedSupportHolds(db, { supportRequestId: data.supportRequestId, orderId: null });
      },
      "settlement.protection-coverage.settled.v1": async (event) => {
        // The correlated support hold releases only after Settlement's own allocation
        // reconciliation is durable: the ProtectionCoverage aggregate emits this fact
        // after the seller and platform postings are committed (ADR 0022), never
        // merely because Payments reported a refund.
        const { data } = event;

        await recordRefundPosting(db, {
          postingId: data.coverageId,
          supportRequestId: data.supportRequestId,
          postedAt: data.occurredAt,
        });
        await releaseRefundedSupportHolds(db, { supportRequestId: data.supportRequestId, orderId: null });
      },
      "payments.payment-refunded": async (event) => {
        // The wallet's refund debit does not name its refund, so keep which refund each
        // of its possible debits belongs to. A refund made outside the platform has no
        // id and so releases nothing.
        const { data } = event;
        if (!data.refundId) return;

        for (const orderId of data.orderIds) {
          await db.query(
            `INSERT INTO settlement_support_hold_refunds (posting_id, order_id, refund_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (posting_id) DO UPDATE
             SET order_id = EXCLUDED.order_id,
                 refund_id = EXCLUDED.refund_id`,
            [`led_refund_${data.paymentId}_${orderId}_${event.streamVersion}`, orderId, data.refundId],
          );
          await releaseRefundedSupportHolds(db, { supportRequestId: null, orderId });
        }
      },
    }),
  };
}
