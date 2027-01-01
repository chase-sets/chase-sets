import {
  createOrderingInterruptedOrderRunners,
  createOrderingLostDisputeRunners,
  createOrderingPaymentDeadlineSweepRunners,
  createOrderingRefundedOrderRunners,
} from "./support/runtime-support/worker-jobs";
import { defineBcProjectionGroupReset, type BcProjectionGroup } from "@chase-sets/bounded-context-module";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import { resetProductMeasurePublicationParts, type PgQueryable } from "@chase-sets/event-core-postgres";
export { default as contextManifest } from "./context.json" with { type: "json" };

import {
  buildEventReactionsFromManifest,
  buildEventSubscriptionsFromManifest,
  defineEventReactionHandlers,
  defineBoundedContextModule,
  type BcContextManifest,
} from "@chase-sets/bounded-context-module";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core";
import { createTransientProjectionError, isTransientProjectionError } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import contextManifest from "./context.json" with { type: "json" };
import {
  orderingRetentionExemptions,
  orderingRetentionSchemaMigrations,
  orderingRetentionSweeps,
} from "./support/runtime-support/retention-policy";
import type { OrderingServiceOptions, OrderingServices } from "./support/runtime-support/services";
import { buildOrderingAccountProjectionHandlers } from "./support/account-support/projection";
import { buildOrderingApi } from "./api";
import { createOrderingOrderMcpHandlers } from "./features/orders/api/mcp";
import { createOrderingPostagePolicyMcpHandlers } from "./features/postage-policies/api/mcp";
import { listOrderedAcceptedOffers } from "./features/orders/read-model/queries";
import { OrderingDomainError } from "./features/orders/domain/common";
import {
  buildOrderingInventorySupplyProjectionHandlers,
  buildOrderingMarketplaceSupplyProjectionHandlers,
} from "./features/orders/integrations/supply/supply-projection";
import { buildOrderingListingQuantityReactionHandlers } from "./features/orders/integrations/supply/listing-quantity-reaction";
import { buildOrderingCatalogCardVariantProjectionHandlers } from "./features/orders/integrations/catalog/card-variant";
import { buildOrderingFulfillmentCancellationProjectionHandlers } from "./features/orders/integrations/fulfillment/fulfillment-projection";
import {
  acceptedOfferBatchSize,
  buildUnfinishedOfferBatchReactionHandlers,
  findEndedOfferBatchSize,
  lockAcceptedOfferBatch,
  type AcceptedOfferBatch,
} from "./features/orders/integrations/offer-acceptance/unfinished-offer-batch";
import { buildOrderingReputationProjectionHandlers } from "./features/orders/integrations/reputation/reputation-projection";
import { buildOrderingSupportCancellationReactionHandlers } from "./features/orders/integrations/support-cancellation/support-cancellation-reaction";
import { buildOrderingMoneyTimelineProjectionHandlers } from "./features/orders/integrations/money-timeline/money-timeline-projection";
import { buildOrderingPaymentDisputeProjectionHandlers } from "./features/orders/integrations/payment-disputes/payment-dispute-projection";
import {
  hasAcceptedOfferSupplyInputs,
  listAcceptedOfferBatchInputs,
} from "./features/orders/integrations/supply/supply-queries";
import { createOrderingServices } from "./support/runtime-support/services";
import { orderingSchemaMigrations, orderingSchemaSql } from "./support/runtime-support/schema";
import { platformPolicySchemaMigrations } from "@chase-sets/platform-policy/schema";
import { orderingUnloggedProjectionSchemaMigrations } from "./support/runtime-support/unlogged-projection-migrations";
import { inspectOrderingSeedState, seedOrderingDatabase } from "./support/runtime-support/seed";
import type { AccountId } from "@chase-sets/primitives/typed-ids";

const orderingContextManifest = contextManifest as BcContextManifest;
const acceptedOfferInputWaitMs = 15 * 60 * 1000;

