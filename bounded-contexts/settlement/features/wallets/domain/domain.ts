import { createHash } from "node:crypto";
import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import {
  decideStagingProofCredit,
  validateProofReceipt,
  type PostStagingProofCreditCommand,
  type StagingProofCreditPostedEvent,
  type StagingProofReceipt,
} from "./staging-proof-credit";
import type { AccountId, LedgerEntryId, OrderId, PaymentId, PayoutId } from "@chase-sets/primitives/typed-ids";
import {
  drawPrepaidPortions,
  evaluatePrepaidRefundCommit,
  evaluatePrepaidRefundFailureCredit,
  evaluatePrepaidRefundReservation,
  hasPendingPrepaidDispute,
  prepaidLotHeldAmount,
  prepaidLotRemainingAmount,
  prepaidLotReservedAmount,
  prepaidLotUnreservedAmount,
  prepaidRefundReservationId,
  prepaidSpendableAmount,
  type PrepaidSpendRule,
  subtractPrepaidPortions,
  sumPrepaidPortions,
  takePrepaidPortions,
  type PrepaidRefundRefusalReason,
  type WalletPrepaidDispute,
  type WalletPrepaidLot,
  type WalletPrepaidPortion,
  type WalletPrepaidRefundException,
  type WalletPrepaidRefundExceptionReason,
  type WalletPrepaidRefundReservation,
} from "./prepaid";
import {
  addMoney,
  assert,
  assertNever,
  compareMoney,
  ensureIsoTimestamp,
  normalizeCurrencyCode,
  normalizeLedgerEntryDirection,
  normalizeLedgerEntryFundsStatus,
  normalizeLedgerEntryKind,
  normalizeMoneyAmount,
  normalizeOptionalText,
  normalizeRequiredText,
  subtractMoney,
  type CurrencyCode,
  type LedgerEntryDirection,
  type LedgerEntryFundsStatus,
  type LedgerEntryKind,
} from "../../../support/runtime-support/common";

export type WalletLedgerEntry = Readonly<{
  ledgerEntryId: LedgerEntryId;
  kind: LedgerEntryKind;
  direction: LedgerEntryDirection;
  amount: string;
  currencyCode: CurrencyCode;
  fundsStatus: LedgerEntryFundsStatus;
  orderId: OrderId | null;
  paymentId: PaymentId | null;
  payoutId: PayoutId | null;
  description: string | null;
  postedAt: string;
  availableAt: string | null;
  /** The part of `amount` that moved Prepaid Balance instead of available balance. Absent when none did. */
  prepaidPortions?: readonly WalletPrepaidPortion[];
  /** The earlier spend whose prepaid money this credit gave back. Absent when it gave none back. */
  refundOfLedgerEntryId?: LedgerEntryId;
}>;

export type WalletNegativeBalanceStatus = "in-good-standing" | "negative" | "collections";

/**
 * Why a spend hold was released. `payment-captured` converts a checkout hold to
 * the final balance-credit debit (the debit ledger entry is what actually moves
 * the money), and `channel-label-purchased` is recorded together with the debit
 * for the bought label. The other reasons simply return the reserved amount to
 * spendable availability without moving money.
 */
export type WalletSpendHoldReleaseReason =
  | "payment-captured"
  | "payment-failed"
  | "payment-cancelled"
  | "channel-label-purchased"
  | "label-purchase-failed"
  | "expired";

export type WalletSpendHoldStatus = "active" | "released";

/** Lifetime before an ordinary spend hold becomes eligible for the expiry sweep. */
const DEFAULT_SPEND_HOLD_TTL_MS = 72 * 60 * 60 * 1000;

export function balanceCreditHoldId(paymentId: string): string {
  return `hold_balance_credit_${paymentId}`;
}

/** The capture debit of the wallet balance a payment applied. */
export function balanceCreditLedgerEntryId(paymentId: string): LedgerEntryId {
  return `led_balance_credit_${paymentId}` as LedgerEntryId;
}

const BALANCE_CREDIT_REFUND_ENTRY_PREFIX = "led_balance_credit_refund_";

/** The credit that returns applied wallet balance for one refund of a payment. */
export function balanceCreditRefundLedgerEntryId(paymentId: string, refundId: string): LedgerEntryId {
  return `${BALANCE_CREDIT_REFUND_ENTRY_PREFIX}${paymentId}_${refundId}` as LedgerEntryId;
}

/** The only computation of when a spend hold placed at `placedAt` expires, for placement and for restored expiry. */
export function spendHoldExpiresAt(placedAt: string): string {
  return new Date(Date.parse(placedAt) + DEFAULT_SPEND_HOLD_TTL_MS).toISOString();
}

/**
 * A reservation ("spend hold") placed on wallet credit at checkout / payment
 * creation, before the balance-credit debit posts at capture. Holds reduce the
 * balance available to spend (and to pay out) without changing
 * `availableBalanceAmount` -- only ledger entries move real money. The hold
 * exists so two concurrent checkouts cannot both apply the same credit: the
 * decider reserves against `availableBalanceAmount - heldBalanceAmount`, and the
 * runtime commits under optimistic concurrency so a losing concurrent hold
 * re-reads the winner's reservation.
 */
export type WalletSpendHold = Readonly<{
  holdId: string;
  paymentId: PaymentId | null;
  amount: string;
  currencyCode: CurrencyCode;
  status: WalletSpendHoldStatus;
  placedAt: string;
  expiresAt: string | null;
  releasedAt: string | null;
  releaseReason: WalletSpendHoldReleaseReason | null;
  /**
   * Prepaid money this hold still sets aside, by lot. Absent on a hold that reserves available
   * balance only, which is every hold placed before Prepaid Balance existed.
   */
  prepaidPortions?: readonly WalletPrepaidPortion[];
  /** The part of `amount` reserved from available balance. Absent means all of it. */
  availableAmount?: string;
}>;

export type WalletState = Readonly<{
  stagingProofCredits: readonly StagingProofReceipt[];
  accountId: AccountId | null;
  currencyCode: CurrencyCode | null;
  pendingBalanceAmount: string;
  availableBalanceAmount: string;
  /** Sum of active buyer-spend holds; reduces spendable/payable availability without moving money. */
  heldBalanceAmount: string;
  totalCreditedAmount: string;
  totalDebitedAmount: string;
  negativeBalanceStatus: WalletNegativeBalanceStatus;
  negativeBalanceStartedAt: string | null;
  collectionsEscalatedAt: string | null;
  entries: readonly WalletLedgerEntry[];
  spendHolds: readonly WalletSpendHold[];
  /**
   * Money added by card that has not been spent, refunded or clawed back: the sum of what is left in
   * `prepaidLots`. It is never part of `availableBalanceAmount`, never pending and never paid out.
   */
  prepaidBalanceAmount: string;
  prepaidLots: readonly WalletPrepaidLot[];
  prepaidRefundReservations: readonly WalletPrepaidRefundReservation[];
  prepaidDisputes: readonly WalletPrepaidDispute[];
  prepaidRefundExceptions: readonly WalletPrepaidRefundException[];
  openedAt: string | null;
  updatedAt: string | null;
}>;

export const initialWalletState: WalletState = {
  stagingProofCredits: [],
  accountId: null,
  currencyCode: null,
  pendingBalanceAmount: "0.00",
  availableBalanceAmount: "0.00",
  heldBalanceAmount: "0.00",
  totalCreditedAmount: "0.00",
  totalDebitedAmount: "0.00",
  negativeBalanceStatus: "in-good-standing",
  negativeBalanceStartedAt: null,
  collectionsEscalatedAt: null,
  entries: [],
  spendHolds: [],
  prepaidBalanceAmount: "0.00",
  prepaidLots: [],
  prepaidRefundReservations: [],
  prepaidDisputes: [],
  prepaidRefundExceptions: [],
  openedAt: null,
  updatedAt: null,
};

/**
 * Spendable balance for new spend holds: unreserved Prepaid Balance plus available balance, less
 * what holds already reserve from available, floored at zero. Money owed (a negative available
 * balance) comes off what prepaid money can buy.
 */
export function walletSpendableBalanceAmount(state: WalletState, rule?: PrepaidSpendRule): string {
  const spendable = subtractMoney(
    addMoney(prepaidSpendableAmount(state, rule), state.availableBalanceAmount),
    state.heldBalanceAmount,
  );
  return compareMoney(spendable, "0.00") > 0 ? spendable : "0.00";
}

function minMoney(left: string, right: string) {
  return compareMoney(left, right) <= 0 ? left : right;
}

export type OpenWalletCommand = Readonly<{
  type: "OpenWallet";
  accountId: AccountId;
  currencyCode: CurrencyCode;
  openedAt: string;
}>;

export type PostLedgerEntryCommand = Readonly<{
  type: "PostLedgerEntry";
  ledgerEntryId: LedgerEntryId;
  kind: LedgerEntryKind;
  direction: LedgerEntryDirection;
  amount: string;
  currencyCode: CurrencyCode;
  fundsStatus: LedgerEntryFundsStatus;
  orderId?: OrderId | null;
  paymentId?: PaymentId | null;
  payoutId?: PayoutId | null;
  description?: string | null;
  postedAt: string;
  allowNegativeBalance?: boolean;
  /**
   * Marks an available debit as a wallet spend, which uses Prepaid Balance before available balance.
   * While the named hold is active the debit uses exactly what that hold reserved. Otherwise it uses
   * unreserved prepaid money, oldest lot first, and then available balance. A debit larger than
   * its hold takes the excess the same way. Money that still waits under `prepaidSpendRule` comes last,
   * after the available balance no other hold reserves.
   */
  spendHoldId?: string;
  /**
   * Marks an available debit that has no hold as a wallet spend: it uses unreserved prepaid money,
   * oldest lot first, and then available balance. A debit without this and without `spendHoldId`
   * never uses Prepaid Balance.
   */
  spendFromPrepaid?: boolean;
  /** When each lot's money can first be spent. It decides a wallet spend and is not recorded. */
  prepaidSpendRule?: PrepaidSpendRule;
  /**
   * Marks an available credit as the return of an earlier spend. What that spend took from Prepaid
   * Balance goes back to the same lots first, so returned prepaid money never becomes payable.
   */
  refundOfLedgerEntryId?: LedgerEntryId;
}>;

export type MarkLedgerEntryAvailableCommand = Readonly<{
  type: "MarkLedgerEntryAvailable";
  ledgerEntryId: LedgerEntryId;
  availableAt: string;
}>;

export type CreditSellerCaptureCommand = Readonly<{
  type: "CreditSellerCapture";
  kind: "sale" | "rebate";
  amount: string;
  currencyCode: CurrencyCode;
  orderId: OrderId;
  paymentId: PaymentId;
  postedAt: string;
}>;

export type EvaluateNegativeBalanceCollectionsCommand = Readonly<{
  type: "EvaluateNegativeBalanceCollections";
  collectionsThresholdAmount: string;
  collectionsGracePeriodDays: number;
  evaluatedAt: string;
}>;

export type PlaceSpendHoldCommand = Readonly<{
  type: "PlaceSpendHold";
  holdId: string;
  paymentId?: PaymentId | null;
  amount: string;
  currencyCode: CurrencyCode;
  placedAt: string;
  expiresAt?: string | null;
  /**
   * Hold the whole amount or nothing. Checkout takes whatever part of the balance is left and
   * charges the rest elsewhere; a purchase with no other funding must never start part-paid.
   */
  fullAmountOnly?: boolean;
  /** When each lot's money can first be spent. It decides this hold and is not recorded. */
  prepaidSpendRule?: PrepaidSpendRule;
}>;

