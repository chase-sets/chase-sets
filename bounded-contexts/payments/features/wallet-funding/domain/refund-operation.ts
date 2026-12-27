import type { PrepaidRefundIdentity, PrepaidRefundReservation } from "../api/prepaid-refund-authority";
import { matchesPrepaidRefundIdentity } from "../api/prepaid-refund-authority";
import { addMoney, compareMoney, PaymentsDomainError } from "../../../support/runtime-support/common";

export type WalletFundingRefundStatus =
  | "intent"
  | "reserved"
  | "submitting"
  | "pending"
  | "unknown"
  | "success-awaiting-commit"
  | "committed"
  | "failure-awaiting-release"
  | "released"
  | "failure-awaiting-credit"
  | "credited"
  | "refused";

/**
 * The processor's answer to a refund creation it refused for good, as closed fields only. It is kept
 * so the check that no refund was made can be run again without sending the creation again.
 */
export type WalletFundingRefundRejection = Readonly<{
  httpStatus: number;
  providerRequestId: string | null;
  type: string | null;
  code: string | null;
  messageCode: string | null;
  declineCode: string | null;
  param: string | null;
}>;

/** A refund the processor lists for the payment, as the check that none was made saw it. */
export type WalletFundingListedRefund = Readonly<{
  processorRefundReference: string;
  status: string;
  refundId: string | null;
  paymentId: string | null;
  purpose: string | null;
  /** What the processor lists as the refund's amount and currency; absent when it gave none that can be read. */
  amount?: string | null;
  currencyCode?: string | null;
}>;

/** A refund of the payment that this funding did not make, as an operator needs to see it. */
export type WalletFundingForeignRefund = Readonly<{
  processorRefundReference: string;
  amount: string | null;
  currencyCode: string | null;
  status: string;
}>;

/**
 * Whether an answer says the processor will never make this refund as it was sent. Only a 400 the
 * processor itself calls an invalid request, with its request id, counts. A fault of access, rate,
 * availability or idempotency does not: the same creation could still have happened or still happen.
 */
export function isDefiniteRefundRejection(rejection: WalletFundingRefundRejection): boolean {
  return (
    rejection.httpStatus === 400 &&
    rejection.type === "invalid_request_error" &&
    Boolean(rejection.providerRequestId) &&
    rejection.code !== "idempotency_key_in_use" &&
    rejection.code !== "lock_timeout"
  );
}

/** A listed refund that was paid or may still be: anything the processor has not failed or cancelled. */
export function isLiveListedRefund(refund: WalletFundingListedRefund): boolean {
  return refund.status !== "failed" && refund.status !== "canceled" && refund.status !== "cancelled";
}

/**
 * Every live refund of the payment added up, in the funding's currency. Null when one of them has
 * no amount that can be read or is in another currency: then nothing can be said of what is left.
 */
export function liveRefundTotal(listed: readonly WalletFundingListedRefund[], currencyCode: string): string | null {
  let total = "0.00";
  for (const refund of listed) {
    if (!isLiveListedRefund(refund)) continue;
    if (refund.currencyCode !== currencyCode || !refund.amount || !/^\d+\.\d{2}$/.test(refund.amount)) return null;
    total = addMoney(total, refund.amount);
  }
  return total;
}

/**
 * What a complete list says of the payment's other refunds beside a refused creation of `amount`.
 * The creation's money may go back to the balance only when `held` is false: every live refund is
 * this funding's own, and they leave the amount covered by what was added. A refund this funding did
 * not make sent money to the card that was never taken off the balance, so it always holds.
 */
