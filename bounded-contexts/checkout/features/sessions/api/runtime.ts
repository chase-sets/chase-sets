import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import type { AccountId, CheckoutSessionId, PaymentId } from "@chase-sets/primitives/typed-ids";
import type { CheckoutCartServices } from "../../cart/api/runtime";
import {
  checkoutShippingAddressFromSavedAddress,
  listCheckoutShipFromAddresses,
} from "../../cart/integrations/identity/identity-queries";
import type { CartReadinessDecisionInput } from "../../cart/domain/readiness";
import { CheckoutDomainError, normalizeShippingOption } from "../../../support/runtime-support/common";
import {
  decideCheckoutSession,
  evolveCheckoutSession,
  initialCheckoutSessionState,
  retainedOrderCartCleanup,
  type CheckoutSessionCommand,
  type CheckoutSessionEvent,
  type CheckoutSessionReservation,
  type CheckoutSessionState,
  type CheckoutShippingAddress,
  type CheckoutOptimizationGoal,
  type CheckoutSourceCommitPosition,
  type OrderedCheckoutLine,
} from "../domain/domain";
import { checkoutDeliveryServiceabilityIssue } from "../domain/delivery-serviceability";
import type { CheckoutFulfillmentPreview } from "../domain/fulfillment-preview";
import { buildCheckoutSessionProjectionHandlers } from "../read-model/projection";
import { getCheckoutSession, type CheckoutSessionRow } from "../read-model/queries";
import {
  listCheckoutSavedPaymentInstruments,
  type CheckoutSavedPaymentInstrumentRow,
} from "../integrations/payments/payment-affordance-queries";
import {
  getCheckoutPaymentSummary,
  type CheckoutPaymentSummaryRow,
} from "../integrations/payments/payment-summary-queries";
import {
  exposeCheckoutPaymentConfirmation,
  getCheckoutPaymentConfirmationProjection,
  type CheckoutPaymentConfirmation,
} from "../integrations/payments/payment-confirmation-queries";
import {
  verifyCheckoutShippingAddress,
  type AddressVerificationDecision,
  type CheckoutAddressVerificationOutcome,
} from "./address-verification";
import {
  commitMetadataFromStoredEvents,
  createCheckoutSessionEntryServices,
  refusingTooLargeCart,
} from "./session-entry";
import { lookupCheckoutEntryAttempt, type CheckoutEntryAttempt } from "../../command-attempts/api/entry-attempt";
import type { CheckoutCommandAttemptResult } from "../../command-attempts/api/contracts";
import { createCheckoutSessionCleanupService, OrderCartCleanupError } from "./session-cleanup";
import {
  assertCurrentCartReadinessForUncommittedSession,
  assertOrderableSessionFulfillmentAssigned,
  createCheckoutSessionReadServices,
  stateToCheckoutSessionRow,
} from "./session-read";

