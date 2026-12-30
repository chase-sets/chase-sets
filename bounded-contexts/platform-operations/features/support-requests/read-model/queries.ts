import { escapeLikePattern, type PgQueryable } from "@chase-sets/event-core-postgres";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import type {
  SupportChecklistItem,
  SupportEvidence,
  SupportOffer,
  SupportResolution,
  SupportResponse,
} from "../domain/common";
import { normalizeFlowType } from "../domain/common";
import {
  getSupportResponsibilityReasonDefinitions,
  normalizeSupportResolutionForReplay,
  type SupportResponsibilityReasonDefinition,
} from "../domain/responsibility";
import { fullSupportRefundAmount, type SupportOrderRefundBasis } from "../domain/order-refund";
import type { RemedyCasePresentation, RemedyExecution } from "../domain/remedy";
import { remedyApprovalExpired, type RemedyApprovalWorkflow } from "../domain/remedy-approval";
import { projectSupportReturnEnding, type SupportOperationsReturnEnding } from "../domain/return-ending";
import {
  supportRequestDetailForParty,
  supportRequestForParty,
  type SupportParty,
  type SupportRequestPartyDetailRow,
  type SupportRequestPartyRow,
} from "./party-request";
import { sellerResponseDueSql, sellerResponseStartSql } from "./seller-response-clock";
import type { SupportSweepPosition, SupportSweepRow } from "./sweep-position";

export type CustomerSupportRequestListRow = SupportRequestPartyRow & Readonly<{ nextDeadline: string | null }>;

function customerListRow(
  row: SupportRequestListRow,
  role: SupportParty,
  now = new Date().toISOString(),
): CustomerSupportRequestListRow {
  return {
    ...supportRequestForParty(row, role, now),
    nextDeadline: row.seller_response_due_at ?? row.support_review_due_at ?? row.seller_condition_attestation_due_at,
  };
}

export type SupportRequestListRow = Readonly<{
  support_request_id: string;
  display_reference: string;
  order_id: string;
  buyer_account_id: string;
  seller_account_id: string;
  flow_type: string;
  status: string;
  priority: string;
  opened_by_account_id: string;
  opened_by_role: string;
  opened_at: string;
  updated_at: string;
  /** Null while the clock stands still. `seller_response_paused` then says so. */
  seller_response_due_at: string | null;
  /** The payment is disputed and the order has not shipped, so its seller can't act and has no due date. */
  seller_response_paused?: boolean;
  support_review_due_at: string | null;
  seller_condition_attestation_due_at: string | null;
  order_return_context: unknown;
  affected_line_items?: unknown;
  return_investigation: unknown;
  checklist: readonly SupportChecklistItem[];
  pending_offer: SupportOffer | null;
  resolution: SupportResolution | null;
  closed_at: string | null;
  cancellation_reason: string | null;
  escalated_at: string | null;
  escalated_by_account_id: string | null;
  escalated_by_role: string | null;
  escalation_reason: string | null;
  return_refund_gate_status: string | null;
  return_delivered_at: string | null;
  return_refund_release_due_at: string | null;
  return_condition_disputed_at: string | null;
  remedy: RemedyExecution | null;
  remedy_approval: RemedyApprovalWorkflow | null;
  case_presentation: RemedyCasePresentation;
  closure_eligible: boolean;
  closure_blocking_reasons: readonly string[];
  next_remedy_action: string | null;
  remedy_repair_guidance: readonly string[];
  return_shipping?: Readonly<{
    return_shipment_id: string;
    status: string;
    label_status: string;
    cost_payer: "buyer" | "seller";
    tracking_identifier: string | null;
    label_document_url: string | null;
    postage_amount_cents: number | null;
    postage_currency: string | null;
    failure_reason: string | null;
    ship_by_deadline_at: string;
    return_by_deadline_at: string;
    /** When the order arrived; bounds how long the buyer can report the problem again. */
    order_delivered_at: string | null;
    /** The request that took over for this order, if there is one. */
    newer_request: Readonly<{ support_request_id: string; display_reference: string }> | null;
  }> | null;
  /**
   * A case genuinely needs human adjudication: a party challenged with
   * evidence, a party declined an offer, or a party (not support) escalated.
   * Distinguishes the adjudication workbench's contested caseload from cases
   * that merely reached support review on a deadline.
   */
  contested: boolean;
}>;

export type SupportRequestDetailRow = SupportRequestListRow &
  Readonly<{
    evidence: readonly SupportEvidence[];
    responses: readonly SupportResponse[];
    offers: readonly SupportOffer[];
  }>;

export type SupportOperatorPolicy = Readonly<{
  deadlineAt: string | null;
  recommendedAction: "response" | "escalate" | "resolve";
  responsibilityReasons: readonly SupportResponsibilityReasonDefinition[];
  refundCap: string | null;
  refundPrefill: string | null;
}>;

export type SupportOperationsRequestListRow = SupportRequestListRow &
  Readonly<{ operatorPolicy: Pick<SupportOperatorPolicy, "deadlineAt"> }>;