/**
 * Charges a purchase against the hold placed for it. The hold's release and the debit are one
 * decision, so the money is never spendable in between. The purchase has already happened, so a
 * hold that expired first does not stop the charge: it posts even below zero. An active hold decides
 * where the money comes from, as for `spendHoldId`.
 */
export type ChargeSpendHoldCommand = Readonly<{
  type: "ChargeSpendHold";
  holdId: string;
  ledgerEntryId: LedgerEntryId;
  amount: string;
  currencyCode: CurrencyCode;
  reason: "channel-label-purchased";
  description: string;
  chargedAt: string;
  /** When each lot's money can first be spent. It decides what the hold does not cover and is not recorded. */
  prepaidSpendRule?: PrepaidSpendRule;
}>;

/**
 * Returns wallet balance a payment applied, for one refund of that payment. It posts at most once
 * per refund, and a payment's refunds together never return more than its capture debited.
 */
export type RefundBalanceCreditCommand = Readonly<{
  type: "RefundBalanceCredit";
  paymentId: PaymentId;
  refundId: string;
  amount: string;
  currencyCode: CurrencyCode;
  refundedAt: string;
}>;

export type ReleaseSpendHoldCommand = Readonly<{
  type: "ReleaseSpendHold";
  holdId: string;
  reason: WalletSpendHoldReleaseReason;
  releasedAt: string;
}>;

export type RetireSpendHoldCommand = Readonly<{
  type: "RetireSpendHold";
  accountId: AccountId;
  paymentId: PaymentId;
  holdId: string;
  reason: "payment-cancelled";
  retiredAt: string;
}>;

export type SetSpendHoldExpiryCommand = Readonly<{
  type: "SetSpendHoldExpiry";
  holdId: string;
  setAt: string;
}>;

/** Credits one captured Wallet Funding Payment to Prepaid Balance as its own lot, once per funding. */
export type CreditPrepaidFundingCommand = Readonly<{
  type: "CreditPrepaidFunding";
  fundingId: string;
  requestedAmount: string;
  feeAmount: string;
  grossAmount: string;
  currencyCode: CurrencyCode;
  capturedAt: string;
}>;

/** Sets aside part of one lot for one refund to the card, or changes nothing when it cannot. */
export type ReservePrepaidRefundCommand = Readonly<{
  type: "ReservePrepaidRefund";
  fundingId: string;
  refundId: string;
  amount: string;
  currencyCode: CurrencyCode;
  reservedAt: string;
}>;

/** Turns a refund the processor paid into the one debit of its reservation, or records why it cannot. */
export type CommitPrepaidRefundCommand = Readonly<{
  type: "CommitPrepaidRefund";
  reservationId: string;
  fundingId: string;
  refundId: string;
  amount: string;
  currencyCode: CurrencyCode;
  factId: string;
  committedAt: string;
  /** The processor's refund that was paid. Kept so only a failure of that refund can be credited. */
  processorRefundReference?: string;
}>;

/**
 * Why a reserved refund is known not to have happened: the processor made it and then reported it
 * failed or cancelled before it was paid, or it refused to make it and its complete list of the
 * payment's refunds held none for it.
 */
export type PrepaidRefundNonExecutionEvidence =
  | Readonly<{ evidence?: "refund-failed"; processorStatus: "failed" | "cancelled"; evidenceId: string }>
  | Readonly<{
      evidence: "create-rejected";
      providerRequestId: string;
      rejectionCode: string;
      absenceEvidenceId: string;
    }>;

/** Ends a reservation whose refund is known not to have happened. Never undoes a committed refund. */
export type ReleasePrepaidRefundCommand = Readonly<{
  type: "ReleasePrepaidRefund";
  reservationId: string;
  fundingId: string;
  refundId: string;
  amount: string;
  releasedAt: string;
}> &
  PrepaidRefundNonExecutionEvidence;

/**
 * Returns to its lot, once, the money of a committed refund that the processor then failed or
 * cancelled, or records why it cannot. The card fee was never part of the lot and is not returned.
 */
export type CreditPrepaidRefundFailureCommand = Readonly<{
  type: "CreditPrepaidRefundFailure";
  reservationId: string;
  fundingId: string;
  refundId: string;
  amount: string;
  currencyCode: CurrencyCode;
  processorRefundReference: string;
  failureReason: string | null;
  failureBalanceTransactionReference: string | null;
  factId: string;
  creditedAt: string;
}>;

/**
 * Settles refunds of one funding that were made at the processor and not by Payments, and with them
 * ends the reservation of the refused refund they kept on hold: each outside refund comes off the
 * lot, and the reservation is released. All of it happens or none of it.
 */
export type SettleOutsidePrepaidRefundsCommand = Readonly<{
  type: "SettleOutsidePrepaidRefunds";
  fundingId: string;
  currencyCode: CurrencyCode;
  /** The refused refund's reservation, with the evidence that its creation made no refund. */
  held: Readonly<{
    reservationId: string;
    refundId: string;
    amount: string;
    providerRequestId: string;
    rejectionCode: string;
    absenceEvidenceId: string;
  }>;
  outsideRefunds: readonly Readonly<{ processorRefundReference: string; amount: string }>[];
  /**
   * The debit Wallet Adjustments since the funding that are known not to stand for these refunds.
   * One that is not named here refuses the settlement, so the same refund is never taken off twice.
   */
  reviewedAdjustmentEntryIds: readonly string[];
  settledAt: string;
}>;

/** Records a card dispute the account lost, with the amounts the processor took back. */
export type RecordPrepaidDisputeLostCommand = Readonly<{
  type: "RecordPrepaidDisputeLost";
  disputeId: string;
  fundingId: string;
  disputeAmount: string;
  disputeFeeAmount: string;
  currencyCode: CurrencyCode;
  recordedAt: string;
}>;

export type WalletCommand =
  | PostStagingProofCreditCommand
  | OpenWalletCommand
  | PostLedgerEntryCommand
  | CreditSellerCaptureCommand
  | MarkLedgerEntryAvailableCommand
  | EvaluateNegativeBalanceCollectionsCommand
  | PlaceSpendHoldCommand
  | ChargeSpendHoldCommand
  | RefundBalanceCreditCommand
  | ReleaseSpendHoldCommand
  | RetireSpendHoldCommand
  | SetSpendHoldExpiryCommand
  | CreditPrepaidFundingCommand
  | ReservePrepaidRefundCommand
  | CommitPrepaidRefundCommand
  | ReleasePrepaidRefundCommand
  | CreditPrepaidRefundFailureCommand
  | SettleOutsidePrepaidRefundsCommand
  | RecordPrepaidDisputeLostCommand;

export type WalletOpenedEvent = DomainEvent<
  "settlement.wallet.opened",
  Readonly<{
    accountId: AccountId;
    currencyCode: CurrencyCode;
    openedAt: string;
  }>
>;

export type WalletLedgerEntryPostedEvent = DomainEvent<
  "settlement.wallet.ledger-entry-posted",
  Readonly<{
    accountId: AccountId;
    ledgerEntryId: LedgerEntryId;
    kind: LedgerEntryKind;
    direction: LedgerEntryDirection;
    amount: string;
    currencyCode: CurrencyCode;
    fundsStatus: LedgerEntryFundsStatus;
    orderId: OrderId | null;
    paymentId: PaymentId | null;
    payoutId: PayoutId | null;
    description: string | null;
    postedAt: string;
    /**
     * The part of `amount` that moved Prepaid Balance, by lot: spent by a debit, returned by a
     * credit. Only the rest moved available balance. Absent when all of it did.
     */
    prepaidPortions?: readonly WalletPrepaidPortion[];
    /** The active hold whose reserved prepaid money `prepaidPortions` used up. */
    spendHoldId?: string;
    /** The earlier spend whose prepaid money `prepaidPortions` gave back. */
    refundOfLedgerEntryId?: LedgerEntryId;
  }>
>;

export type WalletLedgerEntryAvailableEvent = DomainEvent<
  "settlement.wallet.ledger-entry-available-recorded",
  Readonly<{
    accountId: AccountId;
    ledgerEntryId: LedgerEntryId;
    amount: string;
    availableAt: string;
    /** Present when a pending debit cleared: it takes its amount from available balance. Absent for a credit. */
    direction?: "debit";
  }>
>;

export type WalletNegativeBalanceEnteredEvent = DomainEvent<
  "settlement.wallet.negative-balance-entered",
  Readonly<{
    accountId: AccountId;
    balanceAmount: string;
    enteredAt: string;
  }>
>;

export type WalletNegativeBalanceCollectionsOpenedEvent = DomainEvent<
  "settlement.wallet.negative-balance-collections-opened",
  Readonly<{
    accountId: AccountId;
    balanceAmount: string;
    negativeSince: string;
    thresholdAmount: string;
    gracePeriodDays: number;
    openedAt: string;
  }>
>;

export type WalletNegativeBalanceRecoveredEvent = DomainEvent<
  "settlement.wallet.negative-balance-recovered",
  Readonly<{
    accountId: AccountId;
    balanceAmount: string;
    recoveredAt: string;
  }>
>;

export type WalletSpendHoldPlacedEvent = DomainEvent<
  "settlement.wallet.spend-hold-placed",
  Readonly<{
    accountId: AccountId;
    holdId: string;
    paymentId: PaymentId | null;
    amount: string;
    currencyCode: CurrencyCode;
    placedAt: string;
    expiresAt: string | null;
    /** The part of `amount` reserved from Prepaid Balance, by lot. Absent when all of it is available balance. */
    prepaidPortions?: readonly WalletPrepaidPortion[];
  }>
>;

export type WalletSpendHoldReleasedEvent = DomainEvent<
  "settlement.wallet.spend-hold-released",
  Readonly<{
    accountId: AccountId;
    holdId: string;
    paymentId: PaymentId | null;
    amount: string;
    reason: WalletSpendHoldReleaseReason;
    releasedAt: string;
  }>
>;

export type WalletSpendHoldRetiredEvent = DomainEvent<
  "settlement.wallet.spend-hold-retired.v1",
  Readonly<{
    accountId: AccountId;
    holdId: string;
    paymentId: PaymentId;
    currencyCode: CurrencyCode;
    reason: "payment-cancelled";
    retiredAt: string;
  }>
>;

export type WalletSpendHoldExpirySetEvent = DomainEvent<
  "settlement.wallet.spend-hold-expiry-set.v1",
  Readonly<{ accountId: AccountId; holdId: string; expiresAt: string; setAt: string }>
>;

export type WalletPrepaidFundedEvent = DomainEvent<
  "settlement.wallet.prepaid-funded.v1",
  Readonly<{
    accountId: AccountId;
    fundingId: string;
    ledgerEntryId: LedgerEntryId;
    requestedAmount: string;
    feeAmount: string;
    grossAmount: string;
    currencyCode: CurrencyCode;
    capturedAt: string;
  }>
>;

export type WalletPrepaidRefundReservedEvent = DomainEvent<
  "settlement.wallet.prepaid-refund-reserved.v1",
  Readonly<{
    accountId: AccountId;
    reservationId: string;
    fundingId: string;
    refundId: string;
    amount: string;
    currencyCode: CurrencyCode;
    reservedAt: string;
  }>
>;

export type WalletPrepaidRefundCommittedEvent = DomainEvent<
  "settlement.wallet.prepaid-refund-committed.v1",
  Readonly<{
    accountId: AccountId;
    reservationId: string;
    fundingId: string;
    refundId: string;
    ledgerEntryId: LedgerEntryId;
    amount: string;
    currencyCode: CurrencyCode;
    factId: string;
    committedAt: string;
    /** Absent on a commit that did not name the processor's refund. Such a refund is never credited. */
    processorRefundReference?: string;
  }>
