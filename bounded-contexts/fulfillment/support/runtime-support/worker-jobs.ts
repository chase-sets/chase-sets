import type { WorkerRunner } from "@chase-sets/bounded-context-module";

import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";
import { problemOf } from "../../features/return-shipments/api/problem";
import type { FulfillmentServices } from "./services";

const SYSTEM_CONTEXT = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_identity_system" as never,
    forAccountId: "acc_identity_system" as never,
  },
};

type CreateFulfillmentPostageOperationReconciliationRunnersConfig = Readonly<{}>;
export function createFulfillmentPostageOperationReconciliationRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateFulfillmentPostageOperationReconciliationRunnersConfig>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const fulfillment = services.fulfillment as FulfillmentServices | undefined;
  const runners: WorkerRunner[] = [];
  if (
    fulfillment?.shipments?.listStalePostageOperationLocators &&
    typeof fulfillment.shipments.reconcilePostageOperationLocator === "function"
  ) {
    runners.push(
      createScheduledJobRunner(
        "fulfillment.postage-operation-reconciliation",
        5 * 60 * 1000,
        controlPlane,
        async () => {
          const staleBefore = new Date(Date.now() - 5 * 60 * 1000).toISOString();
          let afterUpdatedAt: string | null = null;
          let afterOperationId: string | null = null;
          let checked = 0;
          let failed = 0;
          let failure: unknown;
          let quarantined = 0;
          let closed = 0;
          while (true) {
            const locators = await fulfillment.shipments!.listStalePostageOperationLocators!({
              staleBefore,
              afterUpdatedAt,
              afterOperationId,
              limit: 100,
            });
            for (const locator of locators) {
              checked += 1;
              try {
                const result = await fulfillment.shipments!.reconcilePostageOperationLocator!(locator);
                if (result.outcome === "quarantined") quarantined += 1;
                if (result.outcome === "closed") closed += 1;
              } catch (error) {
                // It stays as it was for the next pass. The operations after it must not wait for it.
                failed += 1;
                failure = error;
                logger.warn("A stale postage operation was not reconciled.", {
                  type: "fulfillment.postage-operation-reconciliation",
                  operationId: locator.operationId,
                  shipmentId: locator.subjectId,
                  detail: problemOf(error),
                });
              }
            }
            if (locators.length < 100) break;
            const last = locators.at(-1)!;
            afterUpdatedAt = last.updatedAt;
            afterOperationId = last.operationId;
          }
          logger.info("Fulfillment postage operation reconciliation completed.", {
            type: "fulfillment.postage-operation-reconciliation",
            checked,
            failed,
            quarantined,
            closed,
          });
          // Nothing went through, so more than one operation may be at fault.
          if (failed > 0 && failed === checked) throw failure;
          return checked;
        },
      ),
    );
  }
  return runners;
}

type CreateFulfillmentCarrierEventRetryRunnersConfig = Readonly<{}>;
/** Tries carrier events that found no shipment or return again, so one that came too early is not lost. */
export function createFulfillmentCarrierEventRetryRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateFulfillmentCarrierEventRetryRunnersConfig>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const shipments = (services.fulfillment as FulfillmentServices | undefined)?.shipments;
  if (!shipments?.retryUnmatchedCarrierEvents) return [];
  const type = "fulfillment.carrier-event-retry";
  return [
    createScheduledJobRunner(type, 5 * 60 * 1000, controlPlane, async () => {
      const { problems, ...result } = await shipments.retryUnmatchedCarrierEvents({ limit: 100 }, SYSTEM_CONTEXT);
      // Each names an event that failed, or one that found nothing on its last try.
      for (const problem of problems) {
        logger.warn("A carrier event needs attention.", { type, ...problem });
      }
      logger.info("Carrier events without a shipment tried again.", { type, result });
      return result.checked;
    }),
  ];
}

type CreateFulfillmentPostageLabelVoidReconciliationRunnersConfig = Readonly<{}>;
export function createFulfillmentPostageLabelVoidReconciliationRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateFulfillmentPostageLabelVoidReconciliationRunnersConfig>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const fulfillment = services.fulfillment as FulfillmentServices | undefined;
  const runners: WorkerRunner[] = [];
  const channelPostage = fulfillment?.channelFulfillment?.postage;
  const shipments = fulfillment?.shipments;
  if (channelPostage?.settleVoids || shipments?.settleUndecidedLabelRefunds) {
    runners.push(
      createScheduledJobRunner(
        "fulfillment.postage-label-void-reconciliation",
        5 * 60 * 1000,
        controlPlane,
        async () => {
          let checked = 0;
          if (channelPostage?.settleVoids) {
            const channelLabels = await channelPostage.settleVoids();
            logger.info("Channel order label voids followed up.", {
              type: "fulfillment.channel-label-void-reconciliation",
              result: channelLabels,
            });
            checked += channelLabels.checked;
          }
          // A shipment's own void is made by `fulfillment.postage-operation-reconciliation` when its request could
          // not finish it. Once the carrier accepted it, its decision is followed here.
          if (shipments?.settleUndecidedLabelRefunds) {
            const type = "fulfillment.postage-label-void-reconciliation";
            const { problems, ...result } = await shipments.settleUndecidedLabelRefunds(SYSTEM_CONTEXT);
            for (const problem of problems) {
              logger.warn("A shipment label's refund needs attention.", { type, ...problem });
            }
            logger.info("Undecided shipment label refunds followed up.", { type, result });
            checked += result.checked;
          }
          return checked;
        },
      ),
    );
  }
  return runners;
}

