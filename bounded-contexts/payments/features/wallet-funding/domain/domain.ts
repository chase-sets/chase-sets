import type { DomainEvent } from "@chase-sets/event-core/domain";
import type { AccountId, TypedUlid } from "@chase-sets/primitives/typed-ids";
import {
  addMoney,
  compareMoney,
  normalizeMoneyAmount,
  PaymentsDomainError,
  subtractMoney,
} from "../../../support/runtime-support/common";
import {
  claimRefundSubmission,
  completeOutsideSettlement,
  dropOutsideSettlement,
  observeRefund,
  closeRefundSuccessCheck,
  listedRefundContradictions,
  recordRefundNonExecution,
  refundIntent,
  rejectRefundCreation,
  requestOutsideSettlement,
  reserveRefund,
  settledOutsideRefunds,
  settleRefundAuthority,
  type WalletFundingOutsideSettlement,
  normalizeRefundOperation,
  refundAttentionKey,
  refundAttentionRefundId,
  refundObservationConflict,
  refusedCreationCover,
  type WalletFundingListedRefund,
  type WalletFundingRefundAttention,
  type WalletFundingRefundOperation,
  type WalletFundingRefundObservation,
  type WalletFundingRefundRejection,
} from "./refund-operation";
import {
  matchesPrepaidRefundIdentity,
  type PrepaidRefundIdentity,
  type PrepaidRefundReservation,
} from "../api/prepaid-refund-authority";

export type WalletFundingId = TypedUlid<"wfp">;
export type WalletFundingStatus =
  | "quoted"
  | "pending-confirmation"
  | "authorized"
  | "captured"
  | "partially-refunded"
  | "refunded"
  | "disputed"
  | "failed"
  | "cancelled";
export type WalletFundingAmounts = Readonly<{
  fundingId: WalletFundingId;
  accountId: AccountId;
  requestedAmount: string;
  feeAmount: string;
  grossAmount: string;
  currencyCode: "usd";
}>;
export type WalletFundingQuote = WalletFundingAmounts &
  Readonly<{
    /** Absent on the original card-only history. */
    paymentMethodCategory?: "card" | "bank-account";
    quoteFingerprint: string;
    quotedAt: string;
    savedInstrumentId: string | null;
  }>;
/** A new bank refund must start before this instant. Cards have no local cutoff. */
export function fundingRefundBefore(quote: WalletFundingQuote): number | null {
  return quote.paymentMethodCategory === "bank-account" ? Date.parse(quote.quotedAt) + 180 * 86_400_000 : null;
}
export type WalletFundingFact = WalletFundingAmounts &
  Readonly<{
    processorPaymentReference: string | null;
    occurredAt: string;
  }>;
export type WalletFundingRefundFact = WalletFundingFact &
  Readonly<{
    refundId: string;
    refundAmount: string;
    reservationId: string;
    processorRefundReference: string;
    factId: string;
  }>;
/**
 * A Wallet Funding Refund Failure: a refund that was reported paid and that the processor then
 * failed or cancelled, so its money did not reach the card. It carries the paid refund's payload.
 */
export type WalletFundingRefundFailedFact = WalletFundingRefundFact &
  Readonly<{
    failureReason: string | null;
    failureBalanceTransactionReference: string | null;
  }>;
export type WalletFundingDisputeFact = WalletFundingFact &
  Readonly<{
    disputeId: string;
    lifecycle: "opened" | "won" | "lost";
    disputeAmount: string;
    disputeFeeAmount: string;
  }>;