export type SupportOperationsRequestDetailRow = SupportRequestDetailRow &
  Readonly<{ operatorPolicy: SupportOperatorPolicy; returnEnding: SupportOperationsReturnEnding | null }>;

type OperatorPolicySource = Pick<
  SupportRequestListRow,
  | "flow_type"
  | "status"
  | "seller_response_due_at"
  | "support_review_due_at"
  | "seller_condition_attestation_due_at"
  | "affected_line_items"
  | "pending_offer"
> &
  Readonly<{ offers?: readonly SupportOffer[] }>;

function operatorDeadline(
  row: Pick<
    SupportRequestListRow,
    "seller_response_due_at" | "support_review_due_at" | "seller_condition_attestation_due_at"
  >,
) {
  const deadlines = [
    row.seller_response_due_at,
    row.support_review_due_at,
    row.seller_condition_attestation_due_at,
  ].filter((value): value is string => Boolean(value));
  return deadlines.sort((left, right) => Date.parse(left) - Date.parse(right))[0] ?? null;
}

function operatorRefundCap(
  row: Pick<SupportRequestListRow, "affected_line_items" | "flow_type">,
  basis: SupportOrderRefundBasis | null | "unknown",
) {
  if (basis === "unknown") return null;
  if (basis) {
    const lines = Array.isArray(row.affected_line_items) ? row.affected_line_items : [];
    return fullSupportRefundAmount(basis, normalizeFlowType(row.flow_type), lines);
  }
  if (!Array.isArray(row.affected_line_items) || row.affected_line_items.length === 0) return null;
  let totalCents = 0n;
  for (const rawLine of row.affected_line_items) {
    const line = rawLine && typeof rawLine === "object" ? (rawLine as Record<string, unknown>) : null;
    if (!line || typeof line.amount !== "string" || typeof line.currencyCode !== "string") return null;
    const cents = tryMoneyToCents(line.amount);
    if (cents === null) return null;
    totalCents += cents;
  }
  return centsToMoneyAmount(totalCents);
}

function operatorRefundPrefill(row: OperatorPolicySource, cap: string | null) {
  const capCents = cap === null ? null : tryMoneyToCents(cap);
  const offers = row.offers ?? [];
  const offersByRecency = [...offers].sort((left, right) => right.offeredAt.localeCompare(left.offeredAt));
  const latestOfferWithRefund =
    row.pending_offer?.refundAmount != null
      ? row.pending_offer.refundAmount
      : (offersByRecency.find((offer) => offer.refundAmount != null)?.refundAmount ?? null);
  if (latestOfferWithRefund != null) {
    const offerCents = tryMoneyToCents(latestOfferWithRefund);
    if (offerCents !== null && (capCents === null || offerCents <= capCents)) {
      return centsToMoneyAmount(offerCents);
    }
  }
  return cap;
}

/** `basis` is what the order's refund is worked out from. While it is "unknown" no amount is suggested. */
export function projectSupportOperatorPolicy(
  row: OperatorPolicySource,
  now: string,
  basis: SupportOrderRefundBasis | null | "unknown" = null,
): SupportOperatorPolicy {
  const deadlineAt = operatorDeadline(row);
  const recommendedAction =
    row.status === "ready-for-support"
      ? "resolve"
      : deadlineAt !== null && Date.parse(deadlineAt) <= Date.parse(now)
        ? "escalate"
        : "response";
  const refundCap = operatorRefundCap(row, basis);
  return {
    deadlineAt,
    recommendedAction,
    responsibilityReasons: getSupportResponsibilityReasonDefinitions(normalizeFlowType(row.flow_type)).filter(
      ({ operatorSelectable }) => operatorSelectable,
    ),
    refundCap,
    refundPrefill: basis === "unknown" ? null : operatorRefundPrefill(row, refundCap),
  };
}

/**
 * A case is contested — genuinely needing operator adjudication rather than a
 * clerical review — when a party challenged with evidence, a party declined an
 * offer, or a party (buyer or seller, never support) escalated it. Kept as a
 * single SQL expression so the queue filter, the contested-first ordering, and
 * the row's `contested` flag all agree.
 */
const contestedCaseSql = `(
    escalated_by_role IN ('buyer', 'seller')
    OR responses @> '[{"responseType":"challenge-with-evidence"}]'::jsonb
    OR offers @> '[{"status":"declined"}]'::jsonb
  )`;

/**
 * The case's return, with what decides the buyer's next step if it ended: when the order arrived, and the
 * request that took over for this order, which the buyer opened later or which is still open. One that ended
 * with no refund, return or replacement took over nothing.
 */
