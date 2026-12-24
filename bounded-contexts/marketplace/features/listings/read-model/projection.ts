import { resolveProjectionDb } from "@chase-sets/event-core/projector";
import { createCheckpointKey } from "@chase-sets/bounded-context-runtime";
import { buildProductMeasurePublicationHandlers } from "@chase-sets/event-core-postgres";
import contextManifest from "../../../context.json" with { type: "json" };
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { recordRealtimeProjectionPatch } from "@chase-sets/platform-runtime/realtime";
import { createMarketplaceListingPatch } from "../../../support/realtime-support/projection-patches";
import { marketplaceRealtimeTopics } from "../../../support/realtime-support/topics";
import { emitBuyerAccountOfferMatchPatches } from "../../offers/read-model/projection";

const measurePublicationCheckpointKey = createCheckpointKey(
  contextManifest.eventSubscriptions.find(
    (subscription) =>
      subscription.sourceContextName === "catalog" && subscription.projectionName === "marketplace-listing-projection",
  )!,
);

async function loadRealtimeListing(db: PgQueryable, listingId: string) {
  const result = await db.query<{
    listing_id: string;
    account_id: string;
    inventory_item_id: string;
    catalog_catalog_item_id: string;
    product_id: string;
    item_language_code: string | null;
    item_title: string | null;
    item_subtitle: string | null;
    selected_options: unknown;
    product_summary: string | null;
    product_measure_snapshot: unknown;
    graded_card: unknown;
    storage_location_name: string | null;
    ship_from_code: string | null;
    ship_from_address: unknown;
    price_amount: string;
    price_currency_code: string | null;
    listing_stream_version: number | null;
    marketplace_sales_fee_unit_amount: string | null;
    seller_net_unit_amount: string | null;
    shipping_allowance_percentage_bps: number;
    terms_schedule_id: string | null;
    terms_agreement_id: string | null;
    terms_resolved_at: string | null;
    fee_quote_fingerprint: string | null;
    fee_locks: unknown;
    quantity_cap: number;
    follows_stock: boolean;
    max_units_per_order: number | null;
    max_units_per_day: number | null;
    max_units_per_customer_account: number | null;
    evidence_requirements: unknown;
    evidence: unknown;
    status: string;
    created_at: string;
    updated_at: string;
  }>("SELECT * FROM marketplace_listing_pages WHERE listing_id = $1", [listingId]);
  const row = result.rows[0];

  return row
    ? {
        ...row,
        selected_options: Array.isArray(row.selected_options) ? row.selected_options : [],
        product_measure_snapshot:
          typeof row.product_measure_snapshot === "object" && row.product_measure_snapshot !== null
            ? row.product_measure_snapshot
            : null,
        graded_card: typeof row.graded_card === "object" && row.graded_card !== null ? row.graded_card : null,
        evidence: Array.isArray(row.evidence) ? row.evidence : [],
        fee_locks: Array.isArray(row.fee_locks) ? row.fee_locks : [],
      }
    : null;
}

async function emitListingPatch(db: PgQueryable, event: Parameters<ProjectorHandlerMap[string]>[0], listingId: string) {
  const listing = await loadRealtimeListing(db, listingId);
  if (!listing) {
    return;
  }

  const topics = [marketplaceRealtimeTopics.accountListings(listing.account_id)];

  await recordRealtimeProjectionPatch(db, {
    sourceGlobalPosition: event.globalPosition,
    projectionName: "marketplace-listing-projection",
    patchKey: `listing:${listingId}`,
    topics,
    recordedAt: event.timing.recordedAt,
    patch: createMarketplaceListingPatch(topics, listing),
  });
}

function assertUpdatedListingRow(
  result: Awaited<ReturnType<PgQueryable["query"]>>,
  eventType: string,
  listingId: string,
) {
  if ((result.rowCount ?? 0) === 0) {
    throw new Error(`Cannot project ${eventType} for missing marketplace listing ${listingId}.`);
  }
}