>;

/**
 * A release on the processor's report of a failed or cancelled refund keeps the shape it always had,
 * with no `evidence` field. A release after a refused creation carries `evidence` and its proof.
 */
export type WalletPrepaidRefundReleaseEvidence =
  | Readonly<{ evidence?: undefined; processorStatus: "failed" | "cancelled"; evidenceId: string }>
  | Readonly<{
      evidence: "create-rejected";
      providerRequestId: string;
      rejectionCode: string;
      absenceEvidenceId: string;
    }>;

export type WalletPrepaidRefundReleasedEvent = DomainEvent<
  "settlement.wallet.prepaid-refund-released.v1",
  Readonly<{
    accountId: AccountId;
    reservationId: string;
    fundingId: string;
    refundId: string;
    amount: string;
    releasedAt: string;
  }> &
    WalletPrepaidRefundReleaseEvidence
>;

/** A committed refund the processor then failed or cancelled: its money is back in its lot. */
export type WalletPrepaidRefundFailureCreditedEvent = DomainEvent<
  "settlement.wallet.prepaid-refund-failure-credited.v1",
  Readonly<{
    accountId: AccountId;
    reservationId: string;
    fundingId: string;
    refundId: string;
    ledgerEntryId: LedgerEntryId;
    amount: string;
    currencyCode: CurrencyCode;
    processorRefundReference: string;
    failureReason: string | null;
    failureBalanceTransactionReference: string | null;
    factId: string;
    creditedAt: string;
  }>
>;

export type WalletPrepaidRefundExceptionRecordedEvent = DomainEvent<
  "settlement.wallet.prepaid-refund-exception-recorded.v1",
  Readonly<{
    accountId: AccountId;
    reservationId: string;
    fundingId: string;
    refundId: string;
    amount: string;
    factId: string;
    reason: WalletPrepaidRefundExceptionReason;
    recordedAt: string;
  }>
>;

export type WalletPrepaidDisputeLostRecordedEvent = DomainEvent<
  "settlement.wallet.prepaid-dispute-lost-recorded.v1",
  Readonly<{
    accountId: AccountId;
    disputeId: string;
    fundingId: string;
    disputeAmount: string;
    disputeFeeAmount: string;
    currencyCode: CurrencyCode;
    recordedAt: string;
  }>
>;

/**
 * A lost dispute taken back. `prepaidPortions` is what came out of Prepaid Balance; the rest of the
 * disputed amount and the dispute fee are ordinary ledger entries against available balance, posted
 * in the same decision.
 */
export type WalletPrepaidClawedBackEvent = DomainEvent<
  "settlement.wallet.prepaid-clawed-back.v1",
  Readonly<{
    accountId: AccountId;
    disputeId: string;
    fundingId: string;
    ledgerEntryId: LedgerEntryId;
    disputeAmount: string;
    disputeFeeAmount: string;
    prepaidPortions: readonly WalletPrepaidPortion[];
    availableAmount: string;
    currencyCode: CurrencyCode;
    appliedAt: string;
  }>
>;

export type WalletEvent =
  | StagingProofCreditPostedEvent
  | WalletOpenedEvent
  | WalletLedgerEntryPostedEvent
  | WalletLedgerEntryAvailableEvent
  | WalletNegativeBalanceEnteredEvent
  | WalletNegativeBalanceCollectionsOpenedEvent
  | WalletNegativeBalanceRecoveredEvent
  | WalletSpendHoldPlacedEvent
  | WalletSpendHoldReleasedEvent
  | WalletSpendHoldRetiredEvent
  | WalletSpendHoldExpirySetEvent
  | WalletPrepaidFundedEvent
  | WalletPrepaidRefundReservedEvent
  | WalletPrepaidRefundCommittedEvent
  | WalletPrepaidRefundReleasedEvent
  | WalletPrepaidRefundFailureCreditedEvent
  | WalletPrepaidRefundExceptionRecordedEvent
  | WalletPrepaidDisputeLostRecordedEvent
  | WalletPrepaidClawedBackEvent;

/** The ledger rows that stand for prepaid money moving, one per funding, refund and lost dispute. */
export function prepaidFundingLedgerEntryId(fundingId: string): LedgerEntryId {
  return `led_wallet_funding_${fundingId}` as LedgerEntryId;
}

export function prepaidRefundLedgerEntryId(fundingId: string, refundId: string): LedgerEntryId {
  return `led_wallet_funding_refund_${fundingId}_${refundId}` as LedgerEntryId;
}

export function prepaidRefundFailureLedgerEntryId(fundingId: string, refundId: string): LedgerEntryId {
  return `led_wallet_funding_refund_failure_${fundingId}_${refundId}` as LedgerEntryId;
}

export function prepaidClawbackLedgerEntryId(disputeId: string): LedgerEntryId {
  return `led_wallet_funding_clawback_${disputeId}` as LedgerEntryId;
}

/** Where a wallet spend's prepaid money comes from. See `drawPrepaidPortions`. */
type PrepaidSpendSource = Readonly<{
  reserved: readonly WalletPrepaidPortion[];
  /** The hold that still reserves `reserved`, or null once it has been released. */
  holdId: string | null;
  fresh: boolean;
  freshLimit?: string;
}>;

/** A spend no active hold covers. */
const FRESH_SPEND: PrepaidSpendSource = { reserved: [], holdId: null, fresh: true };

/**
 * A spend of `amount` against its active hold: the prepaid money that hold reserved, and the rest of
 * the hold from available balance. Only what is above the hold is fresh.
 */
function heldSpend(state: WalletState, hold: WalletState["spendHolds"][number], amount: string): PrepaidSpendSource {
  const excess = state.prepaidLots.length === 0 ? "0.00" : subtractMoney(amount, hold.amount);
  const hasExcess = compareMoney(excess, "0.00") > 0;
  return {
    reserved: hold.prepaidPortions ?? [],
    holdId: hold.holdId,
    fresh: hasExcess,
    ...(hasExcess ? { freshLimit: excess } : {}),
  };
}

/** Available balance that no hold but the spend's own reserves. */
function availableForSpend(state: WalletState, ownHoldId: string | null): string {
  const own = state.spendHolds.find((hold) => hold.holdId === ownHoldId);
  return addMoney(
    subtractMoney(state.availableBalanceAmount, state.heldBalanceAmount),
    own ? (own.availableAmount ?? own.amount) : "0.00",
  );
}

/** What a credit that returns an earlier spend gives back to the lots that spend used, prepaid first. */
function returnedPrepaidPortions(
  state: WalletState,
  refundOfLedgerEntryId: LedgerEntryId,
  amount: string,
): WalletPrepaidPortion[] {
  const spend = state.entries.find((entry) => entry.ledgerEntryId === refundOfLedgerEntryId);
  if (!spend?.prepaidPortions || spend.direction !== "debit") return [];
  // A spend gives back no more prepaid money than it took, however many credits return it.
  const alreadyReturned = state.entries.flatMap((entry) =>
    entry.refundOfLedgerEntryId === refundOfLedgerEntryId ? (entry.prepaidPortions ?? []) : [],
  );
  const stillSpent = subtractPrepaidPortions(spend.prepaidPortions, alreadyReturned);
  return takePrepaidPortions(stillSpent, amount).flatMap((portion) => {
    const lot = state.prepaidLots.find((candidate) => candidate.fundingId === portion.fundingId);
    if (!lot) return [];
    const part = minMoney(portion.amount, lot.spentAmount);
    return compareMoney(part, "0.00") > 0 ? [{ fundingId: portion.fundingId, amount: part }] : [];
  });
}

/** Why a payout is refused while a purchase or a label still reserves the earnings it would take. */
export const PAYOUT_BALANCE_RESERVED_MESSAGE =
  "Wallet balance is reserved for an in-flight checkout and is not yet payable.";

/**
 * A payout and its fee take only earnings that no active hold reserves. The wallet decides this itself,
 * because a hold can be placed after the payout request read the balance. Every other debit records
 * something that already happened (a refund, a lost dispute, postage, a correction) and may take them.
 */
function assertPayoutLeavesHeldEarnings(state: WalletState, command: PostLedgerEntryCommand, amount: string) {
  const takesPayout = command.kind === "payout" || (command.kind === "fee" && command.payoutId != null);
  if (!takesPayout || command.direction !== "debit" || command.fundsStatus !== "available") return;
  assert(compareMoney(state.availableBalanceAmount, amount) >= 0, "Available balance is too low for this payout.");
  assert(
    compareMoney(subtractMoney(state.availableBalanceAmount, state.heldBalanceAmount), amount) >= 0,
    PAYOUT_BALANCE_RESERVED_MESSAGE,
  );
}

/**
 * Posts one ledger entry. A wallet spend (`spendSource`) and the return of one use Prepaid Balance
 * for part of the amount; only the rest moves available balance, and only that rest is held to the
 * rule that available balance does not go below zero without an explicit allowance.
 */
function decideLedgerEntryPosting(
  state: WalletState,
  command: PostLedgerEntryCommand,
  spendSource: PrepaidSpendSource | null,
): WalletEvent[] {
  assert(state.accountId !== null, "Wallet must be opened first.");
  assert(!hasLedgerEntry(state.entries, command.ledgerEntryId), "Ledger entry has already been posted.");
  assert(
    state.currencyCode === normalizeCurrencyCode(command.currencyCode),
    "Ledger entries must use the wallet currency.",
  );
  const ledgerAmount = normalizeMoneyAmount(command.amount, {
    fieldName: "Ledger entry amount",
  });
  const movesAvailable = command.fundsStatus === "available";
  let prepaidPortions: WalletPrepaidPortion[] = [];
  if (movesAvailable && command.direction === "debit" && spendSource) {
    prepaidPortions = drawPrepaidPortions(state, ledgerAmount, {
      reserved: spendSource.reserved,
      reservedStillHeld: spendSource.holdId !== null,
      fresh: spendSource.fresh,
      ...(spendSource.freshLimit === undefined ? {} : { freshLimit: spendSource.freshLimit }),
      rule: command.prepaidSpendRule,
      waitingAfter: availableForSpend(state, spendSource.holdId),
    });
  } else if (movesAvailable && command.direction === "credit" && command.refundOfLedgerEntryId) {
    prepaidPortions = returnedPrepaidPortions(state, command.refundOfLedgerEntryId, ledgerAmount);
  }
  const availableAmount = subtractMoney(ledgerAmount, sumPrepaidPortions(prepaidPortions));
  assertPayoutLeavesHeldEarnings(state, command, availableAmount);
  assert(
    command.direction !== "debit" ||
      command.fundsStatus !== "available" ||
      command.allowNegativeBalance === true ||
      compareMoney(state.availableBalanceAmount, availableAmount) >= 0,
    "Available balance is too low for this ledger entry.",
  );
  const nextAvailableBalanceAmount = !movesAvailable
    ? state.availableBalanceAmount
    : command.direction === "credit"
      ? addMoney(state.availableBalanceAmount, availableAmount)
      : subtractMoney(state.availableBalanceAmount, availableAmount);
  const consumedHoldId = command.direction === "debit" ? (spendSource?.holdId ?? null) : null;
  const refundOfLedgerEntryId = command.direction === "credit" ? command.refundOfLedgerEntryId : undefined;

  return [
    {
      type: "settlement.wallet.ledger-entry-posted",
      data: {
        accountId: state.accountId,
        ledgerEntryId: command.ledgerEntryId,
        kind: normalizeLedgerEntryKind(command.kind),
        direction: normalizeLedgerEntryDirection(command.direction),
        amount: ledgerAmount,
        currencyCode: normalizeCurrencyCode(command.currencyCode),
        fundsStatus: normalizeLedgerEntryFundsStatus(command.fundsStatus),
        orderId: command.orderId ?? null,
        paymentId: command.paymentId ?? null,
        payoutId: command.payoutId ?? null,
        description: normalizeOptionalText(command.description),
        postedAt: ensureIsoTimestamp(command.postedAt, "Ledger entry posting must record a timestamp."),
        ...(prepaidPortions.length > 0
          ? {
              prepaidPortions,
              ...(consumedHoldId === null ? {} : { spendHoldId: consumedHoldId }),
              ...(refundOfLedgerEntryId === undefined ? {} : { refundOfLedgerEntryId }),
            }
          : {}),
      },
    },
    ...negativeBalanceTransitionEvents(
      state,
      nextAvailableBalanceAmount,
      ensureIsoTimestamp(command.postedAt, "Ledger entry posting must record a timestamp."),
    ),
  ];
}

