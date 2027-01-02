import { extractIdFromStreamId } from "@chase-sets/event-core";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { coerceLocalizedTextMap, resolveLocalizedTextMap, type LocalizedTextMap } from "@chase-sets/localization";
import { productGrading } from "../../../repricing-policies/domain/item-grading";
import { createPricingCatalogItemSlug } from "./slugs";

type CatalogItemDisplayIdentityResolvedEventData = Readonly<{
  catalogItemId: string;
  languageCode?: string;
  title: string;
  subtitle?: string | null;
}>;

type ReferenceRecordProjectionData = Readonly<{
  referenceRecordId?: string;
  typeKey: string;
  name: string | LocalizedTextMap;
  relationships: unknown;
}>;

type ReferenceRecordProjectionEvent = Readonly<{
  streamId: string;
  streamVersion: number;
  timing: { recordedAt: string };
  data: ReferenceRecordProjectionData;
}>;

type ReferenceValue = Readonly<{ referenceId?: unknown; reference_record_id?: unknown }>;

function referenceIdFromValue(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const candidate = value as ReferenceValue;
  const referenceId = candidate.referenceId ?? candidate.reference_record_id;
  return typeof referenceId === "string" && referenceId.length > 0 ? referenceId : null;
}

// Runs for every field value of a card, so it reads that card's references only.
async function refreshItemProductLine(db: PgQueryable, recordedAt: string, catalogItemId: string): Promise<void> {
  await db.query(
    `WITH RECURSIVE reference_frontier AS (
       SELECT input.reference_id,
              0 AS depth,
              ARRAY[input.reference_id]::text[] AS path
       FROM pricing_catalog_reference_inputs AS input
       WHERE input.catalog_item_id = $1 AND input.reference_id IS NOT NULL
       UNION ALL
       SELECT relationship.value->>'referenceId',
              frontier.depth + 1,
              array_append(frontier.path, relationship.value->>'referenceId')
       FROM reference_frontier AS frontier
       JOIN pricing_catalog_reference_records AS record
         ON record.reference_id = frontier.reference_id
       CROSS JOIN LATERAL jsonb_array_elements(record.relationships) AS relationship(value)
       WHERE relationship.value->>'relationshipType' = 'part-of'
         AND relationship.value->>'referenceId' IS NOT NULL
         AND NOT (relationship.value->>'referenceId' = ANY(frontier.path))
     ), resolved AS (
       SELECT frontier.reference_id, record.name
       FROM reference_frontier AS frontier
       JOIN pricing_catalog_reference_records AS record ON record.reference_id = frontier.reference_id
       WHERE record.type_key = 'product-line'
       ORDER BY frontier.depth ASC, frontier.reference_id ASC
       LIMIT 1
     )
     UPDATE pricing_catalog_item_inputs AS item
     SET product_line_reference_id = resolved.reference_id,
         product_line_name = resolved.name,
         product_line_version = COALESCE(item.product_line_version, 0) + 1,
         updated_at = $2
     FROM (SELECT 1) AS card LEFT JOIN resolved ON true
     WHERE item.catalog_item_id = $1
       AND (item.product_line_reference_id, item.product_line_name)
           IS DISTINCT FROM (resolved.reference_id, resolved.name)`,
    [catalogItemId, recordedAt],
  );
}