export type CheckoutSessionMutationResult = Readonly<{
  sessionId: string;
  session: CheckoutSessionRow;
  commitPosition?: string;
  commitEventIds?: readonly string[];
  commitPositions?: readonly { sourceContextName: string; maxGlobalPosition: string; eventIds: readonly string[] }[];
}>;
export { OrderCartCleanupError };
export type CheckoutSessionCancellationRead = Readonly<{
  status: "already-cancelled" | "cancellable";
  session: CheckoutSessionRow;
}>;
export type CheckoutSessionCreateResult = Readonly<{
  sessionId: CheckoutSessionId;
  commitPosition?: string;
  commitEventIds?: readonly string[];
  commitPositions?: readonly { sourceContextName: string; maxGlobalPosition: string; eventIds: readonly string[] }[];
}>;
export type CheckoutSessionRuntimeDeps = Readonly<{
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
  cart: CheckoutCartServices;
  addressVerificationProvider?: PostageLabelProvider | null;
  paymentProcessorPublicConfiguration?: Readonly<{ publishableKey: string | null }>;
}>;
export type CheckoutSessionServices = Readonly<{
  commandHandler: CommandHandler<CheckoutSessionCommand, CheckoutSessionState, CheckoutSessionEvent>;
  createFromCart: (
    params: Readonly<{
      accountId: AccountId;
      shippingOption?: string;
      optimizationGoal?: CheckoutOptimizationGoal;
      readinessSnapshotId: string;
      readinessSourceRevision: string;
      readinessDecisions?: CartReadinessDecisionInput | null;
      presentedAnonymousCartId?: string | null;
      /** The most different items this buyer's checkout takes, `CHECKOUT_MAX_CART_LINES` if not said. */
      maxCartLines?: number;
      sessionIdOverride?: CheckoutSessionId;
      entryAttempt?: CheckoutEntryAttempt;
    }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionCreateResult>;
  /**
   * The words Checkout's catalog copy gives a product. Refuses a product that is unknown, inactive or
   * does not match its options, as starting a session for it would.
   */
  describeCatalogLine: (
    params: Readonly<{
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly { dimensionId: string; optionId: string }[];
    }>,
  ) => Promise<Readonly<{ itemTitle: string; itemSubtitle: string | null; productSummary: string | null }>>;
  createBuyNow: (
    params: Readonly<{
      accountId: AccountId;
      listingId: string;
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly { dimensionId: string; optionId: string }[];
      quantity: number;
      fulfillmentMode?: "optimize" | "locked-listing";
      lockedListingId?: string | null;
      sellerPreferenceId?: string | null;
      optimizationGoal?: CheckoutOptimizationGoal;
      shippingOption?: string;
      fulfillmentPreviewRevision: string;
      fulfillmentPreviewSnapshot?: CheckoutFulfillmentPreview | null;
      handoffExpiresAt?: string | null;
      createdAt?: string;
      sessionIdOverride?: CheckoutSessionId;
      entryAttempt?: CheckoutEntryAttempt;
    }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionCreateResult>;
  createOfferIntent: (
    params: Readonly<{
      accountId: AccountId;
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly { dimensionId: string; optionId: string }[];
      offerPriceAmount: string;
      offerPriceCurrencyCode: string;
      quantity: number;
      optimizationGoal?: CheckoutOptimizationGoal;
      shippingOption?: string;
      sessionIdOverride?: CheckoutSessionId;
      entryAttempt?: CheckoutEntryAttempt;
    }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionCreateResult>;
  /**
   * Reads one entry attempt before any entry work: the first Session it
   * opened, `null` when the key is new, or `CheckoutEntryAttemptConflict` when
   * the key was used with a different canonical payload. Never appends.
   */
  resolveEntryAttempt: (
    params: Readonly<{ accountId: AccountId; entryAttempt: CheckoutEntryAttempt }>,
  ) => Promise<CheckoutSessionCreateResult | null>;
  /** The owner lookup for one entry attempt of the presenting Account; one stream read, no write. */
  lookupEntryAttempt: (
    params: Readonly<{ ownerKey: string; attemptId: string; requestHash: string }>,
  ) => Promise<CheckoutCommandAttemptResult>;
  /** The bound confirmation hashes rehydrated from the buyer's own Session stream; null when it is not theirs. */
  getConfirmationBinding: (
    sessionId: string,
    accountId: AccountId,
  ) => Promise<Readonly<{ orderHash: string | null; paymentHash: string | null }> | null>;
  selectShippingOption: (
    params: Readonly<{ sessionId: string; accountId: AccountId; shippingOption: string }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  selectOptimizationGoal: (
    params: Readonly<{ sessionId: string; accountId: AccountId; optimizationGoal: CheckoutOptimizationGoal }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  recordFulfillmentPreview: (
    params: Readonly<{
      sessionId: string;
      accountId: AccountId;
      fulfillmentPreviewRevision: string;
      fulfillmentPreviewSnapshot?: CheckoutFulfillmentPreview | null;
    }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  setShippingAddress: (
    params: Readonly<{
      sessionId: string;
      accountId: AccountId;
      shippingAddress: CheckoutShippingAddress;
      addressVerificationDecision?: AddressVerificationDecision;
    }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  /**
   * The address a session's first preview is computed for while the session has none: the buyer's
   * default saved address, else their most recently updated one (the address book's order), which is
   * the address the checkout page preselects. Null when the buyer has no saved address.
   */
  firstPreviewShippingAddress: (accountId: AccountId) => Promise<CheckoutShippingAddress | null>;
  verifyShippingAddress: (
    address: CheckoutShippingAddress,
    decision?: AddressVerificationDecision,
  ) => Promise<CheckoutAddressVerificationOutcome>;
  selectAuthenticityCheckOptIn: (
    params: Readonly<{ sessionId: string; accountId: AccountId; selected: boolean; quoteFingerprint?: string | null }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  recordOrdersCreated: (
    params: Readonly<{
      sessionId: string;
      accountId: AccountId;
      orderIds: readonly string[];
      orderedLines?: readonly OrderedCheckoutLine[];
      orderWriteCommitPositions?: readonly CheckoutSourceCommitPosition[];
      orderHash?: string | null;
      fulfillmentPreviewRevision?: string | null;
      acknowledgedMaterialChanges?: boolean | null;
    }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  resumeOrderCartCleanup: (
    params: Readonly<{ sessionId: string; accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  recordCheckoutReservations: (
    params: Readonly<{ sessionId: string; accountId: AccountId; reservations: readonly CheckoutSessionReservation[] }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  assertReadyForOrderCreation: (
    params: Readonly<{ sessionId: string; accountId: AccountId }>,
  ) => Promise<CheckoutSessionRow>;
  recordPaymentStarted: (
    params: Readonly<{ sessionId: string; accountId: AccountId; paymentId: string; paymentHash?: string | null }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  recordOfferSubmitted: (
    params: Readonly<{ sessionId: string; accountId: AccountId; offerId: string }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  cancelSession: (
    params: Readonly<{ sessionId: string; accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  /**
   * The buyer's own session read from its stream, not the page projection, for
   * owner cancellation: already cancelled, or holding only reservations. Throws
   * `checkout_session_not_cancellable` once orders, payment or purchase intent
   * exist; those holds belong to Ordering and Payments.
   */
  readSessionForCancellation: (
    params: Readonly<{ sessionId: string; accountId: AccountId }>,
  ) => Promise<CheckoutSessionCancellationRead>;
  getSession: (sessionId: string, accountId: string) => ReturnType<typeof getCheckoutSession>;
  /** The buyer's session's last recorded quote, read from its stream; null when unknown or never quoted. */
  getLastRecordedQuote: (sessionId: string, accountId: string) => Promise<CheckoutFulfillmentPreview | null>;
  getPaymentSummary: (paymentId: string, buyerAccountId: string) => Promise<CheckoutPaymentSummaryRow | null>;
  getPaymentConfirmation: (sessionId: string, accountId: string) => Promise<CheckoutPaymentConfirmation | null>;
  listSavedPaymentInstruments: (accountId: AccountId) => Promise<CheckoutSavedPaymentInstrumentRow[]>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createCheckoutSessionRuntime(deps: CheckoutSessionRuntimeDeps): CheckoutSessionServices {
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<CheckoutSessionEvent>(),
    initialState: () => initialCheckoutSessionState,
    evolve: evolveCheckoutSession,
    decide: decideCheckoutSession,
  });
  const sessionProjector = createProjectionHandlerSet({
    projectionName: "checkout.session-projection",
    handlers: buildCheckoutSessionProjectionHandlers(deps.db),
    streamPrefixes: ["checkout.session-"],
    checkpointBatchSize: 1,
  });
  const loadSessionStateForBuyer = async (sessionId: string, accountId: AccountId): Promise<CheckoutSessionState> => {
    const loaded = await repository.load(`checkout.session-${sessionId}`);
    if (loaded.state.sessionId !== sessionId || loaded.state.buyerAccountId !== accountId)
      throw new CheckoutDomainError("Checkout session not found.");
    retainedOrderCartCleanup(loaded.state);
    return loaded.state;
  };
  const loadSessionStateForBuyerOrNull = async (sessionId: string, accountId: AccountId | string) => {
    const loaded = await repository.load(`checkout.session-${sessionId}`);
    if (loaded.state.sessionId !== sessionId || loaded.state.buyerAccountId !== accountId) return null;
    retainedOrderCartCleanup(loaded.state);
    return loaded.state;
  };
  const applySessionCommandForBuyer = async (
    params: Readonly<{ sessionId: string; accountId: AccountId; command: CheckoutSessionCommand }>,
    context: EventStoreContext,
  ): Promise<CheckoutSessionMutationResult> => {
    await loadSessionStateForBuyer(params.sessionId, params.accountId);
    const result = await commandHandler({
      streamId: `checkout.session-${params.sessionId}`,
      command: params.command,
      context,
    });
    return {
      sessionId: params.sessionId,
      session: stateToCheckoutSessionRow(result.state),
      ...commitMetadataFromStoredEvents(result.storedEvents),
    };
  };
  const entry = createCheckoutSessionEntryServices({
    eventStore: deps.eventStore,
    db: deps.db,
    cart: deps.cart,
    commandHandler,
  });
  const reads = createCheckoutSessionReadServices({
    db: deps.db,
    cart: deps.cart,
    loadSessionStateForBuyer,
    loadSessionStateForBuyerOrNull,
  });
  const cleanup = createCheckoutSessionCleanupService({
    eventStore: deps.eventStore,
    cart: deps.cart,
    repository,
    loadSessionStateForBuyer,
    applySessionCommandForBuyer,
    stateToCheckoutSessionRow,
  });
  return {
    commandHandler,
    ...entry,
    ...reads,
    ...cleanup,
    selectShippingOption: async (params, context) =>
      applySessionCommandForBuyer(
        {
          ...params,
          command: {
            type: "SelectShippingOption",
            shippingOption: normalizeShippingOption(params.shippingOption),
            selectedAt: new Date().toISOString(),
          },
        },
        context,
      ),
    selectOptimizationGoal: (params, context) =>
      applySessionCommandForBuyer(
        {
          ...params,
          command: {
            type: "SelectOptimizationGoal",
            optimizationGoal: params.optimizationGoal,
            selectedAt: new Date().toISOString(),
          },
        },
        context,
      ),
    recordFulfillmentPreview: (params, context) =>
      refusingTooLargeCart(() =>
        applySessionCommandForBuyer(
          {
            ...params,
            command: {
              type: "RecordFulfillmentPreview",
              fulfillmentPreviewRevision: params.fulfillmentPreviewRevision,
              fulfillmentPreviewSnapshot: params.fulfillmentPreviewSnapshot,
              recordedAt: new Date().toISOString(),
            },
          },
          context,
        ),
      ),
    setShippingAddress: async (params, context) => {
      const verification = params.shippingAddress.verification
        ? ({ status: "accepted", shippingAddress: params.shippingAddress } as const)
        : await verifyCheckoutShippingAddress(
            deps.addressVerificationProvider,
            params.shippingAddress,
            params.addressVerificationDecision ?? null,
          );
      if (verification.status !== "accepted")
        throw new CheckoutDomainError(
          "Confirm the suggested shipping address before continuing.",
          "address_choice_required",
        );
      const serviceabilityIssue = checkoutDeliveryServiceabilityIssue(verification.shippingAddress);
      if (serviceabilityIssue) {
        throw new CheckoutDomainError(serviceabilityIssue.message, serviceabilityIssue.code);
      }
      return applySessionCommandForBuyer(
        {
          ...params,
          command: {
            type: "SetShippingAddress",
            shippingAddress: verification.shippingAddress,
            selectedAt: new Date().toISOString(),
          },
        },
        context,
      );
    },
    firstPreviewShippingAddress: async (accountId) => {
      const [address] = await listCheckoutShipFromAddresses(deps.db, accountId);
      return address ? checkoutShippingAddressFromSavedAddress(address) : null;
    },
    verifyShippingAddress: (address, decision) =>
      verifyCheckoutShippingAddress(deps.addressVerificationProvider, address, decision ?? null),
    selectAuthenticityCheckOptIn: (params, context) =>
      applySessionCommandForBuyer(
        {
          ...params,
          command: {
            type: "SelectAuthenticityCheckOptIn",
            selected: params.selected,
            quoteFingerprint: params.quoteFingerprint ?? null,
            selectedAt: new Date().toISOString(),
          },
        },
        context,
      ),
    recordCheckoutReservations: async (params, context) => {
      const state = await loadSessionStateForBuyer(params.sessionId, params.accountId);
      await assertCurrentCartReadinessForUncommittedSession(state, params.accountId, deps.cart);
      assertOrderableSessionFulfillmentAssigned(state);
      return applySessionCommandForBuyer(
        {
          ...params,
          command: {
            type: "RecordCheckoutReservations",
            reservations: params.reservations,
            recordedAt: new Date().toISOString(),
          },
        },
        context,
      );
    },
    recordPaymentStarted: (params, context) =>
      applySessionCommandForBuyer(
        {
          ...params,
          command: {
            type: "RecordPaymentStarted",
            paymentId: params.paymentId as PaymentId,
            paymentHash: params.paymentHash,
            recordedAt: new Date().toISOString(),
          },
        },
        context,
      ),
    lookupEntryAttempt: (params) => lookupCheckoutEntryAttempt(deps.eventStore, params),
    getConfirmationBinding: async (sessionId, accountId) => {
      const state = await loadSessionStateForBuyerOrNull(sessionId, accountId);
      return state ? { orderHash: state.orderHash ?? null, paymentHash: state.paymentHash ?? null } : null;
    },
    recordOfferSubmitted: (params, context) =>
      applySessionCommandForBuyer(
        {
          ...params,
          command: { type: "RecordOfferSubmitted", offerId: params.offerId, recordedAt: new Date().toISOString() },
        },
        context,
      ),
    cancelSession: (params, context) =>
      applySessionCommandForBuyer(
        { ...params, command: { type: "CancelCheckoutSession", cancelledAt: new Date().toISOString() } },
        context,
      ),
    readSessionForCancellation: async (params) => {
      const state = await loadSessionStateForBuyer(params.sessionId, params.accountId);
      const session = stateToCheckoutSessionRow(state);
      if (state.cancelledAt) {
        return { status: "already-cancelled", session };
      }
      if (state.paymentId || state.orderIds.length > 0 || state.submittedOfferId) {
        throw new CheckoutDomainError(
          "This checkout already created orders or started payment, so cancel it from your purchases instead.",
          "checkout_session_not_cancellable",
        );
      }
      return { status: "cancellable", session };
    },
    getPaymentSummary: (paymentId, buyerAccountId) => getCheckoutPaymentSummary(deps.db, paymentId, buyerAccountId),
    getPaymentConfirmation: async (sessionId, accountId) => {
      const payment = await getCheckoutPaymentConfirmationProjection(deps.db, sessionId, accountId);
      return payment ? exposeCheckoutPaymentConfirmation(payment, deps.paymentProcessorPublicConfiguration) : null;
    },
    listSavedPaymentInstruments: (accountId) => listCheckoutSavedPaymentInstruments(deps.db, accountId),
    projectors: [sessionProjector],
  };
}