async function requireAcceptedOfferSupplyInputs(
  db: PgQueryable,
  {
    listingId,
    inventoryItemId,
    inventoryItemVersion,
  }: Readonly<{
    listingId: string;
    inventoryItemId: string;
    inventoryItemVersion?: number | undefined;
  }>,
  recordedAtMs: number,
): Promise<void> {
  if (await hasAcceptedOfferSupplyInputs(db, listingId, inventoryItemId, inventoryItemVersion)) {
    return;
  }

  if (Date.now() - recordedAtMs <= acceptedOfferInputWaitMs) {
    throw createTransientProjectionError(`Waiting for supply inputs for committed Listing ${listingId}.`);
  }

  throw new OrderingDomainError(`Committed Listing ${listingId} is not available in Ordering.`);
}

async function listOffersInBatch(db: PgQueryable, batch: AcceptedOfferBatch) {
  return (await listAcceptedOfferBatchInputs(db, batch.acceptanceBatchId)).filter(
    (row) =>
      row.seller_account_id === batch.sellerAccountId &&
      acceptedOfferBatchSize(row.acceptance_batch_size) === batch.size,
  );
}

/** Creates the orders for the accepted Offers recorded for a batch. The caller holds the batch's lock. */
async function orderAcceptedOfferBatch(
  orders: OrderingServices["orders"],
  db: PgQueryable,
  batch: AcceptedOfferBatch,
  context: EventStoreContext,
): Promise<void> {
  const { acceptanceBatchId } = batch;
  const recorded = await listOffersInBatch(db, batch);
  const ordered = await listOrderedAcceptedOffers(
    db,
    recorded.map((row) => row.offer_id),
  );
  const batchRows = recorded.filter((row) => !ordered.has(row.offer_id));
  if (batchRows.length === 0) return;
  let retryableMiss: unknown;
  for (const row of batchRows) {
    try {
      await requireAcceptedOfferSupplyInputs(
        db,
        {
          listingId: row.listing_id,
          inventoryItemId: row.inventory_item_id,
          inventoryItemVersion: row.inventory_item_version === null ? undefined : Number(row.inventory_item_version),
        },
        row.recorded_at.getTime(),
      );
    } catch (error) {
      if (!isTransientProjectionError(error)) throw error;
      retryableMiss ??= error;
    }
  }
  if (retryableMiss) throw retryableMiss;

  await orders.createOrdersFromAcceptedOfferBatch(
    {
      acceptanceBatchId,
      offers: batchRows.map((row) => ({
        offerId: row.offer_id,
        buyerAccountId: row.buyer_account_id as AccountId,
        sellerAccountId: row.seller_account_id as AccountId,
        listingId: row.listing_id,
        inventoryItemId: row.inventory_item_id,
        listingVersion: row.listing_version,
        catalogItemId: row.catalog_catalog_item_id,
        productId: row.product_id,
        itemTitle: row.item_title,
        itemSubtitle: row.item_subtitle,
        selectedOptions: [...row.selected_options],
        productSummary: row.product_summary,
        priceAmount: row.price_amount,
        marketplaceSalesFeePercentageBps: row.marketplace_sales_fee_percentage_bps,
        marketplaceSalesFeeFixedAmount: row.marketplace_sales_fee_fixed_amount,
        marketplaceSalesFeeCapAmount: row.marketplace_sales_fee_cap_amount,
        marketplaceSalesFeeUnitAmount: row.marketplace_sales_fee_unit_amount,
        sellerNetUnitAmount: row.seller_net_unit_amount,
        shippingAllowancePercentageBps: row.shipping_allowance_percentage_bps,
        shippingDestinationSnapshot: row.shipping_destination_snapshot,
        termsScheduleId: row.terms_schedule_id,
        termsAgreementId: row.terms_agreement_id,
        termsResolvedAt: row.terms_resolved_at,
        feeQuoteFingerprint: row.fee_quote_fingerprint,
        listingEvidencePolicyId: row.listing_evidence_policy_id,
        listingEvidencePolicyVersion: row.listing_evidence_policy_version,
        listingEvidencePolicyHash: row.listing_evidence_policy_hash,
        listingEvidenceSnapshot: row.listing_evidence_snapshot,
        quantityRequested: row.quantity_requested,
      })),
    },
    context,
  );
}

