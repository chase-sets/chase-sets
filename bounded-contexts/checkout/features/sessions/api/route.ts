import { createHash } from "node:crypto";
import { t } from "@chase-sets/localization";
import { isUnhandledVariant } from "@chase-sets/primitives/unhandled-variant";
import { Hono } from "hono";
import {
  DEFAULT_FRESH_WRITE_MAX_AGE_MS,
  getMutationResultCommandReceipt,
  mergeCommitEventIds,
  readApiErrorCode,
  type SourceCommitPosition,
} from "@chase-sets/http/responses";
import { parseOptionalTypedIdBoundary } from "@chase-sets/http/typed-id";
import type { ShippingAddressId, AccountId, CheckoutSessionId } from "@chase-sets/primitives/typed-ids";
import type { CheckoutApiEnv } from "../../../api";
import { checkoutConfirmationNeedsPaymentStart, checkoutPaymentStartRefusalCode } from "./payment-start-eligibility";
import {
  checkoutEntryAttemptKey,
  checkoutEntryPayload,
  computeCheckoutEntryRequestHash,
  parseCheckoutEntryOptimizationGoal,
  type CheckoutEntryOptimizationGoal,
  type CheckoutEntrySource,
} from "../../command-attempts/api/entry-attempt-contracts";
import type { CheckoutEntryAttempt } from "../../command-attempts/api/entry-attempt";
import { OrderCartCleanupError, type CheckoutSessionCreateResult, type CheckoutSessionServices } from "./runtime";
import type { CheckoutSessionRow } from "../read-model/queries";
import {
  createCheckoutOrdersThroughOrdering,
  createCheckoutInventoryReservations,
  findUnrecordedCheckoutHolds,
  createCheckoutPaymentThroughPayments,
  findCheckoutOrdersThroughOrdering,
  isPaymentConfirmationTokenId,
  normalizeRequestedBalanceCreditAmount,
  previewCheckoutFulfillmentThroughOrdering,
  readCheckoutPaymentStartThroughPayments,
  readGuestContactAuthorityThroughAuth,
  requiresBoundGuestContact,
  submitPurchaseIntentThroughMarketplace,
} from "../../../support/request-support/checkout-confirmation";
import type { CheckoutFulfillmentPreview } from "../domain/fulfillment-preview";
import { CheckoutDomainError } from "../../../support/runtime-support/common";
import {
  assertNoUnsupportedCustomerEconomicsInput,
  unsupportedCustomerEconomicsInputCode,
} from "./checkout-economics-runtime";
import { unresolvedFulfillmentError } from "./checkout-fulfillment-runtime";
import { CART_TOO_LARGE, GUEST_CHECKOUT_MAX_CART_LINES } from "./session-entry";
import { prepareBuyNowCheckout } from "./buy-now-preparation";
import { changedCheckoutConfirmationBinding, checkoutConfirmationBinding } from "./confirmation-binding";
import { cancelCheckout } from "./session-cancellation";
import {
  recordAddressServiceabilityFailure,
  recordActiveSessionStaleRecovery,
  recordBuyCheckoutReviewRendered,
  recordChangedEconomicsReview,
  recordConfirmationPendingHandoff,
  recordDisabledSavedInstrumentFailure,
  recordSplitGroupSummaryRendered,
  recordUnassignedFulfillmentFailure,
  recordUnsupportedCustomerEconomicsInput,
} from "./checkout-session-route-observability";
import type { CheckoutObservabilityTelemetry } from "./checkout-observability-telemetry";

function requireCheckoutAccess(c: { get(key: "actor"): CheckoutApiEnv["Variables"]["actor"] }) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.required"),
          },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  return { actor, response: null };
}

/**
 * The 403 body for a buyer who cannot start a payment (`checkoutPaymentStartRefusalCode`), or null
 * when they can. Confirm sends it before it reserves stock, creates orders or resumes a committed
 * order's cart cleanup.
 */
export function checkoutPaymentStartRefusal(actor: NonNullable<CheckoutApiEnv["Variables"]["actor"]>) {
  const code = checkoutPaymentStartRefusalCode(actor);
  if (!code) {
    return null;
  }

  return {
    error: {
      code,
      message:
        code === "email_verification_required"
          ? t("checkout.features.sessions.api.route.payment.email.verification.required")
          : t("checkout.features.sessions.api.route.payment.authority.required"),
    },
  };
}

/**
 * The 403 body for an agent that may not change Offers, on every step of a checkout that ends in one;
 * null for people. Marketplace asks the same of the submission itself.
 */
function offerSubmissionRefusal(actor: NonNullable<CheckoutApiEnv["Variables"]["actor"]>) {
  return actor.agentGrant && !actor.permissions.includes("offers.manage")
    ? { error: { code: "authorization_forbidden", message: t("checkout.features.sessions.api.route.forbidden") } }
    : null;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : t("checkout.features.sessions.api.route.request.failed");
}

function errorBody(error: unknown) {
  return typeof error === "object" && error !== null && "body" in error && typeof error.body === "object"
    ? (error.body as { error?: { code?: unknown; message?: unknown } } | null)
    : null;
}

function errorStatus(error: unknown) {
  return typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
    ? error.status
    : null;
}

function errorBodyMessage(error: unknown) {
  const message = errorBody(error)?.error?.message;
  return typeof message === "string" ? message : errorMessage(error);
}

function errorCode(error: unknown) {
  if (error instanceof Error && "code" in error && typeof error.code === "string" && error.code.trim()) {
    return error.code;
  }

  const code = errorBody(error)?.error?.code;
  if (
    code === "account_sign_in_required" ||
    code === "active_payment_exists_for_order_set" ||
    code === "cart_too_large" ||
    code === "payment_start_ambiguous" ||
    code === "payment_creation_in_progress" ||
    code === "payment_creation_rejected" ||
    code === "payment_declined"
  ) {
    return code;
  }
  return "validation_failed";
}

/**
 * What a buyer is told when Checkout, or a context it asked, refused on purpose. Any other error is
 * thrown on: the API's error handler logs it and answers 500, which tells the caller neither our own
 * text nor that nothing happened.
 */
function refusalOf(error: unknown): Readonly<{ code: string; message: string }> {
  if (error instanceof CheckoutDomainError && !isUnhandledVariant(error)) {
    return { code: errorCode(error), message: error.message };
  }

  const answer = errorBody(error);
  const status = errorStatus(error);
  const code = errorCode(error);
  const refused = status !== null && status >= 400 && status < 500 && status !== 408;
  if (answer && (refused || code !== "validation_failed")) {
    const message = answer.error?.message;
    return {
      code,
      message:
        typeof message === "string" && message.trim()
          ? message
          : t("checkout.features.sessions.api.route.request.failed"),
    };
  }

  // Another change of the same checkout was saved first, so this one was not.
  if (error instanceof Error && code === "concurrency_conflict") {
    return { code, message: t("checkout.features.sessions.api.route.changed.meanwhile") };
  }

  throw error;
}

