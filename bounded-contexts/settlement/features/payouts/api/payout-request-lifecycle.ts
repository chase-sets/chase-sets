import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import { applyEvents } from "@chase-sets/event-core/domain";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { isPgCommitOutcomeUnknown, type PgQueryable } from "@chase-sets/event-core-postgres";
import { deriveDisplayReferenceOrRaw } from "@chase-sets/primitives/display-reference";
import { sumMoneyAmounts } from "@chase-sets/primitives/money";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { AccountId, PayoutId } from "@chase-sets/primitives/typed-ids";
import { t } from "@chase-sets/localization";
import {
  assert,
  compareMoney,
  normalizeCurrencyCode,
  normalizeMoneyAmount,
  normalizeSignedMoneyAmount,
  SettlementDomainError,
  subtractMoney,
} from "../../../support/runtime-support/common";
import { moneyStatusDetails } from "@chase-sets/http/money-status";
import {
  assertPayoutAmountWithinPolicy,
  capPayoutAmountToPolicy,
  payoutFeeAmount,
  payoutAmountPolicy,
  quotePayoutFee,
  resolvePayoutAmountSelection,
  settlementPayoutBoundsPolicy,
  settlementPayoutFeePolicy,
  SETTLEMENT_PAYOUT_FEE_LAUNCH_POLICY_VALUE,
  type SettlementPayoutBoundsPolicyValue,
  type SettlementPayoutFeePolicyValue,
} from "../domain/payout-policy";
import {
  getPayout,
  findPayoutRequestIdempotency,
  reservePayoutRequestIdempotency,
  getAccountPayoutRiskSummary,
  listSettlementProviderIdempotencyKeys,
  listSettlementProviderOperationsForPayout,
  listPayouts,
  listPayoutSummaryRows,
  recordSettlementProviderIdempotencyKey,
  recordSettlementProviderOperationFailed,
  recordSettlementProviderOperationPending,
  recordSettlementProviderOperationSucceeded,
} from "../read-model/queries";
import { buildPayoutAvailability, buildPayoutSummary } from "../read-model/payout-summary";
import { getAccountActiveSpendHoldAmount, getAccountActiveSupportHoldAmount } from "../../wallets/read-model/queries";
import { PAYOUT_BALANCE_RESERVED_MESSAGE } from "../../wallets/domain/domain";
import { PayoutSetupUnavailableError, type PayoutReadinessServices } from "../../payout-readiness/api/runtime";
import { decidePayout, evolvePayout, payoutMonthStreamId, planPayoutMonthRequest } from "../domain/domain";
import {
  calculateCanonicalMoneyOrThrow,
  isConcurrencyConflict,
  isTerminalProviderFailure,
  payoutAmounts,
  payoutDebitLedgerEntryId,
  payoutFeeDebitLedgerEntryId,
  PayoutRequestUnconfirmedError,
  loggablePayoutFailure,
  providerErrorMessage,
  requirePayoutSnapshot,
  type PayoutPrimitives,
} from "./payout-primitives";
import { PayoutRequestKeyLostError, type PayoutRequestKey } from "./payout-request-commit";
import type {
  PayoutCommandSnapshot,
  PayoutDestinationFrictionPolicy,
  PayoutRuntimeDeps,
  PayoutServices,
} from "./runtime";

async function requireExistingPayout(db: PgQueryable, payoutId: string, accountId: string) {
  const payout = await getPayout(db, payoutId, accountId);
  if (!payout) {
    throw new SettlementDomainError("Payout was not found.");
  }
  return payout;
}

const MAX_PAYOUT_IDEMPOTENCY_KEY_LENGTH = 255;
/** What the key's row can hold. The payout policy has the real maximum. */
const LARGEST_KEPT_AMOUNT = "9999999999.99";

/** Normalise a client Idempotency-Key: trim, drop empties, and bound its length. */
function normalizePayoutIdempotencyKey(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > MAX_PAYOUT_IDEMPOTENCY_KEY_LENGTH) {
    throw new SettlementDomainError("Idempotency key is too long.");
  }
  return trimmed;
}

/** The provider couldn't say where the account's payouts go. Nothing was started, so the same request can be repeated. */
export class PayoutDestinationUnavailableError extends SettlementDomainError {
  readonly code = "payout_destination_unavailable";

  constructor() {
    super(t("settlement.features.payouts.api.payoutRequest.destination.unavailable"));
    this.name = "PayoutDestinationUnavailableError";
  }
}

/** What is recorded before the provider is asked to move a payout's money. */
const PAYOUT_SENDING_OPERATIONS: readonly string[] = ["platform-transfer-create", "connected-account-payout-create"];

/** How often, and for how long in all, a request asks whether the payout it tried to store is there. */
const UNANSWERED_APPEND_LOOKS = 5;
const UNANSWERED_APPEND_DEADLINE_MS = 5_000;

const asUnconfirmed = (error: unknown) =>
  error instanceof PayoutRequestUnconfirmedError ? error : new PayoutRequestUnconfirmedError(error);
