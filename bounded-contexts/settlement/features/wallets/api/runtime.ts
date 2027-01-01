import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresAggregateSnapshotStore, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type { NotificationOutbox } from "@chase-sets/outbound-messaging";
import type { AccountId, LedgerEntryId, OrderId, PaymentId, PayoutId } from "@chase-sets/primitives/typed-ids";
import { settlementClearancePolicy, type SettlementClearancePolicyValue } from "../domain/clearance-policy";
import {
  getLedgerSaleCreditTotalForMonth,
  getWallet,
  listExpiredActiveSpendHolds,
  listOpenPrepaidItems,
  listNegativeBalanceAccounts,
  listNegativeBalanceCollectionsCandidates,
  listPendingCreditEntriesMaturedBy,
  hasLedgerEntry,
  listWalletEntries,
  type SettlementLedgerEntryRow,
  type SettlementOpenPrepaidItems,
  type SettlementWalletRow,
} from "../read-model/queries";
import { buildWalletProjectionHandlers } from "../read-model/projection";
import {
  createKeptWalletFundingFactStore,
  keptFactSetAsideRefusal,
  walletShowsFact,
  type KeptFactSetAsideRefusal,
} from "../integrations/wallet-funding-source/wallet-funding-source-projection";
import { buildWalletAdjustmentProjectionHandlers } from "../read-model/wallet-adjustment-projection";
import {
  getWalletAdjustmentForAccount,
  listWalletAdjustmentsByLedgerEntry,
  type SettlementWalletAdjustmentAccountDetailRow,
} from "../read-model/wallet-adjustment-queries";
import {
  debitAdjustmentEntriesSince,
  decideWallet,
  evolveWallet,
  initialWalletState,
  planOutsidePrepaidRefunds,
  prepaidFundingLedgerEntryId,
  walletSpendableBalanceAmount,
  type ChargeSpendHoldCommand,
  type CommitPrepaidRefundCommand,
  type CreditPrepaidRefundFailureCommand,
  type PrepaidRefundNonExecutionEvidence,
  type CreditPrepaidFundingCommand,
  type CreditSellerCaptureCommand,
  type OutsidePrepaidRefundRefusalReason,
  type RecordPrepaidDisputeLostCommand,
  type ReleasePrepaidRefundCommand,
  type ReservePrepaidRefundCommand,
  type WalletLedgerEntryPostedEvent,
  type PlaceSpendHoldCommand,
  type RefundBalanceCreditCommand,
  type WalletCommand,
  type WalletEvent,
  type RetireSpendHoldCommand,
  type SetSpendHoldExpiryCommand,
  type SettleOutsidePrepaidRefundsCommand,
  type WalletSpendHoldPlacedEvent,
  type WalletSpendHoldReleaseReason,
  type WalletState,
} from "../domain/domain";
import {
  evaluatePrepaidRefundCommit,
  evaluatePrepaidRefundFailureCredit,
  evaluatePrepaidRefundReservation,
  hasPendingPrepaidDispute,
  prepaidLotHeldAmount,
  prepaidLotRemainingAmount,
  prepaidLotReservedAmount,
  prepaidLotUnreservedAmount,
  prepaidRefundableAmount,
  waitingPrepaidLots,
  type PrepaidRefundRefusalReason,
  type PrepaidSpendRule,
  type WalletPrepaidDispute,
  type WalletPrepaidRefundException,
  type WalletPrepaidRefundExceptionReason,
  type WalletPrepaidRefundReservation,
  type WalletWaitingPrepaid,
} from "../domain/prepaid";
import { isPrepaidBalanceEnabled, PREPAID_BALANCE_OFF_MESSAGE } from "./prepaid-balance-setting";
import type { WalletPrepaidFundingLots } from "./prepaid-funding-candidates";
import type { PrepaidSpendWaitPort } from "./prepaid-spend-wait";
import {
  SettlementDomainError,
  addMoney,
  compareMoney,
  normalizeCurrencyCode,
  normalizeLedgerEntryDirection,
  normalizeLedgerEntryFundsStatus,
  normalizeLedgerEntryKind,
  normalizeMoneyAmount,
  type CurrencyCode,
  type LedgerEntryDirection,
  type LedgerEntryFundsStatus,
  type LedgerEntryKind,
} from "../../../support/runtime-support/common";

type WalletRuntimeDeps = Readonly<{
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
  negativeBalancePolicy?: NegativeBalancePolicy;
  /** The settlement-owned platform-policy runtime; absent falls back to the compiled clearance-policy default. */
  policies?: Pick<PolicyRuntime, "resolvePolicy">;
  /** Enqueues Wallet Adjustment account notices; omitted in tests that don't exercise notifications. */
  notificationOutbox?: NotificationOutbox;
  /** Whether prepaid events may be written. Absent reads the deployment setting, which is off by default. */
  prepaidBalanceEnabled?: () => boolean;
  /** When added money can first be spent. Absent means none of it can: this runtime cannot tell. */
  prepaidSpendWait?: PrepaidSpendWaitPort;
}>;

export type NegativeBalancePolicy = Readonly<{
  collectionsThresholdAmount: string;
  collectionsGracePeriodDays: number;
}>;

export const defaultNegativeBalancePolicy: NegativeBalancePolicy = {
  collectionsThresholdAmount: "100.00",
  collectionsGracePeriodDays: 14,
};

export type PostedLedgerEntrySnapshot = Readonly<{
  ledger_entry_id: string;
  account_id: string;
  kind: string;
  direction: string;
  amount: string;
  currency_code: string;
  funds_status: string;
  order_id: string | null;
  payment_id: string | null;
  payout_id: string | null;
  description: string | null;
  posted_at: string;
  available_at: string | null;
  updated_at: string;
}>;

/**
 * An account's Prepaid Balance as the wallet stream holds it, lot by lot. `refundableAmount` is what
 * a refund to the card could reserve right now; `spendableAmount` is what a new purchase could use
 * once the lot's wait, if it has one, is over.
 * Both are zero while a lost dispute is waiting on the lot, and a lot with any lost dispute is never
 * refundable.
 */
export type WalletPrepaidBalanceDetail = Readonly<{
  accountId: AccountId;
  currencyCode: CurrencyCode | null;
  prepaidBalanceAmount: string;
  lots: readonly Readonly<{
    fundingId: string;
    capturedAt: string;
    requestedAmount: string;
    feeAmount: string;
    grossAmount: string;
    spentAmount: string;
    refundedAmount: string;
    clawedBackAmount: string;
    remainingAmount: string;
    heldAmount: string;
    reservedForRefundAmount: string;
    spendableAmount: string;
    refundableAmount: string;
  }>[];
  refundReservations: readonly WalletPrepaidRefundReservation[];
  disputes: readonly WalletPrepaidDispute[];
  refundExceptions: readonly WalletPrepaidRefundException[];
}>;

/** A debit an operator posted by hand. `adjustmentId` is null while its page has not caught up. */
export type OutsidePrepaidRefundAdjustment = Readonly<{
  adjustmentId: string | null;
  ledgerEntryId: string;
  amount: string;
  postedAt: string;
}>;

export type OutsidePrepaidRefundSettlementResult =
  /** `refunds` are the ones the wallet took off the lot, whatever this request named. */
  | Readonly<{ outcome: "settled"; refunds: SettleOutsidePrepaidRefundsCommand["outsideRefunds"] }>
  | Readonly<{ outcome: "not-settled" }>
  | Readonly<{
      outcome: "refused";
      reason: OutsidePrepaidRefundRefusalReason;
      /** With `adjustment-review-required`: the debits to reverse, or to name as being about something else. */
      adjustments: readonly OutsidePrepaidRefundAdjustment[];
    }>;

