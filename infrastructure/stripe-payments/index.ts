import { createHash } from "node:crypto";
import {
  DeferredPaymentNotSent,
  isPaymentConfirmationTokenId,
  parseProcessorSetupSessionCancellationResult,
} from "@chase-sets/payment-processing";
import type {
  CreatedProcessorPayment,
  CreatedProcessorRefund,
  CreatedProcessorCustomer,
  CreatedProcessorSetupSession,
  AgenticProcessorPaymentInput,
  CreateProcessorCustomerInput,
  CreateProcessorPaymentInput,
  CreateProcessorRefundInput,
  CreateProcessorSetupSessionInput,
  PaymentProcessorGateway,
  PaymentProcessorPublicConfig,
  PaymentCreationDispatch,
  ProcessorDisputeEvidence,
  ProcessorPaymentDisputeLifecycleState,
  ProcessorPaymentReconciliationResult,
  ProcessorReturnedMoney,
  PaymentProcessorWebhookEvent,
  ProcessorLiabilityShiftOutcome,
  ProcessorThreeDSecureRequest,
  ProcessorSavedPaymentMethod,
  ProcessorSetupSessionCancellationResult,
  ProcessorSetupSessionResult,
  ProcessorListedRefund,
  ProcessorRefundLookup,
  ProcessorRefundResult,
} from "@chase-sets/payment-processing";
import {
  ProcessorRefundRejectedError,
  type ProcessorRefundRejection,
  ProviderAdapterError,
  providerFailureCategory,
  ProviderWebhookError,
  requestProviderJson,
} from "@chase-sets/http/provider-errors";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import { STRIPE_API_VERSION, STRIPE_REQUEST_TIMEOUT_MS } from "@chase-sets/stripe-config";
import {
  isDefinitiveStripeFailure,
  moneyToMinorUnits,
  readStripeWebhookEvent,
  stripeAuthorization,
  stripeEventOccurredAt,
} from "@chase-sets/stripe-config/wire";
import {
  executeGovernedProviderWrite,
  PaymentCreateRejected,
  PaymentCreateUnqualifiedBadRequest,
  type GovernedProviderWriteOptions,
} from "@chase-sets/platform-runtime/evidence-window-provider-write-executor";
import {
  ProviderWriteRefused,
  providerWriteIdempotencyKey,
  requireProviderWrite,
  isPaymentCreateWriter,
  GOVERNED_RETURN_ORIGIN,
  GOVERNED_SETUP_PATH,
  type PaymentCreateRejection,
  type ProviderWriteBinding,
  type ProviderWriteEnvelope,
  type ProviderWriteResult,
  type ProviderWriteWindow,
  type ProviderCancelGovernance,
} from "@chase-sets/evidence-window-provider-write";
import { providerWriteDigest, validateProviderMaterial } from "@chase-sets/evidence-window-provider-write/material";

function paymentCreationEnvelope(endpoint: string, body: string): ProviderWriteEnvelope {
  return {
    method: "POST",
    endpoint,
    bodyKind: "form",
    bodyText: body,
    target: null,
    accountScope: "platform",
    connectedAccountReference: null,
    apiVersion: STRIPE_API_VERSION,
  };
}

const STRIPE_METADATA_VALUE_MAX_LENGTH = 500;
export const DEFAULT_STRIPE_STATEMENT_DESCRIPTOR_SUFFIX = "CHASESETS";
const STRIPE_STATEMENT_DESCRIPTOR_SUFFIX_PATTERN = /^[A-Za-z0-9 ._-]{1,10}$/;

export type StripePaymentProcessorGatewayOptions = GovernedProviderWriteOptions &
  Readonly<{
    secretKey: string;
    publishableKey: string;
    webhookSecret: string;
    previousWebhookSecrets?: readonly string[];
    apiBaseUrl?: string;
    webhookToleranceSeconds?: number;
    statementDescriptorSuffix?: string;
  }>;

type StripeCheckoutSessionResponse = Readonly<{
  id: string;
  object?: string | null;
  client_secret?: string | null;
  url?: string | null;
  status?: string | null;
  mode?: string | null;
  payment_status?: string | null;
  amount_total?: number | null;
  currency?: string | null;
  payment_intent?: string | Readonly<StripePaymentIntentResponse> | null;
  setup_intent?: string | Readonly<{ id?: string | null }> | null;
  customer?: string | Readonly<{ id?: string | null }> | null;
  metadata?: Readonly<Record<string, string | null | undefined>> | null;
}>;

type StripePaymentIntentResponse = Readonly<{
  id: string;
  object?: string | null;
  client_secret?: string | null;
  status?: string | null;
  amount?: number | null;
  amount_received?: number | null;
  currency?: string | null;
  payment_method?: string | Readonly<StripePaymentMethodResponse> | null;
  customer?: string | Readonly<{ id?: string | null }> | null;
  metadata?: Readonly<Record<string, string | null | undefined>> | null;
  next_action?: Readonly<{
    type?: string | null;
    redirect_to_url?: Readonly<{ url?: string | null }> | null;
  }> | null;
  last_payment_error?: Readonly<{
    code?: string | null;
    message?: string | null;
  }> | null;
  latest_charge?: string | Readonly<StripeChargeResponse> | null;
}>;

type StripeChargeResponse = Readonly<{
  id: string;
  payment_intent?: string | Readonly<{ id?: string | null }> | null;
  amount_refunded?: number | null;
  refunded?: boolean | null;
  disputed?: boolean | null;
  metadata?: Readonly<Record<string, string | null | undefined>> | null;
  outcome?: Readonly<{
    risk_level?: string | null;
  }> | null;
  payment_method_details?: Readonly<{
    card?: Readonly<{
      three_d_secure?: Readonly<{
        result?: string | null;
      }> | null;
    }> | null;
  }> | null;
}>;

type StripeCustomerResponse = Readonly<{
  id: string;
}>;

type StripeSetupIntentResponse = Readonly<{
  id: string;
  client_secret?: string | null;
  status?: string | null;
  payment_method?: string | Readonly<StripePaymentMethodResponse> | null;
  customer?: string | Readonly<{ id?: string | null }> | null;
  last_setup_error?: Readonly<{
    code?: string | null;
    message?: string | null;
  }> | null;
}>;

type StripePaymentMethodResponse = Readonly<{
  id: string;
  type?: string | null;
  customer?: string | Readonly<{ id?: string | null }> | null;
  allow_redisplay?: "always" | "limited" | "unspecified" | null;
  card?: Readonly<{
    brand?: string | null;
    last4?: string | null;
    fingerprint?: string | null;
    wallet?: Readonly<{
      type?: string | null;
    }> | null;
  }> | null;
  link?: Readonly<{
    email?: string | null;
  }> | null;
  us_bank_account?: Readonly<{
    bank_name?: string | null;
    last4?: string | null;
  }> | null;
}>;

type StripeRefundResponse = Readonly<{
  id: string;
  status?: string | null;
  payment_intent?: string | null;
  amount?: number;
  currency?: string;
  metadata?: Readonly<Record<string, string>>;
  failure_reason?: unknown;
  failure_balance_transaction?: unknown;
}>;

type StripeDisputeResponse = Readonly<{
  id: string;
  status?: string | null;
}>;

type StripeEventEnvelope = Readonly<{
  id: string;
  type: string;
  created?: number | string;
  data?: Readonly<{
    object?: Readonly<{
      id?: string;
      status?: string | null;
      payment_status?: string | null;
      payment_intent?: string | Readonly<{ id?: string | null }> | null;
      charge?: string | Readonly<{ id?: string | null }> | null;
      setup_intent?: string | null;
      amount?: number | null;
      amount_received?: number | null;
      amount_total?: number | null;
      amount_refunded?: number | null;
      balance_transactions?: readonly Readonly<{ amount?: number; fee?: number; currency?: string }>[];
      currency?: string | null;
      mode?: string | null;
      customer?: string | null;
      payment_method?: string | null;
      type?: string | null;
      allow_redisplay?: "always" | "limited" | "unspecified" | null;
      card?: Readonly<{
        brand?: string | null;
        last4?: string | null;
        fingerprint?: string | null;
        wallet?: Readonly<{
          type?: string | null;
        }> | null;
      }> | null;
      link?: Readonly<{
        email?: string | null;
      }> | null;
      us_bank_account?: Readonly<{
        bank_name?: string | null;
        last4?: string | null;
      }> | null;
      metadata?: Readonly<Record<string, string | null | undefined>> | null;
      last_payment_error?: Readonly<{
        code?: string | null;
        message?: string | null;
      }> | null;
      failure_reason?: unknown;
      failure_balance_transaction?: unknown;
      fraud_type?: string | null;
      actionable?: boolean | null;
      reason?: string | null;
      closed_reason?: string | null;
      outcome?: Readonly<{
        type?: string | null;
        reason?: string | null;
        risk_level?: string | null;
      }> | null;
      latest_charge?: string | Readonly<{ id?: string | null }> | null;
      payment_method_details?: Readonly<{
        card?: Readonly<{
          three_d_secure?: Readonly<{
            result?: string | null;
          }> | null;
        }> | null;
      }> | null;
      evidence_details?: Readonly<{
        due_by?: number | string | null;
      }> | null;
    }>;
  }>;
}>;

type StripeSearchResult<T> = Readonly<{
  data?: readonly T[];
}>;

type StripeWebhookObject = NonNullable<NonNullable<StripeEventEnvelope["data"]>["object"]>;

function paymentKindForStripeObject(reference: string) {
  return reference.startsWith("cs_") ? "checkout-session" : "payment-intent";
}

function metadataPaymentId(object: StripeWebhookObject) {
  return normalizeOptionalText(object.metadata?.payment_id ?? null);
}

function metadataOrderIds(object: StripeWebhookObject) {
  return (normalizeOptionalText(object.metadata?.order_ids ?? null) ?? "")
    .split(",")
    .map((orderId) => orderId.trim())
    .filter(Boolean);
}

function normalizeMoneyAmount(value: string, fieldName: string) {
  const cents = tryMoneyToCents(value);
  if (cents === null) {
    throw new Error(`${fieldName} must be a valid decimal.`);
  }
  if (cents <= 0n) {
    throw new Error(`${fieldName} must be greater than zero.`);
  }
  return centsToMoneyAmount(cents);
}

function normalizeOptionalText(value?: string | null) {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

/** A code as Stripe writes them: lowercase words joined by underscores. Anything else is dropped. */
function closedCode(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,127}$/.test(value) ? value : null;
}

/** A Stripe object id with the given prefix, as a string or as an expanded object's `id`. */
function closedReference(value: unknown, prefix: string): string | null {
  const id = typeof value === "object" && value !== null ? (value as { id?: unknown }).id : value;
  return typeof id === "string" && id.startsWith(`${prefix}_`) && /^[a-z]+_[A-Za-z0-9]{1,128}$/.test(id) ? id : null;
}

function boundedText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

/** The currency of a refund Stripe lists, as lower-case text. Null when it cannot be read. */
function listedCurrency({ currency }: Pick<StripeRefundResponse, "currency">): string | null {
  return typeof currency === "string" && /^[a-z]{3}$/.test(currency) ? currency : null;
}

/**
 * The closed fields of Stripe's answer to a refund creation it did not accept. The message is left
 * out on purpose: it is free text, and nothing may be decided from it or stored from it.
 */
function refundCreateRejection(response: Response, body: unknown): ProcessorRefundRejection {
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : null;
  const fields = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const param = fields.param;
  return {
    httpStatus: response.status,
    providerRequestId: closedReference(response.headers.get("Request-Id"), "req"),
    type: closedCode(fields.type),
    code: closedCode(fields.code),
    messageCode: closedCode(fields.message_code),
    declineCode: closedCode(fields.decline_code),
    param: typeof param === "string" && /^[A-Za-z0-9_.[\]]{1,128}$/.test(param) ? param : null,
  };
}

function resolveStatementDescriptorSuffix(value?: string | null) {
  const suffix = normalizeOptionalText(value) ?? DEFAULT_STRIPE_STATEMENT_DESCRIPTOR_SUFFIX;
  if (!STRIPE_STATEMENT_DESCRIPTOR_SUFFIX_PATTERN.test(suffix)) {
    throw new Error(
      "Stripe statement descriptor suffix must be 1-10 characters and contain only letters, numbers, spaces, periods, hyphens, or underscores.",
    );
  }
  return suffix;
}

function stripeCustomerEntry(providerCustomerReference?: string | null): Record<string, string> {
  const customer = normalizeOptionalText(providerCustomerReference);
  return customer ? { customer } : {};
}

function stripeSearchLiteral(value: string) {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

function toFormBody(entries: Record<string, string>) {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(entries)) {
    params.set(key, value);
  }

  return params;
}

function boundedOrderIdsMetadataValue(orderIds: readonly string[]) {
  const included: string[] = [];

  for (const orderId of orderIds) {
    const nextValue = [...included, orderId].join(",");
    if (nextValue.length > STRIPE_METADATA_VALUE_MAX_LENGTH) {
      break;
    }
    included.push(orderId);
  }

  return {
    orderIds: included.join(","),
    truncated: included.length < orderIds.length,
  };
}

function paymentMetadataEntries(
  input: Pick<
    CreateProcessorPaymentInput,
    "paymentId" | "buyerAccountId" | "orderIds" | "paymentMethodCategory" | "purpose"
  >,
  extra: Readonly<Record<string, string | null | undefined>> = {},
  prefix = "metadata",
) {
  const orderIdsMetadata = boundedOrderIdsMetadataValue(input.orderIds);
  return {
    [`${prefix}[payment_id]`]: input.paymentId,
    ...(input.purpose ? { [`${prefix}[purpose]`]: input.purpose } : {}),
    [`${prefix}[buyer_account_id]`]: input.buyerAccountId,
    [`${prefix}[order_ids]`]: orderIdsMetadata.orderIds,
    [`${prefix}[order_count]`]: String(input.orderIds.length),
    ...(orderIdsMetadata.truncated ? { [`${prefix}[order_ids_truncated]`]: "true" } : {}),
    [`${prefix}[payment_method_category]`]: input.paymentMethodCategory,
    [`${prefix}[explicit_payment_method_selection]`]: "true",
    ...Object.fromEntries(
      Object.entries(extra).flatMap(([key, value]) => (value?.trim() ? [[`${prefix}[${key}]`, value.trim()]] : [])),
    ),
  };
}

function stripeMetadataValue(value: string | number | boolean | null | undefined) {
  if (value === null || value === undefined) {
    return null;
  }
  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized.slice(0, STRIPE_METADATA_VALUE_MAX_LENGTH) : null;
}

