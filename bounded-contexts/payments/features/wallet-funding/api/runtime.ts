import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { PaymentWebhookTransaction } from "../../payments/api/webhook-transaction";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { ProcessorRefundRejectedError } from "@chase-sets/http/provider-errors";
import type {
  PaymentProcessorGateway,
  PaymentProcessorWebhookEvent,
  ProcessorPaymentDispute,
  ProcessorPaymentReconciliationResult,
  ProcessorRefundLookup,
} from "@chase-sets/payment-processing";
import type { CheckoutProcessingFeePolicyResolver } from "../../payments/api/checkout-processing-fee-policy-resolver";
import {
  MarketplaceCheckoutFeePolicyUnavailableError,
  quoteMarketplaceCheckoutFee,
} from "../../payments/api/marketplace-checkout-fee-policy";
import { getSavedCheckoutInstrument } from "../../payments/read-model/queries";
import {
  compareMoney,
  isCapturedInFull,
  isForAnotherAmount,
  normalizeMoneyAmount,
  PaymentsDomainError,
} from "../../../support/runtime-support/common";
import { buildWalletFundingProjectionHandlers } from "../read-model/projection";
import {
  fundingIdForProcessorReference,
  listWalletFundings,
  listWalletFundingsDueForReturnedMoneyCheck,
  releaseWalletFundingCreation,
  restoreWalletFundingCreation,
  requireReservedFundingStillFits,
  requireWalletFundingRoom,
  reserveWalletFundingCreation,
  scheduleReturnedMoneyCheck,
  walletFundingBalanceRoom,
  walletFundingRemainingAmount,
} from "../read-model/queries";
import {
  accountFundingLimits,
  isNewAccount,
  newAccountUntil,
  type WalletFundingAccountLimits,
  type WalletFundingMethod,
} from "../domain/account-limits";
import {
  decideWalletFunding,
  evolveWalletFunding,
  initialWalletFundingState,
  fundingRule,
  refundSettlementHold,
  walletFundingClosed,
  type WalletFundingCommand,
  type WalletFundingEvent,
  type WalletFundingId,
  type WalletFundingQuote,
  type WalletFundingState,
} from "../domain/domain";
import {
  parsePrepaidRefundReservation,
  unavailablePrepaidRefundAuthority,
  type PrepaidOutsideRefundAnswer,
  type PrepaidRefundAuthority,
  type PrepaidRefundNonExecution,
  type PrepaidRefundReservation,
} from "./prepaid-refund-authority";
import { defaultWalletFundingAccountLimits } from "./account-limits-policy";
import { logWalletFundingFailure } from "./failure-log";
import { balanceUnavailable, lookAtBalance, type PrepaidHoldingsReader } from "./prepaid-holdings";
import {
  countRefusedRefundCreations,
  listWalletFundingRefundAttention,
  RETURNED_MONEY_UNKNOWN,
} from "./refund-attention";
import { defaultWalletFundingLimits, decodeWalletFundingLimits, type WalletFundingLimits } from "./limits-policy";
import {
  isDefiniteRefundRejection,
  isHeldRefusedCreation,
  refundObservationConflict,
  refundRejectionCode,
  sameRefundReferences,
  type WalletFundingOutsideSettlement,
  type WalletFundingRefundObservation,
  type WalletFundingRefundOperation,
} from "../domain/refund-operation";

export interface WalletFundingEligibilityResolver {
  resolve(accountId: AccountId): Promise<
    Readonly<{
      goodStanding: boolean;
      paymentsTerms: "not-active" | "accepted" | "unaccepted";
      /** When the account was created. Null, when Identity cannot say, keeps the limits of a new account. */
      accountCreatedAt: string | null;
    }>
  >;
}
/**
 * Settlement's answer to whether it will hold a captured funding as Prepaid Balance now. Money taken
 * while it will not is charged but not shown, so without a bound switch, or while it
 * answers no, Payments quotes and charges nothing.
 */
export interface PrepaidBalanceSwitch {
  acceptsFunding(): boolean;
}
/** What limits the account's added money as a whole, for a page to state. */
export type WalletFundingAccountLimitsView = Readonly<{
  allowedMethods: readonly WalletFundingMethod[];
  /** The most unspent added money the account may hold, and how much more it can add before that. */
  maximumBalanceAmount: string;
  balanceRemainingAmount: string;
  /** The limits of a new account and when they end, or null for any other. `until` is null when that is not known. */
  newAccount: Readonly<{
    until: string | null;
    maximumAmount: string;
    rollingThirtyDayMaximumAmount: string;
  }> | null;
  /** How many hours money added now waits before it can be spent, by how it is paid. */
  spendWaitHours: Readonly<Record<WalletFundingMethod, number>>;
}>;
/** `maximumAmount` is the most one payment can add now, every limit included. */
export type WalletFundingAvailability =
  | (Readonly<{
      available: true;
      currencyCode: "usd";
      minimumAmount: string;
      maximumAmount: string;
      rollingRemainingAmount: string;
    }> &
      WalletFundingAccountLimitsView)
  /** The limits are stated when one of them is the reason. */
  | (Readonly<{ available: false; reason: string }> & Partial<WalletFundingAccountLimitsView>);
/**
 * What the processor says about a funding now. `ready` and `declined` can be paid on the same
 * payment, `unavailable` could be but may not be offered, `closed` never charges, and `unknown`
 * means nobody could tell, so it must not be described as unpaid.
 */
export type WalletFundingPaymentState =
  | "ready"
  | "declined"
  | "processing"
  | "captured"
  | "closed"
  | "unavailable"
  | "unknown";
export type WalletFundingRuntimeDeps = Readonly<{
  eventStore: EventStore;
  pool: PgTransactionalPool;
  processorGateway: PaymentProcessorGateway;
  prepaidRefundAuthority?: PrepaidRefundAuthority;
  prepaidBalanceSwitch?: PrepaidBalanceSwitch;
  /** What the account's Wallet holds. Without it nobody can tell how much more may be added, so nothing is. */
  prepaidHoldings?: PrepaidHoldingsReader;
  walletFundingEligibilityResolver?: WalletFundingEligibilityResolver;
  checkoutProcessingFeePolicyResolver?: CheckoutProcessingFeePolicyResolver;
  resolveLimits?: () => Promise<WalletFundingLimits>;
  resolveAccountLimits?: () => Promise<WalletFundingAccountLimits>;
  environment?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
}>;
export type CreateWalletFundingInput = Readonly<{
  fundingId: WalletFundingId;
  accountId: AccountId;
  requestedAmount: string;
  currencyCode: string;
  paymentMethodCategory: string;
  quoteFingerprint?: string;
  savedInstrumentId?: string | null;
}>;

/** What the processor said of a funding, and why what it reported cannot count, if it cannot. */
type ProviderObservation = Readonly<{
  result: ProcessorPaymentReconciliationResult;
  capture?: "funding-provider-money-returned" | "funding-provider-amount-mismatch";
}>;

/** How long a funding may wait for its payment before reconciliation ends it. */
const FUNDING_WAIT_MS = 24 * 60 * 60 * 1000;
/**
 * The oldest a claim may be when its payment is sent to the processor. Far less than the wait above, so
 * a request that stalled never makes a payment for a funding that reconciliation has ended.
 */
const CLAIM_SEND_LIMIT_MS = 60 * 1000;

/**
 * How many captured fundings one pass asks the processor about again. When more are due, each waits
 * longer for its turn and none is passed over.
 */
const RETURNED_MONEY_CHECKS_PER_PASS = 25;
/** A pass that this many payments got no answer for leaves the rest to the next one. */
const RETURNED_MONEY_UNANSWERED_PER_PASS = 3;
/** The processor's words for a refund that was made and has not failed. Any other word settles nothing. */
const STANDING_REFUND_STATUSES: ReadonlySet<string> = new Set(["succeeded", "pending", "requires_action"]);

/** What asking the processor again found that its own report had not brought. */
type FoundReturnedMoney = Readonly<{
  fundingId: WalletFundingId;
  refundId?: string;
  report: "dispute-opened" | "dispute-won" | "dispute-lost" | "refund-failed" | "refund-cancelled";
}>;

/** The one way a dispute is recorded, whether the processor reported it or was asked. */
function disputeCommand(
  dispute: Readonly<{
    disputeId: string | null | undefined;
    amount: string | null | undefined;
    currencyCode: string | null | undefined;
    feeAmount: string | null | undefined;
    lifecycleState: ProcessorPaymentDispute["lifecycleState"] | null | undefined;
    at: string;
  }>,
) {
  const { disputeId, amount, currencyCode, feeAmount, lifecycleState, at } = dispute;
  // Funds are only ever added in US dollars, so an amount in another currency is not read as one.
  fundingRule(
    disputeId && amount && currencyCode === "usd" && feeAmount !== null && feeAmount !== undefined && lifecycleState,
    "funding_dispute_evidence_incomplete",
  );
  const lifecycle = lifecycleState === "won" || lifecycleState === "lost" ? lifecycleState : ("opened" as const);
  return { type: "RecordDispute" as const, disputeId, lifecycle, amount, feeAmount, at };
}