export function refusedCreationCover(
  input: Readonly<{
    fundingId: string;
    requestedAmount: string;
    currencyCode: string;
    amount: string;
    knownRefundIds: ReadonlySet<string>;
    /** Outside refunds an operator already had taken off the balance. They no longer hold anything. */
    settledOutsideReferences?: ReadonlySet<string>;
    listed: readonly WalletFundingListedRefund[];
  }>,
): Readonly<{ held: boolean; foreignRefunds: readonly WalletFundingForeignRefund[]; liveRefundTotal: string | null }> {
  const foreignRefunds = unknownLiveRefunds(
    input.fundingId,
    input.knownRefundIds,
    input.listed,
    input.settledOutsideReferences,
  ).map((refund) => ({
    processorRefundReference: refund.processorRefundReference,
    amount: refund.amount ?? null,
    currencyCode: refund.currencyCode ?? null,
    status: refund.status,
  }));
  const total = liveRefundTotal(input.listed, input.currencyCode);
  const covered = total !== null && compareMoney(addMoney(total, input.amount), input.requestedAmount) <= 0;
  return { held: foreignRefunds.length > 0 || !covered, foreignRefunds, liveRefundTotal: total };
}

/** The one code that names a refused creation to Settlement and to an operator. */
export function refundRejectionCode(rejection: WalletFundingRefundRejection): string {
  return rejection.code ?? rejection.messageCode ?? rejection.type ?? "unknown";
}

/**
 * The listed refunds that are not this funding's own, may still pay out and were not taken off the
 * balance by an operator. One of them means the list does not show that the refused creation left
 * the payment as this funding knows it.
 */
export function unknownLiveRefunds(
  fundingId: string,
  knownRefundIds: ReadonlySet<string>,
  listed: readonly WalletFundingListedRefund[],
  settledOutsideReferences: ReadonlySet<string> = new Set(),
): readonly WalletFundingListedRefund[] {
  return listed.filter(
    (refund) =>
      isLiveListedRefund(refund) &&
      !settledOutsideReferences.has(refund.processorRefundReference) &&
      !(
        refund.refundId !== null &&
        knownRefundIds.has(refund.refundId) &&
        refund.paymentId === fundingId &&
        refund.purpose === "wallet-funding"
      ),
  );
}

/**
 * Refunds of the payment that were made outside Payments and that an operator has taken off the
 * balance, ending the refused refund they kept on hold. `settledAt` is null from the moment the
 * request is recorded until Settlement has answered that the balance shows it.
 */
export type WalletFundingOutsideSettlement = Readonly<{
  refunds: readonly Readonly<{ processorRefundReference: string; amount: string }>[];
  by: string;
  reason: string;
  /** The processor's complete list the request was checked against. */
  evidenceId: string;
  requestedAt: string;
  settledAt: string | null;
}>;

export type WalletFundingRefundOperation = PrepaidRefundIdentity &
  Readonly<{
    status: WalletFundingRefundStatus;
    reservationId: string | null;
    processorRefundReference: string | null;
    providerIdempotencyKey: string;
    processorStatus: "succeeded" | "failed" | "cancelled" | "pending" | "unknown";
    outcomeEvidenceId: string | null;
    updatedAt: string;
    exception:
      | "provider-outcome-unknown"
      | "refund-pending"
      | "authority-unavailable"
      | "authority-refused"
      | "malformed-grant"
      | "create-rejected-proof-pending"
      | "create-rejected-proof-indeterminate"
      | "create-rejected-unknown-live-refund"
      | null;
    /** Present once the processor refused the creation for good. Absent on every other operation. */
    rejection?: WalletFundingRefundRejection | null;
    /** When the refusal was recorded. It does not move when the operation later changes. */
    rejectedAt?: string | null;
    /** The processor's complete list that showed the refused creation left no refund. */
    absenceEvidenceId?: string | null;
    /** What the processor said of a refund that failed or was cancelled after it had been paid. */
    failure?: Readonly<{ reason: string | null; balanceTransactionReference: string | null }> | null;
    /**
     * A success reported after the failure on record, not yet checked with the processor. It stays
     * until the processor has been read, and while it stays nothing is released or credited.
     */
    unverifiedSuccess?: Readonly<{ evidenceId: string; at: string }> | null;
    /**
     * Why a refused creation stays held although the list holds no refund for it: what the last
     * complete list showed of the payment's other refunds. `at` moves only when that changes.
     */
    otherRefunds?: Readonly<{
      foreignRefunds: readonly WalletFundingForeignRefund[];
      liveRefundTotal: string | null;
      evidenceId: string;
      at: string;
    }> | null;
    /** The last time an operator had a refused creation looked at again: who, why and when. */
    recheck?: Readonly<{ by: string; reason: string; at: string }> | null;
    /** The outside refunds an operator settled to end this refused creation: which, who, why and when. */
    outsideSettlement?: WalletFundingOutsideSettlement | null;
  }>;

