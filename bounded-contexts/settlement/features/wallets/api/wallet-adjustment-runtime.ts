import { createHash } from "node:crypto";
import { t } from "@chase-sets/localization";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";
import type { AccountId, LedgerEntryId, UserId, WalletAdjustmentId } from "@chase-sets/primitives/typed-ids";
import { deriveDisplayReferenceOrRaw } from "@chase-sets/primitives/display-reference";
import type { SettlementWalletRow } from "../read-model/queries";
import { readOperatorAccounts, type OperatorAccountsPort } from "./operator-accounts";
import type { WalletServices } from "./runtime";
import type { WalletAdjustmentRequestCommit } from "./wallet-adjustment-request-commit";
import {
  assertMayApproveWalletAdjustment,
  availableBalanceBeforePosting,
  decideWalletAdjustment,
  evolveWalletAdjustment,
  initialWalletAdjustmentState,
  WalletAdjustmentRefusal,
  type WalletAdjustmentControls,
  type WalletAdjustmentEvent,
  type WalletAdjustmentReasonCode,
  type WalletAdjustmentState,
} from "../domain/wallet-adjustment";
import { walletAdjustmentControlsPolicy } from "../domain/wallet-adjustment-controls-policy";
import {
  evaluateWalletAdjustmentLimits,
  walletAdjustmentLimitsPolicy,
  type WalletAdjustmentLimitsPolicyValue,
  type WalletAdjustmentLimitViolation,
} from "../domain/wallet-adjustment-limits-policy";
import {
  buildWalletAdjustmentPreview,
  computeWalletBalanceRevision,
  type WalletAdjustmentPreview,
} from "./wallet-adjustment-preview";
import {
  getWalletAdjustment,
  listIncompleteWalletAdjustments,
  listWalletAdjustments,
  type SettlementWalletAdjustmentRow,
} from "../read-model/wallet-adjustment-queries";
import {
  runWalletAdjustmentReconciliation,
  type WalletAdjustmentReconciliationReport,
  type WalletAdjustmentReconciliationThresholds,
} from "../read-model/wallet-adjustment-reconciliation";
import {
  normalizeCurrencyCode,
  normalizeLedgerEntryDirection,
  normalizeMoneyAmount,
  SettlementDomainError,
  type CurrencyCode,
  type LedgerEntryDirection,
} from "../../../support/runtime-support/common";
import {
  createNoopSettlementOperationsRecorder,
  type SettlementOperationsRecorder,
} from "../../../support/runtime-support/operations";

const MAX_CONCURRENCY_RETRIES = 5;

/**
 * Raised when an operator confirms a Wallet Adjustment against a balance
 * revision that no longer matches the authoritative wallet -- the balance moved
 * between preview and confirmation. The API surface maps this to a 409 so the
 * operator re-previews rather than posting against unseen state.
 */
export class StaleWalletBalanceError extends Error {
  public readonly code = "stale_balance_revision" as const;
  public constructor(
    public readonly expectedBalanceRevision: string,
    public readonly currentBalanceRevision: string,
  ) {
    super("Wallet balance changed since preview; re-preview before confirming this adjustment.");
    this.name = "StaleWalletBalanceError";
  }
}

/** Nothing was decided or changed, and the same command can be sent again later. The API answers 503. */
export class WalletAdjustmentUnavailableError extends Error {
  public constructor(
    public readonly code: "wallet_adjustments_halted" | "operator_accounts_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "WalletAdjustmentUnavailableError";
  }
}

/**
 * Raised when the `settlement.wallet-adjustment-limits` money-operations kill
 * switch is engaged (`haltNewActions: true`) and an operator attempts a new
 * request or approval decision. Reads, the reconciliation report, rejections
 * and posting an adjustment that is already approved stay available -- see
 * `wallet-adjustment-route.ts` for exactly which actions are gated.
 */
export class WalletAdjustmentHaltedError extends WalletAdjustmentUnavailableError {
  public constructor() {
    super(
      "wallet_adjustments_halted",
      "Wallet Adjustments are temporarily halted by the money-operations kill switch.",
    );
    this.name = "WalletAdjustmentHaltedError";
  }
}