const savedCheckoutInstrumentUnavailableCode = "saved_checkout_instrument_unavailable" as const;
const paymentStartPendingCode = "payment_start_pending" as const;
const marketplaceCheckoutFeePolicyVersion = "marketplace-checkout-fee-v1";
const checkoutPaymentMethodCategories = ["card", "bank-account", "platform-credit"] as const;
const paymentOrderNotFoundPattern = /^Order ord_[0-9A-Za-z_:-]+ was not found\.$/;
const paymentOrderPendingReservationPattern =
  /^Order ord_[0-9A-Za-z_:-]+ is not eligible for payment in status pending-reservation\.$/;
const paymentOrderReadinessPendingCodes = new Set(["order_input_not_ready", "order_not_payment_ready"]);

type CheckoutPaymentMethodCategory = (typeof checkoutPaymentMethodCategories)[number];

function normalizeSavedCheckoutInstrumentId(value: unknown) {
  if (value === null || value === undefined) {
    return null;
  }

  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeCheckoutPaymentMethodCategory(value: unknown): CheckoutPaymentMethodCategory {
  return checkoutPaymentMethodCategories.includes(value as CheckoutPaymentMethodCategory)
    ? (value as CheckoutPaymentMethodCategory)
    : "card";
}

function paymentMethodCategoryFromQuoteFingerprint(fingerprint: string | null): CheckoutPaymentMethodCategory | null {
  if (!fingerprint) {
    return null;
  }

  const [policyVersion, paymentMethodCategory] = fingerprint.split("|");
  if (policyVersion !== marketplaceCheckoutFeePolicyVersion) {
    return null;
  }

  return checkoutPaymentMethodCategories.includes(paymentMethodCategory as CheckoutPaymentMethodCategory)
    ? (paymentMethodCategory as CheckoutPaymentMethodCategory)
    : null;
}

function selectedPaymentMethodMatchesQuote(
  paymentMethodCategory: CheckoutPaymentMethodCategory,
  marketplaceCheckoutFeeQuoteFingerprint: string | null,
) {
  const quotedPaymentMethodCategory = paymentMethodCategoryFromQuoteFingerprint(marketplaceCheckoutFeeQuoteFingerprint);
  return !quotedPaymentMethodCategory || quotedPaymentMethodCategory === paymentMethodCategory;
}

function paymentQuoteRequiredResponse() {
  return {
    error: {
      code: "payment_quote_required",
      message: t("checkout.features.sessions.api.route.payment.quote.required"),
    },
  };
}

function paymentQuoteRequiredFromStaleFeeQuote(error: unknown, writeSources: readonly unknown[] = []) {
  if (
    typeof error !== "object" ||
    error === null ||
    !("status" in error) ||
    error.status !== 409 ||
    !("body" in error) ||
    readApiErrorCode(error.body) !== "fee_quote_stale"
  ) {
    return null;
  }

  const body = error.body;
  const providerQuote =
    body && typeof body === "object" && "marketplace_checkout_fee" in body
      ? (body as { marketplace_checkout_fee?: unknown }).marketplace_checkout_fee
      : null;

  return {
    ...paymentQuoteRequiredResponse(),
    ...(providerQuote ? { marketplace_checkout_fee: providerQuote } : {}),
    ...checkoutCommitMetadataFromSources(writeSources),
  };
}

function paymentStartPendingFromMissingOrder(error: unknown, writeSources: readonly unknown[] = []) {
  const status = errorStatus(error);
  const code = readApiErrorCode(errorBody(error));
  if (status === 503 && code === "projection_freshness_timeout") {
    return {
      error: {
        code: paymentStartPendingCode,
        message: t("checkout.features.sessions.api.route.payment.start.pending"),
      },
      ...checkoutCommitMetadataFromSources(writeSources),
    };
  }

  if (status === 400 && paymentOrderReadinessPendingCodes.has(code ?? "")) {
    return {
      error: {
        code: paymentStartPendingCode,
        message: t("checkout.features.sessions.api.route.payment.start.pending"),
      },
      ...checkoutCommitMetadataFromSources(writeSources),
    };
  }

  if (status !== 400 || (code !== "validation_failed" && code !== "not_found")) {
    return null;
  }

  const message = errorBodyMessage(error);
  if (!paymentOrderNotFoundPattern.test(message) && !paymentOrderPendingReservationPattern.test(message)) {
    return null;
  }

  return {
    error: {
      code: paymentStartPendingCode,
      message: t("checkout.features.sessions.api.route.payment.start.pending"),
    },
    ...checkoutCommitMetadataFromSources(writeSources),
  };
}

function assertSavedInstrumentAllowed(
  actor: CheckoutApiEnv["Variables"]["actor"],
  savedCheckoutInstrumentId: string | null,
  savePaymentMethodForFuture: boolean,
) {
  if (actor?.roleKey === "guest-buyer" && (savedCheckoutInstrumentId || savePaymentMethodForFuture)) {
    throw new CheckoutDomainError(
      "Saved payment methods are available after sign-in. Continue with card payment.",
      savedCheckoutInstrumentUnavailableCode,
    );
  }
}

function checkoutSessionStartedResponse(result: CheckoutSessionCreateResult) {
  const commitEventIds = [...(result.commitEventIds ?? [])];
  const commitPositions = [...(result.commitPositions ?? [])];
  return {
    session_id: result.sessionId,
    status: "started",
    ...(result.commitPosition ? { commitPosition: result.commitPosition } : {}),
    ...(commitEventIds.length > 0 ? { commitEventIds } : {}),
    ...(commitPositions.length > 0 ? { commitPositions } : {}),
  };
}

type CommitMetadata = Readonly<{
  commitPosition?: string;
  commitEventIds?: readonly string[];
  commitPositions?: readonly SourceCommitPosition[];
}>;

function orderingCommitPositionsFromSource(source: unknown): SourceCommitPosition[] {
  const metadata = commitMetadataFromSource(source);
  return (metadata?.commitPositions ?? []).filter((position) => position.sourceContextName === "ordering");
}

function paymentOrderInputFreshnessSource(session: CheckoutSessionRow, orderCreationWriteResult: unknown) {
  const orderingCommitPositions =
    orderCreationWriteResult === undefined
      ? [...session.order_write_commit_positions]
      : orderingCommitPositionsFromSource(orderCreationWriteResult);

  return orderingCommitPositions.length > 0
    ? {
        commandReceipt: {
          commitEventIds: [...new Set(orderingCommitPositions.flatMap((position) => position.eventIds))],
          commitPositions: orderingCommitPositions,
        },
      }
    : orderCreationWriteResult;
}

/**
 * The orders are the last thing a session records before its payment. Once they are older than a receipt lives, a retry
 * takes what Payments has, so a buyer can still pay while Payments rebuilds its copy.
 */
function ordersWereJustCreated(session: CheckoutSessionRow) {
  return Date.now() - Date.parse(session.updated_at) <= DEFAULT_FRESH_WRITE_MAX_AGE_MS;
}

function maxCommitPosition(left: string | undefined, right: string | undefined) {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  return BigInt(right) > BigInt(left) ? right : left;
}

function commitMetadataFromSource(source: unknown): CommitMetadata | null {
  const commandReceipt = getMutationResultCommandReceipt(source);
  if (commandReceipt) {
    return commandReceipt;
  }

  if (typeof source !== "object" || source === null) {
    return null;
  }

  const candidate = source as Partial<CommitMetadata>;
  if (
    typeof candidate.commitPosition !== "string" &&
    !Array.isArray(candidate.commitEventIds) &&
    !Array.isArray(candidate.commitPositions)
  ) {
    return null;
  }

  return candidate;
}

function checkoutCommitMetadataFromSources(sources: readonly unknown[]): CommitMetadata {
  let commitPosition: string | undefined;
  const commitEventIds = new Set<string>();
  const commitPositions = new Map<string, SourceCommitPosition>();

  for (const source of sources) {
    const metadata = commitMetadataFromSource(source);
    commitPosition = maxCommitPosition(commitPosition, metadata?.commitPosition);

    for (const eventId of metadata?.commitEventIds ?? []) {
      commitEventIds.add(eventId);
    }

    for (const position of metadata?.commitPositions ?? []) {
      const current = commitPositions.get(position.sourceContextName);
      if (!current) {
        commitPositions.set(position.sourceContextName, position);
        continue;
      }

      commitPositions.set(position.sourceContextName, {
        sourceContextName: position.sourceContextName,
        maxGlobalPosition:
          maxCommitPosition(current.maxGlobalPosition, position.maxGlobalPosition) ?? position.maxGlobalPosition,
        eventIds: mergeCommitEventIds(current.eventIds, position.eventIds),
      });
    }
  }

  const mergedCommitPositions = [...commitPositions.values()].sort((left, right) =>
    left.sourceContextName.localeCompare(right.sourceContextName),
  );

  return {
    ...(commitPosition ? { commitPosition } : {}),
    ...(commitEventIds.size > 0 ? { commitEventIds: [...commitEventIds] } : {}),
    ...(mergedCommitPositions.length > 0 ? { commitPositions: mergedCommitPositions } : {}),
  };
}

function parseShippingAddress(value: unknown) {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    shippingAddressId: parseOptionalTypedIdBoundary(source.shippingAddressId, "adr", "shippingAddressId") ?? null,
    name: source.name === null || source.name === undefined ? "" : String(source.name),
    company: source.company === null || source.company === undefined ? null : String(source.company),
    line1: String(source.line1 ?? ""),
    line2: source.line2 === null || source.line2 === undefined ? null : String(source.line2),
    city: String(source.city ?? ""),
    state: String(source.state ?? ""),
    postalCode: String(source.postalCode ?? ""),
    country: String(source.country ?? "US"),
    phone: source.phone === null || source.phone === undefined ? null : String(source.phone),
    email: source.email === null || source.email === undefined ? null : String(source.email),
  };
}