export type WalletFundingRefundObservation = Readonly<{
  refundId: string;
  processorRefundReference: string;
  amount: string;
  currencyCode: "usd";
  status: WalletFundingRefundOperation["processorStatus"];
  evidenceId: string;
  at: string;
  /** Only a failed or cancelled refund carries these. */
  failureReason?: string | null;
  failureBalanceTransactionReference?: string | null;
}>;

export type WalletFundingRefundObservationConflict =
  | "refund_observation_conflict"
  | "refund_provider_reference_conflict"
  | "refund_submission_required"
  | "refund_terminal_outcome_conflict";

/** An operator's statement that they have taken a recorded matter on. It ends nothing by itself. */
export type WalletFundingRefundAttentionAcknowledgement = Readonly<{ by: string; reason: string; at: string }>;

export type WalletFundingRefundAttention = (
  | Readonly<{ reason: "reservation-after-refusal"; reservation: PrepaidRefundReservation; at: string }>
  | Readonly<{
      reason: WalletFundingRefundObservationConflict | "unknown-refund-identity";
      observation: Readonly<{
        refundId: string | null;
        processorRefundReference: string | null;
        amount: string | null;
        currencyCode: string | null;
        status: WalletFundingRefundOperation["processorStatus"];
        evidenceId: string;
        at: string;
      }>;
    }>
) &
  Readonly<{ acknowledgement?: WalletFundingRefundAttentionAcknowledgement | null }>;

/** The refund a recorded matter is about, when it names one. */
export function refundAttentionRefundId(attention: WalletFundingRefundAttention): string | null {
  return attention.reason === "reservation-after-refusal"
    ? attention.reservation.refundId
    : attention.observation.refundId;
}

export function refundAttentionKey(attention: WalletFundingRefundAttention): string {
  if (attention.reason === "reservation-after-refusal") {
    const r = attention.reservation;
    return JSON.stringify([
      attention.reason,
      r.accountId,
      r.fundingId,
      r.refundId,
      r.currencyCode,
      r.amount,
      r.reservationId,
    ]);
  }
  const o = attention.observation;
  return JSON.stringify([attention.reason, o.refundId, o.processorRefundReference, o.amount, o.currencyCode, o.status]);
}

/** Older persisted refusals used intent; replay must never submit those identities. */
export function normalizeRefundOperation(operation: WalletFundingRefundOperation): WalletFundingRefundOperation {
  return operation.status === "intent" && operation.exception === "authority-refused"
    ? { ...operation, status: "refused" }
    : operation;
}

function refuse(code: string): never {
  throw new PaymentsDomainError(code, code);
}

export function refundIntent(identity: PrepaidRefundIdentity, at: string): WalletFundingRefundOperation {
  return {
    ...identity,
    status: "intent",
    reservationId: null,
    processorRefundReference: null,
    providerIdempotencyKey: `payments:wallet-funding:${identity.fundingId}:refund:${identity.refundId}`,
    processorStatus: "unknown",
    outcomeEvidenceId: null,
    updatedAt: at,
    exception: null,
  };
}

export function reserveRefund(
  operation: WalletFundingRefundOperation,
  reservation: PrepaidRefundReservation,
  at: string,
): WalletFundingRefundOperation {
  if (!matchesPrepaidRefundIdentity(operation, reservation)) refuse("refund_identity_conflict");
  if (operation.reservationId !== null && operation.reservationId !== reservation.reservationId)
    refuse("refund_reservation_conflict");
  if (operation.status !== "intent") return operation;
  return { ...operation, reservationId: reservation.reservationId, status: "reserved", updatedAt: at, exception: null };
}

