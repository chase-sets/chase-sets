import { resolveProjectionDb } from "@chase-sets/event-core/projector";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import { buildProductMeasurePublicationHandlers } from "@chase-sets/event-core-postgres";
import contextManifest from "../../../../context.json" with { type: "json" };
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { OrderingDomainError } from "../../domain/common";

const measurePublicationCheckpointKey = createCheckpointKey(
  contextManifest.eventSubscriptions.find(
    (subscription) =>
      subscription.sourceContextName === "catalog" &&
      subscription.projectionName === "ordering-marketplace-supply-input-projection",
  )!,
);

type AcceptedOfferParams = Readonly<{
  offerId: string;
  buyerAccountId: string;
  sellerAccountId: string;
  listingId: string;
  inventoryItemId: string;
  inventoryItemVersion?: number;
  recordedAt: string;
  listingVersion: number;
  catalogItemId: string;
  productId: string;
  itemTitle: string;
  itemSubtitle: string | null;
  selectedOptions: readonly { dimensionId: string; optionId: string }[];
  productSummary: string | null;
  priceAmount: string;
  priceCurrencyCode: string;
  offerStreamVersion: number;
  marketplaceSalesFeePercentageBps: number;
  marketplaceSalesFeeFixedAmount: string;
  marketplaceSalesFeeCapAmount: string | null;
  marketplaceSalesFeeUnitAmount: string;
  sellerNetUnitAmount: string;
  shippingAllowancePercentageBps: number;
  shippingDestinationSnapshot: AddressSnapshot;
  termsScheduleId: string | null;
  termsAgreementId: string | null;
  termsResolvedAt: string;
  feeQuoteFingerprint: string;
  listingEvidencePolicyId: string | null;
  listingEvidencePolicyVersion: number | null;
  listingEvidencePolicyHash: string;
  listingEvidenceSnapshot: ChaseSetsEventPayloads["marketplace.offer.accepted"]["listingEvidenceSnapshot"];
  quantityRequested: number;
  acceptanceBatchId: string | null;
  acceptanceBatchSize: number | null;
  context: EventStoreContext;
}>;

type CatalogProductMeasuresResolvedProjectionPayload = Readonly<{
  catalogItemId: string;
  products?: JsonValue;
}>;

type SellerOrderCapacitySetProjectionPayload = Readonly<{
  accountId: string;
  maxOpenOrders: number;
}>;

type SellerOrderCapacityClearedProjectionPayload = Readonly<{
  accountId: string;
}>;

type MarketplaceOfferAcceptedProjectionPayload = ChaseSetsEventPayloads["marketplace.offer.accepted"];

type OrderingMarketplaceSupplyProjectionEventPayloads = Pick<
  ChaseSetsEventPayloads,
  | "marketplace.listing.created"
  | "marketplace.listing.price-updated"
  | "marketplace.listing.quantity-cap-updated"
  | "marketplace.listing.purchase-limits-updated"
  | "marketplace.listing.certification-number-set"
  | "marketplace.listing.published"
  | "marketplace.listing.paused"
  | "marketplace.listing.withdrawn"
  | "marketplace.seller-listing-availability.disabled"
  | "marketplace.seller-listing-availability.enabled"
> &
  Readonly<{
    "marketplace.offer.accepted": MarketplaceOfferAcceptedProjectionPayload;
    "catalog.catalog-item.product-measures-resolved": CatalogProductMeasuresResolvedProjectionPayload;
    // Not yet declared on the shared ChaseSetsEventPayloads contract (the
    // marketplace Order Capacity decider ships the events without
    // registering them there), so these are declared locally -- same
    // technique already used for the catalog product-measures-resolved
    // payload above.
    "marketplace.seller-order-capacity.set": SellerOrderCapacitySetProjectionPayload;
    "marketplace.seller-order-capacity.cleared": SellerOrderCapacityClearedProjectionPayload;
  }>;

