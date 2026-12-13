import { createStripeConnectMoneyMovementGateway } from "@chase-sets/stripe-connect";
import { createFakeMoneyMovementGateway } from "@chase-sets/money-movement/test-support";
import { recordSettlementOperationSignal } from "@chase-sets/observability";
import type { PlatformMoneyMovementConfig } from "@chase-sets/platform-runtime/config-schema";
import type { WorkerJobLogger } from "@chase-sets/platform-runtime/worker-jobs";
import { settlementOperationLogFields, type SettlementOperationsRecorder } from "./operations";

export function createMoneyMovementGateway(
  config: PlatformMoneyMovementConfig,
  evidence: Pick<
    Parameters<typeof createStripeConnectMoneyMovementGateway>[0],
    "evidenceWindowCorrelation" | "evidenceWindowProviderWrite"
  >,
) {
  return config.kind === "stripe"
    ? createStripeConnectMoneyMovementGateway({
        evidenceWindowCorrelation: evidence.evidenceWindowCorrelation,
        evidenceWindowProviderWrite: evidence.evidenceWindowProviderWrite,
        secretKey: config.secretKey,
        webhookSecret: config.webhookSecret,
        previousWebhookSecrets: config.previousWebhookSecrets,
        accountsApi: config.connectAccountsApi,
        apiBaseUrl: config.apiBaseUrl,
      })
    : createFakeMoneyMovementGateway();
}

export function createSettlementOperationsRecorder(
  logger: Pick<WorkerJobLogger, "info">,
): SettlementOperationsRecorder {
  return {
    record(event) {
      recordSettlementOperationSignal({
        kind: String(event.kind ?? "unknown"),
        providerName: typeof event.providerName === "string" ? event.providerName : null,
        setupSurface: typeof event.setupSurface === "string" ? event.setupSurface : null,
        safeCategory: typeof event.safeCategory === "string" ? event.safeCategory : null,
        readinessStatus: typeof event.readinessStatus === "string" ? event.readinessStatus : null,
      });
      logger.info("Settlement operation recorded.", {
        type: "settlement.operation",
        ...settlementOperationLogFields(event),
      });
    },
  };
}