/** Only the caller that durably appends this transition may submit to the provider. */
export function claimRefundSubmission(
  operation: WalletFundingRefundOperation,
  at: string,
): WalletFundingRefundOperation {
  if (operation.status !== "reserved") return operation;
  if (!operation.reservationId) refuse("refund_reservation_required");
  return { ...operation, status: "submitting", updatedAt: at, exception: "provider-outcome-unknown" };
}

export function refundObservationConflict(
  operation: WalletFundingRefundOperation,
  observation: WalletFundingRefundObservation,
): WalletFundingRefundObservationConflict | null {
  if (
    observation.refundId !== operation.refundId ||
    observation.amount !== operation.amount ||
    observation.currencyCode !== operation.currencyCode ||
    !observation.processorRefundReference ||
    !observation.evidenceId
  )
    return "refund_observation_conflict";
  if (operation.processorRefundReference && operation.processorRefundReference !== observation.processorRefundReference)
    return "refund_provider_reference_conflict";
  if (!operation.reservationId || operation.status === "intent" || operation.status === "reserved")
    return "refund_submission_required";
  // A refund the processor refused to create was never given a reference. One that then reports as
  // paid or on its way contradicts the release and needs a person. For a refund with a reference, the processor's
  // own order is pending, then succeeded, then failed or cancelled, so a success that arrives after
  // a failure of the same reference is most likely only late. It is not a conflict by itself:
  // `observeRefund` keeps it until the processor has been read for that refund.
  const releasedWithoutRefund =
    (operation.status === "released" || operation.status === "failure-awaiting-release") &&
    operation.processorRefundReference === null;
  if (releasedWithoutRefund && observation.status !== "failed" && observation.status !== "cancelled")
    return "refund_terminal_outcome_conflict";
  return null;
}

export function observeRefund(
  operation: WalletFundingRefundOperation,
  observation: WalletFundingRefundObservation,
): WalletFundingRefundOperation {
  const conflict = refundObservationConflict(operation, observation);
  if (conflict) refuse(conflict);
  const success = operation.status === "committed" || operation.status === "success-awaiting-commit";
  const failed = observation.status === "failed" || observation.status === "cancelled";
  // A refund that was paid and then failed or was cancelled goes back to the balance as a credit.
  // It is never released: its reservation was, or is about to be, turned into a debit.
  if (success && failed) {
    return {
      ...operation,
      status: "failure-awaiting-credit",
      processorStatus: observation.status,
      outcomeEvidenceId: observation.evidenceId,
      failure: {
        reason: observation.failureReason ?? null,
        balanceTransactionReference: observation.failureBalanceTransactionReference ?? null,
      },
      updatedAt: observation.at,
      exception: null,
    };
  }
  // A success reported after the failure on record may only be late. It may also mean the money went
  // out after all, so it is kept until the processor has been read. It never changes the recorded
  // outcome, and while it is kept the failure is not settled.
  if (
    observation.status === "succeeded" &&
    operation.processorRefundReference !== null &&
    (operation.status === "released" ||
      operation.status === "failure-awaiting-release" ||
      operation.status === "failure-awaiting-credit" ||
      operation.status === "credited")
  )
    return operation.unverifiedSuccess
      ? operation
      : { ...operation, unverifiedSuccess: { evidenceId: observation.evidenceId, at: observation.at } };
  // Late observations cannot change durable terminal evidence.
  if (
    success ||
    operation.status === "released" ||
    operation.status === "failure-awaiting-release" ||
    operation.status === "failure-awaiting-credit" ||
    operation.status === "credited"
  )
    return operation;
  const status =
    observation.status === "succeeded"
      ? "success-awaiting-commit"
      : observation.status === "failed" || observation.status === "cancelled"
        ? "failure-awaiting-release"
        : observation.status;
  return {
    ...operation,
    status,
    processorStatus: observation.status,
    processorRefundReference: observation.processorRefundReference,
    outcomeEvidenceId: observation.evidenceId,
    updatedAt: observation.at,
    exception: status === "pending" ? "refund-pending" : status === "unknown" ? "provider-outcome-unknown" : null,
  };
}

