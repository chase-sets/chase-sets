import type {
  SupportEvidence,
  SupportEvidenceBasis,
  SupportOffer,
  SupportRequesterRole,
  SupportResolution,
  SupportResponse,
} from "../domain/common";
import { projectCustomerRemedyStatus, type CustomerRemedyStatusProjection } from "../domain/domain";
import type { RemedyExecution } from "../domain/remedy";
import { projectSupportReturnEnding, type SupportReturnEnding } from "../domain/return-ending";
import type { SupportRequestDetailRow, SupportRequestListRow } from "./queries";

export type SupportParty = Exclude<SupportRequesterRole, "support">;

/**
 * The columns a case's buyer and seller read as stored. A column that is
 * neither here nor shaped below stays with operators. `cancellation_reason` is
 * one of those: the row does not say whether a party or support wrote it.
 */
const partyColumns = [
  "support_request_id",
  "display_reference",
  "order_id",
  "buyer_account_id",
  "seller_account_id",
  "flow_type",
  "status",
  "priority",
  "opened_by_account_id",
  "opened_by_role",
  "opened_at",
  "updated_at",
  "seller_response_due_at",
  "seller_response_paused",
  "support_review_due_at",
  "seller_condition_attestation_due_at",
  "order_return_context",
  "affected_line_items",
  "return_investigation",
  "checklist",
  "closed_at",
  "escalated_at",
  "escalated_by_role",
  "return_refund_gate_status",
  "return_delivered_at",
  "return_refund_release_due_at",
  "return_condition_disputed_at",
  "case_presentation",
] as const satisfies readonly (keyof SupportRequestListRow)[];

type SupportReturnShipping = NonNullable<SupportRequestListRow["return_shipping"]>;

/** The decision as the parties read it: what was decided and on what kind of basis. */
export type SupportPartyResolution = Omit<SupportResolution, "evidenceBasis" | "responsibilityReasonCode"> &
  Readonly<{ evidenceBasis: Pick<SupportEvidenceBasis, "type"> }>;

export type SupportRequestPartyRow = Pick<SupportRequestListRow, (typeof partyColumns)[number]> &
  Readonly<{
    pending_offer: SupportOffer | null;
    resolution: SupportPartyResolution | null;
    /** Why a party asked for support's review, or the stated deadline reason; null when support escalated. */
    escalation_reason: string | null;
    /** That a remedy runs and how far it is. `customerRemedyStatus` says what it means for this party. */
    remedy: Pick<RemedyExecution, "status"> | null;
    return_shipping?: Omit<SupportReturnShipping, "failure_reason" | "order_delivered_at" | "newer_request"> | null;
    /** Why the return the refund waited for ended, and what the buyer can still do. */
    returnEnding: SupportReturnEnding | null;
    customerRemedyStatus: CustomerRemedyStatusProjection | null;
  }>;

export type SupportRequestPartyDetailRow = SupportRequestPartyRow &
  Readonly<{
    evidence: readonly SupportEvidence[];
    responses: readonly SupportResponse[];
    offers: readonly SupportOffer[];
  }>;

function pick<Row extends object, Key extends keyof Row>(row: Row, keys: readonly Key[]): Pick<Row, Key> {
  return Object.fromEntries(keys.map((key) => [key, row[key]])) as Pick<Row, Key>;
}

/** An account a party already knows, the buyer's or the seller's; support answers as support. */
function partyAccount<Account>(role: string | null, accountId: Account | null): Account | null {
  return role === "buyer" || role === "seller" ? accountId : null;
}

function partyOffer(offer: SupportOffer): SupportOffer {
  return {
    ...offer,
    offeredByAccountId: partyAccount(offer.offeredByRole, offer.offeredByAccountId),
    decidedByAccountId: partyAccount(offer.decidedByRole, offer.decidedByAccountId),
  };
}

function partyResolution({
  evidenceBasis,
  responsibilityReasonCode: _operatorReason,
  ...resolution
}: SupportResolution): SupportPartyResolution {
  return {
    ...resolution,
    resolvedByAccountId: partyAccount(resolution.resolvedByRole, resolution.resolvedByAccountId),
    evidenceBasis: { type: evidenceBasis.type },
  };
}

function partyReturnShipping({
  failure_reason: _operatorReason,
  order_delivered_at: _decidesNextStep,
  newer_request: _namedInNextStep,
  ...shipping
}: SupportReturnShipping) {
  return shipping;
}

function partyReturnEnding(row: SupportRequestListRow, party: SupportParty, now: string): SupportReturnEnding | null {
  const ending = projectSupportReturnEnding(row, now);
  if (!ending) return null;
  const { supportAction: _operatorAction, ...shared } = ending;
  return { ...shared, nextStep: party === "buyer" ? shared.nextStep : null };
}

/** A support note is the operators' own record, unlike other evidence support adds to the case. */
function isOperatorNote(evidence: SupportEvidence) {
  return evidence.submittedByRole === "support" && evidence.evidenceType === "support-note";
}

/** A case as its buyer or seller reads it. Operators read the whole row. */
export function supportRequestForParty(
  row: SupportRequestListRow,
  party: SupportParty,
  now: string,
): SupportRequestPartyRow {
  const returnEnding = partyReturnEnding(row, party, now);
  return {
    ...pick(row, partyColumns),
    pending_offer: row.pending_offer ? partyOffer(row.pending_offer) : null,
    resolution: row.resolution ? partyResolution(row.resolution) : null,
    escalation_reason: row.escalated_by_role === "support" ? null : row.escalation_reason,
    remedy: row.remedy ? { status: row.remedy.status } : null,
    return_shipping: row.return_shipping ? partyReturnShipping(row.return_shipping) : null,
    returnEnding,
    customerRemedyStatus: projectCustomerRemedyStatus(row, party, returnEnding !== null),
  };
}

export function supportRequestDetailForParty(
  row: SupportRequestDetailRow,
  party: SupportParty,
  now: string,
): SupportRequestPartyDetailRow {
  return {
    ...supportRequestForParty(row, party, now),
    evidence: row.evidence
      .filter((evidence) => !isOperatorNote(evidence))
      .map((evidence) => ({
        ...evidence,
        submittedByAccountId: partyAccount(evidence.submittedByRole, evidence.submittedByAccountId),
      })),
    responses: row.responses.map((response) => ({
      ...response,
      submittedByAccountId: partyAccount(response.submittedByRole, response.submittedByAccountId),
    })),
    offers: row.offers.map(partyOffer),
  };
}