// Every item that reaches the reference record.
async function refreshProductLineInputs(db: PgQueryable, recordedAt: string, referenceId: string): Promise<void> {
  await db.query(
    `WITH RECURSIVE descendants(reference_id) AS (
       SELECT $1::text
       UNION
       SELECT record.reference_id
       FROM pricing_catalog_reference_records AS record
       CROSS JOIN LATERAL jsonb_array_elements(record.relationships) AS relationship(value)
       JOIN descendants ON relationship.value->>'relationshipType' = 'part-of'
                        AND relationship.value->>'referenceId' = descendants.reference_id
     ), affected AS (
       SELECT DISTINCT input.catalog_item_id
       FROM pricing_catalog_reference_inputs AS input
       JOIN descendants ON descendants.reference_id = input.reference_id
     ), reference_frontier AS (
       SELECT input.catalog_item_id,
              input.reference_id,
              0 AS depth,
              ARRAY[input.reference_id]::text[] AS path
       FROM pricing_catalog_reference_inputs AS input
       JOIN affected ON affected.catalog_item_id = input.catalog_item_id
       WHERE input.reference_id IS NOT NULL
       UNION ALL
       SELECT frontier.catalog_item_id,
              relationship.value->>'referenceId',
              frontier.depth + 1,
              array_append(frontier.path, relationship.value->>'referenceId')
       FROM reference_frontier AS frontier
       JOIN pricing_catalog_reference_records AS record
         ON record.reference_id = frontier.reference_id
       CROSS JOIN LATERAL jsonb_array_elements(record.relationships) AS relationship(value)
       WHERE relationship.value->>'relationshipType' = 'part-of'
         AND relationship.value->>'referenceId' IS NOT NULL
         AND NOT (relationship.value->>'referenceId' = ANY(frontier.path))
     ), resolved AS (
       SELECT DISTINCT ON (frontier.catalog_item_id)
              frontier.catalog_item_id, frontier.reference_id, record.name
       FROM reference_frontier AS frontier
       JOIN pricing_catalog_reference_records AS record ON record.reference_id = frontier.reference_id
       WHERE record.type_key = 'product-line'
       ORDER BY frontier.catalog_item_id, frontier.depth ASC, frontier.reference_id ASC
     )
     UPDATE pricing_catalog_item_inputs AS item
     SET product_line_reference_id = resolved.reference_id,
         product_line_name = resolved.name,
         product_line_version = COALESCE(item.product_line_version, 0) + 1,
         updated_at = $2
     FROM affected LEFT JOIN resolved ON resolved.catalog_item_id = affected.catalog_item_id
     WHERE item.catalog_item_id = affected.catalog_item_id
       AND (item.product_line_reference_id, item.product_line_name)
           IS DISTINCT FROM (resolved.reference_id, resolved.name)`,
    [referenceId, recordedAt],
  );
}

async function upsertReferenceRecord(db: PgQueryable, event: ReferenceRecordProjectionEvent): Promise<void> {
  const data = event.data;
  const referenceId = data.referenceRecordId ?? extractIdFromStreamId(event.streamId, "catalog.reference-record-");
  await db.query(
    `INSERT INTO pricing_catalog_reference_records
       (reference_id, type_key, name, relationships, status, updated_at, last_stream_version)
     VALUES ($1, $2, $3, $4, 'draft', $5, $6)
     ON CONFLICT (reference_id) DO UPDATE
       SET type_key = EXCLUDED.type_key,
           name = EXCLUDED.name,
           relationships = EXCLUDED.relationships,
           updated_at = EXCLUDED.updated_at,
           last_stream_version = EXCLUDED.last_stream_version
       WHERE pricing_catalog_reference_records.last_stream_version < EXCLUDED.last_stream_version`,
    [
      referenceId,
      data.typeKey,
      resolveLocalizedTextMap(coerceLocalizedTextMap(data.name)),
      JSON.stringify(Array.isArray(data.relationships) ? data.relationships : []),
      event.timing.recordedAt,
      event.streamVersion,
    ],
  );
  await refreshProductLineInputs(db, event.timing.recordedAt, referenceId);
}