/**
 * Takes back every lost dispute that nothing reserved before it still depends on, in the decision
 * that removed the last such dependency. A dispute waits while a spend hold or a refund reservation
 * still sets money aside in its lot, and while its funding has not been credited yet. The disputed
 * amount comes out of that lot first, then other open lots' unreserved money, then available
 * balance, which may go below zero. The processor's dispute fee is a separate debit of available
 * balance. Each dispute is applied once.
 */
function settlePrepaidDisputes(state: WalletState, events: readonly WalletEvent[]): WalletEvent[] {
  if (
    state.prepaidDisputes.length === 0 &&
    !events.some((event) => event.type === "settlement.wallet.prepaid-dispute-lost-recorded.v1")
  ) {
    return [...events];
  }
  let next = events.reduce(evolveWallet, state);
  const settled = [...events];
  const apply = (decided: readonly WalletEvent[]) => {
    settled.push(...decided);
    next = decided.reduce(evolveWallet, next);
  };
  for (const dispute of next.prepaidDisputes) {
    if (dispute.status !== "pending") continue;
    const lot = next.prepaidLots.find((candidate) => candidate.fundingId === dispute.fundingId);
    if (!lot || next.accountId === null || next.currencyCode === null || next.updatedAt === null) continue;
    if (
      compareMoney(prepaidLotHeldAmount(next, lot.fundingId), "0.00") > 0 ||
      compareMoney(prepaidLotReservedAmount(next, lot.fundingId), "0.00") > 0
    ) {
      continue;
    }
    const appliedAt = next.updatedAt;
    const currencyCode = next.currencyCode;
    const prepaidPortions: WalletPrepaidPortion[] = [];
    let uncovered = dispute.disputeAmount;
    const take = (fundingId: string, limit: string) => {
      const part = minMoney(uncovered, limit);
      if (compareMoney(part, "0.00") <= 0) return;
      prepaidPortions.push({ fundingId, amount: part });
      uncovered = subtractMoney(uncovered, part);
    };
    take(lot.fundingId, prepaidLotRemainingAmount(lot));
    for (const other of next.prepaidLots) {
      if (other.fundingId === lot.fundingId || hasPendingPrepaidDispute(next, other.fundingId)) continue;
      take(other.fundingId, prepaidLotUnreservedAmount(next, other));
    }
    apply([
      {
        type: "settlement.wallet.prepaid-clawed-back.v1",
        data: {
          accountId: next.accountId,
          disputeId: dispute.disputeId,
          fundingId: dispute.fundingId,
          ledgerEntryId: prepaidClawbackLedgerEntryId(dispute.disputeId),
          disputeAmount: dispute.disputeAmount,
          disputeFeeAmount: dispute.disputeFeeAmount,
          prepaidPortions,
          availableAmount: uncovered,
          currencyCode,
          appliedAt,
        },
      },
    ]);
    if (compareMoney(uncovered, "0.00") > 0) {
      apply(
        decideLedgerEntryPosting(
          next,
          {
            type: "PostLedgerEntry",
            ledgerEntryId: `${prepaidClawbackLedgerEntryId(dispute.disputeId)}_available` as LedgerEntryId,
            kind: "wallet-funding-clawback",
            direction: "debit",
            amount: uncovered,
            currencyCode,
            fundsStatus: "available",
            description: `Lost card dispute on added funds ${dispute.fundingId}`,
            postedAt: appliedAt,
            allowNegativeBalance: true,
          },
          null,
        ),
      );
    }
    if (compareMoney(dispute.disputeFeeAmount, "0.00") > 0) {
      apply(
        decideLedgerEntryPosting(
          next,
          {
            type: "PostLedgerEntry",
            ledgerEntryId: `led_wallet_funding_dispute_fee_${dispute.disputeId}` as LedgerEntryId,
            kind: "fee",
            direction: "debit",
            amount: dispute.disputeFeeAmount,
            currencyCode,
            fundsStatus: "available",
            description: `Card dispute fee for added funds ${dispute.fundingId}`,
            postedAt: appliedAt,
            allowNegativeBalance: true,
          },
          null,
        ),
      );
    }
  }
  return settled;
}

function hasLedgerEntry(entries: readonly WalletLedgerEntry[], ledgerEntryId: LedgerEntryId) {
  return entries.some((entry) => entry.ledgerEntryId === ledgerEntryId);
}

const isSaleCredit = (entry: WalletLedgerEntry) =>
  entry.direction === "credit" && (entry.kind === "sale" || entry.kind === "rebate");

const isRefundDebit = (entry: WalletLedgerEntry) => entry.direction === "debit" && entry.kind === "refund";

/** One payment's sale to this account: what the order brought in and what was refunded of it. */
function entriesOfSale(state: WalletState, { orderId, paymentId }: Pick<WalletLedgerEntry, "orderId" | "paymentId">) {
  const entries =
    orderId && paymentId
      ? state.entries.filter((entry) => entry.orderId === orderId && entry.paymentId === paymentId)
      : [];
  const credits = entries.filter(isSaleCredit);
  const refunds = entries.filter(isRefundDebit);
  const isPending = (entry: WalletLedgerEntry) => entry.fundsStatus === "pending";
  return { credits, refunds, pending: [...credits.filter(isPending), ...refunds.filter(isPending)] };
}

/** Clears pending entries: a credit adds to available balance, and a debit takes from it. */
function clearedEntryEvents(
  accountId: AccountId,
  entries: readonly WalletLedgerEntry[],
  availableAt: string,
): WalletEvent[] {
  return entries.map(({ ledgerEntryId, amount, direction }) => ({
    type: "settlement.wallet.ledger-entry-available-recorded",
    data: { accountId, ledgerEntryId, amount, availableAt, ...(direction === "debit" ? { direction } : {}) },
  }));
}

/**
 * What is still pending of the sale that this refund debit completes the refund of: its order's refund debits, this
 * one included, reach the order's sale and rebate credits. `listPendingCreditEntriesMaturedBy` applies the same rule
 * to refunds posted before the wallet did.
 */
function pendingEntriesRefundedInFull(state: WalletState, command: PostLedgerEntryCommand): WalletLedgerEntry[] {
  const { orderId = null, paymentId = null } = command;
  if (command.kind !== "refund" || command.direction !== "debit" || command.fundsStatus !== "available") return [];
  if (!orderId || !paymentId) return [];
  const { credits, refunds, pending } = entriesOfSale(state, { orderId, paymentId });
  const total = (entries: readonly WalletLedgerEntry[]) =>
    entries.reduce((sum, entry) => addMoney(sum, entry.amount), "0.00");
  const refunded = addMoney(total(refunds), normalizeMoneyAmount(command.amount, { fieldName: "Ledger entry amount" }));
  return compareMoney(refunded, total(credits)) >= 0 ? pending : [];
}

/**
 * Pays a full refund from its own sale's pending money first, so the seller's other money never covers it meanwhile.
 * Only the balance after the whole posting decides the wallet's standing: freeing that money must not end a debt, or
 * start its grace period again, when nothing was paid.
 */
function decideFullRefundPosting(
  state: WalletState,
  command: PostLedgerEntryCommand,
  refunded: readonly WalletLedgerEntry[],
): WalletEvent[] {
  assert(state.accountId !== null, "Wallet must be opened first.");
  const availableAt = ensureIsoTimestamp(command.postedAt, "Ledger entry posting must record a timestamp.");
  const freed = clearedEntryEvents(state.accountId, refunded, availableAt);
  return [...freed, ...decideLedgerEntryPosting(freed.reduce(evolveWallet, state), command, null)];
}

/**
 * What a partial refund debit takes from its own sale's pending money: as much of it as the sale's pending credits,
 * less the refunds already pending against them, cover.
 */
function refundFromPendingSale(state: WalletState, command: PostLedgerEntryCommand): string {
  const { orderId = null, paymentId = null } = command;
  if (command.kind !== "refund" || command.direction !== "debit" || command.fundsStatus !== "available") return "0.00";
  const left = entriesOfSale(state, { orderId, paymentId }).pending.reduce(
    (sum, entry) => (entry.direction === "credit" ? addMoney : subtractMoney)(sum, entry.amount),
    "0.00",
  );
  const covered = minMoney(left, normalizeMoneyAmount(command.amount, { fieldName: "Ledger entry amount" }));
  return compareMoney(covered, "0.00") > 0 ? covered : "0.00";
}

/**
 * Posts a partial refund with `fromPending` of it pending against its own sale, so the seller's other money pays only
 * the rest. The part that touches available balance keeps the command's id: later reads look a refund up by it.
 */
function decidePartialRefundPosting(
  state: WalletState,
  command: PostLedgerEntryCommand,
  fromPending: string,
): WalletEvent[] {
  const rest = subtractMoney(
    normalizeMoneyAmount(command.amount, { fieldName: "Ledger entry amount" }),
    fromPending,
  );
  const pendingPart = { ...command, amount: fromPending, fundsStatus: "pending" } as const;
  if (compareMoney(rest, "0.00") === 0) return decideLedgerEntryPosting(state, pendingPart, null);
  const ledgerEntryId = `${command.ledgerEntryId}_pending` as LedgerEntryId;
  const posted = decideLedgerEntryPosting(state, { ...pendingPart, ledgerEntryId }, null);
  return [
    ...posted,
    ...decideLedgerEntryPosting(posted.reduce(evolveWallet, state), { ...command, amount: rest }, null),
  ];
}

function negativeBalanceTransitionEvents(
  state: WalletState,
  nextAvailableBalanceAmount: string,
  occurredAt: string,
): WalletNegativeBalanceEnteredEvent[] | WalletNegativeBalanceRecoveredEvent[] {
  if (state.accountId === null) {
    return [];
  }

  const wasNegative = state.negativeBalanceStatus !== "in-good-standing";
  const isNegative = compareMoney(nextAvailableBalanceAmount, "0.00") < 0;

  if (!wasNegative && isNegative) {
    return [
      {
        type: "settlement.wallet.negative-balance-entered",
        data: {
          accountId: state.accountId,
          balanceAmount: nextAvailableBalanceAmount,
          enteredAt: occurredAt,
        },
      },
    ];
  }

  if (wasNegative && !isNegative) {
    return [
      {
        type: "settlement.wallet.negative-balance-recovered",
        data: {
          accountId: state.accountId,
          balanceAmount: nextAvailableBalanceAmount,
          recoveredAt: occurredAt,
        },
      },
    ];
  }

  return [];
}

/**
 * Decides every wallet command. The wallet stream is the only authority for money: spendable
 * balance, holds, refund reservations and lost disputes are all decided here against the same
 * state, so two of them can never be granted the same cent.
 */