type CreateFulfillmentChannelLabelPurchaseReconciliationRunnersConfig = Readonly<{}>;
/**
 * Finishes channel order label purchases no request of the seller's finished: the label was bought
 * but its charge and the purchase's close waited on a browser that never came back. It charges
 * what the carrier already sold, asks the carrier about purchases of unknown outcome, and never
 * buys. A shipment's own purchases are followed by `fulfillment.postage-operation-reconciliation`.
 */
export function createFulfillmentChannelLabelPurchaseReconciliationRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateFulfillmentChannelLabelPurchaseReconciliationRunnersConfig>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const channelPostage = (services.fulfillment as FulfillmentServices | undefined)?.channelFulfillment?.postage;
  if (!channelPostage?.settlePurchases) return [];
  const type = "fulfillment.channel-label-purchase-reconciliation";
  return [
    createScheduledJobRunner(type, 5 * 60 * 1000, controlPlane, async () => {
      const { problems, ...result } = await channelPostage.settlePurchases();
      // Each names a purchase the pass could not finish, or one it charged after its hold had ended.
      for (const problem of problems) {
        logger.warn("A channel order label purchase needs attention.", { type, ...problem });
      }
      logger.info("Channel order label purchases followed up.", { type, result });
      return result.checked;
    }),
  ];
}

type CreateFulfillmentReturnShipmentDeadlineSweepRunnersConfig = Readonly<{}>;
export function createFulfillmentReturnShipmentDeadlineSweepRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateFulfillmentReturnShipmentDeadlineSweepRunnersConfig>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const fulfillment = services.fulfillment as FulfillmentServices | undefined;
  const runners: WorkerRunner[] = [];
  if (fulfillment?.returnShipments?.sweepReturnShipmentDeadlines) {
    runners.push(
      createScheduledJobRunner("fulfillment.return-shipment-deadline-sweep", 5 * 60 * 1000, controlPlane, async () => {
        const { problems, ...result } = await fulfillment.returnShipments!.sweepReturnShipmentDeadlines!(
          { limit: 100 },
          SYSTEM_CONTEXT,
        );
        for (const problem of problems) {
          logger.warn("A lapsed return shipment was not expired.", {
            type: "fulfillment.return-shipment-deadline-sweep",
            ...problem,
          });
        }
        logger.info("Fulfillment return-shipment deadline sweep completed.", {
          type: "fulfillment.return-shipment-deadline-sweep",
          result,
        });
        return result.checked;
      }),
    );
  }
  return runners;
}

type CreateFulfillmentReturnLabelPurchaseReconciliationRunnersConfig = Readonly<{}>;
export function createFulfillmentReturnLabelPurchaseReconciliationRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateFulfillmentReturnLabelPurchaseReconciliationRunnersConfig>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const fulfillment = services.fulfillment as FulfillmentServices | undefined;
  const runners: WorkerRunner[] = [];
  if (fulfillment?.returnShipments?.labelPurchase?.reconcileStaleReturnLabelPurchases) {
    runners.push(
      createScheduledJobRunner(
        "fulfillment.return-label-purchase-reconciliation",
        5 * 60 * 1000,
        controlPlane,
        async () => {
          const { problems, ...result } = await fulfillment.returnShipments!.labelPurchase!
            .reconcileStaleReturnLabelPurchases!({
            staleAfterMs: 5 * 60 * 1000,
            limit: 100,
          });
          for (const problem of problems) {
            logger.warn("A return label purchase or refund was not settled.", {
              type: "fulfillment.return-label-purchase-reconciliation",
              ...problem,
            });
          }
          logger.info("Fulfillment return-label purchase reconciliation completed.", {
            type: "fulfillment.return-label-purchase-reconciliation",
            result,
          });
          return result.checked;
        },
      ),
    );
  }
  return runners;
}

type CreateFulfillmentSupportReturnLabelRunnersConfig = Readonly<{}>;
export function createFulfillmentSupportReturnLabelRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateFulfillmentSupportReturnLabelRunnersConfig>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const returnShipments = (services.fulfillment as FulfillmentServices | undefined)?.returnShipments;
  if (!returnShipments?.runSupportReturnLabelWork) return [];
  return [
    createScheduledJobRunner("fulfillment.support-return-labels", 5_000, controlPlane, async () => {
      const result = await returnShipments.runSupportReturnLabelWork();
      for (const problem of result.problems) {
        logger.warn("A support case's return label was not settled.", {
          type: "fulfillment.support-return-labels",
          ...problem,
        });
      }
      return result.checked;
    }),
  ];
}
