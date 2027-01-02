import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** The carrier usually reports a decision itself, so a refund is asked about only once it has been quiet for a while. */
const quietDays = 3;
const daysBetweenLooks = 1;
/** USPS decides within 30 days. A refund that takes longer needs a person. */
const attentionDays = 30;
const mostAskedEachPass = 20;
/** A provider that does not answer is left alone until the next pass. */
const mostFailuresEachPass = 3;

export type UndecidedLabelRefund = Readonly<{
  operation_id: string;
  subject_id: string;
  provider_name: string;
  provider_mode: string;
  provider_shipment_id: string;
  since: Date;
  overdue: boolean;
}>;

export type UndecidedLabelRefundProblem = Readonly<{
  operationId: string;
  shipmentId: string;
  since: string;
  problem: "undecided" | "no-refund-at-carrier" | "other-postage-account" | "not-applied" | "failed";
  detail?: string;
}>;

/** What one look at a refund came to. `waiting` names why, for a refund that is overdue. */
export type UndecidedLabelRefundOutcome =
  | Readonly<{ state: "settled" }>
  | Readonly<{ state: "waiting"; why: "undecided" | "no-refund-at-carrier" | "other-postage-account" }>
  | Readonly<{ state: "not-applied"; detail: string }>;

export type UndecidedLabelRefundResult = Readonly<{
  checked: number;
  settled: number;
  waiting: number;
  failed: number;
  problems: readonly UndecidedLabelRefundProblem[];
}>;

/**
 * Takes the next shipment label void the carrier accepted and has not decided. Its claim lasts a day,
 * so no worker asks about it again before then, whatever this look comes to. `updated_at` and the
 * lifecycle generation stay as they are: the carrier's own message matches the void by them. A void
 * from before voids named their tenant gets its shipment's. Without one a decision would not find
 * it, and would be lost once the shipment has another label.
 */
async function claimNextUndecidedLabelRefund(db: PgQueryable): Promise<UndecidedLabelRefund | null> {
  const result = await db.query<UndecidedLabelRefund>(
    `WITH next AS (
       SELECT due.operation_id, authority.tenant_id, authority.seller_account_id
       FROM fulfillment_postage_label_operations AS due
       LEFT JOIN fulfillment_shipment_tenant_resolutions AS authority
         ON authority.shipment_id = due.subject_id AND authority.status = 'resolved'
       WHERE due.status = 'effect-applied'
         AND due.subject_kind = 'shipment'
         AND due.operation_kind IN ('void-label', 'orphan-label-void')
         AND COALESCE(due.provider_result_json->>'refundStatus', 'submitted') = 'submitted'
         AND COALESCE(due.provider_shipment_id, due.request_json->>'providerShipmentId') IS NOT NULL
         AND COALESCE(due.completed_at, due.created_at) <= now() - make_interval(days => $2)
         AND (due.claim_expires_at IS NULL OR due.claim_expires_at <= now())
       ORDER BY due.created_at, due.operation_id
       LIMIT 1
       FOR UPDATE OF due SKIP LOCKED
     )
     UPDATE fulfillment_postage_label_operations AS operation
     SET claim_token = $1,
         claim_expires_at = now() + make_interval(days => $4),
         tenant_id = COALESCE(operation.tenant_id, next.tenant_id),
         seller_account_id = COALESCE(operation.seller_account_id, next.seller_account_id)
     FROM next
     WHERE operation.operation_id = next.operation_id
     RETURNING operation.operation_id, operation.subject_id, operation.provider_name, operation.provider_mode,
       COALESCE(operation.provider_shipment_id, operation.request_json->>'providerShipmentId') AS provider_shipment_id,
       COALESCE(operation.completed_at, operation.created_at) AS since,
       COALESCE(operation.completed_at, operation.created_at) <= now() - make_interval(days => $3) AS overdue`,
    [randomUUID(), quietDays, attentionDays, daysBetweenLooks],
  );
  return result.rows[0] ?? null;
}
/** Looks at the refunds the carrier has not decided, each at most once a day, and names the ones a person should see. */
export async function settleUndecidedLabelRefunds(
  db: PgQueryable,
  look: (refund: UndecidedLabelRefund) => Promise<UndecidedLabelRefundOutcome>,
): Promise<UndecidedLabelRefundResult> {
  const counts = { checked: 0, settled: 0, waiting: 0, failed: 0 };
  const problems: UndecidedLabelRefundProblem[] = [];
  while (counts.checked < mostAskedEachPass && counts.failed < mostFailuresEachPass) {
    const refund = await claimNextUndecidedLabelRefund(db);
    if (!refund) break;
    counts.checked += 1;
    const named = {
      operationId: refund.operation_id,
      shipmentId: refund.subject_id,
      since: new Date(refund.since).toISOString(),
    };
    try {
      const outcome = await look(refund);
      if (outcome.state === "settled") counts.settled += 1;
      else if (outcome.state === "waiting") {
        counts.waiting += 1;
        if (refund.overdue) problems.push({ ...named, problem: outcome.why });
      } else {
        counts.failed += 1;
        problems.push({ ...named, problem: "not-applied", detail: outcome.detail });
      }
    } catch (error) {
      counts.failed += 1;
      problems.push({ ...named, problem: "failed", detail: error instanceof Error ? error.name : "unknown" });
    }
  }
  return { ...counts, problems };
}