export function buildOrderingMarketplaceSupplyProjectionHandlers(
  db: PgQueryable,
  options: Readonly<{
    onOfferAccepted?: (params: AcceptedOfferParams, db: PgQueryable) => Promise<void>;
    /**
     * Order Capacity enforcement (m127): fired after the capacity
     * input row is upserted for `.set` or `.cleared`, so the At Capacity
     * signal can reconcile immediately -- a seller who lowers their cap
     * below their current Open Order count should show at-capacity right
     * away, not wait for their next claim/release.
     */
    onSellerOrderCapacityChanged?: (
      params: Readonly<{ sellerAccountId: string; context: EventStoreContext }>,
    ) => Promise<void>;
  }> = {},
): ProjectorHandlerMap {
  return defineProjectorHandlers<OrderingMarketplaceSupplyProjectionEventPayloads>({
    "marketplace.listing.created": async (event) => {
      const data = event.data;

      await db.query(
        `INSERT INTO ordering_market_listing_inputs (
           listing_id,
           seller_account_id,
           inventory_item_id,
           catalog_catalog_item_id,
           product_id,
           item_title,
           item_subtitle,
           selected_options,
           product_summary,
           product_measure_snapshot,
           graded_card,
           storage_location_name,
           ship_from_code,
           ship_from_address,
           price_amount,
           price_currency_code,
           listing_stream_version,
           marketplace_sales_fee_unit_amount,
           seller_net_unit_amount,
           shipping_allowance_percentage_bps,
           terms_schedule_id,
           terms_agreement_id,
           terms_resolved_at,
           fee_locks,
           quantity_cap,
           max_units_per_order,
           max_units_per_day,
           max_units_per_customer_account,
           seller_listing_availability_status,
           status,
           updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, COALESCE((SELECT status FROM ordering_seller_listing_availability_inputs WHERE account_id = $2), 'available'), 'draft', $29
         )
         ON CONFLICT (listing_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             item_title = EXCLUDED.item_title,
             item_subtitle = EXCLUDED.item_subtitle,
             selected_options = EXCLUDED.selected_options,
             product_summary = EXCLUDED.product_summary,
             product_measure_snapshot = EXCLUDED.product_measure_snapshot,
             graded_card = EXCLUDED.graded_card,
             storage_location_name = EXCLUDED.storage_location_name,
             ship_from_code = EXCLUDED.ship_from_code,
             ship_from_address = EXCLUDED.ship_from_address,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             listing_stream_version = EXCLUDED.listing_stream_version,
             marketplace_sales_fee_unit_amount = EXCLUDED.marketplace_sales_fee_unit_amount,
             seller_net_unit_amount = EXCLUDED.seller_net_unit_amount,
             shipping_allowance_percentage_bps = EXCLUDED.shipping_allowance_percentage_bps,
             terms_schedule_id = EXCLUDED.terms_schedule_id,
             terms_agreement_id = EXCLUDED.terms_agreement_id,
              terms_resolved_at = EXCLUDED.terms_resolved_at,
              fee_locks = EXCLUDED.fee_locks,
             quantity_cap = EXCLUDED.quantity_cap,
             max_units_per_order = EXCLUDED.max_units_per_order,
             max_units_per_day = EXCLUDED.max_units_per_day,
             max_units_per_customer_account = EXCLUDED.max_units_per_customer_account,
             seller_listing_availability_status = ordering_market_listing_inputs.seller_listing_availability_status,
             status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at
         WHERE ordering_market_listing_inputs.listing_stream_version < EXCLUDED.listing_stream_version`,
        [
          data.listingId,
          data.accountId,
          data.inventoryItemId,
          data.catalogItemId,
          data.productId,
          data.itemTitle,
          data.itemSubtitle,
          JSON.stringify(Array.isArray(data.selectedOptions) ? data.selectedOptions : []),
          data.productSummary,
          data.productMeasureSnapshot && typeof data.productMeasureSnapshot === "object"
            ? JSON.stringify(data.productMeasureSnapshot)
            : null,
          data.gradedCard && typeof data.gradedCard === "object" ? JSON.stringify(data.gradedCard) : null,
          data.storageLocationName,
          data.shipFromCode,
          JSON.stringify(data.shipFromAddress),
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          event.streamVersion,
          data.marketplaceSalesFeeUnitAmount,
          data.sellerNetUnitAmount,
          data.shippingAllowancePercentageBps ?? 500,
          data.termsScheduleId,
          data.termsAgreementId,
          data.termsResolvedAt,
          JSON.stringify(Array.isArray(data.feeLocks) ? data.feeLocks : []),
          data.quantityCap,
          data.purchaseLimits?.maxUnitsPerOrder ?? null,
          data.purchaseLimits?.maxUnitsPerDay ?? null,
          data.purchaseLimits?.maxUnitsPerCustomerAccount ?? null,
          event.timing.recordedAt,
        ],
      );
    },
    ...buildProductMeasurePublicationHandlers(db, measurePublicationCheckpointKey, async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as CatalogProductMeasuresResolvedProjectionPayload;

      await projectionDb.query(
        `WITH resolved_products AS (
           SELECT measure
           FROM jsonb_array_elements($2::jsonb) AS product(measure)
         )
         UPDATE ordering_market_listing_inputs AS listing
         SET product_measure_snapshot = (
               SELECT measure
               FROM resolved_products
               WHERE measure->>'productId' = listing.product_id
               LIMIT 1
             ),
             updated_at = $3
         WHERE listing.catalog_catalog_item_id = $1`,
        [
          data.catalogItemId,
          JSON.stringify(Array.isArray(data.products) ? data.products : []),
          event.timing.recordedAt,
        ],
      );
    }),
    "marketplace.listing.price-updated": async (event) => {
      const data = event.data as {
        priceAmount: string;
        priceCurrencyCode?: string | null;
        marketplaceSalesFeeUnitAmount: string;
        sellerNetUnitAmount: string;
        shippingAllowancePercentageBps?: number;
        termsScheduleId: string | null;
        termsAgreementId: string | null;
        termsResolvedAt: string | null;
        feeLocks?: unknown;
      };

      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET price_amount = $2,
             price_currency_code = $3,
             listing_stream_version = $4,
             marketplace_sales_fee_unit_amount = $5,
             seller_net_unit_amount = $6,
             shipping_allowance_percentage_bps = $7,
             terms_schedule_id = $8,
             terms_agreement_id = $9,
              terms_resolved_at = $10,
              fee_locks = $11,
              updated_at = $12
         WHERE listing_id = $1
           AND listing_stream_version < $4`,
        [
          event.streamId.replace("marketplace.listing-", ""),
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          event.streamVersion,
          data.marketplaceSalesFeeUnitAmount,
          data.sellerNetUnitAmount,
          data.shippingAllowancePercentageBps ?? 500,
          data.termsScheduleId,
          data.termsAgreementId,
          data.termsResolvedAt,
          JSON.stringify(Array.isArray(data.feeLocks) ? data.feeLocks : []),
          event.timing.recordedAt,
        ],
      );
    },
    "marketplace.listing.quantity-cap-updated": async (event) => {
      const data = event.data as {
        quantityCap: number;
        purchaseLimits?: {
          maxUnitsPerOrder: number | null;
          maxUnitsPerDay: number | null;
          maxUnitsPerCustomerAccount: number | null;
        };
        marketplaceSalesFeeUnitAmount: string;
        sellerNetUnitAmount: string;
        shippingAllowancePercentageBps?: number;
        termsScheduleId: string | null;
        termsAgreementId: string | null;
        termsResolvedAt: string | null;
        feeLocks?: unknown;
      };
      const hasPurchaseLimits = data.purchaseLimits !== undefined;

      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET quantity_cap = $2,
             marketplace_sales_fee_unit_amount = $3,
             seller_net_unit_amount = $4,
             shipping_allowance_percentage_bps = $5,
             terms_schedule_id = $6,
             terms_agreement_id = $7,
              terms_resolved_at = $8,
              fee_locks = $9,
              max_units_per_order = CASE WHEN $10 THEN $11 ELSE max_units_per_order END,
              max_units_per_day = CASE WHEN $10 THEN $12 ELSE max_units_per_day END,
              max_units_per_customer_account = CASE WHEN $10 THEN $13 ELSE max_units_per_customer_account END,
              updated_at = $14
         WHERE listing_id = $1`,
        [
          event.streamId.replace("marketplace.listing-", ""),
          data.quantityCap,
          data.marketplaceSalesFeeUnitAmount,
          data.sellerNetUnitAmount,
          data.shippingAllowancePercentageBps ?? 500,
          data.termsScheduleId,
          data.termsAgreementId,
          data.termsResolvedAt,
          JSON.stringify(Array.isArray(data.feeLocks) ? data.feeLocks : []),
          hasPurchaseLimits,
          data.purchaseLimits?.maxUnitsPerOrder ?? null,
          data.purchaseLimits?.maxUnitsPerDay ?? null,
          data.purchaseLimits?.maxUnitsPerCustomerAccount ?? null,
          event.timing.recordedAt,
        ],
      );
    },
    "marketplace.listing.purchase-limits-updated": async (event) => {
      const data = event.data as {
        purchaseLimits: {
          maxUnitsPerOrder: number | null;
          maxUnitsPerDay: number | null;
          maxUnitsPerCustomerAccount: number | null;
        };
      };

      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET max_units_per_order = $2,
             max_units_per_day = $3,
             max_units_per_customer_account = $4,
             updated_at = $5
         WHERE listing_id = $1`,
        [
          event.streamId.replace("marketplace.listing-", ""),
          data.purchaseLimits.maxUnitsPerOrder,
          data.purchaseLimits.maxUnitsPerDay,
          data.purchaseLimits.maxUnitsPerCustomerAccount,
          event.timing.recordedAt,
        ],
      );
    },
    "marketplace.listing.certification-number-set": async (event) => {
      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET graded_card = jsonb_set(graded_card, '{certificationNumber}', to_jsonb($2::text)),
             updated_at = $3
         WHERE listing_id = $1`,
        [event.streamId.replace("marketplace.listing-", ""), event.data.certificationNumber, event.timing.recordedAt],
      );
    },
    "marketplace.listing.published": async (event) => {
      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET status = 'active',
             updated_at = $2
         WHERE listing_id = $1`,
        [event.streamId.replace("marketplace.listing-", ""), event.timing.recordedAt],
      );
    },
    "marketplace.listing.paused": async (event) => {
      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET status = 'paused',
             updated_at = $2
         WHERE listing_id = $1`,
        [event.streamId.replace("marketplace.listing-", ""), event.timing.recordedAt],
      );
    },
    "marketplace.listing.withdrawn": async (event) => {
      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET status = 'withdrawn',
             updated_at = $2
         WHERE listing_id = $1`,
        [event.streamId.replace("marketplace.listing-", ""), event.timing.recordedAt],
      );
    },
    "marketplace.seller-listing-availability.disabled": async (event) => {
      const data = event.data as { accountId: string };

      await db.query(
        `INSERT INTO ordering_seller_listing_availability_inputs (
           account_id,
           status,
           updated_at
         ) VALUES ($1, 'unavailable', $2)
         ON CONFLICT (account_id) DO UPDATE SET
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at`,
        [data.accountId, event.timing.recordedAt],
      );
      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET seller_listing_availability_status = 'unavailable',
             updated_at = $2
         WHERE seller_account_id = $1`,
        [data.accountId, event.timing.recordedAt],
      );
    },
    "marketplace.seller-listing-availability.enabled": async (event) => {
      const data = event.data as { accountId: string };

      await db.query(
        `INSERT INTO ordering_seller_listing_availability_inputs (
           account_id,
           status,
           updated_at
         ) VALUES ($1, 'available', $2)
         ON CONFLICT (account_id) DO UPDATE SET
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at`,
        [data.accountId, event.timing.recordedAt],
      );
      await db.query(
        `UPDATE ordering_market_listing_inputs
         SET seller_listing_availability_status = 'available',
             updated_at = $2
         WHERE seller_account_id = $1`,
        [data.accountId, event.timing.recordedAt],
      );
    },
    "marketplace.offer.accepted": async (event, context) => {
      const data = event.data;
      if (
        data.inventoryItemVersion !== undefined &&
        (!Number.isSafeInteger(data.inventoryItemVersion) || data.inventoryItemVersion < 1)
      ) {
        throw new OrderingDomainError("Accepted Offer Inventory Item version must be a positive integer.");
      }

      // A failed dispatch and the upsert that enables it must roll back together.
      const projectionDb = resolveProjectionDb(context, db);
      const projected = await projectionDb.query<{ offer_id: string }>(
        `INSERT INTO ordering_offer_acceptance_inputs (
           offer_id,
           buyer_account_id,
           seller_account_id,
           listing_id,
           inventory_item_id,
           listing_version,
           catalog_catalog_item_id,
           product_id,
           item_title,
           item_subtitle,
           selected_options,
           product_summary,
           price_amount,
           price_currency_code,
           offer_stream_version,
           marketplace_sales_fee_percentage_bps,
           marketplace_sales_fee_fixed_amount,
           marketplace_sales_fee_cap_amount,
           marketplace_sales_fee_unit_amount,
           seller_net_unit_amount,
           shipping_allowance_percentage_bps,
           terms_schedule_id,
           terms_agreement_id,
           terms_resolved_at,
           fee_quote_fingerprint,
           listing_evidence_policy_id,
           listing_evidence_policy_version,
           listing_evidence_policy_hash,
           listing_evidence_snapshot,
           quantity_requested,
           shipping_destination_snapshot,
           accepted_at,
           acceptance_batch_id,
           acceptance_batch_size,
           updated_at,
           inventory_item_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36
         )
         ON CONFLICT (offer_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             listing_id = EXCLUDED.listing_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             listing_version = EXCLUDED.listing_version,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             item_title = EXCLUDED.item_title,
             item_subtitle = EXCLUDED.item_subtitle,
             selected_options = EXCLUDED.selected_options,
             product_summary = EXCLUDED.product_summary,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             offer_stream_version = EXCLUDED.offer_stream_version,
             marketplace_sales_fee_percentage_bps = EXCLUDED.marketplace_sales_fee_percentage_bps,
             marketplace_sales_fee_fixed_amount = EXCLUDED.marketplace_sales_fee_fixed_amount,
             marketplace_sales_fee_cap_amount = EXCLUDED.marketplace_sales_fee_cap_amount,
             marketplace_sales_fee_unit_amount = EXCLUDED.marketplace_sales_fee_unit_amount,
             seller_net_unit_amount = EXCLUDED.seller_net_unit_amount,
             shipping_allowance_percentage_bps = EXCLUDED.shipping_allowance_percentage_bps,
             terms_schedule_id = EXCLUDED.terms_schedule_id,
             terms_agreement_id = EXCLUDED.terms_agreement_id,
             terms_resolved_at = EXCLUDED.terms_resolved_at,
             fee_quote_fingerprint = EXCLUDED.fee_quote_fingerprint,
             listing_evidence_policy_id = EXCLUDED.listing_evidence_policy_id,
             listing_evidence_policy_version = EXCLUDED.listing_evidence_policy_version,
             listing_evidence_policy_hash = EXCLUDED.listing_evidence_policy_hash,
             listing_evidence_snapshot = EXCLUDED.listing_evidence_snapshot,
             quantity_requested = EXCLUDED.quantity_requested,
             shipping_destination_snapshot = EXCLUDED.shipping_destination_snapshot,
             accepted_at = EXCLUDED.accepted_at,
             acceptance_batch_id = EXCLUDED.acceptance_batch_id,
             acceptance_batch_size = EXCLUDED.acceptance_batch_size,
             updated_at = EXCLUDED.updated_at,
             inventory_item_version = EXCLUDED.inventory_item_version
         WHERE ordering_offer_acceptance_inputs.offer_stream_version < EXCLUDED.offer_stream_version
         RETURNING offer_id`,
        [
          data.offerId,
          data.buyerAccountId,
          data.sellerAccountId,
          data.listingId,
          data.inventoryItemId,
          data.listingVersion,
          data.catalogItemId,
          data.productId,
          data.itemTitle,
          data.itemSubtitle,
          JSON.stringify(Array.isArray(data.selectedOptions) ? data.selectedOptions : []),
          data.productSummary,
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          event.streamVersion,
          data.marketplaceSalesFeePercentageBps ?? 0,
          data.marketplaceSalesFeeFixedAmount ?? data.marketplaceSalesFeeUnitAmount,
          data.marketplaceSalesFeeCapAmount ?? null,
          data.marketplaceSalesFeeUnitAmount,
          data.sellerNetUnitAmount,
          data.shippingAllowancePercentageBps ?? 500,
          data.termsScheduleId,
          data.termsAgreementId,
          data.termsResolvedAt,
          data.feeQuoteFingerprint,
          data.listingEvidencePolicyId,
          data.listingEvidencePolicyVersion,
          data.listingEvidencePolicyHash,
          JSON.stringify(data.listingEvidenceSnapshot),
          data.quantityRequested,
          JSON.stringify(data.shippingDestinationSnapshot),
          data.acceptedAt,
          data.acceptanceBatchId ?? null,
          data.acceptanceBatchSize ?? null,
          event.timing.recordedAt,
          data.inventoryItemVersion ?? null,
        ],
      );

      if (projected.rows.length > 0 && data.priceCurrencyCode === "USD") {
        await options.onOfferAccepted?.(
          {
            ...data,
            recordedAt: event.timing.recordedAt,
            priceCurrencyCode: data.priceCurrencyCode,
            offerStreamVersion: event.streamVersion,
            marketplaceSalesFeePercentageBps: data.marketplaceSalesFeePercentageBps ?? 0,
            marketplaceSalesFeeFixedAmount: data.marketplaceSalesFeeFixedAmount ?? data.marketplaceSalesFeeUnitAmount,
            marketplaceSalesFeeCapAmount: data.marketplaceSalesFeeCapAmount ?? null,
            listingEvidenceSnapshot: data.listingEvidenceSnapshot ?? null,
            context: {
              tenantId: event.tenantId,
              audit: event.audit,
              trace: event.trace,
            } as EventStoreContext,
          },
          projectionDb,
        );
      }
    },
    "marketplace.seller-order-capacity.set": async (event) => {
      const data = event.data;

      await db.query(
        `INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (seller_account_id) DO UPDATE
         SET max_open_orders = EXCLUDED.max_open_orders,
             updated_at = EXCLUDED.updated_at`,
        [data.accountId, data.maxOpenOrders, event.timing.recordedAt],
      );
      await options.onSellerOrderCapacityChanged?.({
        sellerAccountId: data.accountId,
        context: { tenantId: event.tenantId, audit: event.audit, trace: event.trace } as EventStoreContext,
      });
    },
    "marketplace.seller-order-capacity.cleared": async (event) => {
      const data = event.data;

      await db.query(
        `INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders, updated_at)
         VALUES ($1, NULL, $2)
         ON CONFLICT (seller_account_id) DO UPDATE
         SET max_open_orders = NULL,
             updated_at = EXCLUDED.updated_at`,
        [data.accountId, event.timing.recordedAt],
      );
      await options.onSellerOrderCapacityChanged?.({
        sellerAccountId: data.accountId,
        context: { tenantId: event.tenantId, audit: event.audit, trace: event.trace } as EventStoreContext,
      });
    },
  });
}