function parseOptionalShippingAddress(value: unknown) {
  return value === null || value === undefined ? null : parseShippingAddress(value);
}

function parseAddressVerificationDecision(value: unknown) {
  return value === "accept-suggested" || value === "keep-original" ? value : null;
}

function addressVerificationChoiceResponse(
  choice: Extract<Awaited<ReturnType<CheckoutSessionServices["verifyShippingAddress"]>>, { status: "choice-required" }>,
) {
  return {
    error: {
      code: "address_standardization_suggested",
      message: t("checkout.features.sessions.api.route.address.standardization.suggested"),
    },
    suggestedAddress: choice.suggestedAddress,
    verification: choice.verification,
    messages: choice.messages,
  };
}

function normalizePreviewShippingOption(value: unknown, fallback: CheckoutSessionRow["shipping_option"]) {
  return value === "priority" || value === "expedited" || value === "standard" ? value : fallback;
}

function sessionHasCommittedCheckoutSideEffects(session: CheckoutSessionRow) {
  return Boolean(
    session.cancelled_at ||
    session.payment_id ||
    session.submitted_offer_id ||
    (Array.isArray(session.order_ids) && session.order_ids.length > 0),
  );
}

/** A confirm's authenticity choice, read as the authenticity-check-opt-in route reads its body. */
function parseFinalAuthenticityCheckOptIn(value: unknown) {
  if (!value || typeof value !== "object") {
    return null;
  }
  const choice = value as { selected?: unknown; quoteFingerprint?: unknown };
  return {
    selected: choice.selected === true,
    quoteFingerprint:
      typeof choice.quoteFingerprint === "string" && choice.quoteFingerprint.trim() ? choice.quoteFingerprint : null,
  };
}

function fulfillmentPreviewRevisionRequired() {
  return new CheckoutDomainError("Fulfillment preview must include a revision.", "fulfillment_preview_required");
}

/** Records Ordering's own preview. A preview posted by the caller is never read. */
async function recordCheckoutFulfillmentPreviewSnapshot(
  request: Request,
  services: CheckoutSessionServices,
  session: CheckoutSessionRow,
  accountId: AccountId,
  context: NonNullable<CheckoutApiEnv["Variables"]["context"]>,
  options: Readonly<{
    /** The preview this request already read from Ordering. */
    orderingPreview?: CheckoutFulfillmentPreview | null;
    fulfillmentPreviewRevision?: string | null;
    shippingOption?: CheckoutSessionRow["shipping_option"];
    shippingAddress?: CheckoutSessionRow["shipping_address"];
  }> = {},
) {
  const orderingPreview =
    options.orderingPreview ??
    (await previewCheckoutFulfillmentThroughOrdering(request, session, {
      shippingOption: options.shippingOption,
      shippingAddress: options.shippingAddress,
    }));
  const fulfillmentPreviewRevision =
    options.fulfillmentPreviewRevision?.trim() || String(orderingPreview?.revision ?? "").trim();

  if (!fulfillmentPreviewRevision) {
    throw fulfillmentPreviewRevisionRequired();
  }

  return services.recordFulfillmentPreview(
    {
      sessionId: session.session_id,
      accountId,
      fulfillmentPreviewRevision,
      fulfillmentPreviewSnapshot: orderingPreview,
    },
    context,
  );
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }

  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableStringify(nested)}`)
      .join(",")}}`;
  }

  return JSON.stringify(value) ?? "null";
}

function presentedCheckoutEntryAttemptKey(...values: unknown[]) {
  for (const value of values) {
    if (value === null || value === undefined) {
      continue;
    }

    const normalized = String(value).trim();
    if (normalized) {
      return normalized;
    }
  }

  return null;
}

function checkoutAttemptRequiredResponse() {
  return {
    error: {
      code: "checkout_attempt_required",
      message: t("checkout.features.sessions.api.route.entry.attempt.required"),
    },
  };
}

function checkoutAttemptConflictResponse() {
  return {
    error: {
      code: "checkout_attempt_conflict",
      message: t("checkout.features.sessions.api.route.entry.attempt.conflict"),
    },
  };
}

/**
 * The deterministic Session id one keyed entry opens. Unchanged by the entry
 * attempt, so a Session opened before attempts were recorded still
 * replays through it; a keyless cart entry keeps its server-issued readiness
 * snapshot scope.
 */