const throwUnconfirmed = (error: unknown): never => {
  throw asUnconfirmed(error);
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function payoutReadinessIsStale(updatedAt: string | null) {
  if (!updatedAt) {
    return false;
  }
  return Date.now() - Date.parse(updatedAt) > 30 * 24 * 60 * 60 * 1000;
}

type PayoutReadinessSnapshot = Awaited<ReturnType<PayoutReadinessServices["getPayoutReadiness"]>>;

function payoutSetupIsComplete(readiness: PayoutReadinessSnapshot) {
  return (
    readiness.status === "ready" && Boolean(readiness.provider_reference) && readiness.missing_requirements.length === 0
  );
}

function payoutReadinessStalenessIsOnlySetupBlocker(readiness: PayoutReadinessSnapshot) {
  return payoutSetupIsComplete(readiness) && payoutReadinessIsStale(readiness.updated_at);
}

const DEFAULT_PAYOUT_DESTINATION_FRICTION_POLICY: PayoutDestinationFrictionPolicy = {
  enabled: true,
  coolingPeriodMs: 24 * 60 * 60 * 1000,
  requireStepUpForAccountManagement: true,
  accountManagementRecentAuthMaxAgeMinutes: 15,
};

function payoutDestinationFrictionPolicy(
  policy?: Partial<PayoutDestinationFrictionPolicy>,
): PayoutDestinationFrictionPolicy {
  return {
    ...DEFAULT_PAYOUT_DESTINATION_FRICTION_POLICY,
    ...policy,
  };
}

function payoutDestinationCoolingWindowEndsAt(
  readiness: PayoutReadinessSnapshot,
  policy: PayoutDestinationFrictionPolicy,
  nowMs = Date.now(),
) {
  if (!policy.enabled || !readiness.payout_destination_changed_at) {
    return null;
  }
  const changedAtMs = Date.parse(readiness.payout_destination_changed_at);
  if (!Number.isFinite(changedAtMs)) {
    return null;
  }
  const endsAtMs = changedAtMs + policy.coolingPeriodMs;
  return nowMs < endsAtMs ? new Date(endsAtMs).toISOString() : null;
}

/**
 * Resolves the settlement payout-bounds policy in effect at `at`. When no
 * `policies` runtime is wired (standalone/test usage) this falls back to the
 * compiled launch bounds -- an empty or absent policy table can never break
 * the payout request hot path.
 */
async function resolvePayoutBoundsPolicy(
  deps: Pick<PayoutRuntimeDeps, "policies">,
  at?: string,
): Promise<SettlementPayoutBoundsPolicyValue> {
  if (!deps.policies) {
    return payoutAmountPolicy;
  }
  const resolved = await deps.policies.resolvePolicy(settlementPayoutBoundsPolicy, at ? { at } : undefined);
  return resolved.value;
}

async function loadPayoutQuickAmountContext(
  deps: Pick<PayoutRuntimeDeps, "db" | "wallets" | "policies">,
  accountId: AccountId,
) {
  const wallet = await deps.wallets.getWallet(accountId);
  const [activeSupportHoldAmount, activeSpendHoldAmount, payoutBoundsPolicy] = await Promise.all([
    getAccountActiveSupportHoldAmount(deps.db, accountId),
    getAccountActiveSpendHoldAmount(deps.db, accountId),
    resolvePayoutBoundsPolicy(deps),
  ]);
  const currencyCode = normalizeCurrencyCode(wallet.currency_code);
  const payoutAvailableBalanceAmount = calculateCanonicalMoneyOrThrow(
    "Payout available balance must be a valid signed decimal.",
    () => subtractMoney(subtractMoney(wallet.available_balance_amount, activeSupportHoldAmount), activeSpendHoldAmount),
  );
  return {
    currencyCode,
    payoutAvailableBalanceAmount,
    payoutBoundsPolicy,
    activeSupportHoldAmount,
    activeSpendHoldAmount,
    wallet,
  };
}

type ResolvedPayoutFeePolicy = Readonly<{
  value: SettlementPayoutFeePolicyValue;
  version: string;
  resolvedAt: string;
}>;

async function resolvePayoutFeePolicy(
  deps: Pick<PayoutRuntimeDeps, "policies">,
  at: string,
): Promise<ResolvedPayoutFeePolicy> {
  if (!deps.policies) {
    return { value: SETTLEMENT_PAYOUT_FEE_LAUNCH_POLICY_VALUE, version: "fallback", resolvedAt: at };
  }
  const resolved = await deps.policies.resolvePolicy(settlementPayoutFeePolicy, { at });
  return {
    value: resolved.value,
    version: resolved.documentId ?? "fallback",
    resolvedAt: resolved.resolvedAt,
  };
}

type PayoutRequestLifecycle = Pick<
  PayoutServices,
  | "listPayouts"
  | "getPayoutSummary"
  | "getPayout"
  | "getPayoutQuickAmounts"
  | "getPayoutMoneyTimeline"
  | "previewPayoutRequest"
  | "requestPayout"
  | "markPayoutInTransit"
  | "completePayout"
  | "failPayout"
>;

/**
 * Payout request lifecycle: request preview and commit, wallet net/fee
 * debits, provider transfer and payout submission, operator state commands,
 * failure reversal and the payout reads that follow one request.
 */
export function createPayoutRequestLifecycle(
  deps: Pick<
    PayoutRuntimeDeps,
    | "db"
    | "wallets"
    | "payoutReadiness"
    | "moneyMovementGateway"
    | "policies"
    | "payoutDestinationFrictionPolicy"
    | "requestCommit"
    | "afterPayoutCommitted"
  >,
  primitives: Pick<
    PayoutPrimitives,
    | "commandHandler"
    | "repository"
    | "payoutMonthRepository"
    | "payoutCodec"
    | "payoutMonthCodec"
    | "recordOperation"
    | "readPlatformBalance"
    | "claimProviderAttempt"
    | "recordPayoutProviderReferences"
    | "requireAtomicPayoutAppend"
    | "activePayoutBaselineIds"
    | "failPayoutAndReverseWallet"
  >,
): PayoutRequestLifecycle {
  const {
    commandHandler,
    repository,
    payoutMonthRepository,
    payoutCodec,
    payoutMonthCodec,
    recordOperation,
    readPlatformBalance,
    claimProviderAttempt,
    recordPayoutProviderReferences,
    requireAtomicPayoutAppend,
    activePayoutBaselineIds,
    failPayoutAndReverseWallet,
  } = primitives;
  const destinationFrictionPolicy = payoutDestinationFrictionPolicy(deps.payoutDestinationFrictionPolicy);

  /** The payout as it is stored, straight from its own events, never from the read model, which can lag. */
  async function loadStoredPayout(payoutId: string) {
    const { state, version } = await repository.load(`settlement.payout-${payoutId}`);
    return state.payoutId
      ? { payoutId: payoutId as PayoutId, version, payout: requirePayoutSnapshot(state, version) }
      : null;
  }

  async function refreshPayoutReadinessWhenStalenessIsOnlyBlocker(
    accountId: AccountId,
    readiness: PayoutReadinessSnapshot,
    context: EventStoreContext,
  ) {
    if (!payoutReadinessStalenessIsOnlySetupBlocker(readiness)) {
      return readiness;
    }

    return deps.payoutReadiness.refreshProviderReadiness(
      {
        accountId,
        providerReference: readiness.provider_reference,
      },
      context,
    );
  }

  /**
   * The payout setup to decide a request on, as the provider has it now. The recorded one may not show a destination
   * changed a moment ago; reading it here records the change, which starts the wait and tells the seller.
   */
  async function currentPayoutReadiness(
    accountId: AccountId,
    readiness: PayoutReadinessSnapshot,
    requestedAtMs: number,
    context: EventStoreContext,
  ) {
    const mustKnowDestination =
      destinationFrictionPolicy.enabled &&
      payoutSetupIsComplete(readiness) &&
      !payoutDestinationCoolingWindowEndsAt(readiness, destinationFrictionPolicy, requestedAtMs);
    if (!mustKnowDestination) {
      return refreshPayoutReadinessWhenStalenessIsOnlyBlocker(accountId, readiness, context);
    }
    return deps.payoutReadiness.refreshProviderReadiness(
      { accountId, providerReference: readiness.provider_reference },
      context,
    );
  }

  function requireRequestCommit() {
    if (!deps.requestCommit) throw new Error("A payout request with an idempotency key needs its commit port.");
    return deps.requestCommit;
  }

  /**
   * What became of a payout whose append failed without saying that nothing was stored: the payout, or null once
   * it cannot be stored any more. The guard decides that. It locks the payout's stream, so it waits for an append
   * that still holds it, and it passes only while the stream is empty.
   */
  async function settleUnansweredAppend(payoutId: PayoutId, context: EventStoreContext) {
    const appendToStreams = requireAtomicPayoutAppend();
    const streamId = `settlement.payout-${payoutId}`;
    let late = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const stored = await loadStoredPayout(payoutId);
          if (stored) return stored;
          await appendToStreams([{ streamId, expectedVersion: 0, context, events: [] }]);
          return null;
        } catch (error) {
          if (late || attempt === UNANSWERED_APPEND_LOOKS) {
            throw error;
          }
          await pause(50 * 2 ** attempt);
        }
      }
    };
    try {
      return await Promise.race([
        look(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            late = true;
            reject(new Error("No answer in time."));
          }, UNANSWERED_APPEND_DEADLINE_MS);
        }),
      ]);
    } catch (error) {
      throw new PayoutRequestUnconfirmedError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Records the payout and takes its money from the wallet in one commit. The wallet decides the debits from
   * its own stream, so a spend hold placed after the request read the balance refuses the request here, and
   * then no payout, no debit and no fee is recorded.
   */
  async function commitPayoutRequest(
    params: Readonly<{
      payoutId: PayoutId;
      accountId: AccountId;
      requestedAmount: string;
      currencyCode: "usd";
      destinationReference?: string | null;
      note?: string | null;
      notificationEmail?: string | null;
      requestedAt: string;
      feePolicy: ResolvedPayoutFeePolicy;
      key: PayoutRequestKey | null;
    }>,
    context: EventStoreContext,
  ) {
    const { key } = params;
    const appendToStreams: ReturnType<typeof requireAtomicPayoutAppend> = key
      ? (inputs) => requireRequestCommit().append(key, inputs)
      : requireAtomicPayoutAppend();
    const payoutStreamId = `settlement.payout-${params.payoutId}`;
    const monthStreamId = payoutMonthStreamId(params.accountId, params.requestedAt);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [payout, month] = await Promise.all([
        repository.load(payoutStreamId),
        payoutMonthRepository.load(monthStreamId),
      ]);
      if (payout.state.payoutId) {
        return {
          payoutId: params.payoutId,
          version: payout.version,
          payout: requirePayoutSnapshot(payout.state, payout.version),
        };
      }
      const baselineActivePayoutIds = month.state.initialized
        ? []
        : await activePayoutBaselineIds(params.accountId, params.requestedAt);
      const monthPlan = planPayoutMonthRequest(month.state, {
        accountId: params.accountId,
        payoutId: params.payoutId,
        requestedAt: params.requestedAt,
        baselineActivePayoutIds,
      });
      const quote = quotePayoutFee(params.requestedAmount, params.feePolicy.value, {
        isFirstPayoutOfMonth: monthPlan.isFirstPayoutOfMonth,
      });
      const payoutEvents = decidePayout(payout.state, {
        type: "RequestPayout",
        payoutId: params.payoutId,
        accountId: params.accountId,
        requestedAmount: params.requestedAmount,
        feeAmount: quote.feeAmount,
        netAmount: quote.netAmount,
        currencyCode: params.currencyCode,
        destinationReference: params.destinationReference ?? null,
        note: params.note ?? null,
        notificationEmail: params.notificationEmail ?? null,
        requestedAt: params.requestedAt,
      });
      const walletDebits = await deps.wallets.planPayoutDebits(
        {
          accountId: params.accountId,
          payoutId: params.payoutId,
          debits: [
            {
              ledgerEntryId: payoutDebitLedgerEntryId(params.payoutId),
              kind: "payout",
              amount: quote.netAmount,
              description: params.note ?? `Payout ${deriveDisplayReferenceOrRaw(params.payoutId)}`,
            },
            ...(compareMoney(quote.feeAmount, "0.00") > 0
              ? [
                  {
                    ledgerEntryId: payoutFeeDebitLedgerEntryId(params.payoutId),
                    kind: "fee" as const,
                    amount: quote.feeAmount,
                    description: `Payout fee for ${deriveDisplayReferenceOrRaw(params.payoutId)}`,
                  },
                ]
              : []),
          ],
          currencyCode: params.currencyCode,
          postedAt: params.requestedAt,
        },
        context,
      );

      try {
        const stored = await appendToStreams([
          {
            streamId: monthStreamId,
            expectedVersion: month.version,
            context,
            events: monthPlan.events.map(payoutMonthCodec.encode),
          },
          {
            streamId: payoutStreamId,
            expectedVersion: payout.version,
            context,
            events: payoutEvents.map(payoutCodec.encode),
          },
          walletDebits,
        ]);
        recordCommittedEvents(
          stored.flatMap((result) => result.storedEvents),
          "settlement",
        );
        const nextState = applyEvents(payout.state, evolvePayout, payoutEvents);
        return {
          payoutId: params.payoutId,
          version: payout.version + payoutEvents.length,
          payout: requirePayoutSnapshot(nextState, payout.version + payoutEvents.length),
        };
      } catch (error) {
        if (error instanceof PayoutRequestKeyLostError) throw error;
        const conflict = isConcurrencyConflict(error);
        // The store also calls a lost connection a conflict, and then the payout can be stored all the same.
        if (!conflict || isPgCommitOutcomeUnknown(error)) {
          const stored = await settleUnansweredAppend(params.payoutId, context);
          if (stored) {
            return stored;
          }
        }
        // Nothing is stored, and no append is left that could store it.
        if (!conflict || attempt === 4) {
          throw new SettlementDomainError(
            "Your payout wasn't requested, and nothing was taken from your balance. Try again.",
          );
        }
      }
    }
    throw new SettlementDomainError("Payout month selection did not converge.");
  }

  /** Checks a request and makes its payout under the ID it was given, unless another request stores that one first. */
  async function makePayout(
    params: Parameters<PayoutServices["requestPayout"]>[0],
    payoutId: PayoutId,
    key: PayoutRequestKey | null,
    context: EventStoreContext,
  ): ReturnType<PayoutServices["requestPayout"]> {
    const wallet = await deps.wallets.getWallet(params.accountId);
    let readiness = await deps.payoutReadiness.getPayoutReadiness(params.accountId);
    const currencyCode = normalizeCurrencyCode(wallet.currency_code);
    const requestedAt = new Date().toISOString();
    const [payoutBoundsPolicy, payoutFeePolicy] = await Promise.all([
      resolvePayoutBoundsPolicy(deps),
      resolvePayoutFeePolicy(deps, requestedAt),
    ]);
    const amount = assertPayoutAmountWithinPolicy(params.amount, currencyCode, payoutBoundsPolicy);
    try {
      // Before the payout is stored, so a request refused here gives its key back and can be sent again as it is.
      readiness = await currentPayoutReadiness(params.accountId, readiness, Date.parse(requestedAt), context);
    } catch (error) {
      // Our own refusals name something the seller has to settle in payout setup. Anything else may pass by itself.
      const unavailable = !(error instanceof SettlementDomainError) || error instanceof PayoutSetupUnavailableError;
      await recordOperation({
        kind: "payout-request-blocked-by-setup",
        accountId: params.accountId,
        amount,
        currencyCode,
        readinessStatus: readiness.status,
        providerReference: readiness.provider_reference,
        missingRequirementCount: readiness.missing_requirements.length,
        staleReadiness: payoutReadinessIsStale(readiness.updated_at),
        safeCategory: unavailable ? "destination_unavailable" : "setup_stale",
      });
      throw unavailable
        ? new PayoutDestinationUnavailableError()
        : new SettlementDomainError("Payout setup status must be refreshed before requesting a payout.");
    }
    if (readiness.status !== "ready") {
      await recordOperation({
        kind: "payout-request-blocked-by-setup",
        accountId: params.accountId,
        amount,
        currencyCode,
        readinessStatus: readiness.status,
        providerReference: readiness.provider_reference,
        missingRequirementCount: readiness.missing_requirements.length,
        staleReadiness: payoutReadinessIsStale(readiness.updated_at),
        safeCategory: "setup_incomplete",
      });
      throw new SettlementDomainError("Payout setup must be complete before requesting payouts.");
    }
    if (!readiness.provider_reference) {
      await recordOperation({
        kind: "payout-request-blocked-by-setup",
        accountId: params.accountId,
        amount,
        currencyCode,
        readinessStatus: readiness.status,
        providerReference: readiness.provider_reference,
        missingRequirementCount: readiness.missing_requirements.length,
        staleReadiness: payoutReadinessIsStale(readiness.updated_at),
        safeCategory: "missing_provider_account",
      });
      throw new SettlementDomainError("Payout setup must include a provider account.");
    }
    if (payoutReadinessIsStale(readiness.updated_at)) {
      await recordOperation({
        kind: "payout-request-blocked-by-setup",
        accountId: params.accountId,
        amount,
        currencyCode,
        readinessStatus: readiness.status,
        providerReference: readiness.provider_reference,
        missingRequirementCount: readiness.missing_requirements.length,
        staleReadiness: true,
        safeCategory: "setup_stale",
      });
      throw new SettlementDomainError("Payout setup status must be refreshed before requesting a payout.");
    }
    if (readiness.missing_requirements.length > 0) {
      await recordOperation({
        kind: "payout-request-blocked-by-setup",
        accountId: params.accountId,
        amount,
        currencyCode,
        readinessStatus: readiness.status,
        providerReference: readiness.provider_reference,
        missingRequirementCount: readiness.missing_requirements.length,
        staleReadiness: false,
        safeCategory: "requirements_open",
      });
      throw new SettlementDomainError("Payout setup requirements must be resolved before requesting a payout.");
    }
    // By the time used above: a wait that ends in between would let a request through that never asked the provider.
    const coolingWindowEndsAt = payoutDestinationCoolingWindowEndsAt(
      readiness,
      destinationFrictionPolicy,
      Date.parse(requestedAt),
    );
    if (coolingWindowEndsAt) {
      await recordOperation({
        kind: "payout-request-blocked-by-destination-friction",
        accountId: params.accountId,
        amount,
        currencyCode,
        providerReference: readiness.provider_reference,
        reason: `Payout destination changed within cooling period ending ${coolingWindowEndsAt}.`,
      });
      throw new SettlementDomainError(
        "Your payout destination changed recently. You can request a payout once the waiting period ends.",
      );
    }
    const riskSummary = await getAccountPayoutRiskSummary(deps.db, params.accountId);
    if (riskSummary.failed_payout_count > 0) {
      throw new SettlementDomainError("Recent payout failures must be reviewed before requesting another payout.");
    }
    if (riskSummary.stale_requested_payout_count > 0) {
      throw new SettlementDomainError(
        "A previous payout request needs reconciliation before requesting another payout.",
      );
    }

    const [activeSupportHoldAmount, activeSpendHoldAmount] = await Promise.all([
      getAccountActiveSupportHoldAmount(deps.db, params.accountId),
      getAccountActiveSpendHoldAmount(deps.db, params.accountId),
    ]);
    // Reserved buyer-spend credit (applied at checkout, not yet captured) is
    // not payable -- gate it out so the same funds can't be paid out and spent.
    const payoutAvailableBalanceAmount = calculateCanonicalMoneyOrThrow(
      "Payout available balance must be a valid signed decimal.",
      () =>
        subtractMoney(subtractMoney(wallet.available_balance_amount, activeSupportHoldAmount), activeSpendHoldAmount),
    );
    if (
      wallet.negative_balance_status !== "in-good-standing" ||
      compareMoney(wallet.available_balance_amount, "0.00") < 0
    ) {
      throw new SettlementDomainError("Negative balance must be recovered before requesting payout.");
    }
    if (compareMoney(activeSupportHoldAmount, "0.00") > 0) {
      throw new SettlementDomainError("Open support requests must be resolved before requesting this payout.");
    }
    if (compareMoney(activeSpendHoldAmount, "0.00") > 0 && compareMoney(payoutAvailableBalanceAmount, amount) < 0) {
      throw new SettlementDomainError(PAYOUT_BALANCE_RESERVED_MESSAGE);
    }
    if (compareMoney(payoutAvailableBalanceAmount, amount) < 0) {
      throw new SettlementDomainError("Available balance is too low for this payout.");
    }
    const payoutMonth = await payoutMonthRepository.load(payoutMonthStreamId(params.accountId, requestedAt));
    const baselineActivePayoutIds = payoutMonth.state.initialized
      ? []
      : await activePayoutBaselineIds(params.accountId, requestedAt);
    const isFirstPayoutOfMonth = payoutMonth.state.activePayoutIds.length === 0 && baselineActivePayoutIds.length === 0;
    try {
      quotePayoutFee(amount, payoutFeePolicy.value, { isFirstPayoutOfMonth });
    } catch {
      throw new SettlementDomainError("Requested payout amount must exceed the payout fee.");
    }
    const maximumNetAmount = quotePayoutFee(amount, payoutFeePolicy.value, {
      isFirstPayoutOfMonth: false,
    }).netAmount;
    const platformBalance = await readPlatformBalance({ accountId: params.accountId, currencyCode });
    const platformAvailableAmount = normalizeSignedMoneyAmount(
      platformBalance.availableAmount,
      "Platform available amount",
    );
    if (compareMoney(platformAvailableAmount, maximumNetAmount) < 0) {
      await recordOperation({
        kind: "platform-balance-insufficient",
        accountId: params.accountId,
        amount: maximumNetAmount,
        currencyCode,
        reason: `Available platform balance ${platformAvailableAmount} is below the maximum net payout amount ${maximumNetAmount}.`,
      });
      throw new SettlementDomainError("Platform balance is too low for this payout.");
    }
    let commandSnapshot = await commitPayoutRequest(
      {
        payoutId,
        accountId: params.accountId,
        requestedAmount: amount,
        currencyCode,
        destinationReference: params.destinationReference ?? null,
        note: params.note ?? null,
        notificationEmail: params.notificationEmail ?? null,
        requestedAt,
        feePolicy: payoutFeePolicy,
        key,
      },
      context,
    );
    const { fee_amount: feeAmount, net_amount: netAmount } = commandSnapshot.payout;
    let attempt: Awaited<ReturnType<typeof claimProviderAttempt>> = null;
    try {
      await recordOperation({
        kind: "payout-requested",
        accountId: params.accountId,
        payoutId,
        amount,
        requestedAmount: amount,
        feeAmount,
        netAmount,
        currencyCode,
      });

      await deps.afterPayoutCommitted?.();

      // One caller at a time sends a payout to the provider. If this request stalled so long that reconciliation
      // holds the payout now, reconciliation finishes it.
      attempt = await claimProviderAttempt(payoutId);
      if (!attempt) {
        return commandSnapshot;
      }
      // If this request stalled, reconciliation may have closed the payout or already sent it.
      // A refund always records the failure first.
      const current = await repository.load(`settlement.payout-${payoutId}`);
      if (current.state.status === "in-transit" || current.state.status === "completed") {
        return {
          payoutId,
          version: current.version,
          payout: requirePayoutSnapshot(current.state, current.version),
        };
      }
      if (current.state.status === "failed") {
        const closed = await failPayoutAndReverseWallet(
          {
            payoutId,
            accountId: params.accountId,
            failureReason: "Payout was not sent.",
            providerStatus: "failed",
            netAmount,
            feeAmount,
            currencyCode,
            attemptId: attempt.attemptId,
          },
          context,
        );
        return { payoutId, version: closed.version, payout: closed.payout };
      }
      // Whoever asks the provider records it first, while holding the payout. What another caller asked for may
      // have been done without an answer, so reconciliation looks it up at the provider before anything is sent.
      const operations = await listSettlementProviderOperationsForPayout(deps.db, payoutId);
      if (operations.some((operation) => PAYOUT_SENDING_OPERATIONS.includes(operation.operation_kind))) {
        return { payoutId, version: current.version, payout: requirePayoutSnapshot(current.state, current.version) };
      }

      const transferIdempotencyKey = `settlement:payout:${payoutId}:transfer`;
      const transferOperationKey = `payout:${payoutId}:transfer`;
      await recordSettlementProviderOperationPending(deps.db, {
        operationKey: transferOperationKey,
        providerName: deps.moneyMovementGateway.providerName,
        operationKind: "platform-transfer-create",
        accountId: params.accountId,
        payoutId,
        idempotencyKey: transferIdempotencyKey,
        request: {
          payoutId,
          accountId: params.accountId,
          providerReference: readiness.provider_reference,
          amount: netAmount,
          currencyCode,
        },
      });
      // The provider is asked only while this request has held the payout without a gap since before it read it.
      if (!(await attempt.stillHeld())) {
        return commandSnapshot;
      }

      let providerTransferReference: string | null = null;
      try {
        const transfer = await deps.moneyMovementGateway.transferPlatformBalanceToConnectedAccount({
          payoutId,
          accountId: params.accountId,
          providerReference: readiness.provider_reference,
          amount: netAmount,
          currencyCode,
          idempotencyKey: transferIdempotencyKey,
        });
        providerTransferReference = transfer.providerTransferReference;
        await recordSettlementProviderOperationSucceeded(deps.db, {
          operationKey: transferOperationKey,
          providerObjectReference: transfer.providerTransferReference,
        });
        await recordSettlementProviderIdempotencyKey(deps.db, {
          operationKey: transferOperationKey,
          providerName: deps.moneyMovementGateway.providerName,
          operationKind: "platform-transfer-create",
          accountId: params.accountId,
          payoutId,
          providerObjectReference: transfer.providerTransferReference,
          idempotencyKey: transferIdempotencyKey,
          createdAt: new Date().toISOString(),
        });
        commandSnapshot = await recordPayoutProviderReferences(
          {
            payoutId,
            providerTransferReference: transfer.providerTransferReference,
          },
          context,
        );
        await recordOperation({
          kind: "provider-transfer-submitted",
          accountId: params.accountId,
          payoutId,
          amount: netAmount,
          requestedAmount: amount,
          feeAmount,
          netAmount,
          currencyCode,
          providerTransferReference: transfer.providerTransferReference,
        });
      } catch (error) {
        const providerFailureMessage = providerErrorMessage(error, "Provider transfer submission failed.");
        await recordSettlementProviderOperationFailed(deps.db, {
          operationKey: transferOperationKey,
          errorMessage: providerFailureMessage,
        });
        if (!isTerminalProviderFailure(error)) {
          return commandSnapshot;
        }
        await recordOperation({
          kind: "payout-failed",
          accountId: params.accountId,
          payoutId,
          amount: netAmount,
          requestedAmount: amount,
          feeAmount,
          netAmount,
          currencyCode,
          reason: providerFailureMessage,
        });
        const failedSnapshot = await failPayoutAndReverseWallet(
          {
            payoutId,
            accountId: params.accountId,
            failureReason: "Payout account details need review.",
            providerStatus: "failed",
            providerFailureMessage,
            netAmount,
            feeAmount,
            currencyCode,
            cause: "transfer-refused",
            attemptId: attempt.attemptId,
          },
          context,
        );
        return {
          payoutId,
          version: failedSnapshot.version,
          payout: failedSnapshot.payout,
        };
      }

      const payoutIdempotencyKey = `settlement:payout:${payoutId}:payout`;
      const payoutOperationKey = `payout:${payoutId}:payout`;
      await recordSettlementProviderOperationPending(deps.db, {
        operationKey: payoutOperationKey,
        providerName: deps.moneyMovementGateway.providerName,
        operationKind: "connected-account-payout-create",
        accountId: params.accountId,
        payoutId,
        idempotencyKey: payoutIdempotencyKey,
        request: {
          payoutId,
          accountId: params.accountId,
          providerReference: readiness.provider_reference,
          amount: netAmount,
          currencyCode,
        },
      });
      if (!(await attempt.stillHeld())) {
        return commandSnapshot;
      }

      const recordPayoutNotSent = async (error: unknown) => {
        const providerFailureMessage = providerErrorMessage(error, "Provider payout submission failed.");
        await recordSettlementProviderOperationFailed(deps.db, {
          operationKey: payoutOperationKey,
          errorMessage: providerFailureMessage,
        });
        await recordOperation({
          kind: "payout-failed",
          accountId: params.accountId,
          payoutId,
          amount: netAmount,
          requestedAmount: amount,
          feeAmount,
          netAmount,
          currencyCode,
          reason: providerFailureMessage,
        });
        return providerFailureMessage;
      };

      let providerPayout: Awaited<ReturnType<typeof deps.moneyMovementGateway.createConnectedAccountPayout>>;
      try {
        providerPayout = await deps.moneyMovementGateway.createConnectedAccountPayout({
          payoutId,
          accountId: params.accountId,
          providerReference: readiness.provider_reference,
          amount: netAmount,
          currencyCode,
          idempotencyKey: payoutIdempotencyKey,
        });
      } catch (error) {
        const providerFailureMessage = await recordPayoutNotSent(error);
        if (!isTerminalProviderFailure(error)) {
          return commandSnapshot;
        }
        // The provider will not pay this out. The transfer goes back to the platform and the money to the wallet.
        const failedSnapshot = await failPayoutAndReverseWallet(
          {
            payoutId,
            accountId: params.accountId,
            failureReason: "Payout account details need review.",
            providerStatus: "failed",
            providerFailureMessage,
            netAmount,
            feeAmount,
            currencyCode,
            cause: "payout-refused",
            attemptId: attempt.attemptId,
          },
          context,
        );
        return {
          payoutId,
          version: failedSnapshot.version,
          payout: failedSnapshot.payout,
        };
      }

      try {
        await recordSettlementProviderOperationSucceeded(deps.db, {
          operationKey: payoutOperationKey,
          providerObjectReference: providerPayout.providerPayoutReference,
        });
        await recordSettlementProviderIdempotencyKey(deps.db, {
          operationKey: payoutOperationKey,
          providerName: deps.moneyMovementGateway.providerName,
          operationKind: "connected-account-payout-create",
          accountId: params.accountId,
          payoutId,
          providerObjectReference: providerPayout.providerPayoutReference,
          idempotencyKey: payoutIdempotencyKey,
          createdAt: new Date().toISOString(),
        });
        commandSnapshot = await recordPayoutProviderReferences(
          {
            payoutId,
            providerTransferReference,
            providerPayoutReference: providerPayout.providerPayoutReference,
            providerStatus: providerPayout.providerStatus,
          },
          context,
        );
        await recordOperation({
          kind: "provider-payout-submitted",
          accountId: params.accountId,
          payoutId,
          amount: netAmount,
          requestedAmount: amount,
          feeAmount,
          netAmount,
          currencyCode,
          providerPayoutReference: providerPayout.providerPayoutReference,
        });

        const inTransit = await commandHandler({
          streamId: `settlement.payout-${payoutId}`,
          command: {
            type: "MarkPayoutInTransit",
            providerTransferReference,
            providerPayoutReference: providerPayout.providerPayoutReference,
            providerStatus: providerPayout.providerStatus,
            sentAt: new Date().toISOString(),
          },
          context,
        });
        commandSnapshot = {
          payoutId,
          version: inTransit.version,
          payout: requirePayoutSnapshot(inTransit.state, inTransit.version),
        };
      } catch (error) {
        // The provider payout exists; what could not be recorded here is picked up by the reconciliation job.
        await recordPayoutNotSent(error);
      }

      return commandSnapshot;
    } catch (error) {
      // The payout is stored and its money is taken, so an error would read as a refusal. Reconciliation finishes it.
      console.error("[settlement] a requested payout was left to reconciliation", {
        payoutId,
        ...loggablePayoutFailure(error),
      });
      return commandSnapshot;
    } finally {
      await attempt?.release();
    }
  }

  /**
   * Answers a payout request. Only a SettlementDomainError is a refusal; anything else, such as a read the database
   * did not answer, says nothing about whether a payout exists.
   *
   * The key is taken before anything that can change is checked. A request that finds it taken and its payout not
   * stored carries on with that payout's ID, so however many requests share a key they can store one payout. Any of
   * them may be refused, and the refusal first gives the key back: after that none of them can store that payout. A
   * duplicate that takes the key afterwards is a new request and may be paid. That includes one that was already
   * waiting for the key, so it can be paid right after another caller was told that the request was refused.
   */
  const requestPayout: PayoutServices["requestPayout"] = async (params, context) => {
    const { accountId } = params;
    const idempotencyKey = normalizePayoutIdempotencyKey(params.idempotencyKey);
    if (!idempotencyKey) {
      return makePayout(params, createId("pyo") as PayoutId, null, context).catch((error: unknown) => {
        throw error instanceof SettlementDomainError ? error : asUnconfirmed(error);
      });
    }
    const underKey = async () => {
      const kept = await findPayoutRequestIdempotency(deps.db, accountId, idempotencyKey);
      return kept && { amount: kept.requested_amount, stored: await loadStoredPayout(kept.payout_id) };
    };

    let amount: string;
    try {
      amount = normalizeMoneyAmount(params.amount, { fieldName: "Payout amount" });
      assert(compareMoney(amount, LARGEST_KEPT_AMOUNT) <= 0, "Payout amount is too large.");
    } catch (refusal) {
      // An earlier request with this key can still come to a payout.
      const kept = await underKey().catch(throwUnconfirmed);
      throw kept && !kept.stored ? asUnconfirmed(refusal) : refusal;
    }

    const claim = await reservePayoutRequestIdempotency(deps.db, {
      accountId,
      idempotencyKey,
      payoutId: createId("pyo"),
      requestedAmount: amount,
      currencyCode: "usd",
      createdAt: new Date().toISOString(),
    }).catch(throwUnconfirmed);
    const key = { accountId, idempotencyKey, payoutId: claim.payout_id };
    if (!claim.reserved) {
      const stored = await loadStoredPayout(key.payoutId).catch(throwUnconfirmed);
      const isSameAmount = compareMoney(claim.requested_amount, amount) === 0;
      if (stored && isSameAmount) return stored;
      if (stored) {
        throw new SettlementDomainError("This idempotency key was already used for a different payout amount.");
      }
      // Not a refusal: the payout of the first amount can still come, and a new key would pay beside it.
      if (!isSameAmount) throw new PayoutRequestUnconfirmedError();
    }

    try {
      return await makePayout(params, key.payoutId as PayoutId, key, context);
    } catch (error) {
      const isRefusal = error instanceof SettlementDomainError;
      if (!isRefusal && !(error instanceof PayoutRequestKeyLostError)) throw asUnconfirmed(error);
      if (isRefusal && (await requireRequestCommit().release(key).catch(throwUnconfirmed))) throw error;
      // Another request stored the payout, or gave the key back.
      const kept = await underKey().catch(throwUnconfirmed);
      if (kept?.stored && compareMoney(kept.amount, amount) === 0) return kept.stored;
      throw asUnconfirmed(error);
    }
  };

  const lifecycle: PayoutRequestLifecycle = {
    requestPayout,
    listPayouts: (params) => listPayouts(deps.db, params),
    async getPayoutSummary({ accountId, canRequestPayouts, evaluatedAt = new Date().toISOString() }) {
      const [rows, wallet, readiness, risk] = await Promise.all([
        listPayoutSummaryRows(deps.db, accountId),
        deps.wallets.getWallet(accountId),
        deps.payoutReadiness.getPayoutReadiness(accountId),
        getAccountPayoutRiskSummary(deps.db, accountId),
      ]);
      return buildPayoutSummary({
        items: rows.items,
        total: rows.total,
        completeness: rows.completeness,
        evaluatedAt,
        availability: buildPayoutAvailability({ wallet, readiness, canRequestPayouts, risk }),
      });
    },
    getPayout: (payoutId, accountId) => getPayout(deps.db, payoutId, accountId),
    async getPayoutQuickAmounts({ accountId }) {
      const { currencyCode, payoutAvailableBalanceAmount, payoutBoundsPolicy } = await loadPayoutQuickAmountContext(
        deps,
        accountId,
      );
      return {
        currency_code: currencyCode,
        minimum_amount: payoutBoundsPolicy.minimumAmount,
        maximum_amount: payoutBoundsPolicy.maximumAmount,
        full_available_amount: capPayoutAmountToPolicy(payoutAvailableBalanceAmount, payoutBoundsPolicy),
      };
    },
    async getPayoutMoneyTimeline(params) {
      const payout = await requireExistingPayout(deps.db, params.payoutId, params.accountId);
      const amounts = payoutAmounts(payout);
      const [walletEntries, idempotencyKeys] = await Promise.all([
        deps.wallets.listWalletEntries({
          accountId: params.accountId,
          limit: 250,
        }),
        listSettlementProviderIdempotencyKeys(deps.db, {
          accountId: params.accountId,
          limit: 100,
        }),
      ]);
      const items = [
        {
          occurred_at: payout.requested_at,
          kind: "payout-requested",
          label: "Payout requested",
          reference: payout.display_reference,
          amount: amounts.requestedAmount,
          requested_amount: amounts.requestedAmount,
          fee_amount: amounts.feeAmount,
          net_amount: amounts.netAmount,
          currency_code: payout.currency_code,
        },
        ...walletEntries.items
          .filter((entry) => entry.payout_id === payout.payout_id)
          .map((entry) => ({
            occurred_at: entry.posted_at,
            kind: `wallet-${entry.kind}`,
            label: entry.direction === "credit" ? "Wallet credited" : "Wallet debited",
            reference: entry.ledger_entry_id,
            amount: entry.amount,
            currency_code: entry.currency_code,
          })),
        ...idempotencyKeys
          .filter((entry) => entry.payout_id === payout.payout_id)
          .map((entry) => ({
            occurred_at: entry.created_at,
            kind: entry.operation_kind,
            label: "Provider operation submitted",
            reference: entry.provider_object_reference ?? entry.operation_key,
            amount: null,
            currency_code: null,
          })),
        ...(payout.sent_at
          ? [
              {
                occurred_at: payout.sent_at,
                kind: "provider-payout-submitted",
                label: "Provider payout submitted",
                reference: payout.provider_payout_reference,
                amount: amounts.netAmount,
                requested_amount: amounts.requestedAmount,
                fee_amount: amounts.feeAmount,
                net_amount: amounts.netAmount,
                currency_code: payout.currency_code,
              },
            ]
          : []),
        ...(payout.completed_at
          ? [
              {
                occurred_at: payout.completed_at,
                kind: "payout-completed",
                label: "Payout completed",
                reference: payout.provider_payout_reference,
                amount: amounts.netAmount,
                requested_amount: amounts.requestedAmount,
                fee_amount: amounts.feeAmount,
                net_amount: amounts.netAmount,
                currency_code: payout.currency_code,
              },
            ]
          : []),
        ...(payout.failed_at
          ? [
              {
                occurred_at: payout.failed_at,
                kind: "payout-failed",
                label: "Payout failed",
                reference: payout.provider_payout_reference,
                amount: amounts.netAmount,
                requested_amount: amounts.requestedAmount,
                fee_amount: amounts.feeAmount,
                net_amount: amounts.netAmount,
                currency_code: payout.currency_code,
              },
            ]
          : []),
      ]
        // PostgreSQL's driver reads some of these times as dates and others as text.
        .map((item) => ({ ...item, occurred_at: new Date(item.occurred_at).toISOString() }))
        .sort((left, right) => Date.parse(left.occurred_at) - Date.parse(right.occurred_at));

      return {
        payout_id: payout.payout_id,
        account_id: payout.account_id,
        items,
      };
    },
    async previewPayoutRequest(params, context) {
      const evaluatedAt = new Date().toISOString();
      let readiness = await deps.payoutReadiness.getPayoutReadiness(params.accountId);
      const payoutQuickAmountContext = await loadPayoutQuickAmountContext(deps, params.accountId);
      const [riskSummary, platformBalance, payoutFeePolicy, payoutMonth] = await Promise.all([
        getAccountPayoutRiskSummary(deps.db, params.accountId),
        readPlatformBalance({ accountId: params.accountId, currencyCode: payoutQuickAmountContext.currencyCode }),
        resolvePayoutFeePolicy(deps, evaluatedAt),
        payoutMonthRepository.load(payoutMonthStreamId(params.accountId, evaluatedAt)),
      ]);
      const {
        currencyCode,
        payoutAvailableBalanceAmount,
        payoutBoundsPolicy,
        activeSupportHoldAmount,
        activeSpendHoldAmount,
        wallet,
      } = payoutQuickAmountContext;
      const amount = normalizeMoneyAmount(
        resolvePayoutAmountSelection(
          {
            amount: params.amount,
            shortcut: params.amountSelection,
            availableAmount: payoutAvailableBalanceAmount,
          },
          payoutBoundsPolicy,
        ),
        { fieldName: "Payout amount" },
      );
      const baselineActivePayoutIds = payoutMonth.state.initialized
        ? []
        : await activePayoutBaselineIds(params.accountId, evaluatedAt);
      const isFirstPayoutOfMonth =
        payoutMonth.state.activePayoutIds.length === 0 && baselineActivePayoutIds.length === 0;
      const recurringFeeAmount = payoutFeeAmount(amount, payoutFeePolicy.value);
      const monthlyActiveFeeAmount = isFirstPayoutOfMonth
        ? payoutFeePolicy.value.firstPayoutOfMonthFixedAmount
        : "0.00";
      const feeAmount = calculateCanonicalMoneyOrThrow("Payout fee amount must be valid.", () =>
        sumMoneyAmounts([recurringFeeAmount, monthlyActiveFeeAmount]),
      );
      const amountExceedsFee = compareMoney(amount, feeAmount) > 0;
      const netAmount = amountExceedsFee
        ? calculateCanonicalMoneyOrThrow("Payout net amount must be valid.", () => subtractMoney(amount, feeAmount))
        : "0.00";
      const platformAvailableAmount = normalizeSignedMoneyAmount(
        platformBalance.availableAmount,
        "Platform available amount",
      );
      const unavailableReasons: string[] = [];
      // Buyer-spend holds reserve balance the account applied at checkout but
      // that has not yet debited at capture; it must not be payable meanwhile,
      // or the same funds could be both withdrawn and spent.

      if (payoutReadinessStalenessIsOnlySetupBlocker(readiness)) {
        try {
          readiness = await refreshPayoutReadinessWhenStalenessIsOnlyBlocker(params.accountId, readiness, context);
        } catch {
          unavailableReasons.push("payout-setup-refresh-required");
        }
      }
      if (readiness.status !== "ready" || !readiness.provider_reference) {
        unavailableReasons.push("payout-setup-incomplete");
      }
      if (readiness.status === "ready" && payoutReadinessIsStale(readiness.updated_at)) {
        unavailableReasons.push("payout-setup-refresh-required");
      }
      if (readiness.missing_requirements.length > 0) {
        unavailableReasons.push("provider-requirements-open");
      }
      if (payoutDestinationCoolingWindowEndsAt(readiness, destinationFrictionPolicy)) {
        unavailableReasons.push("payout-destination-cooling-period");
      }
      if (compareMoney(payoutAvailableBalanceAmount, "0.00") <= 0) {
        unavailableReasons.push("no-available-wallet-balance");
      }
      if (
        wallet.negative_balance_status !== "in-good-standing" ||
        compareMoney(wallet.available_balance_amount, "0.00") < 0
      ) {
        unavailableReasons.push("negative-balance-active");
      }
      if (
        compareMoney(payoutAvailableBalanceAmount, "0.00") <= 0 &&
        compareMoney(wallet.pending_balance_amount, "0.00") > 0
      ) {
        unavailableReasons.push("payout-release-hold-active");
      }
      if (compareMoney(amount, payoutBoundsPolicy.minimumAmount) < 0) {
        unavailableReasons.push("amount-below-minimum");
      }
      if (compareMoney(amount, payoutBoundsPolicy.maximumAmount) > 0) {
        unavailableReasons.push("amount-above-maximum");
      }
      if (!amountExceedsFee) {
        unavailableReasons.push("payout-amount-below-fee");
      }
      if (compareMoney(payoutAvailableBalanceAmount, amount) < 0) {
        unavailableReasons.push("amount-exceeds-available-balance");
      }
      if (compareMoney(activeSupportHoldAmount, "0.00") > 0) {
        unavailableReasons.push("support-hold-active");
      }
      if (amountExceedsFee && compareMoney(platformAvailableAmount, netAmount) < 0) {
        unavailableReasons.push("platform-balance-insufficient");
      }
      if (riskSummary.failed_payout_count > 0) {
        unavailableReasons.push("recent-payout-failure");
      }
      if (riskSummary.stale_requested_payout_count > 0) {
        unavailableReasons.push("payout-reconciliation-required");
      }

      const uniqueReasons = [...new Set(unavailableReasons)];
      return {
        account_id: params.accountId,
        requested_amount: amount,
        fee_amount: feeAmount,
        net_amount: netAmount,
        monthly_active_fee_amount: monthlyActiveFeeAmount,
        is_first_payout_of_month: isFirstPayoutOfMonth,
        fee_policy_version: payoutFeePolicy.version,
        fee_lines: [
          { code: "payout-fee" as const, label: payoutFeePolicy.value.label, amount: recurringFeeAmount },
          ...(compareMoney(monthlyActiveFeeAmount, "0.00") > 0
            ? [
                {
                  code: "monthly-active-fee" as const,
                  label: "First payout of the month",
                  amount: monthlyActiveFeeAmount,
                },
              ]
            : []),
        ],
        currency_code: currencyCode,
        available_balance_amount: payoutAvailableBalanceAmount,
        platform_available_amount: platformAvailableAmount,
        estimated_wallet_balance_after:
          compareMoney(payoutAvailableBalanceAmount, amount) >= 0
            ? calculateCanonicalMoneyOrThrow("Payout available balance must be a valid signed decimal.", () =>
                subtractMoney(payoutAvailableBalanceAmount, amount),
              )
            : "0.00",
        can_request: uniqueReasons.length === 0,
        unavailable_reasons: uniqueReasons,
        unavailable_reason_details: moneyStatusDetails(uniqueReasons),
      };
    },
    async markPayoutInTransit(params, context) {
      await requireExistingPayout(deps.db, params.payoutId, params.accountId);
      const result = await commandHandler({
        streamId: `settlement.payout-${params.payoutId}`,
        command: {
          type: "MarkPayoutInTransit",
          providerTransferReference: null,
          providerPayoutReference: null,
          providerStatus: null,
          sentAt: params.sentAt ?? new Date().toISOString(),
        },
        context,
      });

      return {
        payoutId: params.payoutId,
        version: result.version,
      };
    },
    async completePayout(params, context) {
      await requireExistingPayout(deps.db, params.payoutId, params.accountId);
      const completedAt = params.completedAt ?? new Date().toISOString();
      const result = await commandHandler({
        streamId: `settlement.payout-${params.payoutId}`,
        command: {
          type: "CompletePayout",
          providerStatus: null,
          completedAt,
        },
        context,
      });

      return {
        payoutId: params.payoutId,
        version: result.version,
      };
    },
    failPayout: failPayoutAndReverseWallet,
  };

  return lifecycle;
}
