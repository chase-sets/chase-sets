import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createDurableJobProgressCheckpoint,
  runDurableJobSideEffect,
  type DurableJobExecutionContext,
} from "@chase-sets/platform-runtime/durable-job-store";
import { sumMoneyAmounts } from "@chase-sets/primitives/money";
import { createId } from "@chase-sets/primitives/typed-ids";
import { isProviderRefusal, ProviderAdapterError } from "@chase-sets/http/provider-errors";
import type { AccountId, PayoutId } from "@chase-sets/primitives/typed-ids";
import type {
  CreatedProviderPayout,
  CreatedProviderTransfer,
  RetrievedProviderPayout,
} from "@chase-sets/money-movement";
import {
  normalizeCurrencyCode,
  normalizeMoneyAmount,
  normalizeSignedMoneyAmount,
  SettlementDomainError,
  subtractMoney,
} from "../../../support/runtime-support/common";
import {
  FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY,
  PAYOUT_RECONCILIATION_CLAIM_TTL_MS,
  getPayoutByProviderPayoutReference,
  listSettlementProviderOperationsForPayout,
  listSettlementProviderIdempotencyKeys,
  listSettlementReconciliationRuns,
  listPayoutsNeedingReconciliation,
  renewPayoutReconciliationWorkClaim,
  recordSettlementReconciliationRun,
  recordSettlementProviderIdempotencyKey,
  recordSettlementProviderOperationFailed,
  recordSettlementProviderOperationPending,
  recordSettlementProviderOperationSucceeded,
  type SettlementProviderOperationRow,
  type SettlementPayoutRow,
} from "../read-model/queries";
import { createClosedAccountBalances } from "../../wallets/read-model/closed-account-balances";
import { listBalanceCreditShortfalls } from "../../wallets/read-model/queries";
import {
  calculateCanonicalMoneyOrThrow,
  CLOSED_PAYOUT_HAS_A_TRANSFER_ON_RECORD,
  EARLIER_TRANSFER_NOT_CONFIRMED,
  FAILED_PAYOUT_HAS_NO_ACCOUNT_TO_CHECK,
  FAILED_PAYOUT_TRANSFER_COULD_NOT_BE_ASKED_ABOUT,
  isPayoutReconciliationJobHandoff,
  isTerminalProviderFailure,
  PAID_FOR_A_LOCALLY_FAILED_PAYOUT,
  PAYOUT_HAS_NO_ACCOUNT_TO_BE_CHECKED_ON,
  PAYOUT_HAS_NO_ACCOUNT_TO_BE_SENT_TO,
  PAYOUT_NOT_SENT_AFTER_REPEATED_ATTEMPTS,
  payoutAmounts,
  payoutReconciliationErrorCode,
  payoutReconciliationJobProgress,
  providerErrorMessage,
  providerOperationByKind,
  providerSilentAboutPayout,
  type PayoutPrimitives,
  type PayoutProviderAttempt,
} from "./payout-primitives";
import type {
  PayoutReconciliationJobProgress,
  PayoutReconciliationJobResult,
  PayoutRuntimeDeps,
  PayoutServices,
} from "./runtime";

type PayoutReconciliationMember =
  | "reconcileProviderPayout"
  | "reconcilePayoutsNeedingAttention"
  | "listPayoutsNeedingReconciliation"
  | "listProviderIdempotencyKeys"
  | "listReconciliationRuns"
  | "listNegativeBalanceAccounts"
  | "listBalanceCreditShortfalls"
  | "listClosedAccountBalances"
  | "getPlatformBalanceForecast";

/**
 * The reconciliation members of PayoutServices. The provider payout read also
 * takes the cancellation signal that durable reconciliation work passes
 * through, and the provider attempt a caller holds for the payout; the public
 * member type exposes neither.
 */
export type PayoutReconciliation = Readonly<
  Omit<Pick<PayoutServices, PayoutReconciliationMember>, "reconcileProviderPayout"> & {
    reconcileProviderPayout: (
      params: Parameters<PayoutServices["reconcileProviderPayout"]>[0] & Readonly<{ attemptId?: string }>,
      context: EventStoreContext,
      options?: Readonly<{ signal?: AbortSignal }>,
    ) => ReturnType<PayoutServices["reconcileProviderPayout"]>;
  }
>;

const NO_EARLIER_ATTEMPT = { outcome: "none" } as const;

/** How far the provider's clock may differ from ours when looking for what an earlier attempt created. */
const PROVIDER_CLOCK_ALLOWANCE_MS = 24 * 60 * 60 * 1000;

/** How long after its request a payout may keep being tried again before a person is asked to look at it. */
const RETRY_REVIEW_AFTER_MS = 60 * 60 * 1000;
/**
 * How long after a transfer attempt that left no answer the provider's "no such transfer" is taken as final. It is
 * far longer than a request to the provider or a caller's hold on a payout can last.
 */
const UNANSWERED_TRANSFER_SETTLES_AFTER_MS = 15 * 60 * 1000;

const DIFFERENT_PROVIDER_ACCOUNTS = "A payout's transfer and provider payout name different provider accounts.";
export const PROVIDER_PAYOUT_DIFFERS = "Stripe's payout does not match this one.";
const RECORDED_REQUEST_DIFFERS = "This payout is not what was asked of Stripe before.";
const NO_PROVIDER_ACCOUNT = "Payout setup must include a provider account for reconciliation.";