export type WalletFundingState = Readonly<{
  bankFailure?: "insufficient-funds" | "account-unavailable" | "debit-refused";
  bankFailedAt?: string;
  quote: WalletFundingQuote | null;
  status: WalletFundingStatus | null;
  processorPaymentReference: string | null;
  processorRedirectUrl: string | null;
  submissionClaimed: boolean;
  capturedAt: string | null;
  refundedAmount: string;
  refunds: Readonly<Record<string, WalletFundingRefundOperation>>;
  refundAttention: readonly WalletFundingRefundAttention[];
  disputes: Readonly<Record<string, "opened" | "won" | "lost">>;
  fraudWarningIds: readonly string[];
}>;
export const initialWalletFundingState: WalletFundingState = {
  quote: null,
  status: null,
  processorPaymentReference: null,
  processorRedirectUrl: null,
  submissionClaimed: false,
  capturedAt: null,
  refundedAmount: "0.00",
  refunds: {},
  refundAttention: [],
  disputes: {},
  fraudWarningIds: [],
};
export type WalletFundingEvent =
  | DomainEvent<"payments.wallet-funding-quoted", WalletFundingQuote>
  | DomainEvent<"payments.wallet-funding-submission-claimed", Readonly<{ at: string }>>
  | DomainEvent<
      "payments.wallet-funding-created",
      Readonly<{ processorPaymentReference: string; processorRedirectUrl: string | null }>
    >
  | DomainEvent<"payments.wallet-funding-authorized", WalletFundingFact>
  | DomainEvent<"payments.wallet-funding-captured", WalletFundingFact>
  | DomainEvent<"payments.wallet-funding-failed", WalletFundingFact & Readonly<{ reason: string }>>
  | DomainEvent<"payments.wallet-funding-cancelled", WalletFundingFact>
  | DomainEvent<"payments.wallet-funding-refund-operation-recorded", WalletFundingRefundOperation>
  | DomainEvent<"payments.wallet-funding-refund-attention-recorded", WalletFundingRefundAttention>
  | DomainEvent<"payments.wallet-funding-refunded", WalletFundingRefundFact>
  | DomainEvent<"payments.wallet-funding-refund-failed", WalletFundingRefundFailedFact>
  | DomainEvent<"payments.wallet-funding-dispute-recorded", WalletFundingDisputeFact>
  | DomainEvent<"payments.wallet-funding-fraud-warning-recorded", WalletFundingFact & Readonly<{ warningId: string }>>;

export type WalletFundingCommand =
  | Readonly<{ type: "Quote"; quote: WalletFundingQuote }>
  | Readonly<{ type: "ClaimCreation"; at: string }>
  | Readonly<{ type: "FailUnsubmitted"; at: string }>
  /** The processor, asked long after its payment was to be created, holds none for this funding. */
  | Readonly<{ type: "FailNeverCreated"; at: string }>
  | Readonly<{ type: "RecordCreated"; processorPaymentReference: string; processorRedirectUrl: string | null }>
  | Readonly<{
      type: "ObserveFunding";
      outcome: "authorized" | "captured" | "failed" | "cancelled";
      processorPaymentReference: string;
      at: string;
      reason?: "stale_pending" | WalletFundingState["bankFailure"];
      /** A fresh processor read, not a webhook that could have arrived out of order. */
      processingNow?: boolean;
    }>
  | Readonly<{
      type: "RecordDispute";
      disputeId: string;
      lifecycle: "opened" | "won" | "lost";
      amount: string;
      feeAmount: string;
      at: string;
    }>
  | Readonly<{ type: "RecordFraudWarning"; warningId: string; at: string }>
  | Readonly<{ type: "RequestRefund"; identity: PrepaidRefundIdentity; at: string }>
  | Readonly<{ type: "ReserveRefund"; reservation: PrepaidRefundReservation; at: string }>
  | Readonly<{ type: "ClaimRefundSubmission"; refundId: string; at: string }>
  | Readonly<{ type: "ObserveRefund"; observation: WalletFundingRefundObservation }>
  | Readonly<{ type: "RecordRefundAttention"; attention: WalletFundingRefundAttention }>
  | Readonly<{ type: "RecordRefundRejection"; refundId: string; rejection: WalletFundingRefundRejection; at: string }>
  | Readonly<{
      type: "RecordRefundNonExecution";
      refundId: string;
      absenceEvidenceId: string;
      listedRefunds: readonly WalletFundingListedRefund[];
      at: string;
    }>
  | Readonly<{
      /** An operator had a refused creation looked at again. It records who and why, and settles nothing. */
      type: "RecordRefundRecheck";
      refundId: string;
      by: string;
      reason: string;
      at: string;
    }>
  | Readonly<{
      /** An operator asks to take the named outside refunds off the balance and so end this refused creation. */
      type: "RequestOutsideRefundSettlement";
      refundId: string;
      processorRefundReferences: readonly string[];
      listedRefunds: readonly WalletFundingListedRefund[];
      evidenceId: string;
      by: string;
      reason: string;
      at: string;
    }>
  | Readonly<{
      /** What Settlement answered to `request`. */
      type: "RecordOutsideRefundSettlement";
      refundId: string;
      request: WalletFundingOutsideSettlement;
      /** The refunds the balance shows taken off, or null when Settlement refused and changed nothing. */
      settledRefunds: WalletFundingOutsideSettlement["refunds"] | null;
      at: string;
    }>
  | Readonly<{
      /** An operator has taken on the recorded matter at `index` of the funding's attention list. */
      type: "AcknowledgeRefundAttention";
      index: number;
      by: string;
      reason: string;
      at: string;
    }>
  | Readonly<{
      /** What reading the processor said of a success that was reported after a recorded failure. */
      type: "RecordRefundSuccessCheck";
      refundId: string;
      /** The `evidenceId` of the kept success that was read for. Only that one is closed. */
      evidenceId: string;
      /** The processor's own succeeded refund when it confirms the success; null when it does not. */
      confirmed: WalletFundingRefundObservation | null;
      at: string;
    }>
  | Readonly<{
      type: "SettleRefundAuthority";
      refundId: string;
      outcome: "committed" | "released" | "credited";
      at: string;
    }>
  | Readonly<{
      type: "RecordRefundException";
      refundId: string;
      exception: WalletFundingRefundOperation["exception"];
      at: string;
    }>;