export const decideWallet: AggregateDecider<WalletState, WalletCommand, WalletEvent> = (state, command) =>
  settlePrepaidDisputes(state, decideWalletCommand(state, command));

const decideWalletCommand: AggregateDecider<WalletState, WalletCommand, WalletEvent> = (state, command) => {
  switch (command.type) {
    case "PostStagingProofCredit":
      return decideStagingProofCredit(state, command, decideWallet, evolveWallet);
    case "OpenWallet":
      if (state.accountId !== null) {
        return [];
      }

      return [
        {
          type: "settlement.wallet.opened",
          data: {
            accountId: command.accountId,
            currencyCode: normalizeCurrencyCode(command.currencyCode),
            openedAt: ensureIsoTimestamp(command.openedAt, "Wallet opening must record a timestamp."),
          },
        },
      ];
    case "CreditSellerCapture": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      assert(command.kind === "sale" || command.kind === "rebate", "Seller capture credit must be sale or rebate.");
      const currencyCode = normalizeCurrencyCode(command.currencyCode);
      assert(state.currencyCode === currencyCode, "Seller capture credit must use the wallet currency.");
      const amount = normalizeMoneyAmount(command.amount, {
        fieldName: "Seller capture credit amount",
        allowZero: true,
      });
      const postedAt = ensureIsoTimestamp(command.postedAt, "Seller capture credit must record a timestamp.");
      const prefix = command.kind === "sale" ? "led_sale" : "led_shipping_allowance";
      const baseId = `${prefix}_${command.paymentId}_${command.orderId}` as LedgerEntryId;
      const pendingId = `${baseId}_pending` as LedgerEntryId;
      const entries = state.entries.filter(
        (entry) => entry.ledgerEntryId === baseId || entry.ledgerEntryId === pendingId,
      );
      if (entries.length > 0) {
        const base = entries.find((entry) => entry.ledgerEntryId === baseId);
        const pending = entries.find((entry) => entry.ledgerEntryId === pendingId);
        const matchesFacts = entries.every(
          (entry) =>
            entry.kind === command.kind &&
            entry.direction === "credit" &&
            entry.currencyCode === currencyCode &&
            entry.orderId === command.orderId &&
            entry.paymentId === command.paymentId &&
            entry.payoutId === null &&
            compareMoney(entry.amount, "0.00") > 0,
        );
        // availableAt preserves the distinction between an offset and a released pending leg.
        const completeSingle = entries.length === 1 && base !== undefined && compareMoney(base.amount, amount) === 0;
        const completeSplit =
          entries.length === 2 &&
          base !== undefined &&
          pending !== undefined &&
          base.fundsStatus === "available" &&
          base.availableAt === null &&
          (pending.fundsStatus === "pending" || pending.availableAt !== null) &&
          compareMoney(addMoney(base.amount, pending.amount), amount) === 0;
        assert(
          matchesFacts && (completeSingle || completeSplit),
          `Seller capture credit ${baseId} has incomplete or mismatched ledger evidence; operator review required.`,
        );
        return [];
      }
      if (compareMoney(amount, "0.00") === 0) return [];

      const offset =
        compareMoney(state.availableBalanceAmount, "0.00") < 0
          ? minMoney(amount, subtractMoney("0.00", state.availableBalanceAmount))
          : "0.00";
      const remainder = subtractMoney(amount, offset);
      const events: WalletEvent[] = [];
      let nextState = state;
      const description = command.kind === "sale" ? "Item sale proceeds" : "Shipping allowance";
      for (const leg of [
        {
          amount: remainder,
          ledgerEntryId: compareMoney(offset, "0.00") > 0 ? pendingId : baseId,
          fundsStatus: "pending" as const,
          description: `${description} for order ${command.orderId}`,
        },
        {
          amount: offset,
          ledgerEntryId: baseId,
          fundsStatus: "available" as const,
          description: `Negative balance offset from ${description.toLowerCase()} for order ${command.orderId}`,
        },
      ]) {
        if (compareMoney(leg.amount, "0.00") === 0) continue;
        const posting = decideWalletCommand(nextState, {
          type: "PostLedgerEntry",
          ...leg,
          kind: command.kind,
          direction: "credit",
          currencyCode,
          orderId: command.orderId,
          paymentId: command.paymentId,
          postedAt,
        });
        events.push(...posting);
        nextState = posting.reduce(evolveWallet, nextState);
      }
      return events;
    }
    case "PostLedgerEntry": {
      const refunded = pendingEntriesRefundedInFull(state, command);
      if (refunded.length > 0) return decideFullRefundPosting(state, command, refunded);
      const fromPending = refundFromPendingSale(state, command);
      if (compareMoney(fromPending, "0.00") > 0) return decidePartialRefundPosting(state, command, fromPending);
      if (command.spendHoldId === undefined) {
        return decideLedgerEntryPosting(state, command, command.spendFromPrepaid === true ? FRESH_SPEND : null);
      }
      const hold = state.spendHolds.find(
        (candidate) => candidate.holdId === command.spendHoldId && candidate.status === "active",
      );
      if (!hold) return decideLedgerEntryPosting(state, command, FRESH_SPEND);
      const amount = normalizeMoneyAmount(command.amount, { fieldName: "Ledger entry amount" });
      return decideLedgerEntryPosting(state, command, heldSpend(state, hold, amount));
    }
    case "MarkLedgerEntryAvailable": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const entry = state.entries.find((candidate) => candidate.ledgerEntryId === command.ledgerEntryId);
      assert(entry, "Ledger entry was not found.");
      if (entry.fundsStatus === "available") {
        return [];
      }
      assert(entry.direction === "credit", "Only pending credit entries can become available.");

      const availableAt = ensureIsoTimestamp(command.availableAt, "Ledger entry availability must record a timestamp.");
      // A sale with refunds that are pending against it clears as a whole. Otherwise its full proceeds could be paid
      // out before the refunds are taken from them.
      const { pending } = entriesOfSale(state, entry);
      const clearsWithRefunds = isSaleCredit(entry) && pending.some(isRefundDebit);
      const cleared = clearedEntryEvents(state.accountId, clearsWithRefunds ? pending : [entry], availableAt);
      const { availableBalanceAmount } = cleared.reduce(evolveWallet, state);

      return [...cleared, ...negativeBalanceTransitionEvents(state, availableBalanceAmount, availableAt)];
    }
    case "EvaluateNegativeBalanceCollections": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const evaluatedAt = ensureIsoTimestamp(command.evaluatedAt, "Collections evaluation must record a timestamp.");
      const thresholdAmount = normalizeMoneyAmount(command.collectionsThresholdAmount, {
        fieldName: "Collections threshold amount",
      });
      assert(
        Number.isInteger(command.collectionsGracePeriodDays) && command.collectionsGracePeriodDays >= 0,
        "Collections grace period must be a whole number of days.",
      );
      if (state.negativeBalanceStatus !== "negative" || state.negativeBalanceStartedAt === null) {
        return [];
      }
      if (compareMoney(state.availableBalanceAmount, `-${thresholdAmount}`) > 0) {
        return [];
      }
      const earliestCollectionsAt =
        Date.parse(state.negativeBalanceStartedAt) + command.collectionsGracePeriodDays * 24 * 60 * 60 * 1000;
      if (Date.parse(evaluatedAt) < earliestCollectionsAt) {
        return [];
      }

      return [
        {
          type: "settlement.wallet.negative-balance-collections-opened",
          data: {
            accountId: state.accountId,
            balanceAmount: state.availableBalanceAmount,
            negativeSince: state.negativeBalanceStartedAt,
            thresholdAmount,
            gracePeriodDays: command.collectionsGracePeriodDays,
            openedAt: evaluatedAt,
          },
        },
      ];
    }
    case "PlaceSpendHold": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      assert(
        state.currencyCode === normalizeCurrencyCode(command.currencyCode),
        "Spend holds must use the wallet currency.",
      );
      // Idempotent: a hold with this id has already been decided (whether it is
      // still active or has since been released/captured). Never re-reserve.
      const requestedAmount = normalizeMoneyAmount(command.amount, {
        fieldName: "Spend hold amount",
        allowZero: true,
      });
      const decided = state.spendHolds.find((hold) => hold.holdId === command.holdId);
      if (decided) {
        assert(
          !command.fullAmountOnly || compareMoney(decided.amount, requestedAmount) === 0,
          "A full-amount spend hold cannot be repeated for a different amount.",
        );
        return [];
      }
      // Authoritative reservation against in-aggregate state. `heldBalanceAmount`
      // already reflects every prior committed hold on this wallet stream, so
      // under optimistic concurrency a second concurrent checkout that loses the
      // append race re-loads, sees the winner's hold here, and is capped to the
      // balance still unheld. This -- not the read model -- is what closes the
      // double-spend race.
      const heldAmount = minMoney(requestedAmount, walletSpendableBalanceAmount(state, command.prepaidSpendRule));
      if (compareMoney(heldAmount, "0.00") <= 0) {
        return [];
      }
      if (command.fullAmountOnly && compareMoney(heldAmount, requestedAmount) < 0) {
        return [];
      }
      // Prepaid money is reserved first, oldest lot first; only the rest is held from available balance.
      const prepaidPortions = drawPrepaidPortions(state, heldAmount, {
        reserved: [],
        reservedStillHeld: false,
        fresh: true,
        rule: command.prepaidSpendRule,
      });
      return [
        {
          type: "settlement.wallet.spend-hold-placed",
          data: {
            accountId: state.accountId,
            holdId: command.holdId,
            paymentId: command.paymentId ?? null,
            amount: heldAmount,
            currencyCode: normalizeCurrencyCode(command.currencyCode),
            placedAt: ensureIsoTimestamp(command.placedAt, "Spend hold placement must record a timestamp."),
            expiresAt:
              command.expiresAt == null
                ? null
                : ensureIsoTimestamp(command.expiresAt, "Spend hold expiry must be a timestamp."),
            ...(prepaidPortions.length > 0 ? { prepaidPortions } : {}),
          },
        },
      ];
    }
    case "ChargeSpendHold": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const currencyCode = normalizeCurrencyCode(command.currencyCode);
      const amount = normalizeMoneyAmount(command.amount, { fieldName: "Spend hold charge amount" });
      const posted = state.entries.find((entry) => entry.ledgerEntryId === command.ledgerEntryId);
      if (posted) {
        assert(
          posted.kind === "platform-purchase" &&
            posted.direction === "debit" &&
            posted.currencyCode === currencyCode &&
            compareMoney(posted.amount, amount) === 0,
          "Ledger entry has already been posted for a different charge.",
        );
        return [];
      }
      const hold = state.spendHolds.find(
        (candidate) => candidate.holdId === command.holdId && candidate.status === "active",
      );
      const release = decideWalletCommand(state, {
        type: "ReleaseSpendHold",
        holdId: command.holdId,
        reason: command.reason,
        releasedAt: command.chargedAt,
      });
      return [
        ...release,
        // The release comes first, so the debit no longer finds the hold active. What the hold set
        // aside, from Prepaid Balance and from available balance, still pays for the charge.
        ...decideLedgerEntryPosting(
          release.reduce(evolveWallet, state),
          {
            type: "PostLedgerEntry",
            ledgerEntryId: command.ledgerEntryId,
            kind: "platform-purchase",
            direction: "debit",
            amount,
            currencyCode,
            fundsStatus: "available",
            description: command.description,
            postedAt: command.chargedAt,
            allowNegativeBalance: true,
            prepaidSpendRule: command.prepaidSpendRule,
          },
          hold ? { ...heldSpend(state, hold, amount), holdId: null } : FRESH_SPEND,
        ),
      ];
    }
    case "RefundBalanceCredit": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const currencyCode = normalizeCurrencyCode(command.currencyCode);
      const amount = normalizeMoneyAmount(command.amount, { fieldName: "Wallet balance refund amount" });
      const ledgerEntryId = balanceCreditRefundLedgerEntryId(command.paymentId, command.refundId);
      const returned = state.entries.filter(
        (entry) =>
          entry.paymentId === command.paymentId &&
          entry.direction === "credit" &&
          entry.ledgerEntryId.startsWith(BALANCE_CREDIT_REFUND_ENTRY_PREFIX),
      );
      const posted = returned.find((entry) => entry.ledgerEntryId === ledgerEntryId);
      if (posted) {
        assert(
          posted.kind === "platform-purchase" &&
            posted.currencyCode === currencyCode &&
            compareMoney(posted.amount, amount) === 0,
          "Ledger entry has already been posted for a different refund.",
        );
        return [];
      }
      const applied = state.entries.find(
        (entry) =>
          entry.ledgerEntryId === balanceCreditLedgerEntryId(command.paymentId) &&
          entry.paymentId === command.paymentId &&
          entry.direction === "debit",
      );
      assert(applied, "Refund returns wallet balance the payment never applied; operator review required.");
      const returnedAmount = returned.reduce((sum, entry) => addMoney(sum, entry.amount), "0.00");
      assert(
        compareMoney(addMoney(returnedAmount, amount), applied.amount) <= 0,
        "Refunds return more wallet balance than the payment applied; operator review required.",
      );
      // Naming the debit it returns puts the prepaid part back into Prepaid Balance, which is never
      // payable to a bank.
      return decideWalletCommand(state, {
        type: "PostLedgerEntry",
        ledgerEntryId,
        refundOfLedgerEntryId: applied.ledgerEntryId,
        kind: "platform-purchase",
        direction: "credit",
        amount,
        currencyCode,
        fundsStatus: "available",
        paymentId: command.paymentId,
        description: `Refund of wallet balance applied to payment ${command.paymentId}`,
        postedAt: command.refundedAt,
      });
    }
    case "ReleaseSpendHold": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const hold = state.spendHolds.find((candidate) => candidate.holdId === command.holdId);
      // Idempotent: releasing an unknown or already-released hold is a no-op, so
      // redelivered capture/failure/cancellation events never double-count.
      if (!hold || hold.status !== "active") {
        return [];
      }
      return [
        {
          type: "settlement.wallet.spend-hold-released",
          data: {
            accountId: state.accountId,
            holdId: hold.holdId,
            paymentId: hold.paymentId,
            amount: hold.amount,
            reason: command.reason,
            releasedAt: ensureIsoTimestamp(command.releasedAt, "Spend hold release must record a timestamp."),
          },
        },
      ];
    }
    case "RetireSpendHold": {
      assert(state.accountId !== null && state.currencyCode !== null, "Wallet must be opened first.");
      assert(command.accountId === state.accountId, "Spend hold must belong to the Wallet account.");
      assert(command.holdId === balanceCreditHoldId(command.paymentId), "Spend hold id must belong to the Payment.");
      const hold = state.spendHolds.find((candidate) => candidate.holdId === command.holdId);
      if (hold) {
        assert(
          hold.paymentId === null || hold.paymentId === command.paymentId,
          "Spend hold must belong to the Payment.",
        );
        return decideWalletCommand(state, {
          type: "ReleaseSpendHold",
          holdId: command.holdId,
          reason: command.reason,
          releasedAt: command.retiredAt,
        });
      }
      return [
        {
          type: "settlement.wallet.spend-hold-retired.v1",
          data: {
            accountId: state.accountId,
            holdId: command.holdId,
            paymentId: command.paymentId,
            currencyCode: state.currencyCode,
            reason: command.reason,
            retiredAt: ensureIsoTimestamp(command.retiredAt, "Spend hold retirement must record a timestamp."),
          },
        },
      ];
    }
    case "SetSpendHoldExpiry": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const hold = state.spendHolds.find((candidate) => candidate.holdId === command.holdId);
      if (!hold || hold.status !== "active" || hold.expiresAt !== null) return [];
      return [
        {
          type: "settlement.wallet.spend-hold-expiry-set.v1",
          data: {
            accountId: state.accountId,
            holdId: hold.holdId,
            expiresAt: spendHoldExpiresAt(hold.placedAt),
            setAt: ensureIsoTimestamp(command.setAt, "Setting spend hold expiry must record a timestamp."),
          },
        },
      ];
    }
    case "CreditPrepaidFunding": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const currencyCode = normalizeCurrencyCode(command.currencyCode);
      assert(state.currencyCode === currencyCode, "Added funds must use the wallet currency.");
      const requestedAmount = normalizeMoneyAmount(command.requestedAmount, { fieldName: "Added funds amount" });
      const lot = state.prepaidLots.find((candidate) => candidate.fundingId === command.fundingId);
      // One credit per funding: a redelivered or replayed capture changes nothing.
      if (lot) {
        assert(
          compareMoney(lot.requestedAmount, requestedAmount) === 0,
          "Added funds have already been credited for a different amount; operator review required.",
        );
        return [];
      }
      return [
        {
          type: "settlement.wallet.prepaid-funded.v1",
          data: {
            accountId: state.accountId,
            fundingId: normalizeRequiredText(command.fundingId, "Added funds must name their funding."),
            ledgerEntryId: prepaidFundingLedgerEntryId(command.fundingId),
            requestedAmount,
            feeAmount: normalizeMoneyAmount(command.feeAmount, { fieldName: "Added funds fee", allowZero: true }),
            grossAmount: normalizeMoneyAmount(command.grossAmount, { fieldName: "Added funds charge" }),
            currencyCode,
            capturedAt: ensureIsoTimestamp(command.capturedAt, "Added funds must record when they were captured."),
          },
        },
      ];
    }
    case "ReservePrepaidRefund": {
      const amount = normalizeMoneyAmount(command.amount, { fieldName: "Refund amount" });
      // The same decision that grants spend holds grants refunds, against the same state, so a hold
      // and a refund can never both be given the same money. A refusal changes nothing, and a
      // refund in a currency the wallet does not hold is a refusal, not an error.
      const decision = evaluatePrepaidRefundReservation(state, {
        fundingId: command.fundingId,
        refundId: command.refundId,
        amount,
        currencyCode: command.currencyCode,
      });
      if (decision.outcome !== "grant" || state.accountId === null || state.currencyCode === null) return [];
      const currencyCode = state.currencyCode;
      return [
        {
          type: "settlement.wallet.prepaid-refund-reserved.v1",
          data: {
            accountId: state.accountId,
            reservationId: decision.reservationId,
            fundingId: command.fundingId,
            refundId: command.refundId,
            amount,
            currencyCode,
            reservedAt: ensureIsoTimestamp(command.reservedAt, "A refund reservation must record a timestamp."),
          },
        },
      ];
    }
    case "CommitPrepaidRefund": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      assert(state.currencyCode !== null, "Wallet must be opened first.");
      const amount = normalizeMoneyAmount(command.amount, { fieldName: "Refund amount" });
      const factId = normalizeRequiredText(command.factId, "A paid refund must name the fact that reports it.");
      const committedAt = ensureIsoTimestamp(command.committedAt, "A paid refund must record a timestamp.");
      // A paid refund in another currency is a mismatch to record, never an error that drops the fact.
      const decision = evaluatePrepaidRefundCommit(state, {
        reservationId: command.reservationId,
        fundingId: command.fundingId,
        refundId: command.refundId,
        amount,
        currencyCode: command.currencyCode,
      });
      const currencyCode = state.currencyCode;
      if (decision.outcome === "committed") return [];
      if (decision.outcome === "exception") {
        // The processor did pay this refund, so the fact is kept and shown, but nothing is debited
        // for it: only an exact, still-open reservation may become a debit.
        const recorded = state.prepaidRefundExceptions.some(
          (exception) =>
            exception.reservationId === command.reservationId &&
            exception.factId === factId &&
            exception.reason === decision.reason,
        );
        if (recorded) return [];
        return [
          {
            type: "settlement.wallet.prepaid-refund-exception-recorded.v1",
            data: {
              accountId: state.accountId,
              reservationId: command.reservationId,
              fundingId: command.fundingId,
              refundId: command.refundId,
              amount,
              factId,
              reason: decision.reason,
              recordedAt: committedAt,
            },
          },
        ];
      }
      const lot = state.prepaidLots.find((candidate) => candidate.fundingId === command.fundingId);
      assert(
        lot && compareMoney(prepaidLotRemainingAmount(lot), amount) >= 0,
        "Added funds cannot cover their reserved refund; operator review required.",
      );
      return [
        {
          type: "settlement.wallet.prepaid-refund-committed.v1",
          data: {
            accountId: state.accountId,
            reservationId: decision.reservation.reservationId,
            fundingId: command.fundingId,
            refundId: command.refundId,
            ledgerEntryId: prepaidRefundLedgerEntryId(command.fundingId, command.refundId),
            amount,
            currencyCode,
            factId,
            committedAt,
            ...(command.processorRefundReference?.trim()
              ? { processorRefundReference: command.processorRefundReference.trim() }
              : {}),
          },
        },
      ];
    }
    case "CreditPrepaidRefundFailure": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      assert(state.currencyCode !== null, "Wallet must be opened first.");
      const amount = normalizeMoneyAmount(command.amount, { fieldName: "Refund amount" });
      const factId = normalizeRequiredText(command.factId, "A failed refund must name the fact that reports it.");
      const processorRefundReference = normalizeRequiredText(
        command.processorRefundReference,
        "A failed refund must name the processor's refund.",
      );
      const creditedAt = ensureIsoTimestamp(command.creditedAt, "A failed refund must record a timestamp.");
      const decision = evaluatePrepaidRefundFailureCredit(state, {
        reservationId: command.reservationId,
        fundingId: command.fundingId,
        refundId: command.refundId,
        amount,
        currencyCode: command.currencyCode,
        processorRefundReference,
      });
      if (decision.outcome === "credited") return [];
      if (decision.outcome === "exception") {
        // The report is kept and shown, and nothing is credited: only the exact committed refund
        // it names may get its money back.
        const recorded = state.prepaidRefundExceptions.some(
          (exception) =>
            exception.reservationId === command.reservationId &&
            exception.factId === factId &&
            exception.reason === decision.reason,
        );
        if (recorded) return [];
        return [
          {
            type: "settlement.wallet.prepaid-refund-exception-recorded.v1",
            data: {
              accountId: state.accountId,
              reservationId: command.reservationId,
              fundingId: command.fundingId,
              refundId: command.refundId,
              amount,
              factId,
              reason: decision.reason,
              recordedAt: creditedAt,
            },
          },
        ];
      }
      const lot = state.prepaidLots.find((candidate) => candidate.fundingId === command.fundingId);
      assert(
        lot && compareMoney(lot.refundedAmount, amount) >= 0,
        "Added funds do not show this refund as paid; operator review required.",
      );
      return [
        {
          type: "settlement.wallet.prepaid-refund-failure-credited.v1",
          data: {
            accountId: state.accountId,
            reservationId: decision.reservation.reservationId,
            fundingId: command.fundingId,
            refundId: command.refundId,
            ledgerEntryId: prepaidRefundFailureLedgerEntryId(command.fundingId, command.refundId),
            amount,
            currencyCode: state.currencyCode,
            processorRefundReference,
            failureReason: command.failureReason?.trim() || null,
            failureBalanceTransactionReference: command.failureBalanceTransactionReference?.trim() || null,
            factId,
            creditedAt,
          },
        },
      ];
    }
    case "ReleasePrepaidRefund": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const needsEvidence = "Ending a refund reservation needs the processor's evidence.";
      let evidence: WalletPrepaidRefundReleaseEvidence;
      if (command.evidence === "create-rejected") {
        evidence = {
          evidence: "create-rejected",
          providerRequestId: normalizeRequiredText(command.providerRequestId, needsEvidence),
          rejectionCode: normalizeRequiredText(command.rejectionCode, needsEvidence),
          absenceEvidenceId: normalizeRequiredText(command.absenceEvidenceId, needsEvidence),
        };
      } else {
        assert(
          command.processorStatus === "failed" || command.processorStatus === "cancelled",
          "A refund reservation ends only when the processor reports the refund failed or was cancelled.",
        );
        evidence = {
          processorStatus: command.processorStatus,
          evidenceId: normalizeRequiredText(command.evidenceId, needsEvidence),
        };
      }
      const amount = normalizeMoneyAmount(command.amount, { fieldName: "Refund amount" });
      const reservation = state.prepaidRefundReservations.find(
        (candidate) => candidate.reservationId === command.reservationId,
      );
      assert(
        reservation &&
          reservation.fundingId === command.fundingId &&
          reservation.refundId === command.refundId &&
          compareMoney(reservation.amount, amount) === 0,
        "Refund reservation does not match this release.",
      );
      assert(
        reservation.status !== "committed" && reservation.status !== "credited",
        "A paid refund cannot be released.",
      );
      if (reservation.status === "released") return [];
      return [
        {
          type: "settlement.wallet.prepaid-refund-released.v1",
          data: {
            accountId: state.accountId,
            reservationId: reservation.reservationId,
            fundingId: reservation.fundingId,
            refundId: reservation.refundId,
            amount: reservation.amount,
            ...evidence,
            releasedAt: ensureIsoTimestamp(command.releasedAt, "Ending a refund reservation must record a timestamp."),
          },
        },
      ];
    }
    case "SettleOutsidePrepaidRefunds": {
      const plan = planOutsidePrepaidRefunds(state, command);
      return plan.outcome === "apply" ? plan.events : [];
    }
    case "RecordPrepaidDisputeLost": {
      assert(state.accountId !== null, "Wallet must be opened first.");
      const currencyCode = normalizeCurrencyCode(command.currencyCode);
      assert(state.currencyCode === currencyCode, "A card dispute must use the wallet currency.");
      const disputeAmount = normalizeMoneyAmount(command.disputeAmount, {
        fieldName: "Disputed amount",
        allowZero: true,
      });
      const disputeFeeAmount = normalizeMoneyAmount(command.disputeFeeAmount, {
        fieldName: "Dispute fee",
        allowZero: true,
      });
      const recorded = state.prepaidDisputes.find((candidate) => candidate.disputeId === command.disputeId);
      // One record per dispute, so its amount and its fee are each taken back once.
      if (recorded) {
        assert(
          recorded.fundingId === command.fundingId &&
            compareMoney(recorded.disputeAmount, disputeAmount) === 0 &&
            compareMoney(recorded.disputeFeeAmount, disputeFeeAmount) === 0,
          "This card dispute has already been recorded with different amounts; operator review required.",
        );
        return [];
      }
      return [
        {
          type: "settlement.wallet.prepaid-dispute-lost-recorded.v1",
          data: {
            accountId: state.accountId,
            disputeId: normalizeRequiredText(command.disputeId, "A card dispute must name itself."),
            fundingId: normalizeRequiredText(command.fundingId, "A card dispute must name its funding."),
            disputeAmount,
            disputeFeeAmount,
            currencyCode,
            recordedAt: ensureIsoTimestamp(command.recordedAt, "A card dispute must record a timestamp."),
          },
        },
      ];
    }
    default:
      return assertNever(command);
  }
};