function checkoutEntrySessionId(params: {
  accountId: AccountId;
  entryAttemptKey: string | null;
  source: CheckoutEntrySource;
  shippingOption: string;
  optimizationGoal: CheckoutEntryOptimizationGoal;
}): CheckoutSessionId | undefined {
  const idempotencyScope =
    params.entryAttemptKey ?? (params.source.type === "cart" ? params.source.readinessSnapshotId : null);
  if (!idempotencyScope) {
    return undefined;
  }

  const digest = createHash("sha256")
    .update(
      stableStringify({
        schema: "checkout.entry-idempotency.v1",
        accountId: params.accountId,
        entryAttemptKey: params.entryAttemptKey,
        source: params.source,
        shippingOption: params.shippingOption,
        optimizationGoal: params.optimizationGoal,
      }),
    )
    .digest("hex")
    .slice(0, 32);
  return `chk_${digest}` as CheckoutSessionId;
}

function buyNowPreflightSessionId(params: {
  accountId: AccountId;
  source: CheckoutEntrySource;
  shippingOption: string;
  optimizationGoal: CheckoutEntryOptimizationGoal;
}) {
  const digest = createHash("sha256")
    .update(
      stableStringify({
        schema: "checkout.buy-now-preflight.v1",
        accountId: params.accountId,
        source: params.source,
        shippingOption: params.shippingOption,
        optimizationGoal: params.optimizationGoal,
      }),
    )
    .digest("hex")
    .slice(0, 32);
  return `chk_${digest}`;
}

/** Notes a payment Payments already has. Another confirm may note it at the same moment; it is kept once. */
async function recordStartedPayment(
  services: Pick<CheckoutSessionServices, "recordPaymentStarted">,
  {
    context,
    ...started
  }: Readonly<{ sessionId: string; accountId: AccountId; paymentId: string }> & {
    readonly context: Parameters<CheckoutSessionServices["recordPaymentStarted"]>[1];
  },
) {
  try {
    return await services.recordPaymentStarted(started, context);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "concurrency_conflict") throw error;
    return services.recordPaymentStarted(started, context);
  }
}