/**
 * Raised when a proposed Wallet Adjustment would exceed a per-adjustment,
 * per-account-window, or per-operator-window limit from the
 * `settlement.wallet-adjustment-limits` policy. Carries every violated limit
 * (not just the first) so the operator sees the full picture in one round trip.
 */
export class WalletAdjustmentLimitExceededError extends Error {
  public readonly code = "wallet_adjustment_limit_exceeded" as const;
  public constructor(public readonly violations: readonly WalletAdjustmentLimitViolation[]) {
    super("Wallet Adjustment exceeds a configured limit.");
    this.name = "WalletAdjustmentLimitExceededError";
  }
}

function isConcurrencyConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "concurrency_conflict";
}

function adjustmentStreamId(adjustmentId: WalletAdjustmentId): string {
  return `settlement.wallet-adjustment-${adjustmentId}`;
}

function digest(prefix: "wad" | "led", value: string): string {
  const hex = createHash("sha256").update(value, "utf8").digest("hex").slice(0, 26);
  return `${prefix}_${hex}`;
}

/**
 * Deterministic, server-scoped adjustment identity. The target account is
 * folded into the hash so the same operator idempotency value used against two
 * different accounts can never collide onto one adjustment.
 */
export function deriveWalletAdjustmentId(idempotencyKey: string, targetAccountId: AccountId): WalletAdjustmentId {
  return parseTypedId(digest("wad", `${targetAccountId}:${idempotencyKey}`), "wad");
}

/** Deterministic ledger-entry identity for an adjustment's single posting. */
function deriveLedgerEntryId(adjustmentId: WalletAdjustmentId): LedgerEntryId {
  return parseTypedId(digest("led", `${adjustmentId}:ledger`), "led");
}

function ledgerDescription(reasonCode: WalletAdjustmentReasonCode, explanation: string | null): string {
  const base = `Wallet adjustment: ${reasonCode}`;
  return explanation ? `${base} -- ${explanation}` : base;
}

export type WalletAdjustmentSnapshot = SettlementWalletAdjustmentRow;

export type RequestWalletAdjustmentInput = Readonly<{
  idempotencyKey: string;
  targetAccountId: AccountId;
  direction: LedgerEntryDirection;
  amount: string;
  currencyCode?: CurrencyCode;
  reasonCode: WalletAdjustmentReasonCode;
  explanation?: string | null;
  evidenceReferences?: readonly string[];
  requestedBy: UserId;
  requestedAt?: string;
  selfBenefiting: boolean;
  reversalOfAdjustmentId?: WalletAdjustmentId | null;
  /** When present, the request is rejected unless the authoritative wallet still matches the previewed balance. */
  expectedBalanceRevision?: string | null;
}>;

export type PreviewWalletAdjustmentInput = Readonly<{
  targetAccountId: AccountId;
  direction: LedgerEntryDirection;
  amount: string;
  currencyCode?: CurrencyCode;
  reasonCode: WalletAdjustmentReasonCode;
  selfBenefiting: boolean;
  controls?: WalletAdjustmentControls;
}>;

export type ApproveWalletAdjustmentInput = Readonly<{
  adjustmentId: WalletAdjustmentId;
  /** The signed-in person who approves. */
  approvedBy: UserId;
  /** Whether the adjustment moves money on that person's own account. */
  approverBenefits: boolean;
  approvedAt?: string;
  controls?: WalletAdjustmentControls;
}>;

export type RejectWalletAdjustmentInput = Readonly<{
  adjustmentId: WalletAdjustmentId;
  rejectedBy: UserId;
  rejectedAt?: string;
  rejectionReason?: string | null;
}>;

export type ReverseWalletAdjustmentInput = Readonly<{
  adjustmentId: WalletAdjustmentId;
  /** The signed-in person who asks for the reversal. Others approve it. */
  requestedBy: UserId;
  selfBenefiting: boolean;
  explanation?: string | null;
}>;