export type OutsidePrepaidRefundRefusalReason =
  | PrepaidRefundRefusalReason
  | "reservation-not-held"
  | "adjustment-review-required";

export type OutsidePrepaidRefundPlan =
  | Readonly<{ outcome: "settled"; refunds: SettleOutsidePrepaidRefundsCommand["outsideRefunds"] }>
  | Readonly<{ outcome: "apply"; events: readonly WalletEvent[] }>
  | Readonly<{ outcome: "refused"; reason: OutsidePrepaidRefundRefusalReason }>;

/**
 * The refund id an outside refund is kept under: it names the held refund it was settled with. It
 * can never be one of Payments' own refund ids, and it does not show the processor's reference,
 * because an account sees the refund ids of its own balance.
 */
export function outsidePrepaidRefundId(heldRefundId: string, processorRefundReference: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([heldRefundId, processorRefundReference]))
    .digest("hex");
  return `outside_${digest.slice(0, 32)}`;
}

/** The outside refunds that came off the lot in the commit that ended the held refund. */
function outsideRefundsSettledWith(
  state: WalletState,
  held: Readonly<{ fundingId: string; refundId: string }>,
): SettleOutsidePrepaidRefundsCommand["outsideRefunds"] {
  return state.prepaidRefundReservations.flatMap(({ fundingId, refundId, amount, processorRefundReference }) =>
    fundingId === held.fundingId &&
    processorRefundReference !== undefined &&
    refundId === outsidePrepaidRefundId(held.refundId, processorRefundReference)
      ? [{ processorRefundReference, amount }]
      : [],
  );
}

