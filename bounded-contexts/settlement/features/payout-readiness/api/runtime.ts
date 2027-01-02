import { createHash } from "node:crypto";
import { resolveRecentAuthenticationStatus } from "@chase-sets/auth-context";
import { links } from "../../../support/runtime-support/link-intents";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext, GlobalPosition } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { isProviderFailure } from "@chase-sets/platform-runtime/provider-failure";
import { createId, type AccountId } from "@chase-sets/primitives/typed-ids";
import {
  normalizeCurrencyCode,
  normalizeOptionalText,
  normalizePayoutReadinessStatus,
  SettlementDomainError,
  type PayoutReadinessStatus,
} from "../../../support/runtime-support/common";
import {
  classifySettlementProviderError,
  createNoopSettlementOperationsRecorder,
  type SettlementOperationsRecorder,
} from "../../../support/runtime-support/operations";
import {
  ProviderAccountOwnerError,
  type MoneyMovementGateway,
  type ProviderPayoutReadiness,
} from "@chase-sets/money-movement";
import type {
  EmailNotificationChannel,
  EnqueueNotificationInput,
  NotificationChannel,
} from "@chase-sets/outbound-messaging";
import {
  decidePayoutReadiness,
  evolvePayoutReadiness,
  initialPayoutReadinessState,
  type PayoutReadinessCommand,
  type PayoutReadinessEvent,
  type PayoutReadinessState,
} from "../domain/domain";
import { samePayoutDestination } from "../domain/payout-destination";
import { buildPayoutReadinessProjectionHandlers } from "../read-model/projection";
import {
  getPayoutReadiness,
  getPayoutReadinessByProviderReference,
  type SettlementPayoutReadinessRow,
} from "../read-model/queries";
import { buildPayoutSetupProgress, type PayoutSetupProgress } from "../domain/setup-progress";
import { isConcurrencyConflict, payoutReconciliationErrorCode } from "../../payouts/api/payout-primitives";
import type { PayoutDestinationFrictionPolicy } from "../../payouts/api/runtime";
import type { PayoutReadinessCommit } from "./readiness-commit";

const MAX_RECORD_ATTEMPTS = 5;

/**
 * The provider holds one set of keys for the whole platform, so a key a caller chose is never sent as it is.
 * The account keeps sellers apart, and the digest stays within the provider's 255 characters.
 */
function hostedSetupKey(accountId: AccountId, callerKey: string) {
  const digest = createHash("sha256").update(callerKey).digest("hex");
  return `settlement:payout-account:${accountId}:hosted-setup:${digest}`;
}

type PayoutReadinessRuntimeDeps = Readonly<{
  evidenceWindowCorrelation?: import("@chase-sets/evidence-window-provider-write").ProviderWriteCorrelation;
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
  moneyMovementGateway: MoneyMovementGateway;
  operationsRecorder?: SettlementOperationsRecorder;
  commit: PayoutReadinessCommit;
  payoutDestinationFrictionPolicy?: Partial<PayoutDestinationFrictionPolicy>;
}>;

async function governedSessionSlot<T extends 1 | 2 | 3>(deps: PayoutReadinessRuntimeDeps, slot: T) {
  const window = await deps.evidenceWindowCorrelation?.currentOpenWindow();
  return window ? { evidenceWindow: window, evidenceWindowSlot: slot } : {};
}

/**
 * The machine-coded refusals `createPayoutAccountManagementSession` can return
 * before it reaches the money-movement provider. They are deliberately
 * separate outcomes:
 *
 * - `step_up_required` -- the acting session is authenticated but did not
 *   authenticate recently enough for this money surface. The client's remedy
 *   is re-authentication and a retry; the account is otherwise in good order.
 * - `missing_provider_account` -- a provider-authority failure: Settlement has
 *   no provider account to manage yet. Re-authenticating changes nothing, so a
 *   client must never offer step-up for it.
 *
 * Callers read `PayoutAccountManagementError.code`; no caller may re-derive an
 * outcome by matching on the human-readable message.
 */
export const PAYOUT_ACCOUNT_MANAGEMENT_ERROR_CODES = ["step_up_required", "missing_provider_account"] as const;

export type PayoutAccountManagementErrorCode = (typeof PAYOUT_ACCOUNT_MANAGEMENT_ERROR_CODES)[number];