export function buildPricingCatalogInputProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const referenceStatus =
    (status: string): ProjectorHandlerMap[string] =>
    async (event) => {
      const referenceId = extractIdFromStreamId(event.streamId, "catalog.reference-record-");
      await db.query(
        `UPDATE pricing_catalog_reference_records SET status = $2, updated_at = $3, last_stream_version = $4
         WHERE reference_id = $1 AND last_stream_version < $4`,
        [referenceId, status, event.timing.recordedAt, event.streamVersion],
      );
      await refreshProductLineInputs(db, event.timing.recordedAt, referenceId);
    };
  const setReferenceInput = async (
    catalogItemId: string,
    fieldId: string,
    referenceId: string | null,
    recordedAt: string,
    streamVersion: number,
  ): Promise<void> => {
    // Retain null tombstones so an older set cannot resurrect a cleared field.
    await db.query(
      `INSERT INTO pricing_catalog_reference_inputs
         (catalog_item_id, field_id, reference_id, updated_at, last_stream_version)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (catalog_item_id, field_id) DO UPDATE
         SET reference_id = EXCLUDED.reference_id,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_catalog_reference_inputs.last_stream_version < EXCLUDED.last_stream_version`,
      [catalogItemId, fieldId, referenceId, recordedAt, streamVersion],
    );
    await refreshItemProductLine(db, recordedAt, catalogItemId);
  };
  const categoryStatus =
    (status: string): ProjectorHandlerMap[string] =>
    async (event) => {
      await db.query(
        `UPDATE pricing_catalog_category_inputs SET status = $2, updated_at = $3, last_stream_version = $4
       WHERE category_id = $1 AND last_stream_version < $4`,
        [
          extractIdFromStreamId(event.streamId, "catalog.category-"),
          status,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    };
  return {
    "catalog.category.created": async (event) => {
      const data = event.data as { categoryId: string; name: string | LocalizedTextMap };
      await db.query(
        `INSERT INTO pricing_catalog_category_inputs (category_id, name, status, updated_at, last_stream_version)
         VALUES ($1, $2, 'draft', $3, $4) ON CONFLICT (category_id) DO NOTHING`,
        [
          data.categoryId,
          resolveLocalizedTextMap(coerceLocalizedTextMap(data.name)),
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "catalog.category.revised": async (event) => {
      const data = event.data as { name: string | LocalizedTextMap };
      await db.query(
        `UPDATE pricing_catalog_category_inputs SET name = $2, updated_at = $3, last_stream_version = $4
         WHERE category_id = $1 AND last_stream_version < $4`,
        [
          extractIdFromStreamId(event.streamId, "catalog.category-"),
          resolveLocalizedTextMap(coerceLocalizedTextMap(data.name)),
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "catalog.category.published": categoryStatus("active"),
    "catalog.category.deprecated": categoryStatus("deprecated"),
    "catalog.category.archived": categoryStatus("archived"),
    "catalog.catalog-item.created": async (event) => {
      const data = event.data as {
        itemId: string;
        languageCode?: string;
        title: string | LocalizedTextMap;
        subtitle?: string | LocalizedTextMap | null;
      };
      const titleText = resolveLocalizedTextMap(coerceLocalizedTextMap(data.title));
      const subtitleText =
        data.subtitle === null || data.subtitle === undefined
          ? null
          : resolveLocalizedTextMap(coerceLocalizedTextMap(data.subtitle)) || null;
      const slug = createPricingCatalogItemSlug([titleText, subtitleText], data.itemId);

      await db.query(
        `INSERT INTO pricing_catalog_item_inputs (
           catalog_item_id,
           language_code,
           title,
           subtitle,
           status,
           slug,
           updated_at
         ) VALUES ($1, $2, $3, $4, 'draft', $5, $6)
         ON CONFLICT (catalog_item_id) DO UPDATE
         SET language_code = EXCLUDED.language_code,
             title = EXCLUDED.title,
             subtitle = EXCLUDED.subtitle,
             slug = EXCLUDED.slug,
             updated_at = EXCLUDED.updated_at`,
        [data.itemId, data.languageCode ?? "en", titleText, subtitleText, slug, event.timing.recordedAt],
      );
    },
    "catalog.catalog-item.field-value-set": async (event) => {
      const catalogItemId = extractIdFromStreamId(event.streamId, "catalog.item-");
      const data = event.data as { fieldId: string; value: unknown };
      await setReferenceInput(
        catalogItemId,
        data.fieldId,
        referenceIdFromValue(data.value),
        event.timing.recordedAt,
        event.streamVersion,
      );
    },
    "catalog.catalog-item.field-value-cleared": async (event) => {
      const catalogItemId = extractIdFromStreamId(event.streamId, "catalog.item-");
      const data = event.data as { fieldId: string };
      await setReferenceInput(catalogItemId, data.fieldId, null, event.timing.recordedAt, event.streamVersion);
    },
    "catalog.catalog-item.display-identity-resolved": async (event) => {
      const data = event.data as CatalogItemDisplayIdentityResolvedEventData;
      const subtitleText = data.subtitle?.trim() || null;
      const slug = createPricingCatalogItemSlug([data.title, subtitleText], data.catalogItemId);

      await db.query(
        `UPDATE pricing_catalog_item_inputs
         SET language_code = $2,
             title = $3,
             subtitle = $4,
             slug = $5,
             updated_at = $6
         WHERE catalog_item_id = $1`,
        [data.catalogItemId, data.languageCode ?? "en", data.title, subtitleText, slug, event.timing.recordedAt],
      );
    },
    "catalog.catalog-item.published": async (event) => {
      await db.query(
        `UPDATE pricing_catalog_item_inputs
         SET status = 'active',
             updated_at = $2
         WHERE catalog_item_id = $1`,
        [extractIdFromStreamId(event.streamId, "catalog.item-"), event.timing.recordedAt],
      );
    },
    "catalog.catalog-item.retired": async (event) => {
      await db.query(
        `UPDATE pricing_catalog_item_inputs
         SET status = 'archived',
             updated_at = $2
         WHERE catalog_item_id = $1`,
        [extractIdFromStreamId(event.streamId, "catalog.item-"), event.timing.recordedAt],
      );
    },
    "catalog.catalog-item.archived": async (event) => {
      await db.query(
        `UPDATE pricing_catalog_item_inputs
         SET status = 'archived',
             updated_at = $2
         WHERE catalog_item_id = $1`,
        [extractIdFromStreamId(event.streamId, "catalog.item-"), event.timing.recordedAt],
      );
    },
    // Category membership is Pricing's only cross-context signal for repricing-policy catalog-filter
    // scope resolution: RepricingPolicy's `catalog-filter` scope matches on these ids -- Catalog's
    // category hierarchy covers both "game" and finer-grained category filtering, so no separate
    // "game" field is projected. Categories are a set, so upsert/remove by array membership.
    "catalog.catalog-item.category-assigned": async (event) => {
      const data = event.data as { categoryId: string };
      await db.query(
        `UPDATE pricing_catalog_item_inputs
         SET category_ids = ARRAY(SELECT DISTINCT unnest(category_ids || ARRAY[$2::text])),
             updated_at = $3
         WHERE catalog_item_id = $1`,
        [extractIdFromStreamId(event.streamId, "catalog.item-"), data.categoryId, event.timing.recordedAt],
      );
    },
    "catalog.catalog-item.category-removed": async (event) => {
      const data = event.data as { categoryId: string };
      await db.query(
        `UPDATE pricing_catalog_item_inputs
         SET category_ids = array_remove(category_ids, $2::text),
             updated_at = $3
         WHERE catalog_item_id = $1`,
        [extractIdFromStreamId(event.streamId, "catalog.item-"), data.categoryId, event.timing.recordedAt],
      );
    },
    "catalog.reference-record.created": async (event) => {
      await upsertReferenceRecord(db, event as unknown as ReferenceRecordProjectionEvent);
    },
    "catalog.reference-record.revised": async (event) => {
      await upsertReferenceRecord(db, event as unknown as ReferenceRecordProjectionEvent);
    },
    "catalog.reference-record.published": referenceStatus("active"),
    "catalog.reference-record.deprecated": referenceStatus("deprecated"),
    "catalog.reference-record.archived": referenceStatus("archived"),
  };
}

async function markPricingInventoryHoldTerminal(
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
    `UPDATE pricing_inventory_hold_inputs
     SET status = $2,
         released_at = $3,
         updated_at = $4,
         last_stream_version = $5
     WHERE hold_id = $1
       AND last_stream_version < $5`,
    [params.holdId, params.status, params.releasedAt, params.recordedAt, params.streamVersion],
  );
}

export function buildPricingInventoryInputProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    ...defineProjectorHandlers<Pick<ChaseSetsEventPayloads, "inventory.item.created">>({
      "inventory.item.created": async (event) => {
        const { data } = event;

        await db.query(
          `INSERT INTO pricing_inventory_item_inputs (
           item_id,
           seller_account_id,
           catalog_catalog_item_id,
           product_id,
           total_quantity,
           acquisition_cost_amount,
           acquisition_cost_currency_code,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (item_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             total_quantity = EXCLUDED.total_quantity,
             acquisition_cost_amount = EXCLUDED.acquisition_cost_amount,
             acquisition_cost_currency_code = EXCLUDED.acquisition_cost_currency_code,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_inventory_item_inputs.last_stream_version < EXCLUDED.last_stream_version`,
          [
            data.itemId,
            data.accountId,
            data.catalogItemId,
            data.productId,
            data.totalQuantity,
            data.acquisitionCostAmount ?? null,
            data.acquisitionCostCurrencyCode ?? null,
            event.timing.recordedAt,
            event.streamVersion,
          ],
        );
      },
    }),
    "inventory.item.adjusted": async (event) => {
      const data = event.data as {
        itemId: string;
        quantityDelta: number;
      };

      await db.query(
        `UPDATE pricing_inventory_item_inputs
         SET total_quantity = GREATEST(total_quantity + $2, 0),
             updated_at = $3,
             last_stream_version = $4
         WHERE item_id = $1
           AND last_stream_version < $4`,
        [data.itemId, data.quantityDelta, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.hold.placed": async (event) => {
      const data = event.data as {
        holdId: string;
        accountId: string;
        itemId: string;
        quantity: number;
      };

      await db.query(
        `INSERT INTO pricing_inventory_hold_inputs (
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
         WHERE pricing_inventory_hold_inputs.last_stream_version < EXCLUDED.last_stream_version`,
        [data.holdId, data.itemId, data.accountId, data.quantity, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.hold.converted": async (event) => {
      const data = event.data as {
        holdId: string;
      };

      await db.query(
        `UPDATE pricing_inventory_hold_inputs
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3`,
        [data.holdId, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.hold.extended": async (event) => {
      const data = event.data as {
        holdId: string;
      };

      await db.query(
        `UPDATE pricing_inventory_hold_inputs
         SET updated_at = $2,
             last_stream_version = $3
         WHERE hold_id = $1
           AND last_stream_version < $3`,
        [data.holdId, event.timing.recordedAt, event.streamVersion],
      );
    },
    "inventory.hold.released": async (event) => {
      const data = event.data as {
        holdId: string;
        releasedAt: string;
      };

      await markPricingInventoryHoldTerminal(db, {
        holdId: data.holdId,
        status: "released",
        releasedAt: data.releasedAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      });
    },
    "inventory.hold.expired": async (event) => {
      const data = event.data as {
        holdId: string;
        expiredAt: string;
      };

      await markPricingInventoryHoldTerminal(db, {
        holdId: data.holdId,
        status: "expired",
        releasedAt: data.expiredAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      });
    },
    ...defineProjectorHandlers<Pick<ChaseSetsEventPayloads, "inventory.hold.consumed">>({
      "inventory.hold.consumed": async (event) => {
        const { data } = event;

        await markPricingInventoryHoldTerminal(db, {
          holdId: data.holdId,
          status: "consumed",
          releasedAt: data.consumedAt,
          recordedAt: event.timing.recordedAt,
          streamVersion: event.streamVersion,
        });
      },
    }),
  };
}

export function buildPricingMarketplaceInputProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  // Open-Offer inputs read `status = 'submitted'`; buyer Pause/Withdraw drop out and Resume restores.
  const projectBuyerOfferStatus =
    (status: "submitted" | "paused" | "withdrawn"): ProjectorHandlerMap[string] =>
    async (event) => {
      await db.query(
        `UPDATE pricing_buyer_offer_inputs
         SET status = $2,
             last_stream_version = $3,
             updated_at = $4
         WHERE offer_id = $1
           AND last_stream_version < $3`,
        [(event.data as { offerId: string }).offerId, status, event.streamVersion, event.timing.recordedAt],
      );
    };

  // A listing removed after reports or by an operator is off sale without a pause reason, as in Marketplace.
  const projectListingOffSale: ProjectorHandlerMap[string] = async (event) => {
    const reason =
      event.type === "marketplace.listing.paused" ? ((event.data as { reason?: string }).reason ?? "seller") : null;
    await db.query(
      `UPDATE pricing_market_listing_inputs
         SET status = 'paused',
             pause_reason = $4,
             updated_at = $2,
             last_stream_version = $3
         WHERE listing_id = $1
           AND last_stream_version < $3`,
      [
        extractIdFromStreamId(event.streamId, "marketplace.listing-"),
        event.timing.recordedAt,
        event.streamVersion,
        reason,
      ],
    );
  };

  return {
    "marketplace.offer.paused": projectBuyerOfferStatus("paused"),
    "marketplace.offer.resumed": projectBuyerOfferStatus("submitted"),
    "marketplace.offer.withdrawn": projectBuyerOfferStatus("withdrawn"),
    "marketplace.listing.created": async (event) => {
      const data = event.data as {
        listingId: string;
        accountId: string;
        inventoryItemId?: string;
        catalogItemId: string;
        productId: string;
        priceAmount: string;
        priceCurrencyCode?: string | null;
        quantityCap: number;
        gradedCard?: unknown | null;
      };

      await db.query(
        `INSERT INTO pricing_market_listing_inputs (
           listing_id,
           seller_account_id,
           inventory_item_id,
           catalog_catalog_item_id,
           product_id,
           price_amount,
           price_currency_code,
           quantity_cap,
           status,
           grading,
           created_at,
           pause_reason,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, NULL, $10, $11)
         ON CONFLICT (listing_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             quantity_cap = EXCLUDED.quantity_cap,
             grading = EXCLUDED.grading,
             created_at = EXCLUDED.created_at,
             pause_reason = NULL,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_market_listing_inputs.last_stream_version < EXCLUDED.last_stream_version`,
        [
          data.listingId,
          data.accountId,
          data.inventoryItemId ?? null,
          data.catalogItemId,
          data.productId,
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          data.quantityCap,
          productGrading(data.productId, data.gradedCard ? "graded" : "raw"),
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "marketplace.listing.price-updated": async (event) => {
      const data = event.data as { priceAmount: string; priceCurrencyCode?: string | null };

      await db.query(
        `UPDATE pricing_market_listing_inputs
         SET price_amount = $2,
             price_currency_code = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE listing_id = $1
           AND last_stream_version < $5`,
        [
          extractIdFromStreamId(event.streamId, "marketplace.listing-"),
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "marketplace.listing.quantity-cap-updated": async (event) => {
      const data = event.data as { quantityCap: number };

      await db.query(
        `UPDATE pricing_market_listing_inputs
         SET quantity_cap = $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE listing_id = $1
           AND last_stream_version < $4`,
        [
          extractIdFromStreamId(event.streamId, "marketplace.listing-"),
          data.quantityCap,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "marketplace.listing.published": async (event) => {
      await db.query(
        `UPDATE pricing_market_listing_inputs
         SET status = 'active',
             pause_reason = NULL,
             updated_at = $2,
             last_stream_version = $3
         WHERE listing_id = $1
           AND last_stream_version < $3`,
        [extractIdFromStreamId(event.streamId, "marketplace.listing-"), event.timing.recordedAt, event.streamVersion],
      );
    },
    "marketplace.listing.paused": projectListingOffSale,
    "marketplace.listing.auto-unlisted": projectListingOffSale,
    "marketplace.listing.operator-unlisted": projectListingOffSale,
    "marketplace.listing.withdrawn": async (event) => {
      await db.query(
        `UPDATE pricing_market_listing_inputs
         SET status = 'withdrawn',
             updated_at = $2,
             last_stream_version = $3
         WHERE listing_id = $1
           AND last_stream_version < $3`,
        [extractIdFromStreamId(event.streamId, "marketplace.listing-"), event.timing.recordedAt, event.streamVersion],
      );
    },
    "marketplace.offer.submitted": async (event) => {
      const data = event.data as {
        offerId: string;
        buyerAccountId: string;
        catalogItemId: string;
        productId: string;
        priceAmount: string;
        priceCurrencyCode?: string | null;
        quantityRequested: number;
      };

      await db.query(
        `INSERT INTO pricing_buyer_offer_inputs (
           offer_id,
           buyer_account_id,
           seller_account_id,
           catalog_catalog_item_id,
           product_id,
           price_amount,
           price_currency_code,
           quantity_requested,
           status,
           accepted_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, 'submitted', NULL, $8, $9)
         ON CONFLICT (offer_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             quantity_requested = EXCLUDED.quantity_requested,
             status = EXCLUDED.status,
             accepted_at = EXCLUDED.accepted_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_buyer_offer_inputs.last_stream_version < EXCLUDED.last_stream_version`,
        [
          data.offerId,
          data.buyerAccountId,
          data.catalogItemId,
          data.productId,
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          data.quantityRequested,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "marketplace.offer.price-updated": async (event) => {
      const data = event.data as { priceAmount: string; priceCurrencyCode?: string | null };

      await db.query(
        `UPDATE pricing_buyer_offer_inputs
         SET price_amount = $2,
             price_currency_code = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE offer_id = $1
           AND last_stream_version < $5`,
        [
          extractIdFromStreamId(event.streamId, "marketplace.offer-"),
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "marketplace.offer.accepted": async (event) => {
      const data = event.data as {
        offerId: string;
        buyerAccountId: string;
        sellerAccountId: string;
        catalogItemId: string;
        productId: string;
        priceAmount: string;
        priceCurrencyCode?: string | null;
        quantityRequested: number;
        acceptedAt: string;
      };

      await db.query(
        `INSERT INTO pricing_buyer_offer_inputs (
           offer_id,
           buyer_account_id,
           seller_account_id,
           catalog_catalog_item_id,
           product_id,
           price_amount,
           price_currency_code,
           quantity_requested,
           status,
           accepted_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'accepted', $9, $9, $10)
         ON CONFLICT (offer_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             quantity_requested = EXCLUDED.quantity_requested,
             status = EXCLUDED.status,
             accepted_at = EXCLUDED.accepted_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_buyer_offer_inputs.last_stream_version < EXCLUDED.last_stream_version`,
        [
          data.offerId,
          data.buyerAccountId,
          data.sellerAccountId,
          data.catalogItemId,
          data.productId,
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          data.quantityRequested,
          data.acceptedAt,
          event.streamVersion,
        ],
      );
    },
  };
}

export function buildPricingOrderingInputProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "ordering.order.created": async (event) => {
      const data = event.data as {
        orderId: string;
        buyerAccountId: string;
        sellerAccountId: string;
        lines: Array<{
          lineId: string;
          catalogItemId: string;
          productId: string;
          unitPriceAmount: string;
          quantity: number;
        }>;
      };

      await db.query(`DELETE FROM pricing_order_signal_lines WHERE order_id = $1`, [data.orderId]);

      for (const line of data.lines) {
        await db.query(
          `INSERT INTO pricing_order_signal_lines (
             order_id,
             line_id,
             buyer_account_id,
             seller_account_id,
             catalog_catalog_item_id,
             product_id,
             unit_price_amount,
             quantity,
             status,
             ready_for_fulfillment_at,
             cancelled_at,
             updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, 'pending-payment', NULL, NULL, $9
           )
           ON CONFLICT (order_id, line_id) DO UPDATE
           SET buyer_account_id = EXCLUDED.buyer_account_id,
               seller_account_id = EXCLUDED.seller_account_id,
               catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
               product_id = EXCLUDED.product_id,
               unit_price_amount = EXCLUDED.unit_price_amount,
               quantity = EXCLUDED.quantity,
               status = EXCLUDED.status,
               ready_for_fulfillment_at = EXCLUDED.ready_for_fulfillment_at,
               cancelled_at = EXCLUDED.cancelled_at,
               updated_at = EXCLUDED.updated_at`,
          [
            data.orderId,
            line.lineId,
            data.buyerAccountId,
            data.sellerAccountId,
            line.catalogItemId,
            line.productId,
            line.unitPriceAmount,
            line.quantity,
            event.timing.recordedAt,
          ],
        );
      }
    },
    "ordering.order.cancelled": async (event) => {
      const data = event.data as {
        orderId: string;
        cancelledAt: string;
      };

      await db.query(
        `UPDATE pricing_order_signal_lines
         SET status = 'cancelled',
             cancelled_at = $2,
             updated_at = $2
         WHERE order_id = $1`,
        [data.orderId, data.cancelledAt],
      );
    },
    "ordering.order.ready-for-fulfillment-recorded": async (event) => {
      const data = event.data as {
        orderId: string;
        readyForFulfillmentAt: string;
      };

      await db.query(
        `UPDATE pricing_order_signal_lines
         SET status = 'ready-for-fulfillment',
             ready_for_fulfillment_at = $2,
             updated_at = $2
         WHERE order_id = $1`,
        [data.orderId, data.readyForFulfillmentAt],
      );
    },
  };
}

export function buildPricingFulfillmentInputProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    ...defineProjectorHandlers<
      Pick<ChaseSetsEventPayloads, "fulfillment.shipment.created" | "fulfillment.shipment.delivered">
    >({
      "fulfillment.shipment.created": async (event) => {
        const { data } = event;

        await db.query(`DELETE FROM pricing_fulfillment_signal_lines WHERE shipment_id = $1`, [data.shipmentId]);

        for (const line of data.lines) {
          await db.query(
            `INSERT INTO pricing_fulfillment_signal_lines (
             shipment_id,
             line_id,
             order_id,
             catalog_catalog_item_id,
             product_id,
             quantity,
             status,
             delivered_at,
             returned_at,
             updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, 'awaiting-package', NULL, NULL, $7
           )
           ON CONFLICT (shipment_id, line_id) DO UPDATE
           SET order_id = EXCLUDED.order_id,
               catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
               product_id = EXCLUDED.product_id,
               quantity = EXCLUDED.quantity,
               status = EXCLUDED.status,
               delivered_at = EXCLUDED.delivered_at,
               returned_at = EXCLUDED.returned_at,
               updated_at = EXCLUDED.updated_at`,
            [
              data.shipmentId,
              line.lineId,
              data.orderId,
              line.catalogItemId,
              line.productId,
              line.quantity,
              data.createdAt,
            ],
          );
        }
      },
      "fulfillment.shipment.delivered": async (event) => {
        const { data } = event;

        await db.query(
          `UPDATE pricing_fulfillment_signal_lines
         SET status = 'delivered',
             delivered_at = $2,
             updated_at = $2
         WHERE shipment_id = $1`,
          [data.shipmentId, data.deliveredAt],
        );
      },
    }),
    "fulfillment.shipment.returned": async (event) => {
      const data = event.data as {
        shipmentId: string;
        returnedAt: string;
      };

      await db.query(
        `UPDATE pricing_fulfillment_signal_lines
         SET status = 'returned',
             returned_at = $2,
             updated_at = $2
         WHERE shipment_id = $1`,
        [data.shipmentId, data.returnedAt],
      );
    },
  };
}