/**
 * The debits an operator posted by hand since `capturedAt`, reversed ones and reversals included. A
 * chargeback is an adjustment too, but it names its order and payment and no operator posted it.
 */
export function debitAdjustmentEntriesSince(state: WalletState, capturedAt: string): readonly WalletLedgerEntry[] {
  return state.entries.filter(
    (entry) =>
      entry.kind === "adjustment" &&
      entry.direction === "debit" &&
      entry.orderId === null &&
      entry.paymentId === null &&
      Date.parse(entry.postedAt) >= Date.parse(capturedAt),
  );
}

/**
 * Decides an outside-refund settlement against the wallet's own state. `settled` means an earlier
 * commit ended this reservation that way, so a repeat changes nothing. Its `refunds` are the ones
 * that commit took off the lot. When two requests overlapped they can differ from the ones asked for
 * now, and the caller must go by them. A refusal changes nothing either.
 */
export function planOutsidePrepaidRefunds(
  state: WalletState,
  command: SettleOutsidePrepaidRefundsCommand,
): OutsidePrepaidRefundPlan {
  const { fundingId, held } = command;
  const refunds = command.outsideRefunds.map((refund) => {
    const processorRefundReference = normalizeRequiredText(
      refund.processorRefundReference,
      "An outside refund must name the processor's refund.",
    );
    const refundId = outsidePrepaidRefundId(held.refundId, processorRefundReference);
    return {
      processorRefundReference,
      refundId,
      reservationId: prepaidRefundReservationId(fundingId, refundId),
      amount: normalizeMoneyAmount(refund.amount, { fieldName: "Outside refund amount" }),
    };
  });
  assert(
    refunds.length > 0 && new Set(refunds.map((refund) => refund.refundId)).size === refunds.length,
    "Settling outside refunds must name each of them once.",
  );
  const reservation = state.prepaidRefundReservations.find(
    (candidate) => candidate.reservationId === held.reservationId,
  );
  if (
    !reservation ||
    reservation.fundingId !== fundingId ||
    reservation.refundId !== held.refundId ||
    compareMoney(reservation.amount, held.amount) !== 0
  ) {
    return { outcome: "refused", reason: "identity-conflict" };
  }
  const settled = outsideRefundsSettledWith(state, reservation);
  if (settled.length > 0) return { outcome: "settled", refunds: settled };
  if (reservation.status !== "active") return { outcome: "refused", reason: "reservation-not-held" };
  // The lot has already paid for one of them, with another held refund or as one of its own.
  const taken = new Set(
    state.prepaidRefundReservations
      .filter((candidate) => candidate.fundingId === fundingId)
      .map((candidate) => candidate.processorRefundReference),
  );
  if (refunds.some((refund) => taken.has(refund.processorRefundReference))) {
    return { outcome: "refused", reason: "identity-conflict" };
  }
  const lot = state.prepaidLots.find((candidate) => candidate.fundingId === fundingId);
  if (!lot) return { outcome: "refused", reason: "unavailable" };
  if (
    debitAdjustmentEntriesSince(state, lot.capturedAt).some(
      (entry) => !command.reviewedAdjustmentEntryIds.includes(entry.ledgerEntryId),
    )
  ) {
    return { outcome: "refused", reason: "adjustment-review-required" };
  }

  // The reservation goes first: what it set aside is part of what the outside refunds took.
  let next = state;
  const events: WalletEvent[] = [];
  const apply = (step: WalletCommand) => {
    const decided = decideWalletCommand(next, step);
    events.push(...decided);
    next = decided.reduce(evolveWallet, next);
  };
  apply({
    type: "ReleasePrepaidRefund",
    reservationId: held.reservationId,
    fundingId,
    refundId: held.refundId,
    amount: held.amount,
    evidence: "create-rejected",
    providerRequestId: held.providerRequestId,
    rejectionCode: held.rejectionCode,
    absenceEvidenceId: held.absenceEvidenceId,
    releasedAt: command.settledAt,
  });
  for (const { refundId, reservationId, amount, processorRefundReference } of refunds) {
    const identity = { fundingId, refundId, amount, currencyCode: command.currencyCode };
    const decision = evaluatePrepaidRefundReservation(next, identity);
    if (decision.outcome === "refused") return decision;
    apply({ ...identity, type: "ReservePrepaidRefund", reservedAt: command.settledAt });
    apply({
      ...identity,
      type: "CommitPrepaidRefund",
      reservationId,
      factId: `payments.wallet-funding-outside-refund:${fundingId}:${processorRefundReference}`,
      committedAt: command.settledAt,
      processorRefundReference,
    });
  }
  return { outcome: "apply", events };
}

