import {
  createFulfillmentCarrierEventRetryRunners,
  createFulfillmentChannelLabelPurchaseReconciliationRunners,
  createFulfillmentPostageOperationReconciliationRunners,
  createFulfillmentPostageLabelVoidReconciliationRunners,
  createFulfillmentReturnShipmentDeadlineSweepRunners,
  createFulfillmentReturnLabelPurchaseReconciliationRunners,
  createFulfillmentSupportReturnLabelRunners,
} from "./support/runtime-support/worker-jobs";
export { default as contextManifest } from "./context.json" with { type: "json" };

import { buildEventSubscriptionsFromManifest, defineBoundedContextModule } from "@chase-sets/bounded-context-module";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import { ShipmentAdmissionBusyError } from "./features/shipments/domain/common";
import contextManifest from "./context.json" with { type: "json" };
import { fulfillmentRetentionExemptions, fulfillmentRetentionSweeps } from "./support/runtime-support/retention-policy";
import type { FulfillmentHostPorts, FulfillmentServices } from "./support/runtime-support/services";
import { buildFulfillmentApi, buildFulfillmentProviderWebhookApi } from "./api";
import { createFulfillmentServices } from "./support/runtime-support/services";
import { fulfillmentSchemaMigrations, fulfillmentSchemaSql } from "./support/runtime-support/schema";
import { fulfillmentUnloggedProjectionSchemaMigrations } from "./support/runtime-support/unlogged-projection-migrations";
import { inspectFulfillmentSeedState, seedFulfillmentDatabase } from "./support/runtime-support/seed";
import {
  buildFulfillmentAccountProjectionHandlers,
  buildFulfillmentOrderProjectionHandlers,
} from "./features/shipments/integrations/source/source-projection";
import { createChannelShippingPreferencesMcpHandlers } from "./features/channel-fulfillment/api/mcp";
import { createFulfillmentShipmentMcpHandlers } from "./features/shipments/api/mcp";
import { createFulfillmentReturnIntakeMcpHandlers } from "./features/return-shipments/api/mcp";
import { buildFulfillmentPaymentDisputeSourceProjectionHandlers } from "./features/shipments/integrations/source/payment-dispute-source";
import { buildFulfillmentSupportReturnSourceProjectionHandlers } from "./features/return-shipments/integrations/support/support-source-projection";

const contextModule = defineBoundedContextModule<FulfillmentServices, PgTransactionalPool, FulfillmentHostPorts>({
  manifest: contextManifest,
  schemaSql: fulfillmentSchemaSql,
  retentionSweeps: fulfillmentRetentionSweeps,
  retentionExemptions: fulfillmentRetentionExemptions,
  schemaMigrations: [...fulfillmentUnloggedProjectionSchemaMigrations, ...fulfillmentSchemaMigrations],
  createServices: (pool, ports) => createFulfillmentServices(pool, ports),
  buildApis: (services) => [
    { mountPath: "/api/marketplace", contextMountOrdinal: 1, router: buildFulfillmentApi(services) },
    {
      mountPath: "/api/fulfillment/provider",
      contextMountOrdinal: 2,
      router: buildFulfillmentProviderWebhookApi(services),
    },
  ],
  buildMcpHandlers: (services) => {
    const shipments = createFulfillmentShipmentMcpHandlers(services.shipments);
    const returnIntake = createFulfillmentReturnIntakeMcpHandlers(services.returnShipments);
    return {
      toolHandlers: {
        ...createChannelShippingPreferencesMcpHandlers(services.channelFulfillment.shippingPreferences),
        ...shipments.toolHandlers,
        ...returnIntake.toolHandlers,
      },
      resourceHandlers: { ...shipments.resourceHandlers, ...returnIntake.resourceHandlers },
    };
  },
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) =>
    buildEventSubscriptionsFromManifest({
      contextName: "fulfillment",
      manifest: contextManifest,
      handlers: {
        "channels.fulfillment-channel-observation-subscription": () => services.channelFulfillment.observationHandlers,
        "channels.fulfillment-channel-tracking-writeback-subscription": () =>
          services.channelFulfillment.trackingWriteBackHandlers,
        "ordering.fulfillment-order-group-admission-subscription": () =>
          services.shipments.shipmentGroupAdmissionHandlers,
        "identity.fulfillment-account-projection": () => buildFulfillmentAccountProjectionHandlers(services.db),
        "payments.fulfillment-payment-dispute-source-projection": () =>
          buildFulfillmentPaymentDisputeSourceProjectionHandlers(services.db),
        "ordering.fulfillment-order-source-projection": () =>
          buildFulfillmentOrderProjectionHandlers(services.db, {
            onReadyForFulfillment: async (params) => {
              await services.shipments.createShipmentForReadyOrder(params);
            },
            onOrderCancelled: async (params) => {
              try {
                await services.shipments.cancelShipmentForCancelledOrder({ ...params, origin: "order-cancelled" });
              } catch (error) {
                if (error instanceof ShipmentAdmissionBusyError) throw createTransientProjectionError(error.message);
                throw error;
              }
            },
          }),
        "payments.fulfillment-payment-fraud-source-projection": () =>
          buildFulfillmentOrderProjectionHandlers(services.db, {
            onFraudWarningReceived: async (params) => {
              await services.shipments.cancelShipmentForCancelledOrder({
                orderId: params.orderId,
                cancelledAt: params.receivedAt,
                reason: null,
                origin: "payment-fraud-warning",
                context: params.context,
                sourceIdentity: params.sourceIdentity,
              });
            },
          }),
        "platform-operations.fulfillment-support-return-source-projection": () =>
          buildFulfillmentSupportReturnSourceProjectionHandlers(services.db),
      },
    }),
  seed: seedFulfillmentDatabase,
  inspectSeedState: (pool) => inspectFulfillmentSeedState(pool),
});

export const module = {
  ...contextModule,
  workerJobFactories: {
    createFulfillmentCarrierEventRetryRunners,
    createFulfillmentPostageOperationReconciliationRunners,
    createFulfillmentPostageLabelVoidReconciliationRunners,
    createFulfillmentChannelLabelPurchaseReconciliationRunners,
    createFulfillmentReturnShipmentDeadlineSweepRunners,
    createFulfillmentReturnLabelPurchaseReconciliationRunners,
    createFulfillmentSupportReturnLabelRunners,
  },
};