function walletFundingAggregate(eventStore: EventStore) {
  const aggregate = createAggregateCommandHandler<WalletFundingState, WalletFundingCommand, WalletFundingEvent>({
    eventStore,
    codec: createPassthroughDomainEventCodec<WalletFundingEvent>(),
    initialState: () => initialWalletFundingState,
    evolve: evolveWalletFunding,
    decide: decideWalletFunding,
    commitSourceContextName: "payments",
  });
  const stream = (id: WalletFundingId) => `payments.wallet-funding-${id}`;
  async function command(fundingId: WalletFundingId, value: WalletFundingCommand, context: EventStoreContext) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await aggregate.commandHandler({ streamId: stream(fundingId), command: value, context });
      } catch (error) {
        if (
          attempt >= 5 ||
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "concurrency_conflict"
        )
          throw error;
      }
    }
  }
  async function stateFor(fundingId: WalletFundingId) {
    return (await aggregate.repository.load(stream(fundingId))).state;
  }
  /** When the processor was asked to create the funding's payment, or null when it never was. */
  async function creationClaimedAt(fundingId: WalletFundingId): Promise<string | null> {
    const events = await readCompleteStream(eventStore, { streamId: stream(fundingId) });
    const claim = events.find((event) => event.eventType === "payments.wallet-funding-submission-claimed");
    return typeof claim?.payload.at === "string" ? claim.payload.at : null;
  }
  return { command, stateFor, creationClaimedAt };
}

/** Whether a payment was started for a funding. Its status can still say quoted when the creation answer was lost. */
export function walletFundingPaymentStarted(state: WalletFundingState): boolean {
  return state.submissionClaimed || state.processorPaymentReference !== null;
}

/** Refuses an id sent again for anything but the payment it started. */
function requireSameFunding(quote: WalletFundingQuote, input: CreateWalletFundingInput) {
  fundingRule(
    quote.accountId === input.accountId &&
      quote.requestedAmount === input.requestedAmount &&
      quote.currencyCode === input.currencyCode &&
      input.paymentMethodCategory === (quote.paymentMethodCategory ?? "card") &&
      quote.savedInstrumentId === (input.savedInstrumentId ?? null) &&
      (!input.quoteFingerprint || quote.quoteFingerprint === input.quoteFingerprint),
    "funding_identity_conflict",
  );
}

/** Only these reasons, never provider text or account details, go to an account's page. */
function bankFailure(code?: string | null): NonNullable<WalletFundingState["bankFailure"]> {
  switch (code) {
    case "insufficient_funds":
      return "insufficient-funds";
    case "account_closed":
    case "bank_account_unusable":
    case "no_account":
      return "account-unavailable";
    default:
      return "debit-refused";
  }
}

