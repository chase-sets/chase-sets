import { createHash, randomUUID } from "node:crypto";
import type { AggregateRepository } from "@chase-sets/event-core/aggregate-repository";
import type { DomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { applyEvents } from "@chase-sets/event-core/domain";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreError } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { isDurableJobHandoffError } from "@chase-sets/platform-runtime/durable-job-store";
import { deriveDisplayReferenceOrRaw } from "@chase-sets/primitives/display-reference";
import { compareMoneyAmounts, sumMoneyAmounts } from "@chase-sets/primitives/money";
import type { AccountId, LedgerEntryId, PayoutId } from "@chase-sets/primitives/typed-ids";
import {
  normalizeCurrencyCode,
  normalizeMoneyAmount,
  SettlementDomainError,
  type CurrencyCode,
} from "../../../support/runtime-support/common";
import {
  isDefiniteProviderRefusal,
  ProviderAdapterError,
  ProviderTimeoutError,
} from "@chase-sets/http/provider-errors";
import type { SettlementOperationsRecorder } from "./operations";
import {
  CLOSED_PAYOUT_TRANSFER_NOT_RETURNED,
  claimPayoutProviderAttempt,
  getPayout,
  isPayoutProviderAttemptHeldByAnother,
  listActivePayoutIdsInUtcMonth,
  listSettlementProviderOperationsForPayout,
  recordSettlementProviderIdempotencyKey,
  recordSettlementProviderOperationFailed,
  recordSettlementProviderOperationPending,
  recordSettlementProviderOperationSucceeded,
  reopenSettlementProviderOperation,
  releasePayoutProviderAttempt,
  renewPayoutProviderAttempt,
  type SettlementProviderOperationRow,
} from "../read-model/queries";
import {
  decidePayout,
  evolvePayout,
  PAYOUT_COMPLETION_NAMES_ANOTHER_PROVIDER_PAYOUT,
  PAYOUT_REFUSAL_CONTRADICTS_WHAT_WAS_SENT,
  payoutMonthStreamId,
  planPayoutMonthFailure,
  type PayoutCommand,
  type PayoutEvent,
  type PayoutFailureCause,
  type PayoutMonthEvent,
  type PayoutMonthState,
  type PayoutState,
} from "../domain/domain";
import type { PayoutCommandSnapshot, PayoutReconciliationJobProgress, PayoutRuntimeDeps } from "./runtime";

type PayoutWalletLedgerEntry = Readonly<{
  ledgerEntryId?: string;
  kind?: string;
  direction?: string;
  payoutId?: string | null;
  amount?: string;
  currencyCode?: string;
}>;

export type PayoutAggregates = Readonly<{
  commandHandler: CommandHandler<PayoutCommand, PayoutState, PayoutEvent>;
  repository: AggregateRepository<PayoutState, PayoutEvent>;
  payoutMonthRepository: AggregateRepository<PayoutMonthState, PayoutMonthEvent>;
  payoutCodec: DomainEventCodec<PayoutEvent>;
  payoutMonthCodec: DomainEventCodec<PayoutMonthEvent>;
}>;

export type PayoutPrimitives = ReturnType<typeof createPayoutPrimitives>;

export type { PayoutFailureCause };

/** The operation kind of a payout sent to review, both when it is reported and where its reason is kept. */
const PAYOUT_REVIEW_OPERATION_KIND = "payout-review-required";

export const PAID_FOR_A_LOCALLY_FAILED_PAYOUT =
  "Provider reports paid for a locally failed payout; operator review is required.";
export const PAYOUT_NOT_SENT_AFTER_REPEATED_ATTEMPTS = "A payout has not been sent after repeated attempts.";
const PAYOUT_REFUSED_AFTER_IT_WAS_SENT =
  "The provider refused a payout that was already sent or has a provider payout on record.";
export const PAYOUT_HAS_NO_ACCOUNT_TO_BE_SENT_TO = "A payout has no provider account to be sent to.";
export const PAYOUT_HAS_NO_ACCOUNT_TO_BE_CHECKED_ON = "A payout has no provider account to be checked on.";
export const CLOSED_PAYOUT_HAS_A_TRANSFER_ON_RECORD = "A payout that must not be sent has a transfer on record.";
const FAILED_PAYOUT_TRANSFER_NOT_RETURNED = "The provider did not return a failed payout's transfer.";
export const FAILED_PAYOUT_HAS_NO_ACCOUNT_TO_CHECK =
  "A failed payout has a transfer attempt on record and no provider account to check it against. Look for a transfer in the payout's transfer group at the provider.";
export const FAILED_PAYOUT_TRANSFER_COULD_NOT_BE_ASKED_ABOUT =
  "The provider could not be asked whether a failed payout's transfer was made. Look for a transfer in the payout's transfer group at the provider.";
/** How a review starts when the provider could not say which transfer an earlier attempt left. */
export const EARLIER_TRANSFER_NOT_CONFIRMED = "An earlier transfer attempt could not be confirmed.";