/** The entry an approved Wallet Adjustment posts, decided against one version of the wallet and not stored yet. */
export type WalletAdjustmentEntryPlan = Readonly<{
  /** The wallet part of the caller's commit. It has no events when the entry was posted earlier. */
  append: AppendToStreamInput;
  availableBalanceAfter: string;
  createsOrIncreasesNegativeBalance: boolean;
}>;

type PrepaidRefundParams = Readonly<{
  accountId: AccountId;
  fundingId: string;
  refundId: string;
  amount: string;
  currencyCode: CurrencyCode;
}>;

export type WalletServices = Readonly<{
  commandHandler: CommandHandler<Exclude<WalletCommand, { type: "PostStagingProofCredit" }>, WalletState, WalletEvent>;
  /** Loads the wallet aggregate state from the event store, so callers can read the authoritative balance without waiting on the read model. */
  loadWalletState: (accountId: AccountId) => Promise<WalletState>;
  getWallet: (accountId: string) => Promise<SettlementWalletRow>;
  listWalletEntries: (
    params: Readonly<{ accountId: string; limit?: number; offset?: number }>,
  ) => Promise<{ items: SettlementLedgerEntryRow[]; total: number }>;
  /** Self-scoped, account-safe Wallet Adjustment detail lookup for the account-facing ledger detail surface; returns null for any adjustment not owned by `accountId`. */
  getWalletAdjustmentForAccount: (
    params: Readonly<{ reference: string; accountId: string }>,
  ) => Promise<SettlementWalletAdjustmentAccountDetailRow | null>;
  listNegativeBalanceAccounts: (
    params?: Readonly<{ limit?: number; offset?: number }>,
  ) => Promise<{ items: SettlementWalletRow[]; total: number }>;
  ensureWallet: (
    params: Readonly<{
      accountId: AccountId;
      currencyCode?: CurrencyCode;
      openedAt?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<void>;
  creditSellerCapture: (
    params: Omit<CreditSellerCaptureCommand, "type"> & Readonly<{ accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: AccountId; version: number }>;
  postEntry: (
    params: Readonly<{
      accountId: AccountId;
      ledgerEntryId: LedgerEntryId;
      kind: LedgerEntryKind;
      direction: LedgerEntryDirection;
      amount: string;
      currencyCode?: CurrencyCode;
      fundsStatus?: LedgerEntryFundsStatus;
      orderId?: OrderId | null;
      paymentId?: PaymentId | null;
      payoutId?: PayoutId | null;
      description?: string | null;
      postedAt?: string;
      allowNegativeBalance?: boolean;
      /** Marks a wallet spend, which uses Prepaid Balance before available balance. See `PostLedgerEntryCommand`. */
      spendHoldId?: string;
      /** Marks a wallet spend that has no hold. See `PostLedgerEntryCommand`. */
      spendFromPrepaid?: boolean;
      /** Marks the return of an earlier spend, which gives its prepaid part back to the same lots. */
      refundOfLedgerEntryId?: LedgerEntryId;
    }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: AccountId; version: number; entry: PostedLedgerEntrySnapshot }>;
  /**
   * Decides the ledger entry of a Wallet Adjustment without storing it, so the caller can commit it
   * together with the approval it needs. The commit fails if the wallet changed since.
   */
  planAdjustmentEntry: (
    params: Readonly<{
      accountId: AccountId;
      ledgerEntryId: LedgerEntryId;
      direction: LedgerEntryDirection;
      amount: string;
      currencyCode: CurrencyCode;
      description: string;
      postedAt: string;
      allowNegativeBalance: boolean;
    }>,
    context: EventStoreContext,
  ) => Promise<WalletAdjustmentEntryPlan>;
  /**
   * Decides the debits of a payout that is being requested, its net amount and then its fee, without
   * committing them: the payout request commits `append` together with the payout, so there is never a
   * payout whose money was not taken, or only part of it. Throws when the earnings no hold reserves do
   * not cover both. The commit fails if the wallet changed since.
   */
  planPayoutDebits: (
    params: Readonly<{
      accountId: AccountId;
      payoutId: PayoutId;
      debits: readonly Readonly<{
        ledgerEntryId: LedgerEntryId;
        kind: "payout" | "fee";
        amount: string;
        description: string;
      }>[];
      currencyCode: CurrencyCode;
      postedAt: string;
    }>,
    context: EventStoreContext,
  ) => Promise<AppendToStreamInput>;
  releasePendingEntry: (
    params: Readonly<{
      accountId: AccountId;
      ledgerEntryId: LedgerEntryId;
      availableAt?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: AccountId; version: number }>;
  /**
   * Authoritatively reserves buyer-spend credit at checkout / payment creation.
   * Commits under optimistic concurrency with a bounded retry, so two concurrent
   * checkouts against the same wallet serialize: the second re-reads the first's
   * hold and is capped to the balance still unheld. Returns the amount actually
   * held, which may be less than requested (or "0.00") under contention.
   */
  placeSpendHold: (
    params: Readonly<{
      accountId: AccountId;
      holdId: string;
      paymentId?: PaymentId | null;
      amount: string;
      currencyCode?: CurrencyCode;
      placedAt?: string;
      expiresAt?: string | null;
    }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: AccountId; holdId: string; heldAmount: string }>;
  /**
   * Holds the whole amount or nothing, for a purchase the wallet alone pays for. Repeating it for the
   * same hold answers the same way; `closed` means that hold has since expired or been released, and
   * it is never placed again.
   */
  reserveSpendHold: (
    params: Omit<PlaceSpendHoldCommand, "type" | "fullAmountOnly" | "paymentId" | "prepaidSpendRule"> &
      Readonly<{ accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<"held" | "insufficient" | "closed">;
  /** Turns a hold into the debit for what it paid for, in one commit. Posts at most once per ledger entry. */
  chargeSpendHold: (
    params: Omit<ChargeSpendHoldCommand, "type" | "prepaidSpendRule"> & Readonly<{ accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<void>;
  /** Returns wallet balance a payment applied, once per refund and never more than its capture debited. */
  refundBalanceCredit: (
    params: Omit<RefundBalanceCreditCommand, "type"> & Readonly<{ accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<void>;
  /** Releases a buyer-spend hold, returning the reserved amount to spendable availability. Idempotent; no-op for an unknown or already-released hold. */
  releaseSpendHold: (
    params: Readonly<{
      accountId: AccountId;
      holdId: string;
      reason: WalletSpendHoldReleaseReason;
      releasedAt?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: AccountId; holdId: string; released: boolean }>;
  retireSpendHold: (
    params: Omit<RetireSpendHoldCommand, "type" | "retiredAt"> & Readonly<{ retiredAt?: string }>,
    context: EventStoreContext,
  ) => Promise<"released" | "retired" | "already-settled">;
  setSpendHoldExpiry: (
    params: Readonly<{ accountId: AccountId; holdId: string; setAt?: string }>,
    context: EventStoreContext,
  ) => Promise<void>;
  /** Releases active spend holds whose expiry has elapsed -- the backstop against holds leaking on payments that never conclude. */
  sweepExpiredSpendHolds: (
    params: Readonly<{ now?: string; limit?: number }>,
    context: EventStoreContext,
  ) => Promise<{ released: number; skipped: number }>;
  releaseMaturePendingSaleCredits: (
    params: Readonly<{
      now?: string;
      limit?: number;
      claimOwnerId?: string;
      claimTtlMs?: number;
    }>,
    context: EventStoreContext,
  ) => Promise<{ released: number; skipped: number }>;
  evaluateNegativeBalanceCollections: (
    params: Readonly<{
      now?: string;
      limit?: number;
      collectionsThresholdAmount?: string;
      collectionsGracePeriodDays?: number;
    }>,
    context: EventStoreContext,
  ) => Promise<{ escalated: number; skipped: number }>;
  /** Cross-context read for platform-operations' tape-vs-ledger GMV reconciliation drift alarm. */
  getLedgerSaleCreditTotalForMonth: (params: Readonly<{ yearMonth: string }>) => Promise<string>;
  /** Credits a captured Wallet Funding Payment to Prepaid Balance as its own lot. A repeat credits nothing. */
  creditPrepaidFunding: (
    params: Omit<CreditPrepaidFundingCommand, "type"> & Readonly<{ accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<void>;
  /**
   * Sets aside part of one lot for one refund to the card, in the same wallet commit boundary that
   * grants spend holds. Repeating it with the same facts answers with the same reservation; it never
   * opens a wallet and never reads the read model.
   */
  reservePrepaidRefund: (
    params: PrepaidRefundParams & Readonly<{ reservedAt?: string }>,
    context: EventStoreContext,
  ) => Promise<
    | Readonly<{ outcome: "reserved"; reservationId: string }>
    | Readonly<{ outcome: "refused"; reason: PrepaidRefundRefusalReason }>
  >;
  /**
   * Turns a refund the processor paid into the one debit of its reservation. `exception` means no
   * exact open reservation matched: the fact is recorded on the wallet and nothing was debited.
   */
  commitPrepaidRefund: (
    params: Omit<CommitPrepaidRefundCommand, "type" | "committedAt"> &
      Readonly<{ accountId: AccountId; committedAt?: string }>,
    context: EventStoreContext,
  ) => Promise<
    Readonly<{ outcome: "committed" }> | Readonly<{ outcome: "exception"; reason: WalletPrepaidRefundExceptionReason }>
  >;
  /** Ends the reservation of a refund that did not happen. Throws for a paid refund or one that does not match. */
  releasePrepaidRefund: (
    params: Readonly<{
      accountId: AccountId;
      reservationId: string;
      fundingId: string;
      refundId: string;
      amount: string;
      releasedAt?: string;
    }> &
      PrepaidRefundNonExecutionEvidence,
    context: EventStoreContext,
  ) => Promise<void>;
  /**
   * Returns to its lot, once, the money of a committed refund that the processor then failed or
   * cancelled. `exception` means no exact committed reservation of that processor refund matched:
   * the report is recorded on the wallet and nothing was credited.
   */
  creditPrepaidRefundFailure: (
    params: Omit<CreditPrepaidRefundFailureCommand, "type" | "creditedAt"> &
      Readonly<{ accountId: AccountId; creditedAt?: string }>,
    context: EventStoreContext,
  ) => Promise<
    Readonly<{ outcome: "credited" }> | Readonly<{ outcome: "exception"; reason: WalletPrepaidRefundExceptionReason }>
  >;
  /**
   * Takes refunds made at the processor and not by Payments off their lot, and releases the refused
   * refund they kept on hold, all in one commit. `settled` also answers a repeat, which changes
   * nothing, and says which refunds that commit took off. It refuses, changing nothing, when the lot cannot cover them, when the reservation is
   * no longer held, or when a debit Wallet Adjustment posted since the funding is neither reversed
   * nor named in `unrelatedAdjustmentIds`: that debit may already stand for the same refund. With
   * `confirmOnly` it writes nothing and only says whether the wallet already shows the settlement.
   */
  settleOutsidePrepaidRefunds: (
    params: Omit<SettleOutsidePrepaidRefundsCommand, "type" | "settledAt" | "reviewedAdjustmentEntryIds"> &
      Readonly<{
        accountId: AccountId;
        unrelatedAdjustmentIds: readonly string[];
        confirmOnly: boolean;
        settledAt?: string;
      }>,
    context: EventStoreContext,
  ) => Promise<OutsidePrepaidRefundSettlementResult>;
  /** Records a lost card dispute once. Its amount and fee are taken back as soon as nothing reserved earlier depends on the lot. */
  recordPrepaidDisputeLost: (
    params: Omit<RecordPrepaidDisputeLostCommand, "type"> & Readonly<{ accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<void>;
  /**
   * Whether this process may write prepaid events. While it is off, `reservePrepaidRefund` refuses
   * as unavailable and the other prepaid writes throw without touching the wallet stream.
   */
  prepaidBalanceEnabled: () => boolean;
  /**
   * Reads Prepaid Balance, its lots, refund reservations, disputes and exceptions from the wallet
   * stream, for an operator looking at one account.
   */
  getPrepaidBalance: (accountId: AccountId) => Promise<WalletPrepaidBalanceDetail>;
  /** The same read with the wallet version it was made at, for a reader that needs every lot. */
  getPrepaidFundingLots: (accountId: AccountId) => Promise<WalletPrepaidFundingLots>;
  /** Whether the balance `getWallet` answers already includes this funding. The wallet stream holds it a moment sooner. */
  isPrepaidFundingShown: (accountId: AccountId, fundingId: string) => Promise<boolean>;
  /** Lists what an operator still has to look at across accounts. See `listOpenPrepaidItems`. */
  listOpenPrepaidItems: (
    params?: Readonly<{
      limit?: number;
      offset?: number;
      heldOffset?: number;
      failingOffset?: number;
      actionsOffset?: number;
    }>,
  ) => Promise<SettlementOpenPrepaidItems>;
  /**
   * Sets aside the kept Wallet Funding fact an account is stuck on, so the account's other fundings
   * are applied. Only a waiting fact that has failed several times in a row can be set aside, and
   * never one that is being applied or that the wallet already shows. It moves no money: the
   * operator settles what the account is owed for that funding by hand, or returns the fact. Who
   * did it, when and why is recorded with the change and kept after the fact is gone.
   *
   * Refusals: `not-found` (no such kept fact), `already-held`, `not-failing` (it has not failed often
   * enough), `being-applied` (a pass has begun applying it; ask again at `retry_at`) and
   * `already-applied` (the wallet shows it, so nothing is left to settle by hand). `changed` means
   * the fact changed while this was decided: read it again before asking again.
   */
  setAsideKeptFundingFact: (
    eventId: string,
    operator: Readonly<{ reason: string }>,
    context: EventStoreContext,
  ) => Promise<
    | Readonly<{ outcome: "set-aside"; event_id: string; account_id: string; funding_id: string }>
    | (Readonly<{ outcome: "refused" }> &
        (KeptFactSetAsideRefusal | Readonly<{ reason: "not-found" | "already-applied" | "changed" }>))
  >;
  /**
   * Returns the kept facts of a funding an operator set aside, to be applied again in the order they
   * arrived. Who did it, when and why is recorded with the change. Refusals: `not-found` (no such
   * kept fact) and `not-set-aside` (it is not held because an operator set it aside).
   */
  returnKeptFundingFacts: (
    eventId: string,
    operator: Readonly<{ reason: string }>,
    context: EventStoreContext,
  ) => Promise<
    | Readonly<{ outcome: "returned"; returned_fact_count: number }>
    | Readonly<{ outcome: "refused"; reason: "not-found" | "not-set-aside" }>
  >;
  /**
   * What a purchase could take at `at`, now when absent, by the rule a hold is decided with: unreserved
   * prepaid money whose wait is over plus available balance, less what holds reserve and less money
   * owed, never below zero. `waiting` is the added money that is not in it yet.
   */
  getSpendableBalance: (accountId: AccountId, at?: string) => Promise<WalletSpendableBalance>;
  /**
   * The same for a wallet a caller has already read. One that holds no Prepaid Balance answers its
   * available balance, as before, without reading the wallet stream, and null for what waits.
   */
  getWalletSpendable: (
    wallet: Pick<SettlementWalletRow, "account_id" | "available_balance_amount" | "prepaid_balance_amount">,
  ) => Promise<Readonly<{ spendableAmount: string; waiting: WalletSpendableBalance["waiting"] | null }>>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export type WalletSpendableBalance = Readonly<{
  currencyCode: CurrencyCode;
  spendableAmount: string;
  waiting: readonly WalletWaitingPrepaid[];
}>;

/** Bounded compare-and-set attempts for Wallet commits (matches the commercial-terms policy-window commit). */
const WALLET_MAX_COMMIT_ATTEMPTS = 5;

/**
 * Raise this for any change to what `evolveWallet` makes of a history: a new event type, a new or renamed
 * state member, a different calculation. A snapshot of another version is ignored and the wallet is
 * replayed in full, so an image never decides money from a state another image folded differently.
 */
export const WALLET_SNAPSHOT_SCHEMA_VERSION = 4;
/**
 * A wallet keeps every ledger entry, and folding one event copies them all, so a full replay grows with the
 * square of the history. A command folds only the events since the last snapshot. The snapshot holds every
 * entry too, so it is rewritten for one event in a hundred, not for each.
 */
const WALLET_SNAPSHOT_EVERY_N_EVENTS = 100;

function isConcurrencyConflict(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "concurrency_conflict");
}

function postedEntrySnapshot(event: WalletLedgerEntryPostedEvent): PostedLedgerEntrySnapshot {
  return {
    ledger_entry_id: event.data.ledgerEntryId,
    account_id: event.data.accountId,
    kind: event.data.kind,
    direction: event.data.direction,
    amount: event.data.amount,
    currency_code: event.data.currencyCode,
    funds_status: event.data.fundsStatus,
    order_id: event.data.orderId,
    payment_id: event.data.paymentId,
    payout_id: event.data.payoutId,
    description: event.data.description,
    posted_at: event.data.postedAt,
    available_at: null,
    updated_at: event.data.postedAt,
  };
}

export function createWalletRuntime(deps: WalletRuntimeDeps): WalletServices {
  const negativeBalancePolicy = deps.negativeBalancePolicy ?? defaultNegativeBalancePolicy;
  const prepaidBalanceEnabled = deps.prepaidBalanceEnabled ?? (() => isPrepaidBalanceEnabled());
  const requirePrepaidBalance = () => {
    if (!prepaidBalanceEnabled()) throw new SettlementDomainError(PREPAID_BALANCE_OFF_MESSAGE);
  };
  const codec = createPassthroughDomainEventCodec<WalletEvent>();
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec,
    initialState: () => initialWalletState,
    evolve: evolveWallet,
    decide: decideWallet,
    snapshots: {
      store: createPostgresAggregateSnapshotStore<WalletState>({ db: deps.db }),
      schemaVersion: WALLET_SNAPSHOT_SCHEMA_VERSION,
      everyNEvents: WALLET_SNAPSHOT_EVERY_N_EVENTS,
    },
  });

  /**
   * Resolves the settlement clearance policy in effect at `at`. When no
   * `policies` runtime is wired (standalone/test usage) this falls back to
   * the compiled launch values -- an empty or absent policy table can never
   * break the maturity release hot path.
   */
  async function resolveClearancePolicy(at?: string): Promise<SettlementClearancePolicyValue> {
    if (!deps.policies) {
      return settlementClearancePolicy.defaultValue;
    }
    const resolved = await deps.policies.resolvePolicy(settlementClearancePolicy, at ? { at } : undefined);
    return resolved.value;
  }

  async function ensureWallet(
    params: Readonly<{
      accountId: AccountId;
      currencyCode?: CurrencyCode;
      openedAt?: string;
    }>,
    context: EventStoreContext,
  ) {
    await commandHandler({
      streamId: `settlement.wallet-${params.accountId}`,
      command: {
        type: "OpenWallet",
        accountId: params.accountId,
        currencyCode: normalizeCurrencyCode(params.currencyCode ?? "usd"),
        openedAt: params.openedAt ?? new Date().toISOString(),
      },
      context,
    });
  }

  async function releaseSpendHoldImpl(
    params: Readonly<{
      accountId: AccountId;
      holdId: string;
      reason: WalletSpendHoldReleaseReason;
      releasedAt?: string;
    }>,
    context: EventStoreContext,
  ): Promise<{ accountId: AccountId; holdId: string; released: boolean }> {
    const releasedAt = params.releasedAt ?? new Date().toISOString();
    const streamId = `settlement.wallet-${params.accountId}`;

    for (let attempt = 0; attempt < WALLET_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      try {
        const result = await commandHandler({
          streamId,
          command: {
            type: "ReleaseSpendHold",
            holdId: params.holdId,
            reason: params.reason,
            releasedAt,
          },
          context,
        });
        const released = result.newEvents.some((event) => event.type === "settlement.wallet.spend-hold-released");
        return { accountId: params.accountId, holdId: params.holdId, released };
      } catch (error) {
        if (!isConcurrencyConflict(error) || attempt === WALLET_MAX_COMMIT_ATTEMPTS - 1) {
          throw error;
        }
      }
    }
    throw new SettlementDomainError("Spend hold release did not converge.");
  }

  async function commitSpendHoldChange(
    accountId: AccountId,
    command:
      | PlaceSpendHoldCommand
      | ChargeSpendHoldCommand
      | RefundBalanceCreditCommand
      | RetireSpendHoldCommand
      | SetSpendHoldExpiryCommand,
    context: EventStoreContext,
  ) {
    for (let attempt = 0; attempt < WALLET_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      try {
        return await commandHandler({ streamId: `settlement.wallet-${accountId}`, command, context });
      } catch (error) {
        if (!isConcurrencyConflict(error) || attempt === WALLET_MAX_COMMIT_ATTEMPTS - 1) throw error;
      }
    }
    throw new SettlementDomainError("Spend hold change did not converge.");
  }

  /**
   * Asks Payments when each of the wallet's lots can first be spent. The answer names the lots read
   * here, so a lot credited before the decision it is used for simply waits for the next one. Where
   * nobody can say, now or ever, all added money waits and the rest of the wallet works as it did.
   */
  async function prepaidSpendRuleFor(accountId: AccountId, state: WalletState, at: string): Promise<PrepaidSpendRule> {
    const fundings = state.prepaidLots
      .filter((lot) => compareMoney(prepaidLotRemainingAmount(lot), "0.00") > 0)
      .map(({ fundingId, capturedAt }) => ({ fundingId, capturedAt }));
    if (!deps.prepaidSpendWait || fundings.length === 0) return { at, spendableAt: new Map() };
    try {
      return { at, spendableAt: await deps.prepaidSpendWait.spendableAt({ accountId, at, fundings }) };
    } catch (error) {
      // The message may carry what a policy or a database says, so only the kind of failure is logged.
      console.warn("[settlement] when added money can be spent could not be read, so none of it can be for now", {
        accountId,
        error: error instanceof Error ? error.name : typeof error,
      });
      return { at, spendableAt: new Map() };
    }
  }

  async function prepaidSpendRuleAt(accountId: AccountId, at: string) {
    const { state } = await repository.load(`settlement.wallet-${accountId}`);
    return prepaidSpendRuleFor(accountId, state, at);
  }

  /**
   * The rule for a purchase that has already happened. What an active hold covers was decided when it
   * was placed, so Payments is asked only about the rest. Should that hold end before the debit is
   * decided, added money pays last.
   */
  async function settledSpendRule(
    accountId: AccountId,
    spend: Readonly<{ holdId: string | undefined; amount: string; at: string }>,
  ): Promise<PrepaidSpendRule> {
    const { state } = await repository.load(`settlement.wallet-${accountId}`);
    const covered = state.spendHolds.some(
      (hold) =>
        hold.holdId === spend.holdId && hold.status === "active" && compareMoney(spend.amount, hold.amount) <= 0,
    );
    return covered ? { at: spend.at, spendableAt: new Map() } : prepaidSpendRuleFor(accountId, state, spend.at);
  }

  async function getSpendableBalance(
    accountId: AccountId,
    at = new Date().toISOString(),
  ): Promise<WalletSpendableBalance> {
    const { state } = await repository.load(`settlement.wallet-${accountId}`);
    const rule = await prepaidSpendRuleFor(accountId, state, at);
    return {
      currencyCode: state.currencyCode ?? "usd",
      spendableAmount: walletSpendableBalanceAmount(state, rule),
      waiting: waitingPrepaidLots(state, rule),
    };
  }

  /**
   * Commits one prepaid command with the same bounded compare-and-set retry as spend holds. Every
   * attempt decides again against the freshly loaded wallet, so a refund reservation that loses a
   * race to a spend hold (or the other way round) sees the winner's reservation.
   */
  async function commitPrepaidChange(
    accountId: AccountId,
    command:
      | CreditPrepaidFundingCommand
      | ReservePrepaidRefundCommand
      | CommitPrepaidRefundCommand
      | ReleasePrepaidRefundCommand
      | CreditPrepaidRefundFailureCommand
      | SettleOutsidePrepaidRefundsCommand
      | RecordPrepaidDisputeLostCommand,
    context: EventStoreContext,
  ) {
    for (let attempt = 0; attempt < WALLET_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      try {
        return await commandHandler({ streamId: `settlement.wallet-${accountId}`, command, context });
      } catch (error) {
        if (!isConcurrencyConflict(error) || attempt === WALLET_MAX_COMMIT_ATTEMPTS - 1) throw error;
      }
    }
    throw new SettlementDomainError("Prepaid balance change did not converge.");
  }

  /**
   * The debits an operator posted since the funding, sorted into those that are cleared and those
   * still in question. The wallet stream says which debits there are; the pages only say what each
   * one is. A page that has not caught up leaves its debit in question.
   */
  async function reviewDebitAdjustments(
    state: WalletState,
    fundingId: string,
    unrelatedAdjustmentIds: readonly string[],
  ): Promise<Readonly<{ open: readonly OutsidePrepaidRefundAdjustment[]; clearedEntryIds: readonly string[] }>> {
    const lot = state.prepaidLots.find((candidate) => candidate.fundingId === fundingId);
    const debits = lot ? debitAdjustmentEntriesSince(state, lot.capturedAt) : [];
    if (debits.length === 0) return { open: [], clearedEntryIds: [] };
    const pages = await listWalletAdjustmentsByLedgerEntry(
      deps.db,
      debits.map((entry) => entry.ledgerEntryId),
    );
    const open: OutsidePrepaidRefundAdjustment[] = [];
    const clearedEntryIds: string[] = [];
    for (const { ledgerEntryId, amount, postedAt } of debits) {
      const page = pages.find((candidate) => candidate.posted_ledger_entry_id === ledgerEntryId);
      if (
        page &&
        (page.status === "reversed" ||
          page.reversal_of_adjustment_id !== null ||
          unrelatedAdjustmentIds.includes(page.adjustment_id))
      ) {
        clearedEntryIds.push(ledgerEntryId);
      } else {
        open.push({ adjustmentId: page?.adjustment_id ?? null, ledgerEntryId, amount, postedAt });
      }
    }
    return { open, clearedEntryIds };
  }

  async function loadPrepaidFundingLots(accountId: AccountId): Promise<WalletPrepaidFundingLots> {
    const { state, version } = await repository.load(`settlement.wallet-${accountId}`);
    const refundable = prepaidRefundableAmount(state);
    // What a lost dispute left in its lot can be spent and never refunded.
    const undisputed = state.prepaidLots
      .filter((lot) => !state.prepaidDisputes.some((dispute) => dispute.fundingId === lot.fundingId))
      .reduce((total, lot) => addMoney(total, prepaidLotUnreservedAmount(state, lot)), "0.00");
    return {
      revision: version,
      refundableTotalAmount: compareMoney(undisputed, refundable) <= 0 ? undisputed : refundable,
      detail: {
        accountId,
        currencyCode: state.currencyCode,
        prepaidBalanceAmount: state.prepaidBalanceAmount,
        lots: state.prepaidLots.map((lot) => {
          const unreserved = prepaidLotUnreservedAmount(state, lot);
          const disputed = state.prepaidDisputes.some((dispute) => dispute.fundingId === lot.fundingId);
          return {
            ...lot,
            remainingAmount: prepaidLotRemainingAmount(lot),
            heldAmount: prepaidLotHeldAmount(state, lot.fundingId),
            reservedForRefundAmount: prepaidLotReservedAmount(state, lot.fundingId),
            spendableAmount: hasPendingPrepaidDispute(state, lot.fundingId) ? "0.00" : unreserved,
            refundableAmount: disputed ? "0.00" : compareMoney(unreserved, refundable) <= 0 ? unreserved : refundable,
          };
        }),
        refundReservations: state.prepaidRefundReservations,
        disputes: state.prepaidDisputes,
        refundExceptions: state.prepaidRefundExceptions,
      },
    };
  }

  /**
   * Opens the wallet before a prepaid command. Two first writers to an account with no wallet yet
   * race on its first event; the one that loses finds the wallet open on its next attempt.
   */
  async function ensureWalletForPrepaid(params: Parameters<typeof ensureWallet>[0], context: EventStoreContext) {
    for (let attempt = 0; attempt < WALLET_MAX_COMMIT_ATTEMPTS; attempt += 1) {
      try {
        await ensureWallet(params, context);
        return;
      } catch (error) {
        if (!isConcurrencyConflict(error) || attempt === WALLET_MAX_COMMIT_ATTEMPTS - 1) throw error;
      }
    }
  }

  return {
    async commandHandler(input) {
      if ((input.command as WalletCommand).type === "PostStagingProofCredit") {
        throw new SettlementDomainError("proof_credit_write_boundary_required");
      }
      return commandHandler(input);
    },
    loadWalletState: async (accountId) => {
      const loaded = await repository.load(`settlement.wallet-${accountId}`);
      return loaded.state;
    },
    getWallet: (accountId) => getWallet(deps.db, accountId),
    listWalletEntries: (params) => listWalletEntries(deps.db, params),
    getWalletAdjustmentForAccount: (params) => getWalletAdjustmentForAccount(deps.db, params),
    listNegativeBalanceAccounts: (params = {}) => listNegativeBalanceAccounts(deps.db, params),
    ensureWallet,
    async creditSellerCapture(params, context) {
      for (let attempt = 0; attempt < WALLET_MAX_COMMIT_ATTEMPTS; attempt += 1) {
        try {
          await ensureWallet(
            { accountId: params.accountId, currencyCode: params.currencyCode, openedAt: params.postedAt },
            context,
          );
          const result = await commandHandler({
            streamId: `settlement.wallet-${params.accountId}`,
            command: { type: "CreditSellerCapture", ...params },
            context,
          });
          return { accountId: params.accountId, version: result.version };
        } catch (error) {
          if (!isConcurrencyConflict(error) || attempt === WALLET_MAX_COMMIT_ATTEMPTS - 1) throw error;
        }
      }
      throw new SettlementDomainError("Seller capture credit did not converge.");
    },
    async postEntry(params, context) {
      const postedAt = params.postedAt ?? new Date().toISOString();
      const currencyCode = normalizeCurrencyCode(params.currencyCode ?? "usd");
      const prepaidSpendRule =
        params.spendHoldId !== undefined || params.spendFromPrepaid === true
          ? await settledSpendRule(params.accountId, {
              holdId: params.spendHoldId,
              amount: normalizeMoneyAmount(params.amount, { fieldName: "Ledger entry amount" }),
              at: postedAt,
            })
          : undefined;

      for (let attempt = 0; attempt < WALLET_MAX_COMMIT_ATTEMPTS; attempt += 1) {
        try {
          await ensureWallet(
            {
              accountId: params.accountId,
              currencyCode,
              openedAt: postedAt,
            },
            context,
          );

          const result = await commandHandler({
            streamId: `settlement.wallet-${params.accountId}`,
            command: {
              type: "PostLedgerEntry",
              ledgerEntryId: params.ledgerEntryId,
              kind: normalizeLedgerEntryKind(params.kind),
              direction: normalizeLedgerEntryDirection(params.direction),
              amount: normalizeMoneyAmount(params.amount, {
                fieldName: "Ledger entry amount",
              }),
              currencyCode,
              fundsStatus: normalizeLedgerEntryFundsStatus(params.fundsStatus ?? "available"),
              orderId: params.orderId ?? null,
              paymentId: params.paymentId ?? null,
              payoutId: params.payoutId ?? null,
              description: params.description ?? null,
              postedAt,
              allowNegativeBalance: params.allowNegativeBalance,
              ...(params.spendHoldId === undefined ? {} : { spendHoldId: params.spendHoldId }),
              ...(params.spendFromPrepaid === true ? { spendFromPrepaid: true } : {}),
              ...(prepaidSpendRule ? { prepaidSpendRule } : {}),
              ...(params.refundOfLedgerEntryId === undefined
                ? {}
                : { refundOfLedgerEntryId: params.refundOfLedgerEntryId }),
            },
            context,
          });
          const entryEvent = result.newEvents.find(
            (event): event is WalletLedgerEntryPostedEvent =>
              event.type === "settlement.wallet.ledger-entry-posted" &&
              event.data.ledgerEntryId === params.ledgerEntryId,
          );
          if (!entryEvent) {
            throw new SettlementDomainError("Wallet command did not produce a committed ledger entry snapshot.");
          }

          return {
            accountId: params.accountId,
            version: result.version,
            entry: postedEntrySnapshot(entryEvent),
          };
        } catch (error) {
          if (!isConcurrencyConflict(error) || attempt === WALLET_MAX_COMMIT_ATTEMPTS - 1) {
            throw error;
          }
        }
      }
      throw new SettlementDomainError("Wallet ledger entry posting did not converge.");
    },
    async planAdjustmentEntry({ accountId, allowNegativeBalance, ...entry }, context) {
      const streamId = `settlement.wallet-${accountId}`;
      const { state, version } = await repository.load(streamId);
      const append = { streamId, expectedVersion: version, context };
      if (state.entries.some((posted) => posted.ledgerEntryId === entry.ledgerEntryId)) {
        return {
          append: { ...append, events: [] },
          availableBalanceAfter: state.availableBalanceAmount,
          createsOrIncreasesNegativeBalance: false,
        };
      }
      const opened = decideWallet(state, {
        type: "OpenWallet",
        accountId,
        currencyCode: entry.currencyCode,
        openedAt: entry.postedAt,
      });
      const wallet = opened.reduce(evolveWallet, state);
      const posted = decideWallet(wallet, {
        type: "PostLedgerEntry",
        ...entry,
        kind: "adjustment",
        fundsStatus: "available",
        allowNegativeBalance,
      });
      return {
        append: { ...append, events: [...opened, ...posted].map(codec.encode) },
        availableBalanceAfter: posted.reduce(evolveWallet, wallet).availableBalanceAmount,
        createsOrIncreasesNegativeBalance:
          entry.direction === "debit" && compareMoney(wallet.availableBalanceAmount, entry.amount) < 0,
      };
    },
    async planPayoutDebits({ accountId, payoutId, debits, currencyCode, postedAt }, context) {
      const streamId = `settlement.wallet-${accountId}`;
      const { state, version } = await repository.load(streamId);
      let wallet = state;
      const events = debits.flatMap((debit) => {
        const posted = decideWallet(wallet, {
          type: "PostLedgerEntry",
          ...debit,
          direction: "debit",
          currencyCode,
          fundsStatus: "available",
          payoutId,
          postedAt,
        });
        wallet = posted.reduce(evolveWallet, wallet);
        return posted;
      });
      return { streamId, expectedVersion: version, context, events: events.map(codec.encode) };
    },
    async releasePendingEntry(params, context) {
      const result = await commandHandler({
        streamId: `settlement.wallet-${params.accountId}`,
        command: {
          type: "MarkLedgerEntryAvailable",
          ledgerEntryId: params.ledgerEntryId,
          availableAt: params.availableAt ?? new Date().toISOString(),
        },
        context,
      });

      return {
        accountId: params.accountId,
        version: result.version,
      };
    },
    async placeSpendHold(params, context) {
      const placedAt = params.placedAt ?? new Date().toISOString();
      const currencyCode = normalizeCurrencyCode(params.currencyCode ?? "usd");
      const amount = normalizeMoneyAmount(params.amount, { fieldName: "Spend hold amount", allowZero: true });
      await ensureWallet({ accountId: params.accountId, currencyCode, openedAt: placedAt }, context);
      const streamId = `settlement.wallet-${params.accountId}`;

      const prepaidSpendRule = await prepaidSpendRuleAt(params.accountId, placedAt);

      // Bounded compare-and-set retry mirroring the commercial-terms policy-window
      // commit: each attempt re-loads the wallet stream, re-decides against fresh
      // in-aggregate state, and appends with the loaded version. A concurrent hold
      // that committed first makes this append conflict; the retry then observes
      // that hold and the decider caps this reservation to the balance still
      // unheld. That is the exact mechanism that closes the double-spend race.
      for (let attempt = 0; attempt < WALLET_MAX_COMMIT_ATTEMPTS; attempt += 1) {
        try {
          const result = await commandHandler({
            streamId,
            command: {
              type: "PlaceSpendHold",
              prepaidSpendRule,
              holdId: params.holdId,
              paymentId: params.paymentId ?? null,
              amount,
              currencyCode,
              placedAt,
              expiresAt: params.expiresAt ?? null,
            },
            context,
          });
          const placed = result.newEvents.find(
            (event): event is WalletSpendHoldPlacedEvent => event.type === "settlement.wallet.spend-hold-placed",
          );
          if (placed) {
            return { accountId: params.accountId, holdId: params.holdId, heldAmount: placed.data.amount };
          }
          // No event: either an idempotent replay of an existing hold, or nothing
          // was spendable. Report the effective active reservation for this id.
          const existing = result.state.spendHolds.find(
            (hold) => hold.holdId === params.holdId && hold.status === "active",
          );
          return { accountId: params.accountId, holdId: params.holdId, heldAmount: existing?.amount ?? "0.00" };
        } catch (error) {
          if (!isConcurrencyConflict(error) || attempt === WALLET_MAX_COMMIT_ATTEMPTS - 1) {
            throw error;
          }
        }
      }
      throw new SettlementDomainError("Spend hold placement did not converge.");
    },
    async reserveSpendHold({ accountId, ...hold }, context) {
      await ensureWallet({ accountId, currencyCode: hold.currencyCode, openedAt: hold.placedAt }, context);
      const { state } = await commitSpendHoldChange(
        accountId,
        {
          ...hold,
          type: "PlaceSpendHold",
          fullAmountOnly: true,
          prepaidSpendRule: await prepaidSpendRuleAt(accountId, hold.placedAt),
        },
        context,
      );
      const placed = state.spendHolds.find((candidate) => candidate.holdId === hold.holdId);
      if (!placed) return "insufficient";
      return placed.status === "active" ? "held" : "closed";
    },
    async chargeSpendHold({ accountId, ...charge }, context) {
      await ensureWallet({ accountId, currencyCode: charge.currencyCode, openedAt: charge.chargedAt }, context);
      const prepaidSpendRule = await settledSpendRule(accountId, {
        holdId: charge.holdId,
        amount: normalizeMoneyAmount(charge.amount, { fieldName: "Spend hold charge amount" }),
        at: charge.chargedAt,
      });
      await commitSpendHoldChange(accountId, { ...charge, type: "ChargeSpendHold", prepaidSpendRule }, context);
    },
    async refundBalanceCredit({ accountId, ...refund }, context) {
      await commitSpendHoldChange(accountId, { ...refund, type: "RefundBalanceCredit" }, context);
    },
    releaseSpendHold: (params, context) => releaseSpendHoldImpl(params, context),
    async retireSpendHold(params, context) {
      const result = await commitSpendHoldChange(
        params.accountId,
        { ...params, type: "RetireSpendHold", retiredAt: params.retiredAt ?? new Date().toISOString() },
        context,
      );
      const eventType = result.newEvents[0]?.type;
      if (eventType === "settlement.wallet.spend-hold-released") return "released";
      if (eventType === "settlement.wallet.spend-hold-retired.v1") return "retired";
      if (result.state.spendHolds.some((hold) => hold.holdId === params.holdId && hold.status === "released")) {
        return "already-settled";
      }
      throw new SettlementDomainError("Spend hold retirement has no durable acknowledgement.");
    },
    async setSpendHoldExpiry(params, context) {
      await commitSpendHoldChange(
        params.accountId,
        { type: "SetSpendHoldExpiry", holdId: params.holdId, setAt: params.setAt ?? new Date().toISOString() },
        context,
      );
    },
    async sweepExpiredSpendHolds(params, context) {
      const now = params.now ?? new Date().toISOString();
      const expired = await listExpiredActiveSpendHolds(deps.db, { now, limit: params.limit });
      let released = 0;
      let skipped = 0;

      for (const hold of expired) {
        const result = await releaseSpendHoldImpl(
          {
            accountId: hold.account_id as AccountId,
            holdId: hold.hold_id,
            reason: "expired",
            releasedAt: now,
          },
          context,
        );
        if (result.released) {
          released += 1;
        } else {
          skipped += 1;
        }
      }

      return { released, skipped };
    },
    async releaseMaturePendingSaleCredits(params, context) {
      const now = params.now ?? new Date().toISOString();
      const clearancePolicy = await resolveClearancePolicy(now);
      const entries = await listPendingCreditEntriesMaturedBy(deps.db, {
        now,
        baseClearanceDays: clearancePolicy.baseClearanceDays,
        extendedClearanceDays: clearancePolicy.extendedClearanceDays,
        highValueThresholdAmount: clearancePolicy.highValueThresholdAmount,
        limit: params.limit,
        claimOwnerId: params.claimOwnerId,
        claimTtlMs: params.claimTtlMs,
      });
      let released = 0;
      let skipped = 0;

      for (const entry of entries) {
        try {
          await commandHandler({
            streamId: `settlement.wallet-${entry.account_id}`,
            command: {
              type: "MarkLedgerEntryAvailable",
              ledgerEntryId: entry.ledger_entry_id as LedgerEntryId,
              availableAt: now,
            },
            context,
          });
          released += 1;
        } catch (error) {
          if (error instanceof Error && error.message === "Ledger entry is already available.") {
            skipped += 1;
            continue;
          }
          throw error;
        }
      }

      return { released, skipped };
    },
    async evaluateNegativeBalanceCollections(params, context) {
      const now = params.now ?? new Date().toISOString();
      const collectionsThresholdAmount =
        params.collectionsThresholdAmount ?? negativeBalancePolicy.collectionsThresholdAmount;
      const collectionsGracePeriodDays =
        params.collectionsGracePeriodDays ?? negativeBalancePolicy.collectionsGracePeriodDays;
      const candidates = await listNegativeBalanceCollectionsCandidates(deps.db, {
        now,
        thresholdAmount: collectionsThresholdAmount,
        gracePeriodDays: collectionsGracePeriodDays,
        limit: params.limit,
      });
      let escalated = 0;
      let skipped = 0;

      for (const candidate of candidates) {
        const result = await commandHandler({
          streamId: `settlement.wallet-${candidate.account_id}`,
          command: {
            type: "EvaluateNegativeBalanceCollections",
            collectionsThresholdAmount,
            collectionsGracePeriodDays,
            evaluatedAt: now,
          },
          context,
        });
        if (result.newEvents.some((event) => event.type === "settlement.wallet.negative-balance-collections-opened")) {
          escalated += 1;
        } else {
          skipped += 1;
        }
      }

      return { escalated, skipped };
    },
    getLedgerSaleCreditTotalForMonth: (params) => getLedgerSaleCreditTotalForMonth(deps.db, params),
    prepaidBalanceEnabled,
    async creditPrepaidFunding({ accountId, ...funding }, context) {
      requirePrepaidBalance();
      await ensureWalletForPrepaid(
        { accountId, currencyCode: funding.currencyCode, openedAt: funding.capturedAt },
        context,
      );
      await commitPrepaidChange(accountId, { ...funding, type: "CreditPrepaidFunding" }, context);
    },
    async reservePrepaidRefund({ accountId, reservedAt, ...refund }, context) {
      if (!prepaidBalanceEnabled()) return { outcome: "refused", reason: "unavailable" };
      const identity = { ...refund, amount: normalizeMoneyAmount(refund.amount, { fieldName: "Refund amount" }) };
      const { state } = await commitPrepaidChange(
        accountId,
        { ...identity, type: "ReservePrepaidRefund", reservedAt: reservedAt ?? new Date().toISOString() },
        context,
      );
      // The committed wallet state is the answer: a granted or repeated reservation is in it, and a
      // refusal left it unchanged.
      const decision = evaluatePrepaidRefundReservation(state, identity);
      if (decision.outcome === "existing") {
        return { outcome: "reserved", reservationId: decision.reservation.reservationId };
      }
      if (decision.outcome === "refused") return decision;
      throw new SettlementDomainError("Refund reservation has no durable acknowledgement.");
    },
    async commitPrepaidRefund({ accountId, committedAt, ...refund }, context) {
      requirePrepaidBalance();
      const paidAt = committedAt ?? new Date().toISOString();
      // A paid refund is never dropped: even with no wallet yet, one is opened to hold its exception.
      await ensureWalletForPrepaid({ accountId, openedAt: paidAt }, context);
      const { state } = await commitPrepaidChange(
        accountId,
        { ...refund, type: "CommitPrepaidRefund", committedAt: paidAt },
        context,
      );
      const decision = evaluatePrepaidRefundCommit(state, {
        ...refund,
        amount: normalizeMoneyAmount(refund.amount, { fieldName: "Refund amount" }),
      });
      if (decision.outcome === "committed") return { outcome: "committed" };
      if (decision.outcome === "exception") return decision;
      throw new SettlementDomainError("Refund commit has no durable acknowledgement.");
    },
    async releasePrepaidRefund({ accountId, releasedAt, ...refund }, context) {
      requirePrepaidBalance();
      await commitPrepaidChange(
        accountId,
        { ...refund, type: "ReleasePrepaidRefund", releasedAt: releasedAt ?? new Date().toISOString() },
        context,
      );
    },
    async creditPrepaidRefundFailure({ accountId, creditedAt, ...failure }, context) {
      requirePrepaidBalance();
      const failedAt = creditedAt ?? new Date().toISOString();
      // A failure report is never dropped: even with no wallet yet, one is opened to hold its exception.
      await ensureWalletForPrepaid({ accountId, openedAt: failedAt }, context);
      const { state } = await commitPrepaidChange(
        accountId,
        { ...failure, type: "CreditPrepaidRefundFailure", creditedAt: failedAt },
        context,
      );
      const decision = evaluatePrepaidRefundFailureCredit(state, {
        ...failure,
        amount: normalizeMoneyAmount(failure.amount, { fieldName: "Refund amount" }),
      });
      if (decision.outcome === "credited") return { outcome: "credited" };
      if (decision.outcome === "exception") return decision;
      throw new SettlementDomainError("Refund failure credit has no durable acknowledgement.");
    },
    async settleOutsidePrepaidRefunds(
      { accountId, unrelatedAdjustmentIds, confirmOnly, settledAt, ...settlement },
      context,
    ) {
      requirePrepaidBalance();
      const asked: SettleOutsidePrepaidRefundsCommand = {
        ...settlement,
        type: "SettleOutsidePrepaidRefunds",
        settledAt: settledAt ?? new Date().toISOString(),
        reviewedAdjustmentEntryIds: [],
      };
      const { state: before } = await repository.load(`settlement.wallet-${accountId}`);
      const standing = planOutsidePrepaidRefunds(before, asked);
      if (standing.outcome === "settled") return standing;
      if (confirmOnly) return { outcome: "not-settled" };
      if (standing.outcome === "refused" && standing.reason !== "adjustment-review-required") {
        return { ...standing, adjustments: [] };
      }
      const review = await reviewDebitAdjustments(before, settlement.fundingId, unrelatedAdjustmentIds);
      if (review.open.length > 0) {
        return { outcome: "refused", reason: "adjustment-review-required", adjustments: review.open };
      }
      // A debit posted between that read and this commit is not among the reviewed ones, so the
      // wallet refuses.
      const settle = { ...asked, reviewedAdjustmentEntryIds: review.clearedEntryIds };
      const { state } = await commitPrepaidChange(accountId, settle, context);
      const plan = planOutsidePrepaidRefunds(state, settle);
      if (plan.outcome === "settled") return plan;
      if (plan.outcome === "refused") {
        const { open } = await reviewDebitAdjustments(state, settlement.fundingId, unrelatedAdjustmentIds);
        return { ...plan, adjustments: plan.reason === "adjustment-review-required" ? open : [] };
      }
      throw new SettlementDomainError("Outside refund settlement has no durable acknowledgement.");
    },
    async recordPrepaidDisputeLost({ accountId, ...dispute }, context) {
      requirePrepaidBalance();
      await ensureWalletForPrepaid(
        { accountId, currencyCode: dispute.currencyCode, openedAt: dispute.recordedAt },
        context,
      );
      await commitPrepaidChange(accountId, { ...dispute, type: "RecordPrepaidDisputeLost" }, context);
    },
    listOpenPrepaidItems: (params = {}) => listOpenPrepaidItems(deps.db, params),
    async setAsideKeptFundingFact(eventId, operator, context) {
      const kept = createKeptWalletFundingFactStore(deps.db);
      const action = { by: context.audit.performedByUserId, reason: operator.reason, at: new Date().toISOString() };
      const before = await kept.find(eventId);
      if (!before) return { outcome: "refused", reason: "not-found" };
      const refusal = keptFactSetAsideRefusal(before, action.at);
      if (refusal) return { outcome: "refused", ...refusal };
      // A fact the wallet already shows was applied, whatever its kept row says: a pass may have
      // stopped between the wallet command and removing the row. It is not the operator's to settle.
      const { state } = await repository.load(`settlement.wallet-${before.fact.accountId}`);
      if (walletShowsFact(state, before.fact)) return { outcome: "refused", reason: "already-applied" };
      // The statement decides. A pass that began applying the fact since the read above has marked
      // it, so it refuses, and a fact that was applied and removed since then is no longer there.
      const fact = await kept.setAside(eventId, action);
      if (fact) {
        return { outcome: "set-aside", event_id: eventId, account_id: fact.accountId, funding_id: fact.fundingId };
      }
      const after = await kept.find(eventId);
      if (!after) return { outcome: "refused", reason: "already-applied" };
      return { outcome: "refused", ...(keptFactSetAsideRefusal(after, action.at) ?? { reason: "changed" }) };
    },
    async returnKeptFundingFacts(eventId, operator, context) {
      const kept = createKeptWalletFundingFactStore(deps.db);
      const returned = await kept.returnToWaiting(eventId, {
        by: context.audit.performedByUserId,
        reason: operator.reason,
        at: new Date().toISOString(),
      });
      if (returned > 0) return { outcome: "returned", returned_fact_count: returned };
      return { outcome: "refused", reason: (await kept.find(eventId)) ? "not-set-aside" : "not-found" };
    },
    getSpendableBalance,
    async getWalletSpendable(wallet) {
      if (compareMoney(wallet.prepaid_balance_amount ?? "0.00", "0.00") <= 0) {
        return { spendableAmount: wallet.available_balance_amount, waiting: null };
      }
      const { spendableAmount, waiting } = await getSpendableBalance(wallet.account_id as AccountId);
      return { spendableAmount, waiting };
    },
    async getPrepaidBalance(accountId) {
      return (await loadPrepaidFundingLots(accountId)).detail;
    },
    getPrepaidFundingLots: loadPrepaidFundingLots,
    isPrepaidFundingShown: (accountId, fundingId) =>
      hasLedgerEntry(deps.db, { accountId, ledgerEntryId: prepaidFundingLedgerEntryId(fundingId) }),
    projectors: [
      createProjectionHandlerSet({
        projectionName: "settlement-wallet-projection",
        handlers: {
          ...buildWalletProjectionHandlers(deps.db),
          ...buildWalletAdjustmentProjectionHandlers(deps.db, deps.notificationOutbox),
        },
      }),
    ],
  };
}