export function createWalletFundingRuntime(deps: WalletFundingRuntimeDeps) {
  const now = () => (deps.now?.() ?? new Date()).toISOString();
  const authority = deps.prepaidRefundAuthority ?? unavailablePrepaidRefundAuthority;
  const { command, stateFor, creationClaimedAt } = walletFundingAggregate(deps.eventStore);
  const currentLimits = async () =>
    decodeWalletFundingLimits(await (deps.resolveLimits?.() ?? Promise.resolve(defaultWalletFundingLimits)));
  /** Refuses unless this account may pay for a funding now, whatever the amount. */
  async function requireFundingOpen(accountId: AccountId) {
    fundingRule(deps.prepaidBalanceSwitch?.acceptsFunding() === true, "funding_prepaid_balance_off");
    const env = deps.environment ?? process.env;
    const production =
      env.DEPLOYMENT_ENVIRONMENT === "production" || (!env.DEPLOYMENT_ENVIRONMENT && env.NODE_ENV === "production");
    if (production) {
      fundingRule(
        env.PRODUCTION_WALLET_FUNDING_APPROVED === "true" && Boolean(env.PRODUCTION_WALLET_FUNDING_REFERENCE?.trim()),
        "funding_production_not_approved",
      );
      const allowlist =
        env.PRODUCTION_WALLET_FUNDING_ACCOUNT_ALLOWLIST?.split(",")
          .map((s) => s.trim())
          .filter(Boolean) ?? [];
      fundingRule(allowlist.length === 0 || allowlist.includes(accountId), "funding_account_not_allowlisted");
    }
    fundingRule(deps.walletFundingEligibilityResolver, "funding_identity_unavailable");
    const eligibility = await deps.walletFundingEligibilityResolver.resolve(accountId);
    fundingRule(eligibility.goodStanding === true, "funding_account_not_in_good_standing");
    fundingRule(!production || eligibility.paymentsTerms !== "not-active", "funding_payments_terms_not_active");
    fundingRule(
      eligibility.paymentsTerms === "not-active" || eligibility.paymentsTerms === "accepted",
      "funding_payments_terms_required",
    );
    return eligibility;
  }
  /** The limits an account has now, with what its Wallet holds. */
  async function allowanceFor(accountId: AccountId, accountCreatedAt: string | null) {
    const accountLimits = await (deps.resolveAccountLimits?.() ?? Promise.resolve(defaultWalletFundingAccountLimits));
    const isNew = isNewAccount(accountLimits, accountCreatedAt, now());
    const { prepaidHoldings } = deps;
    fundingRule(prepaidHoldings, "funding_balance_unavailable");
    const readHoldings = () => prepaidHoldings.read(accountId);
    return {
      accountLimits,
      isNew,
      limits: accountFundingLimits(await currentLimits(), accountLimits, isNew),
      holdings: await lookAtBalance(readHoldings),
      readHoldings,
      maximumBalanceAmount: accountLimits.maximumBalanceAmount,
    };
  }
  async function eligible(input: CreateWalletFundingInput) {
    const limits = await currentLimits();
    fundingRule(
      limits.allowedCurrencies.some((c) => c === input.currencyCode),
      "funding_currency_not_allowed",
    );
    fundingRule(
      limits.allowedMethods.some((m) => m === input.paymentMethodCategory),
      "funding_method_not_allowed",
    );
    fundingRule(compareMoney(input.requestedAmount, limits.minimumAmount) >= 0, "funding_below_minimum");
    fundingRule(compareMoney(input.requestedAmount, limits.maximumAmount) <= 0, "funding_above_maximum");
    const { accountCreatedAt } = await requireFundingOpen(input.accountId);
    const allowance = await allowanceFor(input.accountId, accountCreatedAt);
    fundingRule(compareMoney(input.requestedAmount, allowance.limits.maximumAmount) <= 0, "funding_above_maximum");
    return allowance;
  }
  /**
   * Asks the processor about an unpaid funding and records what it says. With `close`, one that can
   * still be paid is cancelled first. Null means the processor knows no such payment. A payment that
   * was captured or cancelled for another amount, or whose money already went back, is not recorded:
   * `capture` says which, and only the reconciliation report shows it to a person.
   */
  async function observeProvider(
    fundingId: WalletFundingId,
    state: WalletFundingState,
    close: boolean,
    context: EventStoreContext,
  ): Promise<ProviderObservation | null> {
    fundingRule(state.quote, "funding_quote_required");
    const asked = { amount: state.quote.grossAmount, currencyCode: state.quote.currencyCode };
    const result = state.processorPaymentReference
      ? await deps.processorGateway.retrievePaymentResult(state.processorPaymentReference)
      : await deps.processorGateway.retrievePaymentResultByPaymentId?.(fundingId);
    if (!result) return null;
    await command(
      fundingId,
      {
        type: "RecordCreated",
        processorPaymentReference: result.processorPaymentReference,
        processorRedirectUrl: null,
      },
      context,
    );
    let outcome = result.outcome;
    let held = result;
    let cancelled = outcome === "cancelled";
    const bank = state.quote.paymentMethodCategory === "bank-account";
    // A returned debit leaves an intent Stripe can still confirm. First record the refusal,
    // then close the intent before releasing its reservation. Processing is not an idle form.
    if (bank && outcome === "failed")
      await command(
        fundingId,
        {
          type: "ObserveFunding",
          outcome: "failed",
          processorPaymentReference: result.processorPaymentReference,
          reason: bankFailure(result.failureCode),
          at: now(),
        },
        context,
      );
    if (
      (outcome === "pending" || outcome === "failed") &&
      (close || (bank && outcome === "failed")) &&
      !(bank && result.processorStatus === "processing")
    ) {
      const cancellation = await deps.processorGateway.cancelPayment(result.processorPaymentReference, {
        kind: "ungoverned",
      });
      cancelled = cancellation.outcome === "cancelled";
      outcome = cancelled && !bank ? "failed" : cancellation.outcome;
      held = cancellation;
    }
    // The person can retry in Stripe's form between the failed read and cancellation.
    const processingNow = bank && held.processorStatus === "processing";
    if (processingNow && outcome === "pending") outcome = "authorized";
    if (outcome === "captured" && held.returnedMoney) return { result, capture: "funding-provider-money-returned" };
    if (outcome === "captured" ? !isCapturedInFull(held, asked) : cancelled && isForAnotherAmount(held, asked))
      return { result, capture: "funding-provider-amount-mismatch" };
    if (outcome !== "pending" && outcome !== "unknown") {
      if (processingNow && state.status === "failed") await restoreWalletFundingCreation(deps.pool, fundingId);
      const observed = await command(
        fundingId,
        {
          type: "ObserveFunding",
          outcome,
          processorPaymentReference: result.processorPaymentReference,
          processingNow,
          at: now(),
          ...(cancelled && outcome === "failed" ? { reason: "stale_pending" as const } : {}),
        },
        context,
      );
      if (!observed.state.capturedAt && cancelled) await releaseWalletFundingCreation(deps.pool, fundingId);
    }
    return { result: held };
  }
  /**
   * Ends a funding for which the processor has just said that it holds no payment. It says the same of
   * one it was asked for moments ago, so only a creation asked for more than a day ago is ended.
   */
  async function closeNeverCreated(fundingId: WalletFundingId, state: WalletFundingState, context: EventStoreContext) {
    // Without a lookup by funding, or with a payment on record, no answer proved anything.
    if (state.processorPaymentReference || !deps.processorGateway.retrievePaymentResultByPaymentId) return false;
    const claimedAt = await creationClaimedAt(fundingId);
    if (!claimedAt || !(Date.parse(now()) - Date.parse(claimedAt) > FUNDING_WAIT_MS)) return false;
    const ended = await command(fundingId, { type: "FailNeverCreated", at: now() }, context);
    // A webhook can name the payment between our failure event and releasing its room.
    if (!walletFundingClosed(ended.state) || !walletFundingClosed(await stateFor(fundingId))) return false;
    await releaseWalletFundingCreation(deps.pool, fundingId);
    return true;
  }
  async function ownFunding(accountId: AccountId, fundingId: WalletFundingId) {
    const state = await stateFor(fundingId);
    return state.quote?.accountId === accountId ? state : null;
  }
  async function currentPayment(
    accountId: AccountId,
    fundingId: WalletFundingId,
    state: WalletFundingState,
    context: EventStoreContext,
  ): Promise<Readonly<{ state: WalletFundingPaymentState; processorClientSecret?: string; publishableKey?: string }>> {
    if (state.capturedAt) return { state: "captured" };
    if (walletFundingClosed(state)) return { state: "closed" };
    if (!walletFundingPaymentStarted(state)) return { state: "unknown" };
    const observed = await observeProvider(fundingId, state, false, context);
    // Money the processor took but this funding cannot count is neither added nor unpaid.
    if (!observed || observed.capture || observed.result.outcome === "unknown") return { state: "unknown" };
    const { result } = observed;
    if (result.outcome === "captured") return { state: "captured" };
    if (result.outcome === "cancelled") return { state: "closed" };
    if (result.outcome === "authorized" || result.processorStatus === "processing") return { state: "processing" };
    if (
      state.quote?.paymentMethodCategory === "bank-account" &&
      (result.outcome === "failed" || state.status === "failed")
    )
      return { state: "unknown" };
    try {
      await requireFundingOpen(accountId);
    } catch (error) {
      if (error instanceof PaymentsDomainError) return { state: "unavailable" };
      throw error;
    }
    const session = await deps.processorGateway.retrieveWalletFundingConfirmation?.(
      fundingId,
      result.processorPaymentReference,
    );
    const { publishableKey } = deps.processorGateway.getPublicConfiguration();
    if (!session?.processorClientSecret || !publishableKey) return { state: "unknown" };
    return {
      state: result.outcome === "failed" ? "declined" : "ready",
      processorClientSecret: session.processorClientSecret,
      publishableKey,
    };
  }
  /**
   * What sending a started funding's id again answers: that payment, whatever has changed since. Its
   * client secret is included only while the account may still pay for it.
   */
  async function startedPayment(fundingId: WalletFundingId, state: WalletFundingState) {
    let processorClientSecret: string | null = null;
    if (
      state.quote &&
      state.processorPaymentReference &&
      !state.capturedAt &&
      state.status !== "cancelled" &&
      !(
        state.quote.paymentMethodCategory === "bank-account" &&
        (state.status === "failed" || state.status === "authorized")
      )
    ) {
      try {
        await requireFundingOpen(state.quote.accountId);
        const confirmation = await deps.processorGateway.retrieveWalletFundingConfirmation?.(
          fundingId,
          state.processorPaymentReference,
        );
        processorClientSecret = confirmation?.processorClientSecret ?? null;
      } catch (error) {
        if (!(error instanceof PaymentsDomainError))
          logWalletFundingFailure("a started wallet funding's payment step could not be read", error, fundingId);
      }
    }
    return {
      outcome: state.processorPaymentReference ? ("created" as const) : ("reconciliation-required" as const),
      funding: state,
      processorClientSecret,
    };
  }
  async function settle(fundingId: WalletFundingId, refundId: string, context: EventStoreContext) {
    const state = await stateFor(fundingId);
    const operation = state.refunds[refundId];
    fundingRule(operation && state.processorPaymentReference, "refund_not_found");
    if (
      operation.status !== "success-awaiting-commit" &&
      operation.status !== "failure-awaiting-release" &&
      operation.status !== "failure-awaiting-credit"
    )
      return operation;
    // While a report that the refund was paid stands against the failure on record, or has not been
    // checked yet, the refund may have gone through: it is neither released nor credited. A person
    // decides what follows a recorded contradiction; an unchecked report is read again first.
    if (operation.status !== "success-awaiting-commit" && refundSettlementHold(state, refundId)) return operation;
    // A refused creation has no refund to name. Its evidence is the refusal and the complete list.
    const refusedCreation = operation.status === "failure-awaiting-release" && !operation.processorRefundReference;
    fundingRule(
      operation.reservationId &&
        (refusedCreation
          ? operation.rejection?.providerRequestId && operation.absenceEvidenceId
          : operation.processorRefundReference && operation.outcomeEvidenceId),
      "refund_terminal_evidence_required",
    );
    const reservation: PrepaidRefundReservation = {
      accountId: operation.accountId,
      fundingId,
      refundId,
      currencyCode: operation.currencyCode,
      amount: operation.amount,
      reservationId: operation.reservationId,
    };
    try {
      if (operation.status === "failure-awaiting-release") {
        let nonExecution: PrepaidRefundNonExecution;
        if (refusedCreation) {
          fundingRule(
            operation.rejection && isDefiniteRefundRejection(operation.rejection),
            "refund_terminal_evidence_required",
          );
          nonExecution = {
            ...reservation,
            evidence: "create-rejected",
            providerRequestId: operation.rejection.providerRequestId!,
            rejectionCode: refundRejectionCode(operation.rejection),
            absenceEvidenceId: operation.absenceEvidenceId!,
          };
        } else {
          fundingRule(
            operation.processorStatus === "failed" || operation.processorStatus === "cancelled",
            "refund_terminal_evidence_required",
          );
          nonExecution = {
            ...reservation,
            evidence: "refund-failed",
            processorRefundReference: operation.processorRefundReference!,
            processorStatus: operation.processorStatus,
            evidenceId: operation.outcomeEvidenceId!,
          };
        }
        const result = await authority.release(nonExecution);
        fundingRule(result?.outcome === "released", "refund_authority_release_unconfirmed");
        await command(fundingId, { type: "SettleRefundAuthority", refundId, outcome: "released", at: now() }, context);
      } else {
        const success = {
          ...reservation,
          processorPaymentReference: state.processorPaymentReference,
          processorRefundReference: operation.processorRefundReference!,
        };
        // The commit is asked for again before a credit: the failure may have arrived before the
        // success was committed, and a credit only ever follows a commit.
        const committed = await authority.commit({
          ...success,
          factId: `payments.wallet-funding-refunded:${fundingId}:${refundId}`,
        });
        fundingRule(committed?.outcome === "committed", "refund_authority_commit_unconfirmed");
        if (operation.status === "success-awaiting-commit") {
          await command(
            fundingId,
            { type: "SettleRefundAuthority", refundId, outcome: "committed", at: now() },
            context,
          );
        } else {
          fundingRule(
            operation.processorStatus === "failed" || operation.processorStatus === "cancelled",
            "refund_terminal_evidence_required",
          );
          const credited = await authority.credit({
            ...success,
            failureReason: operation.failure?.reason ?? null,
            failureBalanceTransactionReference: operation.failure?.balanceTransactionReference ?? null,
            factId: `payments.wallet-funding-refund-failed:${fundingId}:${refundId}`,
          });
          fundingRule(credited?.outcome === "credited", "refund_authority_credit_unconfirmed");
          await command(
            fundingId,
            { type: "SettleRefundAuthority", refundId, outcome: "credited", at: now() },
            context,
          );
        }
      }
    } catch {
      await command(
        fundingId,
        { type: "RecordRefundException", refundId, exception: "authority-unavailable", at: now() },
        context,
      );
    }
    return (await stateFor(fundingId)).refunds[refundId];
  }
  /** Asks Settlement to settle recorded outside refunds, or with `confirmOnly` whether it already did. */
  async function askOutsideSettlement(
    operation: WalletFundingRefundOperation,
    settlement: WalletFundingOutsideSettlement,
    ask: Readonly<{ unrelatedAdjustmentIds: readonly string[]; confirmOnly: boolean }>,
  ): Promise<PrepaidOutsideRefundAnswer> {
    fundingRule(
      operation.reservationId && operation.rejection?.providerRequestId,
      "refund_outside_settlement_not_held",
    );
    let answer: PrepaidOutsideRefundAnswer | undefined;
    try {
      answer = await authority.settleOutside({
        accountId: operation.accountId,
        fundingId: operation.fundingId,
        refundId: operation.refundId,
        currencyCode: operation.currencyCode,
        amount: operation.amount,
        reservationId: operation.reservationId,
        providerRequestId: operation.rejection.providerRequestId,
        rejectionCode: refundRejectionCode(operation.rejection),
        absenceEvidenceId: settlement.evidenceId,
        outsideRefunds: settlement.refunds,
        ...ask,
      });
    } catch {
      answer = undefined;
    }
    // No answer says nothing about whether the balance changed. The request stays recorded, and
    // asking again finds out first.
    fundingRule(answer, "refund_outside_settlement_unconfirmed");
    return answer;
  }
  /**
   * After a refused creation, asks the processor for every refund of the payment. Only a complete
   * list without this refund lets its reservation go. The creation itself is never sent again.
   */
  async function proveRefundNotMade(fundingId: WalletFundingId, refundId: string, context: EventStoreContext) {
    const state = await stateFor(fundingId);
    const operation = state.refunds[refundId];
    if (
      !operation ||
      !state.processorPaymentReference ||
      operation.status !== "unknown" ||
      !operation.rejection ||
      operation.processorRefundReference !== null
    )
      return;
    let lookup: ProcessorRefundLookup | undefined;
    try {
      lookup = await deps.processorGateway.retrieveWalletFundingRefund?.({
        fundingId,
        refundId,
        processorPaymentReference: state.processorPaymentReference,
        processorRefundReference: null,
      });
    } catch {
      lookup = undefined;
    }
    if (lookup?.outcome === "absent" && lookup.evidenceId.trim()) {
      await command(
        fundingId,
        {
          type: "RecordRefundNonExecution",
          refundId,
          absenceEvidenceId: lookup.evidenceId,
          listedRefunds: lookup.refunds,
          at: now(),
        },
        context,
      );
      return;
    }
    if (
      lookup?.outcome === "found" &&
      lookup.refund.fundingId === fundingId &&
      lookup.refund.refundId === refundId &&
      lookup.refund.processorPaymentReference === state.processorPaymentReference
    ) {
      // The refund exists after all. What the processor says of it now decides, not the refusal.
      await command(fundingId, { type: "ObserveRefund", observation: lookedUp(lookup.refund) }, context);
      if ((await stateFor(fundingId)).refunds[refundId]?.status !== "unknown") return;
    }
    await command(
      fundingId,
      { type: "RecordRefundException", refundId, exception: "create-rejected-proof-indeterminate", at: now() },
      context,
    );
  }
  /**
   * Reads the processor for a refund that reported a success after its recorded failure. Only the
   * processor's own answer for that refund decides: succeeded is recorded as a contradiction for a
   * person, failed or cancelled closes the question, and anything else leaves it open for the next pass.
   */
  async function checkSuccessAfterFailure(fundingId: WalletFundingId, refundId: string, context: EventStoreContext) {
    const state = await stateFor(fundingId);
    const operation = state.refunds[refundId];
    if (!operation?.unverifiedSuccess || !operation.processorRefundReference || !state.processorPaymentReference)
      return;
    const checked = operation.unverifiedSuccess.evidenceId;
    let lookup: ProcessorRefundLookup | undefined;
    try {
      lookup = await deps.processorGateway.retrieveWalletFundingRefund?.({
        fundingId,
        refundId,
        processorPaymentReference: state.processorPaymentReference,
        processorRefundReference: operation.processorRefundReference,
      });
    } catch {
      lookup = undefined;
    }
    if (
      lookup?.outcome !== "found" ||
      lookup.refund.fundingId !== fundingId ||
      lookup.refund.refundId !== refundId ||
      lookup.refund.processorRefundReference !== operation.processorRefundReference ||
      lookup.refund.processorPaymentReference !== state.processorPaymentReference
    )
      return;
    const status = lookup.refund.status;
    if (status !== "succeeded" && status !== "failed" && status !== "cancelled") return;
    await command(
      fundingId,
      {
        type: "RecordRefundSuccessCheck",
        refundId,
        evidenceId: checked,
        confirmed: status === "succeeded" ? lookedUp(lookup.refund) : null,
        at: now(),
      },
      context,
    );
  }
  function lookedUp(
    refund: Extract<ProcessorRefundLookup, { outcome: "found" }>["refund"],
  ): WalletFundingRefundObservation {
    return {
      refundId: refund.refundId,
      processorRefundReference: refund.processorRefundReference,
      amount: refund.amount,
      currencyCode: "usd",
      status: refund.status,
      evidenceId: `lookup:${refund.processorRefundReference}:${refund.status}`,
      at: now(),
      ...(refund.status === "failed" || refund.status === "cancelled"
        ? {
            failureReason: refund.failureReason ?? null,
            failureBalanceTransactionReference: refund.failureBalanceTransactionReference ?? null,
          }
        : {}),
    };
  }
  /** What follows once the processor's word on a refund is on record. */
  async function finishObservedRefund(fundingId: WalletFundingId, refundId: string, context: EventStoreContext) {
    // A check that cannot finish now is not lost: its marker stays and reconciliation reads again.
    await checkSuccessAfterFailure(fundingId, refundId, context).catch(() => undefined);
    await settle(fundingId, refundId, context);
  }
  /**
   * Asks the processor whether it took a captured funding's money back, or gave a paid refund's back,
   * without its report arriving, and records what it finds as that report would have been. Each is
   * recorded once, whether the report comes before, meanwhile, later or never. False, or an error,
   * when the processor did not say all of it in words that can be acted on; what it did say is
   * recorded all the same.
   */
  async function checkReturnedMoney(
    fundingId: WalletFundingId,
    context: EventStoreContext,
    found: (report: FoundReturnedMoney) => void,
    note: (classification: string, refundId?: string) => void,
  ): Promise<boolean> {
    let answered = true;
    const { processorPaymentReference, refunds } = await stateFor(fundingId);
    fundingRule(processorPaymentReference, "funding_provider_reference_required");
    const { processorGateway } = deps;
    const disputes = await processorGateway.retrievePaymentDisputes?.({ processorPaymentReference });
    fundingRule(disputes, "funding_returned_money_unknown");
    for (const dispute of disputes) {
      try {
        const recorded = await command(
          fundingId,
          disputeCommand({
            disputeId: dispute.providerDisputeId,
            amount: dispute.amount,
            currencyCode: dispute.currencyCode,
            feeAmount: dispute.feeAmount,
            lifecycleState: dispute.lifecycleState,
            at: now(),
          }),
          context,
        );
        for (const event of recorded.newEvents)
          if (event.type === "payments.wallet-funding-dispute-recorded")
            found({ fundingId, report: `dispute-${event.data.lifecycle}` });
      } catch (error) {
        // One dispute that cannot be recorded keeps none of the others back.
        if (!(error instanceof PaymentsDomainError)) throw error;
        note(error.code);
        // An outcome other than the recorded one stays as it is until a person looks. Anything else
        // means that the processor's words for the dispute could not be read.
        if (error.code !== "funding_dispute_outcome_conflict") answered = false;
      }
    }
    // Every other refund still waits for the processor, and is asked about in each pass.
    const paid = Object.values(refunds).filter((operation) => operation.status === "committed");
    if (paid.length === 0 || !processorGateway.retrievePaymentRefunds) return answered;
    const held = await processorGateway.retrievePaymentRefunds({
      refundId: paid[0]!.refundId,
      paymentId: fundingId,
      processorPaymentReference,
    });
    fundingRule(held, "funding_returned_money_unknown");
    // The list leaves out a refund that failed or was cancelled. One that is missing, or is listed with
    // a status nobody knows, another amount or another currency, is read by itself.
    const standing = new Map(
      held.refunds
        .filter((refund) => STANDING_REFUND_STATUSES.has(refund.processorStatus))
        .map((refund) => [refund.processorRefundReference, refund]),
    );
    for (const operation of paid) {
      const { refundId, processorRefundReference } = operation;
      if (!processorRefundReference) continue;
      const listed = standing.get(processorRefundReference);
      if (listed?.amount === operation.amount && listed.currencyCode === operation.currencyCode) continue;
      const lookup: ProcessorRefundLookup | undefined = await processorGateway.retrieveWalletFundingRefund?.({
        fundingId,
        refundId,
        processorPaymentReference,
        processorRefundReference,
      });
      if (
        lookup?.outcome !== "found" ||
        lookup.refund.fundingId !== fundingId ||
        lookup.refund.refundId !== refundId ||
        lookup.refund.processorPaymentReference !== processorPaymentReference ||
        lookup.refund.currencyCode !== operation.currencyCode ||
        lookup.refund.status === "unknown"
      ) {
        // One refund it does not say enough about keeps none of the others back.
        note("refund-provider-outcome-unknown", refundId);
        answered = false;
        continue;
      }
      const { status } = lookup.refund;
      const observation = lookedUp(lookup.refund);
      const conflict = refundObservationConflict(operation, observation);
      const ended = status === "failed" || status === "cancelled" ? status : null;
      if (!conflict && !ended) continue;
      const recorded = await command(fundingId, { type: "ObserveRefund", observation }, context);
      if (conflict) {
        // The refund is not the one on record. That is now on record for a person and moves nothing.
        note(conflict, refundId);
        answered = false;
        continue;
      }
      if (ended && recorded.newEvents.some((event) => event.type === "payments.wallet-funding-refund-failed"))
        found({ fundingId, refundId, report: `refund-${ended}` });
      await finishObservedRefund(fundingId, refundId, context);
    }
    return answered;
  }
  async function executeRefund(fundingId: WalletFundingId, refundId: string, context: EventStoreContext) {
    let state = await stateFor(fundingId);
    let operation = state.refunds[refundId];
    fundingRule(operation && state.processorPaymentReference, "refund_not_found");
    if (operation.status === "intent") {
      let result: Awaited<ReturnType<PrepaidRefundAuthority["reserve"]>>;
      try {
        result = await authority.reserve({
          accountId: operation.accountId,
          fundingId,
          refundId,
          amount: operation.amount,
          currencyCode: operation.currencyCode,
        });
      } catch {
        await command(
          fundingId,
          { type: "RecordRefundException", refundId, exception: "authority-unavailable", at: now() },
          context,
        );
        return (await stateFor(fundingId)).refunds[refundId];
      }
      const reservation =
        result?.outcome === "reserved" && Object.keys(result).sort().join(",") === "outcome,reservation"
          ? parsePrepaidRefundReservation(result.reservation, operation)
          : null;
      if (!reservation) {
        await command(
          fundingId,
          {
            type: "RecordRefundException",
            refundId,
            exception: result?.outcome === "refused" ? "authority-refused" : "malformed-grant",
            at: now(),
          },
          context,
        );
        return (await stateFor(fundingId)).refunds[refundId];
      }
      await command(fundingId, { type: "ReserveRefund", reservation, at: now() }, context);
    }
    const claimed = await command(fundingId, { type: "ClaimRefundSubmission", refundId, at: now() }, context);
    state = claimed.state;
    operation = state.refunds[refundId];
    if (claimed.newEvents.length > 0) {
      let response;
      try {
        response = await deps.processorGateway.createRefund({
          paymentId: fundingId,
          refundId,
          purpose: "wallet-funding",
          orderIds: [],
          processorPaymentReference: state.processorPaymentReference!,
          amount: operation.amount,
          currencyCode: operation.currencyCode,
          reason: "Wallet Funding Refund",
          idempotencyKey: operation.providerIdempotencyKey,
        });
      } catch (error) {
        if (error instanceof ProcessorRefundRejectedError && isDefiniteRefundRejection(error.rejection)) {
          // Kept as closed fields only. If this cannot be recorded the refund stays held: without the
          // refusal on record, no list can free it.
          const { httpStatus, providerRequestId, type, code, messageCode, declineCode, param } = error.rejection;
          await command(
            fundingId,
            {
              type: "RecordRefundRejection",
              refundId,
              rejection: { httpStatus, providerRequestId, type, code, messageCode, declineCode, param },
              at: now(),
            },
            context,
          );
          await proveRefundNotMade(fundingId, refundId, context);
          return settle(fundingId, refundId, context);
        }
        // Any other failure says nothing about whether the refund was made.
        await command(
          fundingId,
          { type: "RecordRefundException", refundId, exception: "provider-outcome-unknown", at: now() },
          context,
        );
        return (await stateFor(fundingId)).refunds[refundId];
      }
      const status =
        response.processorStatus === "succeeded" ||
        response.processorStatus === "failed" ||
        response.processorStatus === "pending"
          ? response.processorStatus
          : response.processorStatus === "canceled" || response.processorStatus === "cancelled"
            ? "cancelled"
            : "unknown";
      await command(
        fundingId,
        {
          type: "ObserveRefund",
          observation: {
            refundId,
            processorRefundReference: response.processorRefundReference,
            amount: operation.amount,
            currencyCode: operation.currencyCode,
            status,
            evidenceId: `response:${response.processorRefundReference}:${status}`,
            at: now(),
          },
        },
        context,
      );
    }
    return settle(fundingId, refundId, context);
  }
  return {
    stateFor,
    command,
    projectors: [
      createProjectionHandlerSet({
        projectionName: "payments-wallet-funding-projection",
        handlers: buildWalletFundingProjectionHandlers(deps.pool),
      }),
    ],
    list: (accountId: AccountId) => listWalletFundings(deps.pool, accountId),
    /** Whether this account can add funds now, and how much. The same rules refuse a quote or a charge. */
    async availability(accountId: AccountId): Promise<WalletFundingAvailability> {
      try {
        const { accountCreatedAt } = await requireFundingOpen(accountId);
        const allowance = await allowanceFor(accountId, accountCreatedAt);
        const { limits, accountLimits, isNew } = allowance;
        fundingRule(limits.allowedCurrencies.length > 0, "funding_currency_not_allowed");
        fundingRule(limits.allowedMethods.length > 0, "funding_method_not_allowed");
        const rolling = await walletFundingRemainingAmount(deps.pool, accountId, limits);
        const room = await walletFundingBalanceRoom(deps.pool, accountId, allowance);
        const stated: WalletFundingAccountLimitsView = {
          allowedMethods: limits.allowedMethods,
          maximumBalanceAmount: allowance.maximumBalanceAmount,
          balanceRemainingAmount: room,
          newAccount: isNew
            ? {
                until: newAccountUntil(accountLimits, accountCreatedAt),
                maximumAmount: limits.maximumAmount,
                rollingThirtyDayMaximumAmount: limits.rollingThirtyDayMaximumAmount,
              }
            : null,
          spendWaitHours: {
            card: isNew ? accountLimits.spendWaitHours.card.newAccount : accountLimits.spendWaitHours.card.established,
            "bank-account": isNew
              ? accountLimits.spendWaitHours["bank-account"].newAccount
              : accountLimits.spendWaitHours["bank-account"].established,
          },
        };
        const allowed = [
          [rolling, "funding_rolling_limit_exceeded"],
          [room, "funding_balance_limit_exceeded"],
          [limits.maximumAmount, "funding_above_maximum"],
        ] as const;
        const short = allowed.find(([amount]) => compareMoney(amount, limits.minimumAmount) < 0);
        if (short) return { available: false, reason: short[1], ...stated };
        return {
          available: true,
          currencyCode: "usd",
          minimumAmount: limits.minimumAmount,
          maximumAmount: allowed
            .map(([amount]) => amount)
            .reduce((lowest, amount) => (compareMoney(amount, lowest) < 0 ? amount : lowest)),
          rollingRemainingAmount: rolling,
          ...stated,
        };
      } catch (error) {
        if (error instanceof PaymentsDomainError) return { available: false, reason: error.code };
        throw error;
      }
    },
    /** One of the account's own fundings as recorded, or null. Asks the processor nothing. */
    get: ownFunding,
    /**
     * Asks the processor about one of the account's own fundings, records the answer, and returns what
     * Stripe's fields need while it can still be paid. It never creates a payment.
     */
    async check(accountId: AccountId, fundingId: WalletFundingId, context: EventStoreContext) {
      const before = await ownFunding(accountId, fundingId);
      if (!before) return null;
      let payment: Awaited<ReturnType<typeof currentPayment>>;
      try {
        payment = await currentPayment(accountId, fundingId, before, context);
      } catch (error) {
        logWalletFundingFailure("a wallet funding could not be checked", error, fundingId);
        payment = { state: "unknown" };
      }
      const funding = await stateFor(fundingId);
      const { processorClientSecret, publishableKey } = payment;
      return {
        funding,
        status: funding.status,
        // A webhook may have recorded the capture while the processor was being asked.
        paymentState: funding.capturedAt ? ("captured" as const) : payment.state,
        confirmation:
          !funding.capturedAt && processorClientSecret && publishableKey
            ? { processorClientSecret, publishableKey }
            : null,
      };
    },
    /**
     * Quotes an amount, or starts its payment once the quote is sent back. An id whose payment was
     * started answers with that payment before anything else is checked, so sending it again after the
     * fee, the limits, the account or the setting changed never reads as nothing having been started.
     */
    async create(input: CreateWalletFundingInput, context: EventStoreContext) {
      const requestedAmount = normalizeMoneyAmount(input.requestedAmount, { fieldName: "Requested amount" });
      const known = await stateFor(input.fundingId);
      if (known.quote && walletFundingPaymentStarted(known)) {
        requireSameFunding(known.quote, { ...input, requestedAmount });
        return startedPayment(input.fundingId, known);
      }
      const allowance = await eligible({ ...input, requestedAmount });
      const method = input.paymentMethodCategory;
      fundingRule(
        (method === "card" || method === "bank-account") && allowance.limits.allowedMethods.includes(method),
        "funding_method_not_allowed",
      );
      if (!deps.checkoutProcessingFeePolicyResolver) throw new MarketplaceCheckoutFeePolicyUnavailableError();
      const policy = await deps.checkoutProcessingFeePolicyResolver.resolveCheckoutProcessingFeePolicy();
      const quote = quoteMarketplaceCheckoutFee(
        {
          orderAmount: requestedAmount,
          externalBasisAmount: requestedAmount,
          balanceCreditAmount: "0.00",
          paymentMethodCategory: method,
          quotedAt: now(),
        },
        policy.value,
      );
      if (!input.quoteFingerprint) {
        await requireWalletFundingRoom(deps.pool, input.accountId, requestedAmount, allowance);
        return { outcome: "quoted" as const, quote };
      }
      if (input.quoteFingerprint !== quote.quote_fingerprint) return { outcome: "fee_quote_stale" as const, quote };
      const saved = input.savedInstrumentId
        ? await getSavedCheckoutInstrument(deps.pool, {
            accountId: input.accountId,
            instrumentId: input.savedInstrumentId,
          })
        : null;
      fundingRule(
        !input.savedInstrumentId ||
          (saved && saved.payment_method_category === method && saved.readiness === "ready" && !saved.removed_at),
        "funding_instrument_unavailable",
      );
      const quoted = await command(
        input.fundingId,
        {
          type: "Quote",
          quote: {
            fundingId: input.fundingId,
            accountId: input.accountId,
            requestedAmount,
            feeAmount: quote.marketplace_checkout_fee_amount,
            grossAmount: quote.processor_amount,
            ...(method === "bank-account" ? { paymentMethodCategory: method } : {}),
            currencyCode: "usd",
            quoteFingerprint: quote.quote_fingerprint,
            quotedAt: now(),
            savedInstrumentId: input.savedInstrumentId ?? null,
          },
        },
        context,
      );
      fundingRule(quoted.state.quote, "funding_quote_required");
      await reserveWalletFundingCreation(deps.pool, quoted.state.quote, allowance);
      const claimedAt = now();
      const claimed = await command(input.fundingId, { type: "ClaimCreation", at: claimedAt }, context);
      if (claimed.newEvents.length === 0) return startedPayment(input.fundingId, claimed.state);
      try {
        await requireReservedFundingStillFits(
          deps.pool,
          quoted.state.quote,
          allowance.maximumBalanceAmount,
          allowance.readHoldings,
        );
        // Last, with nothing waited for between this and the call to the processor.
        if (Date.parse(now()) - Date.parse(claimedAt) > CLAIM_SEND_LIMIT_MS) throw balanceUnavailable();
      } catch (error) {
        // Only the request that claimed a creation asks the processor for it. This one did and never will,
        // so the funding ends here and no longer counts.
        await command(input.fundingId, { type: "FailNeverCreated", at: now() }, context);
        await releaseWalletFundingCreation(deps.pool, input.fundingId);
        throw error;
      }
      let result;
      try {
        result = await deps.processorGateway.createPaymentSession({
          paymentId: input.fundingId,
          buyerAccountId: input.accountId,
          orderIds: [],
          purpose: "wallet-funding",
          amount: quote.processor_amount,
          currencyCode: "usd",
          paymentMethodCategory: method,
          description: "Wallet Funding Payment",
          idempotencyKey: `payments:wallet-funding:${input.fundingId}:create`,
          ...(method === "card"
            ? { cardAuthentication: { requestThreeDSecure: "any" as const, reasonCodes: ["wallet-funding"] } }
            : {}),
          marketplaceRiskMetadata: { purpose: "wallet-funding" },
          ...(saved
            ? {
                savedCheckoutInstrument: {
                  instrumentId: saved.instrument_id,
                  providerReference: saved.provider_reference,
                  providerCustomerReference: saved.provider_customer_reference,
                  confirmationExperience: "trusted-payment-step",
                },
              }
            : {}),
        });
      } catch (error) {
        logWalletFundingFailure("a wallet funding's payment creation was not confirmed", error, input.fundingId);
        return {
          outcome: "reconciliation-required" as const,
          funding: claimed.state,
          processorClientSecret: null,
          quote,
        };
      }
      const created = await command(
        input.fundingId,
        {
          type: "RecordCreated",
          processorPaymentReference: result.processorPaymentReference,
          processorRedirectUrl: result.processorRedirectUrl,
        },
        context,
      );
      return {
        outcome: "created" as const,
        funding: created.state,
        processorClientSecret: result.processorClientSecret,
        quote,
      };
    },
    async refund(
      input: Readonly<{ fundingId: WalletFundingId; accountId: AccountId; refundId: string; amount: string }>,
      context: EventStoreContext,
    ) {
      const amount = normalizeMoneyAmount(input.amount, { fieldName: "Refund amount" });
      await command(
        input.fundingId,
        { type: "RequestRefund", identity: { ...input, amount, currencyCode: "usd" }, at: now() },
        context,
      );
      return executeRefund(input.fundingId, input.refundId, context);
    },
    async processWebhook(
      event: PaymentProcessorWebhookEvent,
      context: EventStoreContext,
      transaction?: Pick<PaymentWebhookTransaction, "db" | "eventStore" | "afterCommit">,
    ): Promise<boolean> {
      const db = transaction?.db ?? deps.pool;
      const fundingId = event.internalPaymentId?.startsWith("wfp_")
        ? (event.internalPaymentId as WalletFundingId)
        : await fundingIdForProcessorReference(db, event.processorPaymentReference);
      if (!fundingId) return false;
      const { command, stateFor } = walletFundingAggregate(transaction?.eventStore ?? deps.eventStore);
      let state = await stateFor(fundingId);
      fundingRule(state.quote, "funding_webhook_target_not_ready");
      const asked = { amount: state.quote.grossAmount, currencyCode: state.quote.currencyCode };
      const bank = state.quote.paymentMethodCategory === "bank-account";
      if (!state.processorPaymentReference) {
        await command(
          fundingId,
          {
            type: "RecordCreated",
            processorPaymentReference: event.processorPaymentReference,
            processorRedirectUrl: null,
          },
          context,
        );
        state = await stateFor(fundingId);
        // A never-created finding may have released the room since the webhook's first read.
        if (bank && state.status === "failed") await restoreWalletFundingCreation(db, fundingId);
      }
      fundingRule(
        state.processorPaymentReference === event.processorPaymentReference,
        "funding_provider_reference_conflict",
      );
      if (event.kind === "payment-refunded") {
        const status =
          event.processorStatus === "succeeded" ||
          event.processorStatus === "failed" ||
          event.processorStatus === "pending"
            ? event.processorStatus
            : event.processorStatus === "canceled" || event.processorStatus === "cancelled"
              ? "cancelled"
              : "unknown";
        if (!event.refundId || !event.processorRefundReference || !event.amount || event.currencyCode !== "usd") {
          await command(
            fundingId,
            {
              type: "RecordRefundAttention",
              attention: {
                reason: "unknown-refund-identity",
                observation: {
                  refundId: event.refundId ?? null,
                  processorRefundReference: event.processorRefundReference ?? null,
                  amount: event.amount ?? null,
                  currencyCode: event.currencyCode ?? null,
                  status,
                  evidenceId: event.eventId,
                  at: event.occurredAt,
                },
              },
            },
            context,
          );
          return true;
        }
        const observation: WalletFundingRefundObservation = {
          refundId: event.refundId,
          processorRefundReference: event.processorRefundReference,
          amount: event.amount,
          currencyCode: "usd",
          status,
          evidenceId: event.eventId,
          at: event.occurredAt,
          ...(status === "failed" || status === "cancelled"
            ? {
                failureReason: event.failureCode ?? null,
                failureBalanceTransactionReference: event.refundFailureBalanceTransactionReference ?? null,
              }
            : {}),
        };
        const observed = await command(fundingId, { type: "ObserveRefund", observation }, context);
        const operation = observed.state.refunds[event.refundId];
        if (operation && !refundObservationConflict(operation, observation)) {
          // Settlement may change a reservation only after its terminal evidence is durable.
          const finish = () => finishObservedRefund(fundingId, observation.refundId, context);
          if (transaction) transaction.afterCommit(finish);
          else await finish();
        }
      } else if (event.kind === "payment-disputed") {
        await command(
          fundingId,
          disputeCommand({
            disputeId: event.providerObjectReference,
            amount: event.amount,
            currencyCode: event.currencyCode,
            feeAmount: event.disputeFeeAmount,
            lifecycleState: event.disputeLifecycleState,
            at: event.occurredAt,
          }),
          context,
        );
      } else if (event.kind === "payment-early-fraud-warning") {
        await command(
          fundingId,
          {
            type: "RecordFraudWarning",
            warningId: event.providerObjectReference ?? event.eventId,
            at: event.occurredAt,
          },
          context,
        );
      } else if (
        ["payment-authorized", "payment-captured", "payment-failed", "payment-cancelled"].includes(event.kind)
      ) {
        // Reconciliation reports added funds whose money already went back.
        if (event.kind === "payment-captured" && event.returnedMoney === "all" && !state.capturedAt) return true;
        // It also reports a payment that was made for other money than was asked for.
        if (
          !state.capturedAt &&
          ((event.kind === "payment-captured" && event.amount !== undefined && !isCapturedInFull(event, asked)) ||
            (event.kind === "payment-cancelled" && isForAnotherAmount(event, asked)))
        )
          return true;
        const outcome =
          event.kind === "payment-authorized"
            ? "authorized"
            : event.kind === "payment-captured"
              ? "captured"
              : event.kind === "payment-failed"
                ? "failed"
                : "cancelled";
        const observed = await command(
          fundingId,
          {
            type: "ObserveFunding",
            outcome,
            processorPaymentReference: event.processorPaymentReference,
            at: event.occurredAt,
            ...(bank && outcome === "failed" ? { reason: bankFailure(event.failureCode) } : {}),
          },
          context,
        );
        if (!observed.state.capturedAt && outcome === "cancelled") await releaseWalletFundingCreation(db, fundingId);
        if (bank && outcome === "failed" && observed.state.status === "failed" && observed.newEvents.length) {
          // No provider calls inside the webhook transaction. If the close is unanswered the
          // reservation remains counted and reconciliation asks again.
          const closeFailed = async () => {
            try {
              await observeProvider(fundingId, observed.state, false, context);
            } catch (error) {
              logWalletFundingFailure("a failed bank debit could not be closed", error, fundingId);
            }
          };
          if (transaction) transaction.afterCommit(closeFailed);
          else await closeFailed();
        }
      }
      return true;
    },
    async reconcile(context: EventStoreContext) {
      const candidates = await deps.pool.query<{ funding_id: WalletFundingId }>(
        `SELECT c.funding_id FROM payments_wallet_funding_creation_reservations c
         LEFT JOIN payments_wallet_funding_pages p ON p.funding_id = c.funding_id
         WHERE p.funding_id IS NULL OR
           (p.state->>'capturedAt' IS NULL AND p.status NOT IN ('failed', 'cancelled')) OR
           (NOT c.released AND p.status IN ('failed', 'cancelled')) OR
           EXISTS (SELECT 1 FROM jsonb_each(p.state->'refunds') r WHERE (r.value->>'status' NOT IN ('committed', 'released', 'credited', 'refused')
             AND NOT (r.value->>'status' = 'intent' AND r.value->>'exception' IS NOT DISTINCT FROM 'authority-refused'))
             OR jsonb_typeof(r.value->'unverifiedSuccess') = 'object')
         ORDER BY reconciled_at NULLS FIRST, created_at LIMIT 100`,
      );
      const attention: { fundingId: WalletFundingId; refundId?: string; classification: string }[] = [];
      let attentionCount = 0;
      const note = (fundingId: WalletFundingId, classification: string, refundId?: string) => {
        attentionCount += 1;
        if (attention.length < 100) attention.push({ fundingId, classification, ...(refundId ? { refundId } : {}) });
      };
      for (const { funding_id: fundingId } of candidates.rows) {
        try {
          let state = await stateFor(fundingId);
          if (!state.quote) {
            note(fundingId, "funding-intent-missing");
            continue;
          }
          // Close idle forms when funding stops, not a bank debit already in processing.
          const stale =
            Date.parse(now()) - Date.parse(state.quote.quotedAt) > FUNDING_WAIT_MS ||
            deps.prepaidBalanceSwitch?.acceptsFunding() === false;
          if (stale && !state.submissionClaimed && state.status === "quoted") {
            state = (await command(fundingId, { type: "FailUnsubmitted", at: now() }, context)).state;
          }
          if (walletFundingClosed(state)) await releaseWalletFundingCreation(deps.pool, fundingId);
          else if (!state.capturedAt && walletFundingPaymentStarted(state)) {
            const observed = await observeProvider(fundingId, state, stale, context);
            if (observed?.capture) note(fundingId, observed.capture);
            else if (!observed && !(await closeNeverCreated(fundingId, state, context)))
              note(fundingId, "funding-provider-outcome-unknown");
          }
          state = await stateFor(fundingId);
          for (const operation of Object.values(state.refunds)) {
            if (operation.status === "refused") continue;
            if (operation.unverifiedSuccess) {
              await checkSuccessAfterFailure(fundingId, operation.refundId, context);
              if ((await stateFor(fundingId)).refunds[operation.refundId]?.unverifiedSuccess)
                note(fundingId, "refund-success-after-failure-unverified", operation.refundId);
            }
            if (operation.status === "unknown" && operation.rejection && !operation.processorRefundReference) {
              // A refused creation waits only for the list. Its exception, if one stays, is noted below.
              await proveRefundNotMade(fundingId, operation.refundId, context);
            } else if (["submitting", "pending", "unknown"].includes(operation.status)) {
              const lookup = await deps.processorGateway.retrieveWalletFundingRefund?.({
                fundingId,
                refundId: operation.refundId,
                processorPaymentReference: state.processorPaymentReference!,
                processorRefundReference: operation.processorRefundReference,
              });
              // Without a recorded refusal, a list that does not hold the refund proves nothing: the
              // creation may not have reached the processor yet, or may still be on its way.
              if (
                lookup?.outcome === "found" &&
                lookup.refund.fundingId === fundingId &&
                lookup.refund.refundId === operation.refundId &&
                lookup.refund.processorPaymentReference === state.processorPaymentReference
              ) {
                await command(fundingId, { type: "ObserveRefund", observation: lookedUp(lookup.refund) }, context);
              } else note(fundingId, "refund-provider-outcome-unknown", operation.refundId);
            } else if (operation.status === "intent" || operation.status === "reserved") {
              await executeRefund(fundingId, operation.refundId, context);
            }
            const settled = await settle(fundingId, operation.refundId, context);
            const hold =
              settled.status === "failure-awaiting-release" || settled.status === "failure-awaiting-credit"
                ? refundSettlementHold(await stateFor(fundingId), operation.refundId)
                : null;
            if (hold === "contradicted") note(fundingId, "refund-failure-contradicted", operation.refundId);
            else if (settled.exception) note(fundingId, settled.exception, operation.refundId);
          }
        } catch {
          note(fundingId, "funding-reconciliation-required");
        } finally {
          await deps.pool.query(
            "UPDATE payments_wallet_funding_creation_reservations SET reconciled_at = now() WHERE funding_id = $1",
            [fundingId],
          );
        }
      }
      // Added funds the processor may have taken back since, or a paid refund it may have failed. Its
      // own report normally says so; this finds the ones whose report never arrived.
      const returnedMoney = { checked: 0, unanswered: 0, found: [] as FoundReturnedMoney[] };
      const due = deps.processorGateway.retrievePaymentDisputes
        ? await listWalletFundingsDueForReturnedMoneyCheck(deps.pool, RETURNED_MONEY_CHECKS_PER_PASS)
        : [];
      for (const check of due) {
        if (returnedMoney.unanswered === RETURNED_MONEY_UNANSWERED_PER_PASS) break;
        const { fundingId } = check;
        returnedMoney.checked += 1;
        const answered = await checkReturnedMoney(
          fundingId,
          context,
          (report) => returnedMoney.found.push(report),
          (classification, refundId) => note(fundingId, classification, refundId),
        ).catch(() => false);
        if (!answered) {
          returnedMoney.unanswered += 1;
          note(fundingId, RETURNED_MONEY_UNKNOWN);
        }
        await scheduleReturnedMoneyCheck(deps.pool, check, answered);
      }
      // `attention` and `attentionCount` are what this pass could not finish, an ordinary pending
      // refund included. What waits for a person is counted apart, by the operator read itself, so
      // the job and that read never disagree: matters on record that no operator has acknowledged,
      // and refunds that cannot go on by themselves. The refused creations of the last day are
      // counted so that a run of them shows.
      const operator = await listWalletFundingRefundAttention(deps.pool, { limit: 100 });
      const refusedCreations = await countRefusedRefundCreations(
        deps.pool,
        new Date(Date.parse(now()) - 24 * 60 * 60 * 1000).toISOString(),
      );
      return {
        checked: candidates.rows.length,
        returnedMoney,
        attention,
        attentionCount,
        operatorAttentionCount: operator.total,
        recordedAttentionCount: operator.recordedTotal,
        operatorAttention: operator.items.map((item) => ({
          kind: item.kind,
          fundingId: item.fundingId,
          reason: item.reason,
          ...(item.refundId ? { refundId: item.refundId } : {}),
        })),
        refusedCreations: { sinceHours: 24, ...refusedCreations },
      };
    },
    /** What waits for a person across accounts. See `listWalletFundingRefundAttention`. */
    listRefundAttention: (params: Readonly<{ limit?: number; offset?: number; includeAcknowledged?: boolean }> = {}) =>
      listWalletFundingRefundAttention(deps.pool, params),
    /**
     * Why a refund's recorded failure must not be settled now, read from the funding's own stream.
     * Settlement asks this before it returns a failed refund to the balance from the fact alone.
     */
    refundSettlementHold: async (fundingId: string, refundId: string) =>
      refundSettlementHold(await stateFor(fundingId as WalletFundingId), refundId),
    /**
     * Records that an operator has taken on one recorded matter, by its place in the funding's list.
     * The matter stays on record and still holds what it held; it only stops being counted as new.
     */
    async acknowledgeRefundAttention(
      input: Readonly<{ fundingId: WalletFundingId; index: number; by: string; reason: string }>,
      context: EventStoreContext,
    ) {
      const result = await command(
        input.fundingId,
        { type: "AcknowledgeRefundAttention", index: input.index, by: input.by, reason: input.reason, at: now() },
        context,
      );
      const entry = (result.state.refundAttention ?? [])[input.index];
      fundingRule(entry?.acknowledgement, "refund_attention_not_found");
      return {
        fundingId: input.fundingId,
        index: input.index,
        reason: entry.reason,
        acknowledgement: entry.acknowledgement,
      };
    },
    /**
     * Has the processor read again, now, for a refund creation it refused, and keeps who asked and
     * why with the refund. Only what the processor says settles the refund, by the same rules as the
     * scheduled pass: the reservation is released when the complete list holds no refund for this
     * creation, no live refund this funding did not make, and live refunds that leave the amount
     * covered; a refund the list does hold for it is followed instead; anything else leaves it held.
     * Nothing here lets the operator choose the outcome or set a listed refund aside. Asked again for
     * a refund that has already moved on, it answers with where the refund stands.
     */
    async recheckRejectedRefund(
      input: Readonly<{ fundingId: WalletFundingId; refundId: string; reason: string; by: string }>,
      context: EventStoreContext,
    ) {
      fundingRule(input.reason.trim() && input.by.trim(), "refund_recheck_reason_required");
      const before = (await stateFor(input.fundingId)).refunds[input.refundId];
      fundingRule(before, "refund_not_found");
      fundingRule(before.rejection, "refund_recheck_not_applicable");
      try {
        await proveRefundNotMade(input.fundingId, input.refundId, context);
      } catch (error) {
        // Something else moved the refund on between the read and the record. Where it stands now is the answer.
        if (!(error instanceof PaymentsDomainError) || error.code !== "refund_rejection_required") throw error;
      }
      await command(
        input.fundingId,
        { type: "RecordRefundRecheck", refundId: input.refundId, by: input.by, reason: input.reason, at: now() },
        context,
      );
      return settle(input.fundingId, input.refundId, context);
    },
    /**
     * Takes refunds of the payment that Payments did not make off the balance, and so ends the
     * refused refund they kept on hold. The operator names every such refund. The processor's
     * complete list is read again first, and the request is refused when the named refunds are not
     * the whole difference between that list and what this funding knows. Settlement then does both
     * in one commit, or refuses and changes nothing. Asked again once it is done, it answers with
     * where the refund stands; asked again after an answer was lost, it first finds out whether the
     * balance already shows it. `settled-otherwise` means another request settled the refund with
     * other outside refunds than the ones named here: only those of the answer came off the balance.
     */
    async settleOutsideRefunds(
      input: Readonly<{
        fundingId: WalletFundingId;
        refundId: string;
        processorRefundReferences: readonly string[];
        unrelatedAdjustmentIds: readonly string[];
        reason: string;
        by: string;
      }>,
      context: EventStoreContext,
    ): Promise<
      | Readonly<{ outcome: "settled" | "settled-otherwise"; refund: WalletFundingRefundOperation }>
      | Extract<PrepaidOutsideRefundAnswer, { outcome: "refused" }>
    > {
      const { fundingId, refundId } = input;
      const record = async (
        request: WalletFundingOutsideSettlement,
        settledRefunds: WalletFundingOutsideSettlement["refunds"] | null,
      ) => {
        await command(
          fundingId,
          { type: "RecordOutsideRefundSettlement", refundId, request, settledRefunds, at: now() },
          context,
        );
        return (await stateFor(fundingId)).refunds[refundId]!;
      };
      // What was settled can be other refunds than the ones named here, and the operator must see it.
      const answered = (refund: WalletFundingRefundOperation) => ({
        outcome: sameRefundReferences(
          (refund.outsideSettlement?.refunds ?? []).map((settled) => settled.processorRefundReference),
          input.processorRefundReferences,
        )
          ? ("settled" as const)
          : ("settled-otherwise" as const),
        refund,
      });
      const state = await stateFor(fundingId);
      const before = state.refunds[refundId];
      fundingRule(before && state.processorPaymentReference, "refund_not_found");
      const recorded = before.outsideSettlement;
      if (recorded?.settledAt) return answered(before);
      if (recorded) {
        const found = await askOutsideSettlement(before, recorded, { unrelatedAdjustmentIds: [], confirmOnly: true });
        if (found.outcome === "settled") return answered(await record(recorded, found.refunds));
      }
      fundingRule(isHeldRefusedCreation(before), "refund_outside_settlement_not_held");
      let lookup: ProcessorRefundLookup | undefined;
      try {
        lookup = await deps.processorGateway.retrieveWalletFundingRefund?.({
          fundingId,
          refundId,
          processorPaymentReference: state.processorPaymentReference,
          processorRefundReference: null,
        });
      } catch {
        lookup = undefined;
      }
      // A list that holds the refused refund after all is not one this can settle: a recheck follows it.
      fundingRule(lookup?.outcome !== "found", "refund_outside_settlement_not_held");
      fundingRule(
        lookup?.outcome === "absent" && lookup.evidenceId.trim(),
        "refund_outside_settlement_list_unavailable",
      );
      await command(
        fundingId,
        {
          type: "RequestOutsideRefundSettlement",
          refundId,
          processorRefundReferences: input.processorRefundReferences,
          listedRefunds: lookup.refunds,
          evidenceId: lookup.evidenceId,
          by: input.by,
          reason: input.reason,
          at: now(),
        },
        context,
      );
      const requested = (await stateFor(fundingId)).refunds[refundId]!;
      const request = requested.outsideSettlement;
      fundingRule(request, "refund_outside_settlement_unconfirmed");
      // Another request finished in between: nothing more is asked for.
      if (request.settledAt) return answered(requested);
      const answer = await askOutsideSettlement(requested, request, {
        unrelatedAdjustmentIds: input.unrelatedAdjustmentIds,
        confirmOnly: false,
      });
      if (answer.outcome === "refused") {
        await record(request, null);
        return answer;
      }
      fundingRule(answer.outcome === "settled", "refund_outside_settlement_unconfirmed");
      return answered(await record(request, answer.refunds));
    },
  };
}
export type WalletFundingServices = ReturnType<typeof createWalletFundingRuntime>;
