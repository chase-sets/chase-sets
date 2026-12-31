import type { PaymentsServices } from "./services";
import type {
  ReadLostPaymentCoverage,
  ReadOrderRefundedInFull,
  ReconcileOrderPaymentBeforeDeadline,
} from "@chase-sets/ordering/server";
import type { WorkerRunner } from "@chase-sets/bounded-context-module";

import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";

export function bindAgentGrantPaymentInstrumentRevocation(services: WorkerJobInput<unknown>["services"]) {
  const payments = (services.payments as PaymentsServices | undefined)?.payments;
  return payments?.revokeSavedCheckoutInstrumentsForAgentGrant?.bind(payments);
}

export function createOrderPaymentDeadlineWorkerPorts(services: WorkerJobInput<unknown>["services"]) {
  const payments = services.payments as PaymentsServices | undefined;
  return {
    reconcileOrderPaymentBeforeDeadline: payments?.payments?.reconcileOrderPaymentBeforeDeadline satisfies
      | ReconcileOrderPaymentBeforeDeadline
      | undefined,
    readLostPaymentCoverage: payments?.payments?.readLostPaymentCoverage satisfies ReadLostPaymentCoverage | undefined,
    readOrderRefundedInFull: payments?.payments?.readOrderRefundedInFull satisfies ReadOrderRefundedInFull | undefined,
  };
}

const SYSTEM_CONTEXT = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_identity_system" as never,
    forAccountId: "acc_identity_system" as never,
  },
};

type CreatePaymentsWalletFundingReconciliationRunnersConfig = Readonly<{
  paymentReconciliationIntervalMs: number | null;
  workerId: string;
  leaseTtlMs: number;
}>;
export function createPaymentsWalletFundingReconciliationRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreatePaymentsWalletFundingReconciliationRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const payments = services.payments as PaymentsServices | undefined;
  const runners: WorkerRunner[] = [];
  if (payments && input.paymentReconciliationIntervalMs) {
    runners.push(
      createScheduledJobRunner(
        "payments.wallet-funding-reconciliation",
        input.paymentReconciliationIntervalMs,
        controlPlane,
        async () => {
          const result = await payments.walletFunding.reconcile(SYSTEM_CONTEXT);
          logger.info("Wallet funding reconciliation completed.", {
            type: "payments.wallet-funding-reconciliation",
            result,
          });
          // A refund that waits for a person never ends by itself, and a run of refused creations
          // means refunds are being turned away: both are logged apart so that an alert can watch them.
          // What a pass could not finish yet, such as a refund still on its way, is not a reason to warn,
          // and neither is a matter an operator has already acknowledged.
          if (result.operatorAttentionCount > 0 || result.refusedCreations.total > 0) {
            logger.warn("Wallet funding refunds need a person to look.", {
              type: "payments.wallet-funding-refund-attention",
              operatorAttentionCount: result.operatorAttentionCount,
              recordedAttentionCount: result.recordedAttentionCount,
              operatorAttention: result.operatorAttention,
              refusedCreations: result.refusedCreations,
            });
          }
          return result.checked;
        },
      ),
    );
    // Runs ahead of the reconciliation scan, which submits what a decision made here reserves.
    runners.push(
      createScheduledJobRunner(
        "payments.refund-decisions",
        input.paymentReconciliationIntervalMs,
        controlPlane,
        async () => {
          const checked = await payments.takeUpWaitingRefundDecisions();
          logger.info("Waiting refund decisions were tried again.", {
            type: "payments.refund-decisions",
            result: { checked },
          });
          return checked;
        },
      ),
    );
    runners.push(
      createScheduledJobRunner(
        "payments.reconciliation",
        input.paymentReconciliationIntervalMs,
        controlPlane,
        async () => {
          // First, so that a scan that fails does not keep a dispute unknown.
          const disputes = await payments.recordMissedDisputeReports(SYSTEM_CONTEXT);
          if (disputes.asked) {
            const level = disputes.attention.length > 0 ? "warn" : "info";
            logger[level]("Dispute reports that never arrived were looked up.", {
              type: "payments.missed-dispute-reports",
              result: disputes,
            });
          }
          const result = await payments.payments.scanPaymentsNeedingReconciliation(
            {
              limit: 100,
              claimOwnerId: input.workerId,
              claimTtlMs: input.leaseTtlMs * 4,
            },
            SYSTEM_CONTEXT,
          );
          logger.info("Payment reconciliation scan completed.", {
            type: "payments.reconciliation",
            result,
          });
          return result.checked + result.provider_operations_checked;
        },
      ),
    );
  }
  return runners;
}