async function markOrderingInventoryHoldTerminal(
  db: PgQueryable,
  params: Readonly<{
    holdId: string;
    status: "released" | "expired" | "consumed";
    releasedAt: string;
    recordedAt: string;
    streamVersion: number;
  }>,
): Promise<void> {
  await db.query(
    `UPDATE ordering_inventory_hold_inputs
     SET status = $2,
         released_at = $3,
         updated_at = $4,
         last_stream_version = $5
     WHERE hold_id = $1
       AND last_stream_version < $5`,
    [params.holdId, params.status, params.releasedAt, params.recordedAt, params.streamVersion],
  );
}

async function advanceInventoryItemVersion(db: PgQueryable, itemId: string, streamVersion: number): Promise<void> {
  await db.query(
    `UPDATE ordering_inventory_item_inputs
     SET last_stream_version = $2
     WHERE item_id = $1
       AND last_stream_version < $2`,
    [itemId, streamVersion],
  );
}

export function buildOrderingInventorySupplyProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return defineProjectorHandlers<ChaseSetsEventPayloads>({
    "inventory.item.created": async (event) => {
      const data = event.data;

      await db.query(
        `INSERT INTO ordering_inventory_item_inputs (
           item_id,
           seller_account_id,
           catalog_catalog_item_id,
           product_id,
           total_quantity,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (item_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             total_quantity = EXCLUDED.total_quantity,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE ordering_inventory_item_inputs.last_stream_version < EXCLUDED.last_stream_version`,
        [
          data.itemId,
          data.accountId,
          data.catalogItemId,
          data.productId,
          data.totalQuantity,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "inventory.item.adjusted": async (event) => {
      const data = event.data;

      await db.query(
        `UPDATE ordering_inventory_item_inputs
         SET total_quantity = GREATEST(total_quantity + $2, 0),
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4`,
        [data.itemId, data.quantityDelta, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.item.stock-authority-claimed": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const { itemId, authorityRef, operation } = event.data;
      if (operation === "hold-placement") {
        const hold = await projectionDb.query(
          `SELECT 1 FROM ordering_inventory_hold_inputs
           WHERE hold_id = $1 AND item_id = $2`,
          [authorityRef, itemId],
        );
        if (hold.rows.length === 0) {
          // A source page can end after the claim but before its hold, even within one source commit.
          await projectionDb.query(
            `INSERT INTO ordering_inventory_pending_hold_claims (hold_id, item_id, item_stream_version)
             VALUES ($1, $2, $3)
             ON CONFLICT (hold_id) DO UPDATE SET item_stream_version = EXCLUDED.item_stream_version
             WHERE ordering_inventory_pending_hold_claims.item_id = EXCLUDED.item_id
               AND ordering_inventory_pending_hold_claims.item_stream_version < EXCLUDED.item_stream_version`,
            [authorityRef, itemId, event.streamVersion],
          );
          return;
        }
      }
      await advanceInventoryItemVersion(projectionDb, itemId, event.streamVersion);
    },
    "inventory.item.offline-sale-recorded": async (event, context) => {
      await advanceInventoryItemVersion(resolveProjectionDb(context, db), event.data.itemId, event.streamVersion);
    },
    "inventory.hold.placed": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data;

      await projectionDb.query(
        `INSERT INTO ordering_inventory_hold_inputs (
           hold_id,
           item_id,
           seller_account_id,
           quantity,
           status,
           released_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, 'active', NULL, $5, $6)
         ON CONFLICT (hold_id) DO UPDATE
         SET item_id = EXCLUDED.item_id,
             seller_account_id = EXCLUDED.seller_account_id,
             quantity = EXCLUDED.quantity,
             status = EXCLUDED.status,
             released_at = EXCLUDED.released_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE ordering_inventory_hold_inputs.last_stream_version < EXCLUDED.last_stream_version`,
        [data.holdId, data.itemId, data.accountId, data.quantity, event.timing.recordedAt, event.streamVersion],
      );
      await projectionDb.query(
        `WITH claim AS (
           DELETE FROM ordering_inventory_pending_hold_claims
           WHERE hold_id = $1 AND item_id = $2
           RETURNING item_id, item_stream_version
         )
         UPDATE ordering_inventory_item_inputs AS item
         SET last_stream_version = claim.item_stream_version
         FROM claim
         WHERE item.item_id = claim.item_id
           AND item.last_stream_version < claim.item_stream_version`,
        [data.holdId, data.itemId],
      );
    },
    "inventory.hold.converted": async (event) => {
      const data = event.data;

      await db.query(
        `UPDATE ordering_inventory_hold_inputs
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3`,
        [data.holdId, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.hold.extended": async (event) => {
      const data = event.data;

      await db.query(
        `UPDATE ordering_inventory_hold_inputs
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3`,
        [data.holdId, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.hold.released": async (event) => {
      const data = event.data;

      await markOrderingInventoryHoldTerminal(db, {
        holdId: data.holdId,
        status: "released",
        releasedAt: data.releasedAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      });
    },
    "inventory.hold.expired": async (event) => {
      const data = event.data;

      await markOrderingInventoryHoldTerminal(db, {
        holdId: data.holdId,
        status: "expired",
        releasedAt: data.expiredAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      });
    },
    "inventory.hold.consumed": async (event) => {
      const data = event.data;

      await markOrderingInventoryHoldTerminal(db, {
        holdId: data.holdId,
        status: "consumed",
        releasedAt: data.consumedAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      });
    },
  });
}