const returnShippingSql = `(SELECT jsonb_build_object(
        'return_shipment_id', source.return_shipment_id,
        'status', source.status,
        'label_status', source.label_status,
        'cost_payer', source.cost_payer,
        'tracking_identifier', source.tracking_identifier,
        'label_document_url', source.label_document_url,
        'postage_amount_cents', source.postage_amount_cents,
        'postage_currency', source.postage_currency,
        'failure_reason', source.failure_reason,
        'ship_by_deadline_at', source.ship_by_deadline_at::text,
        'return_by_deadline_at', source.return_by_deadline_at::text,
        'order_delivered_at', (
          SELECT MAX(shipment.delivered_at)::text
          FROM support_shipment_sources shipment
          WHERE shipment.order_id = support_request_pages.order_id),
        'newer_request', (
          SELECT jsonb_build_object(
            'support_request_id', newer.support_request_id,
            'display_reference', newer.display_reference)
          FROM support_request_pages AS newer
          WHERE newer.order_id = support_request_pages.order_id
            AND newer.support_request_id <> support_request_pages.support_request_id
            AND newer.opened_at > support_request_pages.opened_at
            AND newer.status <> 'cancelled'
            AND (newer.status NOT IN ('resolved', 'closed')
              OR (newer.opened_by_role = 'buyer'
                AND COALESCE(newer.resolution->>'resolutionType', '') NOT IN ('no-action', 'support-reviewed')))
          ORDER BY newer.opened_at DESC, newer.support_request_id DESC
          LIMIT 1)
      ) FROM support_return_label_sources source
      WHERE source.support_request_id = support_request_pages.support_request_id)`;

const listSelect = `
  SELECT
    support_request_id,
    display_reference,
    order_id,
    buyer_account_id,
    seller_account_id,
    flow_type,
    status,
    priority,
    opened_by_account_id,
    opened_by_role,
    opened_at::text AS opened_at,
    updated_at::text AS updated_at,
    NULLIF(${sellerResponseDueSql}, 'infinity')::text AS seller_response_due_at,
    COALESCE(${sellerResponseDueSql} = 'infinity', false) AS seller_response_paused,
    support_review_due_at::text AS support_review_due_at,
    seller_condition_attestation_due_at::text AS seller_condition_attestation_due_at,
    order_return_context,
    affected_line_items,
    return_investigation,
    checklist,
    pending_offer,
    resolution,
    closed_at::text AS closed_at,
    cancellation_reason,
    escalated_at::text AS escalated_at,
    escalated_by_account_id,
    escalated_by_role,
    escalation_reason,
    return_refund_gate_status,
    return_delivered_at::text AS return_delivered_at,
    return_refund_release_due_at::text AS return_refund_release_due_at,
    return_condition_disputed_at::text AS return_condition_disputed_at
    ,remedy
    ,remedy_approval
    ,CASE
       WHEN case_presentation = 'decision-pending' AND status = 'closed' THEN 'closed'
       WHEN case_presentation = 'decision-pending' AND resolution IS NOT NULL THEN 'decision-made'
       ELSE case_presentation
     END AS case_presentation
    ,(closure_eligible OR (status = 'resolved' AND remedy IS NULL)) AS closure_eligible
    ,closure_blocking_reasons
    ,next_remedy_action
    ,remedy_repair_guidance
    ,${returnShippingSql} AS return_shipping
    ,${contestedCaseSql} AS contested
  FROM support_request_pages
`;

const detailSelect = `
  SELECT
    support_request_id,
    display_reference,
    order_id,
    buyer_account_id,
    seller_account_id,
    flow_type,
    status,
    priority,
    opened_by_account_id,
    opened_by_role,
    opened_at::text AS opened_at,
    updated_at::text AS updated_at,
    NULLIF(${sellerResponseDueSql}, 'infinity')::text AS seller_response_due_at,
    COALESCE(${sellerResponseDueSql} = 'infinity', false) AS seller_response_paused,
    support_review_due_at::text AS support_review_due_at,
    seller_condition_attestation_due_at::text AS seller_condition_attestation_due_at,
    order_return_context,
    affected_line_items,
    return_investigation,
    checklist,
    evidence,
    responses,
    offers,
    pending_offer,
    resolution,
    closed_at::text AS closed_at,
    cancellation_reason,
    escalated_at::text AS escalated_at,
    escalated_by_account_id,
    escalated_by_role,
    escalation_reason,
    return_refund_gate_status,
    return_delivered_at::text AS return_delivered_at,
    return_refund_release_due_at::text AS return_refund_release_due_at,
    return_condition_disputed_at::text AS return_condition_disputed_at
    ,remedy
    ,remedy_approval
    ,CASE
       WHEN case_presentation = 'decision-pending' AND status = 'closed' THEN 'closed'
       WHEN case_presentation = 'decision-pending' AND resolution IS NOT NULL THEN 'decision-made'
       ELSE case_presentation
     END AS case_presentation
    ,(closure_eligible OR (status = 'resolved' AND remedy IS NULL)) AS closure_eligible
    ,closure_blocking_reasons
    ,next_remedy_action
    ,remedy_repair_guidance
    ,${returnShippingSql} AS return_shipping
    ,${contestedCaseSql} AS contested
  FROM support_request_pages
`;

function normalizePageParams(params: Readonly<{ limit?: number; offset?: number }>) {
  return {
    limit: Math.max(1, Math.min(params.limit ?? 50, 250)),
    offset: Math.max(0, params.offset ?? 0),
  };
}