/** Why a payout whose provider payout the provider will not report on is reviewed. */
export function providerSilentAboutPayout(answer: "missing" | "refused", sentFromOnRecord: boolean) {
  const where = sentFromOnRecord
    ? "on the account it was sent from"
    : "on the seller's provider account, and the account it was sent from is not on record";
  return answer === "missing"
    ? `The provider has no payout by this reference ${where}.`
    : `The provider refused to report on this payout ${where}.`;
}

/**
 * The reviews a payout's completion answers: each asks whether the payout would still be paid, and the provider has
 * now reported it paid. Any other review stays open for a person.
 */
const REVIEWS_ANSWERED_BY_COMPLETION = [
  PAYOUT_NOT_SENT_AFTER_REPEATED_ATTEMPTS,
  PAYOUT_REFUSED_AFTER_IT_WAS_SENT,
  providerSilentAboutPayout("missing", true),
  providerSilentAboutPayout("missing", false),
  providerSilentAboutPayout("refused", true),
  providerSilentAboutPayout("refused", false),
  PAYOUT_HAS_NO_ACCOUNT_TO_BE_SENT_TO,
  PAYOUT_HAS_NO_ACCOUNT_TO_BE_CHECKED_ON,
];

/**
 * The reviews answered when a payout settles by failure: the platform has its money, and the wallet gets it back. A
 * review that asks whether the seller was paid as well stays open for a person.
 */
const REVIEWS_ANSWERED_BY_FAILURE = [
  ...REVIEWS_ANSWERED_BY_COMPLETION,
  CLOSED_PAYOUT_HAS_A_TRANSFER_ON_RECORD,
  FAILED_PAYOUT_TRANSFER_NOT_RETURNED,
  FAILED_PAYOUT_HAS_NO_ACCOUNT_TO_CHECK,
  FAILED_PAYOUT_TRANSFER_COULD_NOT_BE_ASKED_ABOUT,
];

function reviewReason(operation: SettlementProviderOperationRow): string | null {
  const request = operation.request_json as Readonly<{ reason?: unknown }> | null;
  return operation.operation_kind === PAYOUT_REVIEW_OPERATION_KIND && typeof request?.reason === "string"
    ? request.reason
    : null;
}

/** Where a payout's review for `reason` is kept. One reason is kept, and reported, once for a payout. */
function payoutReviewOperationKey(payoutId: string, reason: string) {
  return `payout:${payoutId}:review:${createHash("sha256").update(reason, "utf8").digest("hex").slice(0, 16)}`;
}

/**
 * How long a caller holds a payout's provider attempt without renewing it. The hold is renewed right before each
 * request that creates something, and one request ends, answered or not, well inside this time.
 */
const PROVIDER_ATTEMPT_TTL_MS = 2 * 60 * 1000;

/** The part of a renewed hold that is left for the provider requests that follow the renewal. */
const PROVIDER_REQUESTS_AFTER_RENEWAL_MS = 30 * 1000;

/** One caller's hold on what a payout sends to the provider. */
export type PayoutProviderAttempt = Readonly<{
  attemptId: string;
  /** Extends the hold. False means it ran out or was taken, so the caller sends nothing more for the payout. */
  stillHeld: () => Promise<boolean>;
  release: () => Promise<void>;
}>;

export function payoutDebitLedgerEntryId(payoutId: string): LedgerEntryId {
  return `led_payout_${payoutId}` as LedgerEntryId;
}

function payoutReversalLedgerEntryId(payoutId: string): LedgerEntryId {
  return `led_payout_reversal_${payoutId}` as LedgerEntryId;
}

export function payoutFeeDebitLedgerEntryId(payoutId: string): LedgerEntryId {
  return `led_payout_fee_${payoutId}` as LedgerEntryId;
}

function payoutFeeReversalLedgerEntryId(payoutId: string): LedgerEntryId {
  return `led_payout_fee_reversal_${payoutId}` as LedgerEntryId;
}

export function providerOperationByKind(
  operations: readonly SettlementProviderOperationRow[],
  operationKind: string,
): SettlementProviderOperationRow | null {
  return operations.find((operation) => operation.operation_kind === operationKind) ?? null;
}

export function payoutAmounts(value: object) {
  const fields = value as Readonly<Record<string, unknown>>;
  const legacyAmount = typeof fields.amount === "string" ? fields.amount : null;
  const requestedAmount = typeof fields.requested_amount === "string" ? fields.requested_amount : legacyAmount;
  const feeAmount = typeof fields.fee_amount === "string" ? fields.fee_amount : "0.00";
  const netAmount = typeof fields.net_amount === "string" ? fields.net_amount : legacyAmount;
  if (!requestedAmount || !netAmount) {
    throw new SettlementDomainError("Payout amounts were not found.");
  }
  return { requestedAmount, feeAmount, netAmount } as const;
}

