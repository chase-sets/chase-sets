export type PrepaidRefundIdentity = Readonly<{
  accountId: string;
  fundingId: string;
  refundId: string;
  currencyCode: "usd";
  amount: string;
}>;

export type PrepaidRefundReservation = PrepaidRefundIdentity & Readonly<{ reservationId: string }>;

export type PrepaidRefundSuccess = PrepaidRefundReservation &
  Readonly<{
    processorRefundReference: string;
    processorPaymentReference: string;
    factId: string;
  }>;

/**
 * Why a reserved refund sent nothing. Either the processor made the refund and then reported it
 * failed or cancelled before it was ever paid, or it refused to make it and a complete list of the
 * payment's refunds showed none was made.
 */
export type PrepaidRefundNonExecution = PrepaidRefundReservation &
  (
    | Readonly<{
        evidence: "refund-failed";
        processorRefundReference: string;
        processorStatus: "failed" | "cancelled";
        evidenceId: string;
      }>
    | Readonly<{
        evidence: "create-rejected";
        providerRequestId: string;
        rejectionCode: string;
        absenceEvidenceId: string;
      }>
  );

/** A refund that was reported paid and that the processor then failed or cancelled. */
export type PrepaidRefundFailure = PrepaidRefundSuccess &
  Readonly<{
    failureReason: string | null;
    failureBalanceTransactionReference: string | null;
  }>;

/** Refunds Payments did not make, to be taken off the balance with the refused refund they kept on hold. */
export type PrepaidOutsideRefundSettlement = PrepaidRefundReservation &
  Readonly<{
    providerRequestId: string;
    rejectionCode: string;
    absenceEvidenceId: string;
    outsideRefunds: readonly Readonly<{ processorRefundReference: string; amount: string }>[];
    /** Debit Wallet Adjustments the operator says are about something else. */
    unrelatedAdjustmentIds: readonly string[];
    /** Changes nothing, and only asks whether the balance already shows the settlement. */
    confirmOnly: boolean;
  }>;

export type PrepaidOutsideRefundAnswer =
  /** `refunds` are the ones that came off the balance. Another request can have settled other ones first. */
  | Readonly<{
      outcome: "settled";
      refunds: readonly Readonly<{ processorRefundReference: string; amount: string }>[];
    }>
  | Readonly<{ outcome: "not-settled" }>
  | Readonly<{
      outcome: "refused";
      reason:
        | "insufficient-unspent"
        | "unavailable"
        | "identity-conflict"
        | "reservation-not-held"
        | "adjustment-review-required";
      adjustments: readonly Readonly<{
        adjustmentId: string | null;
        ledgerEntryId: string;
        amount: string;
        postedAt: string;
      }>[];
    }>;

/** Settlement is the sole money authority. A reservation is not a balance quote. */
export interface PrepaidRefundAuthority {
  reserve(
    identity: PrepaidRefundIdentity,
  ): Promise<
    | Readonly<{ outcome: "reserved"; reservation: PrepaidRefundReservation }>
    | Readonly<{ outcome: "refused"; reason: "insufficient-unspent" | "unavailable" | "identity-conflict" }>
  >;
  commit(success: PrepaidRefundSuccess): Promise<Readonly<{ outcome: "committed" }>>;
  release(nonExecution: PrepaidRefundNonExecution): Promise<Readonly<{ outcome: "released" }>>;
  /** Returns a committed refund's money to the balance, once, after the processor failed it. */
  credit(failure: PrepaidRefundFailure): Promise<Readonly<{ outcome: "credited" }>>;
  /** Takes outside refunds off the balance and releases the refund they kept on hold: both, once, or neither. */
  settleOutside(settlement: PrepaidOutsideRefundSettlement): Promise<PrepaidOutsideRefundAnswer>;
}

export const unavailablePrepaidRefundAuthority: PrepaidRefundAuthority = {
  reserve: async () => ({ outcome: "refused", reason: "unavailable" }),
  commit: async () => {
    throw new Error("prepaid_refund_authority_unavailable");
  },
  release: async () => {
    throw new Error("prepaid_refund_authority_unavailable");
  },
  credit: async () => {
    throw new Error("prepaid_refund_authority_unavailable");
  },
  settleOutside: async () => {
    throw new Error("prepaid_refund_authority_unavailable");
  },
};

export function matchesPrepaidRefundIdentity(value: PrepaidRefundIdentity, expected: PrepaidRefundIdentity): boolean {
  return (
    value.accountId === expected.accountId &&
    value.fundingId === expected.fundingId &&
    value.refundId === expected.refundId &&
    value.currencyCode === expected.currencyCode &&
    value.amount === expected.amount
  );
}

/** Validate an external port at runtime too; an incomplete or partial grant is never authority. */
export function parsePrepaidRefundReservation(
  value: unknown,
  expected: PrepaidRefundIdentity,
): PrepaidRefundReservation | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "accountId,amount,currencyCode,fundingId,refundId,reservationId")
    return null;
  if (
    record.accountId !== expected.accountId ||
    record.fundingId !== expected.fundingId ||
    record.refundId !== expected.refundId ||
    record.currencyCode !== expected.currencyCode ||
    record.amount !== expected.amount ||
    typeof record.reservationId !== "string" ||
    !record.reservationId.trim() ||
    record.reservationId.length > 200
  )
    return null;
  return {
    accountId: expected.accountId,
    fundingId: expected.fundingId,
    refundId: expected.refundId,
    currencyCode: expected.currencyCode,
    amount: expected.amount,
    reservationId: record.reservationId,
  };
}
