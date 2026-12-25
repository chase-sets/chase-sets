import { composeWorkerJobs } from "@chase-sets/platform-runtime/worker-jobs";
import { workerContextRegistry } from "../src/context-registry";
import { createInfrastructureScheduledRunners } from "../src/scheduled-runners";
import type { PlatformWorkerConfig } from "../src/config";
import { createOrderPaymentDeadlineWorkerPorts } from "@chase-sets/payments/server";

export type RegisteredScheduledRunnerConfig = Pick<
  PlatformWorkerConfig,
  | "workerId"
  | "leaseTtlMs"
  | "paymentReconciliationIntervalMs"
  | "paymentDeadlineSweepIntervalMs"
  | "channelsConnectorLivenessSweepIntervalMs"
  | "supportRequestDeadlineSweepIntervalMs"
  | "supportEvidenceCleanupIntervalMs"
  | "customerFeedbackAttentionDigestIntervalMs"
  | "customerFeedbackAttentionTeamRecipientUserIds"
  | "reviewWindowSweepIntervalMs"
  | "reviewOpportunityReminderSweepIntervalMs"
  | "sellerAvailabilityRestoreSweepIntervalMs"
  | "sellerAwayWindowStartSweepIntervalMs"
  | "sellerFundsReleaseIntervalMs"
  | "spendHoldSweepIntervalMs"
  | "payoutReconciliationIntervalMs"
  | "liabilityReconciliationIntervalMs"
  | "marketRollupsCloserIntervalMs"
  | "settlementAccountLinkageCloserIntervalMs"
  | "gmvReconciliationIntervalMs"
  | "catalogProviderScopeRefreshIntervalMs"
  | "catalogDisplayIdentityRecomputeEnabled"
  | "googleMerchant"
  | "googleShoppingMaintenanceIntervalMs"
  | "googleShoppingMaintenanceBatchSize"
  | "googleShoppingRefreshWindowDays"
  | "googleShoppingDiagnosticsIntervalMs"
  | "googleShoppingDiagnosticsBatchSize"
  | "discoverySearchEmbeddings"
>;

export function createRegisteredScheduledRunners(
  input: Parameters<typeof createInfrastructureScheduledRunners>[0] &
    Readonly<{ config: RegisteredScheduledRunnerConfig }>,
) {
  const registry = workerContextRegistry.map((entry) => ({
    ...entry,
    manifest: {
      scheduledJobs: ("scheduledJobs" in entry.manifest ? entry.manifest.scheduledJobs : []).filter(
        (job) => job.group === "scheduled" && job.order < 200,
      ),
    },
  }));
  return composeWorkerJobs(
    registry,
    {
      ...input,
      config: input.config as PlatformWorkerConfig,
      logger: { ...input.logger, error: input.logger.warn },
      ports: createOrderPaymentDeadlineWorkerPorts(input.services),
      runtime: { services: input.services, mountedContexts: [], projectionGroups: [], subscriptionRunners: [] },
    },
    "proof",
    [{ order: 190, group: "scheduled", create: () => createInfrastructureScheduledRunners(input) }],
  ).scheduled;
}