export function createAccountCheckoutSessionRoutes(
  services: CheckoutSessionServices,
  checkoutObservabilityTelemetry?: CheckoutObservabilityTelemetry,
) {
  const app = new Hono<CheckoutApiEnv>();

  app.post("/checkout-sessions", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.context.missing"),
          },
        },
        401,
      );
    }

    const body = await c.req.json();
    const entry = checkoutEntryPayload(body, c.req.header("x-checkout-anonymous-cart-id"));
    const { shippingOption, optimizationGoal } = entry;
    if (entry.source.type === "offer-intent" && access.actor.roleKey === "guest-buyer") {
      return c.json(
        {
          error: {
            code: "account_registration_required",
            message: t("checkout.features.sessions.api.route.register.or.sign.in.before.placing.purchase.intent"),
          },
        },
        403,
      );
    }
    const offerRefusal = entry.source.type === "offer-intent" ? offerSubmissionRefusal(access.actor) : null;
    if (offerRefusal) {
      return c.json(offerRefusal, 403);
    }

    // Every entry caller sends one caller-created key per deliberate
    // submission. A malformed key never opens a Session, and only a keyless
    // cart entry keeps its server-issued readiness snapshot scope.
    const presentedEntryAttemptKey = presentedCheckoutEntryAttemptKey(
      body.entryAttemptKey,
      c.req.header("idempotency-key"),
      c.req.header("x-idempotency-key"),
      c.req.header("x-checkout-entry-attempt-key"),
    );
    const entryAttemptKey = checkoutEntryAttemptKey(presentedEntryAttemptKey);
    if ((presentedEntryAttemptKey && !entryAttemptKey) || (!entryAttemptKey && entry.source.type !== "cart")) {
      return c.json(checkoutAttemptRequiredResponse(), 400);
    }
    const entryAttempt: CheckoutEntryAttempt | undefined = entryAttemptKey
      ? { attemptId: entryAttemptKey, requestHash: await computeCheckoutEntryRequestHash(entry) }
      : undefined;
    const sessionIdOverride = checkoutEntrySessionId({
      accountId: access.actor.accountId as AccountId,
      entryAttemptKey,
      source: entry.source,
      shippingOption,
      optimizationGoal,
    });

    try {
      // The same key and payload returns the first Session before any read or
      // owner call; a changed payload is a conflict. Neither appends.
      const replayed = entryAttempt
        ? await services.resolveEntryAttempt({ accountId: access.actor.accountId as AccountId, entryAttempt })
        : null;
      if (replayed) {
        return c.json(checkoutSessionStartedResponse(replayed), 201);
      }

      if (entry.source.type === "cart") {
        const { presentedAnonymousCartId, readinessSnapshotId, readinessSourceRevision, readinessDecisions } =
          entry.source;
        const result = await services.createFromCart(
          {
            accountId: access.actor.accountId as AccountId,
            ...(presentedAnonymousCartId ? { presentedAnonymousCartId } : {}),
            shippingOption,
            optimizationGoal,
            readinessSnapshotId,
            readinessSourceRevision,
            readinessDecisions,
            ...(access.actor.roleKey === "guest-buyer" ? { maxCartLines: GUEST_CHECKOUT_MAX_CART_LINES } : {}),
            sessionIdOverride,
            entryAttempt,
          },
          context,
        );
        try {
          const session = await services.getSession(result.sessionId, access.actor.accountId);
          if (!session || sessionHasCommittedCheckoutSideEffects(session)) {
            return c.json(checkoutSessionStartedResponse(result), 201);
          }

          // The first preview is computed for the address the page will send, so Pay now matches it.
          const fulfillmentPreviewResult = await recordCheckoutFulfillmentPreviewSnapshot(
            c.req.raw,
            services,
            session,
            access.actor.accountId as AccountId,
            context,
            {
              shippingAddress:
                session.shipping_address ??
                (await services.firstPreviewShippingAddress(access.actor.accountId as AccountId)),
            },
          );
          return c.json(
            checkoutSessionStartedResponse({
              ...result,
              ...checkoutCommitMetadataFromSources([result, fulfillmentPreviewResult]),
            }),
            201,
          );
        } catch (error) {
          // Without a preview this checkout can never be paid, so the buyer hears it now. After any other
          // failure the checkout page asks for the preview again.
          if (errorCode(error) === CART_TOO_LARGE) throw error;
          return c.json(checkoutSessionStartedResponse(result), 201);
        }
      }

      // Older callers still send a title and summary with the source. They are not read: the services
      // below take a line's words from Checkout's catalog copy.
      if (entry.source.type === "offer-intent") {
        const { catalogItemId, productId, selectedOptions, offerPriceAmount, offerPriceCurrencyCode, quantity } =
          entry.source;
        const result = await services.createOfferIntent(
          {
            accountId: access.actor.accountId as AccountId,
            catalogItemId,
            productId,
            selectedOptions,
            offerPriceAmount,
            offerPriceCurrencyCode,
            quantity,
            optimizationGoal,
            shippingOption,
            sessionIdOverride,
            entryAttempt,
          },
          context,
        );
        return c.json(checkoutSessionStartedResponse(result), 201);
      }

      const buyNowSource = entry.source;
      const { listingId, catalogItemId, productId, selectedOptions, quantity, lockedListingId, sellerPreferenceId } =
        buyNowSource;
      if (!lockedListingId) {
        throw unresolvedFulfillmentError();
      }
      const buyNowShippingOption = shippingOption as "standard" | "expedited" | "priority";
      const prepared = await prepareBuyNowCheckout({
        request: c.req.raw,
        services,
        accountId: access.actor.accountId as AccountId,
        listing: {
          listingId,
          catalogItemId,
          productId,
          selectedOptions,
        },
        quantity,
        context,
        sessionIdOverride,
        entryAttempt,
        preflightSessionId: buyNowPreflightSessionId({
          accountId: access.actor.accountId as AccountId,
          source: buyNowSource,
          shippingOption,
          optimizationGoal,
        }),
        lockedListingId,
        sellerPreferenceId,
        shippingOption: buyNowShippingOption,
        optimizationGoal,
        previewShippingAddress: await services.firstPreviewShippingAddress(access.actor.accountId as AccountId),
      });
      return c.json(
        checkoutSessionStartedResponse({ ...prepared, ...checkoutCommitMetadataFromSources(prepared.writeSources) }),
        201,
      );
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal.code === "checkout_attempt_conflict") {
        return c.json(checkoutAttemptConflictResponse(), 409);
      }
      recordUnassignedFulfillmentFailure(checkoutObservabilityTelemetry, access.actor, refusal.code);
      return c.json({ error: refusal }, 400);
    }
  });

  app.get("/checkout-sessions/:sessionId", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    let session: Awaited<ReturnType<CheckoutSessionServices["getSession"]>>;
    try {
      session = await services.getSession(c.req.param("sessionId"), access.actor.accountId);
    } catch (error) {
      if (error instanceof CheckoutDomainError) {
        const code = errorCode(error);
        recordActiveSessionStaleRecovery(checkoutObservabilityTelemetry, access.actor, code);
        return c.json({ error: { code, message: errorMessage(error) } }, 400);
      }

      throw error;
    }

    if (!session) {
      return c.json(
        { error: { code: "not_found", message: t("checkout.features.sessions.api.route.checkout.session.not.found") } },
        404,
      );
    }

    recordBuyCheckoutReviewRendered(checkoutObservabilityTelemetry, access.actor, session);
    recordSplitGroupSummaryRendered(checkoutObservabilityTelemetry, access.actor, session);
    return c.json(session);
  });

  app.get("/checkout-payment-summaries/:paymentId", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const paymentSummary = await services.getPaymentSummary(c.req.param("paymentId"), access.actor.accountId);
    if (!paymentSummary) {
      return c.json(
        { error: { code: "not_found", message: t("checkout.features.sessions.api.route.payment.summary.not.found") } },
        404,
      );
    }

    return c.json(paymentSummary);
  });

  app.get("/checkout-sessions/:sessionId/payment-confirmation", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const paymentConfirmation = await services.getPaymentConfirmation(c.req.param("sessionId"), access.actor.accountId);
    if (!paymentConfirmation) {
      return c.json(
        { error: { code: "not_found", message: t("checkout.features.sessions.api.route.payment.summary.not.found") } },
        404,
      );
    }

    return c.json(paymentConfirmation);
  });

  app.get("/checkout-payment-affordances", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const instruments = await services.listSavedPaymentInstruments(access.actor.accountId as AccountId);
    return c.json({ items: instruments });
  });

  app.post("/checkout-sessions/:sessionId/shipping-option", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.context.missing.2"),
          },
        },
        401,
      );
    }

    const body = await c.req.json();

    try {
      await services.selectShippingOption(
        {
          sessionId: c.req.param("sessionId"),
          accountId: access.actor.accountId as AccountId,
          shippingOption: String(body.shippingOption ?? "standard"),
        },
        context,
      );
      return c.json({
        session_id: c.req.param("sessionId"),
        status: "shipping-option-selected",
      });
    } catch (error) {
      return c.json({ error: refusalOf(error) }, 400);
    }
  });

  app.post("/checkout-sessions/:sessionId/authenticity-check-opt-in", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.context.missing.4"),
          },
        },
        401,
      );
    }

    const body = await c.req.json();

    try {
      await services.selectAuthenticityCheckOptIn(
        {
          sessionId: c.req.param("sessionId"),
          accountId: access.actor.accountId as AccountId,
          selected: body.selected === true,
          quoteFingerprint:
            typeof body.quoteFingerprint === "string" && body.quoteFingerprint.trim() ? body.quoteFingerprint : null,
        },
        context,
      );
      return c.json({
        session_id: c.req.param("sessionId"),
        status: "authenticity-check-opt-in-selected",
      });
    } catch (error) {
      return c.json({ error: refusalOf(error) }, 400);
    }
  });

  app.post("/checkout-sessions/:sessionId/shipping-address", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.context.missing.2"),
          },
        },
        401,
      );
    }

    const body = await c.req.json().catch(() => ({}));

    try {
      const verification = await services.verifyShippingAddress(
        parseShippingAddress(body.shippingAddress),
        parseAddressVerificationDecision(body.addressVerificationDecision),
      );
      if (verification.status === "choice-required") {
        return c.json(addressVerificationChoiceResponse(verification), 409);
      }
      await services.setShippingAddress(
        {
          sessionId: c.req.param("sessionId"),
          accountId: access.actor.accountId as AccountId,
          shippingAddress: verification.shippingAddress,
          addressVerificationDecision: parseAddressVerificationDecision(body.addressVerificationDecision),
        },
        context,
      );
      return c.json({
        session_id: c.req.param("sessionId"),
        status: "shipping-address-selected",
      });
    } catch (error) {
      return c.json({ error: refusalOf(error) }, 400);
    }
  });

  app.post("/checkout-sessions/:sessionId/fulfillment-preview", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.context.missing.2"),
          },
        },
        401,
      );
    }

    const sessionId = c.req.param("sessionId");
    const parsedBody = await c.req.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === "object" ? (parsedBody as Record<string, unknown>) : {};
    const fulfillmentPreviewRevision =
      typeof body.fulfillmentPreviewRevision === "string" ? body.fulfillmentPreviewRevision.trim() : "";

    try {
      const session = await services.getSession(sessionId, access.actor.accountId);
      if (!session) {
        return c.json(
          {
            error: {
              code: "not_found",
              message: t("checkout.features.sessions.api.route.checkout.session.not.found"),
            },
          },
          404,
        );
      }

      const hasReviewInput = "shippingOption" in body || "shippingAddress" in body;
      if (!fulfillmentPreviewRevision && !hasReviewInput) {
        throw fulfillmentPreviewRevisionRequired();
      }
      const result =
        fulfillmentPreviewRevision && !hasReviewInput
          ? await services.recordFulfillmentPreview(
              {
                sessionId,
                accountId: access.actor.accountId as AccountId,
                fulfillmentPreviewRevision,
              },
              context,
            )
          : await recordCheckoutFulfillmentPreviewSnapshot(
              c.req.raw,
              services,
              session,
              access.actor.accountId as AccountId,
              context,
              {
                fulfillmentPreviewRevision,
                shippingOption: normalizePreviewShippingOption(body.shippingOption, session.shipping_option),
                shippingAddress:
                  "shippingAddress" in body
                    ? parseOptionalShippingAddress(body.shippingAddress)
                    : session.shipping_address,
              },
            );
      return c.json({
        session_id: sessionId,
        status: "fulfillment-preview-recorded",
        ...checkoutCommitMetadataFromSources([result]),
      });
    } catch (error) {
      return c.json({ error: refusalOf(error) }, 400);
    }
  });

  app.post("/checkout-sessions/:sessionId/optimization-goal", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.context.missing.2"),
          },
        },
        401,
      );
    }

    const body = await c.req.json();

    try {
      await services.selectOptimizationGoal(
        {
          sessionId: c.req.param("sessionId"),
          accountId: access.actor.accountId as AccountId,
          optimizationGoal: parseCheckoutEntryOptimizationGoal(body.optimizationGoal),
        },
        context,
      );
      return c.json({
        session_id: c.req.param("sessionId"),
        status: "optimization-goal-selected",
      });
    } catch (error) {
      return c.json({ error: refusalOf(error) }, 400);
    }
  });

  app.post("/checkout-sessions/:sessionId/cancel", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.context.missing.2"),
          },
        },
        401,
      );
    }

    try {
      const result = await cancelCheckout(
        c.req.raw,
        services,
        { sessionId: c.req.param("sessionId"), accountId: access.actor.accountId as AccountId },
        context,
      );
      return c.json({
        session_id: result.sessionId,
        status: result.status,
        cancelled_at: result.session.cancelled_at ?? null,
        released_reservation_ids: result.releasedReservations.map((reservation) => reservation.holdId),
        ...checkoutCommitMetadataFromSources([result]),
      });
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal.code === "checkout_session_not_cancellable") {
        return c.json({ error: refusal }, 409);
      }
      if (refusal.message === "Checkout session not found.") {
        return c.json(
          {
            error: {
              code: "not_found",
              message: t("checkout.features.sessions.api.route.checkout.session.not.found.2"),
            },
          },
          404,
        );
      }
      return c.json({ error: refusal }, 400);
    }
  });

  app.post("/checkout-sessions/:sessionId/confirm", async (c) => {
    const access = requireCheckoutAccess(c);
    if (access.response) {
      return access.response;
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("checkout.features.sessions.api.route.authentication.context.missing.3"),
          },
        },
        401,
      );
    }

    // A guest orders and pays only once Auth holds its contact, checked before anything is read or written.
    if (requiresBoundGuestContact(access.actor)) {
      const authority = await readGuestContactAuthorityThroughAuth(c.req.raw);
      if (authority.state !== "bound") {
        return c.json(
          {
            error: {
              code: "guest_contact_required",
              message: t("checkout.features.sessions.api.route.guest.contact.required"),
            },
          },
          409,
        );
      }
    }

    const sessionId = c.req.param("sessionId");
    const body = await c.req.json().catch(() => ({}));
    const requestedBalanceCreditAmount = normalizeRequestedBalanceCreditAmount(body.requestedBalanceCreditAmount);
    const paymentMethodCategory = normalizeCheckoutPaymentMethodCategory(body.paymentMethodCategory);
    const savedCheckoutInstrumentId = normalizeSavedCheckoutInstrumentId(body.savedCheckoutInstrumentId);
    const marketplaceCheckoutFeeQuoteFingerprint =
      typeof body.marketplaceCheckoutFeeQuoteFingerprint === "string"
        ? body.marketplaceCheckoutFeeQuoteFingerprint
        : null;
    const fulfillmentPreviewRevision =
      typeof body.fulfillmentPreviewRevision === "string" ? body.fulfillmentPreviewRevision : null;
    const acknowledgedMaterialChanges = body.acknowledgedMaterialChanges === true;
    const savePaymentMethodForFuture =
      body.savePaymentMethodForFuture === true && access.actor.roleKey !== "guest-buyer" && !savedCheckoutInstrumentId;
    const requestedSavePaymentMethodForFuture = body.savePaymentMethodForFuture === true;
    // Shipping and authenticity choices sent with confirm are written here rather than before it,
    // so a confirm the guard above refuses has written nothing.
    const finalShippingOption = typeof body.shippingOption === "string" ? body.shippingOption : null;
    const finalAuthenticityCheckOptIn = parseFinalAuthenticityCheckOptIn(body.authenticityCheckOptIn);
    const confirmationInput = {
      shippingAddress:
        body.shippingAddress === null || body.shippingAddress === undefined
          ? null
          : parseShippingAddress(body.shippingAddress),
      fulfillmentPreviewRevision,
      acknowledgedMaterialChanges,
      paymentMethodCategory,
      savedCheckoutInstrumentId,
      requestedBalanceCreditAmount,
      marketplaceCheckoutFeeQuoteFingerprint,
      savePaymentMethodForFuture,
    };
    const writeSources: unknown[] = [];
    let deferredPaymentRecorded = false;
    const fulfillmentPreviewStale = (staleSession: CheckoutSessionRow) => {
      recordChangedEconomicsReview(
        checkoutObservabilityTelemetry,
        access.actor,
        staleSession,
        "fulfillment-preview-stale",
      );
      return c.json(
        {
          error: {
            code: "fulfillment_preview_stale",
            message: t("checkout.features.sessions.api.route.fulfillment.preview.stale"),
          },
        },
        409,
      );
    };

    try {
      assertNoUnsupportedCustomerEconomicsInput(body);
      assertSavedInstrumentAllowed(access.actor, savedCheckoutInstrumentId, requestedSavePaymentMethodForFuture);
      if (!selectedPaymentMethodMatchesQuote(paymentMethodCategory, marketplaceCheckoutFeeQuoteFingerprint)) {
        return c.json(paymentQuoteRequiredResponse(), 409);
      }
      let session = await services.getSession(sessionId, access.actor.accountId);
      if (!session) {
        return c.json(
          {
            error: {
              code: "not_found",
              message: t("checkout.features.sessions.api.route.checkout.session.not.found.2"),
            },
          },
          404,
        );
      }

      const offerRefusal = session.source_type === "offer-intent" ? offerSubmissionRefusal(access.actor) : null;
      if (offerRefusal) {
        return c.json(offerRefusal, 403);
      }

      const confirmationTokenId = body.confirmationTokenId;
      if (
        confirmationTokenId != null &&
        (!isPaymentConfirmationTokenId(confirmationTokenId) ||
          savedCheckoutInstrumentId ||
          paymentMethodCategory !== "card" ||
          session.source_type === "offer-intent")
      ) {
        return c.json(
          {
            error: {
              code: "invalid_payment_confirmation",
              message: t("checkout.routes.checkoutSession.payment.details.required"),
            },
          },
          400,
        );
      }

      // A confirm that changes an input a recorded side effect was bound to is
      // refused with the Session as it stands, before any owner call.
      const binding = checkoutConfirmationBinding(confirmationInput, session);
      if (session.order_ids.length > 0 || session.payment_id) {
        const recorded = await services.getConfirmationBinding(sessionId, access.actor.accountId as AccountId);
        if (recorded && changedCheckoutConfirmationBinding(session, recorded, binding)) {
          return c.json(
            {
              error: {
                code: "checkout_confirmation_changed",
                message: t("checkout.features.sessions.api.route.confirmation.changed"),
              },
              session,
            },
            409,
          );
        }
      }

      // A confirmation that would still start a payment is refused before any owner write, the
      // committed orders' retained cart cleanup included; a paid, cancelled or offer Session replays.
      if (checkoutConfirmationNeedsPaymentStart(session)) {
        const paymentStartRefusal = checkoutPaymentStartRefusal(access.actor);
        if (paymentStartRefusal) {
          return c.json(paymentStartRefusal, 403);
        }
      }

      if (session.order_ids.length > 0) {
        const cleanupResult = await services.resumeOrderCartCleanup(
          { sessionId, accountId: access.actor.accountId as AccountId },
          context,
        );
        writeSources.push(cleanupResult);
        session = cleanupResult.session;
      }

      if (session.payment_id) {
        recordConfirmationPendingHandoff(
          checkoutObservabilityTelemetry,
          access.actor,
          session,
          "payment-already-started",
        );
        return c.json({
          payment_id: session.payment_id,
          order_ids: session.order_ids,
          status: "confirmed",
          ...checkoutCommitMetadataFromSources(writeSources),
        });
      }

      if (session.cancelled_at) {
        return c.json({
          status: "cancelled",
          session,
        });
      }

      if (session.submitted_offer_id) {
        return c.json({
          offer_id: session.submitted_offer_id,
          status: "purchase-intent-submitted",
          session,
        });
      }

      // An earlier confirm may have started the payment without this checkout hearing of it. Payments says
      // so by the checkout's own id; then nothing is asked for again. The details of that confirm are not
      // known here, so none are bound to it.
      if (session.order_ids.length > 0) {
        const start = await readCheckoutPaymentStartThroughPayments(c.req.raw, sessionId);
        if (start.state === "recorded") {
          const started = await recordStartedPayment(services, {
            sessionId,
            accountId: access.actor.accountId as AccountId,
            paymentId: start.paymentId,
            context,
          });
          writeSources.push(started);
          recordConfirmationPendingHandoff(
            checkoutObservabilityTelemetry,
            access.actor,
            started.session,
            "payment-already-started",
          );
          return c.json({
            payment_id: started.session.payment_id,
            order_ids: started.session.order_ids,
            status: "confirmed",
            session: started.session,
            ...checkoutCommitMetadataFromSources(writeSources),
          });
        }
      }

      if (session.order_ids.length === 0 && finalShippingOption !== null) {
        const shippingOptionResult = await services.selectShippingOption(
          { sessionId, accountId: access.actor.accountId as AccountId, shippingOption: finalShippingOption },
          context,
        );
        writeSources.push(shippingOptionResult);
        session = shippingOptionResult.session;
      }
      if (session.order_ids.length === 0 && finalAuthenticityCheckOptIn && session.source_type !== "offer-intent") {
        const authenticityCheckOptInResult = await services.selectAuthenticityCheckOptIn(
          { sessionId, accountId: access.actor.accountId as AccountId, ...finalAuthenticityCheckOptIn },
          context,
        );
        writeSources.push(authenticityCheckOptInResult);
        session = authenticityCheckOptInResult.session;
      }

      if (
        session.order_ids.length === 0 &&
        session.fulfillment_preview_revision &&
        fulfillmentPreviewRevision !== session.fulfillment_preview_revision &&
        !acknowledgedMaterialChanges
      ) {
        return fulfillmentPreviewStale(session);
      }

      if (session.order_ids.length === 0) {
        const verification = await services.verifyShippingAddress(
          parseShippingAddress(body.shippingAddress),
          parseAddressVerificationDecision(body.addressVerificationDecision),
        );
        if (verification.status === "choice-required") {
          return c.json(addressVerificationChoiceResponse(verification), 409);
        }
        const shippingAddressResult = await services.setShippingAddress(
          {
            sessionId,
            accountId: access.actor.accountId as AccountId,
            shippingAddress: verification.shippingAddress,
            addressVerificationDecision: parseAddressVerificationDecision(body.addressVerificationDecision),
          },
          context,
        );
        writeSources.push(shippingAddressResult);
        session = shippingAddressResult.session;
      }

      if (session.source_type === "offer-intent") {
        const offerSubmission = await submitPurchaseIntentThroughMarketplace(c.req.raw, session);
        const offerResult = await services.recordOfferSubmitted(
          {
            sessionId,
            accountId: access.actor.accountId as AccountId,
            offerId: offerSubmission.offerId,
          },
          context,
        );
        session = offerResult.session;
        return c.json({
          offer_id: offerSubmission.offerId,
          status: "purchase-intent-submitted",
          session,
          ...checkoutCommitMetadataFromSources([offerSubmission.writeResult, offerResult]),
        });
      }

      if (!marketplaceCheckoutFeeQuoteFingerprint) {
        return c.json(paymentQuoteRequiredResponse(), 409);
      }

      let orderIds = [...session.order_ids];
      let orderCreationWriteResult: unknown;
      if (orderIds.length === 0) {
        const readySession = await services.assertReadyForOrderCreation({
          sessionId,
          accountId: access.actor.accountId as AccountId,
        });
        session = readySession;
        orderIds = [...readySession.order_ids];
        if (orderIds.length > 0) {
          const cleanupResult = await services.resumeOrderCartCleanup(
            { sessionId, accountId: access.actor.accountId as AccountId },
            context,
          );
          writeSources.push(cleanupResult);
          session = cleanupResult.session;
          orderIds = [...session.order_ids];
        }
        const recordOrders = async (
          orders: Readonly<{ orderIds: readonly string[]; readyLineKeys: readonly string[]; writeResult?: unknown }>,
        ) => {
          const ordersResult = await services.recordOrdersCreated(
            {
              sessionId,
              accountId: access.actor.accountId as AccountId,
              orderIds: orders.orderIds,
              fulfilledLineKeys: orders.readyLineKeys,
              orderWriteCommitPositions: orderingCommitPositionsFromSource(orders.writeResult),
              orderHash: checkoutConfirmationBinding(confirmationInput, readySession).orderHash,
              fulfillmentPreviewRevision,
              acknowledgedMaterialChanges,
            },
            context,
          );
          writeSources.push(ordersResult);
          session = ordersResult.session;
          orderIds = [...ordersResult.session.order_ids];
        };
        if (orderIds.length === 0 && readySession.checkout_reservations.length > 0) {
          // Holds on record mean an earlier confirm got this far. If it created the orders and lost the
          // answer, they have taken this checkout's stock, and a new preview would call it gone.
          const earlierOrderIds = await findCheckoutOrdersThroughOrdering(c.req.raw, readySession);
          if (earlierOrderIds.length > 0) {
            const quote = await services.getLastRecordedQuote(sessionId, access.actor.accountId);
            await recordOrders({ orderIds: earlierOrderIds, readyLineKeys: quote?.readyLineKeys ?? [] });
          }
        }
        if (orderIds.length === 0) {
          const earlierQuote = await services.getLastRecordedQuote(sessionId, access.actor.accountId);
          let reservingSession = readySession;
          let nextPreview = await previewCheckoutFulfillmentThroughOrdering(c.req.raw, readySession);
          if (earlierQuote && nextPreview?.revision !== earlierQuote.revision) {
            // An earlier confirm may have placed holds and never heard so. This is asked before the new
            // preview is recorded, because only the quote those holds were placed for leads to them.
            const lostHolds = await findUnrecordedCheckoutHolds(c.req.raw, readySession, earlierQuote);
            if (lostHolds.length > 0) {
              const foundResult = await services.recordCheckoutReservations(
                {
                  sessionId,
                  accountId: access.actor.accountId as AccountId,
                  reservations: [...readySession.checkout_reservations, ...lostHolds],
                },
                context,
              );
              writeSources.push(foundResult);
              reservingSession = {
                ...readySession,
                checkout_reservations: foundResult.session.checkout_reservations,
              };
              nextPreview = await previewCheckoutFulfillmentThroughOrdering(c.req.raw, reservingSession);
            }
          }
          // Saving the address cleared the preview. Record what is about to be ordered: Inventory lets a
          // checkout hold only stock its own events name, and the order is created from the same preview.
          const previewResult = await recordCheckoutFulfillmentPreviewSnapshot(
            c.req.raw,
            services,
            reservingSession,
            access.actor.accountId as AccountId,
            context,
            { orderingPreview: nextPreview },
          );
          writeSources.push(previewResult);
          const preview = previewResult.session.fulfillment_preview_snapshot;
          if (!preview) {
            throw fulfillmentPreviewRevisionRequired();
          }
          if (
            fulfillmentPreviewRevision &&
            fulfillmentPreviewRevision !== preview.revision &&
            !acknowledgedMaterialChanges
          ) {
            return fulfillmentPreviewStale(previewResult.session);
          }
          const reservationAttempt = await createCheckoutInventoryReservations(c.req.raw, reservingSession, preview);
          const checkoutReservations = [...reservationAttempt.reservations];
          const recordedReservations = [...reservationAttempt.ended, ...checkoutReservations];
          if (recordedReservations.length > 0) {
            const reservationResult = await services.recordCheckoutReservations(
              {
                sessionId,
                accountId: access.actor.accountId as AccountId,
                reservations: recordedReservations,
              },
              context,
            );
            writeSources.push(reservationResult);
          }
          // Only now, so that the next confirm knows the holds this one did place.
          if (reservationAttempt.failure) throw reservationAttempt.failure.error;
          if (reservationAttempt.unavailableLines.length > 0) {
            return c.json(
              {
                error: {
                  code: "checkout_reservation_unavailable",
                  message: t("checkout.features.sessions.api.route.checkout.reservation.unavailable"),
                },
                unavailableLines: reservationAttempt.unavailableLines,
                ...checkoutCommitMetadataFromSources(writeSources),
              },
              409,
            );
          }
          const checkoutOrders = await createCheckoutOrdersThroughOrdering(c.req.raw, readySession, preview, {
            fulfillmentPreviewRevision,
            acknowledgedMaterialChanges,
            checkoutReservations,
          });
          orderCreationWriteResult = checkoutOrders.writeResult;
          writeSources.push(orderCreationWriteResult);
          await recordOrders(checkoutOrders);
        }
      }

      const orderInputFreshnessSource = paymentOrderInputFreshnessSource(session, orderCreationWriteResult);
      if (orderCreationWriteResult === undefined && orderInputFreshnessSource !== undefined) {
        writeSources.push(orderInputFreshnessSource);
      }

      const payment = await createCheckoutPaymentThroughPayments(
        c.req.raw,
        sessionId,
        orderIds,
        requestedBalanceCreditAmount,
        paymentMethodCategory,
        marketplaceCheckoutFeeQuoteFingerprint,
        savedCheckoutInstrumentId,
        savePaymentMethodForFuture,
        access.actor.roleKey === "guest-buyer" ? "/checkout/payments/:paymentId" : "/account/payments/:paymentId",
        null,
        orderCreationWriteResult !== undefined || ordersWereJustCreated(session)
          ? orderInputFreshnessSource
          : undefined,
        ...(confirmationTokenId ? [{ confirmationTokenId }] : []),
      );
      if (payment.status === "provider-pending" || payment.failure_code === "payment_creation_rejected") {
        const code =
          payment.status === "provider-pending"
            ? confirmationTokenId
              ? "payment_start_ambiguous"
              : "payment_creation_in_progress"
            : "payment_creation_rejected";
        return c.json({ error: { code, message: t("checkout.routes.checkoutSession.payment.has.not.started") } }, 409);
      }
      const paymentId = payment.payment_id;
      deferredPaymentRecorded = Boolean(confirmationTokenId);
      const paymentResult = await services.recordPaymentStarted(
        {
          sessionId,
          accountId: access.actor.accountId as AccountId,
          paymentId,
          paymentHash: binding.paymentHash,
        },
        context,
      );

      session = paymentResult.session;
      recordConfirmationPendingHandoff(checkoutObservabilityTelemetry, access.actor, session, "payment-started");
      return c.json({
        payment_id: paymentId,
        ...(confirmationTokenId && payment.processor_status === "requires_action"
          ? { payment_authentication_url: payment.processor_redirect_url }
          : {}),
        order_ids: orderIds,
        status: "confirmed",
        session,
        ...checkoutCommitMetadataFromSources([...writeSources, payment, paymentResult]),
      });
    } catch (error) {
      if (deferredPaymentRecorded) {
        return c.json(
          {
            error: {
              code: "payment_start_ambiguous",
              message: t("checkout.features.sessions.ui.checkoutPage.confirmation.ambiguous.description"),
            },
          },
          409,
        );
      }
      if (error instanceof OrderCartCleanupError) {
        return c.json(
          {
            error: { code: error.code, message: error.message },
            ...checkoutCommitMetadataFromSources([...writeSources, error.commitMetadata]),
          },
          400,
        );
      }
      const stalePaymentQuote = paymentQuoteRequiredFromStaleFeeQuote(error, writeSources);
      if (stalePaymentQuote) {
        return c.json(stalePaymentQuote, 409);
      }

      const paymentStartPending = paymentStartPendingFromMissingOrder(error, writeSources);
      if (paymentStartPending) {
        return c.json(paymentStartPending, 409);
      }

      const refusal = refusalOf(error);
      const { code } = refusal;
      recordActiveSessionStaleRecovery(checkoutObservabilityTelemetry, access.actor, code);
      recordAddressServiceabilityFailure(checkoutObservabilityTelemetry, access.actor, code);
      recordUnassignedFulfillmentFailure(checkoutObservabilityTelemetry, access.actor, code);
      recordUnsupportedCustomerEconomicsInput(checkoutObservabilityTelemetry, access.actor, code);
      recordDisabledSavedInstrumentFailure(checkoutObservabilityTelemetry, access.actor, code);
      return c.json(
        { error: refusal },
        code === unsupportedCustomerEconomicsInputCode ||
          code === savedCheckoutInstrumentUnavailableCode ||
          code === "payment_start_ambiguous" ||
          code === "payment_creation_in_progress" ||
          code === "payment_creation_rejected"
          ? 409
          : 400,
      );
    }
  });

  return app;
}