/**
 * Ends the question a success after a recorded failure left open, once the processor has been read
 * for it. Only the question that was read is ended: one opened since stays for the next read.
 */
export function closeRefundSuccessCheck(
  operation: WalletFundingRefundOperation,
  evidenceId: string,
): WalletFundingRefundOperation {
  return operation.unverifiedSuccess?.evidenceId === evidenceId ? { ...operation, unverifiedSuccess: null } : operation;
}

function listedStatus(status: string): WalletFundingRefundOperation["processorStatus"] {
  return status === "succeeded" || status === "failed" || status === "pending"
    ? status
    : status === "canceled" || status === "cancelled"
      ? "cancelled"
      : "unknown";
}

/**
 * The refunds a complete list shows as paid or on their way although this funding has them on
 * record as not made or failed. Each is a contradiction a person has to look at: the money may have
 * gone to the card and back to the balance.
 */
export function listedRefundContradictions(
  fundingId: string,
  operations: Readonly<Record<string, WalletFundingRefundOperation>>,
  listed: readonly WalletFundingListedRefund[],
  evidenceId: string,
  at: string,
): readonly WalletFundingRefundAttention[] {
  return listed.flatMap((refund) => {
    const operation =
      refund.refundId !== null && refund.paymentId === fundingId && refund.purpose === "wallet-funding"
        ? operations[refund.refundId]
        : undefined;
    if (
      !operation ||
      !(
        operation.status === "released" ||
        operation.status === "failure-awaiting-release" ||
        operation.status === "failure-awaiting-credit" ||
        operation.status === "credited"
      )
    )
      return [];
    const status = listedStatus(refund.status);
    const contradicts =
      operation.processorRefundReference === null
        ? status !== "failed" && status !== "cancelled"
        : operation.processorRefundReference === refund.processorRefundReference && status === "succeeded";
    return contradicts
      ? [
          {
            reason: "refund_terminal_outcome_conflict" as const,
            observation: {
              refundId: operation.refundId,
              processorRefundReference: refund.processorRefundReference,
              amount: operation.amount,
              currencyCode: operation.currencyCode,
              status,
              evidenceId,
              at,
            },
          },
        ]
      : [];
  });
}

/**
 * Records a refused creation. Only the submission that is still open can be refused, and only an
 * answer that is definite is kept; the check that no refund was made then decides what follows.
 */
export function rejectRefundCreation(
  operation: WalletFundingRefundOperation,
  rejection: WalletFundingRefundRejection,
  at: string,
): WalletFundingRefundOperation {
  if (operation.status !== "submitting") return operation;
  if (!isDefiniteRefundRejection(rejection)) refuse("refund_rejection_not_definite");
  return {
    ...operation,
    status: "unknown",
    rejection,
    rejectedAt: at,
    updatedAt: at,
    exception: "create-rejected-proof-pending",
  };
}

/**
 * Records that a refused creation left no refund at the processor: its reservation may now be
 * released. It needs the recorded refusal and the id of the complete list that showed the absence.
 */
export function recordRefundNonExecution(
  operation: WalletFundingRefundOperation,
  absenceEvidenceId: string,
  at: string,
): WalletFundingRefundOperation {
  if (operation.status === "failure-awaiting-release" || operation.status === "released") return operation;
  if (operation.status !== "unknown" || !operation.rejection || operation.processorRefundReference !== null)
    refuse("refund_rejection_required");
  if (!absenceEvidenceId.trim()) refuse("refund_absence_evidence_required");
  return {
    ...operation,
    status: "failure-awaiting-release",
    absenceEvidenceId,
    updatedAt: at,
    exception: null,
    ...(operation.otherRefunds ? { otherRefunds: null } : {}),
  };
}