function withCompatibleResolution<T extends SupportRequestListRow>(row: T): T {
  let compatible = row;
  if (row.resolution != null && typeof row.flow_type === "string") {
    compatible = {
      ...compatible,
      resolution: normalizeSupportResolutionForReplay(row.resolution, normalizeFlowType(row.flow_type)),
    };
  }
  if (compatible.remedy_approval && remedyApprovalExpired(compatible.remedy_approval)) {
    compatible = {
      ...compatible,
      remedy_approval: {
        ...compatible.remedy_approval,
        status: "expired",
        reservationStatus: "expired",
        reservationReasonCode: "reservation-expired",
      },
      closure_eligible: false,
      closure_blocking_reasons: ["remedy-approval:expired"],
      next_remedy_action: "correction:reservation-expired",
    };
  }
  return compatible;
}

function withoutBuyerReturnLabel<T extends SupportRequestListRow>(row: T): T {
  if (!row.return_shipping?.label_document_url) return row;
  return {
    ...row,
    return_shipping: { ...row.return_shipping, label_document_url: null },
  };
}

const unusedLabelReasons: readonly unknown[] = ["unused-label-refund-refused", "unused-label-account-changed"];

/**
 * The refund of a label the return never used is between the carrier and the platform, and so is a purchase
 * that has to be checked after the return closed. To the buyer and the seller it closed without a label.
 */
function withoutUnusedLabel<T extends SupportRequestListRow>(row: T): T {
  const shipping = row.return_shipping;
  if (!shipping) return row;
  const unconfirmed = shipping.failure_reason === "label-purchase-unconfirmed" && shipping.status !== "requested";
  if (!unconfirmed && !unusedLabelReasons.includes(shipping.failure_reason)) return row;
  return {
    ...row,
    return_shipping: { ...shipping, label_status: "pending", failure_reason: null },
  };
}

/** What either party reads. It comes before the buyer's own narrowing, which drops the reason this looks at. */
function customerRow<T extends SupportRequestListRow>(row: T): T {
  return withoutUnusedLabel(withCompatibleResolution(row));
}

/** The buyer's page shows what a return label cost only when the buyer pays for it. */
function withBuyerReturnLabel<T extends SupportRequestListRow>(row: T): T {
  const shipping = row.return_shipping;
  if (!shipping) return row;
  const cost = shipping.cost_payer === "buyer" ? {} : { postage_amount_cents: null, postage_currency: null };
  return { ...row, return_shipping: { ...shipping, ...cost } };
}