export function fundingRule(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PaymentsDomainError(code, code);
}
function fact(state: WalletFundingState, at: string): WalletFundingFact {
  fundingRule(state.quote, "funding_quote_required");
  const { fundingId, accountId, requestedAmount, feeAmount, grossAmount, currencyCode } = state.quote;
  return {
    fundingId,
    accountId,
    requestedAmount,
    feeAmount,
    grossAmount,
    currencyCode,
    processorPaymentReference: state.processorPaymentReference,
    occurredAt: at,
  };
}
function capturedStatus(state: WalletFundingState): WalletFundingStatus {
  return state.refundedAmount === state.quote?.requestedAmount
    ? "refunded"
    : state.refundedAmount === "0.00"
      ? "captured"
      : "partially-refunded";
}
export function evolveWalletFunding(state: WalletFundingState, event: WalletFundingEvent): WalletFundingState {
  switch (event.type) {
    case "payments.wallet-funding-quoted":
      return { ...state, quote: event.data, status: "quoted" };
    case "payments.wallet-funding-submission-claimed":
      return { ...state, submissionClaimed: true };
    case "payments.wallet-funding-created":
      return { ...state, ...event.data, status: state.status === "quoted" ? "pending-confirmation" : state.status };
    case "payments.wallet-funding-authorized":
      if (state.bankFailure) {
        const { bankFailure: _reason, bankFailedAt: _at, ...retry } = state;
        return { ...retry, status: "authorized" };
      }
      return { ...state, status: "authorized" };
    case "payments.wallet-funding-captured":
      return {
        ...state,
        capturedAt: event.data.occurredAt,
        status: Object.values(state.disputes).some((s) => s !== "won") ? "disputed" : capturedStatus(state),
      };
    case "payments.wallet-funding-failed":
      if (
        state.quote?.paymentMethodCategory === "bank-account" &&
        (event.data.reason === "insufficient-funds" ||
          event.data.reason === "account-unavailable" ||
          event.data.reason === "debit-refused")
      )
        return { ...state, status: "failed", bankFailure: event.data.reason, bankFailedAt: event.data.occurredAt };
      return { ...state, status: "failed" };
    case "payments.wallet-funding-cancelled":
      return { ...state, status: "cancelled" };
    case "payments.wallet-funding-refund-operation-recorded":
      return { ...state, refunds: { ...state.refunds, [event.data.refundId]: normalizeRefundOperation(event.data) } };
    case "payments.wallet-funding-refund-attention-recorded": {
      const entries = state.refundAttention ?? [];
      const at = entries.findIndex((entry) => refundAttentionKey(entry) === refundAttentionKey(event.data));
      if (at < 0) return { ...state, refundAttention: [...entries, event.data] };
      // The same matter again is not news. An operator's acknowledgement of it is kept, once, in place.
      const acknowledgement = event.data.acknowledgement;
      return acknowledgement && !entries[at]!.acknowledgement
        ? {
            ...state,
            refundAttention: entries.map((entry, index) => (index === at ? { ...entry, acknowledgement } : entry)),
          }
        : state;
    }
    case "payments.wallet-funding-refunded": {
      const next = { ...state, refundedAmount: addMoney(state.refundedAmount, event.data.refundAmount) };
      return { ...next, status: state.status === "disputed" ? "disputed" : capturedStatus(next) };
    }
    case "payments.wallet-funding-refund-failed": {
      // The refund did not reach the card, so it no longer counts as refunded.
      const next = { ...state, refundedAmount: subtractMoney(state.refundedAmount, event.data.refundAmount) };
      return { ...next, status: state.status === "disputed" ? "disputed" : capturedStatus(next) };
    }
    case "payments.wallet-funding-dispute-recorded": {
      const next = { ...state, disputes: { ...state.disputes, [event.data.disputeId]: event.data.lifecycle } };
      return {
        ...next,
        status: Object.values(next.disputes).some((s) => s !== "won") ? "disputed" : capturedStatus(next),
      };
    }
    case "payments.wallet-funding-fraud-warning-recorded":
      return { ...state, fraudWarningIds: [...state.fraudWarningIds, event.data.warningId] };
  }
}