export type WalletAdjustmentServices = Readonly<{
  deriveAdjustmentId: (idempotencyKey: string, targetAccountId: AccountId) => WalletAdjustmentId;
  /** Authoritative, projection-independent preview of a proposed adjustment's balance and governance consequence. */
  preview: (input: PreviewWalletAdjustmentInput) => Promise<WalletAdjustmentPreview>;
  /**
   * The currently-resolved `settlement.wallet-adjustment-controls` policy
   * (ADR 0020's thresholds and recent-auth window) -- the same resolution
   * `approve`/`reverse`/`preview` fall back to when a caller does not supply
   * an explicit `controls` override. Exposed so the API layer's recent-auth
   * ("step-up") gate checks the live policy window rather than a
   * second, possibly-drifted copy.
   */
  resolveControls: () => Promise<WalletAdjustmentControls>;
  /**
   * The currently-resolved `settlement.wallet-adjustment-limits` policy: the
   * money-operations kill switch and the per-adjustment/per-account/per-operator
   * volume ceilings. Exposed for the same reason as `resolveControls` -- the API
   * layer's kill-switch gate checks the live policy, not a second copy.
   */
  resolveLimits: () => Promise<WalletAdjustmentLimitsPolicyValue>;
  /** The target account's authoritative wallet summary for the operator adjustment surface. */
  getAccountSummary: (accountId: string) => Promise<SettlementWalletRow>;
  request: (input: RequestWalletAdjustmentInput, context: EventStoreContext) => Promise<WalletAdjustmentSnapshot>;
  /**
   * Records the caller's own approval. If it is the last one the adjustment needs, the approval, the
   * wallet entry and the posting are stored together, and so is the reversal of the adjustment it
   * corrects. Otherwise the adjustment stays `requested`, names its first approver and moves no money.
   */
  approve: (input: ApproveWalletAdjustmentInput, context: EventStoreContext) => Promise<WalletAdjustmentSnapshot>;
  reject: (input: RejectWalletAdjustmentInput, context: EventStoreContext) => Promise<WalletAdjustmentSnapshot>;
  /**
   * Requests the opposite adjustment that reverses a posted one. It is approved like any other
   * request; the original becomes `reversed` when it posts. Asking again returns the open request.
   */
  reverse: (
    input: ReverseWalletAdjustmentInput,
    context: EventStoreContext,
  ) => Promise<Readonly<{ original: WalletAdjustmentSnapshot; reversal: WalletAdjustmentSnapshot }>>;
  getAdjustment: (adjustmentId: string) => Promise<SettlementWalletAdjustmentRow | null>;
  listAdjustments: (
    params?: Readonly<{
      targetAccountId?: string;
      status?: SettlementWalletAdjustmentRow["status"];
      limit?: number;
      offset?: number;
    }>,
  ) => Promise<{ items: SettlementWalletAdjustmentRow[]; total: number }>;
  listIncompleteAdjustments: (params?: Readonly<{ limit?: number }>) => Promise<SettlementWalletAdjustmentRow[]>;
  /** Bounded, paginated, idempotent reconciliation scan -- see `wallet-adjustment-reconciliation.ts`. */
  runReconciliation: (
    params?: Readonly<{ limit?: number; offset?: number; thresholds?: WalletAdjustmentReconciliationThresholds }>,
  ) => Promise<WalletAdjustmentReconciliationReport>;
}>;

type WalletAdjustmentRuntimeDeps = Readonly<{
  eventStore: EventStore;
  db: PgQueryable;
  wallets: WalletServices;
  policies: Pick<PolicyRuntime, "resolvePolicy">;
  commitRequest: WalletAdjustmentRequestCommit;
  /** Identity's accounts of a person, so that no one adjusts a wallet of their own. Unbound, nothing is requested or decided. */
  operatorAccounts?: OperatorAccountsPort;
  operationsRecorder?: Pick<SettlementOperationsRecorder, "record">;
}>;