export async function listBuyerSupportRequests(
  db: PgQueryable,
  params: Readonly<{ buyerAccountId: string; limit?: number; offset?: number; now?: string }>,
): Promise<{ items: CustomerSupportRequestListRow[]; total: number }> {
  const { limit, offset } = normalizePageParams(params);
  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM support_request_pages
       WHERE buyer_account_id = $1`,
      [params.buyerAccountId],
    ),
    db.query<SupportRequestListRow>(
      `${listSelect}
       WHERE buyer_account_id = $1
       ORDER BY updated_at DESC, support_request_id DESC
       LIMIT $2 OFFSET $3`,
      [params.buyerAccountId, limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows.map((row) => customerListRow(withBuyerReturnLabel(customerRow(row)), "buyer", params.now)),
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

export async function listSellerSupportRequests(
  db: PgQueryable,
  params: Readonly<{ sellerAccountId: string; limit?: number; offset?: number; now?: string }>,
): Promise<{ items: CustomerSupportRequestListRow[]; total: number }> {
  const { limit, offset } = normalizePageParams(params);
  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM support_request_pages
       WHERE seller_account_id = $1`,
      [params.sellerAccountId],
    ),
    db.query<SupportRequestListRow>(
      `${listSelect}
       WHERE seller_account_id = $1
       ORDER BY updated_at DESC, support_request_id DESC
       LIMIT $2 OFFSET $3`,
      [params.sellerAccountId, limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows.map((row) =>
      customerListRow(withoutBuyerReturnLabel(customerRow(row)), "seller", params.now),
    ),
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

const SUPPORT_OPERATIONS_QUEUE_STATUSES = new Set([
  "unresolved",
  "open",
  "waiting-on-buyer",
  "waiting-on-seller",
  "ready-for-support",
  "resolved",
  "closed",
  "cancelled",
]);
const SUPPORT_OPERATIONS_QUEUE_PRIORITIES = new Set(["normal", "urgent"]);
const SUPPORT_OPERATIONS_QUEUE_FLOW_TYPES = new Set([
  "product-not-received",
  "product-not-as-described",
  "product-damaged",
  "wrong-product-received",
  "missing-products",
  "authenticity-concern",
  "return-request",
  "buyer-cancel-request",
  "seller-cannot-fulfill",
  "refund-status",
  "shipping-label-or-tracking",
  "payment-problem",
]);

/** What a return for refund waits for, by the step staff ask for, and since when. */
const SUPPORT_RETURN_STEPS = new Map([
  ["delivery", { gate: "awaiting-return-delivery", since: "(resolution->>'resolvedAt')::timestamptz" }],
  ["check", { gate: "awaiting-return-inspection", since: "return_delivered_at" }],
  ["decision", { gate: "return-condition-disputed", since: "return_condition_disputed_at" }],
]);

export async function listSupportOperationsQueue(
  db: PgQueryable,
  params: Readonly<{
    accountId?: string | null;
    now?: string;
    limit?: number;
    offset?: number;
    status?: string;
    priority?: string;
    search?: string;
    flowType?: string;
    contested?: boolean;
    overdue?: boolean;
    /** `delivery`, `check` or `decision`: every return that waits for it, the longest wait first. */
    returnStep?: string;
  }>,
): Promise<{ items: SupportOperationsRequestListRow[]; total: number }> {
  const { limit, offset } = normalizePageParams(params);
  const now = params.now ?? new Date().toISOString();
  const values: unknown[] = [now];
  const conditions: string[] = [];

  if (params.accountId) {
    values.push(params.accountId);
    conditions.push(`(buyer_account_id = $${values.length} OR seller_account_id = $${values.length})`);
  }

  const status = params.status && SUPPORT_OPERATIONS_QUEUE_STATUSES.has(params.status) ? params.status : null;
  if (status === "unresolved") {
    conditions.push("status IN ('open', 'waiting-on-buyer', 'waiting-on-seller', 'ready-for-support')");
  } else if (status) {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }

  const priority = params.priority && SUPPORT_OPERATIONS_QUEUE_PRIORITIES.has(params.priority) ? params.priority : null;
  if (priority) {
    values.push(priority);
    conditions.push(`priority = $${values.length}`);
  }

  const search = params.search?.trim() ? params.search.trim() : null;
  if (search) {
    values.push(`%${escapeLikePattern(search)}%`);
    conditions.push(`(
      support_request_id ILIKE $${values.length} ESCAPE '\\'
        OR display_reference ILIKE $${values.length} ESCAPE '\\'
        OR order_id ILIKE $${values.length} ESCAPE '\\'
        OR buyer_account_id ILIKE $${values.length} ESCAPE '\\'
        OR seller_account_id ILIKE $${values.length} ESCAPE '\\'
      )`);
  }

  const flowType = params.flowType && SUPPORT_OPERATIONS_QUEUE_FLOW_TYPES.has(params.flowType) ? params.flowType : null;
  if (flowType) {
    values.push(flowType);
    conditions.push(`flow_type = $${values.length}`);
  }

  // Filters that constrain the caseload without adding parameters: contested
  // narrows to cases genuinely needing adjudication; overdue narrows to cases
  // already past a stamped deadline (relative to the `$1` now timestamp).
  if (params.contested) {
    conditions.push(contestedCaseSql);
  }
  if (params.overdue) {
    conditions.push(`(
      ${sellerResponseDueSql} <= $1::timestamptz
        OR support_review_due_at <= $1::timestamptz
        OR seller_condition_attestation_due_at <= $1::timestamptz
      )`);
  }

  const returnStep = SUPPORT_RETURN_STEPS.get(params.returnStep ?? "") ?? null;
  if (returnStep) conditions.push(`return_refund_gate_status = '${returnStep.gate}'`);

  const extraFilterSql = conditions.map((condition) => `AND ${condition}`).join("\n       ");
  const limitParam = values.length + 1;
  const offsetParam = values.length + 2;
  // A resolved (even closed) `return-for-refund` case whose seller disputed
  // the returned item's condition stays in the queue: the refund is stuck
  // until an operator releases or otherwise adjudicates it, and that state
  // has no further automatic deadline.
  const activeStatusPredicate = `(
    (status NOT IN ('resolved', 'closed', 'cancelled')
      AND (
        priority = 'urgent'
        OR ${sellerResponseDueSql} <= $1::timestamptz
        OR support_review_due_at <= $1::timestamptz
        OR seller_condition_attestation_due_at <= $1::timestamptz
        OR status = 'ready-for-support'
      ))
    OR return_refund_gate_status = 'return-condition-disputed'
    OR case_presentation = 'action-required'
  )`;
  // Keep the clock parameter typed in both views; PostgreSQL can fold the
  // explicit-view TRUE branch without applying triage admission.
  const admissionPredicate = `(${status || search || returnStep ? "TRUE" : "FALSE"} OR ${activeStatusPredicate})`;
  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM support_request_pages
       WHERE ${admissionPredicate}
         ${extraFilterSql}`,
      values,
    ),
    db.query<SupportRequestListRow>(
      `${listSelect}
       WHERE ${admissionPredicate}
         ${extraFilterSql}
       ORDER BY${returnStep ? ` ${returnStep.since} ASC NULLS LAST,` : ""}
         CASE WHEN ${contestedCaseSql} THEN 0 ELSE 1 END,
         LEAST(
           COALESCE(${sellerResponseDueSql}, 'infinity'::timestamptz),
           COALESCE(support_review_due_at, 'infinity'::timestamptz),
           COALESCE(seller_condition_attestation_due_at, 'infinity'::timestamptz)
         ) ASC,
         CASE WHEN priority = 'urgent' THEN 0 ELSE 1 END,
         updated_at ASC,
         support_request_id ASC
       LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...values, limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows.map((row) => ({
      ...withCompatibleResolution(row),
      operatorPolicy: { deadlineAt: operatorDeadline(row) },
    })),
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

export type SupportRequestReferenceRow = Readonly<
  Pick<SupportRequestListRow, "support_request_id" | "display_reference" | "status" | "flow_type">
>;

const supportReferenceSelect = `
  SELECT support_request_id, display_reference, status, flow_type
  FROM support_request_pages
`;

export async function getSupportRequestByDisplayReference(
  db: PgQueryable,
  displayReference: string,
): Promise<SupportRequestReferenceRow | null> {
  const result = await db.query<SupportRequestReferenceRow>(`${supportReferenceSelect} WHERE display_reference = $1`, [
    displayReference,
  ]);

  return result.rows[0] ?? null;
}

export async function getSupportRequestById(
  db: PgQueryable,
  supportRequestId: string,
): Promise<SupportRequestReferenceRow | null> {
  const result = await db.query<SupportRequestReferenceRow>(`${supportReferenceSelect} WHERE support_request_id = $1`, [
    supportRequestId,
  ]);

  return result.rows[0] ?? null;
}

/**
 * The whole stored case, once `accountId` is known to be its buyer or seller.
 * For the server's own decisions; `getAccountSupportRequest` is what a party reads.
 */
export async function findAccountSupportRequestRecord(
  db: PgQueryable,
  supportRequestId: string,
  accountId: string,
): Promise<SupportRequestDetailRow | null> {
  const result = await db.query<SupportRequestDetailRow>(
    `${detailSelect}
     WHERE support_request_id = $1
       AND (buyer_account_id = $2 OR seller_account_id = $2)`,
    [supportRequestId, accountId],
  );

  const row = result.rows[0];
  return row ? withCompatibleResolution(row) : null;
}

export async function getAccountSupportRequest(
  db: PgQueryable,
  supportRequestId: string,
  accountId: string,
  now = new Date().toISOString(),
): Promise<SupportRequestPartyDetailRow | null> {
  const row = await findAccountSupportRequestRecord(db, supportRequestId, accountId);
  if (!row) return null;
  const visible = withoutUnusedLabel(row);
  return visible.seller_account_id === accountId && visible.buyer_account_id !== accountId
    ? supportRequestDetailForParty(withoutBuyerReturnLabel(visible), "seller", now)
    : supportRequestDetailForParty(withBuyerReturnLabel(visible), "buyer", now);
}

export async function getSupportOperationsRequest(
  db: PgQueryable,
  supportRequestId: string,
  now = new Date().toISOString(),
): Promise<SupportOperationsRequestDetailRow | null> {
  const result = await db.query<SupportRequestDetailRow>(
    `${detailSelect}
     WHERE support_request_id = $1`,
    [supportRequestId],
  );

  const row = result.rows[0];
  if (!row) return null;
  const compatible = withCompatibleResolution(row);
  return {
    ...compatible,
    operatorPolicy: projectSupportOperatorPolicy(compatible, now),
    returnEnding: projectSupportReturnEnding(compatible, now),
  };
}

export type SupportRequestSweepRow = SupportSweepRow & Readonly<{ support_request_id: string }>;

export type SupportRequestSweepCandidateRow = SupportRequestSweepRow &
  Readonly<{
    flow_type: string;
    opened_at: string;
    /**
     * The stamped seller-response deadline, present only on rows returned by
     * queries that select it (`listSupportRequestsPastSellerResponseDeadline`,
     * `listSupportRequestsNeedingResponseReminder`). The sweep derives
     * halfway/window-elapsed timing from this stamped value rather than
     * re-reading the flow's compiled or policy-resolved hours, so a support
     * deadline policy revision never desyncs reminder timing from the deadline
     * that was actually stamped on this request at open time. While a payment
     * dispute held the order the clock stood still: these queries move both
     * this and `opened_at` by that time (see `seller-response-clock.ts`).
     */
    seller_response_due_at?: string | null;
  }>;

/** One page of a sweep: what is due at `now`, behind the place where the last page ended. */
export type SupportSweepPage = Readonly<{ now: string; limit?: number; after?: SupportSweepPosition | null }>;

export function normalizeSweepLimit(limit: number | undefined) {
  return Math.max(1, Math.min(limit ?? 100, 500));
}

function sweepPageValues({ now, limit, after }: SupportSweepPage) {
  return [now, normalizeSweepLimit(limit), after?.at ?? null, after?.id ?? null];
}

/**
 * Cases still `waiting-on-seller` whose seller-response deadline has passed:
 * the deadline sweep's silence candidates.
 */
export async function listSupportRequestsPastSellerResponseDeadline(
  db: PgQueryable,
  params: SupportSweepPage,
): Promise<readonly (SupportRequestSweepCandidateRow & Readonly<{ order_id: string }>)[]> {
  const result = await db.query<SupportRequestSweepCandidateRow & Readonly<{ order_id: string }>>(
    `SELECT support_request_id, order_id, flow_type, ${sellerResponseStartSql}::text AS opened_at,
            ${sellerResponseDueSql}::text AS seller_response_due_at,
            support_request_pages.seller_response_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status = 'waiting-on-seller'
       AND seller_response_due_at IS NOT NULL
       AND seller_response_due_at <= $1::timestamptz
       AND ${sellerResponseDueSql} <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (support_request_pages.seller_response_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY support_request_pages.seller_response_due_at ASC, support_request_id ASC
     LIMIT $2`,
    sweepPageValues(params),
  );
  return result.rows;
}

/**
 * Cases still `waiting-on-seller`, not yet at their deadline, that have not
 * been reminded yet, once half their time has passed. The halfway point comes from the
 * stamped `opened_at` and `seller_response_due_at` (never a live or
 * catalog-compiled hour count), so the reminder timing always matches the
 * deadline that was actually resolved and stamped on this request at open
 * time, regardless of later support-deadline policy revisions. Time a payment
 * dispute held the order moves the halfway point as it moves the deadline, and
 * while it holds there is none.
 */
export async function listSupportRequestsNeedingResponseReminder(
  db: PgQueryable,
  params: SupportSweepPage,
): Promise<readonly SupportRequestSweepCandidateRow[]> {
  const result = await db.query<SupportRequestSweepCandidateRow>(
    `SELECT support_request_id, flow_type, ${sellerResponseStartSql}::text AS opened_at,
            ${sellerResponseDueSql}::text AS seller_response_due_at,
            support_request_pages.seller_response_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status = 'waiting-on-seller'
       AND seller_response_reminder_sent_at IS NULL
       AND seller_response_due_at IS NOT NULL
       AND ${sellerResponseDueSql} > $1::timestamptz
       AND ${sellerResponseDueSql} - (support_request_pages.seller_response_due_at - support_request_pages.opened_at) * 0.5
         <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (support_request_pages.seller_response_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY support_request_pages.seller_response_due_at ASC, support_request_id ASC
     LIMIT $2`,
    sweepPageValues(params),
  );
  return result.rows;
}

/**
 * Cases `ready-for-support`, not yet at their support-review deadline, that
 * have not been reminded yet, once three quarters of their time have passed.
 * That point comes from the stamped `opened_at` and `support_review_due_at` for the same
 * stamped-deadline reason as the response-reminder query above.
 */
export async function listSupportRequestsNeedingReviewReminder(
  db: PgQueryable,
  params: SupportSweepPage,
): Promise<readonly SupportRequestSweepRow[]> {
  const result = await db.query<SupportRequestSweepRow>(
    `SELECT support_request_id, flow_type, opened_at::text AS opened_at,
            support_review_due_at::text AS support_review_due_at,
            support_review_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status = 'ready-for-support'
       AND support_review_reminder_sent_at IS NULL
       AND support_review_due_at IS NOT NULL
       AND support_review_due_at > $1::timestamptz
       AND opened_at + (support_review_due_at - opened_at) * 0.75 <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (support_review_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY support_review_due_at ASC, support_request_id ASC
     LIMIT $2`,
    sweepPageValues(params),
  );
  return result.rows;
}

/**
 * Open cases outside `waiting-on-seller` (contested/open/waiting-on-buyer)
 * whose seller-response or support-review deadline has passed. These
 * escalate rather than auto-resolve because the sweep cannot safely infer an
 * outcome once a case has diverged from the silence path.
 */
export async function listSupportRequestsOverdueForEscalation(
  db: PgQueryable,
  params: SupportSweepPage,
): Promise<readonly SupportRequestSweepRow[]> {
  const result = await db.query<SupportRequestSweepRow>(
    `SELECT support_request_id,
            LEAST(
              COALESCE(seller_response_due_at, 'infinity'::timestamptz),
              COALESCE(support_review_due_at, 'infinity'::timestamptz)
            )::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status NOT IN ('waiting-on-seller', 'ready-for-support', 'resolved', 'closed', 'cancelled')
       AND (
         ${sellerResponseDueSql} <= $1::timestamptz
         OR support_review_due_at <= $1::timestamptz
       )
       AND ($3::timestamptz IS NULL OR (LEAST(
         COALESCE(seller_response_due_at, 'infinity'::timestamptz),
         COALESCE(support_review_due_at, 'infinity'::timestamptz)
       ), support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY
       LEAST(
         COALESCE(seller_response_due_at, 'infinity'::timestamptz),
         COALESCE(support_review_due_at, 'infinity'::timestamptz)
       ) ASC,
       support_request_id ASC
     LIMIT $2`,
    sweepPageValues(params),
  );
  return result.rows;
}

/** Resolved cases whose 7-day auto-close clock has elapsed. */
export async function listSupportRequestsReadyForAutoClose(
  db: PgQueryable,
  params: SupportSweepPage,
): Promise<readonly SupportRequestSweepRow[]> {
  const result = await db.query<SupportRequestSweepRow>(
    `SELECT support_request_id,
            auto_close_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE status = 'resolved'
       AND (closure_eligible = true OR remedy IS NULL)
       AND auto_close_due_at IS NOT NULL
       AND auto_close_due_at <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (auto_close_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY auto_close_due_at ASC, support_request_id ASC
     LIMIT $2`,
    sweepPageValues(params),
  );
  return result.rows;
}

/** The refund of a case with a remedy, or with one that support is still deciding on, goes with the remedy. */
const refundWaitsForNoRemedySql = `remedy IS NULL
       AND COALESCE(remedy_approval->>'status', '') NOT IN ('reservation-pending', 'approval-pending', 'approved')`;

/**
 * `return-for-refund` cases still waiting for a return shipment the carrier has
 * delivered. The label row of a return keeps the delivery and its time, for as
 * long as it takes the case to wait for it.
 */
export async function listSupportRequestsWithDeliveredReturn(
  db: PgQueryable,
  params: SupportSweepPage,
): Promise<readonly (SupportRequestSweepRow & Readonly<{ delivered_at: Date }>)[]> {
  const result = await db.query<SupportRequestSweepRow & Readonly<{ delivered_at: Date }>>(
    `SELECT page.support_request_id, source.updated_at AS delivered_at,
            source.updated_at::text AS sweep_at, page.support_request_id AS sweep_id
     FROM support_request_pages page
     JOIN support_return_label_sources source ON source.support_request_id = page.support_request_id
     WHERE page.return_refund_gate_status = 'awaiting-return-delivery'
       AND ${refundWaitsForNoRemedySql}
       AND source.status = 'delivered'
       AND source.updated_at <= $1::timestamptz
       AND ($3::timestamptz IS NULL OR (source.updated_at, page.support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY source.updated_at ASC, page.support_request_id ASC
     LIMIT $2`,
    sweepPageValues(params),
  );
  return result.rows;
}

/**
 * `return-for-refund` cases whose returned item was delivered back and whose
 * 5-day inspection window has elapsed with no seller condition dispute: the
 * deadline sweep's return-refund auto-release candidates.
 */
export async function listSupportRequestsReadyForReturnRefundRelease(
  db: PgQueryable,
  params: SupportSweepPage,
): Promise<readonly SupportRequestSweepRow[]> {
  const result = await db.query<SupportRequestSweepRow>(
    `SELECT support_request_id,
            return_refund_release_due_at::text AS sweep_at, support_request_id AS sweep_id
     FROM support_request_pages
     WHERE return_refund_gate_status = 'awaiting-return-inspection'
       AND return_refund_release_due_at IS NOT NULL
       AND return_refund_release_due_at <= $1::timestamptz
       AND ${refundWaitsForNoRemedySql}
       AND ($3::timestamptz IS NULL OR (return_refund_release_due_at, support_request_id) > ($3::timestamptz, $4::text))
     ORDER BY return_refund_release_due_at ASC, support_request_id ASC
     LIMIT $2`,
    sweepPageValues(params),
  );
  return result.rows;
}

/**
 * `return-for-refund` cases whose returned item has not been recorded as
 * delivered back. There is no deadline for this state (the issue does not
 * specify a never-arrives fallback), so this query is the operator-visible
 * surface support tooling uses to find and manually follow up on them.
 */
export async function listSupportRequestsAwaitingReturnDelivery(
  db: PgQueryable,
  params: Readonly<{ limit?: number; offset?: number }>,
): Promise<{ items: SupportRequestListRow[]; total: number }> {
  const { limit, offset } = normalizePageParams(params);
  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM support_request_pages
       WHERE return_refund_gate_status = 'awaiting-return-delivery'`,
    ),
    db.query<SupportRequestListRow>(
      `${listSelect}
       WHERE return_refund_gate_status = 'awaiting-return-delivery'
       ORDER BY updated_at ASC, support_request_id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows.map(withCompatibleResolution),
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

export type OpenSupportRequestForOrderRow = Readonly<{
  support_request_id: string;
  display_reference: string;
  flow_type: string;
  status: string;
}>;

/** Every case of the order that the pages show as open. An order had more than one if both were opened long ago. */
export async function listOpenSupportRequestIdsForOrder(
  db: PgQueryable,
  params: Readonly<{ orderId: string }>,
): Promise<readonly string[]> {
  const result = await db.query<{ support_request_id: string }>(
    `SELECT support_request_id
     FROM support_request_pages
     WHERE order_id = $1
       AND status NOT IN ('resolved', 'closed', 'cancelled')
     ORDER BY opened_at ASC, support_request_id ASC`,
    [params.orderId],
  );
  return result.rows.map((row) => row.support_request_id);
}

export async function findOpenSupportRequestForOrder(
  db: PgQueryable,
  params: Readonly<{ orderId: string }>,
): Promise<OpenSupportRequestForOrderRow | null> {
  const result = await db.query<OpenSupportRequestForOrderRow>(
    `SELECT support_request_id, display_reference, flow_type, status
     FROM support_request_pages
     WHERE order_id = $1
       AND status NOT IN ('resolved', 'closed', 'cancelled')
     ORDER BY opened_at ASC, support_request_id ASC
     LIMIT 1`,
    [params.orderId],
  );

  return result.rows[0] ?? null;
}