/** The provider account a recorded transfer or provider payout request named. Null when its record does not say. */
function recordedProviderAccount(operation: SettlementProviderOperationRow | null): string | null {
  const request = operation?.request_json;
  const account =
    request && typeof request === "object" ? (request as Record<string, unknown>).providerReference : null;
  return typeof account === "string" && account.trim() ? account : null;
}

/** A payout as its page or its own history has it. */
type IdentifiedPayout = Pick<SettlementPayoutRow, "payout_id" | "account_id" | "currency_code">;

/**
 * Whether the provider's payout under `reference` is this payout, and all of it. A report without an amount or a
 * currency does not say so. One without a payout marker does, when everything else agrees.
 */
export function reportsThisPayout(
  reported: Pick<RetrievedProviderPayout, "providerPayoutReference" | "payoutId" | "amount" | "currencyCode">,
  payout: IdentifiedPayout,
  reference: string,
) {
  return (
    reported.providerPayoutReference === reference &&
    (reported.payoutId === null || reported.payoutId === payout.payout_id) &&
    reported.amount === payoutAmounts(payout).netAmount &&
    reported.currencyCode === payout.currency_code
  );
}

/**
 * Whether a transfer or provider payout was requested for something else than this payout. The provider account is not
 * compared here: a payout stays with the account its transfer named.
 */
function recordedRequestDiffers(operations: readonly SettlementProviderOperationRow[], payout: IdentifiedPayout) {
  const own = {
    payoutId: payout.payout_id,
    accountId: payout.account_id,
    amount: payoutAmounts(payout).netAmount,
    currencyCode: payout.currency_code,
  };
  return operations
    .filter(({ operation_kind: kind }) =>
      ["platform-transfer-create", "connected-account-payout-create"].includes(kind),
    )
    .some(({ request_json: request }) => {
      const recorded = (request ?? {}) as Readonly<Record<string, unknown>>;
      return Object.entries(own).some(
        ([field, value]) => typeof recorded[field] === "string" && recorded[field] !== value,
      );
    });
}

/**
 * Why a payout's recorded requests do not say one thing about where its money went. Null when they do.
 * A matching paid report still completes such a payout, because it states what happened. A failed one credits
 * nothing: the money may be somewhere these records do not say.
 */
export function payoutRecordsDiffer(
  operations: readonly SettlementProviderOperationRow[],
  payout: IdentifiedPayout,
): string | null {
  const transferAccount = recordedProviderAccount(providerOperationByKind(operations, "platform-transfer-create"));
  const payoutAccount = recordedProviderAccount(providerOperationByKind(operations, "connected-account-payout-create"));
  if (transferAccount && payoutAccount && transferAccount !== payoutAccount) {
    return DIFFERENT_PROVIDER_ACCOUNTS;
  }
  return recordedRequestDiffers(operations, payout) ? RECORDED_REQUEST_DIFFERS : null;
}

function isNotFoundAtProvider(error: unknown) {
  return error instanceof ProviderAdapterError && error.providerStatus === 404;
}

/** Whether a payout has been tried for so long that a person is asked to look at it. */
function isPastRetryReview(payout: SettlementPayoutRow) {
  return Date.now() - Date.parse(payout.requested_at) > RETRY_REVIEW_AFTER_MS;
}

function compactPayoutReconciliationJobResult(
  input: Readonly<{ checked: number; reconciled: number; ignored: number; skipped: number }>,
): PayoutReconciliationJobResult {
  return {
    ...input,
    errors: [],
  };
}

function createPayoutReconciliationProgressCheckpoint(
  jobContext: DurableJobExecutionContext<PayoutReconciliationJobProgress, PayoutReconciliationJobResult>,
) {
  return createDurableJobProgressCheckpoint(jobContext, {
    minIntervalMs: 1_000,
    minCompletedDelta: 10,
    minRenewIntervalMs: 5_000,
    completed: (progress) => progress.completed,
    isTerminal: (progress) => progress.phase === "completed" || progress.phase === "failed",
  });
}

/**
 * Provider-state reconciliation: converges payouts that need attention with
 * the provider (resubmitting a missing transfer or payout under its recorded
 * idempotency identity, then completing or failing it), records each run, and
 * serves the operator reconciliation and money-health reads.
 */