/** Command-owned snapshot so immediate UI does not depend on projection convergence. */
function snapshotFromState(state: WalletAdjustmentState): WalletAdjustmentSnapshot {
  if (state.adjustmentId === null || state.status === null) {
    throw new SettlementDomainError("Wallet Adjustment does not exist.");
  }
  return {
    adjustment_id: state.adjustmentId,
    status: state.status,
    target_account_id: state.targetAccountId as AccountId,
    // Deterministic from the adjustment id alone -- safe to compute on the
    // command-owned snapshot without the projection's collision-retry dance,
    // which only matters for the database's persisted uniqueness guarantee.
    display_reference: deriveDisplayReferenceOrRaw(state.adjustmentId),
    direction: state.direction as LedgerEntryDirection,
    amount: state.amount as string,
    currency_code: state.currencyCode as CurrencyCode,
    reason_code: state.reasonCode as WalletAdjustmentReasonCode,
    explanation: state.explanation,
    evidence_references: state.evidenceReferences,
    reversal_of_adjustment_id: state.reversalOfAdjustmentId,
    reversed_by_adjustment_id: state.reversedByAdjustmentId,
    requested_by: state.requestedBy as UserId,
    requested_at: state.requestedAt as string,
    self_benefiting: state.selfBenefiting,
    approved_by: state.approvedBy,
    approved_at: state.approvedAt,
    elevation_required: state.elevationRequired,
    elevation_reasons: state.elevationReasons,
    elevation_approved_by: state.elevationApprovedBy,
    creates_or_increases_negative_balance: state.createsOrIncreasesNegativeBalance,
    reversal_after_funds_settled: state.reversalAfterFundsSettled,
    high_value_credit_threshold_amount: state.controls?.highValueCreditThresholdAmount ?? null,
    high_value_debit_threshold_amount: state.controls?.highValueDebitThresholdAmount ?? null,
    recent_auth_max_age_minutes: state.controls?.recentAuthMaxAgeMinutes ?? null,
    rejected_by: state.rejectedBy,
    rejected_at: state.rejectedAt,
    rejection_reason: state.rejectionReason,
    posted_ledger_entry_id: state.postedLedgerEntryId,
    posted_at: state.postedAt,
    available_balance_before: state.availableBalanceBefore,
    available_balance_after: state.availableBalanceAfter,
    reversed_at: state.reversedAt,
    updated_at: state.updatedAt as string,
  };
}