/** Every outside refund of the funding that was taken off the balance, by the processor's reference. */
export function settledOutsideRefunds(
  operations: Readonly<Record<string, WalletFundingRefundOperation>>,
): ReadonlyMap<string, string> {
  return new Map(
    Object.values(operations).flatMap((operation) =>
      operation.outsideSettlement?.settledAt
        ? operation.outsideSettlement.refunds.map((refund) => [refund.processorRefundReference, refund.amount] as const)
        : [],
    ),
  );
}

/**
 * Whether every live refund the list holds under this funding's own ids is one it has on record as
 * paid or on its way, for the same amount. Anything else is a difference nobody has explained yet.
 */
function ownListedRefundsExplained(
  fundingId: string,
  operations: Readonly<Record<string, WalletFundingRefundOperation>>,
  listed: readonly WalletFundingListedRefund[],
): boolean {
  const own = listed.filter(
    (refund) =>
      isLiveListedRefund(refund) &&
      refund.refundId !== null &&
      operations[refund.refundId] !== undefined &&
      refund.paymentId === fundingId &&
      refund.purpose === "wallet-funding",
  );
  return (
    new Set(own.map((refund) => refund.refundId)).size === own.length &&
    own.every((refund) => {
      const operation = operations[refund.refundId!]!;
      return (
        (operation.status === "submitting" ||
          operation.status === "pending" ||
          operation.status === "unknown" ||
          operation.status === "success-awaiting-commit" ||
          operation.status === "committed") &&
        !operation.rejection &&
        (operation.processorRefundReference === null ||
          operation.processorRefundReference === refund.processorRefundReference) &&
        refund.amount === operation.amount &&
        refund.currencyCode === operation.currencyCode
      );
    })
  );
}

/** Whether this is a refused creation that is still held, which is all an outside settlement can end. */
export function isHeldRefusedCreation(operation: WalletFundingRefundOperation): boolean {
  return (
    operation.status === "unknown" &&
    Boolean(operation.rejection && operation.reservationId) &&
    operation.processorRefundReference === null
  );
}

/** Whether two lists name the same refunds, in any order. */
export function sameRefundReferences(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((reference) => right.includes(reference));
}

/**
 * Records an operator's request to take outside refunds off the balance and so end this refused
 * creation. The named refunds must be the whole difference between the processor's complete list and
 * what this funding knows: each one paid, in the funding's currency, and none left out.
 */
export function requestOutsideSettlement(
  operation: WalletFundingRefundOperation,
  request: Readonly<{
    operations: Readonly<Record<string, WalletFundingRefundOperation>>;
    processorRefundReferences: readonly string[];
    listed: readonly WalletFundingListedRefund[];
    evidenceId: string;
    by: string;
    reason: string;
    at: string;
  }>,
): WalletFundingRefundOperation {
  const by = request.by.trim();
  const reason = request.reason.trim();
  const named = new Set(request.processorRefundReferences);
  if (!by || !reason) refuse("refund_outside_settlement_reason_required");
  if (named.size === 0 || named.size !== request.processorRefundReferences.length)
    refuse("refund_outside_settlement_refunds_required");
  if (!isHeldRefusedCreation(operation)) refuse("refund_outside_settlement_not_held");
  if (!request.evidenceId.trim()) refuse("refund_absence_evidence_required");
  if (
    !ownListedRefundsExplained(operation.fundingId, request.operations, request.listed) ||
    listedRefundContradictions(operation.fundingId, request.operations, request.listed, request.evidenceId, request.at)
      .length > 0
  )
    refuse("refund_outside_settlement_list_unexplained");
  const outside = unknownLiveRefunds(
    operation.fundingId,
    new Set(Object.keys(request.operations)),
    request.listed,
    new Set(settledOutsideRefunds(request.operations).keys()),
  );
  if (outside.length !== named.size || !outside.every((refund) => named.has(refund.processorRefundReference)))
    refuse("refund_outside_settlement_list_differs");
  const refunds = outside.map((refund) => {
    if (
      refund.status !== "succeeded" ||
      refund.currencyCode !== operation.currencyCode ||
      !refund.amount ||
      !/^\d+\.\d{2}$/.test(refund.amount) ||
      compareMoney(refund.amount, "0.00") <= 0
    )
      refuse("refund_outside_settlement_refund_not_paid");
    return { processorRefundReference: refund.processorRefundReference, amount: refund.amount };
  });
  return {
    ...operation,
    outsideSettlement: {
      refunds,
      by,
      reason,
      evidenceId: request.evidenceId,
      requestedAt: request.at,
      settledAt: null,
    },
  };
}