function createPaymentCaptureDispatchError(
  failures: readonly Readonly<{ orderId: string; reason: unknown }>[],
  orderCount: number,
): AggregateError {
  return new AggregateError(
    failures.map(({ orderId, reason }) =>
      reason instanceof Error
        ? new Error(`Order '${orderId}' readiness dispatch failed: ${reason.message}`, { cause: reason })
        : new Error(`Order '${orderId}' readiness dispatch failed: ${String(reason)}`),
    ),
    `Failed to mark ${failures.length} of ${orderCount} captured order(s) ready for fulfillment.`,
  );
}

type SubscriptionContextEvent = Readonly<{
  tenantId: EventStoreContext["tenantId"];
  audit: EventStoreContext["audit"];
  trace: EventStoreContext["trace"];
}>;

function subscriptionEventContext(event: SubscriptionContextEvent): EventStoreContext {
  return {
    tenantId: event.tenantId,
    audit: event.audit,
    trace: event.trace,
  };
}

async function filterCancelledOrderIds(
  db: OrderingServices["db"],
  orderIds: readonly string[],
): Promise<readonly string[]> {
  if (orderIds.length === 0) {
    return [];
  }

  const result = await db.query<{ order_id: string; status: string }>(
    `SELECT order_id, status
     FROM ordering_order_pages
     WHERE order_id = ANY($1)`,
    [orderIds],
  );
  const cancelledOrderIds = new Set(result.rows.filter((row) => row.status === "cancelled").map((row) => row.order_id));

  return orderIds.filter((orderId) => !cancelledOrderIds.has(orderId));
}