export function createPayoutReconciliation(
  deps: Pick<PayoutRuntimeDeps, "db" | "wallets" | "payoutReadiness" | "moneyMovementGateway" | "closedAccounts">,
  primitives: Pick<
    PayoutPrimitives,
    | "commandHandler"
    | "recordOperation"
    | "claimProviderAttempt"
    | "recordPayoutProviderReferences"
    | "completePayoutFromProvider"
    | "loadCommittedPayoutFunds"
    | "failPayoutAndReverseWallet"
  >,
): PayoutReconciliation {
  const {
    commandHandler,
    recordOperation,
    claimProviderAttempt,
    recordPayoutProviderReferences,
    completePayoutFromProvider,
    loadCommittedPayoutFunds,
    failPayoutAndReverseWallet,
  } = primitives;

  async function reconcileProviderPayout(
    params: Readonly<{
      providerPayoutReference: string;
      attemptId?: string;
      /** The payout the provider payout belongs to, from a caller that knows it before the payout page does. */
      payout?: SettlementPayoutRow;
    }>,
    context: EventStoreContext,
    options: Readonly<{ signal?: AbortSignal }> = {},
  ) {
    const payout = params.payout ?? (await getPayoutByProviderPayoutReference(deps.db, params.providerPayoutReference));
    if (!payout) {
      await recordOperation({
        kind: "money-movement-webhook-ignored",
        providerPayoutReference: params.providerPayoutReference,
        reason: "Payout not found during reconciliation.",
      });
      return { received: true, ignored: true };
    }

    // A provider payout stays on the account it was created on, whichever account the seller has set up since. A
    // payout whose records name no account is read on the seller's account, as it was before accounts were kept.
    const operations = await listSettlementProviderOperationsForPayout(deps.db, payout.payout_id);
    const transferAccount = recordedProviderAccount(providerOperationByKind(operations, "platform-transfer-create"));
    const payoutAccount = recordedProviderAccount(
      providerOperationByKind(operations, "connected-account-payout-create"),
    );
    const requireReview = async (reason: string) => {
      await recordOperation({
        kind: "payout-review-required",
        accountId: payout.account_id,
        payoutId: payout.payout_id,
        providerPayoutReference: params.providerPayoutReference,
        reason,
      });
    };
    const recordsDiffer = payoutRecordsDiffer(operations, payout);
    if (recordsDiffer) {
      await requireReview(recordsDiffer);
    }
    const sentFrom = payoutAccount ?? transferAccount;
    const providerReference =
      sentFrom ?? (await deps.payoutReadiness.getPayoutReadiness(payout.account_id)).provider_reference;
    if (!providerReference) {
      if (!isPastRetryReview(payout)) {
        throw new SettlementDomainError(NO_PROVIDER_ACCOUNT);
      }
      if (payout.status !== "completed") {
        await requireReview(PAYOUT_HAS_NO_ACCOUNT_TO_BE_CHECKED_ON);
      }
      return { received: true, ignored: true };
    }

    let providerPayout: Awaited<ReturnType<typeof deps.moneyMovementGateway.retrieveConnectedAccountPayout>>;
    try {
      providerPayout = await deps.moneyMovementGateway.retrieveConnectedAccountPayout(
        { providerReference, providerPayoutReference: params.providerPayoutReference },
        options,
      );
    } catch (error) {
      if (!isProviderRefusal(error) || !isPastRetryReview(payout)) {
        throw error;
      }
      // The provider will not report on this payout where it should be, and asking again does not change that. A
      // person looks at it; no money moves by itself. A paid payout that is only being asked about again is left.
      if (payout.status !== "completed") {
        await requireReview(
          providerSilentAboutPayout(isNotFoundAtProvider(error) ? "missing" : "refused", sentFrom !== null),
        );
      }
      return { received: true, ignored: true };
    }

    if (["paid", "succeeded", "completed"].includes(providerPayout.providerStatus)) {
      if (payout.status === "failed") {
        await recordOperation({
          kind: "payout-review-required",
          accountId: payout.account_id,
          payoutId: payout.payout_id,
          providerPayoutReference: params.providerPayoutReference,
          reason: PAID_FOR_A_LOCALLY_FAILED_PAYOUT,
        });
        return { received: true, ignored: true };
      }
      if (!reportsThisPayout(providerPayout, payout, params.providerPayoutReference)) {
        await requireReview(PROVIDER_PAYOUT_DIFFERS);
        return { received: true, ignored: true };
      }
      const completion = await completePayoutFromProvider(
        {
          payoutId: payout.payout_id,
          accountId: payout.account_id,
          providerPayoutReference: params.providerPayoutReference,
          providerStatus: providerPayout.providerStatus,
          completedAt: new Date().toISOString(),
        },
        context,
      );
      return { received: true, ignored: !completion.changed };
    }

    if (["failed", "canceled", "cancelled"].includes(providerPayout.providerStatus)) {
      if (!reportsThisPayout(providerPayout, payout, params.providerPayoutReference)) {
        await requireReview(PROVIDER_PAYOUT_DIFFERS);
        return { received: true, ignored: true };
      }
      if (recordsDiffer) {
        return { received: true, ignored: true };
      }
      const failedAmounts = payoutAmounts(payout);
      const failure = await failPayoutAndReverseWallet(
        {
          payoutId: payout.payout_id,
          accountId: payout.account_id,
          failureReason: providerPayout.failureMessage,
          providerPayoutReference: params.providerPayoutReference,
          providerStatus: providerPayout.providerStatus,
          providerFailureCode: providerPayout.failureCode,
          providerFailureMessage: providerPayout.failureMessage,
          netAmount: failedAmounts.netAmount,
          feeAmount: failedAmounts.feeAmount,
          currencyCode: payout.currency_code,
          cause: "payout-failed",
          attemptId: params.attemptId,
        },
        context,
      );
      if (failure.changed) {
        await recordOperation({
          kind: "payout-failed",
          accountId: payout.account_id,
          payoutId: payout.payout_id,
          providerPayoutReference: params.providerPayoutReference,
          reason: providerPayout.failureMessage,
        });
      }
      // A pass has nothing more to return, and the wallet still holds money for this payout: a debit stored under
      // another entry, which a pass cannot match. A person settles it, and passes stop taking it for that.
      if (!failure.waitsForPass && (await loadCommittedPayoutFunds(payout.payout_id, payout.account_id)).heldByWallet) {
        await requireReview(FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY);
      }
      return { received: true, ignored: !failure.changed };
    }

    return { received: true, ignored: true };
  }

  /** What the provider is asked for a payout, on the account an earlier attempt named when there was one. */
  function providerOperationRequest(
    operation: SettlementProviderOperationRow | null,
    payout: SettlementPayoutRow,
    providerReference: string,
  ) {
    return {
      payoutId: payout.payout_id,
      accountId: payout.account_id,
      providerReference: recordedProviderAccount(operation) ?? providerReference,
      amount: payoutAmounts(payout).netAmount,
      currencyCode: normalizeCurrencyCode(payout.currency_code),
    };
  }

  /** Settles a payout that must not be sent: it failed, or its amount was never taken from the wallet. */
  async function closePayoutWithoutSending(
    payout: SettlementPayoutRow,
    funds: Awaited<ReturnType<typeof loadCommittedPayoutFunds>>,
    context: EventStoreContext,
    attemptId: string,
  ): Promise<{ received: boolean; ignored: boolean }> {
    const requireReview = async (reason: string, providerTransferReference: string | null) => {
      await recordOperation({
        kind: "payout-review-required",
        accountId: payout.account_id,
        payoutId: payout.payout_id,
        providerTransferReference,
        reason,
      });
      return { received: true, ignored: true };
    };
    if (funds.status !== "failed") {
      const operations = await listSettlementProviderOperationsForPayout(deps.db, payout.payout_id);
      const transferOperation = providerOperationByKind(operations, "platform-transfer-create");
      const providerTransferReference =
        payout.provider_transfer_reference ?? transferOperation?.provider_object_reference ?? null;
      if (providerTransferReference || transferOperation) {
        return requireReview(CLOSED_PAYOUT_HAS_A_TRANSFER_ON_RECORD, providerTransferReference);
      }
    }

    // A failed payout whose transfer attempt left no answer: the provider says whether the transfer was made, so the
    // money is neither left with the provider nor credited while a transfer is out.
    let transferNotMade = false;
    if (funds.status === "failed" && funds.heldByWallet && funds.failureCause !== "transfer-refused") {
      const operations = await listSettlementProviderOperationsForPayout(deps.db, payout.payout_id);
      const transferOperation = providerOperationByKind(operations, "platform-transfer-create");
      if (
        transferOperation &&
        !(funds.providerTransferReference ?? transferOperation.provider_object_reference) &&
        providerOperationByKind(operations, "platform-transfer-reversal")?.status !== "succeeded"
      ) {
        const account =
          recordedProviderAccount(transferOperation) ??
          (await deps.payoutReadiness.getPayoutReadiness(payout.account_id)).provider_reference;
        if (!account) {
          return requireReview(FAILED_PAYOUT_HAS_NO_ACCOUNT_TO_CHECK, null);
        }
        if (recordedRequestDiffers(operations, payout)) {
          return requireReview(RECORDED_REQUEST_DIFFERS, null);
        }
        const request = providerOperationRequest(transferOperation, payout, account);
        let earlierTransfer: Awaited<ReturnType<typeof deps.moneyMovementGateway.findPlatformTransferForPayout>>;
        try {
          earlierTransfer = await deps.moneyMovementGateway.findPlatformTransferForPayout({
            payoutId: request.payoutId as PayoutId,
            accountId: request.accountId as AccountId,
            providerReference: request.providerReference,
            amount: request.amount,
            currencyCode: request.currencyCode,
          });
        } catch (error) {
          if (!isPastRetryReview(payout)) {
            throw error;
          }
          return requireReview(FAILED_PAYOUT_TRANSFER_COULD_NOT_BE_ASKED_ABOUT, null);
        }
        if (earlierTransfer.outcome === "unclear") {
          return requireReview(`${EARLIER_TRANSFER_NOT_CONFIRMED} ${earlierTransfer.reason}`, null);
        }
        if (earlierTransfer.outcome === "found") {
          // Kept on record, so closing the payout returns this transfer before the wallet is credited.
          await recordSettlementProviderOperationSucceeded(deps.db, {
            operationKey: transferOperation.operation_key,
            providerObjectReference: earlierTransfer.providerTransferReference,
          });
          await recordSettlementProviderIdempotencyKey(deps.db, {
            operationKey: transferOperation.operation_key,
            providerName: deps.moneyMovementGateway.providerName,
            operationKind: "platform-transfer-create",
            accountId: request.accountId,
            payoutId: request.payoutId,
            providerObjectReference: earlierTransfer.providerTransferReference,
            idempotencyKey: transferOperation.idempotency_key,
            createdAt: new Date().toISOString(),
          });
        } else if (
          Date.now() - new Date(transferOperation.updated_at).getTime() <=
          UNANSWERED_TRANSFER_SETTLES_AFTER_MS
        ) {
          // The attempt is recent: its request may still reach the provider. A later pass asks again.
          return { received: true, ignored: true };
        } else {
          await recordSettlementProviderOperationFailed(deps.db, {
            operationKey: transferOperation.operation_key,
            errorMessage: "The provider has no transfer for this payout.",
          });
          transferNotMade = true;
        }
      }
    }

    const { netAmount, feeAmount } = payoutAmounts(payout);
    const closed = await failPayoutAndReverseWallet(
      {
        payoutId: payout.payout_id,
        accountId: payout.account_id,
        failureReason: "Payout was not sent.",
        providerStatus: "failed",
        netAmount,
        feeAmount,
        currencyCode: payout.currency_code,
        attemptId,
        transferNotMade,
      },
      context,
    );
    if (!closed.waitsForPass && (await loadCommittedPayoutFunds(payout.payout_id, payout.account_id)).heldByWallet) {
      return requireReview(FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY, closed.payout.provider_transfer_reference);
    }
    return { received: true, ignored: !closed.changed };
  }

  /** Sends or closes a payout as the only caller doing so. A payout another caller holds waits for a later pass. */
  async function reconcilePayoutProviderState(
    payout: SettlementPayoutRow,
    context: EventStoreContext,
  ): Promise<{ received: boolean; ignored: boolean }> {
    const attempt = await claimProviderAttempt(payout.payout_id);
    if (!attempt) {
      return { received: true, ignored: true };
    }
    try {
      return await sendOrClosePayout(payout, context, attempt);
    } finally {
      await attempt.release();
    }
  }

  async function sendOrClosePayout(
    payout: SettlementPayoutRow,
    context: EventStoreContext,
    attempt: PayoutProviderAttempt,
  ): Promise<{ received: boolean; ignored: boolean }> {
    const funds = await loadCommittedPayoutFunds(payout.payout_id, payout.account_id);
    if (funds.status === "completed") {
      return { received: true, ignored: true };
    }
    if (funds.status === "failed" || !funds.heldByWallet) {
      return closePayoutWithoutSending(payout, funds, context, attempt.attemptId);
    }

    const readiness = await deps.payoutReadiness.getPayoutReadiness(payout.account_id);
    const operations = await listSettlementProviderOperationsForPayout(deps.db, payout.payout_id);
    const transferOperation = providerOperationByKind(operations, "platform-transfer-create");
    const payoutOperation = providerOperationByKind(operations, "connected-account-payout-create");
    // A payout stays with the provider account its transfer named. The seller's account as set up now is used only
    // for a payout that has nothing on record yet, or whose records name no account.
    let transferAccount = recordedProviderAccount(transferOperation);
    const payoutAccount = recordedProviderAccount(payoutOperation);
    let providerTransferReference =
      payout.provider_transfer_reference ?? transferOperation?.provider_object_reference ?? null;

    const requireReview = async (reason: string) => {
      await recordOperation({
        kind: "payout-review-required",
        accountId: payout.account_id,
        payoutId: payout.payout_id,
        providerTransferReference,
        reason,
      });
      return { received: true, ignored: true };
    };

    /** There is no account to send this payout to. Runs send it by themselves once payout setup has one again. */
    const withoutProviderAccount = async () => {
      if (!isPastRetryReview(payout)) {
        throw new SettlementDomainError(NO_PROVIDER_ACCOUNT);
      }
      return requireReview(PAYOUT_HAS_NO_ACCOUNT_TO_BE_SENT_TO);
    };

    /**
     * Reads the payout again right before something is created for it, because the request or a provider event may
     * have settled it while the provider was asked. Answers how this pass ends when it has moved on.
     */
    const movedOnBeforeCreating = async (created: "providerTransferReference" | "providerPayoutReference") => {
      const latest = await loadCommittedPayoutFunds(payout.payout_id, payout.account_id);
      if (latest.status === "failed" || !latest.heldByWallet) {
        return closePayoutWithoutSending(payout, latest, context, attempt.attemptId);
      }
      return latest.status !== funds.status || latest[created] !== null ? { received: true, ignored: true } : null;
    };

    /**
     * What was just created could not be recorded because the payout was settled meanwhile, by a provider event or
     * another path. Answers how this pass ends then: it settles the payout by what it is now, since nothing is on
     * its way to the provider any more. Null when the payout is still open, so the failure is one of the pass.
     */
    const settledMeanwhile = async (createdProviderPayout: string | null) => {
      const latest = await loadCommittedPayoutFunds(payout.payout_id, payout.account_id);
      if (latest.status === "completed") {
        return { received: true, ignored: true };
      }
      if (latest.status !== "failed") {
        return null;
      }
      return createdProviderPayout
        ? reconcileProviderPayout(
            {
              providerPayoutReference: createdProviderPayout,
              attemptId: attempt.attemptId,
              payout: { ...payout, status: "failed" },
            },
            context,
          )
        : closePayoutWithoutSending(payout, latest, context, attempt.attemptId);
    };

    /** The provider did not answer for good, so a later pass tries again. A payout tried for too long is reviewed. */
    const tryAgainLater = async () => {
      if (isPastRetryReview(payout)) {
        await requireReview(PAYOUT_NOT_SENT_AFTER_REPEATED_ATTEMPTS);
      }
      return { received: true, ignored: true };
    };

    /**
     * Asks the provider what an earlier attempt left. When the provider cannot be asked, nothing is created and a
     * later pass asks again: null then. In the payout's first hour that is an error of the pass; after it the payout
     * is reviewed, as one that could not be sent is.
     */
    const earlierAttempt = async <Found>(ask: () => Promise<Found>): Promise<Found | null> => {
      try {
        return await ask();
      } catch (error) {
        if (!isPastRetryReview(payout)) {
          throw error;
        }
        await tryAgainLater();
        return null;
      }
    };

    if (!providerTransferReference) {
      const account = transferAccount ?? readiness.provider_reference;
      if (!account) {
        return withoutProviderAccount();
      }
      if (payoutAccount && account !== payoutAccount) {
        return requireReview(DIFFERENT_PROVIDER_ACCOUNTS);
      }
      if (recordedRequestDiffers(operations, payout)) {
        return requireReview(RECORDED_REQUEST_DIFFERS);
      }
      const transferOperationKey = transferOperation?.operation_key ?? `payout:${payout.payout_id}:transfer`;
      const transferIdempotencyKey =
        transferOperation?.idempotency_key ?? `settlement:payout:${payout.payout_id}:transfer`;
      const request = providerOperationRequest(transferOperation, payout, account);
      transferAccount = request.providerReference;
      const keepTransfer = async (transfer: CreatedProviderTransfer) => {
        await recordSettlementProviderOperationSucceeded(deps.db, {
          operationKey: transferOperationKey,
          providerObjectReference: transfer.providerTransferReference,
        });
        await recordSettlementProviderIdempotencyKey(deps.db, {
          operationKey: transferOperationKey,
          providerName: deps.moneyMovementGateway.providerName,
          operationKind: "platform-transfer-create",
          accountId: request.accountId,
          payoutId: request.payoutId,
          providerObjectReference: transfer.providerTransferReference,
          idempotencyKey: transferIdempotencyKey,
          createdAt: new Date().toISOString(),
        });
        await recordPayoutProviderReferences(
          {
            payoutId: payout.payout_id,
            providerTransferReference: transfer.providerTransferReference,
          },
          context,
        );
      };

      // An earlier attempt left no answer. The provider says whether it made the transfer, so it is never made twice.
      const earlierTransfer = transferOperation
        ? await earlierAttempt(() =>
            deps.moneyMovementGateway.findPlatformTransferForPayout({
              payoutId: request.payoutId as PayoutId,
              accountId: request.accountId as AccountId,
              providerReference: request.providerReference,
              amount: request.amount,
              currencyCode: request.currencyCode,
            }),
          )
        : NO_EARLIER_ATTEMPT;
      if (!earlierTransfer) {
        return { received: true, ignored: true };
      }
      if (earlierTransfer.outcome === "unclear") {
        return requireReview(`${EARLIER_TRANSFER_NOT_CONFIRMED} ${earlierTransfer.reason}`);
      }
      let transfer: CreatedProviderTransfer | null = earlierTransfer.outcome === "found" ? earlierTransfer : null;
      if (!transfer) {
        const movedOn = await movedOnBeforeCreating("providerTransferReference");
        if (movedOn) {
          return movedOn;
        }
        await recordSettlementProviderOperationPending(deps.db, {
          operationKey: transferOperationKey,
          providerName: deps.moneyMovementGateway.providerName,
          operationKind: "platform-transfer-create",
          accountId: request.accountId,
          payoutId: request.payoutId,
          idempotencyKey: transferIdempotencyKey,
          request,
        });
        // The provider is asked only by a caller that has held the payout without a gap since before it last read
        // it. A failure recorded in the meantime then waits for the answer before any money is returned.
        if (!(await attempt.stillHeld())) {
          return { received: true, ignored: true };
        }
        try {
          transfer = await deps.moneyMovementGateway.transferPlatformBalanceToConnectedAccount({
            payoutId: request.payoutId as PayoutId,
            accountId: request.accountId as AccountId,
            providerReference: request.providerReference,
            amount: request.amount,
            currencyCode: request.currencyCode,
            idempotencyKey: transferIdempotencyKey,
          });
        } catch (error) {
          const providerFailureMessage = providerErrorMessage(error, "Provider transfer reconciliation failed.");
          await recordSettlementProviderOperationFailed(deps.db, {
            operationKey: transferOperationKey,
            errorMessage: providerFailureMessage,
          });
          if (isTerminalProviderFailure(error)) {
            const failedAmounts = payoutAmounts(payout);
            const closed = await failPayoutAndReverseWallet(
              {
                payoutId: payout.payout_id,
                accountId: payout.account_id,
                failureReason: "Payout account details need review.",
                providerStatus: "failed",
                providerFailureMessage,
                failedAt: new Date().toISOString(),
                netAmount: failedAmounts.netAmount,
                feeAmount: failedAmounts.feeAmount,
                currencyCode: payout.currency_code,
                cause: "transfer-refused",
                attemptId: attempt.attemptId,
              },
              context,
            );
            return { received: true, ignored: !closed.changed };
          }
          return tryAgainLater();
        }
      }
      providerTransferReference = transfer.providerTransferReference;
      try {
        await keepTransfer(transfer);
      } catch (error) {
        const settled = await settledMeanwhile(null);
        if (settled) {
          return settled;
        }
        throw error;
      }
    } else if (!payout.provider_transfer_reference) {
      await recordPayoutProviderReferences(
        {
          payoutId: payout.payout_id,
          providerTransferReference,
        },
        context,
      );
    }

    const providerPayoutReference =
      payout.provider_payout_reference ?? payoutOperation?.provider_object_reference ?? null;
    if (providerPayoutReference) {
      if (!payout.provider_payout_reference) {
        await recordPayoutProviderReferences(
          {
            payoutId: payout.payout_id,
            providerTransferReference,
            providerPayoutReference,
          },
          context,
        );
      }
      return reconcileProviderPayout({ providerPayoutReference, attemptId: attempt.attemptId }, context);
    }

    if (transferAccount && payoutAccount && transferAccount !== payoutAccount) {
      return requireReview(DIFFERENT_PROVIDER_ACCOUNTS);
    }
    const account = transferAccount ?? payoutAccount ?? readiness.provider_reference;
    if (!account) {
      return withoutProviderAccount();
    }
    if (recordedRequestDiffers(operations, payout)) {
      return requireReview(RECORDED_REQUEST_DIFFERS);
    }
    const payoutOperationKey = payoutOperation?.operation_key ?? `payout:${payout.payout_id}:payout`;
    const payoutIdempotencyKey = payoutOperation?.idempotency_key ?? `settlement:payout:${payout.payout_id}:payout`;
    const request = providerOperationRequest(payoutOperation, payout, account);
    const keepProviderPayout = async (providerPayout: CreatedProviderPayout) => {
      await recordSettlementProviderOperationSucceeded(deps.db, {
        operationKey: payoutOperationKey,
        providerObjectReference: providerPayout.providerPayoutReference,
      });
      await recordSettlementProviderIdempotencyKey(deps.db, {
        operationKey: payoutOperationKey,
        providerName: deps.moneyMovementGateway.providerName,
        operationKind: "connected-account-payout-create",
        accountId: request.accountId,
        payoutId: request.payoutId,
        providerObjectReference: providerPayout.providerPayoutReference,
        idempotencyKey: payoutIdempotencyKey,
        createdAt: new Date().toISOString(),
      });
      await recordPayoutProviderReferences(
        {
          payoutId: payout.payout_id,
          providerTransferReference,
          providerPayoutReference: providerPayout.providerPayoutReference,
          providerStatus: providerPayout.providerStatus,
        },
        context,
      );
    };

    // As for the transfer: an earlier attempt without an answer is looked up before anything is created again.
    const earlierPayout = payoutOperation
      ? await earlierAttempt(() =>
          deps.moneyMovementGateway.findConnectedAccountPayoutForPayout({
            payoutId: request.payoutId as PayoutId,
            accountId: request.accountId as AccountId,
            providerReference: request.providerReference,
            amount: request.amount,
            currencyCode: request.currencyCode,
            createdSince: new Date(Date.parse(payout.requested_at) - PROVIDER_CLOCK_ALLOWANCE_MS).toISOString(),
          }),
        )
      : NO_EARLIER_ATTEMPT;
    if (!earlierPayout) {
      return { received: true, ignored: true };
    }
    if (earlierPayout.outcome === "unclear") {
      return requireReview(`An earlier payout attempt could not be confirmed. ${earlierPayout.reason}`);
    }
    let providerPayout: CreatedProviderPayout | null = earlierPayout.outcome === "found" ? earlierPayout : null;
    if (!providerPayout) {
      const movedOn = await movedOnBeforeCreating("providerPayoutReference");
      if (movedOn) {
        return movedOn;
      }
      await recordSettlementProviderOperationPending(deps.db, {
        operationKey: payoutOperationKey,
        providerName: deps.moneyMovementGateway.providerName,
        operationKind: "connected-account-payout-create",
        accountId: request.accountId,
        payoutId: request.payoutId,
        idempotencyKey: payoutIdempotencyKey,
        request,
      });
      if (!(await attempt.stillHeld())) {
        return { received: true, ignored: true };
      }
      try {
        providerPayout = await deps.moneyMovementGateway.createConnectedAccountPayout({
          payoutId: request.payoutId as PayoutId,
          accountId: request.accountId as AccountId,
          providerReference: request.providerReference,
          amount: request.amount,
          currencyCode: request.currencyCode,
          idempotencyKey: payoutIdempotencyKey,
        });
      } catch (error) {
        const providerFailureMessage = providerErrorMessage(error, "Provider payout reconciliation failed.");
        await recordSettlementProviderOperationFailed(deps.db, {
          operationKey: payoutOperationKey,
          errorMessage: providerFailureMessage,
        });
        if (!isTerminalProviderFailure(error)) {
          return tryAgainLater();
        }
        // The provider will not pay this out. The transfer goes back to the platform and the money to the wallet.
        const failedAmounts = payoutAmounts(payout);
        const closed = await failPayoutAndReverseWallet(
          {
            payoutId: payout.payout_id,
            accountId: payout.account_id,
            failureReason: "Payout account details need review.",
            providerStatus: "failed",
            providerFailureMessage,
            failedAt: new Date().toISOString(),
            netAmount: failedAmounts.netAmount,
            feeAmount: failedAmounts.feeAmount,
            currencyCode: payout.currency_code,
            cause: "payout-refused",
            attemptId: attempt.attemptId,
          },
          context,
        );
        return { received: true, ignored: !closed.changed };
      }
    }
    try {
      await keepProviderPayout(providerPayout);

      if (["paid", "succeeded", "completed"].includes(providerPayout.providerStatus)) {
        const completion = await completePayoutFromProvider(
          {
            payoutId: payout.payout_id,
            accountId: payout.account_id,
            providerPayoutReference: providerPayout.providerPayoutReference,
            providerStatus: providerPayout.providerStatus,
            completedAt: new Date().toISOString(),
          },
          context,
        );
        return { received: true, ignored: !completion.changed };
      }

      // A payout the provider already reports failed is sent on as in transit too: the next run reads that state
      // from the provider and settles it like any other failed payout.
      const result = await commandHandler({
        streamId: `settlement.payout-${payout.payout_id}`,
        command: {
          type: "MarkPayoutInTransit",
          providerTransferReference,
          providerPayoutReference: providerPayout.providerPayoutReference,
          providerStatus: providerPayout.providerStatus,
          sentAt: new Date().toISOString(),
        },
        context,
      });
      return { received: true, ignored: result.newEvents.length === 0 };
    } catch (error) {
      const settled = await settledMeanwhile(providerPayout.providerPayoutReference);
      if (settled) {
        return settled;
      }
      throw error;
    }
  }

  const reconcilePayoutsNeedingAttention: PayoutServices["reconcilePayoutsNeedingAttention"] = async (
    params,
    context,
    jobContext,
  ) => {
    const startedAt = new Date().toISOString();
    const claimTtlMs = params.claimTtlMs ?? PAYOUT_RECONCILIATION_CLAIM_TTL_MS;
    const payouts = await listPayoutsNeedingReconciliation(deps.db, {
      accountId: params.accountId,
      limit: params.limit,
      claimOwnerId: params.claimOwnerId,
      claimTtlMs,
    });
    const progressCheckpoint = jobContext ? createPayoutReconciliationProgressCheckpoint(jobContext) : null;
    let reconciled = 0;
    let ignored = 0;
    let skipped = 0;
    const errors: Array<PayoutReconciliationJobResult["errors"][number]> = [];
    let completed = 0;

    for (const payout of payouts) {
      jobContext?.throwIfCancelled();
      if (params.claimOwnerId) {
        const claimRenewed = await renewPayoutReconciliationWorkClaim(deps.db, {
          payoutId: payout.payout_id,
          claimOwnerId: params.claimOwnerId,
          claimTtlMs,
        });
        if (!claimRenewed) {
          // The claim ran out before the pass reached this payout, so another pass may have it. This pass leaves it
          // and goes on, so the payouts after it are still reconciled and the pass is recorded. The payout keeps its
          // place among those waiting.
          skipped += 1;
          completed += 1;
          await progressCheckpoint?.checkpoint(
            payoutReconciliationJobProgress("processing", completed, payouts.length, "Skipped payout."),
            compactPayoutReconciliationJobResult({ checked: completed, reconciled, ignored, skipped }),
          );
          continue;
        }
      }

      try {
        const providerPayoutReference = payout.provider_payout_reference;
        const result = await runDurableJobSideEffect(
          jobContext,
          (signal) =>
            providerPayoutReference
              ? reconcileProviderPayout({ providerPayoutReference }, context, { signal })
              : reconcilePayoutProviderState(payout, context),
          {
            renewIntervalMs: 5_000,
            claimLostMessage: "Payout reconciliation job claim was lost while reconciling a payout.",
          },
        );
        if (result.ignored) {
          ignored += 1;
        } else {
          reconciled += 1;
        }
      } catch (error) {
        if (isPayoutReconciliationJobHandoff(error, jobContext)) {
          throw error;
        }

        errors.push({
          payoutId: payout.payout_id,
          message: error instanceof Error ? error.message : "Reconciliation failed.",
          code: payoutReconciliationErrorCode(error),
        });
      }
      completed += 1;
      await progressCheckpoint?.checkpoint(
        payoutReconciliationJobProgress("processing", completed, payouts.length, "Reconciled payout."),
        compactPayoutReconciliationJobResult({ checked: completed, reconciled, ignored, skipped }),
      );
    }

    const result = {
      checked: payouts.length,
      reconciled,
      ignored,
      skipped,
      errors,
    };
    await recordSettlementReconciliationRun(deps.db, {
      reconciliationRunId: createId("rec"),
      kind: "payouts",
      checked: result.checked,
      reconciled: result.reconciled,
      ignored: result.ignored,
      skipped: result.skipped,
      errorCount: result.errors.length,
      status: result.errors.length > 0 ? "completed-with-errors" : "completed",
      summary: result,
      startedAt,
      completedAt: new Date().toISOString(),
    });

    return result;
  };

  return {
    reconcileProviderPayout,
    reconcilePayoutsNeedingAttention,
    listPayoutsNeedingReconciliation: (params) => listPayoutsNeedingReconciliation(deps.db, params),
    listProviderIdempotencyKeys: (params) => listSettlementProviderIdempotencyKeys(deps.db, params),
    listReconciliationRuns: (params) => listSettlementReconciliationRuns(deps.db, params),
    listNegativeBalanceAccounts: (params = {}) => deps.wallets.listNegativeBalanceAccounts(params),
    listBalanceCreditShortfalls: (params = {}) => listBalanceCreditShortfalls(deps.db, params),
    listClosedAccountBalances: async (params) =>
      deps.closedAccounts ? createClosedAccountBalances(deps.db, deps.closedAccounts)(params) : null,
    async getPlatformBalanceForecast(params) {
      const currencyCode = normalizeCurrencyCode(params?.currencyCode ?? "usd");
      const [platformBalance, payouts] = await Promise.all([
        deps.moneyMovementGateway.retrievePlatformBalance({ currencyCode }),
        listPayoutsNeedingReconciliation(deps.db, {
          limit: 500,
          filter: "in-transit",
        }),
      ]);
      const platformAvailableAmount = normalizeSignedMoneyAmount(
        platformBalance.availableAmount,
        "Platform available amount",
      );
      const pendingAmounts = payouts
        .filter((payout) => payout.currency_code === currencyCode)
        .map((payout) =>
          normalizeMoneyAmount(payoutAmounts(payout).netAmount, {
            allowZero: true,
            fieldName: "In-transit payout amount",
          }),
        );
      const pendingDemand = calculateCanonicalMoneyOrThrow(
        "Pending payout demand amount must be a valid decimal.",
        () => sumMoneyAmounts(pendingAmounts),
      );
      const forecastAfterPendingDemand = calculateCanonicalMoneyOrThrow(
        "Platform balance forecast must be a valid signed decimal.",
        () => subtractMoney(platformAvailableAmount, pendingDemand),
      );

      return {
        currency_code: currencyCode,
        available_amount: platformAvailableAmount,
        pending_payout_demand_amount: pendingDemand,
        forecast_after_pending_demand_amount: forecastAfterPendingDemand,
      };
    },
  };
}
