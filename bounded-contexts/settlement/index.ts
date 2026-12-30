import {
  createSettlementAccountLinkageCloserRunners,
  createSettlementSellerFundsReleaseRunners,
  createSettlementSpendHoldSweepRunners,
  createSettlementPayoutReconciliationRunners,
  createSettlementLiabilityReconciliationRunners,
  createSettlementJobRunners,
} from "./support/runtime-support/worker-jobs";
export { default as contextManifest } from "./context.json" with { type: "json" };

import {
  buildEventSubscriptionsFromManifest,
  defineBoundedContextModule,
  type BcEventSubscriptionHandler,
} from "@chase-sets/bounded-context-module";
import { createProjectionDependencyWaitError } from "@chase-sets/bounded-context-runtime";
import type { InventoryRecoveredItemValueReportedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import contextManifest from "./context.json" with { type: "json" };
import {
  settlementRetentionExemptions,
  settlementRetentionSchemaMigrations,
  settlementRetentionSweeps,
} from "./support/runtime-support/retention-policy";
import type { SettlementHostPorts, SettlementServices } from "./support/runtime-support/services";
import { buildSettlementApi, buildSettlementMoneyMovementWebhookApi } from "./api";
import { createSettlementServices } from "./support/runtime-support/services";
import { settlementSchemaMigrations, settlementSchemaSql } from "./support/runtime-support/schema";
import { platformPolicySchemaMigrations } from "@chase-sets/platform-policy/schema";
import { settlementUnloggedProjectionSchemaMigrations } from "./support/runtime-support/unlogged-projection-migrations";
import {
  inspectSettlementSeedState,
  reconcileSettlementBootstrapState,
  seedSettlementDatabase,
} from "./support/runtime-support/seed";
import { buildSettlementPaymentInputProjectionHandlers } from "./features/wallets/integrations/payment-source/payment-source-projection";
import { buildSettlementSupportHoldProjectionHandlers } from "./features/wallets/integrations/support-source/support-source-projection";
import { buildSettlementSupportHoldReleaseProjectionHandlers } from "./features/wallets/integrations/support-source/support-hold-release-projection";
import { buildSettlementCoverageReservationHandlers } from "./features/liability-allocation/integrations/coverage-request/coverage-reservation-projection";

import { buildSupportHoldLifecycleReactionHandlers } from "./features/wallets/integrations/support-hold-lifecycle/support-hold-lifecycle-reaction";
import { buildSettlementFulfillmentSourceProjectionHandlers } from "./features/wallets/integrations/fulfillment-source/fulfillment-source-projection";
import {
  buildSettlementWalletFundingSourceHandlers,
  createKeptWalletFundingFactStore,
  walletFundingRefundHoldOption,
} from "./features/wallets/integrations/wallet-funding-source/wallet-funding-source-projection";
import {
  buildSettlementIdentityAccountRiskSourceProjectionHandlers,
  buildSettlementPaymentsAccountRiskSourceProjectionHandlers,
  buildSettlementReputationAccountRiskSourceProjectionHandlers,
  buildSettlementPayoutReviewHoldProjectionHandlers,
} from "./features/wallets/integrations/account-risk-source/account-risk-source-projection";
import { createSettlementPayoutReadinessMcpHandlers } from "./features/payout-readiness/api/mcp";
import { createSettlementPayoutMcpHandlers } from "./features/payouts/api/mcp";
import { createSettlementWalletMcpHandlers } from "./features/wallets/api/mcp";
import { createSupportHoldOperatorReleaseMcpHandlers } from "./features/wallets/api/support-hold-operator-release-mcp";
import { getProtectionCoverageByRemedy } from "./features/protection-coverage/read-model/protection-coverage-queries";
import { SettlementDomainError } from "./support/runtime-support/common";

const COVERAGE_INPUT_WAIT_MS = 15 * 60 * 1000;

function coverageInputIsStillWithinWaitWindow(recordedAt: string): boolean {
  const recordedAtMs = Date.parse(recordedAt);
  return Number.isFinite(recordedAtMs) && Date.now() - recordedAtMs <= COVERAGE_INPUT_WAIT_MS;
}
import { buildPayoutReviewHoldMigrationHandlers } from "./features/wallets/integrations/account-risk-source/payout-review-hold-migration";

const contextModule = defineBoundedContextModule<SettlementServices, PgTransactionalPool, SettlementHostPorts>({
  manifest: contextManifest,
  schemaSql: settlementSchemaSql,
  retentionSweeps: settlementRetentionSweeps,
  retentionExemptions: settlementRetentionExemptions,
  schemaMigrations: [
    ...settlementUnloggedProjectionSchemaMigrations,
    ...settlementSchemaMigrations,
    ...settlementRetentionSchemaMigrations,
    ...platformPolicySchemaMigrations,
  ],
  createServices: (pool, ports) => createSettlementServices(pool, ports),
  hasHostPort: (services, portName) => {
    if (portName !== "marketplaceLabelPostageActivation") {
      throw new Error(`Settlement cannot resolve host port '${portName}'.`);
    }
    return services.marketplaceLabelPostageActivation !== undefined;
  },
  buildApis: (services) => [
    { mountPath: "/api/settlement", contextMountOrdinal: 1, router: buildSettlementApi(services) },
    {
      mountPath: "/api/settlement/provider",
      contextMountOrdinal: 2,
      router: buildSettlementMoneyMovementWebhookApi(services),
    },
  ],
  buildMcpHandlers: (services) => {
    const wallets = createSettlementWalletMcpHandlers(services.wallets);
    const payouts = createSettlementPayoutMcpHandlers(services.payouts);
    const payoutReadiness = createSettlementPayoutReadinessMcpHandlers(services.payoutReadiness);

    return {
      toolHandlers: {
        ...wallets.toolHandlers,
        ...createSupportHoldOperatorReleaseMcpHandlers(services.supportHoldOperatorRelease),
        ...payouts.toolHandlers,
        ...payoutReadiness.toolHandlers,
      },
      resourceHandlers: {
        ...wallets.resourceHandlers,
        ...payouts.resourceHandlers,
      },
    };
  },
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) => {
    const activation = services.marketplaceLabelPostageActivation;
    return buildEventSubscriptionsFromManifest({
      contextName: "settlement",
      manifest: contextManifest,
      handlers: {
        "payments.settlement-payment-input-projection": () =>
          buildSettlementPaymentInputProjectionHandlers(services.db, services.wallets, services.protectionCoverage),
        "platform-operations.settlement-support-hold-projection": () =>
          buildSettlementSupportHoldProjectionHandlers(services.db),
        "payments.settlement-support-hold-projection": () => buildSettlementSupportHoldProjectionHandlers(services.db),
        "settlement.settlement-support-hold-projection": () =>
          buildSettlementSupportHoldProjectionHandlers(services.db),
        "platform-operations.settlement-support-hold-release-projection": () =>
          buildSettlementSupportHoldReleaseProjectionHandlers(services.db),
        "payments.settlement-support-hold-release-projection": () =>
          buildSettlementSupportHoldReleaseProjectionHandlers(services.db),
        "settlement.settlement-support-hold-release-projection": () =>
          buildSettlementSupportHoldReleaseProjectionHandlers(services.db),
        "platform-operations.settlement-liability-allocation-reserve-projection": () =>
          buildSettlementCoverageReservationHandlers(services.protectionCoverage),
        "payments.settlement-wallet-funding-source-projection": () =>
          buildSettlementWalletFundingSourceHandlers(
            services.wallets,
            createKeptWalletFundingFactStore(services.db),
            walletFundingRefundHoldOption(services.walletFundingRefundAttention),
          ),
        "platform-operations.settlement-support-hold-lifecycle-projection": () =>
          buildSupportHoldLifecycleReactionHandlers(services.supportHoldLifecycle),
        ...(activation === undefined
          ? {}
          : {
              "fulfillment.settlement-fulfillment-source-projection": () =>
                buildSettlementFulfillmentSourceProjectionHandlers(services.db, {
                  wallets: services.wallets,
                  activation,
                }),
            }),
        "inventory.settlement-inventory-recovery-workflow": () => ({
          "inventory.recovered-item.value-reported.v1": async (event: Parameters<BcEventSubscriptionHandler>[0]) => {
            const data = event.data as InventoryRecoveredItemValueReportedPayload;
            const coverage = await getProtectionCoverageByRemedy(services.db, data.remedyId);
            if (!coverage) {
              const rejection = await services.db.query<{ remedy_id: string }>(
                `SELECT remedy_id
                 FROM settlement_protection_coverage_rejections
                 WHERE remedy_id = $1
                 LIMIT 1`,
                [data.remedyId],
              );
              if (rejection.rows.length === 0) {
                if (coverageInputIsStillWithinWaitWindow(event.timing.recordedAt)) {
                  throw createProjectionDependencyWaitError(
                    `Protection coverage for remedy ${data.remedyId} has not been projected yet.`,
                    String(event.id),
                  );
                }
              }
            }
            if (coverage?.status === "reserved") {
              if (coverageInputIsStillWithinWaitWindow(event.timing.recordedAt)) {
                throw createProjectionDependencyWaitError(
                  `Protection coverage for remedy ${data.remedyId} is not settled yet.`,
                  String(event.id),
                );
              }
            }
            if (!coverage || coverage.status !== "settled") {
              throw new SettlementDomainError("Recovered value is waiting for its originating settled coverage.");
            }
            await services.protectionCoverage.recordRecovery(
              {
                coverageId: coverage.coverage_id,
                remedyId: data.remedyId,
                recoveredItemId: data.recoveredItemId,
                returnShipmentId: data.returnShipmentId,
                recoveryId: data.recoveryId,
                recoveryType: data.recoveryType,
                grossAmount: data.grossAmount,
                costAmount: data.costAmount,
                currencyCode: data.currencyCode,
                policyVersion: data.policyVersion,
                evidenceReferences: data.evidenceReferences,
                causationId: event.id,
                occurredAt: data.recordedAt,
              },
              { tenantId: event.tenantId, audit: event.audit, trace: event.trace },
            );
          },
        }),
        "identity.settlement-account-risk-source-projection": () =>
          buildSettlementIdentityAccountRiskSourceProjectionHandlers(services.db),
        "settlement.settlement-account-risk-source-projection": () =>
          buildSettlementPayoutReviewHoldProjectionHandlers(services.db),
        "identity.settlement-payout-review-hold-migration": () =>
          buildPayoutReviewHoldMigrationHandlers(
            services.readCommittedManualPayoutReviewBadge,
            services.payoutReviewHold,
          ),
        "marketplace.settlement-account-risk-source-projection": () =>
          buildSettlementReputationAccountRiskSourceProjectionHandlers(services.db),
        "payments.settlement-account-risk-source-projection": () =>
          buildSettlementPaymentsAccountRiskSourceProjectionHandlers(services.db),
      },
    });
  },
  seedProfiles: ["critical-bootstrap", "scenario-seed"],
  seed: seedSettlementDatabase,
  inspectSeedState: (pool, options) => inspectSettlementSeedState(pool, options),
  reconcileBootstrapState: reconcileSettlementBootstrapState,
});

export const module = {
  ...contextModule,
  workerJobFactories: {
    createSettlementAccountLinkageCloserRunners,
    createSettlementSellerFundsReleaseRunners,
    createSettlementSpendHoldSweepRunners,
    createSettlementPayoutReconciliationRunners,
    createSettlementLiabilityReconciliationRunners,
    createSettlementJobRunners,
  },
};
