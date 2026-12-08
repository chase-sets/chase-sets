import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { PlatformPaymentProcessorConfig } from "@chase-sets/platform-runtime/config-schema";

export function createPaymentProcessorGateway(
  config: PlatformPaymentProcessorConfig,
  evidence: Pick<
    Parameters<typeof createStripePaymentProcessorGateway>[0],
    "evidenceWindowCorrelation" | "evidenceWindowProviderWrite"
  >,
) {
  return config.kind === "stripe"
    ? createStripePaymentProcessorGateway({
        evidenceWindowCorrelation: evidence.evidenceWindowCorrelation,
        evidenceWindowProviderWrite: evidence.evidenceWindowProviderWrite,
        secretKey: config.secretKey,
        publishableKey: config.publishableKey,
        webhookSecret: config.webhookSecret,
        previousWebhookSecrets: config.previousWebhookSecrets,
        apiBaseUrl: config.apiBaseUrl,
      })
    : createFakePaymentProcessorGateway();
}