/**
 * Read-modify-write for the `evidence` JSONB array. The typed Listing
 * Evidence lifecycle events carry deltas rather than the full array, so
 * the projector rehydrates the current array, applies the delta, and writes it
 * back. Safe because the projector applies a stream's events sequentially in
 * order.
 */
async function transformListingPhotos(
  db: PgQueryable,
  event: Parameters<ProjectorHandlerMap[string]>[0],
  listingId: string,
  transform: (photos: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
) {
  const current = await db.query<{ evidence: unknown }>(
    "SELECT evidence FROM marketplace_listing_pages WHERE listing_id = $1",
    [listingId],
  );
  if (current.rows.length === 0) {
    throw new Error(`Cannot project ${event.type} for missing marketplace listing ${listingId}.`);
  }
  const photos = Array.isArray(current.rows[0]!.evidence)
    ? (current.rows[0]!.evidence as Array<Record<string, unknown>>)
    : [];
  const next = transform(photos);
  await db.query(
    `UPDATE marketplace_listing_pages
     SET evidence = $2,
         updated_at = $3
     WHERE listing_id = $1`,
    [listingId, JSON.stringify(next), event.timing.recordedAt],
  );
  await emitListingPatch(db, event, listingId);
}

export function buildMarketplaceListingProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const pauseListing: ProjectorHandlerMap[string] = async (event) => {
    const listingId = event.streamId.replace("marketplace.listing-", "");
    const data = event.data as ChaseSetsEventPayloads["marketplace.listing.paused"];
    const reason = event.type === "marketplace.listing.paused" ? (data.reason ?? "seller") : null;
    const result = await db.query(
      `UPDATE marketplace_listing_pages
       SET status = 'paused',
           updated_at = $2,
           pause_reason = $3,
           inventory_capacity_recovery_block = $4
       WHERE listing_id = $1`,
      [
        listingId,
        event.timing.recordedAt,
        reason,
        reason === "inventory-capacity" ? (data.inventoryCapacityRecoveryBlock ?? null) : null,
      ],
    );
    assertUpdatedListingRow(result, event.type, listingId);
    await emitListingPatch(db, event, listingId);
  };
  return {
    "marketplace.listing.created": async (event) => {
      const data = event.data as ChaseSetsEventPayloads["marketplace.listing.created"];

      await db.query(
        `INSERT INTO marketplace_listing_pages (
          listing_id,
          account_id,
          inventory_item_id,
          catalog_catalog_item_id,
          product_id,
          item_language_code,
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
          fee_quote_fingerprint,
          fee_locks,
          quantity_cap,
          max_units_per_order,
          max_units_per_day,
          max_units_per_customer_account,
          evidence_requirements,
          evidence,
          status,
          created_at,
          updated_at,
          follows_stock
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, 'draft', $33, $33, $34
        )
        ON CONFLICT (listing_id) DO UPDATE SET
          account_id = EXCLUDED.account_id,
          inventory_item_id = EXCLUDED.inventory_item_id,
          catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
          product_id = EXCLUDED.product_id,
          item_language_code = EXCLUDED.item_language_code,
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
          fee_quote_fingerprint = EXCLUDED.fee_quote_fingerprint,
          fee_locks = EXCLUDED.fee_locks,
          quantity_cap = EXCLUDED.quantity_cap,
          max_units_per_order = EXCLUDED.max_units_per_order,
          max_units_per_day = EXCLUDED.max_units_per_day,
          max_units_per_customer_account = EXCLUDED.max_units_per_customer_account,
          evidence_requirements = EXCLUDED.evidence_requirements,
          evidence = EXCLUDED.evidence,
          updated_at = EXCLUDED.updated_at,
          follows_stock = EXCLUDED.follows_stock
        WHERE marketplace_listing_pages.listing_stream_version IS NULL
           OR marketplace_listing_pages.listing_stream_version < EXCLUDED.listing_stream_version`,
        [
          data.listingId,
          data.accountId,
          data.inventoryItemId,
          data.catalogItemId,
          data.productId,
          data.itemLanguageCode ?? null,
          data.itemTitle,
          data.itemSubtitle,
          JSON.stringify(Array.isArray(data.selectedOptions) ? data.selectedOptions : []),
          data.productSummary,
          data.productMeasureSnapshot && typeof data.productMeasureSnapshot === "object"
            ? JSON.stringify(data.productMeasureSnapshot)
            : null,
          data.gradedCard === null || typeof data.gradedCard !== "object" ? null : JSON.stringify(data.gradedCard),
          data.storageLocationName,
          data.shipFromCode,
          JSON.stringify(data.shipFromAddress),
          data.priceAmount,
          typeof data.priceCurrencyCode === "string" ? data.priceCurrencyCode : null,
          event.streamVersion,
          data.marketplaceSalesFeeUnitAmount,
          data.sellerNetUnitAmount,
          data.shippingAllowancePercentageBps ?? 500,
          data.termsScheduleId,
          data.termsAgreementId,
          data.termsResolvedAt,
          data.feeQuoteFingerprint ?? null,
          JSON.stringify(Array.isArray(data.feeLocks) ? data.feeLocks : []),
          data.quantityCap,
          data.purchaseLimits?.maxUnitsPerOrder ?? null,
          data.purchaseLimits?.maxUnitsPerDay ?? null,
          data.purchaseLimits?.maxUnitsPerCustomerAccount ?? null,
          data.evidenceRequirements && typeof data.evidenceRequirements === "object"
            ? JSON.stringify(data.evidenceRequirements)
            : null,
          JSON.stringify(Array.isArray(data.evidence) ? data.evidence : []),
          event.timing.recordedAt,
          data.followsStock === true,
        ],
      );
      await emitListingPatch(db, event, data.listingId);
    },
    ...buildProductMeasurePublicationHandlers(db, measurePublicationCheckpointKey, async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        catalogItemId: string;
        products?: unknown;
      };

      const updated = await projectionDb.query<{ listing_id: string }>(
        `WITH resolved_products AS (
           SELECT measure
           FROM jsonb_array_elements($2::jsonb) AS product(measure)
         )
         UPDATE marketplace_listing_pages AS listing
         SET product_measure_snapshot = (
               SELECT measure
               FROM resolved_products
               WHERE measure->>'productId' = listing.product_id
               LIMIT 1
             ),
             updated_at = $3
         WHERE listing.catalog_catalog_item_id = $1
         RETURNING listing.listing_id`,
        [
          data.catalogItemId,
          JSON.stringify(Array.isArray(data.products) ? data.products : []),
          event.timing.recordedAt,
        ],
      );

      for (const row of updated.rows) {
        await emitListingPatch(projectionDb, event, row.listing_id);
      }
    }),
    "marketplace.listing.photos-added": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const { evidence } = event.data as { evidence: unknown };

      const result = await db.query(
        `UPDATE marketplace_listing_pages
         SET evidence = $2,
             updated_at = $3
         WHERE listing_id = $1`,
        [listingId, JSON.stringify(Array.isArray(evidence) ? evidence : []), event.timing.recordedAt],
      );
      assertUpdatedListingRow(result, event.type, listingId);
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.photo-classified": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const data = event.data as {
        photoId: string;
        slotId: string | null;
        viewKind: string | null;
        altText: string | null;
        capturedAt: string | null;
      };
      await transformListingPhotos(db, event, listingId, (photos) =>
        photos.map((photo) =>
          photo.photoId === data.photoId
            ? {
                ...photo,
                slotId: data.slotId,
                viewKind: data.viewKind,
                altText: data.altText,
                capturedAt: data.capturedAt,
              }
            : photo,
        ),
      );
    },
    "marketplace.listing.photo-replaced": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const data = event.data as {
        replacedPhotoId: string;
        photo: Record<string, unknown>;
      };
      await transformListingPhotos(db, event, listingId, (photos) => [
        ...photos.map((photo) => (photo.photoId === data.replacedPhotoId ? { ...photo, status: "replaced" } : photo)),
        data.photo,
      ]);
    },
    "marketplace.listing.photo-removed": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const data = event.data as { photoId: string };
      await transformListingPhotos(db, event, listingId, (photos) =>
        photos.map((photo) => (photo.photoId === data.photoId ? { ...photo, status: "removed" } : photo)),
      );
    },
    "marketplace.listing.photos-reordered": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const data = event.data as { orderedPhotoIds: string[] };
      const orderIndex = new Map(data.orderedPhotoIds.map((id, index) => [id, index]));
      await transformListingPhotos(db, event, listingId, (photos) =>
        photos.map((photo) =>
          orderIndex.has(String(photo.photoId))
            ? { ...photo, sortOrder: orderIndex.get(String(photo.photoId)) }
            : photo,
        ),
      );
    },
    "marketplace.listing.evidence-requirements-refreshed": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const { evidenceRequirements } = event.data as { evidenceRequirements: unknown };
      const result = await db.query(
        `UPDATE marketplace_listing_pages
         SET evidence_requirements = $2,
             updated_at = $3
         WHERE listing_id = $1`,
        [listingId, JSON.stringify(evidenceRequirements), event.timing.recordedAt],
      );
      assertUpdatedListingRow(result, event.type, listingId);
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.price-updated": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const {
        priceAmount,
        priceCurrencyCode,
        marketplaceSalesFeeUnitAmount,
        sellerNetUnitAmount,
        shippingAllowancePercentageBps,
        termsScheduleId,
        termsAgreementId,
        termsResolvedAt,
        feeQuoteFingerprint,
        feeLocks,
      } = event.data as {
        priceAmount: string;
        priceCurrencyCode?: string | null;
        marketplaceSalesFeeUnitAmount: string;
        sellerNetUnitAmount: string;
        shippingAllowancePercentageBps?: number;
        termsScheduleId: string | null;
        termsAgreementId: string | null;
        termsResolvedAt: string | null;
        feeQuoteFingerprint: string;
        feeLocks: unknown;
      };

      const result = await db.query(
        `UPDATE marketplace_listing_pages
         SET price_amount = $2,
             price_currency_code = $3,
             listing_stream_version = $4,
             marketplace_sales_fee_unit_amount = $5,
             seller_net_unit_amount = $6,
             shipping_allowance_percentage_bps = $7,
             terms_schedule_id = $8,
             terms_agreement_id = $9,
             terms_resolved_at = $10,
             fee_quote_fingerprint = $11,
             fee_locks = $12,
             updated_at = $13
         WHERE listing_id = $1
           AND (listing_stream_version IS NULL OR listing_stream_version < $4)`,
        [
          listingId,
          priceAmount,
          typeof priceCurrencyCode === "string" ? priceCurrencyCode : null,
          event.streamVersion,
          marketplaceSalesFeeUnitAmount,
          sellerNetUnitAmount,
          shippingAllowancePercentageBps ?? 500,
          termsScheduleId,
          termsAgreementId,
          termsResolvedAt,
          feeQuoteFingerprint,
          JSON.stringify(Array.isArray(feeLocks) ? feeLocks : []),
          event.timing.recordedAt,
        ],
      );
      if ((result.rowCount ?? 0) === 0) {
        const existing = await loadRealtimeListing(db, listingId);
        if (!existing) {
          throw new Error(`Cannot project ${event.type} for missing marketplace listing ${listingId}.`);
        }
        return;
      }
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.quantity-cap-updated": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const {
        quantityCap,
        followsStock,
        purchaseLimits,
        marketplaceSalesFeeUnitAmount,
        sellerNetUnitAmount,
        shippingAllowancePercentageBps,
        termsScheduleId,
        termsAgreementId,
        termsResolvedAt,
        feeQuoteFingerprint,
        feeLocks,
      } = event.data as {
        quantityCap: number;
        followsStock?: boolean;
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
        feeQuoteFingerprint: string;
        feeLocks: unknown;
      };
      const hasPurchaseLimits = purchaseLimits !== undefined;

      const result = await db.query(
        `UPDATE marketplace_listing_pages
         SET quantity_cap = $2,
             marketplace_sales_fee_unit_amount = $3,
             seller_net_unit_amount = $4,
             shipping_allowance_percentage_bps = $5,
             terms_schedule_id = $6,
             terms_agreement_id = $7,
             terms_resolved_at = $8,
             fee_quote_fingerprint = $9,
              fee_locks = $10,
              max_units_per_order = CASE WHEN $11 THEN $12 ELSE max_units_per_order END,
              max_units_per_day = CASE WHEN $11 THEN $13 ELSE max_units_per_day END,
              max_units_per_customer_account = CASE WHEN $11 THEN $14 ELSE max_units_per_customer_account END,
              updated_at = $15,
              follows_stock = COALESCE($16::boolean, follows_stock)
         WHERE listing_id = $1`,
        [
          listingId,
          quantityCap,
          marketplaceSalesFeeUnitAmount,
          sellerNetUnitAmount,
          shippingAllowancePercentageBps ?? 500,
          termsScheduleId,
          termsAgreementId,
          termsResolvedAt,
          feeQuoteFingerprint,
          JSON.stringify(Array.isArray(feeLocks) ? feeLocks : []),
          hasPurchaseLimits,
          purchaseLimits?.maxUnitsPerOrder ?? null,
          purchaseLimits?.maxUnitsPerDay ?? null,
          purchaseLimits?.maxUnitsPerCustomerAccount ?? null,
          event.timing.recordedAt,
          followsStock ?? null,
        ],
      );
      assertUpdatedListingRow(result, event.type, listingId);
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.purchase-limits-updated": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const { purchaseLimits } = event.data as {
        purchaseLimits: {
          maxUnitsPerOrder: number | null;
          maxUnitsPerDay: number | null;
          maxUnitsPerCustomerAccount: number | null;
        };
      };

      const result = await db.query(
        `UPDATE marketplace_listing_pages
         SET max_units_per_order = $2,
             max_units_per_day = $3,
             max_units_per_customer_account = $4,
             updated_at = $5
         WHERE listing_id = $1`,
        [
          listingId,
          purchaseLimits.maxUnitsPerOrder,
          purchaseLimits.maxUnitsPerDay,
          purchaseLimits.maxUnitsPerCustomerAccount,
          event.timing.recordedAt,
        ],
      );
      assertUpdatedListingRow(result, event.type, listingId);
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.certification-number-set": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");
      const result = await db.query(
        `UPDATE marketplace_listing_pages
         SET graded_card = jsonb_set(graded_card, '{certificationNumber}', to_jsonb($2::text)),
             updated_at = $3
         WHERE listing_id = $1`,
        [listingId, event.data.certificationNumber, event.timing.recordedAt],
      );
      assertUpdatedListingRow(result, event.type, listingId);
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.published": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");

      const result = await db.query(
        `UPDATE marketplace_listing_pages
         SET status = 'active',
              pause_reason = NULL,
              inventory_capacity_recovery_block = NULL,
              updated_at = $2
         WHERE listing_id = $1`,
        [listingId, event.timing.recordedAt],
      );
      assertUpdatedListingRow(result, event.type, listingId);
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.listing.paused": pauseListing,
    "marketplace.listing.auto-unlisted": pauseListing,
    "marketplace.listing.operator-unlisted": pauseListing,
    "marketplace.listing.withdrawn": async (event) => {
      const listingId = event.streamId.replace("marketplace.listing-", "");

      const result = await db.query(
        `UPDATE marketplace_listing_pages
         SET status = 'withdrawn',
             pause_reason = NULL,
             inventory_capacity_recovery_block = NULL,
             updated_at = $2
         WHERE listing_id = $1`,
        [listingId, event.timing.recordedAt],
      );
      assertUpdatedListingRow(result, event.type, listingId);
      await emitListingPatch(db, event, listingId);
    },
    "marketplace.seller-listing-availability.disabled": async (event) => {
      const data = event.data as {
        accountId: string;
        reasonCategory: string | null;
        availableAgainOn: string | null;
        // Additive: absent on events recorded before the authoritative
        // resume instant existed. Those rows project `available_again_at`
        // as NULL, matching the replay-safe legacy ruling.
        availableAgainAt?: string | null;
        disabledAt: string;
        preserveOtherSide?: true;
      };

      const keepOffersWindow = "$7 AND availability.away_window_scope IN ('offers', 'both')";
      await db.query(
        `INSERT INTO marketplace_seller_listing_availability_pages AS availability (
           account_id,
           status,
           disabled_reason_category,
           available_again_on,
           available_again_at,
           disabled_at,
           enabled_at,
           away_window_starts_at,
           away_window_ends_at,
           away_window_reason_category,
           updated_at
         ) VALUES ($1, 'unavailable', $2, $3, $4, $5, NULL, NULL, NULL, NULL, $6)
         ON CONFLICT (account_id) DO UPDATE SET
           status = EXCLUDED.status,
           disabled_reason_category = EXCLUDED.disabled_reason_category,
           available_again_on = EXCLUDED.available_again_on,
           available_again_at = EXCLUDED.available_again_at,
           disabled_at = EXCLUDED.disabled_at,
           enabled_at = EXCLUDED.enabled_at,
           away_window_starts_at = CASE WHEN ${keepOffersWindow} THEN availability.away_window_starts_at END,
           away_window_ends_at = CASE WHEN ${keepOffersWindow} THEN availability.away_window_ends_at END,
           away_window_reason_category = CASE WHEN ${keepOffersWindow} THEN availability.away_window_reason_category END,
           away_window_scope = CASE WHEN ${keepOffersWindow} THEN 'offers' ELSE 'listings' END,
           updated_at = EXCLUDED.updated_at`,
        [
          data.accountId,
          data.reasonCategory,
          data.availableAgainOn,
          data.availableAgainAt ?? null,
          data.disabledAt,
          event.timing.recordedAt,
          data.preserveOtherSide === true,
        ],
      );
    },
    "marketplace.seller-listing-availability.enabled": async (event) => {
      const data = event.data as {
        accountId: string;
        enabledAt: string;
      };

      await db.query(
        `INSERT INTO marketplace_seller_listing_availability_pages (
           account_id,
           status,
           disabled_reason_category,
           available_again_on,
           available_again_at,
           disabled_at,
           enabled_at,
           updated_at
         ) VALUES ($1, 'available', NULL, NULL, NULL, NULL, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           status = EXCLUDED.status,
           disabled_reason_category = EXCLUDED.disabled_reason_category,
           available_again_on = EXCLUDED.available_again_on,
           available_again_at = EXCLUDED.available_again_at,
           enabled_at = EXCLUDED.enabled_at,
           updated_at = EXCLUDED.updated_at`,
        [data.accountId, data.enabledAt, event.timing.recordedAt],
      );
    },
    "marketplace.seller-order-capacity.set": async (event) => {
      const data = event.data as {
        accountId: string;
        maxOpenOrders: number;
      };

      await db.query(
        `INSERT INTO marketplace_seller_order_capacity_pages (
           account_id,
           max_open_orders,
           updated_at
         ) VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           max_open_orders = EXCLUDED.max_open_orders,
           updated_at = EXCLUDED.updated_at`,
        [data.accountId, data.maxOpenOrders, event.timing.recordedAt],
      );
    },
    "marketplace.seller-listing-availability.offers-disabled": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const { accountId, reasonCategory, availableAgainAt } =
        event.data as ChaseSetsEventPayloads["marketplace.seller-listing-availability.offers-disabled"];
      const flipped = await projectionDb.query(
        `WITH previous AS (
           SELECT availability.offers_status
           FROM marketplace_seller_listing_availability_pages AS availability WHERE account_id = $1
         ), updated AS (
         INSERT INTO marketplace_seller_listing_availability_pages AS availability
           (account_id, offers_status, offers_reason_category, offers_available_again_at, updated_at, offers_stream_version)
         VALUES ($1, 'unavailable', $2, $3, $4, $5)
         ON CONFLICT (account_id) DO UPDATE SET
           offers_status = EXCLUDED.offers_status,
           offers_reason_category = EXCLUDED.offers_reason_category,
           offers_available_again_at = EXCLUDED.offers_available_again_at,
           offers_stream_version = EXCLUDED.offers_stream_version,
           away_window_starts_at = NULL,
           away_window_ends_at = NULL,
           away_window_reason_category = NULL,
           away_window_scope = DEFAULT,
           updated_at = EXCLUDED.updated_at
         WHERE availability.offers_stream_version < EXCLUDED.offers_stream_version
         RETURNING account_id
         ) SELECT account_id FROM updated
           WHERE COALESCE((SELECT previous.offers_status FROM previous), 'available') <> 'unavailable'`,
        [accountId, reasonCategory, availableAgainAt, event.timing.recordedAt, event.streamVersion],
      );
      if (flipped.rows.length > 0) {
        await emitBuyerAccountOfferMatchPatches(projectionDb, event, accountId, "-away");
      }
    },
    "marketplace.seller-listing-availability.offers-enabled": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const { accountId } =
        event.data as ChaseSetsEventPayloads["marketplace.seller-listing-availability.offers-enabled"];
      const flipped = await projectionDb.query(
        `WITH previous AS (
           SELECT availability.offers_status
           FROM marketplace_seller_listing_availability_pages AS availability WHERE account_id = $1
         ), updated AS (
         INSERT INTO marketplace_seller_listing_availability_pages AS availability (account_id, updated_at, offers_stream_version)
         VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           offers_status = DEFAULT,
           offers_reason_category = NULL,
           offers_available_again_at = NULL,
           offers_stream_version = EXCLUDED.offers_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE availability.offers_stream_version < EXCLUDED.offers_stream_version
         RETURNING account_id
         ) SELECT account_id FROM updated WHERE (SELECT previous.offers_status FROM previous) = 'unavailable'`,
        [accountId, event.timing.recordedAt, event.streamVersion],
      );
      if (flipped.rows.length > 0) {
        await emitBuyerAccountOfferMatchPatches(projectionDb, event, accountId, "-away");
      }
    },
    "marketplace.seller-order-capacity.cleared": async (event) => {
      const data = event.data as {
        accountId: string;
      };

      await db.query(
        `INSERT INTO marketplace_seller_order_capacity_pages (
           account_id,
           max_open_orders,
           updated_at
         ) VALUES ($1, NULL, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           max_open_orders = EXCLUDED.max_open_orders,
           updated_at = EXCLUDED.updated_at`,
        [data.accountId, event.timing.recordedAt],
      );
    },
    "marketplace.seller-listing-availability.away-window-scheduled": async (event) => {
      const data = event.data as {
        accountId: string;
        startsAt: string;
        endsAt: string | null;
        reasonCategory: string;
        scope?: string;
      };

      await db.query(
        `INSERT INTO marketplace_seller_listing_availability_pages (
           account_id,
           away_window_starts_at,
           away_window_ends_at,
           away_window_reason_category,
           away_window_scope,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id) DO UPDATE SET
           away_window_starts_at = EXCLUDED.away_window_starts_at,
           away_window_ends_at = EXCLUDED.away_window_ends_at,
           away_window_reason_category = EXCLUDED.away_window_reason_category,
           away_window_scope = EXCLUDED.away_window_scope,
           updated_at = EXCLUDED.updated_at`,
        [
          data.accountId,
          data.startsAt,
          data.endsAt,
          data.reasonCategory,
          data.scope ?? "listings",
          event.timing.recordedAt,
        ],
      );
    },
    "marketplace.seller-listing-availability.away-window-cancelled": async (event) => {
      const data = event.data as {
        accountId: string;
        cancelledAt: string;
      };

      await db.query(
        `INSERT INTO marketplace_seller_listing_availability_pages (
           account_id,
           away_window_starts_at,
           away_window_ends_at,
           away_window_reason_category,
           updated_at
         ) VALUES ($1, NULL, NULL, NULL, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           away_window_starts_at = EXCLUDED.away_window_starts_at,
           away_window_ends_at = EXCLUDED.away_window_ends_at,
           away_window_reason_category = EXCLUDED.away_window_reason_category,
           away_window_scope = DEFAULT,
           updated_at = EXCLUDED.updated_at`,
        [data.accountId, event.timing.recordedAt],
      );
    },
  };
}
