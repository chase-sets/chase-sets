export type ProviderFailureCategory =
  | "configuration"
  | "authentication"
  | "capability_missing"
  | "balance_insufficient"
  | "provider_unavailable"
  | "provider_declined"
  | "unknown";

export class ProviderAdapterError extends Error {
  public constructor(
    public readonly category: ProviderFailureCategory,
    message: string,
    public readonly providerStatus?: number,
    /**
     * The provider answered and will keep refusing this request as it stands: nothing was created, and trying again
     * cannot help. False for anything a later attempt could change, and whenever that is not certain.
     */
    public readonly definiteRefusal: boolean = false,
    /** The provider's own machine-readable reason, when it gave one. */
    public readonly providerCode?: string,
  ) {
    super(message);
    this.name = "ProviderAdapterError";
  }

  /** Builds the error for an answer that refuses this request for good; see {@link ProviderDefinitiveRefusalError}. */
  public static definitiveRefusal(message: string, providerStatus: number, providerCode: string): ProviderAdapterError {
    return new ProviderDefinitiveRefusalError(message, providerStatus, providerCode);
  }

  /** Builds the error for a write whose idempotency key the provider holds for another request; see {@link ProviderIdempotencyConflictError}. */
  public static idempotencyConflict(message: string, providerStatus: number): ProviderAdapterError {
    return new ProviderIdempotencyConflictError(message, providerStatus);
  }
}

/** Whether the provider will never carry out this request as sent, so nothing was created by it. */
export function isDefiniteProviderRefusal(error: unknown): boolean {
  return error instanceof ProviderAdapterError && error.definiteRefusal;
}

/**
 * The provider did not answer in time, so the caller does not know whether a write took effect. It
 * carries no `providerStatus`, because only an answer from the provider can be a refusal. Repeat a
 * write only with its original idempotency key.
 */
export class ProviderTimeoutError extends ProviderAdapterError {
  public readonly code = "provider_timeout";

  public constructor(timeoutMs: number) {
    super("provider_unavailable", `The provider did not answer within ${timeoutMs / 1000} seconds.`);
  }
}

/**
 * What a processor's answer said when it did not create a refund. Every field is a closed, bounded
 * value copied from the answer or null; the answer's message text is never part of it.
 */
export type ProcessorRefundRejection = Readonly<{
  httpStatus: number;
  /** The processor's id for the request that got this answer. */
  providerRequestId: string | null;
  type: string | null;
  code: string | null;
  messageCode: string | null;
  declineCode: string | null;
  param: string | null;
}>;

/**
 * The processor answered a refund creation with an error. It says what the answer was, not what it
 * means: whether the refund will never be made is for the caller to decide from `rejection` and from
 * what the processor then holds for the payment.
 */
export class ProcessorRefundRejectedError extends ProviderAdapterError {
  public constructor(
    category: ProviderFailureCategory,
    message: string,
    public readonly rejection: ProcessorRefundRejection,
    providerCode?: string,
  ) {
    super(category, message, rejection.httpStatus, false, providerCode);
  }
}

/**
 * Whether the provider answered with a refusal of any kind, judged by status alone: access faults and
 * not-found count too, although a later attempt could succeed. Use it only where a wrong answer moves
 * no money, such as a lookup that ends in review. For a write, use {@link isDefiniteProviderRefusal}.
 */
export function isProviderRefusal(error: unknown): boolean {
  const status = error instanceof ProviderAdapterError ? error.providerStatus : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 409 && status !== 429;
}

/**
 * The provider answered that it will never carry out this request as sent, for a reason about the
 * request itself. A fault of access, rate or availability is never one of these, because the same
 * request could still succeed later.
 */
export class ProviderDefinitiveRefusalError extends ProviderAdapterError {
  public constructor(message: string, providerStatus: number, providerCode: string) {
    super("provider_declined", message, providerStatus, true, providerCode);
  }
}

/**
 * The provider already holds this write's idempotency key for a request that differs from the one
 * sent, so it will never carry this request out under that key. What the first request did is not
 * known from this answer: ask the provider what it holds before sending anything under a new key.
 */
export class ProviderIdempotencyConflictError extends ProviderAdapterError {
  public constructor(message: string, providerStatus: number) {
    super("provider_declined", message, providerStatus, false, "idempotency_conflict");
  }
}

export type ProviderWebhookEndpoint = "payments" | "settlement" | "channels-ebay-account-deletion";

export type ProviderWebhookFailureClass =
  | "signature-invalid"
  | "unknown-event"
  | "schema-mismatch"
  | "handler-failure"
  | "inbox-conflict";