function isDuplicateLedgerEntryError(error: unknown) {
  return error instanceof Error && error.message === "Ledger entry has already been posted.";
}

export function isConcurrencyConflict(error: unknown): error is EventStoreError {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "concurrency_conflict");
}

/**
 * A payout request that may have been stored and may not. It is no refusal: whoever asked must look at their
 * payouts, or ask again with the same idempotency key. The code makes every caller take it as a failure of ours.
 */
export class PayoutRequestUnconfirmedError extends Error {
  readonly code = "infrastructure_failure";

  constructor(cause?: unknown) {
    super("A payout request could not be confirmed.", { cause });
    this.name = "PayoutRequestUnconfirmedError";
  }
}

/** What to log about a payout request that failed here: what kind of failure it was, and never its own words. */
export function loggablePayoutFailure(error: unknown) {
  const failure = error instanceof PayoutRequestUnconfirmedError && error.cause ? error.cause : error;
  const code = typeof failure === "object" && failure !== null && "code" in failure ? failure.code : undefined;
  return {
    error: failure instanceof Error ? failure.name : typeof failure,
    ...(typeof code === "string" && /^[A-Za-z0-9_]{1,48}$/.test(code) ? { code } : {}),
  };
}

export function providerErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

/**
 * A fixed name for why a payout could not be reconciled, for logs and counts. A failure's own message can carry the
 * provider's words about a seller or a bank account; this carries only the kind of failure and the provider's status.
 */
export function payoutReconciliationErrorCode(error: unknown): string {
  if (error instanceof ProviderTimeoutError) {
    return "provider:timeout";
  }
  if (error instanceof ProviderAdapterError) {
    return error.providerStatus === undefined
      ? `provider:${error.category}`
      : `provider:${error.category}:${error.providerStatus}`;
  }
  return error instanceof SettlementDomainError ? "settlement-rule" : "internal";
}

/** The provider answered that it will not make this transfer or payout, so nothing was created by the attempt. */
export function isTerminalProviderFailure(error: unknown) {
  return isDefiniteProviderRefusal(error);
}

export function requirePayoutSnapshot(state: PayoutState, version: number): PayoutCommandSnapshot {
  if (
    !state.payoutId ||
    !state.accountId ||
    !state.requestedAmount ||
    state.feeAmount === null ||
    !state.netAmount ||
    !state.currencyCode ||
    !state.status ||
    !state.requestedAt
  ) {
    throw new SettlementDomainError("Payout command did not produce a committed payout snapshot.");
  }

  return {
    payout_id: state.payoutId,
    account_id: state.accountId,
    requested_amount: state.requestedAmount,
    fee_amount: state.feeAmount,
    net_amount: state.netAmount,
    currency_code: state.currencyCode,
    destination_reference: state.destinationReference,
    note: state.note,
    status: state.status,
    provider_transfer_reference: state.providerTransferReference,
    provider_payout_reference: state.providerPayoutReference,
    provider_status: state.providerStatus,
    provider_failure_code: state.providerFailureCode,
    provider_failure_message: state.providerFailureMessage,
    requested_at: state.requestedAt,
    sent_at: state.sentAt,
    completed_at: state.completedAt,
    failed_at: state.failedAt,
    failure_reason: state.failureReason,
    updated_at: state.failedAt ?? state.completedAt ?? state.sentAt ?? state.requestedAt,
    version,
  };
}

export function calculateCanonicalMoneyOrThrow<T>(message: string, calculate: () => T): T {
  try {
    return calculate();
  } catch (error) {
    if (error instanceof Error && error.name === "Error" && error.message.startsWith("Money ")) {
      throw new SettlementDomainError(message);
    }
    throw error;
  }
}

export function payoutReconciliationJobProgress(
  phase: PayoutReconciliationJobProgress["phase"],
  completed: number,
  total: number,
  message: string | null,
): PayoutReconciliationJobProgress {
  return {
    phase,
    completed,
    total,
    message,
  };
}

export function isPayoutReconciliationJobHandoff(error: unknown, input?: { signal?: AbortSignal }) {
  return isDurableJobHandoffError(error, input);
}

/**
 * The payout transaction and ledger primitives that more than one behavior
 * family needs: the request lifecycle, provider-event processing and
 * reconciliation all record provider references and fail payouts through the
 * same atomic payout/month appends and fixed reversal ledger identities.
 */
