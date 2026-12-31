import {
  ProviderAdapterError,
  ProviderWebhookError,
  type ProviderWebhookCauseCode,
  type ProviderWebhookInvariantCode,
  type ProviderWebhookInvariantCommand,
} from "@chase-sets/http/provider-errors";
import { PaymentsDomainError } from "../../../support/runtime-support/common";
import { decidePayment } from "../domain/domain";

export class PaymentWebhookInvariant extends Error {
  constructor(readonly invariantCode: ProviderWebhookInvariantCode) {
    super("Payment webhook invariant rejected.");
  }
}

const permanentCommands = new Set<ProviderWebhookInvariantCommand>([
  "RecordPaymentAuthorization",
  "RecordPaymentCapture",
  "RecordPaymentFailure",
  "CancelPayment",
  "RecordPaymentEarlyFraudWarning",
  "RecordPaymentFraudReviewOpened",
  "RecordPaymentFraudReviewClosed",
  "RecordPaymentLiabilityShiftOutcome",
]);

/** No payment of ours belongs to what the report names. It may only be too early, so the report has to come again. */
export class PaymentWebhookTargetUnknown extends PaymentsDomainError {
  constructor() {
    super("Payment webhook target was not found.", "payment_webhook_target_not_ready");
  }
}

export const decideWebhookPayment: typeof decidePayment = (state, command) => {
  try {
    return decidePayment(state, command);
  } catch (error) {
    const type = command.type as ProviderWebhookInvariantCommand;
    if (error instanceof PaymentsDomainError && error.code === "validation_failed" && permanentCommands.has(type)) {
      throw new PaymentWebhookInvariant(`${type}:validation_failed`);
    }
    throw error;
  }
};

export function paymentWebhookErrorFromUnknown(
  error: unknown,
  options: Readonly<{ providerEventId?: string | null; eventKind?: string | null }> = {},
): ProviderWebhookError {
  if (error instanceof ProviderWebhookError) return error;
  return new ProviderWebhookError(
    "handler-failure",
    "Provider webhook handler failed.",
    options.providerEventId ?? null,
    options.eventKind ?? null,
    true,
    error,
  );
}

export function paymentWebhookFailureCause(error: ProviderWebhookError): ProviderWebhookCauseCode | undefined {
  if (error.failureClass !== "handler-failure") return undefined;
  const cause = error.causeError;
  if (cause instanceof PaymentsDomainError) {
    return cause.code === "payment_webhook_target_not_ready"
      ? "payment_webhook_target_not_ready"
      : "PaymentsDomainError";
  }
  if (cause instanceof ProviderAdapterError) return "ProviderAdapterError";
  if (cause instanceof Error && "code" in cause && cause.code === "25P03") return "postgres_idle_transaction_timeout";
  if (cause instanceof TypeError) return "TypeError";
  return cause instanceof Error ? "Error" : "unknown";
}