export function createWalletAdjustmentRuntime(deps: WalletAdjustmentRuntimeDeps): WalletAdjustmentServices {
  const operationsRecorder = deps.operationsRecorder ?? createNoopSettlementOperationsRecorder();
  const codec = createPassthroughDomainEventCodec<WalletAdjustmentEvent>();
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec,
    initialState: () => initialWalletAdjustmentState,
    evolve: evolveWalletAdjustment,
    decide: decideWalletAdjustment,
  });

  async function loadState(adjustmentId: WalletAdjustmentId): Promise<WalletAdjustmentState> {
    const loaded = await repository.load(adjustmentStreamId(adjustmentId));
    return loaded.state;
  }

  /**
   * Resolves the live `settlement.wallet-adjustment-controls` policy through
   * the ratified platform-policy machinery -- falling back to the ADR's
   * compiled conservative default only when no operator has revised the
   * policy document, exactly like `settlementClearancePolicy`. Every caller
   * below that does not receive an explicit `controls` override resolves
   * through here, so a policy revision applies uniformly.
   */
  async function resolveControls(): Promise<WalletAdjustmentControls> {
    const resolved = await deps.policies.resolvePolicy(walletAdjustmentControlsPolicy);
    return resolved.value;
  }

  /**
   * Resolves the live `settlement.wallet-adjustment-limits` policy: the
   * money-operations kill switch and the volume ceilings. Same resolution
   * pattern as `resolveControls` -- callers never keep a second, possibly
   * stale copy of the thresholds.
   */
  async function resolveLimits(): Promise<WalletAdjustmentLimitsPolicyValue> {
    const resolved = await deps.policies.resolvePolicy(walletAdjustmentLimitsPolicy);
    return resolved.value;
  }

  function windowStartIso(windowHours: number, nowIso = new Date().toISOString()): string {
    return new Date(Date.parse(nowIso) - windowHours * 60 * 60 * 1000).toISOString();
  }

  /** Structured metric/log signal for one Wallet Adjustment lifecycle transition -- see `operations.ts`. */
  function recordSignal(
    kind:
      | "wallet-adjustment-requested"
      | "wallet-adjustment-first-approval-recorded"
      | "wallet-adjustment-approved"
      | "wallet-adjustment-rejected"
      | "wallet-adjustment-posted"
      | "wallet-adjustment-reversed"
      | "wallet-adjustment-concurrency-conflict"
      | "wallet-adjustment-idempotent-retry"
      | "wallet-adjustment-negative-balance-effect"
      | "wallet-adjustment-halted"
      | "wallet-adjustment-limit-exceeded",
    fields: Readonly<{
      accountId?: string;
      reason?: string | null;
      safeCategory?: string | null;
    }> = {},
  ): void {
    void operationsRecorder.record({
      kind,
      accountId: fields.accountId,
      safeCategory: fields.safeCategory ?? undefined,
      reason: fields.reason ?? null,
      occurredAt: new Date().toISOString(),
    });
  }

  /** Stores one decision and answers whether it was stored; false means a stream it was decided on has changed. */
  async function stored(decision: string, append: () => Promise<readonly StoredEvent[]>): Promise<boolean> {
    try {
      recordCommittedEvents(await append(), "settlement");
      return true;
    } catch (error) {
      if (!isConcurrencyConflict(error)) {
        throw error;
      }
      recordSignal("wallet-adjustment-concurrency-conflict", { safeCategory: decision });
      return false;
    }
  }

  async function appendTogether(appends: readonly AppendToStreamInput[]): Promise<readonly StoredEvent[]> {
    if (!deps.eventStore.appendToStreams) {
      throw new SettlementDomainError("Wallet Adjustments need an event store that commits several streams together.");
    }
    return (await deps.eventStore.appendToStreams(appends)).flatMap((result) => result.storedEvents);
  }

  function notSerialized(): SettlementDomainError {
    return new SettlementDomainError(
      "Wallet Adjustment command could not be serialized after repeated concurrent writes.",
    );
  }

  async function runCommand(
    adjustmentId: WalletAdjustmentId,
    command: Parameters<typeof decideWalletAdjustment>[1],
    context: EventStoreContext,
  ): Promise<WalletAdjustmentState> {
    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
      try {
        const result = await commandHandler({
          streamId: adjustmentStreamId(adjustmentId),
          command,
          context,
        });
        return result.state;
      } catch (error) {
        if (!isConcurrencyConflict(error)) {
          throw error;
        }
        recordSignal("wallet-adjustment-concurrency-conflict", { safeCategory: command.type });
      }
    }
    throw notSerialized();
  }

  async function requireNotHalted(
    action: "request" | "approve",
    accountId: AccountId,
  ): Promise<WalletAdjustmentLimitsPolicyValue> {
    const limits = await resolveLimits();
    if (limits.haltNewActions) {
      recordSignal("wallet-adjustment-halted", { accountId, safeCategory: action });
      throw new WalletAdjustmentHaltedError();
    }
    return limits;
  }

  /** Whether the person belongs to the account, whichever one they are signed in to. */
  async function isOwnAccount(userId: UserId, accountId: AccountId): Promise<boolean> {
    const accounts = await readOperatorAccounts(deps.operatorAccounts, userId);
    if (!accounts) {
      throw new WalletAdjustmentUnavailableError(
        "operator_accounts_unavailable",
        t("settlement.features.wallets.api.operator.accounts.unread"),
      );
    }
    return accounts.includes(accountId);
  }

  async function request(
    input: RequestWalletAdjustmentInput,
    context: EventStoreContext,
  ): Promise<WalletAdjustmentSnapshot> {
    const { targetAccountId, requestedBy } = input;
    const adjustmentId = deriveWalletAdjustmentId(input.idempotencyKey, targetAccountId);
    const streamId = adjustmentStreamId(adjustmentId);

    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
      const existing = await loadState(adjustmentId);
      if (existing.status !== null) {
        // A repeat of a recorded request is exempt from the kill switch, the
        // limits, and the balance-revision check: it creates no new exposure,
        // so it stays available while new requests are halted or a window
        // limit has since been reached by other activity.
        recordSignal("wallet-adjustment-idempotent-retry", {
          accountId: targetAccountId,
          safeCategory: input.reasonCode,
        });
        return snapshotFromState(existing);
      }

      const limits = await requireNotHalted("request", targetAccountId);
      if (input.selfBenefiting || (await isOwnAccount(requestedBy, targetAccountId))) {
        throw new WalletAdjustmentRefusal(
          "self_benefiting_blocked",
          "You can't request a Wallet Adjustment on your own account.",
        );
      }
      // Confirm the operator is acting on the balance they previewed.
      if (input.expectedBalanceRevision) {
        const currentRevision = computeWalletBalanceRevision(await deps.wallets.loadWalletState(targetAccountId));
        if (currentRevision !== input.expectedBalanceRevision) {
          throw new StaleWalletBalanceError(input.expectedBalanceRevision, currentRevision);
        }
      }
      const requestedAt = input.requestedAt ?? new Date().toISOString();
      const events = decideWalletAdjustment(existing, {
        type: "RequestWalletAdjustment",
        adjustmentId,
        targetAccountId,
        direction: normalizeLedgerEntryDirection(input.direction),
        amount: input.amount,
        currencyCode: normalizeCurrencyCode(input.currencyCode ?? "usd"),
        reasonCode: input.reasonCode,
        explanation: input.explanation ?? null,
        evidenceReferences: input.evidenceReferences ?? [],
        requestedBy,
        requestedAt,
        selfBenefiting: false,
        reversalOfAdjustmentId: input.reversalOfAdjustmentId ?? null,
      });
      const commit = () =>
        deps.commitRequest({
          targetAccountId,
          requestedBy,
          windowStart: windowStartIso(limits.windowHours),
          append: { streamId, expectedVersion: 0, context, events: events.map(codec.encode) },
          checkLimits: (activity) => {
            const violations = evaluateWalletAdjustmentLimits(limits, { amount: input.amount, ...activity });
            if (violations.length > 0) {
              throw new WalletAdjustmentLimitExceededError(violations);
            }
          },
        });
      try {
        if (await stored("RequestWalletAdjustment", commit)) {
          recordSignal("wallet-adjustment-requested", { accountId: targetAccountId, safeCategory: input.reasonCode });
          return snapshotFromState(events.reduce(evolveWalletAdjustment, existing));
        }
      } catch (error) {
        if (!(error instanceof WalletAdjustmentLimitExceededError)) {
          throw error;
        }
        // The same request sent twice at once: the first one was stored, and used up the limit.
        if ((await loadState(adjustmentId)).status === null) {
          recordSignal("wallet-adjustment-limit-exceeded", {
            accountId: targetAccountId,
            safeCategory: error.violations[0]?.code ?? "unknown",
          });
          throw error;
        }
      }
    }
    throw notSerialized();
  }

  /** The part of a reversal's posting that marks the adjustment it corrects. */
  async function planReversedOriginal(
    reversal: WalletAdjustmentState,
    reversedAt: string,
    context: EventStoreContext,
  ): Promise<readonly AppendToStreamInput[]> {
    const originalId = reversal.reversalOfAdjustmentId;
    if (originalId === null) {
      return [];
    }
    const reversalAdjustmentId = reversal.adjustmentId as WalletAdjustmentId;
    const streamId = adjustmentStreamId(originalId);
    const { state, version } = await repository.load(streamId);
    if (state.reversedByAdjustmentId !== null && state.reversedByAdjustmentId !== reversalAdjustmentId) {
      throw new SettlementDomainError("This Wallet Adjustment has already been reversed.");
    }
    const events = decideWalletAdjustment(state, {
      type: "ReverseWalletAdjustment",
      reversalAdjustmentId,
      reversedBy: reversal.requestedBy as UserId,
      reversedAt,
    });
    return events.length === 0
      ? []
      : [{ streamId, expectedVersion: version, context, events: events.map(codec.encode) }];
  }

  async function approve(
    input: ApproveWalletAdjustmentInput,
    context: EventStoreContext,
  ): Promise<WalletAdjustmentSnapshot> {
    const { adjustmentId, approvedBy } = input;
    const streamId = adjustmentStreamId(adjustmentId);

    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
      const { state: current, version } = await repository.load(streamId);
      if (current.status === null) {
        throw new SettlementDomainError("Wallet Adjustment does not exist.");
      }
      const accountId = current.targetAccountId as AccountId;
      if (current.status === "posted" || current.status === "reversed") {
        recordSignal("wallet-adjustment-idempotent-retry", { accountId });
        return snapshotFromState(current);
      }
      // Only an approval still to be given is gated by the kill switch. An
      // earlier release could leave an adjustment approved and not posted; any
      // person who may approve it can finish that posting, halted or not.
      const approving = current.status !== "approved";
      if (approving) await requireNotHalted("approve", accountId);
      const approverBenefits = input.approverBenefits || (await isOwnAccount(approvedBy, accountId));
      if (!approving) {
        assertMayApproveWalletAdjustment(current, approvedBy, approverBenefits);
      }

      const at = input.approvedAt ?? new Date().toISOString();
      const direction = current.direction as LedgerEntryDirection;
      const amount = current.amount as string;
      const ledgerEntryId = deriveLedgerEntryId(adjustmentId);
      // The approval is decided on the same version of the wallet that the entry is stored on.
      const entry = await deps.wallets.planAdjustmentEntry(
        {
          accountId,
          ledgerEntryId,
          direction,
          amount,
          currencyCode: current.currencyCode as CurrencyCode,
          description: ledgerDescription(current.reasonCode as WalletAdjustmentReasonCode, current.explanation),
          postedAt: at,
          allowNegativeBalance: approving || current.createsOrIncreasesNegativeBalance,
        },
        context,
      );
      const approvals = approving
        ? decideWalletAdjustment(current, {
            type: "ApproveWalletAdjustment",
            approvedBy,
            approvedAt: at,
            controls: input.controls ?? (await resolveControls()),
            createsOrIncreasesNegativeBalance: entry.createsOrIncreasesNegativeBalance,
            reversalAfterFundsSettled: current.reversalOfAdjustmentId !== null,
            approverBenefits,
          })
        : [];
      const approved = approvals.reduce(evolveWalletAdjustment, current);

      if (approved.status !== "approved") {
        // One approval is still missing, so nothing but this one is stored.
        if (approvals.length === 0) {
          recordSignal("wallet-adjustment-idempotent-retry", { accountId });
          return snapshotFromState(current);
        }
        const events = approvals.map(codec.encode);
        const append = () => deps.eventStore.appendToStream({ streamId, expectedVersion: version, context, events });
        if (await stored("ApproveWalletAdjustment", append)) {
          recordSignal("wallet-adjustment-first-approval-recorded", { accountId });
          return snapshotFromState(approved);
        }
        continue;
      }

      const postings = decideWalletAdjustment(approved, {
        type: "PostWalletAdjustment",
        ledgerEntryId,
        postedAt: at,
        availableBalanceBefore: availableBalanceBeforePosting(entry.availableBalanceAfter, direction, amount),
        availableBalanceAfter: entry.availableBalanceAfter,
      });
      const reversedOriginal = await planReversedOriginal(approved, at, context);
      const events = [...approvals, ...postings].map(codec.encode);
      // The original comes last: its notice reads the reversal's posting from the page.
      const appends = [entry.append, { streamId, expectedVersion: version, context, events }, ...reversedOriginal];
      if (await stored("ApproveWalletAdjustment", () => appendTogether(appends))) {
        if (approving) {
          recordSignal("wallet-adjustment-approved", { accountId });
          if (approved.createsOrIncreasesNegativeBalance) {
            recordSignal("wallet-adjustment-negative-balance-effect", { accountId });
          }
        }
        recordSignal("wallet-adjustment-posted", { accountId });
        if (reversedOriginal.length > 0) {
          recordSignal("wallet-adjustment-reversed", { accountId });
        }
        return snapshotFromState(postings.reduce(evolveWalletAdjustment, approved));
      }
    }
    throw notSerialized();
  }

  async function reject(
    input: RejectWalletAdjustmentInput,
    context: EventStoreContext,
  ): Promise<WalletAdjustmentSnapshot> {
    // Rejection is never gated by the kill switch: it is safe recovery (it
    // halts a bad request rather than moving money) and must stay available
    // exactly when the kill switch is most likely to be engaged.
    const current = await loadState(input.adjustmentId);
    // The requester is left to the lifecycle, which has its own answer for them.
    if (
      current.status === "requested" &&
      input.rejectedBy !== current.requestedBy &&
      (await isOwnAccount(input.rejectedBy, current.targetAccountId as AccountId))
    ) {
      throw new WalletAdjustmentRefusal(
        "approver_account_blocked",
        "You can't reject a Wallet Adjustment on your own account.",
      );
    }
    const state = await runCommand(
      input.adjustmentId,
      {
        type: "RejectWalletAdjustment",
        rejectedBy: input.rejectedBy,
        rejectedAt: input.rejectedAt ?? new Date().toISOString(),
        rejectionReason: input.rejectionReason ?? null,
      },
      context,
    );
    recordSignal("wallet-adjustment-rejected", { accountId: current.targetAccountId ?? undefined });
    return snapshotFromState(state);
  }

  async function reverse(
    input: ReverseWalletAdjustmentInput,
    context: EventStoreContext,
  ): Promise<Readonly<{ original: WalletAdjustmentSnapshot; reversal: WalletAdjustmentSnapshot }>> {
    const { adjustmentId, requestedBy } = input;
    const original = await loadState(adjustmentId);
    if (original.status === "reversed") {
      const reversal = await loadState(original.reversedByAdjustmentId as WalletAdjustmentId);
      recordSignal("wallet-adjustment-idempotent-retry", { accountId: original.targetAccountId as AccountId });
      return { original: snapshotFromState(original), reversal: snapshotFromState(reversal) };
    }
    if (original.status !== "posted") {
      throw new SettlementDomainError("Only a posted Wallet Adjustment can be reversed.");
    }
    const targetAccountId = original.targetAccountId as AccountId;
    if (input.selfBenefiting || (await isOwnAccount(requestedBy, targetAccountId))) {
      throw new WalletAdjustmentRefusal(
        "self_benefiting_blocked",
        "You can't ask to reverse a Wallet Adjustment on your own account.",
      );
    }

    // A rejected reversal is final, so asking again after one starts the next.
    for (let ask = 1; ; ask += 1) {
      const idempotencyKey = `${adjustmentId}:reversal${ask === 1 ? "" : `:${ask}`}`;
      const existing = await loadState(deriveWalletAdjustmentId(idempotencyKey, targetAccountId));
      if (existing.status === "rejected") {
        continue;
      }
      if (existing.status === "posted") {
        // An earlier release could stop between posting a reversal and marking the original.
        const reversed = await runCommand(
          adjustmentId,
          {
            type: "ReverseWalletAdjustment",
            reversalAdjustmentId: existing.adjustmentId as WalletAdjustmentId,
            reversedBy: existing.requestedBy as UserId,
            reversedAt: new Date().toISOString(),
          },
          context,
        );
        recordSignal("wallet-adjustment-reversed", { accountId: targetAccountId });
        return { original: snapshotFromState(reversed), reversal: snapshotFromState(existing) };
      }
      const reversal = await request(
        {
          idempotencyKey,
          targetAccountId,
          direction: original.direction === "credit" ? "debit" : "credit",
          amount: original.amount as string,
          currencyCode: original.currencyCode as CurrencyCode,
          reasonCode: original.reasonCode as WalletAdjustmentReasonCode,
          explanation: input.explanation ?? `Reversal of ${adjustmentId}`,
          requestedBy,
          selfBenefiting: false,
          reversalOfAdjustmentId: adjustmentId,
        },
        context,
      );
      return { original: snapshotFromState(original), reversal };
    }
  }

  async function preview(input: PreviewWalletAdjustmentInput): Promise<WalletAdjustmentPreview> {
    const wallet = await deps.wallets.loadWalletState(input.targetAccountId);
    const controls = input.controls ?? (await resolveControls());
    return buildWalletAdjustmentPreview(wallet, {
      direction: normalizeLedgerEntryDirection(input.direction),
      amount: normalizeMoneyAmount(input.amount, { fieldName: "Wallet Adjustment amount" }),
      currencyCode: normalizeCurrencyCode(input.currencyCode ?? "usd"),
      reasonCode: input.reasonCode,
      selfBenefiting: input.selfBenefiting,
      // A first-class adjustment (not a reversal) never carries the
      // reversal-after-settlement elevation reason.
      reversalAfterFundsSettled: false,
      controls,
    });
  }

  return {
    deriveAdjustmentId: deriveWalletAdjustmentId,
    preview,
    resolveControls,
    resolveLimits,
    getAccountSummary: (accountId) => deps.wallets.getWallet(accountId),
    request,
    approve,
    reject,
    reverse,
    getAdjustment: (adjustmentId) => getWalletAdjustment(deps.db, adjustmentId),
    listAdjustments: (params = {}) => listWalletAdjustments(deps.db, params),
    listIncompleteAdjustments: (params = {}) => listIncompleteWalletAdjustments(deps.db, params),
    runReconciliation: (params = {}) => runWalletAdjustmentReconciliation(deps.db, params),
  };
}
