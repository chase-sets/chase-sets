import { fundingRefundBefore, type WalletFundingState } from "../domain/domain";
import {
  refundAttentionRefundId,
  type WalletFundingRefundAttention,
  type WalletFundingRefundOperation,
} from "../domain/refund-operation";
import { walletFundingPaymentStarted } from "./runtime";

/**
 * What an account holder is shown of their own Wallet Fundings. Every member is named here, so a
 * member added to the funding, to a refund or to a recorded matter is not shown until it is added
 * to these views on purpose. The processor's refund ids and answers, evidence ids and anything an
 * operator wrote are for operators and are not here.
 */
export type AccountWalletFundingRefund = Readonly<{
  refundId: string;
  amount: string;
  status: WalletFundingRefundOperation["status"];
  exception: WalletFundingRefundOperation["exception"];
  updatedAt: string;
}>;

export function accountRefundView(operation: WalletFundingRefundOperation): AccountWalletFundingRefund {
  return {
    refundId: operation.refundId,
    amount: operation.amount,
    status: operation.status,
    exception: operation.exception,
    updatedAt: operation.updatedAt,
  };
}

/** A recorded matter as its account holder sees it: that one exists, for which refund, and since when. */
export function accountRefundAttentionView(attention: WalletFundingRefundAttention) {
  return {
    reason: attention.reason,
    refundId: refundAttentionRefundId(attention),
    status: attention.reason === "reservation-after-refusal" ? null : attention.observation.status,
    at: attention.reason === "reservation-after-refusal" ? attention.at : attention.observation.at,
  };
}

function accountQuoteView(quote: NonNullable<WalletFundingState["quote"]>) {
  const before = fundingRefundBefore(quote);
  return {
    fundingId: quote.fundingId,
    accountId: quote.accountId,
    requestedAmount: quote.requestedAmount,
    feeAmount: quote.feeAmount,
    grossAmount: quote.grossAmount,
    currencyCode: quote.currencyCode,
    quoteFingerprint: quote.quoteFingerprint,
    quotedAt: quote.quotedAt,
    savedInstrumentId: quote.savedInstrumentId,
    ...(quote.paymentMethodCategory ? { paymentMethodCategory: quote.paymentMethodCategory } : {}),
    ...(before !== null ? { refundBefore: new Date(before).toISOString() } : {}),
  };
}

/**
 * One funding as its account holder reads it, alone or in their list. `paymentStarted` tells a card
 * payment that was started from a quote nobody confirmed: the status alone can still say quoted.
 */
export function accountFundingListView(fundingId: string, state: WalletFundingState) {
  return {
    ...(state.quote ? accountQuoteView(state.quote) : {}),
    fundingId,
    status: state.status,
    paymentStarted: walletFundingPaymentStarted(state),
    ...(state.bankFailure && !state.capturedAt
      ? { bankFailure: state.bankFailure, bankFailedAt: state.bankFailedAt }
      : {}),
    refundedAmount: state.refundedAmount,
    capturedAt: state.capturedAt,
    refundAttention: (state.refundAttention ?? []).map(accountRefundAttentionView),
    refunds: Object.values(state.refunds).map(accountRefundView),
  };
}

/** The funding as returned when the account creates it or asks for it again. */
export function accountFundingView(state: WalletFundingState) {
  return {
    quote: state.quote ? accountQuoteView(state.quote) : null,
    status: state.status,
    processorPaymentReference: state.processorPaymentReference,
    processorRedirectUrl: state.processorRedirectUrl,
    submissionClaimed: state.submissionClaimed,
    capturedAt: state.capturedAt,
    refundedAmount: state.refundedAmount,
    refunds: Object.fromEntries(
      Object.values(state.refunds).map((operation) => [operation.refundId, accountRefundView(operation)]),
    ),
    refundAttention: (state.refundAttention ?? []).map(accountRefundAttentionView),
  };
}

/** The answer to the account's own refund request. */
export function accountRefundRequestView(operation: WalletFundingRefundOperation) {
  return {
    ...accountRefundView(operation),
    fundingId: operation.fundingId,
    accountId: operation.accountId,
    currencyCode: operation.currencyCode,
  };
}