/**
 * Why a refund's recorded failure must not be settled now. `contradicted`: a report that the refund
 * was paid, or is on its way, is on record against it, acknowledged or not. `unverified`: a success
 * was reported after the failure and the processor has not been read for it yet. Either way the money
 * may have gone to the card, so it is neither released nor credited to the balance.
 */
export function refundSettlementHold(
  state: WalletFundingState,
  refundId: string,
): "contradicted" | "unverified" | null {
  if (
    (state.refundAttention ?? []).some(
      (entry) => entry.reason === "refund_terminal_outcome_conflict" && refundAttentionRefundId(entry) === refundId,
    )
  )
    return "contradicted";
  return state.refunds[refundId]?.unverifiedSuccess ? "unverified" : null;
}

/**
 * Whether a funding is over without a charge: its payment was cancelled, or it ended without the
 * processor ever holding one. A failed funding that has a payment can still be paid on it.
 */
export function walletFundingClosed(state: WalletFundingState): boolean {
  return (
    !state.capturedAt &&
    (state.status === "cancelled" || (state.status === "failed" && state.processorPaymentReference === null))
  );
}

export function decideWalletFunding(
  state: WalletFundingState,
  command: WalletFundingCommand,
): readonly WalletFundingEvent[] {
  if (command.type === "Quote") {
    const quote = command.quote;
    fundingRule(
      quote.fundingId.startsWith("wfp_") && quote.accountId.startsWith("acc_") && quote.currencyCode === "usd",
      "funding_identity_invalid",
    );
    for (const key of ["requestedAmount", "feeAmount", "grossAmount"] as const) {
      fundingRule(
        normalizeMoneyAmount(quote[key], { fieldName: key, allowZero: key === "feeAmount" }) === quote[key],
        "funding_amount_invalid",
      );
    }
    fundingRule(
      addMoney(quote.requestedAmount, quote.feeAmount) === quote.grossAmount && quote.quoteFingerprint.length > 0,
      "funding_gross_invalid",
    );
    if (state.quote) {
      fundingRule(
        (state.quote.paymentMethodCategory ?? "card") === (quote.paymentMethodCategory ?? "card"),
        "funding_identity_conflict",
      );
      for (const key of [
        "fundingId",
        "accountId",
        "requestedAmount",
        "feeAmount",
        "grossAmount",
        "currencyCode",
        "quoteFingerprint",
        "savedInstrumentId",
      ] as const) {
        fundingRule(state.quote[key] === quote[key], "funding_identity_conflict");
      }
      return [];
    }
    return [{ type: "payments.wallet-funding-quoted", data: quote }];
  }
  fundingRule(state.quote, "funding_not_found");
  if (command.type === "ClaimCreation") {
    if (state.submissionClaimed) return [];
    fundingRule(state.status === "quoted", "funding_creation_terminal");
    return [{ type: "payments.wallet-funding-submission-claimed", data: { at: command.at } }];
  }
  if (command.type === "FailUnsubmitted") {
    if (state.submissionClaimed || state.status !== "quoted") return [];
    return [{ type: "payments.wallet-funding-failed", data: { ...fact(state, command.at), reason: "stale_pending" } }];
  }
  if (command.type === "FailNeverCreated") {
    // A payment recorded since the processor was asked stands.
    if (!state.submissionClaimed || state.processorPaymentReference || state.status !== "quoted") return [];
    return [{ type: "payments.wallet-funding-failed", data: { ...fact(state, command.at), reason: "never_created" } }];
  }
  if (command.type === "RecordCreated") {
    fundingRule(command.processorPaymentReference.trim(), "funding_provider_reference_required");
    if (state.processorPaymentReference) {
      fundingRule(
        state.processorPaymentReference === command.processorPaymentReference,
        "funding_provider_reference_conflict",
      );
      return [];
    }
    return [
      {
        type: "payments.wallet-funding-created",
        data: {
          processorPaymentReference: command.processorPaymentReference,
          processorRedirectUrl: command.processorRedirectUrl,
        },
      },
    ];
  }
  if (command.type === "ObserveFunding") {
    fundingRule(
      command.processorPaymentReference === state.processorPaymentReference,
      "funding_provider_reference_conflict",
    );
    if (command.outcome === "captured")
      return state.capturedAt ? [] : [{ type: "payments.wallet-funding-captured", data: fact(state, command.at) }];
    if (state.capturedAt || state.status === command.outcome || state.status === "cancelled") return [];
    if (state.status === "failed") {
      if (state.quote.paymentMethodCategory !== "bank-account") return [];
      if (command.outcome !== "cancelled" && !(command.outcome === "authorized" && command.processingNow)) return [];
    }
    if (command.outcome === "authorized")
      return [{ type: "payments.wallet-funding-authorized", data: fact(state, command.at) }];
    if (command.outcome === "failed")
      return [
        {
          type: "payments.wallet-funding-failed",
          data: { ...fact(state, command.at), reason: command.reason ?? "provider_failed" },
        },
      ];
    return [{ type: "payments.wallet-funding-cancelled", data: fact(state, command.at) }];
  }
  if (command.type === "RecordDispute") {
    const prior = state.disputes[command.disputeId];
    if (prior === command.lifecycle || (prior && prior !== "opened" && command.lifecycle === "opened")) return [];
    fundingRule(!prior || prior === "opened", "funding_dispute_outcome_conflict");
    const amount = normalizeMoneyAmount(command.amount, { fieldName: "Dispute principal" });
    const fee = normalizeMoneyAmount(command.feeAmount, { fieldName: "Dispute fee", allowZero: true });
    return [
      {
        type: "payments.wallet-funding-dispute-recorded",
        data: {
          ...fact(state, command.at),
          disputeId: command.disputeId,
          lifecycle: command.lifecycle,
          disputeAmount: amount,
          disputeFeeAmount: fee,
        },
      },
    ];
  }
  if (command.type === "RecordFraudWarning")
    return state.fraudWarningIds.includes(command.warningId)
      ? []
      : [
          {
            type: "payments.wallet-funding-fraud-warning-recorded",
            data: { ...fact(state, command.at), warningId: command.warningId },
          },
        ];
  if (command.type === "RequestRefund") {
    fundingRule(/^wfr_[A-Za-z0-9_-]{1,100}$/.test(command.identity.refundId), "refund_identity_invalid");
    const prior = state.refunds[command.identity.refundId];
    if (prior) {
      fundingRule(matchesPrepaidRefundIdentity(prior, command.identity), "refund_identity_conflict");
      return [];
    }
    fundingRule(
      command.identity.accountId === state.quote.accountId &&
        command.identity.fundingId === state.quote.fundingId &&
        command.identity.currencyCode === state.quote.currencyCode,
      "refund_identity_conflict",
    );
    fundingRule(state.status === "captured" || state.status === "partially-refunded", "funding_not_refundable");
    // A late reconciliation can record capture days after the debit. Start at the confirmed quote,
    // never at that later observation. Prior refund ids above still follow their original outcome.
    const before = fundingRefundBefore(state.quote);
    if (before !== null) fundingRule(Date.parse(command.at) < before, "funding_bank_refund_expired");
    const amount = normalizeMoneyAmount(command.identity.amount, { fieldName: "Refund amount" });
    fundingRule(amount === command.identity.amount, "refund_amount_invalid");
    // This is only a processor/principal cap. Settlement must separately reserve unspent money.
    const pending = Object.values(state.refunds)
      .filter((r) => r.status !== "released" && r.status !== "refused" && r.status !== "credited")
      .map((r) => r.amount)
      // Refunds made outside Payments and settled since went to the card out of the same principal.
      .concat([...settledOutsideRefunds(state.refunds).values()])
      .reduce((sum, amount) => addMoney(sum, amount), "0.00");
    fundingRule(
      compareMoney(addMoney(pending, amount), state.quote.requestedAmount) <= 0,
      "funding_refund_exceeds_requested",
    );
    return [
      { type: "payments.wallet-funding-refund-operation-recorded", data: refundIntent(command.identity, command.at) },
    ];
  }
  const attentionEvents = (attention: WalletFundingRefundAttention): readonly WalletFundingEvent[] =>
    (state.refundAttention ?? []).some((entry) => refundAttentionKey(entry) === refundAttentionKey(attention))
      ? []
      : [{ type: "payments.wallet-funding-refund-attention-recorded", data: attention }];
  if (command.type === "RecordRefundAttention") return attentionEvents(command.attention);
  if (command.type === "AcknowledgeRefundAttention") {
    const entry = (state.refundAttention ?? [])[command.index];
    fundingRule(Number.isInteger(command.index) && entry, "refund_attention_not_found");
    fundingRule(command.reason.trim() && command.by.trim(), "refund_attention_acknowledgement_invalid");
    // The first acknowledgement stands. The matter itself stays on record either way.
    return entry.acknowledgement
      ? []
      : [
          {
            type: "payments.wallet-funding-refund-attention-recorded",
            data: {
              ...entry,
              acknowledgement: { by: command.by.trim(), reason: command.reason.trim(), at: command.at },
            },
          },
        ];
  }
  const refundId =
    command.type === "ReserveRefund"
      ? command.reservation.refundId
      : command.type === "ObserveRefund"
        ? command.observation.refundId
        : command.refundId;
  const prior = state.refunds[refundId];
  if (command.type === "ObserveRefund") {
    const reason = prior ? refundObservationConflict(prior, command.observation) : "unknown-refund-identity";
    if (reason) return attentionEvents({ reason, observation: command.observation });
  }
  fundingRule(prior, "refund_not_found");
  if (command.type === "ReserveRefund" && prior.status === "refused") {
    reserveRefund(prior, command.reservation, command.at);
    return attentionEvents({ reason: "reservation-after-refusal", reservation: command.reservation, at: command.at });
  }
  if (command.type === "RecordRefundSuccessCheck") {
    const confirmed = command.confirmed;
    fundingRule(
      !confirmed ||
        (confirmed.refundId === refundId &&
          confirmed.status === "succeeded" &&
          confirmed.processorRefundReference === prior.processorRefundReference),
      "refund_success_check_invalid",
    );
    // A success the processor confirms is recorded whether or not the question is still open: another
    // reader may have closed it on an older answer. Recording the same contradiction again adds nothing.
    const closed = closeRefundSuccessCheck(prior, command.evidenceId);
    return [
      ...(confirmed ? attentionEvents({ reason: "refund_terminal_outcome_conflict", observation: confirmed }) : []),
      ...(closed === prior
        ? []
        : [{ type: "payments.wallet-funding-refund-operation-recorded" as const, data: closed }]),
    ];
  }
  if (command.type === "RecordRefundRecheck") {
    fundingRule(command.reason.trim() && command.by.trim(), "refund_recheck_reason_required");
    fundingRule(prior.rejection, "refund_recheck_not_applicable");
    return [
      {
        type: "payments.wallet-funding-refund-operation-recorded",
        data: { ...prior, recheck: { by: command.by.trim(), reason: command.reason.trim(), at: command.at } },
      },
    ];
  }
  if (command.type === "RequestOutsideRefundSettlement" || command.type === "RecordOutsideRefundSettlement") {
    const settled =
      command.type === "RequestOutsideRefundSettlement"
        ? requestOutsideSettlement(prior, {
            operations: state.refunds,
            processorRefundReferences: command.processorRefundReferences,
            listed: command.listedRefunds,
            evidenceId: command.evidenceId,
            by: command.by,
            reason: command.reason,
            at: command.at,
          })
        : command.settledRefunds
          ? completeOutsideSettlement(prior, command.request, command.settledRefunds, command.at)
          : dropOutsideSettlement(prior, command.request);
    return settled === prior ? [] : [{ type: "payments.wallet-funding-refund-operation-recorded", data: settled }];
  }
  // A complete list can also show that a refund on record as not made or failed was paid after all.
  const contradictions: readonly WalletFundingEvent[] =
    command.type === "RecordRefundNonExecution"
      ? listedRefundContradictions(
          state.quote.fundingId,
          state.refunds,
          command.listedRefunds,
          command.absenceEvidenceId,
          command.at,
        ).flatMap(attentionEvents)
      : [];
  if (
    command.type === "RecordRefundNonExecution" &&
    prior.status === "unknown" &&
    prior.rejection &&
    prior.processorRefundReference === null
  ) {
    const cover = refusedCreationCover({
      fundingId: state.quote.fundingId,
      requestedAmount: state.quote.requestedAmount,
      currencyCode: state.quote.currencyCode,
      amount: prior.amount,
      knownRefundIds: new Set(Object.keys(state.refunds)),
      settledOutsideReferences: new Set(settledOutsideRefunds(state.refunds).keys()),
      listed: command.listedRefunds,
    });
    if (cover.held) {
      // The payment holds a refund this funding did not make, or its live refunds do not leave this
      // amount covered. Money that went to the card by such a refund was never taken off the balance,
      // so the reservation stays. What the list showed is kept for an operator, and written again
      // only when it changes.
      const shown = { foreignRefunds: cover.foreignRefunds, liveRefundTotal: cover.liveRefundTotal };
      const before = prior.otherRefunds;
      // Compared member by member: a stored event is read back with its members in another order.
      const members = (refunds: typeof shown.foreignRefunds) =>
        JSON.stringify(
          refunds
            .map((refund) => [refund.processorRefundReference, refund.amount, refund.currencyCode, refund.status])
            .sort(),
        );
      const unchanged =
        before &&
        before.liveRefundTotal === shown.liveRefundTotal &&
        members(before.foreignRefunds) === members(shown.foreignRefunds);
      return [
        ...contradictions,
        ...(unchanged && prior.exception === "create-rejected-unknown-live-refund"
          ? []
          : [
              {
                type: "payments.wallet-funding-refund-operation-recorded" as const,
                data: {
                  ...prior,
                  exception: "create-rejected-unknown-live-refund" as const,
                  // What was shown before stays as it was shown, with its time, when nothing in it changed.
                  otherRefunds: unchanged
                    ? before
                    : { ...shown, evidenceId: command.absenceEvidenceId, at: command.at },
                  updatedAt: command.at,
                },
              },
            ]),
      ];
    }
  }
  if (
    command.type === "RecordRefundException" &&
    (prior.status === "committed" ||
      prior.status === "released" ||
      prior.status === "credited" ||
      prior.status === "refused" ||
      ((command.exception === "authority-refused" || command.exception === "malformed-grant") &&
        prior.status !== "intent"))
  )
    return [];
  const next =
    command.type === "ReserveRefund"
      ? reserveRefund(prior, command.reservation, command.at)
      : command.type === "ClaimRefundSubmission"
        ? claimRefundSubmission(prior, command.at)
        : command.type === "ObserveRefund"
          ? observeRefund(prior, command.observation)
          : command.type === "SettleRefundAuthority"
            ? settleRefundAuthority(prior, command.outcome, command.at)
            : command.type === "RecordRefundRejection"
              ? rejectRefundCreation(prior, command.rejection, command.at)
              : command.type === "RecordRefundNonExecution"
                ? recordRefundNonExecution(prior, command.absenceEvidenceId, command.at)
                : prior.exception === command.exception &&
                    !(prior.status === "submitting" && command.exception === "provider-outcome-unknown")
                  ? // The same exception again is not news: a pass that finds nothing new records nothing.
                    prior
                  : {
                      ...prior,
                      status:
                        prior.status === "intent" &&
                        (command.exception === "authority-refused" || command.exception === "malformed-grant")
                          ? ("refused" as const)
                          : prior.status === "submitting" && command.exception === "provider-outcome-unknown"
                            ? ("unknown" as const)
                            : prior.status,
                      exception: command.exception,
                      updatedAt: command.at,
                    };
  if (next === prior || JSON.stringify(next) === JSON.stringify(prior)) return [...contradictions];
  // A success reported again after its contradiction is on record opens no new question.
  if (
    command.type === "ObserveRefund" &&
    next.unverifiedSuccess &&
    !prior.unverifiedSuccess &&
    refundSettlementHold(state, refundId) === "contradicted"
  )
    return [];
  const events: WalletFundingEvent[] = [
    ...contradictions,
    { type: "payments.wallet-funding-refund-operation-recorded", data: next },
  ];
  if (next.status === "success-awaiting-commit" && prior.status !== "success-awaiting-commit") {
    fundingRule(next.reservationId && next.processorRefundReference, "refund_success_identity_required");
    events.push({
      type: "payments.wallet-funding-refunded",
      data: {
        ...fact(state, next.updatedAt),
        refundId,
        refundAmount: next.amount,
        reservationId: next.reservationId,
        processorRefundReference: next.processorRefundReference,
        factId: `payments.wallet-funding-refunded:${state.quote.fundingId}:${refundId}`,
      },
    });
  }
  if (
    next.status === "failure-awaiting-credit" &&
    (prior.status === "committed" || prior.status === "success-awaiting-commit")
  ) {
    // Written once, on the one step from paid to failed, and always after the paid refund's own fact.
    fundingRule(next.reservationId && next.processorRefundReference, "refund_failure_identity_required");
    events.push({
      type: "payments.wallet-funding-refund-failed",
      data: {
        ...fact(state, next.updatedAt),
        refundId,
        refundAmount: next.amount,
        reservationId: next.reservationId,
        processorRefundReference: next.processorRefundReference,
        failureReason: next.failure?.reason ?? null,
        failureBalanceTransactionReference: next.failure?.balanceTransactionReference ?? null,
        factId: `payments.wallet-funding-refund-failed:${state.quote.fundingId}:${refundId}`,
      },
    });
  }
  return events;
}