export const evolveWallet: AggregateEvolver<WalletState, WalletEvent> = (state, event) => {
  if (event.type === "settlement.wallet.staging-proof-credit-posted") {
    validateProofReceipt(event.data);
    return { ...state, stagingProofCredits: [...state.stagingProofCredits, event.data] };
  }
  switch (event.type) {
    case "settlement.wallet.opened":
      return {
        stagingProofCredits: state.stagingProofCredits,
        accountId: event.data.accountId,
        currencyCode: event.data.currencyCode,
        pendingBalanceAmount: "0.00",
        availableBalanceAmount: "0.00",
        heldBalanceAmount: "0.00",
        totalCreditedAmount: "0.00",
        totalDebitedAmount: "0.00",
        negativeBalanceStatus: "in-good-standing",
        negativeBalanceStartedAt: null,
        collectionsEscalatedAt: null,
        entries: [],
        spendHolds: [],
        prepaidBalanceAmount: "0.00",
        prepaidLots: [],
        prepaidRefundReservations: [],
        prepaidDisputes: [],
        prepaidRefundExceptions: [],
        openedAt: event.data.openedAt,
        updatedAt: event.data.openedAt,
      };
    case "settlement.wallet.ledger-entry-posted": {
      // Only the part that did not come from, or go back to, Prepaid Balance moves the other balances.
      const prepaidPortions = event.data.prepaidPortions ?? [];
      const prepaidAmount = sumPrepaidPortions(prepaidPortions);
      const movedAmount =
        prepaidPortions.length > 0 ? subtractMoney(event.data.amount, prepaidAmount) : event.data.amount;
      const isCredit = event.data.direction === "credit";
      const move = (balance: string) =>
        isCredit ? addMoney(balance, movedAmount) : subtractMoney(balance, movedAmount);
      const pendingBalanceAmount =
        event.data.fundsStatus === "pending" ? move(state.pendingBalanceAmount) : state.pendingBalanceAmount;
      const availableBalanceAmount =
        event.data.fundsStatus === "available" ? move(state.availableBalanceAmount) : state.availableBalanceAmount;
      const consumedHoldId = event.data.spendHoldId;

      return {
        ...state,
        pendingBalanceAmount,
        availableBalanceAmount,
        totalCreditedAmount: isCredit ? addMoney(state.totalCreditedAmount, movedAmount) : state.totalCreditedAmount,
        totalDebitedAmount: isCredit ? state.totalDebitedAmount : addMoney(state.totalDebitedAmount, movedAmount),
        ...(prepaidPortions.length > 0
          ? {
              prepaidBalanceAmount: isCredit
                ? addMoney(state.prepaidBalanceAmount, prepaidAmount)
                : subtractMoney(state.prepaidBalanceAmount, prepaidAmount),
              prepaidLots: state.prepaidLots.map((lot) => {
                const part = sumPrepaidPortions(
                  prepaidPortions.filter((portion) => portion.fundingId === lot.fundingId),
                );
                return {
                  ...lot,
                  spentAmount: isCredit ? subtractMoney(lot.spentAmount, part) : addMoney(lot.spentAmount, part),
                };
              }),
            }
          : {}),
        ...(consumedHoldId === undefined
          ? {}
          : {
              // The debit used up what this hold reserved from Prepaid Balance.
              spendHolds: state.spendHolds.map((hold) =>
                hold.holdId === consumedHoldId
                  ? { ...hold, prepaidPortions: subtractPrepaidPortions(hold.prepaidPortions ?? [], prepaidPortions) }
                  : hold,
              ),
            }),
        entries: [
          ...state.entries,
          {
            ledgerEntryId: event.data.ledgerEntryId,
            kind: event.data.kind,
            direction: event.data.direction,
            amount: event.data.amount,
            currencyCode: event.data.currencyCode,
            fundsStatus: event.data.fundsStatus,
            orderId: event.data.orderId,
            paymentId: event.data.paymentId,
            payoutId: event.data.payoutId,
            description: event.data.description,
            postedAt: event.data.postedAt,
            availableAt: null,
            ...(prepaidPortions.length > 0 ? { prepaidPortions } : {}),
            ...(event.data.refundOfLedgerEntryId === undefined
              ? {}
              : { refundOfLedgerEntryId: event.data.refundOfLedgerEntryId }),
          },
        ],
        updatedAt: event.data.postedAt,
      };
    }
    case "settlement.wallet.ledger-entry-available-recorded": {
      // The sign goes in front of the recorded amount, so a damaged amount that has one already stops the fold.
      const { amount, direction } = event.data;
      const [pending, available] = direction === "debit" ? [amount, `-${amount}`] : [`-${amount}`, amount];
      return {
        ...state,
        pendingBalanceAmount: addMoney(state.pendingBalanceAmount, pending),
        availableBalanceAmount: addMoney(state.availableBalanceAmount, available),
        entries: state.entries.map((entry) =>
          entry.ledgerEntryId === event.data.ledgerEntryId
            ? {
                ...entry,
                fundsStatus: "available",
                availableAt: event.data.availableAt,
              }
            : entry,
        ),
        updatedAt: event.data.availableAt,
      };
    }
    case "settlement.wallet.negative-balance-entered":
      return {
        ...state,
        negativeBalanceStatus: "negative",
        negativeBalanceStartedAt: event.data.enteredAt,
        collectionsEscalatedAt: null,
        updatedAt: event.data.enteredAt,
      };
    case "settlement.wallet.negative-balance-collections-opened":
      return {
        ...state,
        negativeBalanceStatus: "collections",
        negativeBalanceStartedAt: event.data.negativeSince,
        collectionsEscalatedAt: event.data.openedAt,
        updatedAt: event.data.openedAt,
      };
    case "settlement.wallet.negative-balance-recovered":
      return {
        ...state,
        negativeBalanceStatus: "in-good-standing",
        negativeBalanceStartedAt: null,
        collectionsEscalatedAt: null,
        updatedAt: event.data.recoveredAt,
      };
    case "settlement.wallet.spend-hold-placed": {
      // `heldBalanceAmount` counts only what a hold reserves from available balance.
      const prepaidPortions = event.data.prepaidPortions ?? [];
      const availableAmount =
        prepaidPortions.length > 0
          ? subtractMoney(event.data.amount, sumPrepaidPortions(prepaidPortions))
          : event.data.amount;
      return {
        ...state,
        heldBalanceAmount: addMoney(state.heldBalanceAmount, availableAmount),
        spendHolds: [
          ...state.spendHolds,
          {
            holdId: event.data.holdId,
            paymentId: event.data.paymentId,
            amount: event.data.amount,
            currencyCode: event.data.currencyCode,
            status: "active",
            placedAt: event.data.placedAt,
            expiresAt: event.data.expiresAt,
            releasedAt: null,
            releaseReason: null,
            ...(prepaidPortions.length > 0 ? { prepaidPortions, availableAmount } : {}),
          },
        ],
        updatedAt: event.data.placedAt,
      };
    }
    case "settlement.wallet.spend-hold-released":
      return {
        ...state,
        // A released hold gives back what it reserved from available balance. Its prepaid portions
        // stop counting as reserved because only active holds reserve lot money.
        heldBalanceAmount: subtractMoney(
          state.heldBalanceAmount,
          state.spendHolds.find((hold) => hold.holdId === event.data.holdId)?.availableAmount ?? event.data.amount,
        ),
        spendHolds: state.spendHolds.map((hold) =>
          hold.holdId === event.data.holdId
            ? {
                ...hold,
                status: "released",
                releasedAt: event.data.releasedAt,
                releaseReason: event.data.reason,
              }
            : hold,
        ),
        updatedAt: event.data.releasedAt,
      };
    case "settlement.wallet.spend-hold-retired.v1":
      return {
        ...state,
        spendHolds: [
          ...state.spendHolds,
          {
            holdId: event.data.holdId,
            paymentId: event.data.paymentId,
            amount: "0.00",
            currencyCode: event.data.currencyCode,
            status: "released",
            placedAt: event.data.retiredAt,
            expiresAt: null,
            releasedAt: event.data.retiredAt,
            releaseReason: event.data.reason,
          },
        ],
        updatedAt: event.data.retiredAt,
      };
    case "settlement.wallet.spend-hold-expiry-set.v1":
      return {
        ...state,
        spendHolds: state.spendHolds.map((hold) =>
          hold.holdId === event.data.holdId ? { ...hold, expiresAt: event.data.expiresAt } : hold,
        ),
        updatedAt: event.data.setAt,
      };
    case "settlement.wallet.prepaid-funded.v1":
      return {
        ...state,
        prepaidBalanceAmount: addMoney(state.prepaidBalanceAmount, event.data.requestedAmount),
        prepaidLots: [
          ...state.prepaidLots,
          {
            fundingId: event.data.fundingId,
            requestedAmount: event.data.requestedAmount,
            feeAmount: event.data.feeAmount,
            grossAmount: event.data.grossAmount,
            spentAmount: "0.00",
            refundedAmount: "0.00",
            clawedBackAmount: "0.00",
            capturedAt: event.data.capturedAt,
          },
        ],
        updatedAt: event.data.capturedAt,
      };
    case "settlement.wallet.prepaid-refund-reserved.v1":
      return {
        ...state,
        prepaidRefundReservations: [
          ...state.prepaidRefundReservations,
          {
            reservationId: event.data.reservationId,
            fundingId: event.data.fundingId,
            refundId: event.data.refundId,
            amount: event.data.amount,
            status: "active",
            reservedAt: event.data.reservedAt,
            settledAt: null,
          },
        ],
        updatedAt: event.data.reservedAt,
      };
    case "settlement.wallet.prepaid-refund-committed.v1":
      return {
        ...state,
        prepaidBalanceAmount: subtractMoney(state.prepaidBalanceAmount, event.data.amount),
        prepaidLots: state.prepaidLots.map((lot) =>
          lot.fundingId === event.data.fundingId
            ? { ...lot, refundedAmount: addMoney(lot.refundedAmount, event.data.amount) }
            : lot,
        ),
        prepaidRefundReservations: state.prepaidRefundReservations.map((reservation) =>
          reservation.reservationId === event.data.reservationId
            ? {
                ...reservation,
                status: "committed",
                settledAt: event.data.committedAt,
                ...(event.data.processorRefundReference
                  ? { processorRefundReference: event.data.processorRefundReference }
                  : {}),
              }
            : reservation,
        ),
        updatedAt: event.data.committedAt,
      };
    case "settlement.wallet.prepaid-refund-failure-credited.v1":
      return {
        ...state,
        prepaidBalanceAmount: addMoney(state.prepaidBalanceAmount, event.data.amount),
        prepaidLots: state.prepaidLots.map((lot) =>
          lot.fundingId === event.data.fundingId
            ? { ...lot, refundedAmount: subtractMoney(lot.refundedAmount, event.data.amount) }
            : lot,
        ),
        prepaidRefundReservations: state.prepaidRefundReservations.map((reservation) =>
          reservation.reservationId === event.data.reservationId
            ? { ...reservation, status: "credited", settledAt: event.data.creditedAt }
            : reservation,
        ),
        updatedAt: event.data.creditedAt,
      };
    case "settlement.wallet.prepaid-refund-released.v1":
      return {
        ...state,
        prepaidRefundReservations: state.prepaidRefundReservations.map((reservation) =>
          reservation.reservationId === event.data.reservationId
            ? { ...reservation, status: "released", settledAt: event.data.releasedAt }
            : reservation,
        ),
        updatedAt: event.data.releasedAt,
      };
    case "settlement.wallet.prepaid-refund-exception-recorded.v1":
      return {
        ...state,
        prepaidRefundExceptions: [
          ...state.prepaidRefundExceptions,
          {
            reservationId: event.data.reservationId,
            fundingId: event.data.fundingId,
            refundId: event.data.refundId,
            amount: event.data.amount,
            factId: event.data.factId,
            reason: event.data.reason,
            recordedAt: event.data.recordedAt,
          },
        ],
        updatedAt: event.data.recordedAt,
      };
    case "settlement.wallet.prepaid-dispute-lost-recorded.v1":
      return {
        ...state,
        prepaidDisputes: [
          ...state.prepaidDisputes,
          {
            disputeId: event.data.disputeId,
            fundingId: event.data.fundingId,
            disputeAmount: event.data.disputeAmount,
            disputeFeeAmount: event.data.disputeFeeAmount,
            status: "pending",
            recordedAt: event.data.recordedAt,
            appliedAt: null,
          },
        ],
        updatedAt: event.data.recordedAt,
      };
    case "settlement.wallet.prepaid-clawed-back.v1": {
      const taken = event.data.prepaidPortions;
      return {
        ...state,
        prepaidBalanceAmount: subtractMoney(state.prepaidBalanceAmount, sumPrepaidPortions(taken)),
        prepaidLots: state.prepaidLots.map((lot) => {
          const part = sumPrepaidPortions(taken.filter((portion) => portion.fundingId === lot.fundingId));
          return { ...lot, clawedBackAmount: addMoney(lot.clawedBackAmount, part) };
        }),
        prepaidDisputes: state.prepaidDisputes.map((dispute) =>
          dispute.disputeId === event.data.disputeId
            ? { ...dispute, status: "applied", appliedAt: event.data.appliedAt }
            : dispute,
        ),
        updatedAt: event.data.appliedAt,
      };
    }
    default:
      return assertNever(event);
  }
};