const baseModule = defineBoundedContextModule<OrderingServices, PgTransactionalPool, OrderingServiceOptions>({
  manifest: orderingContextManifest,
  schemaSql: orderingSchemaSql,
  retentionSweeps: orderingRetentionSweeps,
  retentionExemptions: orderingRetentionExemptions,
  schemaMigrations: [
    ...orderingUnloggedProjectionSchemaMigrations,
    ...orderingSchemaMigrations,
    ...orderingRetentionSchemaMigrations,
    ...platformPolicySchemaMigrations,
  ],
  createServices: (pool, options) => createOrderingServices(pool, options),
  buildApis: (services) => [
    { mountPath: "/api/marketplace", contextMountOrdinal: 1, router: buildOrderingApi(services) },
  ],
  buildMcpHandlers: (services) => {
    const orders = createOrderingOrderMcpHandlers(services.orders);
    const postagePolicies = createOrderingPostagePolicyMcpHandlers(services.postagePolicies);
    return {
      toolHandlers: { ...orders.toolHandlers, ...postagePolicies.toolHandlers },
      resourceHandlers: { ...orders.resourceHandlers, ...postagePolicies.resourceHandlers },
    };
  },
  projectionHandlerSets: (services) => services.projectors,
  buildSubscriptions: (services) => {
    const marketplaceSupplyHandlers = buildOrderingMarketplaceSupplyProjectionHandlers(services.db, {
      onSellerOrderCapacityChanged: ({ sellerAccountId, context }) =>
        services.orders.reconcileSellerOrderCapacitySignal(sellerAccountId, context),
    });
    const listingQuantityHandlers = buildOrderingListingQuantityReactionHandlers(services.db);
    const reputationHandlers = buildOrderingReputationProjectionHandlers(services.db);
    const moneyTimelineHandlers = buildOrderingMoneyTimelineProjectionHandlers(services.db);

    return [
      ...buildEventSubscriptionsFromManifest({
        contextName: "ordering",
        manifest: orderingContextManifest,
        handlers: {
          "identity.ordering-account-projection": () => buildOrderingAccountProjectionHandlers(services.db),
          "marketplace.ordering-marketplace-supply-input-projection": () => marketplaceSupplyHandlers,
          "catalog.ordering-marketplace-supply-input-projection": () => marketplaceSupplyHandlers,
          "catalog.ordering-catalog-card-variant-projection": () =>
            buildOrderingCatalogCardVariantProjectionHandlers(services.db),
          "inventory.ordering-inventory-supply-input-projection": () =>
            buildOrderingInventorySupplyProjectionHandlers(services.db),
          "fulfillment.ordering-fulfillment-cancellation-inputs": () =>
            buildOrderingFulfillmentCancellationProjectionHandlers(services.db, {
              onOrderCapacityReleased: ({ sellerAccountId, context }) =>
                services.orders.reconcileSellerOrderCapacitySignal(sellerAccountId, context),
            }),
          "ordering.ordering-order-review-opportunity-projection": () => reputationHandlers,
          "fulfillment.ordering-order-review-opportunity-projection": () => reputationHandlers,
          "platform-operations.ordering-order-review-opportunity-projection": () => reputationHandlers,
          "marketplace.ordering-order-review-opportunity-projection": () => reputationHandlers,
          "payments.ordering-order-money-timeline-projection": () => moneyTimelineHandlers,
          "platform-operations.ordering-order-money-timeline-projection": () => moneyTimelineHandlers,
          "settlement.ordering-order-money-timeline-projection": () => moneyTimelineHandlers,
          "payments.ordering-order-payment-dispute-projection": () =>
            buildOrderingPaymentDisputeProjectionHandlers(services.db),
        },
      }),
      ...buildEventReactionsFromManifest({
        contextName: "ordering",
        manifest: orderingContextManifest,
        handlers: {
          "inventory.ordering-inventory-reservation-outcomes": () =>
            defineEventReactionHandlers<ChaseSetsEventPayloads>({
              "inventory.reservation.confirmed": async (event) => {
                const data = event.data;

                await services.orders.commandHandler({
                  streamId: `ordering.order-${event.data.orderId}`,
                  command: {
                    type: "RecordReservationConfirmed",
                    reservationRequestId: data.reservationRequestId,
                    holdId: data.holdId,
                    confirmedAt: event.timing.recordedAt,
                  },
                  context: subscriptionEventContext(event),
                });
              },
              "inventory.reservation.rejected": async (event) => {
                const data = event.data;

                await services.orders.commandHandler({
                  streamId: `ordering.order-${data.orderId}`,
                  command: {
                    type: "RecordReservationRejected",
                    reservationRequestId: data.reservationRequestId,
                    rejectedAt: event.timing.recordedAt,
                    reason: data.reason,
                  },
                  context: subscriptionEventContext(event),
                });
              },
              "inventory.reservation.released": async (event) => {
                const data = event.data;

                await services.orders.commandHandler({
                  streamId: `ordering.order-${data.orderId}`,
                  command: {
                    type: "RecordReservationReleased",
                    reservationRequestId: data.reservationRequestId,
                    holdId: data.holdId,
                    releasedAt: data.releasedAt,
                  },
                  context: subscriptionEventContext(event),
                });
              },
            }),
          // A support resolution that cancels an order must actually drive the
          // order into a cancelled state; the refund and inventory-hold release
          // follow from `ordering.order.cancelled`. Without this, a cancel-order
          // resolution would leave the order fulfillable while its refund fired.
          "platform-operations.ordering-support-cancellation": () =>
            buildOrderingSupportCancellationReactionHandlers(services.orders.commandHandler),
          "marketplace.ordering-marketplace-offer-acceptance": () =>
            buildOrderingMarketplaceSupplyProjectionHandlers(services.db, {
              onOfferAccepted: async (params, db) => {
                if (params.acceptanceBatchId) {
                  await lockAcceptedOfferBatch(db, params.acceptanceBatchId);
                  const batch: AcceptedOfferBatch = {
                    acceptanceBatchId: params.acceptanceBatchId,
                    sellerAccountId: params.sellerAccountId,
                    size: acceptedOfferBatchSize(params.acceptanceBatchSize),
                  };
                  const accepted = (await listOffersInBatch(db, batch)).length;
                  const endedSize = await findEndedOfferBatchSize(db, batch);
                  const orderedWith = Math.min(endedSize ?? batch.size, batch.size);
                  if (accepted < orderedWith) return;
                  if (accepted === orderedWith) {
                    await orderAcceptedOfferBatch(services.orders, db, batch, params.context);
                    return;
                  }
                  // The batch was already ordered without this Offer, so it gets its own order.
                }

                if ((await listOrderedAcceptedOffers(db, [params.offerId])).size > 0) {
                  return;
                }
                await requireAcceptedOfferSupplyInputs(db, params, Date.parse(params.recordedAt));

                await services.orders.createOrdersFromAcceptedOffer(
                  {
                    offerId: params.offerId,
                    buyerAccountId: params.buyerAccountId as AccountId,
                    sellerAccountId: params.sellerAccountId as AccountId,
                    listingId: params.listingId,
                    inventoryItemId: params.inventoryItemId,
                    listingVersion: params.listingVersion,
                    catalogItemId: params.catalogItemId,
                    productId: params.productId,
                    itemTitle: params.itemTitle,
                    itemSubtitle: params.itemSubtitle,
                    selectedOptions: [...params.selectedOptions],
                    productSummary: params.productSummary,
                    priceAmount: params.priceAmount,
                    marketplaceSalesFeePercentageBps: params.marketplaceSalesFeePercentageBps,
                    marketplaceSalesFeeFixedAmount: params.marketplaceSalesFeeFixedAmount,
                    marketplaceSalesFeeCapAmount: params.marketplaceSalesFeeCapAmount,
                    marketplaceSalesFeeUnitAmount: params.marketplaceSalesFeeUnitAmount,
                    sellerNetUnitAmount: params.sellerNetUnitAmount,
                    termsScheduleId: params.termsScheduleId,
                    termsAgreementId: params.termsAgreementId,
                    termsResolvedAt: params.termsResolvedAt,
                    feeQuoteFingerprint: params.feeQuoteFingerprint,
                    listingEvidencePolicyId: params.listingEvidencePolicyId,
                    listingEvidencePolicyVersion: params.listingEvidencePolicyVersion,
                    listingEvidencePolicyHash: params.listingEvidencePolicyHash,
                    listingEvidenceSnapshot: params.listingEvidenceSnapshot,
                    shippingAllowancePercentageBps: params.shippingAllowancePercentageBps,
                    shippingDestinationSnapshot: params.shippingDestinationSnapshot,
                    quantityRequested: params.quantityRequested,
                  },
                  params.context,
                );
              },
            }),
          "checkout.ordering-unfinished-offer-batch": () =>
            buildUnfinishedOfferBatchReactionHandlers(services.db, (db, batch, context) =>
              orderAcceptedOfferBatch(services.orders, db, batch, context),
            ),
          "marketplace.ordering-listing-quantity-reaction": () => listingQuantityHandlers,
          "ordering.ordering-listing-quantity-reaction": () => listingQuantityHandlers,
          "payments.ordering-payment-capture": () =>
            defineEventReactionHandlers<ChaseSetsEventPayloads>({
              "payments.payment-created": async (event) => {
                const data = event.data;

                await services.orders.recordPaymentDeadlineStarted({
                  paymentId: data.paymentId,
                  orderIds: data.orderIds ?? [],
                  paymentMethodCategory: data.paymentMethodCategory ?? null,
                  paymentStartedAt: data.createdAt,
                });
              },
              "payments.payment-captured": async (event) => {
                const data = event.data;

                await services.db.query(
                  `INSERT INTO ordering_payment_capture_inputs (
                 payment_id,
                 buyer_account_id,
                 order_ids,
                 amount,
                 currency_code,
                 processor_name,
                 processor_payment_reference,
                 processor_status,
                 captured_at,
                 updated_at
               ) VALUES ($1, $2, to_jsonb($3::text[]), $4, $5, $6, $7, $8, $9, $9)
               ON CONFLICT (payment_id) DO UPDATE
               SET buyer_account_id = EXCLUDED.buyer_account_id,
                   order_ids = EXCLUDED.order_ids,
                   amount = EXCLUDED.amount,
                   currency_code = EXCLUDED.currency_code,
                   processor_name = EXCLUDED.processor_name,
                   processor_payment_reference = EXCLUDED.processor_payment_reference,
                   processor_status = EXCLUDED.processor_status,
                   captured_at = EXCLUDED.captured_at,
                   updated_at = EXCLUDED.updated_at`,
                  [
                    data.paymentId,
                    data.buyerAccountId,
                    data.orderIds ?? [],
                    data.amount,
                    data.currencyCode,
                    data.processorName,
                    data.processorPaymentReference,
                    data.processorStatus,
                    data.capturedAt,
                  ],
                );

                const orderIds = data.orderIds ?? [];
                const readyOrderIds = await filterCancelledOrderIds(services.db, orderIds);
                // One order at a time: the handler's queries share this reaction's
                // connection, where each append is a savepoint. Two open at once end
                // each other, and the whole capture is refused.
                const dispatchFailures: { orderId: string; reason: unknown }[] = [];
                for (const orderId of readyOrderIds) {
                  try {
                    await services.orders.commandHandler({
                      streamId: `ordering.order-${orderId}`,
                      command: {
                        type: "MarkReadyForFulfillment",
                        readyForFulfillmentAt: data.capturedAt,
                      },
                      context: subscriptionEventContext(event),
                    });
                  } catch (reason) {
                    dispatchFailures.push({ orderId, reason });
                  }
                }
                if (dispatchFailures.length > 0) {
                  throw createPaymentCaptureDispatchError(dispatchFailures, readyOrderIds.length);
                }
              },
              "payments.payment-failed": async (event) => {
                const data = event.data;

                await services.orders.recordTerminalPaymentFailureDeadline({
                  paymentId: data.paymentId,
                  orderIds: data.orderIds ?? [],
                  failedAt: data.failedAt,
                  failureCode: data.failureCode ?? null,
                });
              },
              "payments.payment-cancelled": async (event) => {
                const data = event.data;
                const orderResult = await services.db.query<{ order_id: string }>(
                  `SELECT order_id
                   FROM ordering_payment_deadline_inputs
                   WHERE payment_id = $1`,
                  [data.paymentId],
                );

                await services.orders.recordTerminalPaymentFailureDeadline({
                  paymentId: data.paymentId,
                  orderIds: orderResult.rows.map((row) => row.order_id),
                  failedAt: data.cancelledAt,
                  failureCode: "payment-cancelled",
                });
              },
            }),
        },
      }),
    ];
  },
  seed: seedOrderingDatabase,
  inspectSeedState: (pool) => inspectOrderingSeedState(pool),
});

const contextModule = {
  ...baseModule,
  buildProjectionGroups: (): readonly BcProjectionGroup[] =>
    (baseModule.projectionGroups ?? []).map((group) =>
      group.projectionName === "ordering-marketplace-supply-input-projection"
        ? {
            ...group,
            reset: defineBcProjectionGroupReset(async (db: PgQueryable) => {
              await resetProductMeasurePublicationParts(
                db,
                createCheckpointKey(
                  contextManifest.eventSubscriptions.find(
                    (subscription) =>
                      subscription.sourceContextName === "catalog" &&
                      subscription.projectionName === group.projectionName,
                  )!,
                ),
              );
            }),
          }
        : group,
    ),
};

export const module = {
  ...contextModule,
  workerJobFactories: {
    createOrderingPaymentDeadlineSweepRunners,
    createOrderingLostDisputeRunners,
    createOrderingRefundedOrderRunners,
    createOrderingInterruptedOrderRunners,
  },
};
