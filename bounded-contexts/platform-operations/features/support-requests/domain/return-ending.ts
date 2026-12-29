import { normalizeFlowType, type SupportFlowType } from "./common";
import { getSupportFlowDefinition } from "./flow-catalog";
import type { RemedyExecution } from "./remedy";
import type { RemedyApprovalWorkflow } from "./remedy-approval";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why the item will not come back under a return the refund was waiting for. */
export type SupportReturnEndingReason = "label-failed" | "no-label" | "not-shipped" | "cancelled";

/** The one thing the buyer can still do, or wait for. */
export type SupportReturnEndingNextStep =
  | Readonly<{ kind: "wait-for-support" }>
  | Readonly<{ kind: "newer-request"; supportRequestId: string; displayReference: string }>
  | Readonly<{ kind: "report-again"; flowType: SupportFlowType; reportBy: string | null }>
  | Readonly<{ kind: "ask-support"; flowType: SupportFlowType }>;

export type SupportReturnEndingAction =
  | "finish-proposal"
  | "check-remedy"
  | "see-newer-request"
  | "propose-refund"
  | "none";

export type SupportReturnEnding = Readonly<{
  reason: SupportReturnEndingReason;
  shipByDeadlineAt: string;
  /** Null for the seller, who has nothing to do. */
  nextStep: SupportReturnEndingNextStep | null;
}>;

export type SupportOperationsReturnEnding = SupportReturnEnding &
  Readonly<{ supportAction: SupportReturnEndingAction }>;

type EndedReturnShipping = Readonly<{
  status: string;
  label_status: string;
  ship_by_deadline_at: string;
  order_delivered_at: string | null;
  newer_request: Readonly<{ support_request_id: string; display_reference: string }> | null;
}>;

export type SupportReturnEndingSource = Readonly<{
  flow_type: string;
  status: string;
  resolution: Readonly<{ refundAmount: string | null }> | null;
  return_refund_gate_status: string | null;
  remedy: RemedyExecution | null;
  remedy_approval: RemedyApprovalWorkflow | null;
  return_shipping?: EndedReturnShipping | null;
}>;

/** A proposed refund that support can still approve. */
export function remedyProposalPending(request: Pick<SupportReturnEndingSource, "remedy" | "remedy_approval">): boolean {
  return (
    !request.remedy &&
    ["reservation-pending", "approval-pending", "approved"].includes(request.remedy_approval?.status ?? "")
  );
}

/** Whether the refund still waits for the item to come back. */
function refundWaitsForReturn({ remedy, return_refund_gate_status }: SupportReturnEndingSource): boolean {
  if (return_refund_gate_status !== "awaiting-return-delivery") return false;
  if (!remedy) return true;
  return (
    remedy.status !== "completed" &&
    !remedy.refundReleasedAt &&
    remedy.returnDirective !== "no-return" &&
    !remedy.effects.some(
      ({ effect, status }) =>
        ["carrier-accepted", "return-delivered", "facility-intake"].includes(effect) &&
        ["satisfied", "waived"].includes(status),
    )
  );
}

function endingReason(shipping: EndedReturnShipping, now: string): SupportReturnEndingReason | null {
  const { status, label_status: label } = shipping;
  if (status === "cancelled") return "cancelled";
  if (status === "expired") return label === "ready" || label === "voided" ? "not-shipped" : "no-label";
  if (status === "requested" && label === "failed") return "label-failed";
  if (label === "voided" && (status === "requested" || status === "ready-to-ship")) {
    return Date.parse(shipping.ship_by_deadline_at) <= Date.parse(now) ? "not-shipped" : "cancelled";
  }
  return null;
}

function buyerNextStep(
  request: SupportReturnEndingSource,
  shipping: EndedReturnShipping,
  now: string,
): SupportReturnEndingNextStep {
  if (remedyProposalPending(request)) return { kind: "wait-for-support" };
  if (shipping.newer_request) {
    return {
      kind: "newer-request",
      supportRequestId: shipping.newer_request.support_request_id,
      displayReference: shipping.newer_request.display_reference,
    };
  }
  // The rule for opening a request: some problems can only be reported for a time after delivery.
  const flowType = normalizeFlowType(request.flow_type);
  const { openedBy, postDeliveryOpenWindowDays: days } = getSupportFlowDefinition(flowType);
  const reportBy =
    days === null || shipping.order_delivered_at === null
      ? null
      : new Date(Date.parse(shipping.order_delivered_at) + days * DAY_MS).toISOString();
  if (
    request.status === "closed" &&
    !request.remedy &&
    !request.remedy_approval &&
    openedBy.includes("buyer") &&
    (reportBy === null || Date.parse(now) <= Date.parse(reportBy))
  ) {
    return { kind: "report-again", flowType, reportBy };
  }
  return { kind: "ask-support", flowType: "refund-status" };
}

function supportAction(request: SupportReturnEndingSource): SupportReturnEndingAction {
  if (remedyProposalPending(request)) return "finish-proposal";
  if (request.remedy) return "check-remedy";
  // Before the newer request: a buyer who only asked about the refund can still get it from this case alone.
  if (request.status === "resolved" && !request.remedy_approval && request.resolution?.refundAmount) {
    return "propose-refund";
  }
  return request.return_shipping?.newer_request ? "see-newer-request" : "none";
}

/**
 * A return the refund was waiting for that ended without the item coming back, or null while the return can
 * still happen or the refund no longer waits for it. Without this the case reads as if a label were on its way.
 */
export function projectSupportReturnEnding(
  request: SupportReturnEndingSource,
  now: string,
): SupportOperationsReturnEnding | null {
  const shipping = request.return_shipping;
  if (!shipping || !refundWaitsForReturn(request)) return null;
  const reason = endingReason(shipping, now);
  return reason
    ? {
        reason,
        shipByDeadlineAt: shipping.ship_by_deadline_at,
        nextStep: buyerNextStep(request, shipping, now),
        supportAction: supportAction(request),
      }
    : null;
}
