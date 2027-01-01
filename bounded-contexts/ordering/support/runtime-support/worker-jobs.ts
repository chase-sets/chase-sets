import type { WorkerRunner } from "@chase-sets/bounded-context-module";

import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";
import type { ReadLostPaymentCoverage } from "../../features/orders/api/lost-dispute-cancellation";
import type { ReadOrderRefundedInFull } from "../../features/orders/api/refunded-order-cancellation";
import type { OrderingServices } from "./services";

const SYSTEM_CONTEXT = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_identity_system" as never,
    forAccountId: "acc_identity_system" as never,
  },
};

type CreateOrderingPaymentDeadlineSweepRunnersConfig = Readonly<{ paymentDeadlineSweepIntervalMs: number | null }>;
type PaymentDeadlineSweepInput = Parameters<OrderingServices["orders"]["sweepBreachedPaymentDeadlines"]>[0];
export function createOrderingPaymentDeadlineSweepRunners({
  services,
  config: input,
  controlPlane,
  logger,
  ports,
}: Pick<
  WorkerJobInput<CreateOrderingPaymentDeadlineSweepRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger" | "ports"
>): readonly WorkerRunner[] {
  const ordering = services.ordering as OrderingServices | undefined;
  const sweepBreachedPaymentDeadlines = ordering?.orders?.sweepBreachedPaymentDeadlines;
  const runners: WorkerRunner[] = [];
  if (sweepBreachedPaymentDeadlines && input.paymentDeadlineSweepIntervalMs) {
    runners.push(
      createScheduledJobRunner(
        "ordering.payment-deadline-sweep",
        input.paymentDeadlineSweepIntervalMs,
        controlPlane,
        async () => {
          const reconcilePayment = ports?.reconcileOrderPaymentBeforeDeadline as
            | PaymentDeadlineSweepInput["reconcilePayment"]
            | undefined;
          if (!reconcilePayment) {
            throw new Error("Ordering payment deadline sweep requires Payments reconciliation.");
          }
          const result = await sweepBreachedPaymentDeadlines({ limit: 100, reconcilePayment }, SYSTEM_CONTEXT);
          logger.info("Ordering payment deadline sweep completed.", {
            type: "ordering.payment-deadline-sweep",
            result,
          });
          if (result.failed > 0) {
            throw new Error(`Payment deadline sweep failed for ${result.failed} candidate(s).`);
          }
          return result.cancelled + result.progressed;
        },
      ),
    );
  }
  return runners;
}

type CreateOrderingLostDisputeRunnersConfig = Readonly<{ lostDisputeCancellationFrom: string | null }>;
/** Off until `lostDisputeCancellationFrom` is set. Disputes that ended before that time are left to staff. */
export function createOrderingLostDisputeRunners({
  services,
  config: { lostDisputeCancellationFrom: from },
  controlPlane,
  logger,
  ports,
}: Pick<
  WorkerJobInput<CreateOrderingLostDisputeRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger" | "ports"
>): readonly WorkerRunner[] {
  const orders = (services.ordering as OrderingServices | undefined)?.orders;
  if (!from || !orders?.cancelOrdersLostInDispute) return [];
  return [
    createScheduledJobRunner("ordering.payment-dispute-lost", 300_000, controlPlane, async () => {
      const readLostPaymentCoverage = ports?.readLostPaymentCoverage as ReadLostPaymentCoverage | undefined;
      if (!readLostPaymentCoverage) throw new Error("Ordering's lost disputes need Payments' answer.");
      const result = await orders.cancelOrdersLostInDispute({ from, readLostPaymentCoverage }, SYSTEM_CONTEXT);
      logger.info("Orders lost in a payment dispute were checked.", { type: "ordering.payment-dispute-lost", result });
      if (result.failed > 0) throw new Error(`Cancelling failed for ${result.failed} order(s) lost in a dispute.`);
      return result.cancelled;
    }),
  ];
}

export function createOrderingRefundedOrderRunners({
  services,
  controlPlane,
  logger,
  ports,
}: Pick<WorkerJobInput<unknown>, "services" | "controlPlane" | "logger" | "ports">): readonly WorkerRunner[] {
  const orders = (services.ordering as OrderingServices | undefined)?.orders;
  if (!orders?.cancelOrdersRefundedInFull) return [];
  return [
    createScheduledJobRunner("ordering.refunded-order-cancellation", 60_000, controlPlane, async () => {
      const readOrderRefundedInFull = ports?.readOrderRefundedInFull as ReadOrderRefundedInFull | undefined;
      if (!readOrderRefundedInFull) throw new Error("Ordering's refunded orders need Payments' answer.");
      const result = await orders.cancelOrdersRefundedInFull({ readOrderRefundedInFull }, SYSTEM_CONTEXT);
      logger.info("Refunded orders were checked.", { type: "ordering.refunded-order-cancellation", result });
      if (result.failed > 0) throw new Error(`Cancelling failed for ${result.failed} refunded order(s).`);
      return result.cancelled;
    }),
  ];
}

export function createOrderingInterruptedOrderRunners({
  services,
  controlPlane,
  logger,
}: Pick<WorkerJobInput<unknown>, "services" | "controlPlane" | "logger">): readonly WorkerRunner[] {
  const orders = (services.ordering as OrderingServices | undefined)?.orders;
  if (!orders?.releaseInterruptedOrderCreations) return [];
  return [
    createScheduledJobRunner("ordering.interrupted-order-release", 60_000, controlPlane, async () => {
      const result = await orders.releaseInterruptedOrderCreations({}, SYSTEM_CONTEXT);
      logger.info("Interrupted order creations were checked.", { type: "ordering.interrupted-order-release", result });
      if (result.failed > 0) throw new Error(`Releasing failed for ${result.failed} interrupted order creation(s).`);
      return result.released;
    }),
  ];
}