export class PayoutAccountManagementError extends SettlementDomainError {
  public readonly code: PayoutAccountManagementErrorCode;

  public constructor(code: PayoutAccountManagementErrorCode, message: string) {
    super(message);
    this.name = "PayoutAccountManagementError";
    this.code = code;
  }
}

/** Payout setup could not be read or recorded just now, which says nothing about the seller's setup itself. */
export class PayoutSetupUnavailableError extends SettlementDomainError {
  public constructor() {
    super("Payout setup isn't available right now. Try again later, and contact support if it keeps happening.");
    this.name = "PayoutSetupUnavailableError";
  }
}

export type PayoutReadinessServices = Readonly<{
  commandHandler: CommandHandler<PayoutReadinessCommand, PayoutReadinessState, PayoutReadinessEvent>;
  getPayoutReadiness: (accountId: string) => Promise<SettlementPayoutReadinessRow>;
  getPayoutSetupProgress: (accountId: string) => Promise<PayoutSetupProgress>;
  createPayoutSetupSession: (
    params: Readonly<{
      accountId: AccountId;
      contactEmail?: string | null;
    }>,
    context: EventStoreContext,
  ) => Promise<{
    clientSecret: string;
    providerReference: string;
    expiresAt: string | null;
    components: readonly ["payout-setup"];
    readiness: SettlementPayoutReadinessRow;
  }>;
  createHostedPayoutSetupLink: (
    params: Readonly<{
      accountId: AccountId;
      contactEmail?: string | null;
      returnUrl: string;
      refreshUrl: string;
      idempotencyKey: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{
    accountId: string;
    providerReference: string;
    url: string;
    expiresAt: string | null;
    readiness: SettlementPayoutReadinessRow;
  }>;
  createPayoutAccountManagementSession: (
    params: Readonly<{
      accountId: AccountId;
      /**
       * Auth's moment-of-authentication fact for the acting session
       * (`ResolvedActor.authenticatedAt`). Absent or unparsable fails closed as
       * `step_up_required` -- an unknown moment is never treated as recent.
       * This is the whole security input: the acting user is already attributed
       * through the audit context, and no caller-supplied credential is read.
       */
      authenticatedAt?: string | null;
    }>,
    context: EventStoreContext,
  ) => Promise<{
    clientSecret: string;
    providerReference: string;
    expiresAt: string | null;
    components: readonly ["payout-account-management"];
  }>;
  createPayoutNotificationBannerSession: (params: Readonly<{ accountId: AccountId }>) => Promise<{
    clientSecret: string;
    providerReference: string;
    expiresAt: string | null;
    components: readonly ["notification-banner"];
  }>;
  refreshProviderReadiness: (
    params: Readonly<{ accountId: AccountId; contactEmail?: string | null; providerReference?: string | null }>,
    context: EventStoreContext,
  ) => Promise<SettlementPayoutReadinessRow>;
  recordProviderReadinessFromWebhook: (
    params: Readonly<{
      providerReference: string;
      /** The account the provider names as the owner, if it names one. */
      ownerAccountId: string | null | undefined;
    }>,
    context: EventStoreContext,
  ) => Promise<{ accountId: AccountId; version: number } | "refused" | null>;
  projectors: readonly ProjectionHandlerSet[];
}>;

function readinessStatus(readiness: ProviderPayoutReadiness): PayoutReadinessStatus {
  const blockingRequirements = Array.isArray(readiness.blockingRequirements) ? readiness.blockingRequirements : null;
  if (
    readiness.onboardingStatus === "complete" &&
    readiness.transferCapabilityStatus === "active" &&
    readiness.payoutCapabilityStatus === "active" &&
    readiness.payoutDestinationStatus === "ready" &&
    blockingRequirements?.length === 0 &&
    !normalizeOptionalText(readiness.disabledReason)
  ) {
    return "ready";
  }

  if (readiness.transferCapabilityStatus === "inactive" || readiness.payoutCapabilityStatus === "inactive") {
    return "restricted";
  }

  return "pending";
}

function providerReferenceRefreshError(message: string) {
  const error = new SettlementDomainError(message) as SettlementDomainError & {
    code: string;
    statusCode: number;
  };
  error.code = "provider_reference_mismatch";
  error.statusCode = 409;
  return error;
}

function canonicalProviderReference(
  readiness: ProviderPayoutReadiness,
  expectedProviderReference?: string | null,
): string {
  const providerReference = normalizeOptionalText(readiness.providerReference);
  if (!providerReference) {
    throw providerReferenceRefreshError("Payout setup provider account could not be refreshed. Please retry setup.");
  }

  const expected = normalizeOptionalText(expectedProviderReference);
  if (expected && providerReference !== expected) {
    throw providerReferenceRefreshError("Payout setup changed while refreshing. Please restart payout setup.");
  }

  return providerReference;
}

/**
 * A provider account is recorded only for the account it was created for. One that names no owner stays with the
 * account that already has it on record, and can't be recorded for the first time.
 */
function requireProviderAccountOwner(
  accountId: string,
  readiness: ProviderPayoutReadiness,
  recordedProviderReference: string | null,
) {
  const owner = normalizeOptionalText(readiness.ownerAccountId);
  if (owner ? owner !== accountId : readiness.providerReference !== recordedProviderReference) {
    throw new ProviderAccountOwnerError();
  }
}

function readinessWithProviderReference(
  readiness: ProviderPayoutReadiness,
  providerReference: string,
): ProviderPayoutReadiness {
  return {
    ...readiness,
    providerReference,
  };
}

function payoutReadinessRowFromProviderReadiness(
  accountId: AccountId,
  readiness: ProviderPayoutReadiness,
  updatedAt: string,
  payoutDestinationChangedAt: string | null = null,
): SettlementPayoutReadinessRow {
  return {
    account_id: accountId,
    status: readinessStatus(readiness),
    missing_requirements: readiness.blockingRequirements,
    advisory_requirements: readiness.advisoryRequirements,
    disabled_reason: readiness.disabledReason,
    requirements_deadline: readiness.requirementsDeadline,
    provider_reference: readiness.providerReference,
    contact_email: readiness.contactEmail ?? null,
    onboarding_status: readiness.onboardingStatus,
    transfer_capability_status: readiness.transferCapabilityStatus,
    payout_capability_status: readiness.payoutCapabilityStatus,
    payout_destination_status: readiness.payoutDestinationStatus,
    payout_destination_fingerprint: readiness.payoutDestinationFingerprint ?? null,
    payout_destination_changed_at: payoutDestinationChangedAt,
    payout_account_dashboard: readiness.payoutAccountDashboard,
    losses_collector: readiness.lossesCollector,
    fees_collector: readiness.feesCollector,
    requirements_collector: readiness.requirementsCollector,
    updated_at: updatedAt,
  };
}

export function createPayoutReadinessRuntime(deps: PayoutReadinessRuntimeDeps): PayoutReadinessServices {
  const operationsRecorder = deps.operationsRecorder ?? createNoopSettlementOperationsRecorder();
  const frictionPolicy = {
    enabled: true,
    coolingPeriodMs: 24 * 60 * 60 * 1000,
    requireStepUpForAccountManagement: true,
    accountManagementRecentAuthMaxAgeMinutes: 15,
    ...deps.payoutDestinationFrictionPolicy,
  };
  const codec = createPassthroughDomainEventCodec<PayoutReadinessEvent>();
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec,
    initialState: () => initialPayoutReadinessState,
    evolve: evolvePayoutReadiness,
    decide: decidePayoutReadiness,
  });

  async function recordOperation(
    event: Omit<Parameters<SettlementOperationsRecorder["record"]>[0], "occurredAt"> &
      Partial<Pick<Parameters<SettlementOperationsRecorder["record"]>[0], "occurredAt">>,
  ) {
    await operationsRecorder.record({
      ...event,
      providerName: event.providerName ?? deps.moneyMovementGateway.providerName,
      occurredAt: event.occurredAt ?? new Date().toISOString(),
    });
  }

  /**
   * What this account itself has on record: its page, or its own events while the page has no provider account yet.
   * This is the only place a provider reference comes from; one in a request can only confirm it.
   */
  async function ownRecordedReadiness(accountId: string): Promise<SettlementPayoutReadinessRow> {
    const page = await getPayoutReadiness(deps.db, accountId);
    if (normalizeOptionalText(page.provider_reference)) {
      return page;
    }
    const { state } = await repository.load(`settlement.payout-readiness-${accountId}`);
    if (!state.providerReference) {
      return page;
    }
    return {
      account_id: accountId,
      status: state.status,
      missing_requirements: state.missingRequirements,
      advisory_requirements: state.advisoryRequirements,
      disabled_reason: state.disabledReason,
      requirements_deadline: state.requirementsDeadline,
      provider_reference: state.providerReference,
      contact_email: state.contactEmail,
      onboarding_status: state.onboardingStatus,
      transfer_capability_status: state.transferCapabilityStatus,
      payout_capability_status: state.payoutCapabilityStatus,
      payout_destination_status: state.payoutDestinationStatus,
      payout_destination_fingerprint: state.payoutDestinationFingerprint,
      payout_destination_changed_at: state.payoutDestinationChangedAt,
      payout_account_dashboard: state.payoutAccountDashboard,
      losses_collector: state.lossesCollector,
      fees_collector: state.feesCollector,
      requirements_collector: state.requirementsCollector,
      updated_at: state.updatedAt,
    };
  }

  async function findCommittedPayoutReadinessByProviderReference(providerReference: string) {
    const latestByStream = new Map<string, { accountId: AccountId; providerReference: string | null }>();
    let afterGlobalPosition: GlobalPosition | undefined;

    for (;;) {
      const events = await deps.eventStore.readAll({
        ...(afterGlobalPosition === undefined ? {} : { afterGlobalPosition }),
        eventTypes: ["settlement.payout-readiness.recorded"],
        streamPrefixes: ["settlement.payout-readiness-"],
        limit: 500,
      });
      for (const event of events) {
        const payload = event.payload as PayoutReadinessEvent["data"];
        latestByStream.set(event.streamId, {
          accountId: payload.accountId,
          providerReference: payload.providerReference,
        });
      }
      if (events.length < 500) {
        break;
      }
      afterGlobalPosition = events[events.length - 1]?.globalPosition;
    }

    return [...latestByStream.values()].find((entry) => entry.providerReference === providerReference) ?? null;
  }

  function readinessOperationFields(readiness: ProviderPayoutReadiness) {
    return {
      providerReference: readiness.providerReference,
      readinessStatus: readinessStatus(readiness),
      onboardingStatus: readiness.onboardingStatus,
      transferCapabilityStatus: readiness.transferCapabilityStatus,
      payoutCapabilityStatus: readiness.payoutCapabilityStatus,
      payoutDestinationStatus: readiness.payoutDestinationStatus,
      payoutAccountDashboard: readiness.payoutAccountDashboard,
      missingRequirementCount: Array.isArray(readiness.blockingRequirements)
        ? readiness.blockingRequirements.length
        : undefined,
      advisoryRequirementCount: Array.isArray(readiness.advisoryRequirements)
        ? readiness.advisoryRequirements.length
        : undefined,
      disabledReason: readiness.disabledReason,
      requirementsDeadline: readiness.requirementsDeadline,
    };
  }

  /**
   * The recent-authentication ("step-up") gate for the embedded payout
   * account-management surface. It reads Auth's own session-authentication
   * moment through the shared `resolveRecentAuthenticationStatus` contract --
   * the same fact and helper the Wallet Adjustment surface uses -- against the
   * Settlement-owned window in `frictionPolicy`. There is no Settlement-minted
   * token and no verifier port: an actor kind Auth tracks no session-start
   * moment for (agent bearer grant, guest) simply has no `authenticatedAt` and
   * fails closed, which is the intended answer for a seller money surface.
   */
  function recentlyAuthenticated(authenticatedAt: string | null | undefined) {
    return resolveRecentAuthenticationStatus(
      { authenticatedAt: authenticatedAt ?? null },
      { maxAgeMinutes: frictionPolicy.accountManagementRecentAuthMaxAgeMinutes },
    ).recentlyAuthenticated;
  }

  function payoutDestinationChange(
    recorded: Pick<PayoutReadinessState, "payoutDestinationFingerprint" | "payoutDestinationChangedAt">,
    readiness: ProviderPayoutReadiness,
    recordedAt: string,
  ) {
    const previous = normalizeOptionalText(recorded.payoutDestinationFingerprint);
    const next = normalizeOptionalText(readiness.payoutDestinationFingerprint);
    const changed = Boolean(previous && next && !samePayoutDestination(previous, next));
    return {
      changed,
      fingerprint: next ?? previous,
      changedAt: changed ? recordedAt : recorded.payoutDestinationChangedAt,
    };
  }

  function payoutDestinationNotice(
    params: Readonly<{ accountId: AccountId; contactEmail: string | null; changedAt: string }>,
  ): EnqueueNotificationInput {
    const title = "Payout destination changed";
    const body =
      "The payout destination for your Chase Sets account changed. If this was not you, contact support before requesting a payout.";
    const email = normalizeOptionalText(params.contactEmail);
    const emailChannel: EmailNotificationChannel | null = email
      ? {
          channel: "email",
          to: [{ email }],
          subject: title,
          templateId: "settlement_payout_destination_changed",
          templateVersion: 1,
          templateData: { changedAt: params.changedAt },
        }
      : null;
    const webChannel: NotificationChannel = {
      channel: "web",
      recipient: { accountId: params.accountId },
      title,
      body,
      actionHref: links("account-desk-settings", { path: {} }).href,
    };
    return {
      message: {
        messageType: "settlement.payout-destination-changed",
        criticality: "security",
        title,
        body,
        actionHref: links("account-desk-settings", { path: {} }).href,
        templateId: "settlement_payout_destination_changed",
        templateVersion: 1,
        locale: "en",
        templateData: { changedAt: params.changedAt },
        channels: emailChannel ? [emailChannel, webChannel] : [webChannel],
        idempotencyKey: `settlement:payout-destination-changed:${params.accountId}:${params.changedAt}`,
        correlationId: `settlement:payout-destination:${params.accountId}`,
        actor: { userId: null, accountId: params.accountId },
      },
      source: {
        sourceEventId: `settlement:payout-destination-changed:${params.accountId}:${params.changedAt}`,
        sourceGlobalPosition: "0",
        projectionName: "settlement-payout-destination-friction",
        occurredAt: params.changedAt,
      },
    };
  }

  /** What the provider says about the account this seller has on record, or about a new one when there is none. */
  function askProvider(
    params: Readonly<{ accountId: AccountId; contactEmail?: string | null }>,
    recordedProviderReference: string | null,
  ) {
    return recordedProviderReference
      ? deps.moneyMovementGateway.refreshPayoutReadiness({
          accountId: params.accountId,
          providerReference: recordedProviderReference,
        })
      : deps.moneyMovementGateway.ensurePayoutAccount({
          accountId: params.accountId,
          currencyCode: normalizeCurrencyCode("usd"),
          contactEmail: params.contactEmail,
          countryCode: "US",
          idempotencyKey: `settlement:payout-account:${params.accountId}`,
          // The provider may now have two accounts for this seller. This one is recorded and used.
          onAccountLookupIncomplete: () =>
            recordOperation({
              kind: "payout-account-lookup-incomplete",
              accountId: params.accountId,
              safeCategory: "provider_account_lookup_incomplete",
            }),
        });
  }

  /**
   * Records what the provider says about an account's payout setup, with the seller's notice if the destination changed.
   * Reports overtake each other, so an answer is stored only if it was given after everything on record: `ask` runs
   * when the record is known, and again if the record moved before the answer was stored. `answered` is an answer
   * given after `version` was stored, which saves asking while that is still the latest.
   */
  async function recordProviderAnswer(
    params: Readonly<{
      accountId: AccountId;
      contactEmail?: string | null;
      answered?: Readonly<{ version: number; readiness: ProviderPayoutReadiness }>;
    }>,
    ask: () => Promise<ProviderPayoutReadiness>,
    context: EventStoreContext,
  ) {
    const streamId = `settlement.payout-readiness-${params.accountId}`;
    for (let attempt = 1; ; attempt += 1) {
      const { state, version } = await repository.load(streamId);
      const readiness = params.answered?.version === version ? params.answered.readiness : await ask();
      const recordedAt = new Date().toISOString();
      const destination = payoutDestinationChange(state, readiness, recordedAt);
      const contactEmail = readiness.contactEmail ?? params.contactEmail ?? state.contactEmail;
      const events = await decidePayoutReadiness(state, {
        type: "RecordPayoutReadiness",
        accountId: params.accountId,
        status: readinessStatus(readiness),
        missingRequirements: readiness.blockingRequirements ?? [],
        advisoryRequirements: readiness.advisoryRequirements ?? [],
        disabledReason: readiness.disabledReason,
        requirementsDeadline: readiness.requirementsDeadline,
        providerReference: readiness.providerReference,
        contactEmail,
        onboardingStatus: readiness.onboardingStatus,
        transferCapabilityStatus: readiness.transferCapabilityStatus,
        payoutCapabilityStatus: readiness.payoutCapabilityStatus,
        payoutDestinationStatus: readiness.payoutDestinationStatus,
        payoutDestinationFingerprint: destination.fingerprint,
        payoutDestinationChangedAt: destination.changedAt,
        payoutAccountDashboard: readiness.payoutAccountDashboard,
        lossesCollector: readiness.lossesCollector,
        feesCollector: readiness.feesCollector,
        requirementsCollector: readiness.requirementsCollector,
        recordedAt,
      });
      const notice =
        destination.changed && frictionPolicy.enabled
          ? payoutDestinationNotice({ accountId: params.accountId, contactEmail, changedAt: recordedAt })
          : null;
      let stored: Awaited<ReturnType<PayoutReadinessCommit>>;
      try {
        stored = await deps.commit(
          { streamId, expectedVersion: version, context, events: events.map(codec.encode) },
          notice,
        );
      } catch (error) {
        if (!isConcurrencyConflict(error) || attempt === MAX_RECORD_ATTEMPTS) {
          throw error;
        }
        continue;
      }
      recordCommittedEvents(stored);
      if (notice) {
        await recordOperation({
          kind: "payout-destination-changed",
          accountId: params.accountId,
          providerReference: readiness.providerReference,
          occurredAt: recordedAt,
        });
      }
      return {
        version: version + events.length,
        readiness,
        row: payoutReadinessRowFromProviderReadiness(params.accountId, readiness, recordedAt, destination.changedAt),
      };
    }
  }

  return {
    commandHandler,
    getPayoutReadiness: (accountId) => getPayoutReadiness(deps.db, accountId),
    async getPayoutSetupProgress(accountId) {
      return buildPayoutSetupProgress(await getPayoutReadiness(deps.db, accountId));
    },
    async createPayoutSetupSession(params, context) {
      try {
        const existing = await ownRecordedReadiness(params.accountId);
        const ensured = await recordProviderAnswer(
          params,
          async () => {
            const readiness = await askProvider(params, existing.provider_reference);
            requireProviderAccountOwner(params.accountId, readiness, existing.provider_reference);
            return readiness;
          },
          context,
        );
        const { providerReference } = ensured.readiness;

        const session = await deps.moneyMovementGateway.createPayoutSetupSession({
          ...(await governedSessionSlot(deps, 1)),
          accountId: params.accountId,
          providerReference,
          contactEmail: params.contactEmail,
          idempotencyKey: `settlement:payout-account:${params.accountId}:embedded-setup:${createId("setup")}`,
        });
        requireProviderAccountOwner(params.accountId, session.readiness, providerReference);

        const recorded = await recordProviderAnswer(
          {
            ...params,
            answered: {
              version: ensured.version,
              readiness: readinessWithProviderReference(session.readiness, session.providerReference),
            },
          },
          async () => {
            const readiness = await askProvider(params, providerReference);
            requireProviderAccountOwner(params.accountId, readiness, providerReference);
            return readiness;
          },
          context,
        );

        await recordOperation({
          kind: "payout-setup-session-created",
          accountId: params.accountId,
          setupSurface: "embedded-payout-setup",
          ...readinessOperationFields(recorded.readiness),
        });

        return {
          clientSecret: session.clientSecret,
          providerReference: session.providerReference,
          expiresAt: session.expiresAt,
          components: session.components,
          readiness: recorded.row,
        };
      } catch (error) {
        await recordOperation({
          kind: "payout-setup-session-failed",
          accountId: params.accountId,
          setupSurface: "embedded-payout-setup",
          safeCategory: setupFailureCategory(error),
        });
        throw sellerSetupError(error);
      }
    },
    async createHostedPayoutSetupLink(params, context) {
      try {
        const existing = await ownRecordedReadiness(params.accountId);
        const ensured = await recordProviderAnswer(
          params,
          async () => {
            const readiness = await askProvider(params, existing.provider_reference);
            requireProviderAccountOwner(params.accountId, readiness, existing.provider_reference);
            return readiness;
          },
          context,
        );
        const { providerReference } = ensured.readiness;

        const link = await deps.moneyMovementGateway.createPayoutSetupLink({
          accountId: params.accountId,
          providerReference,
          contactEmail: params.contactEmail,
          returnUrl: params.returnUrl,
          refreshUrl: params.refreshUrl,
          idempotencyKey: hostedSetupKey(params.accountId, params.idempotencyKey),
        });
        requireProviderAccountOwner(params.accountId, link.readiness, providerReference);

        const recorded = await recordProviderAnswer(
          {
            ...params,
            answered: {
              version: ensured.version,
              readiness: readinessWithProviderReference(link.readiness, link.providerReference),
            },
          },
          async () => {
            const readiness = await askProvider(params, providerReference);
            requireProviderAccountOwner(params.accountId, readiness, providerReference);
            return readiness;
          },
          context,
        );

        await recordOperation({
          kind: "payout-setup-session-created",
          accountId: params.accountId,
          setupSurface: "hosted-onboarding",
          ...readinessOperationFields(recorded.readiness),
        });

        return {
          accountId: params.accountId,
          providerReference: link.providerReference,
          url: link.url,
          expiresAt: link.expiresAt,
          readiness: recorded.row,
        };
      } catch (error) {
        await recordOperation({
          kind: "payout-setup-session-failed",
          accountId: params.accountId,
          setupSurface: "hosted-onboarding",
          safeCategory: setupFailureCategory(error),
        });
        throw sellerSetupError(error);
      }
    },
    async createPayoutAccountManagementSession(params, _context) {
      try {
        // Evaluated before any read of provider state and before the gateway
        // call: a stale session must never reach the provider.
        if (
          frictionPolicy.enabled &&
          frictionPolicy.requireStepUpForAccountManagement &&
          !recentlyAuthenticated(params.authenticatedAt)
        ) {
          await recordOperation({
            kind: "payout-account-management-session-failed",
            accountId: params.accountId,
            setupSurface: "embedded-account-management",
            safeCategory: "step_up_required",
          });
          throw new PayoutAccountManagementError(
            "step_up_required",
            "Confirm it is you before managing payout account details.",
          );
        }
        const existing = await ownRecordedReadiness(params.accountId);
        if (!existing.provider_reference) {
          await recordOperation({
            kind: "payout-account-management-session-failed",
            accountId: params.accountId,
            setupSurface: "embedded-account-management",
            safeCategory: "missing_provider_account",
          });
          throw new PayoutAccountManagementError(
            "missing_provider_account",
            "Payout setup must be started before managing payout account details.",
          );
        }

        const session = await deps.moneyMovementGateway.createPayoutAccountManagementSession({
          ...(await governedSessionSlot(deps, 2)),
          accountId: params.accountId,
          providerReference: existing.provider_reference,
          idempotencyKey: `settlement:payout-account:${params.accountId}:embedded-manage:${createId("manage")}`,
        });

        await recordOperation({
          kind: "payout-account-management-session-created",
          accountId: params.accountId,
          setupSurface: "embedded-account-management",
          providerReference: session.providerReference,
        });

        return {
          clientSecret: session.clientSecret,
          providerReference: session.providerReference,
          expiresAt: session.expiresAt,
          components: session.components,
        };
      } catch (error) {
        if (!(error instanceof SettlementDomainError)) {
          await recordOperation({
            kind: "payout-account-management-session-failed",
            accountId: params.accountId,
            setupSurface: "embedded-account-management",
            safeCategory: setupFailureCategory(error),
          });
        }
        throw sellerSetupError(error);
      }
    },
    async createPayoutNotificationBannerSession(params) {
      try {
        const existing = await ownRecordedReadiness(params.accountId);
        if (!existing.provider_reference) {
          throw new SettlementDomainError("Payout setup must be started before showing payout notifications.");
        }

        const session = await deps.moneyMovementGateway.createPayoutNotificationBannerSession({
          ...(await governedSessionSlot(deps, 3)),
          accountId: params.accountId,
          providerReference: existing.provider_reference,
          idempotencyKey: `settlement:payout-account:${params.accountId}:embedded-notification-banner:${createId("banner")}`,
        });

        return {
          clientSecret: session.clientSecret,
          providerReference: session.providerReference,
          expiresAt: session.expiresAt,
          components: session.components,
        };
      } catch (error) {
        if (!(error instanceof SettlementDomainError)) {
          await recordOperation({
            kind: "payout-notification-banner-session-failed",
            accountId: params.accountId,
            safeCategory: setupFailureCategory(error),
          });
        }
        throw sellerSetupError(error);
      }
    },
    async refreshProviderReadiness(params, context) {
      let recordedProviderReference: string | null = null;
      try {
        const requestedProviderReference = normalizeOptionalText(params.providerReference);
        const existing = await ownRecordedReadiness(params.accountId);
        recordedProviderReference = normalizeOptionalText(existing.provider_reference);
        if (
          recordedProviderReference &&
          requestedProviderReference &&
          recordedProviderReference !== requestedProviderReference
        ) {
          throw providerReferenceRefreshError("Payout setup changed while refreshing. Please restart payout setup.");
        }

        const recorded = await recordProviderAnswer(
          params,
          async () => {
            const readiness = await askProvider(params, recordedProviderReference);
            const providerReference = canonicalProviderReference(readiness, recordedProviderReference);
            requireProviderAccountOwner(params.accountId, readiness, recordedProviderReference);
            return readinessWithProviderReference(readiness, providerReference);
          },
          context,
        );

        await recordOperation({
          kind: "payout-readiness-refresh-succeeded",
          accountId: params.accountId,
          ...readinessOperationFields(recorded.readiness),
        });

        return recorded.row;
      } catch (error) {
        await recordOperation({
          kind: "payout-readiness-refresh-failed",
          accountId: params.accountId,
          providerReference: recordedProviderReference,
          safeCategory: setupFailureCategory(error),
        });
        throw sellerSetupError(error);
      }
    },
    async recordProviderReadinessFromWebhook(params, context) {
      // The provider's own answer comes first: an account that has this provider account on record and is named as its
      // owner gets the update, whoever else has it on record.
      const owner = normalizeOptionalText(params.ownerAccountId);
      const owned = owner ? await ownRecordedReadiness(owner) : null;
      const projected =
        owned?.provider_reference === params.providerReference
          ? owned
          : await getPayoutReadinessByProviderReference(deps.db, params.providerReference);
      const accountId = projected
        ? (projected.account_id as AccountId)
        : (await findCommittedPayoutReadinessByProviderReference(params.providerReference))?.accountId;
      if (!accountId) {
        await recordOperation({
          kind: "payout-readiness-webhook-ignored",
          providerReference: params.providerReference,
          safeCategory: "missing_provider_account",
        });
        return null;
      }
      if (owner && owner !== accountId) {
        await recordOperation({
          kind: "payout-readiness-webhook-refused",
          accountId,
          providerReference: params.providerReference,
          safeCategory: new ProviderAccountOwnerError().code,
        });
        return "refused";
      }

      // The report says that something changed. What it is now is asked again, because reports arrive in any order.
      const recorded = await recordProviderAnswer(
        { accountId },
        async () => {
          const readiness = await askProvider({ accountId }, params.providerReference);
          requireProviderAccountOwner(accountId, readiness, params.providerReference);
          return readiness;
        },
        context,
      );

      await recordOperation({
        kind: "payout-readiness-webhook-recorded",
        accountId,
        ...readinessOperationFields(recorded.readiness),
      });

      return { accountId, version: recorded.version };
    },
    projectors: [
      createProjectionHandlerSet({
        projectionName: "settlement-payout-readiness-projection",
        handlers: buildPayoutReadinessProjectionHandlers(deps.db),
      }),
    ],
  };
}

/** Why setup failed, for the log and the count. The seller's sentence does not say, so this must always name it. */
function setupFailureCategory(error: unknown) {
  if (error instanceof ProviderAccountOwnerError) {
    return error.code;
  }
  const category = classifySettlementProviderError(error);
  return category === "unknown" ? payoutReconciliationErrorCode(error) : category;
}

/**
 * What a seller reads when setup fails: our own refusals as they are, and never the provider's words. The provider's
 * failure goes along as the cause, so that an agent's tool can tell whether the provider may have done what was asked.
 */
function sellerSetupError(error: unknown) {
  if (error instanceof SettlementDomainError) return error;
  const told = new PayoutSetupUnavailableError();
  return isProviderFailure(error) ? Object.assign(told, { cause: error }) : told;
}