export function createPayoutPrimitives(
  deps: Pick<PayoutRuntimeDeps, "eventStore" | "db" | "wallets" | "moneyMovementGateway">,
  aggregates: PayoutAggregates,
  operationsRecorder: SettlementOperationsRecorder,
) {
  const { commandHandler, repository, payoutMonthRepository, payoutCodec, payoutMonthCodec } = aggregates;

  /**
   * Reports an operation. A payout is sent to review once for each distinct reason: the reason is kept with the
   * payout's provider operations, so a later pass, another process or a restart does not report it again while the
   * review is open. A reason that comes back after its review was answered opens that review again.
   */
  async function recordOperation(
    event: Omit<Parameters<SettlementOperationsRecorder["record"]>[0], "occurredAt"> &
      Partial<Pick<Parameters<SettlementOperationsRecorder["record"]>[0], "occurredAt">>,
  ) {
    const providerName = event.providerName ?? deps.moneyMovementGateway.providerName;
    const review =
      event.kind === PAYOUT_REVIEW_OPERATION_KIND && event.payoutId && event.reason
        ? {
            payoutId: String(event.payoutId),
            reason: event.reason,
            operationKey: payoutReviewOperationKey(String(event.payoutId), event.reason),
          }
        : null;
    const known = review
      ? (await listSettlementProviderOperationsForPayout(deps.db, review.payoutId)).find(
          (operation) => operation.operation_key === review.operationKey,
        )
      : undefined;
    if (known && known.status !== "succeeded") {
      return;
    }
    await operationsRecorder.record({
      ...event,
      providerName,
      occurredAt: event.occurredAt ?? new Date().toISOString(),
    });
    if (review && known) {
      await reopenSettlementProviderOperation(deps.db, { operationKey: review.operationKey });
    } else if (review) {
      await recordSettlementProviderOperationPending(deps.db, {
        operationKey: review.operationKey,
        providerName,
        operationKind: PAYOUT_REVIEW_OPERATION_KIND,
        accountId: event.accountId ? String(event.accountId) : null,
        payoutId: review.payoutId,
        idempotencyKey: review.operationKey,
        request: { reason: review.reason },
      });
    }
  }

  /**
   * What the platform can pay out right now. A seller waits on this read, so when it fails they get our sentence and
   * operators get a fixed name for the failure; the provider's own words reach neither.
   */
  async function readPlatformBalance(params: Readonly<{ accountId: AccountId; currencyCode: CurrencyCode }>) {
    try {
      return await deps.moneyMovementGateway.retrievePlatformBalance({ currencyCode: params.currencyCode });
    } catch (error) {
      await recordOperation({
        kind: "platform-balance-unavailable",
        accountId: params.accountId,
        currencyCode: params.currencyCode,
        safeCategory: payoutReconciliationErrorCode(error),
      });
      throw new SettlementDomainError("Payouts are temporarily unavailable. Try again later.");
    }
  }

  /** Marks the payout's open reviews done that what happened to it has answered. */
  async function closeAnsweredReviews(
    operations: readonly SettlementProviderOperationRow[],
    answered: (reason: string) => boolean,
    providerObjectReference: string | null,
  ) {
    for (const operation of operations) {
      const reason = reviewReason(operation);
      if (operation.status === "pending" && reason !== null && answered(reason)) {
        await recordSettlementProviderOperationSucceeded(deps.db, {
          operationKey: operation.operation_key,
          providerObjectReference,
        });
      }
    }
  }

  /**
   * Takes the payout for one caller, or answers null while another caller holds it. Only the holder sends the
   * payout's transfer or provider payout, and it reads the payout again after taking it. A failure recorded while
   * the payout is held returns no money, so money never goes back while a request may be on its way to the provider.
   */
  async function claimProviderAttempt(payoutId: string): Promise<PayoutProviderAttempt | null> {
    const attempt = { payoutId, attemptId: randomUUID(), ttlMs: PROVIDER_ATTEMPT_TTL_MS };
    if (!(await claimPayoutProviderAttempt(deps.db, attempt))) {
      return null;
    }
    return {
      attemptId: attempt.attemptId,
      stillHeld: async () => {
        // A renewal answered so late that the hold may run out during the request that follows counts as lost.
        const asked = performance.now();
        const renewed = await renewPayoutProviderAttempt(deps.db, attempt);
        return renewed && performance.now() - asked < PROVIDER_ATTEMPT_TTL_MS - PROVIDER_REQUESTS_AFTER_RENEWAL_MS;
      },
      // A hold that could not be released runs out by itself.
      release: () => releasePayoutProviderAttempt(deps.db, attempt).catch(() => undefined),
    };
  }

  async function recordPayoutProviderReferences(
    params: Readonly<{
      payoutId: string;
      providerTransferReference?: string | null;
      providerPayoutReference?: string | null;
      providerStatus?: string | null;
      recordedAt?: string;
    }>,
    context: EventStoreContext,
  ) {
    const result = await commandHandler({
      streamId: `settlement.payout-${params.payoutId}`,
      command: {
        type: "RecordPayoutProviderReferences",
        providerTransferReference: params.providerTransferReference ?? null,
        providerPayoutReference: params.providerPayoutReference ?? null,
        providerStatus: params.providerStatus ?? null,
        recordedAt: params.recordedAt ?? new Date().toISOString(),
      },
      context,
    });

    return {
      payoutId: params.payoutId as PayoutId,
      version: result.version,
      payout: requirePayoutSnapshot(result.state, result.version),
    };
  }

  /**
   * Completes a payout the provider reports paid, keeping the provider payout it was paid with. A report that names
   * another provider payout than the one on record, or a payout that has failed here, changes nothing and goes to
   * review. The payout's own record decides that, because its page can still say the payout is on its way.
   */
  async function completePayoutFromProvider(
    params: Readonly<{
      payoutId: string;
      accountId: string;
      providerPayoutReference: string;
      providerStatus?: string | null;
      completedAt: string;
      providerEventId?: string;
      occurredAt?: string;
    }>,
    context: EventStoreContext,
  ): Promise<{ changed: boolean; needsReview: boolean }> {
    const operation = {
      accountId: params.accountId,
      payoutId: params.payoutId,
      providerPayoutReference: params.providerPayoutReference,
      ...(params.providerEventId ? { providerEventId: params.providerEventId } : {}),
      ...(params.occurredAt ? { occurredAt: params.occurredAt } : {}),
    };
    let result;
    try {
      result = await commandHandler({
        streamId: `settlement.payout-${params.payoutId}`,
        command: {
          type: "CompletePayout",
          providerPayoutReference: params.providerPayoutReference,
          providerStatus: params.providerStatus ?? null,
          completedAt: params.completedAt,
        },
        context,
      });
    } catch (error) {
      if (!(error instanceof SettlementDomainError)) {
        throw error;
      }
      let reason = "Provider reports another payout paid for this payout; operator review is required.";
      if (error.message !== PAYOUT_COMPLETION_NAMES_ANOTHER_PROVIDER_PAYOUT) {
        const { state } = await repository.load(`settlement.payout-${params.payoutId}`);
        if (state.status !== "failed") {
          throw error;
        }
        reason = PAID_FOR_A_LOCALLY_FAILED_PAYOUT;
      }
      await recordOperation({ ...operation, kind: "payout-review-required", reason });
      return { changed: false, needsReview: true };
    }
    if (result.newEvents.some((event) => event.type === "settlement.payout.completed")) {
      await recordOperation({ ...operation, kind: "payout-completed" });
    }
    // The payout is paid, which answers the reviews that asked whether it would be.
    await closeAnsweredReviews(
      await listSettlementProviderOperationsForPayout(deps.db, params.payoutId),
      (reason) => REVIEWS_ANSWERED_BY_COMPLETION.includes(reason),
      params.providerPayoutReference,
    );
    return { changed: result.newEvents.length > 0, needsReview: false };
  }

  /** Finds the wallet's committed entries by ID, all from one read of its history. */
  async function loadCommittedPayoutLedger(accountId: string) {
    const events = await readCompleteStream(deps.eventStore, {
      streamId: `settlement.wallet-${accountId}`,
    });
    const entries = events
      .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
      .map((event) => event.payload as PayoutWalletLedgerEntry);
    return (ledgerEntryId: LedgerEntryId) => entries.find((entry) => entry.ledgerEntryId === ledgerEntryId) ?? null;
  }

  /**
   * What the payout's own history and the wallet ledger say now. The payout page can lag both, and money must
   * never leave for a payout the wallet refunded or never paid for. Entries are matched by payout, not by ledger
   * entry ID, because older payouts used generated IDs.
   */
  async function loadCommittedPayoutFunds(payoutId: string, accountId: string) {
    const [payout, walletEvents] = await Promise.all([
      repository.load(`settlement.payout-${payoutId}`),
      readCompleteStream(deps.eventStore, { streamId: `settlement.wallet-${accountId}` }),
    ]);
    const amounts = (direction: "debit" | "credit") =>
      sumMoneyAmounts(
        walletEvents
          .filter((event) => event.eventType === "settlement.wallet.ledger-entry-posted")
          .map((event) => event.payload as PayoutWalletLedgerEntry)
          .filter((entry) => entry.payoutId === payoutId && entry.direction === direction)
          .map((entry) => entry.amount ?? "0.00"),
      );
    return {
      status: payout.state.status,
      heldByWallet: compareMoneyAmounts(amounts("debit"), amounts("credit")) > 0,
      providerTransferReference: payout.state.providerTransferReference,
      providerPayoutReference: payout.state.providerPayoutReference,
      failureCause: payout.state.failureCause,
    };
  }

  function requireAtomicPayoutAppend() {
    const appendToStreams = deps.eventStore.appendToStreams;
    if (!appendToStreams) {
      throw new SettlementDomainError("Atomic payout month writes are unavailable.");
    }
    return appendToStreams;
  }

  async function activePayoutBaselineIds(accountId: string, at: string) {
    return (await listActivePayoutIdsInUtcMonth(deps.db, { accountId, at })) as readonly PayoutId[];
  }

  async function commitPayoutFailure(
    params: Readonly<{
      payoutId: string;
      accountId: string;
      failureReason?: string | null;
      providerPayoutReference?: string | null;
      providerStatus?: string | null;
      providerFailureCode?: string | null;
      providerFailureMessage?: string | null;
      cause?: PayoutFailureCause;
      failedAt: string;
    }>,
    context: EventStoreContext,
  ) {
    const appendToStreams = requireAtomicPayoutAppend();
    const payoutStreamId = `settlement.payout-${params.payoutId}`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const payout = await repository.load(payoutStreamId);
      if (!payout.state.payoutId) {
        throw new SettlementDomainError("Payout was not found.");
      }
      if (!payout.state.requestedAt) {
        throw new SettlementDomainError("Payout request month was not found.");
      }
      const monthStreamId = payoutMonthStreamId(params.accountId as AccountId, payout.state.requestedAt);
      const month = await payoutMonthRepository.load(monthStreamId);
      const payoutEvents = decidePayout(payout.state, {
        type: "FailPayout",
        providerPayoutReference: params.providerPayoutReference ?? null,
        failureReason: params.failureReason ?? null,
        providerStatus: params.providerStatus ?? null,
        providerFailureCode: params.providerFailureCode ?? null,
        providerFailureMessage: params.providerFailureMessage ?? null,
        cause: params.cause ?? null,
        failedAt: params.failedAt,
      });
      const baselineActivePayoutIds = month.state.initialized
        ? []
        : await activePayoutBaselineIds(params.accountId, payout.state.requestedAt);
      const monthEvents = planPayoutMonthFailure(month.state, {
        accountId: params.accountId as AccountId,
        payoutId: params.payoutId as PayoutId,
        failedAt: params.failedAt,
        baselineActivePayoutIds,
      });
      if (payoutEvents.length === 0 && monthEvents.length === 0) {
        return {
          changed: false,
          version: payout.version,
          payout: requirePayoutSnapshot(payout.state, payout.version),
          cause: payout.state.failureCause,
        };
      }
      try {
        const stored = await appendToStreams([
          {
            streamId: monthStreamId,
            expectedVersion: month.version,
            context,
            events: monthEvents.map(payoutMonthCodec.encode),
          },
          {
            streamId: payoutStreamId,
            expectedVersion: payout.version,
            context,
            events: payoutEvents.map(payoutCodec.encode),
          },
        ]);
        recordCommittedEvents(
          stored.flatMap((result) => result.storedEvents),
          "settlement",
        );
        const nextState = applyEvents(payout.state, evolvePayout, payoutEvents);
        return {
          changed: payoutEvents.length > 0,
          version: payout.version + payoutEvents.length,
          payout: requirePayoutSnapshot(nextState, payout.version + payoutEvents.length),
          cause: nextState.failureCause,
        };
      } catch (error) {
        if (!isConcurrencyConflict(error) || attempt === 4) {
          throw error;
        }
      }
    }
    throw new SettlementDomainError("Payout failure did not converge.");
  }

  /** The transfer a payout has on record, and whether it was returned to the platform. */
  async function loadPayoutTransfer(payout: PayoutCommandSnapshot) {
    const operations = await listSettlementProviderOperationsForPayout(deps.db, payout.payout_id);
    const transfer = providerOperationByKind(operations, "platform-transfer-create");
    const providerPayout = providerOperationByKind(operations, "connected-account-payout-create");
    return {
      operations,
      attempted: transfer !== null,
      reference: payout.provider_transfer_reference ?? transfer?.provider_object_reference ?? null,
      returned: providerOperationByKind(operations, "platform-transfer-reversal")?.status === "succeeded",
      payoutAttempted: payout.provider_payout_reference !== null || providerPayout !== null,
      payoutReference: payout.provider_payout_reference ?? providerPayout?.provider_object_reference ?? null,
    };
  }

  /**
   * Makes sure the platform has a failed payout's money, returning its transfer when there is one. Answers why the
   * payout needs review when that is not certain; the wallet is credited only when it is.
   */
  async function returnPayoutTransfer(
    payout: PayoutCommandSnapshot,
    transfer: Awaited<ReturnType<typeof loadPayoutTransfer>>,
    cause: PayoutFailureCause | undefined,
    transferNotMade: boolean,
  ): Promise<string | null> {
    if (transfer.returned) {
      return null;
    }
    if (!transfer.reference) {
      const nothingSent =
        cause === "transfer-refused" || transferNotMade || (!transfer.attempted && cause === undefined);
      return nothingSent ? null : CLOSED_PAYOUT_HAS_A_TRANSFER_ON_RECORD;
    }
    // A refused payout left its transfer in the connected account; any provider payout on record contradicts that.
    const payoutNeverCreated = cause === "payout-refused" && transfer.payoutReference === null;
    if (transfer.payoutAttempted && cause !== "payout-failed" && !payoutNeverCreated) {
      return CLOSED_PAYOUT_HAS_A_TRANSFER_ON_RECORD;
    }

    const operationKey = `payout:${payout.payout_id}:transfer-reversal`;
    const operation = {
      operationKey,
      providerName: deps.moneyMovementGateway.providerName,
      operationKind: "platform-transfer-reversal",
      accountId: payout.account_id,
      payoutId: payout.payout_id,
      idempotencyKey: `settlement:payout:${payout.payout_id}:transfer-reversal`,
    };
    const request = {
      payoutId: payout.payout_id as PayoutId,
      accountId: payout.account_id as AccountId,
      providerTransferReference: transfer.reference,
      amount: payout.net_amount,
      idempotencyKey: operation.idempotencyKey,
    };
    await recordSettlementProviderOperationPending(deps.db, { ...operation, request });
    let providerObjectReference: string;
    try {
      providerObjectReference = (await deps.moneyMovementGateway.reversePlatformTransfer(request))
        .providerReversalReference;
    } catch (error) {
      await recordSettlementProviderOperationFailed(deps.db, {
        operationKey,
        errorMessage: providerErrorMessage(error, "Provider transfer reversal failed."),
      });
      return FAILED_PAYOUT_TRANSFER_NOT_RETURNED;
    }
    await recordSettlementProviderOperationSucceeded(deps.db, { operationKey, providerObjectReference });
    await recordSettlementProviderIdempotencyKey(deps.db, {
      ...operation,
      providerObjectReference,
      createdAt: new Date().toISOString(),
    });
    return null;
  }

  /**
   * Records the failure, then gives the wallet its money back once the platform has it. `changed` says whether this
   * call recorded anything; `needsReview` that money is still unaccounted for; `waitsForPass` that reconciliation
   * can still settle that by itself.
   * `attemptId` names the provider attempt the caller holds for the payout, when it holds one. `transferNotMade`
   * says the caller asked the provider and it has no transfer for a transfer attempt that left no answer.
   */
  async function failPayoutAndReverseWallet(
    params: Readonly<{
      payoutId: string;
      accountId: string;
      failureReason?: string | null;
      providerPayoutReference?: string | null;
      providerStatus?: string | null;
      providerFailureCode?: string | null;
      providerFailureMessage?: string | null;
      failedAt?: string;
      netAmount?: string;
      feeAmount?: string;
      currencyCode?: string;
      cause?: PayoutFailureCause;
      attemptId?: string;
      transferNotMade?: boolean;
    }>,
    context: EventStoreContext,
  ) {
    const refused = params.cause === "transfer-refused" || params.cause === "payout-refused";
    if (
      refused &&
      params.attemptId &&
      !(await renewPayoutProviderAttempt(deps.db, {
        payoutId: params.payoutId,
        attemptId: params.attemptId,
        ttlMs: PROVIDER_ATTEMPT_TTL_MS,
      }))
    ) {
      // The refusal answers a request that another caller may have repeated since. That caller settles the payout.
      const current = await repository.load(`settlement.payout-${params.payoutId}`);
      const kept = requirePayoutSnapshot(current.state, current.version);
      return {
        payoutId: params.payoutId,
        version: current.version,
        payout: kept,
        changed: false,
        needsReview: true,
        waitsForPass: true,
      };
    }
    const payout =
      (await getPayout(deps.db, params.payoutId, params.accountId)) ??
      (params.netAmount && params.feeAmount && params.currencyCode
        ? {
            payout_id: params.payoutId,
            account_id: params.accountId,
            amount: params.netAmount,
            requested_amount: calculateCanonicalMoneyOrThrow("Payout requested amount must be valid.", () =>
              sumMoneyAmounts([params.netAmount!, params.feeAmount!]),
            ),
            fee_amount: params.feeAmount,
            net_amount: params.netAmount,
            currency_code: params.currencyCode,
          }
        : null);
    if (!payout) {
      throw new SettlementDomainError("Payout was not found.");
    }
    const amounts = payoutAmounts(payout);
    const failedAt = params.failedAt ?? new Date().toISOString();
    let result: Awaited<ReturnType<typeof commitPayoutFailure>>;
    try {
      result = await commitPayoutFailure({ ...params, failedAt }, context);
    } catch (error) {
      if (!(error instanceof SettlementDomainError) || error.message !== PAYOUT_REFUSAL_CONTRADICTS_WHAT_WAS_SENT) {
        throw error;
      }
      // The payout stays as it is. What the provider reports for the payout it has on record settles it.
      const current = await repository.load(`settlement.payout-${params.payoutId}`);
      const kept = requirePayoutSnapshot(current.state, current.version);
      await recordOperation({
        kind: "payout-review-required",
        accountId: payout.account_id,
        payoutId: payout.payout_id,
        providerTransferReference: kept.provider_transfer_reference,
        providerPayoutReference: kept.provider_payout_reference,
        reason: PAYOUT_REFUSED_AFTER_IT_WAS_SENT,
      });
      return {
        payoutId: params.payoutId,
        version: current.version,
        payout: kept,
        changed: false,
        needsReview: true,
        waitsForPass: true,
      };
    }
    let changed = result.changed;
    const outcome = (needsReview: boolean, waitsForPass: boolean) => ({
      payoutId: params.payoutId,
      version: result.version,
      payout: result.payout,
      changed,
      needsReview,
      waitsForPass,
    });

    // While another caller may be asking the provider to send this payout, nothing is returned. A later pass returns
    // the money once that caller is done and what it sent is on record.
    if (
      await isPayoutProviderAttemptHeldByAnother(deps.db, { payoutId: params.payoutId, attemptId: params.attemptId })
    ) {
      return outcome(true, true);
    }

    // A refusal is kept with the failure, so a later pass can finish returning the money without being told why.
    const keptRefusal =
      result.cause === "transfer-refused" || result.cause === "payout-refused" ? result.cause : undefined;
    const cause = params.cause ?? keptRefusal;
    const transfer = await loadPayoutTransfer(result.payout);
    const committedEntry = await loadCommittedPayoutLedger(payout.account_id);
    const credited = committedEntry(payoutReversalLedgerEntryId(payout.payout_id)) !== null;
    const awaitsCredit = committedEntry(payoutDebitLedgerEntryId(payout.payout_id)) !== null && !credited;
    const openReason = awaitsCredit
      ? await returnPayoutTransfer(result.payout, transfer, cause, params.transferNotMade === true)
      : transfer.reference && !transfer.returned
        ? CLOSED_PAYOUT_TRANSFER_NOT_RETURNED
        : null;
    if (openReason) {
      await recordOperation({
        kind: "payout-review-required",
        accountId: payout.account_id,
        payoutId: payout.payout_id,
        providerTransferReference: transfer.reference,
        reason: openReason,
      });
      if (awaitsCredit) {
        return outcome(true, true);
      }
    } else if (awaitsCredit || credited || transfer.returned || params.transferNotMade) {
      // Done before the credit: a run that stops in between leaves a payout the wallet still holds money for, which
      // the next one finishes. After the credit no run would come back to close them.
      await closeAnsweredReviews(
        transfer.operations,
        (reason) => REVIEWS_ANSWERED_BY_FAILURE.includes(reason) || reason.startsWith(EARLIER_TRANSFER_NOT_CONFIRMED),
        transfer.reference,
      );
    }

    const reversals = [
      {
        debitLedgerEntryId: payoutDebitLedgerEntryId(payout.payout_id),
        reversalLedgerEntryId: payoutReversalLedgerEntryId(payout.payout_id),
        kind: "payout-reversal",
        fallbackAmount: amounts.netAmount,
      },
      {
        debitLedgerEntryId: payoutFeeDebitLedgerEntryId(payout.payout_id),
        reversalLedgerEntryId: payoutFeeReversalLedgerEntryId(payout.payout_id),
        kind: "fee",
        fallbackAmount: amounts.feeAmount,
      },
    ] as const;
    for (const reversal of reversals) {
      const debitEntry = committedEntry(reversal.debitLedgerEntryId);
      if (!debitEntry || committedEntry(reversal.reversalLedgerEntryId)) {
        continue;
      }
      const reversalAmount = normalizeMoneyAmount(debitEntry.amount ?? reversal.fallbackAmount, {
        fieldName: "Payout reversal amount",
        allowZero: reversal.kind === "fee",
      });
      try {
        await deps.wallets.postEntry(
          {
            accountId: payout.account_id as AccountId,
            ledgerEntryId: reversal.reversalLedgerEntryId,
            kind: reversal.kind,
            direction: "credit",
            amount: reversalAmount,
            currencyCode: normalizeCurrencyCode(payout.currency_code),
            fundsStatus: "available",
            payoutId: payout.payout_id as PayoutId,
            description:
              params.failureReason ??
              params.providerFailureMessage ??
              `Reversed failed payout ${deriveDisplayReferenceOrRaw(payout.payout_id as PayoutId)}`,
            postedAt: failedAt,
          },
          context,
        );
        changed = true;
      } catch (error) {
        if (!isDuplicateLedgerEntryError(error)) {
          throw error;
        }
        // Another run posted this reversal after the ledger was read, and recording it is that run's work. If it
        // stops before it records, the operation is missing from the record, but the money is returned once.
        continue;
      }
      await recordOperation({
        kind: "payout-reversal-posted",
        accountId: payout.account_id,
        payoutId: payout.payout_id,
        amount: reversalAmount,
        currencyCode: payout.currency_code,
        reason:
          params.failureReason ??
          params.providerFailureMessage ??
          `Reversed failed payout ${deriveDisplayReferenceOrRaw(payout.payout_id as PayoutId)}`,
      });
    }

    return outcome(openReason !== null, false);
  }

  return {
    ...aggregates,
    recordOperation,
    readPlatformBalance,
    claimProviderAttempt,
    recordPayoutProviderReferences,
    completePayoutFromProvider,
    loadCommittedPayoutFunds,
    requireAtomicPayoutAppend,
    activePayoutBaselineIds,
    failPayoutAndReverseWallet,
  };
}
