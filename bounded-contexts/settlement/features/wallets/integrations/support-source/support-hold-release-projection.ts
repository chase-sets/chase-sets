import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { SupportHoldOperatorReleaseRecordedPayload } from "../../domain/support-hold-operator-release";

const refundResolutionTypes = new Set(["full-refund", "partial-refund", "return-for-refund", "cancel-order"]);

type SalePayouts = readonly Readonly<{ orderId: string; sellerAccountId: string }>[];

type HoldReleasePayloads = Pick<
  ChaseSetsEventPayloads,
  | "payments.payment-refunded"
  | "support.support-request.resolved"
  | "support.support-request.refund-released.v1"
  | "settlement.protection-coverage.settled.v1"
> &
  Readonly<{
    "payments.payment-fraud-warning-received": Readonly<{
      orderIds: readonly string[];
      sellerPayouts: SalePayouts;
      earlyFraudWarningId: string;
    }>;
    "payments.payment-disputed": Readonly<{
      orderIds: readonly string[];
      sellerPayouts: SalePayouts;
      disputeLifecycleState: string;
      disputeMessage: string | null;
      disputedAt: string;
    }>;
    "settlement.support-hold-operator-release.recorded": SupportHoldOperatorReleaseRecordedPayload;
    "settlement.wallet.ledger-entry-posted": Readonly<{
      ledgerEntryId: string;
      kind: string;
      direction: string;
      orderId: string | null;
      postedAt: string;
    }>;
  }>;

/** The key the support hold projection gives a warning's hold on one seller's order. */
function warningHoldKey(warningId: string, sale: SalePayouts[number]) {
  return `fraud_${warningId}_${sale.orderId}_${sale.sellerAccountId}`
    .replaceAll(/[^a-zA-Z0-9_]+/g, "_")
    .replaceAll(/^_+|_+$/g, "");
}

const wonDispute = (sellerAccountId: string) => `dispute-won:${sellerAccountId}`;
const settledCoverage = (supportRequestId: string) => `coverage-settled:${supportRequestId}`;

function salesOf(data: Readonly<{ orderIds: readonly string[]; sellerPayouts: SalePayouts }>) {
  return data.sellerPayouts.filter((payout) => data.orderIds.includes(payout.orderId));
}

/** Names something that ends a hold once it happens. */
async function awaitRelease(db: PgQueryable, supportRequestId: string, orderId: string, awaits: string) {
  await db.query(
    `INSERT INTO settlement_support_hold_release_waits (support_request_id, order_id, awaits)
     VALUES ($1, $2, $3)
     ON CONFLICT (support_request_id, awaits) DO NOTHING`,
    [supportRequestId, orderId, awaits],
  );
}

/**
 * Records something that can end a hold. A refund's debit is two facts, which
 * refund it is and that it is in the wallet, and it counts once both are known.
 */
async function recordReleaseFact(
  db: PgQueryable,
  fact: Readonly<{
    factId: string;
    orderId: string | null;
    ends: string | null;
    releaseReason: string;
    occurredAt: string | null;
  }>,
) {
  await db.query(
    `INSERT INTO settlement_support_hold_release_facts AS fact (fact_id, order_id, ends, release_reason, occurred_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (fact_id) DO UPDATE
     SET order_id = COALESCE(fact.order_id, EXCLUDED.order_id),
         ends = COALESCE(fact.ends, EXCLUDED.ends),
         occurred_at = COALESCE(fact.occurred_at, EXCLUDED.occurred_at)`,
    [fact.factId, fact.orderId, fact.ends, fact.releaseReason, fact.occurredAt],
  );
}

/**
 * Releases every hold whose awaited fact has happened. It runs after each fact
 * that can complete the pair, so their order does not matter, and a release is
 * never taken back: a later reason to hold the sale places a hold of its own.
 */
async function releaseHolds(
  db: PgQueryable,
  params: Readonly<{ supportRequestId: string | null; factId: string | null }>,
) {
  await db.query(
    `INSERT INTO settlement_support_hold_releases (support_request_id, release_reason, released_at)
     SELECT hold.support_request_id, fact.release_reason, fact.occurred_at
     FROM settlement_support_hold_release_waits AS hold
     JOIN settlement_support_hold_release_facts AS fact
       ON fact.ends = hold.awaits
       AND (fact.order_id = hold.order_id OR fact.order_id IS NULL)
     WHERE (hold.support_request_id = $1 OR fact.fact_id = $2)
       AND fact.occurred_at IS NOT NULL
     ORDER BY fact.occurred_at, fact.fact_id
     ON CONFLICT (support_request_id) DO NOTHING`,
    [params.supportRequestId, params.factId],
  );
}

/**
 * Decides when a hold on a seller's funds ends for a reason the hold's own facts
 * do not give: a warning whose dispute the seller won, and a support request
 * whose refund is in the wallet. It also keeps what an operator released, which ends
 * only the version of the hold they saw. It writes only its own tables. The support hold
 * projection keeps placing holds without knowing of releases, so a worker of an
 * earlier release can take that projection back at any time.
 */
export function buildSettlementSupportHoldReleaseProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return defineProjectorHandlers<HoldReleasePayloads>({
    "payments.payment-fraud-warning-received": async ({ data }) => {
      for (const sale of salesOf(data)) {
        const supportRequestId = warningHoldKey(data.earlyFraudWarningId, sale);
        await awaitRelease(db, supportRequestId, sale.orderId, wonDispute(sale.sellerAccountId));
        await releaseHolds(db, { supportRequestId, factId: null });
      }
    },
    "payments.payment-disputed": async ({ data }) => {
      // An inquiry that closed without a chargeback reads as won too, but nothing was
      // decided in the seller's favor. A dispute that reopens holds the sale by its own row.
      if (data.disputeLifecycleState !== "won" || data.disputeMessage !== "won") return;

      for (const sale of salesOf(data)) {
        const factId = `dispute-won:${sale.orderId}:${sale.sellerAccountId}`;
        await recordReleaseFact(db, {
          factId,
          orderId: sale.orderId,
          ends: wonDispute(sale.sellerAccountId),
          releaseReason: "stripe-dispute-won",
          occurredAt: data.disputedAt,
        });
        await releaseHolds(db, { supportRequestId: null, factId });
      }
    },
    "support.support-request.resolved": async ({ data }) => {
      const { supportRequestId, orderId } = data;
      const { resolutionType } = data.resolution;
      if (!refundResolutionTypes.has(resolutionType)) return;

      // The refund ids Payments derives (`refundIdForSupportRequest`, `refundIdForCancelledOrder`).
      // A refund of the order made for any other reason ends nothing.
      await awaitRelease(db, supportRequestId, orderId, `rfd_support_${supportRequestId.replace(/^sup_/, "")}`);
      if (resolutionType === "cancel-order")
        await awaitRelease(db, supportRequestId, orderId, `rfd_cancelled_${orderId.replace(/^ord_/, "")}`);
      await awaitRelease(db, supportRequestId, orderId, settledCoverage(supportRequestId));
      await releaseHolds(db, { supportRequestId, factId: null });
    },
    "support.support-request.refund-released.v1": async ({ data }) => {
      // A remedy the seller pays for alone settles no coverage, so its hold waits for
      // the refund Payments derives from the remedy (`refundIdForRemedy`). The request
      // was resolved before it, which is where its order is known from.
      if (data.coverageId) return;

      await db.query(
        `INSERT INTO settlement_support_hold_release_waits (support_request_id, order_id, awaits)
         SELECT DISTINCT support_request_id, order_id, $2
         FROM settlement_support_hold_release_waits
         WHERE support_request_id = $1
         ON CONFLICT (support_request_id, awaits) DO NOTHING`,
        [data.supportRequestId, `rfd_${data.remedyId.replace(/^rmd_/, "")}`],
      );
      await releaseHolds(db, { supportRequestId: data.supportRequestId, factId: null });
    },
    "settlement.protection-coverage.settled.v1": async ({ data }) => {
      // Settlement emits this only after the seller and platform postings are
      // committed (ADR 0022), never merely because Payments reported a refund.
      await recordReleaseFact(db, {
        factId: data.coverageId,
        orderId: null,
        ends: settledCoverage(data.supportRequestId),
        releaseReason: "coverage-reconciled",
        occurredAt: data.occurredAt,
      });
      await releaseHolds(db, { supportRequestId: null, factId: data.coverageId });
    },
    "payments.payment-refunded": async (event) => {
      // The wallet's refund debit does not name its refund, so keep which refund each
      // of its possible debits belongs to. A refund made outside the platform has no
      // id and so ends nothing.
      const { data } = event;
      if (!data.refundId) return;

      for (const orderId of data.orderIds) {
        const factId = `led_refund_${data.paymentId}_${orderId}_${event.streamVersion}`;
        await recordReleaseFact(db, {
          factId,
          orderId,
          ends: data.refundId,
          releaseReason: "support-refund-posted",
          occurredAt: null,
        });
        await releaseHolds(db, { supportRequestId: null, factId });
      }
    },
    "settlement.support-hold-operator-release.recorded": async ({ data }) => {
      // Kept by the hold's version, so a dispute that reopens or moves on holds the sale again.
      await db.query(
        `INSERT INTO settlement_support_hold_operator_releases
           (support_request_id, hold_stream_version, release_reason, released_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (support_request_id, hold_stream_version) DO NOTHING`,
        [data.supportRequestId, data.holdVersion, data.reason, data.releasedAt],
      );
    },
    "settlement.wallet.ledger-entry-posted": async ({ data }) => {
      if (data.kind !== "refund" || data.direction !== "debit") return;

      await recordReleaseFact(db, {
        factId: data.ledgerEntryId,
        orderId: data.orderId,
        ends: null,
        releaseReason: "support-refund-posted",
        occurredAt: data.postedAt,
      });
      await releaseHolds(db, { supportRequestId: null, factId: data.ledgerEntryId });
    },
  });
}