function marketplaceRiskMetadataEntries(
  input: Pick<CreateProcessorPaymentInput, "marketplaceRiskMetadata">,
  prefix = "metadata",
) {
  const metadata = input.marketplaceRiskMetadata ?? {};

  return Object.fromEntries(
    Object.entries(metadata).flatMap(([key, value]) => {
      const safeKey = key
        .trim()
        .toLowerCase()
        .replaceAll(/[^a-z0-9_]+/g, "_")
        .replaceAll(/^_+|_+$/g, "");
      const safeValue = stripeMetadataValue(value);

      return safeKey && safeValue ? [[`${prefix}[${safeKey}]`, safeValue]] : [];
    }),
  );
}

function disputeEvidenceEntries(evidence: ProcessorDisputeEvidence) {
  const fields: Record<string, string | null | undefined> = {
    customer_email_address: evidence.customerEmailAddress,
    customer_name: evidence.customerName,
    product_description: evidence.productDescription,
    shipping_address: evidence.shippingAddress,
    shipping_carrier: evidence.shippingCarrier,
    shipping_date: evidence.shippingDate,
    shipping_tracking_number: evidence.shippingTrackingNumber,
    uncategorized_text: evidence.uncategorizedText,
  };

  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, value]) => {
      const normalized = normalizeOptionalText(value ?? null);
      return normalized ? [[`evidence[${key}]`, normalized]] : [];
    }),
  );
}

function paymentIntentReferenceFromSession(session: StripeCheckoutSessionResponse) {
  const paymentIntent = session.payment_intent;
  if (typeof paymentIntent === "string") {
    return normalizeOptionalText(paymentIntent);
  }
  return normalizeOptionalText(paymentIntent?.id ?? null);
}

// Off-session confirmation of a saved payment method can trigger a 3-D Secure / SCA challenge.
// Stripe returns `status: "requires_action"` with a hosted authentication page in
// `next_action.redirect_to_url.url`. Surfacing that URL is what lets Checkout hand a 3DS challenge
// back to the human as a hosted link instead of silently stalling the payment.
function paymentIntentAuthenticationUrl(intent: StripePaymentIntentResponse): string | null {
  const url = normalizeOptionalText(intent.next_action?.redirect_to_url?.url ?? null);
  if (!url) {
    return null;
  }
  return /^https:\/\//i.test(url) ? url : null;
}

function mapPaymentIntentReconciliationResult(
  intent: StripePaymentIntentResponse,
): ProcessorPaymentReconciliationResult | null {
  const processorPaymentReference = normalizeOptionalText(intent.id);
  if (!processorPaymentReference?.startsWith("pi_") || (intent.object != null && intent.object !== "payment_intent")) {
    return null;
  }
  const processorStatus = normalizeOptionalText(intent.status) ?? "unknown";
  const outcome: ProcessorPaymentReconciliationResult["outcome"] =
    processorStatus === "succeeded"
      ? "captured"
      : processorStatus === "requires_capture"
        ? "authorized"
        : processorStatus === "canceled"
          ? "cancelled"
          : processorStatus === "requires_payment_method" && intent.last_payment_error
            ? "failed"
            : ["processing", "requires_action", "requires_confirmation", "requires_payment_method"].includes(
                  processorStatus,
                )
              ? "pending"
              : "unknown";
  return {
    processorName: "stripe",
    processorPaymentKind: "payment-intent",
    processorPaymentReference,
    processorStatus,
    outcome,
    processorRedirectUrl: paymentIntentAuthenticationUrl(intent),
    occurredAt: new Date().toISOString(),
    internalPaymentId: normalizeOptionalText(
      intent.metadata?.payment_id ?? null,
    ) as ProcessorPaymentReconciliationResult["internalPaymentId"],
    amount: minorUnitsToMoney(outcome === "captured" ? intent.amount_received : intent.amount),
    currencyCode: normalizeOptionalText(intent.currency)?.toLowerCase() ?? null,
    failureCode: normalizeOptionalText(intent.last_payment_error?.code ?? null),
    failureMessage: normalizeOptionalText(intent.last_payment_error?.message ?? null),
  };
}

/** What the answer to a creation says of the payment it made. */
function creationEvidence(result: ProcessorPaymentReconciliationResult | null) {
  return {
    internalPaymentId: result?.internalPaymentId,
    outcome: result?.outcome ?? ("unknown" as const),
    amount: result?.amount ?? null,
    currencyCode: result?.currencyCode ?? null,
  };
}

function checkoutSessionReference(session: unknown) {
  return typeof session === "object" &&
    session !== null &&
    "object" in session &&
    session.object === "checkout.session" &&
    "id" in session &&
    typeof session.id === "string" &&
    /^cs_[A-Za-z0-9_]+$/.test(session.id)
    ? session.id
    : null;
}

function mapCheckoutSessionReconciliationResult(
  session: StripeCheckoutSessionResponse,
  paymentIntent: StripePaymentIntentResponse | null,
): ProcessorPaymentReconciliationResult | null {
  const processorPaymentReference = checkoutSessionReference(session);
  if (!processorPaymentReference) {
    return null;
  }

  const sessionStatus = normalizeOptionalText(session.status);
  const paymentStatus = normalizeOptionalText(session.payment_status);
  const intentResult = paymentIntent ? mapPaymentIntentReconciliationResult(paymentIntent) : null;
  const held =
    intentResult?.outcome === "captured"
      ? intentResult
      : {
          amount: minorUnitsToMoney(session.amount_total),
          currencyCode: normalizeOptionalText(session.currency)?.toLowerCase() ?? null,
        };
  const processorStatus = paymentStatus ?? sessionStatus ?? intentResult?.processorStatus ?? "unknown";
  const outcome: ProcessorPaymentReconciliationResult["outcome"] =
    paymentStatus === "paid" || intentResult?.outcome === "captured"
      ? "captured"
      : sessionStatus === "expired"
        ? "cancelled"
        : intentResult?.outcome === "failed"
          ? "failed"
          : sessionStatus === "complete"
            ? "authorized"
            : sessionStatus === "open" || intentResult?.outcome === "pending"
              ? "pending"
              : (intentResult?.outcome ?? "unknown");

  return {
    processorName: "stripe",
    processorPaymentKind: "checkout-session",
    processorPaymentReference,
    processorStatus,
    outcome,
    occurredAt: new Date().toISOString(),
    internalPaymentId: (normalizeOptionalText(session.metadata?.payment_id ?? null) ??
      intentResult?.internalPaymentId ??
      null) as ProcessorPaymentReconciliationResult["internalPaymentId"],
    amount: held.amount ?? null,
    currencyCode: held.currencyCode ?? null,
    failureCode: intentResult?.failureCode ?? null,
    failureMessage: intentResult?.failureMessage ?? null,
  };
}

function paymentIntentReferenceFromCharge(charge: StripeChargeResponse) {
  const paymentIntent = charge.payment_intent;
  if (typeof paymentIntent === "string") {
    return normalizeOptionalText(paymentIntent);
  }
  return normalizeOptionalText(paymentIntent?.id ?? null);
}

function stripeObjectReference(value: string | Readonly<{ id?: string | null }> | null | undefined) {
  if (typeof value === "string") {
    return normalizeOptionalText(value);
  }
  return normalizeOptionalText(value?.id ?? null);
}

function threeDSecureRequestedFromMetadata(
  metadata: Readonly<Record<string, string | null | undefined>> | null | undefined,
): ProcessorThreeDSecureRequest | null {
  const requested = normalizeOptionalText(metadata?.three_d_secure_requested ?? null);
  return requested === "any" || requested === "automatic" ? requested : null;
}

function liabilityStatusFromThreeDSecureResult(result: string | null): ProcessorLiabilityShiftOutcome["status"] | null {
  switch (result) {
    case "authenticated":
      return "shifted";
    case "attempt_acknowledged":
      return "attempted";
    case "failed":
      return "authentication-failed";
    case "not_supported":
    case "processing_error":
    case "data_share_only":
      return "not-shifted";
    default:
      return null;
  }
}

function liabilityShiftOutcomeFromCharge(
  charge: Pick<StripeChargeResponse, "metadata" | "outcome" | "payment_method_details">,
  fallbackThreeDSecureRequested?: ProcessorThreeDSecureRequest | null,
): ProcessorLiabilityShiftOutcome | null {
  const authenticationResult = normalizeOptionalText(
    charge.payment_method_details?.card?.three_d_secure?.result ?? null,
  );
  const threeDSecureRequested =
    threeDSecureRequestedFromMetadata(charge.metadata) ?? fallbackThreeDSecureRequested ?? null;
  const status = liabilityStatusFromThreeDSecureResult(authenticationResult);
  if (!threeDSecureRequested && !status && !authenticationResult) {
    return null;
  }

  return {
    threeDSecureRequested,
    status: status ?? (threeDSecureRequested === "any" ? "requested" : "unknown"),
    authenticationResult,
    radarRiskLevel: normalizeOptionalText(charge.outcome?.risk_level ?? null),
  };
}

function liabilityShiftOutcomeFromFailure(object: StripeWebhookObject): ProcessorLiabilityShiftOutcome | null {
  const threeDSecureRequested = threeDSecureRequestedFromMetadata(object.metadata);
  const failureCode = normalizeOptionalText(object.last_payment_error?.code ?? null);
  if (!threeDSecureRequested || !failureCode?.includes("authentication")) {
    return null;
  }

  return {
    threeDSecureRequested,
    status: "authentication-failed",
    authenticationResult: "failed",
    radarRiskLevel: normalizeOptionalText(object.outcome?.risk_level ?? null),
  };
}

function returnedMoneyFromCharge(charge: StripeChargeResponse): ProcessorReturnedMoney | null {
  if (charge.disputed) return "some";
  return charge.refunded ? "all" : charge.amount_refunded ? "some" : null;
}

function cardAuthenticationEntries(
  input: Pick<CreateProcessorPaymentInput, "cardAuthentication">,
): Record<string, string> {
  if (input.cardAuthentication?.requestThreeDSecure !== "any") {
    return {};
  }
  return {
    "payment_method_options[card][request_three_d_secure]": "any",
  };
}

function cardAuthenticationMetadataEntries(
  input: Pick<CreateProcessorPaymentInput, "cardAuthentication">,
  prefix = "metadata",
) {
  const authentication = input.cardAuthentication;
  if (!authentication) {
    return {};
  }
  return {
    [`${prefix}[three_d_secure_requested]`]: authentication.requestThreeDSecure,
    ...(authentication.reasonCodes.length > 0
      ? { [`${prefix}[three_d_secure_reason_codes]`]: authentication.reasonCodes.join(",") }
      : {}),
  };
}

function stripeTimestampToIso(value: number | string | null | undefined) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value * 1000).toISOString();
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return new Date(Number.parseInt(value.trim(), 10) * 1000).toISOString();
  }
  if (typeof value === "string") {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
  }
  return null;
}

function minorUnitsToMoney(amount: number | null | undefined) {
  return typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? (amount / 100).toFixed(2) : null;
}

/** What a payment report says of the money. Absent when it names no amount, null when it cannot be read. */
function reportedMoney(amount: number | null | undefined, currency: string | null | undefined) {
  return typeof amount === "number"
    ? { amount: minorUnitsToMoney(amount), currencyCode: currency?.toLowerCase() === "usd" ? ("usd" as const) : null }
    : {};
}

function disputeLifecycleState(eventType: string, status: string | null): ProcessorPaymentDisputeLifecycleState {
  const normalizedStatus = status?.toLowerCase() ?? "";
  if (normalizedStatus === "won" || normalizedStatus === "warning_closed") {
    return "won";
  }
  if (normalizedStatus === "lost") {
    return "lost";
  }
  if (eventType === "charge.dispute.closed") {
    return "lost";
  }
  return eventType === "charge.dispute.created" ? "created" : "updated";
}

function setupIntentReferenceFromSession(session: StripeCheckoutSessionResponse) {
  const setupIntent = session.setup_intent;
  if (typeof setupIntent === "string") {
    return normalizeOptionalText(setupIntent);
  }
  return normalizeOptionalText(setupIntent?.id ?? null);
}

function customerReference(value: string | Readonly<{ id?: string | null }> | null | undefined) {
  if (typeof value === "string") {
    return normalizeOptionalText(value);
  }
  return normalizeOptionalText(value?.id ?? null);
}

function paymentMethodReference(value: string | Readonly<StripePaymentMethodResponse> | null | undefined) {
  if (typeof value === "string") {
    return normalizeOptionalText(value);
  }
  return normalizeOptionalText(value?.id ?? null);
}

function paymentMethodCategory(
  method: Pick<StripePaymentMethodResponse, "type">,
): ProcessorSavedPaymentMethod["paymentMethodCategory"] {
  switch (method.type) {
    case "us_bank_account":
      return "bank-account";
    case "card":
    case "link":
    default:
      return "card";
  }
}

