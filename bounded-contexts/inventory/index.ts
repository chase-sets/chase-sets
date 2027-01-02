import {
  createInventoryChannelSkuRematchRunners,
  createInventoryCheckoutHoldExpiryRunners,
  createInventoryJobRunners,
} from "./support/runtime-support/worker-jobs";
export { default as contextManifest } from "./context.json" with { type: "json" };

import {
  buildEventSubscriptionsFromManifest,
  defineBoundedContextModule,
  defineBcProjectionGroupReset,
  type BcProjectionGroup,
  type BcContextManifest,
  type BcEventSubscriptionHandler,
} from "@chase-sets/bounded-context-module";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import type {
  OrderingOrderCancelledPayload,
  OrderingOrderCreatedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import contextManifest from "./context.json" with { type: "json" };
import {
  inventoryRetentionExemptions,
  inventoryRetentionSchemaMigrations,
  inventoryRetentionSweeps,
} from "./support/runtime-support/retention-policy";
import type { InventoryHostPorts, InventoryServices } from "./support/runtime-support/services";
import { buildInventoryApi } from "./api";
import { reserveOrderInventoryRequest } from "./features/reservations/api/order-reservation-workflow";
import {
  buildOrderDispatchWorkflowHandlers,
  consumePackedOrderHold,
} from "./features/holds/api/order-dispatch-workflow";
import { withInventorySystemHoldReleaseAuthority } from "./features/holds/api/runtime";
import {
  inventoryMutationAttemptFromSource,
  withInventoryMutationAttempt,
  withInventoryMutationChildAttempt,
  withInventoryMutationTargetAccount,
} from "./support/runtime-support/mutation-attempt";
import { orderReservationHoldId } from "./features/reservations/api/order-reservation-workflow";
import { buildInventoryCatalogCardSetProjectionHandlers } from "./features/inventory-items/integrations/catalog/card-set-projection";
import { buildInventoryCatalogItemProjectionHandlers } from "./features/inventory-items/integrations/catalog/projection";
import { buildInventoryFulfillmentSourceProjectionHandlers } from "./features/restock-decisions/read-model/projection";
import { buildInventoryTurnaroundPublicationHandlers } from "./features/turnaround/read-model/projection";
import { createInventoryServices } from "./support/runtime-support/services";
import { inventorySchemaMigrations, inventorySchemaSql } from "./support/runtime-support/schema";
import { inventoryUnloggedProjectionSchemaMigrations } from "./support/runtime-support/unlogged-projection-migrations";
import { inspectInventorySeedState, seedInventoryDatabase } from "./support/runtime-support/seed";
import { createInventoryImportBatchMcpHandlers } from "./features/import-batches/api/mcp";
import { createInventoryItemMcpHandlers } from "./features/inventory-items/api/mcp";
import { createStockIntakeMcpHandlers } from "./features/inventory-items/api/stock-intake-mcp";
import { createRecoveredItemMcpHandlers } from "./features/recovered-items/api/mcp";
import { resetInventoryItemProjection } from "./features/inventory-items/read-model/projection";
import { resetStorageLocationProjection } from "./features/storage-locations/read-model/projection";
import { resetInventoryHoldProjection } from "./features/holds/read-model/projection";
import { resetInventoryRestockDecisionProjection } from "./features/restock-decisions/read-model/projection";

const inventoryContextManifest = contextManifest as BcContextManifest;

const baseModule = defineBoundedContextModule<InventoryServices, PgTransactionalPool, InventoryHostPorts>({
  manifest: inventoryContextManifest,
  schemaSql: inventorySchemaSql,
  retentionSweeps: inventoryRetentionSweeps,
  retentionExemptions: inventoryRetentionExemptions,
  schemaMigrations: [
    ...inventoryUnloggedProjectionSchemaMigrations,
    ...inventorySchemaMigrations,
    ...inventoryRetentionSchemaMigrations,
  ],
  createServices: (pool, ports, options) => createInventoryServices(pool, ports, options),
  buildApis: (services) => [
    { mountPath: "/api/inventory", contextMountOrdinal: 1, router: buildInventoryApi(services) },
  ],
  buildMcpHandlers: (services) => {
    const importBatches = createInventoryImportBatchMcpHandlers(services.importBatches, services.storageLocations);
    const items = createInventoryItemMcpHandlers(
      services.items,
      services.storageLocations,
      services.holdCollisions,
      services.mutations,
    );
    const recoveredItems = createRecoveredItemMcpHandlers(services.recoveredItems);

    return {
      toolHandlers: {
        ...importBatches.toolHandlers,
        ...items.toolHandlers,
        ...createStockIntakeMcpHandlers(services.items),
        ...recoveredItems.toolHandlers,
      },
      resourceHandlers: {
        ...importBatches.resourceHandlers,
        ...items.resourceHandlers,
        ...recoveredItems.resourceHandlers,
      },
    };
  },
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) =>
    buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest: inventoryContextManifest,
      handlers: {
        "catalog.inventory-catalog-item-projection": () => buildInventoryCatalogItemProjectionHandlers(services.db),
        "catalog.inventory-catalog-card-set-projection": () =>
          buildInventoryCatalogCardSetProjectionHandlers(services.db),
        "marketplace.inventory-turnaround-publication-projection": () =>
          buildInventoryTurnaroundPublicationHandlers(services.db),
        "fulfillment.inventory-order-dispatch-workflow": () => buildOrderDispatchWorkflowHandlers(services),
        "ordering.inventory-order-reservation-workflow": () => ({
          "ordering.order.created": async (event: Parameters<BcEventSubscriptionHandler>[0]) => {
            const data = event.data as OrderingOrderCreatedPayload;

            for (const request of data.reservationRequests ?? []) {
              const context = withInventoryMutationAttempt(
                withInventoryMutationTargetAccount(
                  { tenantId: event.tenantId, audit: event.audit, trace: event.trace },
                  request.sellerAccountId,
                ),
                inventoryMutationAttemptFromSource(event.id, `reserve/${request.reservationRequestId}`),
              );
              const holdId = request.holdId ?? orderReservationHoldId(request.reservationRequestId);
              const intent = {
                holdId,
                accountId: request.sellerAccountId,
                itemId: request.inventoryItemId,
                quantity: request.quantity,
                reason: "Ordering commitment",
                notes: null,
                purpose: "order",
                sourceRef: { orderId: data.orderId, reservationRequestId: request.reservationRequestId },
                expiresAt: null,
              };
              await services.mutations.execute("hold-create", holdId, request.sellerAccountId, intent, context, () =>
                services.mutations.child(
                  "planned-reservation",
                  "hold-create",
                  holdId,
                  intent,
                  context,
                  async (childContext) => {
                    await reserveOrderInventoryRequest(
                      {
                        holds: services.holds,
                        reservations: services.reservations,
                        appendToStreams: services.appendToStreams,
                      },
                      {
                        orderId: data.orderId,
                        request,
                        context: childContext,
                      },
                    );
                    const state = await services.reservations.getReservationState(request.reservationRequestId);
                    return { reservationRequestId: request.reservationRequestId, holdId, status: state.status };
                  },
                ),
              );
            }
          },
          "ordering.order.cancelled": async (event: Parameters<BcEventSubscriptionHandler>[0]) => {
            const data = event.data as OrderingOrderCancelledPayload;
            const context = {
              tenantId: event.tenantId,
              audit: event.audit,
              trace: event.trace,
            } as const;

            for (const request of data.reservationRequests ?? []) {
              // Inventory's own reservation decides: the order can be cancelled before it records a confirmation.
              const reservation = await services.reservations.getReservationState(request.reservationRequestId);
              const { sellerAccountId, inventoryItemId, holdId } = reservation;
              if (reservation.status !== "confirmed" || !sellerAccountId || !inventoryItemId || !holdId) {
                continue;
              }

              const hold = await services.holds.getHoldState(holdId, sellerAccountId);
              const packed = data.reason === "payment-dispute-lost" && Boolean(data.packingStartedAt);
              if (packed && hold?.status === "active") {
                await consumePackedOrderHold(
                  services.holds,
                  { holdId, endedAt: data.cancelledAt },
                  withInventoryMutationTargetAccount(context, sellerAccountId),
                );
              }
              if (hold?.status === "consumed" || (packed && hold?.status === "active")) {
                await services.restockDecisions.markPending(
                  {
                    accountId: sellerAccountId,
                    orderId: data.orderId,
                    itemId: inventoryItemId,
                    quantity: reservation.quantity,
                    reservationRequestId: request.reservationRequestId,
                    source: "order-cancelled-after-dispatch",
                    shipmentId: null,
                    returnReason: data.reason ?? null,
                    pendingAt: data.cancelledAt,
                  },
                  context,
                );
                continue;
              }
              const releaseIntent = {
                accountId: sellerAccountId,
                holdId,
                releaseReason:
                  data.reason === "payment-deadline" ? ("payment-deadline" as const) : ("order-cancelled" as const),
              };
              const attemptedContext = withInventoryMutationAttempt(
                withInventoryMutationTargetAccount(context, sellerAccountId),
                inventoryMutationAttemptFromSource(event.id, `release/${request.reservationRequestId}`),
              );
              try {
                await services.mutations.execute(
                  "hold-release",
                  holdId,
                  sellerAccountId,
                  releaseIntent,
                  attemptedContext,
                  async () => {
                    // A hold that is already released or expired holds no stock; only its reservation is left.
                    if (hold?.status === "active") {
                      await services.holds.releaseHold(
                        releaseIntent,
                        withInventorySystemHoldReleaseAuthority(
                          withInventoryMutationChildAttempt(attemptedContext, "release-hold"),
                        ),
                      );
                    }
                    const result = await services.reservations.commandHandler({
                      streamId: `inventory.reservation-${request.reservationRequestId}`,
                      command: {
                        type: "ReleaseInventoryReservation",
                        releasedAt: data.cancelledAt,
                        releaseReason: data.reason === "payment-deadline" ? "payment-deadline" : "order-cancelled",
                      },
                      context: attemptedContext,
                    });
                    return { holdId, reservationRequestId: request.reservationRequestId, version: result.version };
                  },
                );
              } catch (error) {
                // Another writer can end either one after it was read; the retry decides from their new state.
                const current = await services.holds.getHoldState(holdId, sellerAccountId);
                const { status } = await services.reservations.getReservationState(request.reservationRequestId);
                if (current?.status === hold?.status && status === "confirmed") throw error;
                throw createTransientProjectionError("The hold ended while its order was being cancelled.", {
                  cause: error,
                });
              }
            }
          },
        }),
        "fulfillment.inventory-fulfillment-restock-workflow": () => {
          const sourceHandlers = buildInventoryFulfillmentSourceProjectionHandlers(services.db);

          return {
            "fulfillment.shipment.created": sourceHandlers["fulfillment.shipment.created"]!,
            "fulfillment.shipment.returned": async (event: Parameters<BcEventSubscriptionHandler>[0]) => {
              const data = event.data as {
                shipmentId: string;
                reason: string | null;
                returnedAt: string;
              };

              await services.restockDecisions.markShipmentReturned(
                {
                  shipmentId: data.shipmentId,
                  returnReason: data.reason,
                  returnedAt: data.returnedAt,
                },
                {
                  tenantId: event.tenantId,
                  audit: event.audit,
                  trace: event.trace,
                },
              );
            },
          };
        },
        "fulfillment.inventory-fulfillment-recovered-item-workflow": () => ({
          "fulfillment.return-shipment.facility-intake-completed.v1": async (
            event: Parameters<BcEventSubscriptionHandler>[0],
          ) => {
            const data = event.data as {
              returnShipmentId: string;
              remedyId: string;
              intake: {
                facilityId: string;
                stationId: string;
                custodyIdentifier: string;
                receivedAt: string;
                disposition: "completed" | "quarantine" | "manual-review";
                evidence: readonly { attachmentId: string }[];
                discrepancies: readonly { type: string; observedItemReference: string | null }[];
              };
              metadata: { policyVersion: string };
            };
            await services.recoveredItems.createFromFacilityIntake(
              {
                returnShipmentId: data.returnShipmentId,
                remedyId: data.remedyId,
                facilityId: data.intake.facilityId,
                stationId: data.intake.stationId,
                custodyIdentifier: data.intake.custodyIdentifier,
                evidenceReferences: data.intake.evidence.map((attachment) => attachment.attachmentId),
                intakeDisposition: data.intake.disposition,
                hasDiscrepancy: data.intake.discrepancies.some((entry) => entry.type !== "expected"),
                observedItemReference:
                  data.intake.discrepancies.find((entry) => entry.observedItemReference)?.observedItemReference ?? null,
                policyVersion: data.metadata.policyVersion,
                receivedAt: data.intake.receivedAt,
              },
              { tenantId: event.tenantId, audit: event.audit, trace: event.trace },
            );
          },
        }),
      },
    }),
  seed: seedInventoryDatabase,
  inspectSeedState: (pool) => inspectInventorySeedState(pool),
});

const linkedReadModelResets: Readonly<Record<string, (db: PgQueryable) => Promise<void>>> = {
  "inventory-storage-location-projection": resetStorageLocationProjection,
  "inventory-item-projection": resetInventoryItemProjection,
  "inventory-hold-projection": resetInventoryHoldProjection,
  "inventory-restock-decision-projection": resetInventoryRestockDecisionProjection,
};

function buildInventoryProjectionGroups(): readonly BcProjectionGroup[] {
  return (baseModule.projectionGroups ?? []).map((group) => {
    const reset = linkedReadModelResets[group.projectionName];
    if (!reset) return group;
    return {
      ...group,
      reset: defineBcProjectionGroupReset(async (db: PgQueryable) => {
        await db.query(`LOCK TABLE inventory_storage_locations, inventory_items,
          inventory_holds, inventory_restock_decisions IN SHARE ROW EXCLUSIVE MODE`);
        await reset(db);
      }),
    };
  });
}

const contextModule = { ...baseModule, buildProjectionGroups: buildInventoryProjectionGroups };

export const module = {
  ...contextModule,
  workerJobFactories: {
    createInventoryChannelSkuRematchRunners,
    createInventoryCheckoutHoldExpiryRunners,
    createInventoryJobRunners,
  },
};