/**
 * Settlement refused `request` and changed nothing: the refund stays held as it was. A request
 * recorded since then is another one, whose answer is still to come, and it stays.
 */
export function dropOutsideSettlement(
  operation: WalletFundingRefundOperation,
  request: WalletFundingOutsideSettlement,
): WalletFundingRefundOperation {
  const recorded = operation.outsideSettlement;
  return recorded &&
    !recorded.settledAt &&
    recorded.requestedAt === request.requestedAt &&
    recorded.by === request.by &&
    recorded.evidenceId === request.evidenceId &&
    sameOutsideRefunds(recorded.refunds, request.refunds)
    ? { ...operation, outsideSettlement: null }
    : operation;
}

function sameOutsideRefunds(
  left: WalletFundingOutsideSettlement["refunds"],
  right: WalletFundingOutsideSettlement["refunds"],
): boolean {
  const key = (refund: WalletFundingOutsideSettlement["refunds"][number]) =>
    `${refund.processorRefundReference} ${refund.amount}`;
  return sameRefundReferences(left.map(key), right.map(key));
}

/**
 * Settlement answered `request`: the balance shows `refunds` taken off and the reservation released.
 * Only those are recorded as settled. When requests overlapped they can be the refunds of the other
 * one, and what this request named beyond them is still on the lot.
 */
export function completeOutsideSettlement(
  operation: WalletFundingRefundOperation,
  request: WalletFundingOutsideSettlement,
  refunds: WalletFundingOutsideSettlement["refunds"],
  at: string,
): WalletFundingRefundOperation {
  if (operation.outsideSettlement?.settledAt) return operation;
  if (!operation.rejection || refunds.length === 0) refuse("refund_terminal_authority_conflict");
  if (
    operation.status !== "unknown" &&
    operation.status !== "failure-awaiting-release" &&
    operation.status !== "released"
  )
    refuse("refund_terminal_authority_conflict");
  // Who asked and why are those of the request that named these refunds, when it is at hand.
  const recorded = operation.outsideSettlement;
  const asked =
    !sameOutsideRefunds(request.refunds, refunds) && recorded && sameOutsideRefunds(recorded.refunds, refunds)
      ? recorded
      : request;
  return {
    ...operation,
    status: "released",
    absenceEvidenceId: operation.absenceEvidenceId ?? asked.evidenceId,
    otherRefunds: null,
    exception: null,
    updatedAt: at,
    outsideSettlement: { ...asked, refunds, settledAt: at },
  };
}

export function settleRefundAuthority(
  operation: WalletFundingRefundOperation,
  outcome: "committed" | "released" | "credited",
  at: string,
): WalletFundingRefundOperation {
  if (operation.status === outcome) return operation;
  // Committing a refund that has since failed is still owed to Settlement, but it is not where the
  // operation ends: the credit is.
  if (outcome === "committed" && (operation.status === "failure-awaiting-credit" || operation.status === "credited"))
    return operation;
  const expected =
    outcome === "committed"
      ? "success-awaiting-commit"
      : outcome === "released"
        ? "failure-awaiting-release"
        : "failure-awaiting-credit";
  if (operation.status !== expected) refuse("refund_terminal_authority_conflict");
  return { ...operation, status: outcome, updatedAt: at, exception: null };
}