function titleCase(value: string) {
  return value
    .split(/[\s_-]+/g)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()}`)
    .join(" ");
}

function paymentMethodDisplayLabel(method: StripePaymentMethodResponse) {
  if (method.type === "us_bank_account") {
    const bankName = normalizeOptionalText(method.us_bank_account?.bank_name ?? null) ?? "Bank account";
    const last4 = normalizeOptionalText(method.us_bank_account?.last4 ?? null);
    return last4 ? `${bankName} ending in ${last4}` : bankName;
  }

  if (method.type === "link") {
    return "Link";
  }

  const brand = normalizeOptionalText(method.card?.brand ?? null);
  const last4 = normalizeOptionalText(method.card?.last4 ?? null);
  const walletType = normalizeOptionalText(method.card?.wallet?.type ?? null);
  const walletLabel = walletType === "apple_pay" ? "Apple Pay" : walletType === "google_pay" ? "Google Pay" : null;
  if (walletLabel) {
    return last4 ? `${walletLabel} •••• ${last4}` : walletLabel;
  }
  const label = brand ? titleCase(brand) : "Card";
  return last4 ? `${label} ending in ${last4}` : label;
}

function mapSavedPaymentMethod(method: StripePaymentMethodResponse): ProcessorSavedPaymentMethod {
  const providerReference = normalizeOptionalText(method.id);
  if (!providerReference) {
    throw new Error("Stripe payment method did not include an id.");
  }
  return {
    processorName: "stripe",
    providerCustomerReference: customerReference(method.customer),
    providerReference,
    paymentMethodFingerprint: method.type === "card" ? normalizeOptionalText(method.card?.fingerprint ?? null) : null,
    paymentMethodCategory: paymentMethodCategory(method),
    displayLabel: paymentMethodDisplayLabel(method),
    readiness: method.customer ? "ready" : "setup-required",
    allowRedisplay: method.allow_redisplay ?? "unspecified",
    removed: !method.customer,
  };
}

export { PaymentCreateRejected };

export function classifyPaymentCreateRejection(status: number, body: unknown): PaymentCreateRejection | null {
  if (status !== 402 || typeof body !== "object" || body === null || !("error" in body)) return null;
  const error = body.error;
  if (
    typeof error !== "object" ||
    error === null ||
    !("type" in error) ||
    error.type !== "card_error" ||
    !("payment_intent" in error)
  )
    return null;
  const intent = error.payment_intent;
  if (
    typeof intent !== "object" ||
    intent === null ||
    !("id" in intent) ||
    typeof intent.id !== "string" ||
    !/^pi_[A-Za-z0-9]{1,253}$/.test(intent.id) ||
    !("status" in intent) ||
    intent.status !== "requires_payment_method"
  )
    return null;
  const code = "code" in error ? error.code : null;
  return {
    status,
    type: error.type,
    code: typeof code === "string" && /^[a-z][a-z0-9_]{0,127}$/.test(code) ? code : null,
    paymentIntentId: intent.id,
    paymentIntentStatus: intent.status,
  };
}

// Only an answer from Stripe gets here. A request without one has already thrown an error without a status.
function parseStripeResponse<T>(response: Response, body: unknown, paymentCreate: boolean, pinned: boolean): T {
  if (!response.ok) {
    const code = stripeErrorCode(body);
    if (!paymentCreate && response.status === 400 && code === "dispute_evidence_page_limit_exceeded") {
      throw ProviderAdapterError.definitiveRefusal(
        "dispute_evidence_page_limit_exceeded: Stripe rejected oversized dispute evidence.",
        response.status,
        code,
      );
    }
    const message =
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof (body as { error?: { message?: unknown } }).error?.message === "string"
        ? (body as { error: { message: string } }).error.message
        : `Stripe request failed with status ${response.status}.`;

    const category = providerFailureCategory(message, response.status);
    const rejection = paymentCreate ? classifyPaymentCreateRejection(response.status, body) : null;
    if (rejection) throw new PaymentCreateRejected(rejection, message, category);
    if (paymentCreate && pinned && response.status === 400)
      throw new PaymentCreateUnqualifiedBadRequest(message, category, isInvalidRequest(body));
    throw new ProviderAdapterError(category, message, response.status, false, code);
  }

  return body as T;
}

function mapWebhookEvent(event: StripeEventEnvelope): PaymentProcessorWebhookEvent | null {
  const paymentObject = event.data?.object;
  if (!paymentObject) {
    return null;
  }

  const occurredAt = stripeEventOccurredAt(event);
  if (event.type === "radar.early_fraud_warning.created") {
    const warningReference = normalizeOptionalText(paymentObject.id ?? null);
    const chargeReference = stripeObjectReference(paymentObject.charge);
    const paymentIntentReference = stripeObjectReference(paymentObject.payment_intent);
    const processorPaymentReference = paymentIntentReference ?? chargeReference;
    if (!warningReference || !processorPaymentReference) {
      return null;
    }
    return {
      eventId: event.id,
      kind: "payment-early-fraud-warning",
      processorName: "stripe",
      processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
      processorPaymentReference,
      providerObjectReference: warningReference,
      providerChargeReference: chargeReference,
      internalPaymentId: metadataPaymentId(paymentObject) as PaymentProcessorWebhookEvent["internalPaymentId"],
      processorStatus: normalizeOptionalText(paymentObject.status) ?? "early_fraud_warning",
      failureCode: normalizeOptionalText(paymentObject.fraud_type ?? null),
      failureMessage:
        paymentObject.actionable === false ? "Stripe marked the early fraud warning non-actionable." : null,
      chargeDisputed: null,
      fraudType: normalizeOptionalText(paymentObject.fraud_type ?? null),
      occurredAt,
    };
  }

  if (event.type === "review.opened" || event.type === "review.closed") {
    const reviewReference = normalizeOptionalText(paymentObject.id ?? null);
    const chargeReference = stripeObjectReference(paymentObject.charge);
    const paymentIntentReference = stripeObjectReference(paymentObject.payment_intent);
    const processorPaymentReference = paymentIntentReference ?? chargeReference;
    if (!reviewReference || !processorPaymentReference) {
      return null;
    }
    const reviewOutcome =
      normalizeOptionalText(paymentObject.closed_reason ?? null) ??
      normalizeOptionalText(paymentObject.outcome?.type ?? null) ??
      normalizeOptionalText(paymentObject.status ?? null);
    return {
      eventId: event.id,
      kind: event.type === "review.opened" ? "payment-fraud-review-opened" : "payment-fraud-review-closed",
      processorName: "stripe",
      processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
      processorPaymentReference,
      providerObjectReference: reviewReference,
      providerChargeReference: chargeReference,
      internalPaymentId: metadataPaymentId(paymentObject) as PaymentProcessorWebhookEvent["internalPaymentId"],
      processorStatus: normalizeOptionalText(paymentObject.status) ?? event.type,
      failureCode: normalizeOptionalText(paymentObject.reason ?? paymentObject.outcome?.reason ?? null),
      failureMessage: null,
      fraudReviewReason: normalizeOptionalText(paymentObject.reason ?? paymentObject.outcome?.reason ?? null),
      fraudReviewOutcome: reviewOutcome,
      occurredAt,
    };
  }

  if (event.type === "shared_payment.granted_token.used" || event.type === "shared_payment.granted_token.deactivated") {
    const providerObjectReference = normalizeOptionalText(paymentObject.id ?? null);
    const paymentIntentReference = stripeObjectReference(paymentObject.payment_intent);
    const reference = paymentIntentReference ?? providerObjectReference ?? event.id;
    return {
      eventId: event.id,
      kind:
        event.type === "shared_payment.granted_token.used"
          ? "shared-payment-token-used"
          : "shared-payment-token-deactivated",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: reference,
      providerObjectReference,
      internalPaymentId: metadataPaymentId(paymentObject) as PaymentProcessorWebhookEvent["internalPaymentId"],
      processorStatus: normalizeOptionalText(paymentObject.status) ?? event.type,
      failureCode: null,
      failureMessage: null,
      occurredAt,
    };
  }

  const processorPaymentReference = paymentObject.id?.trim();
  if (!processorPaymentReference) {
    return null;
  }

  const processorStatus = paymentObject.payment_status?.trim() ?? paymentObject.status?.trim() ?? event.type;
  const paymentStatus = normalizeOptionalText(paymentObject.payment_status)?.toLowerCase() ?? null;
  const failureCode = normalizeOptionalText(paymentObject.last_payment_error?.code ?? null);
  const failureMessage = normalizeOptionalText(paymentObject.last_payment_error?.message ?? null);
  const internalPaymentId = metadataPaymentId(paymentObject) as PaymentProcessorWebhookEvent["internalPaymentId"];
  const savedPaymentConsentId = normalizeOptionalText(paymentObject.metadata?.saved_payment_consent_id ?? null);
  const savedPaymentConsentText = normalizeOptionalText(paymentObject.metadata?.saved_payment_consent_text ?? null);

  switch (event.type) {
    case "checkout.session.completed":
      if (paymentObject.mode === "setup") {
        return {
          eventId: event.id,
          kind: "saved-payment-setup-succeeded",
          processorName: "stripe",
          processorPaymentKind: "checkout-session",
          processorPaymentReference,
          internalPaymentId,
          processorStatus,
          failureCode: null,
          failureMessage: null,
          occurredAt,
          processorSetupReference: processorPaymentReference,
          setupIntentReference: normalizeOptionalText(paymentObject.setup_intent ?? null),
          savedPaymentConsentId,
          savedPaymentConsentText,
          savedPaymentMethod: null,
        };
      }
      if (paymentStatus !== "paid") {
        return {
          eventId: event.id,
          kind: "payment-authorized",
          processorName: "stripe",
          processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
          processorPaymentReference,
          internalPaymentId,
          processorStatus,
          failureCode: null,
          failureMessage: null,
          occurredAt,
        };
      }
      return {
        eventId: event.id,
        kind: "payment-captured",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode: null,
        failureMessage: null,
        occurredAt,
        ...reportedMoney(paymentObject.amount_total, paymentObject.currency),
        savedPaymentConsentId,
        savedPaymentConsentText,
      };
    case "checkout.session.async_payment_succeeded":
      if (paymentObject.mode === "setup") {
        return {
          eventId: event.id,
          kind: "saved-payment-setup-succeeded",
          processorName: "stripe",
          processorPaymentKind: "checkout-session",
          processorPaymentReference,
          internalPaymentId,
          processorStatus,
          failureCode: null,
          failureMessage: null,
          occurredAt,
          processorSetupReference: processorPaymentReference,
          setupIntentReference: normalizeOptionalText(paymentObject.setup_intent ?? null),
          savedPaymentConsentId,
          savedPaymentConsentText,
          savedPaymentMethod: null,
        };
      }
      return {
        eventId: event.id,
        kind: "payment-captured",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode: null,
        failureMessage: null,
        occurredAt,
        ...reportedMoney(paymentObject.amount_total, paymentObject.currency),
        savedPaymentConsentId,
        savedPaymentConsentText,
      };
    case "checkout.session.async_payment_failed":
      if (paymentObject.mode === "setup") {
        return {
          eventId: event.id,
          kind: "saved-payment-setup-failed",
          processorName: "stripe",
          processorPaymentKind: "checkout-session",
          processorPaymentReference,
          internalPaymentId,
          processorStatus,
          failureCode,
          failureMessage,
          occurredAt,
          processorSetupReference: processorPaymentReference,
          setupIntentReference: normalizeOptionalText(paymentObject.setup_intent ?? null),
          savedPaymentConsentId,
          savedPaymentConsentText,
          savedPaymentMethod: null,
        };
      }
      return {
        eventId: event.id,
        kind: "payment-failed",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode,
        failureMessage,
        occurredAt,
      };
    case "checkout.session.expired":
      if (paymentObject.mode === "setup") {
        return {
          eventId: event.id,
          kind: "saved-payment-setup-failed",
          processorName: "stripe",
          processorPaymentKind: "checkout-session",
          processorPaymentReference,
          internalPaymentId,
          // A setup session's payment status is always "no_payment_required", which would hide that it expired.
          processorStatus: normalizeOptionalText(paymentObject.status) ?? "expired",
          failureCode: null,
          failureMessage: "Payment method setup expired before confirmation.",
          occurredAt,
          processorSetupReference: processorPaymentReference,
          setupIntentReference: normalizeOptionalText(paymentObject.setup_intent ?? null),
          savedPaymentConsentId,
          savedPaymentConsentText,
          savedPaymentMethod: null,
        };
      }
      return {
        eventId: event.id,
        kind: "payment-cancelled",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode: null,
        failureMessage: "Payment session expired before confirmation.",
        occurredAt,
      };
    case "payment_intent.processing":
    case "payment_intent.amount_capturable_updated":
      return {
        eventId: event.id,
        kind: "payment-authorized",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode: null,
        failureMessage: null,
        occurredAt,
      };
    case "payment_intent.succeeded":
      return {
        eventId: event.id,
        kind: "payment-captured",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode: null,
        failureMessage: null,
        occurredAt,
        ...reportedMoney(paymentObject.amount_received, paymentObject.currency),
        ...(savedPaymentConsentId ? { savedPaymentConsentId, savedPaymentConsentText } : {}),
      };
    case "payment_intent.canceled":
      return {
        eventId: event.id,
        kind: "payment-cancelled",
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode: null,
        failureMessage: "Payment intent was canceled by Stripe.",
        occurredAt,
        ...reportedMoney(paymentObject.amount, paymentObject.currency),
      };
    case "setup_intent.succeeded":
      return {
        eventId: event.id,
        kind: "saved-payment-setup-succeeded",
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode: null,
        failureMessage: null,
        occurredAt,
        processorSetupReference: null,
        setupIntentReference: processorPaymentReference,
        savedPaymentConsentId,
        savedPaymentConsentText,
        savedPaymentMethod: null,
      };
    case "setup_intent.setup_failed":
      return {
        eventId: event.id,
        kind: "saved-payment-setup-failed",
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode,
        failureMessage,
        occurredAt,
        processorSetupReference: null,
        setupIntentReference: processorPaymentReference,
        savedPaymentConsentId,
        savedPaymentConsentText,
        savedPaymentMethod: null,
      };
    case "payment_method.detached":
      return {
        eventId: event.id,
        kind: "saved-payment-method-detached",
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference,
        internalPaymentId: null,
        processorStatus,
        failureCode: null,
        failureMessage: null,
        occurredAt,
        savedPaymentConsentId,
        savedPaymentConsentText,
        savedPaymentMethod: mapSavedPaymentMethod(paymentObject as StripePaymentMethodResponse),
      };
    case "payment_intent.payment_failed":
      return {
        eventId: event.id,
        kind: "payment-failed",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(processorPaymentReference),
        processorPaymentReference,
        internalPaymentId,
        processorStatus,
        failureCode,
        failureMessage,
        occurredAt,
      };
    case "charge.refunded":
      return null;
    case "refund.created":
    case "refund.failed":
    case "refund.updated": {
      // Every refund update is reported, whatever its status and whichever payment it refunds. A
      // refund Stripe failed or cancelled keeps that status, and `failureCode` carries Stripe's
      // reason for it. Stripe can report one failure twice, as an update and as a failure, so a
      // consumer must take the same update more than once. Only a consumer that knows the refund
      // may decide what its status means.
      const refundPaymentReference =
        stripeObjectReference(paymentObject.payment_intent) ??
        stripeObjectReference(paymentObject.charge) ??
        processorPaymentReference;
      return {
        eventId: event.id,
        kind: "payment-refunded",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(refundPaymentReference),
        processorPaymentReference: refundPaymentReference,
        providerObjectReference: processorPaymentReference,
        refundId: normalizeOptionalText(paymentObject.metadata?.refund_id ?? null),
        processorRefundReference: processorPaymentReference,
        orderIds: metadataOrderIds(paymentObject) as PaymentProcessorWebhookEvent["orderIds"],
        amount: minorUnitsToMoney(paymentObject.amount ?? null),
        refundedAmount: minorUnitsToMoney(paymentObject.amount_refunded ?? null),
        currencyCode: paymentObject.currency?.toLowerCase() === "usd" ? "usd" : null,
        internalPaymentId,
        processorStatus,
        failureCode: refundFailureReason(paymentObject, processorStatus),
        failureMessage: null,
        refundFailureBalanceTransactionReference: closedReference(paymentObject.failure_balance_transaction, "txn"),
        occurredAt,
      };
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const disputePaymentReference =
        stripeObjectReference(paymentObject.payment_intent) ??
        stripeObjectReference(paymentObject.charge) ??
        processorPaymentReference;
      const disputeStatus = normalizeOptionalText(paymentObject.status ?? null);
      const disputeReason = normalizeOptionalText(paymentObject.reason ?? paymentObject.outcome?.reason ?? null);
      return {
        eventId: event.id,
        kind: "payment-disputed",
        processorName: "stripe",
        processorPaymentKind: paymentKindForStripeObject(disputePaymentReference),
        processorPaymentReference: disputePaymentReference,
        providerObjectReference: processorPaymentReference,
        amount: minorUnitsToMoney(paymentObject.amount ?? null),
        currencyCode: paymentObject.currency?.toLowerCase() === "usd" ? "usd" : null,
        internalPaymentId,
        processorStatus,
        failureCode: normalizeOptionalText(event.type),
        failureMessage: disputeStatus,
        providerChargeReference: stripeObjectReference(paymentObject.charge),
        disputeLifecycleState: disputeLifecycleState(event.type, disputeStatus),
        disputeStatus,
        disputeReason,
        ...(Array.isArray(paymentObject.balance_transactions) &&
        paymentObject.balance_transactions.every((t) => Number.isSafeInteger(t.fee) && t.currency === "usd")
          ? {
              disputeFeeAmount: centsToMoneyAmount(
                BigInt(paymentObject.balance_transactions.reduce((sum, t) => sum + t.fee!, 0)),
              ),
            }
          : {}),
        ...(Array.isArray(paymentObject.balance_transactions)
          ? { disputeFundsWithdrawn: paymentObject.balance_transactions.some((t) => t.amount !== 0) }
          : {}),
        disputeEvidenceDueAt: stripeTimestampToIso(paymentObject.evidence_details?.due_by),
        occurredAt,
      };
    }
    default:
      return null;
  }
}

export function createStripePaymentProcessorGateway(
  options: StripePaymentProcessorGatewayOptions,
): PaymentProcessorGateway {
  const apiBaseUrl = options.apiBaseUrl?.trim() || "https://api.stripe.com";
  const authorization = stripeAuthorization(options.secretKey);
  const webhookToleranceSeconds = options.webhookToleranceSeconds ?? 300;
  const statementDescriptorSuffix = resolveStatementDescriptorSuffix(options.statementDescriptorSuffix);
  const webhookSecrets = [options.webhookSecret, ...(options.previousWebhookSecrets ?? [])];

  const publicConfiguration: PaymentProcessorPublicConfig = {
    processorName: "stripe",
    publishableKey: options.publishableKey,
    confirmationExperience: "processor-managed-form",
    dynamicPaymentMethods: true,
    sensitivePaymentDetailsHandledByProcessor: true,
  };

  async function rawStripeRequest<T>(
    path: string,
    init: RequestInit,
    options: Readonly<{
      idempotencyKey?: string | null;
      paymentCreate?: boolean;
      creationDispatch?: PaymentCreationDispatch | undefined;
      expectedWindow?: ProviderWriteWindow | null;
      digest?: string;
      /** Sees the answer's headers before its body is read as a result or an error. */
      answered?: (response: Response) => void;
    }> = {},
  ) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", authorization);
    headers.set("Content-Type", "application/x-www-form-urlencoded");
    headers.set("Stripe-Version", STRIPE_API_VERSION);
    if (options.idempotencyKey?.trim()) {
      headers.set("Idempotency-Key", options.idempotencyKey.trim());
    }

    const url = `${apiBaseUrl}${path}`;
    const createsPayment =
      init.method === "POST" && (path === "/v1/payment_intents" || path === "/v1/checkout/sessions");
    const request: RequestInit = {
      ...init,
      headers,
      ...(createsPayment ? { redirect: "error" } : {}),
    };
    if (options.creationDispatch) {
      if (!options.idempotencyKey) throw new ProviderWriteRefused("invalid-identity");
      const deadline = await options.creationDispatch.claim(options.idempotencyKey, options.digest ?? null);
      // The acknowledged owner claim is not window admission. No await may separate the
      // final deadline check from invoking transport (in particular for the one-use token).
      await assertCreationWindow(options.expectedWindow ?? null);
      if (!(Date.now() < deadline)) throw new ProviderWriteRefused("replay-expired");
    }
    const { response, body: answer } = await requestProviderJson(STRIPE_REQUEST_TIMEOUT_MS, url, request);
    options.answered?.(response);
    let body: T;
    try {
      body = parseStripeResponse<T>(response, answer, options.paymentCreate ?? false, !!options.creationDispatch);
    } catch (error) {
      // A refund creation that Stripe answered with an error keeps the closed fields of that answer,
      // and the provider code the first error already carries.
      if (init.method === "POST" && path === "/v1/refunds" && error instanceof ProviderAdapterError) {
        throw new ProcessorRefundRejectedError(
          error.category,
          error.message,
          refundCreateRejection(response, answer),
          error.providerCode,
        );
      }
      throw error;
    }
    if (options.paymentCreate && path === "/v1/checkout/sessions" && !checkoutSessionReference(body)) {
      throw new Error("Stripe did not return a Checkout Session.");
    }
    return body;
  }

  async function stripeRequest<T>(
    path: string,
    init: RequestInit,
    requestOptions: Readonly<{
      idempotencyKey?: string | null;
      creationDispatch?: PaymentCreationDispatch | undefined;
      prepared?: ProviderWriteResult | undefined;
      write?:
        | Readonly<{
            binding: ProviderWriteBinding;
            window?: ProviderWriteWindow | null | undefined;
            governance?: ProviderCancelGovernance | undefined;
          }>
        | undefined;
    }> = {},
  ): Promise<T> {
    const covered =
      init.method === "POST" &&
      /^\/v1\/(customers|payment_intents|setup_intents|checkout\/sessions|(?:payment_intents|setup_intents)\/[A-Za-z0-9_]+\/cancel)$/.test(
        path,
      );
    if (!covered) return rawStripeRequest<T>(path, init, requestOptions);
    const paymentCreate =
      requestOptions.write !== undefined && isPaymentCreateWriter(requestOptions.write.binding.writerKind);
    const window = await resolveWriteWindow(requestOptions.write?.window);
    const pin = requestOptions.creationDispatch?.pin;
    const digest = pin ? await providerWriteDigest(paymentCreationEnvelope(path, String(init.body))) : undefined;
    if (pin && (pin.digest !== digest || (!window && pin.wireKey !== requestOptions.idempotencyKey))) {
      throw new ProviderWriteRefused("binding-drift");
    }
    if (!window)
      return rawStripeRequest<T>(path, init, {
        ...requestOptions,
        paymentCreate,
        ...(digest ? { digest } : {}),
      });
    if (!requestOptions.write) throw new ProviderWriteRefused("invalid-identity");
    const target = path.endsWith("/cancel") ? path.split("/").at(-2)! : null;
    return executeGovernedProviderWrite(options, {
      window,
      binding: requestOptions.write.binding,
      governance: requestOptions.write.governance,
      ...(pin
        ? {
            paymentCreation: {
              wireKey: pin.wireKey,
              ...(requestOptions.prepared ? { prepared: requestOptions.prepared } : {}),
            },
          }
        : {}),
      envelope: {
        bodyKind: init.body === undefined ? "absent" : "form",
        bodyText: init.body === undefined ? null : String(init.body),
        method: "POST",
        endpoint: path,
        target,
        accountScope: "platform",
        connectedAccountReference: null,
        apiVersion: STRIPE_API_VERSION,
      },
      send: (envelope, idempotencyKey) =>
        rawStripeRequest<T>(
          envelope.endpoint,
          {
            method: envelope.method,
            ...(envelope.bodyKind === "form" ? { body: envelope.bodyText! } : {}),
          },
          {
            idempotencyKey,
            paymentCreate,
            creationDispatch: requestOptions.creationDispatch,
            expectedWindow: window,
            ...(digest ? { digest } : {}),
          },
        ),
      retrieve: (reference) =>
        rawStripeRequest<T>(
          `${target ? path.slice(0, path.lastIndexOf("/", path.lastIndexOf("/") - 1)) : path}/${encodeURIComponent(reference)}`,
          { method: "GET" },
        ),
      response: (body) => ({
        reference:
          typeof body === "object" && body !== null && "id" in body && typeof body.id === "string" ? body.id : null,
        captured:
          path === "/v1/payment_intents" &&
          typeof body === "object" &&
          body !== null &&
          "status" in body &&
          body.status === "succeeded",
      }),
      definitiveFailure: isDefinitiveStripeFailure,
    });
  }

  function replayablePaymentRequest(input: CreateProcessorPaymentInput) {
    const amount = moneyToMinorUnits(normalizeMoneyAmount(input.amount, "Payment amount"));
    if (input.savedCheckoutInstrument?.providerReference) {
      return {
        endpoint: "/v1/payment_intents",
        body: toFormBody({
          amount: String(amount),
          currency: input.currencyCode,
          ...stripeCustomerEntry(
            input.savedCheckoutInstrument.providerCustomerReference ?? input.providerCustomerReference,
          ),
          payment_method: input.savedCheckoutInstrument.providerReference,
          // Without a list, Stripe takes only what the account has turned on. A payment recorded before
          // the category was has none, and is sent again as it was sent the first time.
          ...(input.savedCheckoutInstrument.paymentMethodCategory
            ? allowedMethodTypes(input.savedCheckoutInstrument.paymentMethodCategory)
            : {}),
          confirm: "true",
          off_session: input.savedCheckoutInstrument.confirmationExperience === "off-session-token" ? "true" : "false",
          description: input.description,
          statement_descriptor_suffix: statementDescriptorSuffix,
          transfer_group: `payment:${input.paymentId}`,
          ...cardAuthenticationEntries(input),
          ...paymentMetadataEntries(input, {
            funds_strategy: "platform-held",
            transfer_group: `payment:${input.paymentId}`,
            saved_checkout_instrument_id: input.savedCheckoutInstrument.instrumentId,
            saved_checkout_instrument_confirmation: input.savedCheckoutInstrument.confirmationExperience,
          }),
          ...cardAuthenticationMetadataEntries(input),
          ...marketplaceRiskMetadataEntries(input),
        }),
        idempotencyKey: input.idempotencyKey ?? `payments:payment:${input.paymentId}:saved-method:create`,
        writerKind: "payment-saved" as const,
      };
    }
    const paymentReturnUrl = normalizeOptionalText(input.returnUrl) ?? "http://localhost/account/payments";
    return {
      endpoint: "/v1/checkout/sessions",
      body: toFormBody({
        mode: "payment",
        ui_mode: "elements",
        return_url: paymentReturnUrl,
        ...allowedMethodTypes(input.paymentMethodCategory),
        client_reference_id: input.paymentId,
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": input.currencyCode,
        "line_items[0][price_data][unit_amount]": String(amount),
        "line_items[0][price_data][product_data][name]": input.description,
        "payment_intent_data[transfer_group]": `payment:${input.paymentId}`,
        "payment_intent_data[statement_descriptor_suffix]": statementDescriptorSuffix,
        ...stripeCustomerEntry(input.providerCustomerReference ?? input.savePaymentMethod?.providerCustomerReference),
        ...orderMethodOptions(input),
        ...paymentMetadataEntries(input, {}, "payment_intent_data[metadata]"),
        ...cardAuthenticationMetadataEntries(input, "payment_intent_data[metadata]"),
        ...(input.savedCheckoutInstrument
          ? {
              "payment_intent_data[metadata][saved_checkout_instrument_id]": input.savedCheckoutInstrument.instrumentId,
              "payment_intent_data[metadata][saved_checkout_instrument_confirmation]":
                input.savedCheckoutInstrument.confirmationExperience,
            }
          : {}),
        ...(input.savePaymentMethod
          ? {
              customer: input.savePaymentMethod.providerCustomerReference,
              "payment_intent_data[setup_future_usage]": "off_session",
              "payment_intent_data[metadata][saved_payment_consent_id]": input.savePaymentMethod.consentId,
              "metadata[saved_payment_consent_id]": input.savePaymentMethod.consentId,
              "metadata[saved_payment_consent_text]": input.savePaymentMethod.consentText,
            }
          : {}),
        ...marketplaceRiskMetadataEntries(input, "payment_intent_data[metadata]"),
        ...paymentMetadataEntries(input),
        ...cardAuthenticationMetadataEntries(input),
        ...(input.savedCheckoutInstrument
          ? {
              "metadata[saved_checkout_instrument_id]": input.savedCheckoutInstrument.instrumentId,
              "metadata[saved_checkout_instrument_confirmation]": input.savedCheckoutInstrument.confirmationExperience,
            }
          : {}),
        "metadata[funds_strategy]": "platform-held",
        "metadata[transfer_group]": `payment:${input.paymentId}`,
        "metadata[client_ip_collected]":
          (input.clientRiskContext?.ipCollected ?? Boolean(input.clientRiskContext?.ipAddress)) ? "true" : "false",
        "metadata[user_agent_collected]":
          (input.clientRiskContext?.userAgentCollected ?? Boolean(input.clientRiskContext?.userAgent))
            ? "true"
            : "false",
        ...marketplaceRiskMetadataEntries(input),
      }),
      idempotencyKey: input.idempotencyKey ?? `payments:payment:${input.paymentId}:create`,
      writerKind: "payment-checkout" as const,
    };
  }

  async function sendReplayablePayment(
    input: CreateProcessorPaymentInput,
    window: ProviderWriteWindow | null,
    prepared?: ProviderWriteResult,
  ): Promise<CreatedProcessorPayment> {
    const request = replayablePaymentRequest(input);
    const body = await stripeRequest<StripePaymentIntentResponse & StripeCheckoutSessionResponse>(
      request.endpoint,
      { method: "POST", body: request.body },
      {
        idempotencyKey: request.idempotencyKey,
        write: {
          window,
          binding: {
            writerKind: request.writerKind,
            logicalOperationId: input.paymentId,
            ownerAccountId: input.buyerAccountId,
          },
        },
        creationDispatch: input.creationDispatch,
        prepared,
      },
    );
    const intent = request.writerKind === "payment-saved";
    const evidence =
      body &&
      (intent ? mapPaymentIntentReconciliationResult(body) : mapCheckoutSessionReconciliationResult(body, null));
    if (!evidence) throw new Error("Stripe did not return a payment object id.");
    return {
      processorName: evidence.processorName,
      processorPaymentKind: evidence.processorPaymentKind,
      processorPaymentReference: evidence.processorPaymentReference,
      processorClientSecret: body.client_secret?.trim() ?? null,
      processorRedirectUrl: intent ? paymentIntentAuthenticationUrl(body) : (body.url?.trim() ?? null),
      processorStatus: evidence.processorStatus,
      ...(input.creationDispatch ? creationEvidence(evidence) : {}),
    };
  }

  async function cancellationBinding(
    governance: ProviderCancelGovernance,
    writerKind: "cancel-payment" | "cancel-setup",
  ) {
    if (governance.kind === "ungoverned") return undefined;
    const rows = await options.evidenceWindowProviderWrite?.readWindow(governance.rowKey.windowId);
    const original = rows?.find(
      (row) =>
        row.key.objectClass === governance.rowKey.objectClass &&
        row.key.creationOrdinal === governance.rowKey.creationOrdinal &&
        row.key.operation === "create",
    );
    if (!original) throw new ProviderWriteRefused("invalid-identity");
    return {
      window: { windowId: original.key.windowId, expiresAt: original.replayDeadline },
      governance,
      binding: {
        writerKind,
        ownerAccountId: original.binding.ownerAccountId,
        logicalOperationId: `evidence-window/v1:${original.key.windowId}:${original.key.objectClass}:${original.key.creationOrdinal}:create`,
      },
    };
  }

  async function resolveWriteWindow(expected?: ProviderWriteWindow | null) {
    const current = await options.evidenceWindowCorrelation?.currentOpenWindow();
    if (expected === null && current) throw new ProviderWriteRefused("window-ineligible");
    return expected === null ? null : (expected ?? current ?? null);
  }

  async function assertCreationWindow(expected: ProviderWriteWindow | null) {
    const correlation = options.evidenceWindowCorrelation;
    if (!correlation) throw new ProviderWriteRefused("window-ineligible");
    const current = await correlation.currentOpenWindow();
    if (
      expected === null
        ? current !== null
        : !current ||
          current.windowId !== expected.windowId ||
          current.expiresAt !== expected.expiresAt ||
          !(Date.now() < Date.parse(expected.expiresAt))
    ) {
      throw new ProviderWriteRefused("window-ineligible");
    }
  }

  async function retrievePaymentMethod(providerReference: string): Promise<ProcessorSavedPaymentMethod | null> {
    const reference = normalizeOptionalText(providerReference);
    if (!reference) {
      return null;
    }
    const method = await stripeRequest<StripePaymentMethodResponse>(
      `/v1/payment_methods/${encodeURIComponent(reference)}`,
      { method: "GET" },
    );
    return methodToSave(method);
  }

  async function retrievePaymentIntentPaymentMethod(
    paymentIntentReference: string | null,
  ): Promise<ProcessorSavedPaymentMethod | null> {
    if (!paymentIntentReference) {
      return null;
    }
    const intent = await stripeRequest<StripePaymentIntentResponse>(
      `/v1/payment_intents/${encodeURIComponent(paymentIntentReference)}`,
      { method: "GET" },
    );
    const methodReference = paymentMethodReference(intent.payment_method);
    if (!methodReference) {
      return null;
    }
    return retrievePaymentMethod(methodReference);
  }

  async function retrieveChargeFactsForIntent(
    intent: StripePaymentIntentResponse,
  ): Promise<Pick<ProcessorPaymentReconciliationResult, "liabilityShiftOutcome" | "returnedMoney">> {
    const latestCharge = intent.latest_charge;
    const chargeReference = stripeObjectReference(latestCharge);
    if (!chargeReference) {
      return { liabilityShiftOutcome: null };
    }
    const charge =
      latestCharge && typeof latestCharge !== "string"
        ? latestCharge
        : await stripeRequest<StripeChargeResponse>(`/v1/charges/${encodeURIComponent(chargeReference)}`, {
            method: "GET",
          });
    const returnedMoney = returnedMoneyFromCharge(charge);
    return {
      liabilityShiftOutcome: liabilityShiftOutcomeFromCharge(
        charge,
        threeDSecureRequestedFromMetadata(intent.metadata),
      ),
      ...(returnedMoney ? { returnedMoney } : {}),
    };
  }

  async function retrieveSetupIntentPaymentMethod(
    setupIntentReference: string | null,
  ): Promise<ProcessorSavedPaymentMethod | null> {
    if (!setupIntentReference) {
      return null;
    }
    const setupIntent = await stripeRequest<StripeSetupIntentResponse>(
      `/v1/setup_intents/${encodeURIComponent(setupIntentReference)}`,
      { method: "GET" },
    );
    const methodReference = paymentMethodReference(setupIntent.payment_method);
    if (!methodReference || !setupFinished(setupIntent)) {
      return null;
    }
    return retrievePaymentMethod(methodReference);
  }

  return {
    getPublicConfiguration() {
      return publicConfiguration;
    },
    async createCustomer(input: CreateProcessorCustomerInput): Promise<CreatedProcessorCustomer> {
      const body = await stripeRequest<StripeCustomerResponse>(
        "/v1/customers",
        {
          method: "POST",
          body: toFormBody({
            ...(input.displayName?.trim() ? { name: input.displayName.trim() } : {}),
            ...(input.email?.trim() ? { email: input.email.trim() } : {}),
            "metadata[account_id]": input.accountId,
          }),
        },
        {
          idempotencyKey: input.idempotencyKey ?? `payments:account:${input.accountId}:stripe-customer`,
          write: {
            window: input.evidenceWindow,
            binding: { writerKind: "customer", logicalOperationId: input.accountId, ownerAccountId: input.accountId },
          },
        },
      );

      if (!body.id?.trim()) {
        throw new Error("Stripe did not return a customer id.");
      }

      return {
        processorName: "stripe",
        providerCustomerReference: body.id,
      };
    },
    async createSetupSession(input: CreateProcessorSetupSessionInput): Promise<CreatedProcessorSetupSession> {
      const window = await resolveWriteWindow(input.evidenceWindow);
      if (
        window &&
        (!input.setupReferenceId ||
          (input.uiMode !== "embedded" &&
            input.returnUrl !==
              `${GOVERNED_RETURN_ORIGIN}${GOVERNED_SETUP_PATH}?setupReferenceId=${encodeURIComponent(input.setupReferenceId)}`))
      ) {
        throw new ProviderWriteRefused("unsafe-material");
      }
      const setupBinding = {
        window,
        binding: {
          writerKind: input.uiMode === "embedded" ? ("setup-embedded" as const) : ("setup-hosted" as const),
          logicalOperationId: input.setupReferenceId ?? input.consentId,
          ownerAccountId: input.accountId,
        },
      };
      if (input.uiMode === "embedded") {
        const body = await stripeRequest<StripeSetupIntentResponse>(
          "/v1/setup_intents",
          {
            method: "POST",
            body: toFormBody({
              customer: input.providerCustomerReference,
              usage: "off_session",
              ...savedMethods,
              "metadata[account_id]": input.accountId,
              "metadata[setup_reference]": input.consentId,
              "metadata[saved_payment_consent_id]": input.consentId,
              "metadata[saved_payment_consent_text]": input.consentText,
            }),
          },
          {
            idempotencyKey: input.idempotencyKey ?? `payments:account:${input.accountId}:setup:${input.consentId}`,
            write: setupBinding,
          },
        );

        if (!body.id?.trim()) {
          throw new Error("Stripe did not return a setup intent id.");
        }

        return {
          processorName: "stripe",
          processorSetupKind: "setup-intent",
          processorSetupReference: body.id,
          processorClientSecret: body.client_secret?.trim() ?? null,
          processorRedirectUrl: null,
          processorStatus: body.status?.trim() ?? "requires_payment_method",
        };
      }

      const setupReturnUrl = normalizeOptionalText(input.returnUrl) ?? "http://localhost/account/payment-methods";
      const body = await stripeRequest<StripeCheckoutSessionResponse>(
        "/v1/checkout/sessions",
        {
          method: "POST",
          body: toFormBody({
            mode: "setup",
            ...savedMethods,
            customer: input.providerCustomerReference,
            currency: input.currencyCode,
            ui_mode: "hosted_page",
            success_url: setupReturnUrl,
            cancel_url: setupReturnUrl,
            client_reference_id: input.accountId,
            "metadata[account_id]": input.accountId,
            "metadata[setup_reference]": input.consentId,
            "metadata[saved_payment_consent_id]": input.consentId,
            "metadata[saved_payment_consent_text]": input.consentText,
          }),
        },
        {
          idempotencyKey: input.idempotencyKey ?? `payments:account:${input.accountId}:setup:${input.consentId}`,
          write: setupBinding,
        },
      );

      if (!body.id?.trim()) {
        throw new Error("Stripe did not return a setup checkout session id.");
      }

      return {
        processorName: "stripe",
        processorSetupKind: "checkout-setup-session",
        processorSetupReference: body.id,
        processorClientSecret: body.client_secret?.trim() ?? null,
        processorRedirectUrl: body.url?.trim() ?? null,
        processorStatus: body.status?.trim() ?? "open",
      };
    },
    async retrieveSetupSessionResult(processorSetupReference: string): Promise<ProcessorSetupSessionResult> {
      if (processorSetupReference.startsWith("seti_")) {
        const setupIntent = await stripeRequest<StripeSetupIntentResponse>(
          `/v1/setup_intents/${encodeURIComponent(processorSetupReference)}`,
          { method: "GET" },
        );
        const methodReference = paymentMethodReference(setupIntent.payment_method);
        const savedPaymentMethod =
          setupIntent.payment_method && typeof setupIntent.payment_method !== "string"
            ? methodToSave(setupIntent.payment_method, setupIntent)
            : methodReference && setupFinished(setupIntent)
              ? await retrievePaymentMethod(methodReference)
              : null;

        return {
          processorName: "stripe",
          processorSetupReference,
          processorStatus: setupIntent.status?.trim() ?? "unknown",
          setupIntentReference: setupIntent.id,
          savedPaymentMethod,
        };
      }

      const session = await stripeRequest<StripeCheckoutSessionResponse>(
        `/v1/checkout/sessions/${encodeURIComponent(processorSetupReference)}`,
        { method: "GET" },
      );
      const setupIntentReference = setupIntentReferenceFromSession(session);
      return {
        processorName: "stripe",
        processorSetupReference: session.id,
        processorStatus: session.status?.trim() ?? "unknown",
        setupIntentReference,
        savedPaymentMethod: await retrieveSetupIntentPaymentMethod(setupIntentReference),
      };
    },
    retrieveSavedPaymentMethod: retrievePaymentMethod,
    async detachSavedPaymentMethod(
      providerReference: string,
      idempotencyKey?: string,
    ): Promise<ProcessorSavedPaymentMethod | null> {
      const reference = normalizeOptionalText(providerReference);
      if (!reference) {
        return null;
      }
      const method = await stripeRequest<StripePaymentMethodResponse>(
        `/v1/payment_methods/${encodeURIComponent(reference)}/detach`,
        { method: "POST", body: toFormBody({}) },
        idempotencyKey === undefined ? undefined : { idempotencyKey },
      );
      return mapSavedPaymentMethod(method);
    },
    async createPaymentSession(input: CreateProcessorPaymentInput): Promise<CreatedProcessorPayment> {
      const window = await resolveWriteWindow(input.evidenceWindow);
      if (
        window &&
        !input.savedCheckoutInstrument?.providerReference &&
        !["account", "checkout"].some(
          (root) =>
            input.returnUrl === `${GOVERNED_RETURN_ORIGIN}/${root}/payments/${encodeURIComponent(input.paymentId)}`,
        )
      ) {
        throw new ProviderWriteRefused("unsafe-material");
      }
      const amount = moneyToMinorUnits(normalizeMoneyAmount(input.amount, "Payment amount"));
      if (input.purpose === "wallet-funding") {
        // A card authentication requirement must never be bypassed by a conflicting method hint.
        const bank = input.paymentMethodCategory === "bank-account" && !input.cardAuthentication;
        const body = await stripeRequest<StripePaymentIntentResponse>(
          "/v1/payment_intents",
          {
            method: "POST",
            body: toFormBody({
              amount: String(amount),
              currency: input.currencyCode,
              ...(bank
                ? allowedMethodTypes(input.paymentMethodCategory)
                : { "allowed_payment_method_types[0]": "card" }),
              description: input.description,
              ...stripeCustomerEntry(
                input.savedCheckoutInstrument?.providerCustomerReference ?? input.providerCustomerReference,
              ),
              ...(input.savedCheckoutInstrument
                ? { payment_method: input.savedCheckoutInstrument.providerReference }
                : {}),
              ...paymentMetadataEntries(input),
              ...(bank ? orderMethodOptions(input) : cardAuthenticationEntries(input)),
              ...marketplaceRiskMetadataEntries(input),
            }),
          },
          { idempotencyKey: input.idempotencyKey ?? `payments:wallet-funding:${input.paymentId}:create` },
        );
        if (!body.id?.trim()) throw new Error("wallet_funding_provider_identity_missing");
        return {
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: body.id,
          processorClientSecret: body.client_secret?.trim() ?? null,
          processorRedirectUrl: null,
          processorStatus: body.status?.trim() ?? "unknown",
        };
      }
      if (input.confirmationTokenId) {
        const returnUrl = normalizeOptionalText(input.returnUrl);
        if (!returnUrl || !isPaymentConfirmationTokenId(input.confirmationTokenId) || window) {
          throw new DeferredPaymentNotSent("New card confirmation is unavailable.");
        }
        if (!input.creationDispatch) throw new ProviderWriteRefused("invalid-identity");
        // Checkout takes a card or Link, whatever else the Stripe account has turned on. Stripe wants
        // the same choice of methods here as the form had, and a form says so in its token's metadata.
        // The claim is taken after this read. Payments ends a payment whose claim was never taken, so
        // the buyer can pay again if the second read fails too.
        const tokenPath = `/v1/confirmation_tokens/${encodeURIComponent(input.confirmationTokenId)}`;
        const token = await readTwice(() => stripeRequest<ConfirmationTokenResponse>(tokenPath, { method: "GET" }));
        const method = token?.payment_method_preview?.type;
        if (!method) throw new ProviderWriteRefused("write-unresolved");
        if ((method !== "card" && method !== "link") || (token.setup_future_usage && !input.savePaymentMethod)) {
          throw new DeferredPaymentNotSent("Check your payment details and try a new Pay submission.");
        }
        const intent = await rawStripeRequest<StripePaymentIntentResponse>(
          "/v1/payment_intents",
          {
            method: "POST",
            body: toFormBody({
              amount: String(amount),
              currency: input.currencyCode,
              capture_method: "automatic",
              confirm: "true",
              confirmation_token: input.confirmationTokenId,
              // Override the token's SDK default so Checkout can follow a hosted 3DS challenge.
              use_stripe_sdk: "false",
              return_url: returnUrl,
              description: input.description,
              statement_descriptor_suffix: statementDescriptorSuffix,
              transfer_group: `payment:${input.paymentId}`,
              ...stripeCustomerEntry(
                input.providerCustomerReference ?? input.savePaymentMethod?.providerCustomerReference,
              ),
              ...cardAuthenticationEntries(input),
              ...paymentMetadataEntries(input, { funds_strategy: "platform-held" }),
              ...cardAuthenticationMetadataEntries(input),
              ...marketplaceRiskMetadataEntries(input),
              ...(input.savePaymentMethod
                ? {
                    setup_future_usage: "off_session",
                    "metadata[saved_payment_consent_id]": input.savePaymentMethod.consentId,
                    "metadata[saved_payment_consent_text]": input.savePaymentMethod.consentText,
                  }
                : {}),
              ...(token.metadata?.[FORM_METHODS_KEY] === "card" ? { "allowed_payment_method_types[0]": "card" } : {}),
            }),
          },
          {
            idempotencyKey: input.idempotencyKey ?? `payments:payment:${input.paymentId}:create`,
            paymentCreate: true,
            creationDispatch: input.creationDispatch,
            expectedWindow: null,
          },
        );
        const evidence = intent && mapPaymentIntentReconciliationResult(intent);
        if (!evidence) throw new Error("Stripe did not return a payment intent id.");
        return {
          processorName: evidence.processorName,
          processorPaymentKind: evidence.processorPaymentKind,
          processorPaymentReference: evidence.processorPaymentReference,
          processorClientSecret: null,
          processorRedirectUrl: paymentIntentAuthenticationUrl(intent),
          processorStatus: evidence.processorStatus,
          ...creationEvidence(evidence),
        };
      }

      return sendReplayablePayment(input, window);
    },
    async pinPaymentCreation(input) {
      if (input.confirmationTokenId || input.purpose) throw new ProviderWriteRefused("unsafe-material");
      const window = input.evidenceWindow ?? null;
      await assertCreationWindow(window);
      const request = replayablePaymentRequest(input);
      const envelope = paymentCreationEnvelope(request.endpoint, request.body.toString());
      const digest = await providerWriteDigest(envelope);
      let prepared: ProviderWriteResult | undefined;
      let wireKey = request.idempotencyKey;
      let journalDeadline: string | null = null;
      if (window) {
        if (!options.evidenceWindowProviderWrite) throw new ProviderWriteRefused("window-ineligible");
        const binding = {
          writerKind: request.writerKind,
          logicalOperationId: input.paymentId,
          ownerAccountId: input.buyerAccountId,
        };
        validateProviderMaterial(binding, envelope);
        prepared = await options.evidenceWindowProviderWrite.reserveOrResolve({
          windowId: window.windowId,
          binding,
          envelope,
          retentionSeconds: 3600,
        });
        const row = requireProviderWrite(prepared);
        if (row.digest !== digest || row.key.windowId !== window.windowId)
          throw new ProviderWriteRefused("binding-drift");
        wireKey = providerWriteIdempotencyKey(row.key);
        journalDeadline = row.replayDeadline;
      }
      const pin = { wireKey, digest, journalDeadline };
      return {
        pin,
        create: (dispatch) =>
          sendReplayablePayment({ ...input, creationDispatch: { ...dispatch, pin } }, window, prepared),
      };
    },
    async retrieveWalletFundingConfirmation(fundingId, processorPaymentReference) {
      const intent = await stripeRequest<StripePaymentIntentResponse>(
        `/v1/payment_intents/${encodeURIComponent(processorPaymentReference)}`,
        { method: "GET" },
      );
      if (
        intent.id !== processorPaymentReference ||
        intent.metadata?.payment_id !== fundingId ||
        intent.metadata?.purpose !== "wallet-funding"
      )
        return null;
      return {
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference,
        processorClientSecret: intent.client_secret?.trim() ?? null,
        processorRedirectUrl: null,
        processorStatus: intent.status ?? "unknown",
      };
    },
    async createAgenticPaymentSession(input: AgenticProcessorPaymentInput): Promise<CreatedProcessorPayment> {
      if (input.evidenceWindow || (await options.evidenceWindowCorrelation?.currentOpenWindow()))
        throw new ProviderWriteRefused("unsafe-material");
      const amount = moneyToMinorUnits(normalizeMoneyAmount(input.amount, "Payment amount"));
      const body = await stripeRequest<StripePaymentIntentResponse>(
        "/v1/payment_intents",
        {
          method: "POST",
          body: toFormBody({
            amount: String(amount),
            currency: input.currencyCode,
            ...stripeCustomerEntry(input.providerCustomerReference),
            shared_payment_granted_token: input.agenticPayment.sharedPaymentGrantedToken,
            confirm: "true",
            description: input.description,
            statement_descriptor_suffix: statementDescriptorSuffix,
            transfer_group: `payment:${input.paymentId}`,
            ...cardAuthenticationEntries(input),
            ...paymentMetadataEntries(input, {
              funds_strategy: "platform-held",
              transfer_group: `payment:${input.paymentId}`,
              ucp_payment_handler: "stripe-shared-payment-token",
            }),
            ...cardAuthenticationMetadataEntries(input),
            ...marketplaceRiskMetadataEntries(input),
          }),
        },
        {
          idempotencyKey: input.idempotencyKey ?? `payments:payment:${input.paymentId}:agentic:create`,
          creationDispatch: input.creationDispatch,
        },
      );

      if (!body.id?.trim()) {
        throw new Error("Stripe did not return a payment intent id.");
      }

      return {
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference: body.id,
        processorClientSecret: body.client_secret?.trim() ?? null,
        processorRedirectUrl: null,
        processorStatus: body.status?.trim() ?? "requires_confirmation",
        ...(input.creationDispatch ? creationEvidence(mapPaymentIntentReconciliationResult(body)) : {}),
      };
    },
    async retrieveCheckoutSessionPaymentIntentReference(reference) {
      if (!/^cs_[A-Za-z0-9_]+$/.test(reference)) return null;
      const session = await stripeRequest<StripeCheckoutSessionResponse | null>(
        `/v1/checkout/sessions/${encodeURIComponent(reference)}`,
        { method: "GET", redirect: "error" },
      );
      if (!session || checkoutSessionReference(session) !== reference) return null;
      const intent = paymentIntentReferenceFromSession(session);
      return intent && /^pi_[A-Za-z0-9_]+$/.test(intent) ? intent : null;
    },
    async retrievePaymentResult(processorPaymentReference: string) {
      const reference = normalizeOptionalText(processorPaymentReference);
      if (!reference) {
        return null;
      }

      if (reference.startsWith("cs_")) {
        const session = await stripeRequest<StripeCheckoutSessionResponse>(
          `/v1/checkout/sessions/${encodeURIComponent(reference)}`,
          { method: "GET" },
        );
        if (checkoutSessionReference(session) !== reference) return null;
        const paymentIntentReference = paymentIntentReferenceFromSession(session);
        const paymentIntent = paymentIntentReference
          ? await stripeRequest<StripePaymentIntentResponse>(
              `/v1/payment_intents/${encodeURIComponent(paymentIntentReference)}`,
              { method: "GET" },
            )
          : null;
        const result = mapCheckoutSessionReconciliationResult(session, paymentIntent);
        return result && paymentIntent
          ? { ...result, ...bankDepositAction(paymentIntent), ...(await retrieveChargeFactsForIntent(paymentIntent)) }
          : result;
      }

      const intent = await stripeRequest<StripePaymentIntentResponse>(
        `/v1/payment_intents/${encodeURIComponent(reference)}`,
        { method: "GET" },
      );
      const result = mapPaymentIntentReconciliationResult(intent);
      return result
        ? { ...result, ...bankDepositAction(intent), ...(await retrieveChargeFactsForIntent(intent)) }
        : null;
    },
    async cancelPayment(processorPaymentReference: string, governance: ProviderCancelGovernance) {
      const reference = normalizeOptionalText(processorPaymentReference);
      if (!reference || !reference.startsWith("pi_")) {
        throw new Error("Only direct payment intents can be cancelled through the payment processor gateway.");
      }
      const intent = await stripeRequest<StripePaymentIntentResponse>(
        `/v1/payment_intents/${encodeURIComponent(reference)}/cancel`,
        { method: "POST" },
        { write: await cancellationBinding(governance, "cancel-payment") },
      );
      const result = mapPaymentIntentReconciliationResult(intent);
      if (!result) {
        throw new Error("Stripe payment intent cancellation did not return a payment result.");
      }
      return result;
    },
    async closePayment(processorPaymentReference: string) {
      const reference = normalizeOptionalText(processorPaymentReference);
      if (!reference) return null;
      const waitsOnBuyer = (status: string | null | undefined) =>
        status === "requires_payment_method" || status === "requires_confirmation" || status === "requires_action";
      const read = async () => {
        const session = reference.startsWith("cs_")
          ? await stripeRequest<StripeCheckoutSessionResponse>(
              `/v1/checkout/sessions/${encodeURIComponent(reference)}`,
              { method: "GET" },
            )
          : null;
        const intentReference = session ? paymentIntentReferenceFromSession(session) : reference;
        const intent = intentReference
          ? await stripeRequest<StripePaymentIntentResponse>(
              `/v1/payment_intents/${encodeURIComponent(intentReference)}`,
              { method: "GET" },
            )
          : null;
        const result = session
          ? mapCheckoutSessionReconciliationResult(session, intent)
          : intent && mapPaymentIntentReconciliationResult(intent);
        return result?.processorPaymentReference === reference ? { session, intent, result } : null;
      };

      let current = await read();
      if (!current) return null;
      // Stripe expires an open session and cancels a direct intent. The intent of a completed session can only
      // finish or fail there.
      const path = current.session
        ? current.session.status === "open"
          ? `/v1/checkout/sessions/${encodeURIComponent(reference)}/expire`
          : null
        : waitsOnBuyer(current.intent?.status)
          ? `/v1/payment_intents/${encodeURIComponent(reference)}/cancel`
          : null;
      // An evidence window accounts for every write made while it is open, and this one is not part of it.
      if (path && !(await resolveWriteWindow())) {
        try {
          await stripeRequest(path, { method: "POST" });
        } catch {
          // Refused or unanswered: the read below says what the processor holds.
        }
        current = await read();
        if (!current) return null;
      }

      const { session, intent, result } = current;
      const closed =
        result.outcome !== "captured" &&
        (intent?.status === "canceled" ||
          (session?.status === "expired" && (!intent || waitsOnBuyer(intent.status))) ||
          // The buyer cannot give a completed session another payment method.
          (session?.status === "complete" && intent?.status === "requires_payment_method"));
      return {
        closed,
        result: closed && result.outcome !== "failed" ? { ...result, outcome: "cancelled" as const } : result,
      };
    },
    async cancelSetupSession(
      processorSetupReference: string,
      governance: ProviderCancelGovernance,
    ): Promise<ProcessorSetupSessionCancellationResult> {
      const reference = normalizeOptionalText(processorSetupReference);
      if (!reference || !reference.startsWith("seti_")) {
        return closedSetupCancellationResult({
          outcome: "refused",
          reason: "invalid-reference",
          httpStatus: null,
        });
      }

      let initial: StripeSetupIntentResponse;
      try {
        initial = await stripeRequest<StripeSetupIntentResponse>(`/v1/setup_intents/${encodeURIComponent(reference)}`, {
          method: "GET",
        });
      } catch (error) {
        return setupCancellationFailure(error);
      }

      const initialStatus = normalizeOptionalText(initial?.status ?? null);
      if (initialStatus === "canceled" || initialStatus === "succeeded") {
        return closedSetupCancellationResult({
          outcome: "already-terminal",
          processorStatus: initialStatus,
        });
      }
      if (!isSetupCancellationEligibleStatus(initialStatus)) {
        return closedSetupCancellationResult({
          outcome: "refused",
          reason: "unexpected-status",
          httpStatus: 200,
        });
      }

      let writeObservation: SetupCancellationWriteObservation;
      try {
        const canceled = await stripeRequest<StripeSetupIntentResponse>(
          `/v1/setup_intents/${encodeURIComponent(reference)}/cancel`,
          { method: "POST", body: toFormBody({}) },
          {
            idempotencyKey: setupCancellationIdempotencyKey(reference),
            write: await cancellationBinding(governance, "cancel-setup"),
          },
        );
        if (normalizeOptionalText(canceled?.status ?? null) === "canceled") {
          return closedSetupCancellationResult({ outcome: "cancelled", processorStatus: "canceled" });
        }
        writeObservation = { kind: "successful-non-canceled" };
      } catch (error) {
        writeObservation = setupCancellationWriteObservation(error);
      }

      let reconciled: StripeSetupIntentResponse;
      try {
        reconciled = await stripeRequest<StripeSetupIntentResponse>(
          `/v1/setup_intents/${encodeURIComponent(reference)}`,
          { method: "GET" },
        );
      } catch (error) {
        return setupCancellationFailure(error);
      }

      const reconciledStatus = normalizeOptionalText(reconciled?.status ?? null);
      if (reconciledStatus === "canceled" || reconciledStatus === "succeeded") {
        return closedSetupCancellationResult({
          outcome: "already-terminal",
          processorStatus: reconciledStatus,
        });
      }
      if (!isSetupCancellationEligibleStatus(reconciledStatus)) {
        return closedSetupCancellationResult({
          outcome: "refused",
          reason: "unexpected-status",
          httpStatus: 200,
        });
      }

      if (writeObservation.kind === "provider-rejected") {
        return closedSetupCancellationResult({
          outcome: "refused",
          reason: "provider-rejected",
          httpStatus: writeObservation.httpStatus,
        });
      }
      if (writeObservation.kind === "transport-failure") {
        return closedSetupCancellationResult({
          outcome: "refused",
          reason: "transport-failure",
          httpStatus: null,
        });
      }
      return closedSetupCancellationResult({
        outcome: "refused",
        reason: "unexpected-status",
        httpStatus: 200,
      });
    },
    async retrievePaymentResultByPaymentId(paymentId) {
      const normalizedPaymentId = normalizeOptionalText(paymentId);
      if (!normalizedPaymentId) {
        return null;
      }

      const query = `metadata['payment_id']:'${stripeSearchLiteral(normalizedPaymentId)}'`;
      const searchParams = new URLSearchParams({ query, limit: "1" });
      const result = await stripeRequest<StripeSearchResult<StripePaymentIntentResponse>>(
        `/v1/payment_intents/search?${searchParams.toString()}`,
        { method: "GET" },
      );
      // "None" ends a payment, so only an empty list says it. An answer that cannot be read says nothing.
      if (!Array.isArray(result?.data)) throw new Error("Stripe's payment search answer could not be read.");
      if (result.data.length === 0) return null;
      const intent: StripePaymentIntentResponse | null | undefined = result.data[0];
      const paymentResult = intent ? mapPaymentIntentReconciliationResult(intent) : null;
      if (!intent || !paymentResult) throw new Error("The payment Stripe's search returned could not be read.");
      return { ...paymentResult, ...(await retrieveChargeFactsForIntent(intent)) };
    },
    // Checkout Sessions cannot be searched by metadata, so this reads the ones created in the time range.
    async findCheckoutSessionReferenceByPaymentId(paymentId, created) {
      const matches: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const query = new URLSearchParams({
          "created[gte]": String(Math.floor(created.from.getTime() / 1000)),
          "created[lte]": String(Math.ceil(created.until.getTime() / 1000)),
          limit: "100",
        });
        if (cursor) query.set("starting_after", cursor);
        const result = await stripeRequest<
          Readonly<{
            data: readonly (StripeCheckoutSessionResponse & Readonly<{ client_reference_id?: string | null }>)[];
            has_more: boolean;
          }>
        >(`/v1/checkout/sessions?${query}`, { method: "GET" });
        if (!Array.isArray(result.data) || typeof result.has_more !== "boolean") return null;
        for (const session of result.data) {
          if (session.client_reference_id === paymentId || session.metadata?.payment_id === paymentId)
            matches.push(session.id);
        }
        if (matches.length > 1) return null;
        if (!result.has_more) return matches[0] ?? null;
        const last = result.data.at(-1)?.id;
        if (!last || last === cursor) return null;
        cursor = last;
      }
      return null;
    },
    async createRefund(input: CreateProcessorRefundInput): Promise<CreatedProcessorRefund> {
      const amount = moneyToMinorUnits(normalizeMoneyAmount(input.amount, "Refund amount"));
      const paymentIntentReference = input.processorPaymentReference.startsWith("cs_")
        ? paymentIntentReferenceFromSession(
            await stripeRequest<StripeCheckoutSessionResponse>(
              `/v1/checkout/sessions/${encodeURIComponent(input.processorPaymentReference)}`,
              { method: "GET" },
            ),
          )
        : input.processorPaymentReference;

      if (!paymentIntentReference) {
        throw new Error("Stripe checkout session does not have a refundable payment intent.");
      }

      const orderIdsMetadata = boundedOrderIdsMetadataValue(input.orderIds);
      const body = await stripeRequest<StripeRefundResponse>(
        "/v1/refunds",
        {
          method: "POST",
          body: toFormBody({
            payment_intent: paymentIntentReference,
            amount: String(amount),
            reason: "requested_by_customer",
            "metadata[payment_id]": input.paymentId,
            "metadata[refund_id]": input.refundId,
            "metadata[order_ids]": orderIdsMetadata.orderIds,
            ...(orderIdsMetadata.truncated ? { "metadata[order_ids_truncated]": "true" } : {}),
            "metadata[refund_reason]": input.reason,
            ...(input.purpose ? { "metadata[purpose]": input.purpose } : {}),
          }),
        },
        {
          idempotencyKey: input.idempotencyKey ?? `payments:refund:${input.refundId}`,
        },
      ).catch((error: unknown) => {
        // Wallet funding decides from the closed fields of the answer, not from a class of refusal.
        if (input.purpose === "wallet-funding") throw error;
        if (!(error instanceof ProviderAdapterError) || error.providerStatus !== 400) throw error;
        // Stripe holds this idempotency key for a request with other contents. It says nothing here
        // about what that request did.
        if (error.providerCode === idempotencyKeyReusedCode) {
          throw ProviderAdapterError.idempotencyConflict(error.message, error.providerStatus);
        }
        // Stripe answers 400 with one of these codes when it will never make this refund as sent.
        // Faults of access, rate or availability carry other statuses and stay open to a retry.
        if (error.providerCode !== undefined && definitiveRefundRefusalCodes.has(error.providerCode)) {
          throw ProviderAdapterError.definitiveRefusal(error.message, error.providerStatus, error.providerCode);
        }
        throw error;
      });

      if (!body.id?.trim()) {
        throw new Error("Stripe did not return a refund id.");
      }

      const processorStatus = body.status?.trim() ?? "pending";
      return {
        processorName: "stripe",
        processorRefundReference: body.id,
        processorStatus,
        failureReason: refundFailureReason(body, processorStatus),
      };
    },
    async retrievePaymentRefunds(input) {
      const paymentIntentReference = input.processorPaymentReference.startsWith("cs_")
        ? paymentIntentReferenceFromSession(
            await stripeRequest<StripeCheckoutSessionResponse>(
              `/v1/checkout/sessions/${encodeURIComponent(input.processorPaymentReference)}`,
              { method: "GET" },
            ),
          )
        : input.processorPaymentReference;
      if (!paymentIntentReference) return null;

      const refunds: {
        refundId: string | null;
        processorRefundReference: string;
        amount: string;
        currencyCode: string | null;
        processorStatus: string;
      }[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const query = new URLSearchParams({ payment_intent: paymentIntentReference, limit: "100" });
        if (cursor) query.set("starting_after", cursor);
        const result = await stripeRequest<Readonly<{ data: readonly StripeRefundResponse[]; has_more: boolean }>>(
          `/v1/refunds?${query}`,
          { method: "GET" },
        );
        if (!Array.isArray(result.data) || typeof result.has_more !== "boolean") return null;
        for (const refund of result.data) {
          const { id, amount, status } = refund;
          if (!id || typeof id !== "string" || !Number.isSafeInteger(amount) || amount! <= 0 || !status) return null;
          // A refund Stripe failed or cancelled moved no money and does not stand in the way of another.
          if (status === "failed" || status === "canceled" || status === "cancelled") continue;
          const refundId = refund.metadata?.refund_id?.trim() || null;
          // A refund carrying this request's id belongs to this payment, or the answer is not one to act on.
          if (refundId === input.refundId && refund.metadata?.payment_id !== input.paymentId) return null;
          refunds.push({
            refundId,
            processorRefundReference: id,
            amount: centsToMoneyAmount(BigInt(amount!)),
            currencyCode: listedCurrency(refund),
            processorStatus: status,
          });
        }
        if (!result.has_more) return { refunds };
        const last = result.data.at(-1)?.id;
        if (!last || last === cursor) return null;
        cursor = last;
      }
      // More refunds than this reads: what the payment holds is not settled.
      return null;
    },
    async retrieveWalletFundingRefund(input): Promise<ProcessorRefundLookup> {
      const indeterminate = (reason: Extract<ProcessorRefundLookup, { outcome: "indeterminate" }>["reason"]) =>
        ({ outcome: "indeterminate", reason }) as const;
      const matches: StripeRefundResponse[] = [];
      try {
        if (input.processorRefundReference) {
          matches.push(
            await stripeRequest<StripeRefundResponse>(
              `/v1/refunds/${encodeURIComponent(input.processorRefundReference)}`,
              { method: "GET" },
            ),
          );
        } else {
          // Only the whole list, read to its last page, can show that a refund is not there. A page
          // that fails, is malformed or does not advance leaves the answer open.
          const refunds: ProcessorListedRefund[] = [];
          let evidenceId: string | null = null;
          let cursor: string | undefined;
          for (let page = 0; ; page += 1) {
            if (page === 10) return indeterminate("page-limit");
            const query = new URLSearchParams({ payment_intent: input.processorPaymentReference, limit: "100" });
            if (cursor) query.set("starting_after", cursor);
            const result = await rawStripeRequest<Readonly<{
              data: readonly StripeRefundResponse[];
              has_more: boolean;
            }> | null>(
              `/v1/refunds?${query}`,
              { method: "GET" },
              {
                answered: (response) => {
                  evidenceId = closedReference(response.headers.get("Request-Id"), "req");
                },
              },
            );
            if (!result || !Array.isArray(result.data) || typeof result.has_more !== "boolean")
              return indeterminate("malformed");
            for (const listed of result.data) {
              if (!listed || typeof listed.id !== "string" || !listed.id || typeof listed.status !== "string")
                return indeterminate("malformed");
              refunds.push({
                processorRefundReference: listed.id,
                status: closedCode(listed.status) ?? "unknown",
                refundId: boundedText(listed.metadata?.refund_id),
                paymentId: boundedText(listed.metadata?.payment_id),
                purpose: boundedText(listed.metadata?.purpose),
                amount:
                  Number.isSafeInteger(listed.amount) && listed.amount! > 0
                    ? centsToMoneyAmount(BigInt(listed.amount!))
                    : null,
                currencyCode: listedCurrency(listed),
              });
              if (listed.metadata?.refund_id === input.refundId) matches.push(listed);
            }
            if (matches.length > 1) return indeterminate("duplicate");
            if (!result.has_more) break;
            const last = result.data.at(-1)?.id;
            if (!last || last === cursor) return indeterminate("non-advancing");
            cursor = last;
          }
          if (matches.length === 0) {
            return evidenceId ? { outcome: "absent", evidenceId, refunds } : indeterminate("malformed");
          }
        }
      } catch {
        return indeterminate("error");
      }
      const [refund] = matches;
      if (
        refund === undefined ||
        refund.metadata?.payment_id !== input.fundingId ||
        refund.metadata?.refund_id !== input.refundId ||
        refund.metadata?.purpose !== "wallet-funding" ||
        refund.payment_intent !== input.processorPaymentReference ||
        refund.currency !== "usd" ||
        !Number.isSafeInteger(refund.amount) ||
        refund.amount! <= 0 ||
        !refund.id
      )
        return indeterminate("identity-mismatch");
      const status: ProcessorRefundResult["status"] =
        refund.status === "succeeded" || refund.status === "failed" || refund.status === "pending"
          ? refund.status
          : refund.status === "canceled" || refund.status === "cancelled"
            ? "cancelled"
            : "unknown";
      return {
        outcome: "found",
        refund: {
          ...input,
          processorRefundReference: refund.id,
          amount: centsToMoneyAmount(BigInt(refund.amount!)),
          currencyCode: "usd",
          status,
          failureReason: closedCode(refund.failure_reason),
          failureBalanceTransactionReference: closedReference(refund.failure_balance_transaction, "txn"),
        },
      };
    },
    async retrievePaymentDisputes(input) {
      const query = new URLSearchParams({ payment_intent: input.processorPaymentReference, limit: "100" });
      const result = await stripeRequest<Readonly<{ data?: readonly StripeWebhookObject[]; has_more?: boolean }>>(
        `/v1/disputes?${query}`,
        { method: "GET" },
      );
      // A payment has a few disputes at most, so a list that goes on is not one to act on.
      if (!Array.isArray(result.data) || result.has_more !== false) return null;
      const disputes = [];
      for (const dispute of result.data as readonly StripeWebhookObject[]) {
        const providerDisputeId = normalizeOptionalText(dispute.id);
        const status = normalizeOptionalText(dispute.status);
        if (
          !providerDisputeId ||
          !status ||
          stripeObjectReference(dispute.payment_intent) !== input.processorPaymentReference
        )
          return null;
        // Read as its own report would be. Stripe reports these two ends as a closed dispute that was not won.
        const ended = status === "prevented" || status === "charge_refunded";
        const report = mapWebhookEvent({
          id: providerDisputeId,
          type: ended ? "charge.dispute.closed" : "charge.dispute.updated",
          data: { object: dispute },
        });
        disputes.push({
          providerDisputeId,
          amount: report?.amount ?? null,
          currencyCode: report?.currencyCode ?? null,
          feeAmount: report?.disputeFeeAmount ?? null,
          lifecycleState: disputeStatuses.has(status) ? (report?.disputeLifecycleState ?? null) : null,
        });
      }
      return disputes;
    },
    async listDisputeReports(input) {
      const types = ["charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed"];
      const maxPages = 5;
      const reports: PaymentProcessorWebhookEvent[] = [];
      let after: string | null = null;
      for (let page = 0; page < maxPages; page += 1) {
        const query = new URLSearchParams({
          limit: "100",
          "created[gte]": String(Math.floor(input.from.getTime() / 1000)),
          "created[lte]": String(Math.floor(input.until.getTime() / 1000)),
        });
        for (const type of types) query.append("types[]", type);
        if (after) query.set("starting_after", after);
        const result: Readonly<{ data?: readonly StripeEventEnvelope[]; has_more?: boolean }> = await stripeRequest(
          `/v1/events?${query}`,
          { method: "GET" },
        );
        if (!Array.isArray(result.data) || typeof result.has_more !== "boolean") return null;
        for (const event of result.data as readonly StripeEventEnvelope[]) {
          const report = mapWebhookEvent(event);
          if (report?.kind === "payment-disputed") reports.push(report);
        }
        // Stripe lists the newest first.
        if (!result.has_more) return { reports: reports.reverse(), complete: true };
        after = normalizeOptionalText((result.data as readonly StripeEventEnvelope[]).at(-1)?.id);
        if (!after) return null;
      }
      return { reports: reports.reverse(), complete: false };
    },
    async submitDisputeEvidence(input) {
      const providerDisputeId = normalizeOptionalText(input.providerDisputeId);
      if (!providerDisputeId) {
        throw new Error("Stripe dispute evidence submission requires a dispute id.");
      }

      const path = `/v1/disputes/${encodeURIComponent(providerDisputeId)}`;
      let closedWithoutEvidence = false;
      const body = await stripeRequest<StripeDisputeResponse>(
        path,
        {
          method: "POST",
          body: toFormBody({
            ...disputeEvidenceEntries(input.evidence),
            submit: "true",
            "metadata[payment_id]": input.paymentId,
            "metadata[processor_payment_reference]": input.processorPaymentReference,
            ...(input.providerChargeReference
              ? { "metadata[provider_charge_reference]": input.providerChargeReference }
              : {}),
          }),
        },
        {
          idempotencyKey: input.idempotencyKey ?? `payments:dispute:${providerDisputeId}:evidence`,
        },
      ).catch(async (error: unknown) => {
        // Stripe keeps its first answer to a key, a 500 included, and refuses the key once the evidence
        // differs. Neither says whether evidence arrived, from us or from an operator, so ask the dispute.
        const status = error instanceof ProviderAdapterError ? error.providerStatus : undefined;
        if (status !== 400 && status !== 500) throw error;
        const dispute = await stripeRequest<
          StripeDisputeResponse & Readonly<{ evidence_details?: Readonly<{ submission_count?: number }> | null }>
        >(path, { method: "GET" });
        if (!dispute.evidence_details?.submission_count) {
          // Stripe takes no more evidence in these statuses.
          closedWithoutEvidence = ["won", "lost", "warning_closed", "prevented"].includes(dispute.status?.trim() ?? "");
          if (!closedWithoutEvidence) throw error;
        }
        return dispute;
      });

      if (!body.id?.trim()) {
        throw new Error("Stripe did not return a dispute id after evidence submission.");
      }

      const processorStatus = body.status?.trim() ?? "unknown";
      if (closedWithoutEvidence) {
        return { outcome: "closed-without-evidence", providerDisputeId: body.id, processorStatus };
      }

      return {
        outcome: "submitted",
        processorName: "stripe",
        providerDisputeId: body.id,
        processorStatus,
        submittedAt: new Date().toISOString(),
      };
    },
    async parseWebhook(input) {
      const event = readStripeWebhookEvent<StripeEventEnvelope>(input, webhookSecrets, webhookToleranceSeconds);
      const mapped = mapWebhookEvent(event);
      if (!mapped) {
        throw new ProviderWebhookError(
          "unknown-event",
          "Stripe webhook event type is not supported.",
          event.id,
          event.type,
          false,
        );
      }

      if (
        mapped.kind === "payment-early-fraud-warning" ||
        mapped.kind === "payment-fraud-review-opened" ||
        mapped.kind === "payment-fraud-review-closed"
      ) {
        const chargeReference =
          normalizeOptionalText(mapped.providerChargeReference ?? null) ??
          (mapped.processorPaymentReference.startsWith("ch_") ? mapped.processorPaymentReference : null);
        if (chargeReference) {
          const charge = await stripeRequest<StripeChargeResponse>(
            `/v1/charges/${encodeURIComponent(chargeReference)}`,
            { method: "GET" },
          );
          const paymentIntentReference = paymentIntentReferenceFromCharge(charge);
          return {
            ...mapped,
            processorPaymentKind: paymentIntentReference ? "payment-intent" : mapped.processorPaymentKind,
            processorPaymentReference: paymentIntentReference ?? mapped.processorPaymentReference,
            internalPaymentId:
              mapped.internalPaymentId ??
              (metadataPaymentId(charge as StripeWebhookObject) as PaymentProcessorWebhookEvent["internalPaymentId"]),
            providerChargeReference: chargeReference,
            chargeDisputed: Boolean(charge.disputed),
          };
        }
      }

      if (mapped.kind === "saved-payment-setup-succeeded") {
        const setupIntentReference = mapped.setupIntentReference ?? null;
        return {
          ...mapped,
          savedPaymentMethod:
            mapped.savedPaymentMethod ?? (await retrieveSetupIntentPaymentMethod(setupIntentReference)),
        };
      }

      if (mapped.kind === "payment-captured") {
        const object = event.data?.object;
        const consentId = normalizeOptionalText(object?.metadata?.saved_payment_consent_id ?? null);
        const paymentIntentReference =
          stripeObjectReference(object?.payment_intent) ??
          (mapped.processorPaymentReference.startsWith("pi_") ? mapped.processorPaymentReference : null);
        const chargeReference =
          stripeObjectReference(object?.latest_charge) ?? stripeObjectReference(object?.charge) ?? null;
        const charge = chargeReference
          ? await stripeRequest<StripeChargeResponse>(`/v1/charges/${encodeURIComponent(chargeReference)}`, {
              method: "GET",
            })
          : null;
        const liabilityShiftOutcome = charge
          ? liabilityShiftOutcomeFromCharge(charge, threeDSecureRequestedFromMetadata(object?.metadata))
          : liabilityShiftOutcomeFromCharge(object as StripeChargeResponse);
        const returnedMoney = charge && returnedMoneyFromCharge(charge);
        const captured = returnedMoney ? { ...mapped, returnedMoney } : mapped;
        if (consentId && paymentIntentReference) {
          return {
            ...captured,
            liabilityShiftOutcome,
            savedPaymentMethod: await retrievePaymentIntentPaymentMethod(paymentIntentReference),
          };
        }
        if (liabilityShiftOutcome) {
          return {
            ...captured,
            liabilityShiftOutcome,
          };
        }
        return captured;
      }

      if (mapped.kind === "payment-failed") {
        const liabilityShiftOutcome = liabilityShiftOutcomeFromFailure(event.data?.object as StripeWebhookObject);
        if (liabilityShiftOutcome) {
          return {
            ...mapped,
            liabilityShiftOutcome,
          };
        }
      }

      if (mapped.kind === "payment-failed") {
        const object = event.data?.object;
        const paymentIntentReference =
          typeof object?.payment_intent === "string"
            ? normalizeOptionalText(object.payment_intent)
            : mapped.processorPaymentReference.startsWith("pi_")
              ? mapped.processorPaymentReference
              : null;
        return {
          ...mapped,
          savedPaymentMethod: await retrievePaymentIntentPaymentMethod(paymentIntentReference),
        };
      }

      if (mapped.kind === "payment-refunded") {
        const object = event.data?.object;
        const refund =
          object?.metadata?.order_ids_truncated === "true" ? { ...mapped, orderIdsTruncated: true } : mapped;
        const chargeReference =
          stripeObjectReference(object?.charge) ??
          (mapped.processorPaymentReference.startsWith("ch_") ? mapped.processorPaymentReference : null);
        if (chargeReference && (!mapped.refundedAmount || mapped.processorPaymentReference.startsWith("ch_"))) {
          const charge = await stripeRequest<StripeChargeResponse>(
            `/v1/charges/${encodeURIComponent(chargeReference)}`,
            { method: "GET" },
          );
          const paymentIntentReference = paymentIntentReferenceFromCharge(charge);
          return {
            ...refund,
            processorPaymentKind: paymentIntentReference ? "payment-intent" : mapped.processorPaymentKind,
            processorPaymentReference: paymentIntentReference ?? mapped.processorPaymentReference,
            refundedAmount: mapped.refundedAmount ?? minorUnitsToMoney(charge.amount_refunded ?? null),
            internalPaymentId:
              mapped.internalPaymentId ??
              (metadataPaymentId(charge as StripeWebhookObject) as PaymentProcessorWebhookEvent["internalPaymentId"]),
          };
        }
        return refund;
      }

      if (
        mapped.kind === "payment-disputed" &&
        mapped.processorPaymentReference.startsWith("ch_") &&
        !mapped.internalPaymentId
      ) {
        const charge = await stripeRequest<StripeChargeResponse>(
          `/v1/charges/${encodeURIComponent(mapped.processorPaymentReference)}`,
          { method: "GET" },
        );
        const paymentIntentReference = paymentIntentReferenceFromCharge(charge);
        return {
          ...mapped,
          processorPaymentKind: paymentIntentReference ? "payment-intent" : mapped.processorPaymentKind,
          processorPaymentReference: paymentIntentReference ?? mapped.processorPaymentReference,
          internalPaymentId: metadataPaymentId(
            charge as StripeWebhookObject,
          ) as PaymentProcessorWebhookEvent["internalPaymentId"],
        };
      }

      return mapped;
    },
  };
}

// Stripe marks a reused idempotency key whose request differs from the first one by error type; it gives no code.
const idempotencyKeyReusedCode = "idempotency_error";

/** Stripe's error code. An error that has only the reused-idempotency-key type reads as that type. */
function stripeErrorCode(body: unknown): string | undefined {
  const error = (body as { error?: { code?: unknown; type?: unknown } } | null)?.error;
  const code = error?.code ?? (error?.type === idempotencyKeyReusedCode ? idempotencyKeyReusedCode : undefined);
  return typeof code === "string" ? code : undefined;
}

/**
 * Stripe's reason for a refund it failed or cancelled, such as `insufficient_funds`. A refund in
 * any other status has none, and neither does a reason that is not a plain code.
 */
function refundFailureReason(refund: unknown, status: string): string | null {
  if (status !== "failed" && status !== "canceled" && status !== "cancelled") return null;
  const reason = (refund as { failure_reason?: unknown } | null)?.failure_reason;
  return typeof reason === "string" && /^[a-z][a-z0-9_]{0,127}$/.test(reason) ? reason : null;
}

type SetupCancellationWriteObservation =
  | Readonly<{ kind: "successful-non-canceled" }>
  | Readonly<{ kind: "provider-rejected"; httpStatus: number }>
  | Readonly<{ kind: "transport-failure" }>;

function isSetupCancellationEligibleStatus(status: string | null): boolean {
  return status === "requires_payment_method" || status === "requires_confirmation" || status === "requires_action";
}

function setupCancellationIdempotencyKey(reference: string): string {
  const digest = createHash("sha256").update(reference, "utf8").digest("hex");
  return `payments:setup-intent-cancel:v1:${digest}`;
}

function closedSetupCancellationResult(value: unknown): ProcessorSetupSessionCancellationResult {
  const parsed = parseProcessorSetupSessionCancellationResult(value);
  if (!parsed) {
    throw new Error("Stripe produced an invalid setup-session cancellation result.");
  }
  return parsed;
}

function setupCancellationFailure(error: unknown): ProcessorSetupSessionCancellationResult {
  if (
    error instanceof ProviderAdapterError &&
    typeof error.providerStatus === "number" &&
    Number.isInteger(error.providerStatus) &&
    error.providerStatus >= 100 &&
    error.providerStatus <= 599
  ) {
    return error.providerStatus === 404
      ? closedSetupCancellationResult({ outcome: "not-found" })
      : closedSetupCancellationResult({
          outcome: "refused",
          reason: "provider-rejected",
          httpStatus: error.providerStatus,
        });
  }
  return closedSetupCancellationResult({
    outcome: "refused",
    reason: "transport-failure",
    httpStatus: null,
  });
}

function setupCancellationWriteObservation(error: unknown): SetupCancellationWriteObservation {
  return error instanceof ProviderAdapterError &&
    typeof error.providerStatus === "number" &&
    Number.isInteger(error.providerStatus) &&
    error.providerStatus >= 100 &&
    error.providerStatus <= 599
    ? { kind: "provider-rejected", httpStatus: error.providerStatus }
    : { kind: "transport-failure" };
}

/**
 * Stripe error codes that say a refund will never be made as it was sent: the charge is already
 * refunded, is in dispute, cannot be refunded, or has less left than the refund asks for.
 */
const definitiveRefundRefusalCodes: ReadonlySet<string> = new Set([
  "charge_already_refunded",
  "charge_disputed",
  "charge_not_refundable",
  "refund_disputed_payment",
  "amount_too_large",
]);

/** Every status Stripe documents for a dispute. One it adds later says nothing here about the money. */
const disputeStatuses: ReadonlySet<string> = new Set([
  "warning_needs_response",
  "warning_under_review",
  "warning_closed",
  "needs_response",
  "under_review",
  "won",
  "lost",
  "prevented",
  "charge_refunded",
]);

// The ways to pay an account can save. Link stays readable because Checkout still takes it. A bank account has to be
// confirmed at once: a typed-in one waits days for small deposits, while the page says that saving takes seconds.
const savedMethods = {
  "allowed_payment_method_types[0]": "card",
  "allowed_payment_method_types[1]": "us_bank_account",
  "payment_method_options[us_bank_account][verification_method]": "instant",
};

// Stripe can still report another type, for example from a setup that began before the list was sent.
// It is left out, not refused with an error, so the webhook or the payment it came with still completes.
function methodToSave(
  method: StripePaymentMethodResponse,
  setup?: StripeSetupIntentResponse,
): ProcessorSavedPaymentMethod | null {
  if (setup && !setupFinished(setup)) return null;
  return ["card", "us_bank_account", "link"].includes(method.type ?? "") ? mapSavedPaymentMethod(method) : null;
}

// A bank account typed in before setups asked for one confirmed at once is on its setup days before the small deposits
// confirm it. Stripe reports the end of the setup, and only then is it a way to pay.
function setupFinished(setup: StripeSetupIntentResponse): boolean {
  return setup.status === "succeeded";
}

/** What an order can be paid with, by category. Payments keeps a Link method as a card. */
function allowedMethodTypes(category: CreateProcessorPaymentInput["paymentMethodCategory"]): Record<string, string> {
  return category === "bank-account"
    ? { "allowed_payment_method_types[0]": "us_bank_account" }
    : { "allowed_payment_method_types[0]": "card", "allowed_payment_method_types[1]": "link" };
}

/**
 * An order holds stock while it waits for its money, so it only takes a bank account that is confirmed at once. A typed-in
 * account waits days for small deposits.
 */
function orderMethodOptions(
  input: Pick<CreateProcessorPaymentInput, "cardAuthentication" | "paymentMethodCategory">,
): Record<string, string> {
  return input.paymentMethodCategory === "bank-account"
    ? { "payment_method_options[us_bank_account][verification_method]": "instant" }
    : cardAuthenticationEntries(input);
}

type MicrodepositNextAction = Readonly<{
  type?: string | null;
  verify_with_microdeposits?: Readonly<{
    arrival_date?: number | null;
    hosted_verification_url?: string | null;
    microdeposit_type?: string | null;
  }> | null;
}>;

/** The small deposits a buyer has to confirm because they typed the bank account in, while Stripe waits for that. */
function bankDepositAction(
  intent: StripePaymentIntentResponse,
): Pick<ProcessorPaymentReconciliationResult, "buyerAction"> {
  const action: MicrodepositNextAction | null | undefined = intent.next_action;
  if (intent.status !== "requires_action" || action?.type !== "verify_with_microdeposits") return {};
  const deposits = action.verify_with_microdeposits;
  const url = normalizeOptionalText(deposits?.hosted_verification_url ?? null);
  if (!url || !/^https:\/\//i.test(url)) return {};
  const arrival = deposits?.arrival_date;
  return {
    buyerAction: {
      kind: "confirm-bank-deposits",
      depositType: deposits?.microdeposit_type === "descriptor_code" ? "descriptor-code" : "amounts",
      arrivesAt: typeof arrival === "number" && arrival > 0 ? new Date(arrival * 1000).toISOString() : null,
      url,
    },
  };
}

/**
 * Checkout's card form writes `card` under this key of its confirmation token when it was drawn with
 * `allowedPaymentMethodTypes: ["card"]`. A form without it offered every method. Stripe refuses a
 * payment whose list differs from the form's. The buyer can change the value, and then only their
 * own payment is refused.
 */
const FORM_METHODS_KEY = "allowed_payment_method_types";

type ConfirmationTokenResponse = Readonly<{
  metadata?: Readonly<Record<string, string>> | null;
  payment_method_preview?: { type?: string };
  setup_future_usage?: string | null;
}>;

/** Stripe did not accept the request itself. An idempotency error has another type: it speaks of an earlier request. */
function isInvalidRequest(body: unknown): boolean {
  const error = typeof body === "object" && body !== null && "error" in body ? body.error : null;
  return (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "invalid_request_error" &&
    !("payment_intent" in error && error.payment_intent)
  );
}

/** Asks once more after a lost answer or a server error. Only for reads: they change nothing at Stripe. */
async function readTwice<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ProviderAdapterError && (error.providerStatus ?? 500) < 500) throw error;
    return read();
  }
}