export type ProviderWebhookTelemetryEvent = Readonly<{
  endpoint: ProviderWebhookEndpoint;
  failureClass: ProviderWebhookFailureClass | null;
  outcome: "processed" | "ignored" | "failed";
  statusCode: number;
  retryable: boolean;
  providerEventId?: string | null;
  eventKind?: string | null;
  invariantCode?: ProviderWebhookInvariantCode;
  causeCode?: ProviderWebhookCauseCode;
  tokenMint?: ProviderKeyAuthorityOutcome;
  keyFetch?: ProviderKeyAuthorityOutcome;
  signatureRefusal?: ProviderSignatureRefusal | null;
}>;

/** `limited`: the provider was not asked now, because it was asked about several keys a moment ago. */
export type ProviderKeyAuthorityOutcome = "not-attempted" | "succeeded" | "refused" | "unavailable" | "limited";

/** Why a signed provider notice was refused, safe to log: it never carries a value from the notice. */
export type ProviderSignatureRefusal =
  | "header-missing"
  | "header-invalid"
  | "digest-unsupported"
  | "digest-mismatch"
  | "signature-mismatch";

export type ProviderWebhookCauseCode =
  | "postgres_idle_transaction_timeout"
  | "payment_webhook_target_not_ready"
  | "payment_webhook_reference_mismatch"
  | "PaymentsDomainError"
  | "ProviderAdapterError"
  | "TypeError"
  | "Error"
  | "unknown";

export type ProviderWebhookInvariantCommand =
  | "RecordPaymentAuthorization"
  | "RecordPaymentCapture"
  | "RecordPaymentFailure"
  | "CancelPayment"
  | "RecordPaymentEarlyFraudWarning"
  | "RecordPaymentFraudReviewOpened"
  | "RecordPaymentFraudReviewClosed"
  | "RecordPaymentLiabilityShiftOutcome";
export type ProviderWebhookInvariantCode = `${ProviderWebhookInvariantCommand}:validation_failed`;

export type ProviderWebhookTelemetry = Readonly<{
  record: (event: ProviderWebhookTelemetryEvent) => void;
}>;

export class ProviderWebhookError extends Error {
  public constructor(
    public readonly failureClass: ProviderWebhookFailureClass,
    message: string,
    public readonly providerEventId: string | null = null,
    public readonly eventKind: string | null = null,
    public readonly retryable: boolean = failureClass === "signature-invalid" || failureClass === "handler-failure",
    public readonly causeError?: unknown,
  ) {
    super(message);
    this.name = "ProviderWebhookError";
  }
}

export function providerWebhookErrorFromUnknown(
  error: unknown,
  options: Readonly<{
    providerEventId?: string | null;
    eventKind?: string | null;
  }> = {},
): ProviderWebhookError {
  if (error instanceof ProviderWebhookError) {
    return error;
  }

  const message = error instanceof Error ? error.message : "Provider webhook handler failed.";
  const normalized = message.toLowerCase();
  const failureClass: ProviderWebhookFailureClass =
    normalized.includes("signature") || normalized.includes("webhook secret") ? "signature-invalid" : "handler-failure";

  return new ProviderWebhookError(
    failureClass,
    message,
    options.providerEventId ?? null,
    options.eventKind ?? null,
    failureClass === "signature-invalid" || failureClass === "handler-failure",
    error,
  );
}

export function providerFailureCategoryFromHttpStatus(status: number): ProviderFailureCategory {
  if (status === 401 || status === 403) {
    return "authentication";
  }
  if (status === 400 || status === 404) {
    return "configuration";
  }
  if (status === 402) {
    return "provider_declined";
  }
  if (status === 409) {
    return "capability_missing";
  }
  if (status === 429 || status >= 500) {
    return "provider_unavailable";
  }
  return "unknown";
}

export function providerFailureCategoryFromText(
  value: string,
  fallback: ProviderFailureCategory = "unknown",
): ProviderFailureCategory {
  const normalized = value.toLowerCase();
  if (normalized.includes("balance") || normalized.includes("insufficient")) {
    return "balance_insufficient";
  }
  if (normalized.includes("capability") || normalized.includes("requirement")) {
    return "capability_missing";
  }
  if (normalized.includes("api key") || normalized.includes("auth")) {
    return "authentication";
  }
  if (normalized.includes("config") || normalized.includes("url")) {
    return "configuration";
  }
  return fallback;
}

export function providerFailureCategory(message: string, status: number): ProviderFailureCategory {
  return providerFailureCategoryFromText(message, providerFailureCategoryFromHttpStatus(status));
}

/**
 * Sends one request and reads its JSON answer. `timeoutMs` covers both, so an answer that starts and
 * then stalls also ends in a `ProviderTimeoutError`. A body that is not JSON is returned as null.
 */
export async function requestProviderJson(timeoutMs: number, url: string, init: RequestInit) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new ProviderTimeoutError(timeoutMs)), timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal;
  try {
    // Nothing may be awaited before this call: a caller can check a send deadline just before it.
    const response = await fetch(url, { ...init, signal });
    const body = await response.json().catch(() => {
      signal.throwIfAborted();
      return null;
    });
    return { response, body };
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(timer);
  }
}
