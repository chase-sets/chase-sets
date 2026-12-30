import { escapeLikePattern, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { AwayScope } from "../domain/seller-listing-availability";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import {
  type MarketplaceGradedCardDetails,
  type MarketplaceListingFeeLock,
  type MarketplaceListingPhoto,
  type ListingPauseReason,
  type ListingPauseReasonBeforeSold,
  type InventoryCapacityRecoveryBlock,
} from "../domain/domain";
import {
  copyPublicListingGallery,
  toPublicListingGallery,
  type MarketplaceListingPublicGalleryImage,
} from "../domain/evidence-gallery";
import { isRecord, publicEntries, publicNumber, publicText, publicTextList } from "../domain/public-values";
import { listingPhotoPublicBase, listingPhotoPublicUrl, type ListingPhotoDelivery } from "../domain/listing-photo-urls";
import type { ListingEvidenceRequirementSnapshot } from "../domain/evidence-requirement-snapshot";
import type { MarketplaceCatalogPicture } from "../domain/catalog-picture";
import { readStoredListingPhotos } from "./stored-photos";

export type MarketplaceListingListRow = Readonly<{
  listing_id: string;
  account_id: string;
  inventory_item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_language_code: string | null;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  product_measure_snapshot: ProductMeasureSnapshot | null;
  graded_card: MarketplaceGradedCardDetails | null;
  storage_location_name: string | null;
  ship_from_code: string | null;
  ship_from_address: AddressSnapshot;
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
  fee_locks: readonly MarketplaceListingFeeLock[];
  quantity_cap: number;
  /** The seller offers everything in stock, so stock added later raises the cap. */
  follows_stock: boolean;
  /** The cap or the unheld stock, whichever is lower, whatever the status. 0 when stock is unknown. */
  visible_quantity: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  evidence_requirements: ListingEvidenceRequirementSnapshot | null;
  evidence: readonly MarketplaceListingPhoto[];
  /** The catalog's reference picture of the item, never a photo of the seller's. Null until Catalog's is projected. */
  catalog_picture: MarketplaceCatalogPicture | null;
  status: string;
  pause_reason: ListingPauseReason | null;
  /** While its quantity is sold: what keeps it off sale after a new quantity. Null when nothing does. */
  pause_reason_before_sold: ListingPauseReasonBeforeSold | null;
  inventory_capacity_recovery_block: InventoryCapacityRecoveryBlock | null;
  created_at: string;
  updated_at: string;
}>;

/**
 * A Listing as any caller may read it. It is declared key by key and extends no seller row, so a
 * field reaches a public reader only by being named here.
 */
export type MarketplaceItemListingRow = Readonly<{
  listing_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  graded_card: MarketplaceGradedCardDetails | null;
  price_amount: string;
  price_currency_code: string | null;
  listing_stream_version: number | null;
  shipping_allowance_percentage_bps: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  status: string;
  seller_display_name: string | null;
  visible_quantity: number;
  /** Buyer-facing evidence gallery: active photos only, each image and asset holding only its declared keys. */
  public_gallery: readonly MarketplaceListingPublicGalleryImage[];
}>;

/** A stored grade whose grading company and grade are not both text is not served. Neither label is branched on. */
function copyGradedCard(card: unknown): MarketplaceGradedCardDetails | null {
  if (!isRecord(card)) return null;
  const labels = publicTextList([card.gradingCompany, card.grade]);
  if (labels.length !== 2) return null;
  const [companyLabel, gradeLabel] = labels as [string, string];
  const population = card.population;
  return {
    gradingCompany: companyLabel,
    grade: gradeLabel,
    certificationNumber: publicText(card.certificationNumber),
    population: isRecord(population)
      ? {
          populationAtGrade: publicNumber(population.populationAtGrade),
          populationHigher: publicNumber(population.populationHigher),
          source: publicText(population.source),
          asOf: publicText(population.asOf),
        }
      : null,
    conditionDescriptors: publicTextList(card.conditionDescriptors),
  };
}

function copySelectedOption(option: Readonly<Record<string, unknown>>) {
  const dimensionId = publicText(option.dimensionId);
  const optionId = publicText(option.optionId);
  return dimensionId === null || optionId === null ? null : { dimensionId, optionId };
}

/**
 * Copies the public keys by name, nested values included, and checks each stored JSON value's type, so a
 * wider row, grade, option or image passed in cannot carry another field out. A malformed option or image
 * is dropped rather than failing the whole read.
 */
export function toMarketplaceItemListingRow(row: MarketplaceItemListingRow): MarketplaceItemListingRow {
  return {
    listing_id: row.listing_id,
    catalog_catalog_item_id: row.catalog_catalog_item_id,
    product_id: row.product_id,
    item_title: row.item_title,
    item_subtitle: row.item_subtitle,
    selected_options: publicEntries(row.selected_options, copySelectedOption),
    product_summary: row.product_summary,
    graded_card: copyGradedCard(row.graded_card),
    price_amount: row.price_amount,
    price_currency_code: row.price_currency_code,
    listing_stream_version: row.listing_stream_version,
    shipping_allowance_percentage_bps: row.shipping_allowance_percentage_bps,
    max_units_per_order: row.max_units_per_order,
    max_units_per_day: row.max_units_per_day,
    max_units_per_customer_account: row.max_units_per_customer_account,
    status: row.status,
    seller_display_name: row.seller_display_name,
    visible_quantity: row.visible_quantity,
    public_gallery: copyPublicListingGallery(row.public_gallery),
  };
}

export type MarketplaceListingFeeLockReportRow = Readonly<{
  listing_id: string;
  inventory_item_id: string;
  item_language_code: string | null;
  item_title: string | null;
  product_summary: string | null;
  status: string;
  price_amount: string;
  price_currency_code: string | null;
  quantity_cap: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  marketplace_sales_fee_unit_amount: string | null;
  seller_net_unit_amount: string | null;
  shipping_allowance_percentage_bps: number;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string | null;
  fee_quote_fingerprint: string | null;
  fee_locks: readonly MarketplaceListingFeeLock[];
  created_at: string;
  updated_at: string;
}>;

export type MarketplaceMarketSummaryRow = Readonly<{
  lowest_price_amount: string | null;
  lowest_price_currency_code: string | null;
  active_listing_count: number;
  total_visible_quantity: number;
}>;

export type MarketplaceSellerListingAvailabilityRow = Readonly<{
  account_id: string;
  status: "available" | "unavailable";
  disabled_reason_category: string | null;
  available_again_on: string | null;
  available_again_at: string | null;
  disabled_at: string | null;
  enabled_at: string | null;
  /** The pending Away Window's start, or null when no window is scheduled. */
  away_window_starts_at: string | null;
  away_window_ends_at: string | null;
  away_window_reason_category: string | null;
  away_window_scope: AwayScope;
  offers_status: "available" | "unavailable";
  offers_available_again_at: string | null;
  offers_reason_category: string | null;
  updated_at: string;
}>;

export type MarketplaceSellerOrderCapacityRow = Readonly<{
  account_id: string;
  max_open_orders: number | null;
  updated_at: string;
}>;

export type MarketplaceAccountRiskRow = Readonly<{
  account_id: string;
  badges: readonly string[];
  review_count: number;
  average_rating: string | null;
}>;

type MarketplaceListingPageRow = Readonly<{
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
  visible_quantity: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  evidence_requirements: unknown;
  evidence: unknown;
  catalog_picture: MarketplaceCatalogPicture | null;
  status: string;
  pause_reason: ListingPauseReason | null;
  /** While its quantity is sold: what keeps it off sale after a new quantity. Null when nothing does. */
  pause_reason_before_sold: ListingPauseReasonBeforeSold | null;
  inventory_capacity_recovery_block: InventoryCapacityRecoveryBlock | null;
  created_at: string;
  updated_at: string;
}>;

// Public product listing pages intentionally default to 50 rows to keep hot-path reads bounded.
export const MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE = 50;
const MARKETPLACE_ITEM_LISTINGS_MAX_PAGE_SIZE = 100;

const activeSupplyHoldQuantityJoinSql = `
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(supply_hold.quantity), 0)::integer AS held_quantity
      FROM marketplace_supply_holds AS supply_hold
      WHERE supply_hold.item_id = item.item_id
        AND supply_hold.status = 'active'
    ) AS active_holds ON TRUE`;

/** A supply item's options in words, and the shipping measure Catalog resolved for its product. */
const supplyProductColumnsSql = `(
        CASE
          WHEN catalog_item.product_schema IS NULL THEN NULL
          ELSE (
            SELECT string_agg(part, ' | ' ORDER BY ordinality)
            FROM (
              SELECT
                ordinality,
                COALESCE(dimension->>'dimensionName', dimension->>'dimensionId') || ': ' ||
                COALESCE(
                  option->'labels'->0->>'value',
                  option->>'code',
                  selection->>'optionId'
                ) AS part
              FROM jsonb_array_elements(item.selected_options) WITH ORDINALITY AS selected(selection, ordinality)
              LEFT JOIN LATERAL (
                SELECT dimension
                FROM jsonb_array_elements(COALESCE(catalog_item.product_schema->'dimensions', '[]'::jsonb)) AS dimension
                WHERE dimension->>'dimensionId' = selection->>'dimensionId'
              ) matched_dimension ON TRUE
              LEFT JOIN LATERAL (
                SELECT option
                FROM jsonb_array_elements(COALESCE(matched_dimension.dimension->'allowedOptions', '[]'::jsonb)) AS option
                WHERE option->>'optionId' = selection->>'optionId'
              ) matched_choice ON TRUE
            ) parts
          )
        END
      ) AS product_summary,
      (
        SELECT measure
        FROM jsonb_array_elements(COALESCE(catalog_item.product_measure_snapshots, '[]'::jsonb)) AS measure
        WHERE measure->>'productId' = item.product_id
        LIMIT 1
      ) AS product_measure_snapshot`;

/**
 * A seller's Listing with what is left to sell. One whose stock is unknown, or whose own quantity has sold, has none.
 * What else keeps a sold-out Listing off sale is read from its latest pause: the page row keeps only the pause itself.
 */
const sellerListingColumnsSql = `listing.*, COALESCE((
         SELECT CASE WHEN listing.pause_reason = 'quantity-sold' THEN 0 ELSE LEAST(listing.quantity_cap, GREATEST(item.total_quantity - active_holds.held_quantity, 0)) END
         FROM marketplace_supply_items AS item${activeSupplyHoldQuantityJoinSql}
         WHERE item.item_id = listing.inventory_item_id
       ), 0) AS visible_quantity,
       CASE WHEN listing.pause_reason = 'quantity-sold' THEN (
         SELECT paused.payload->>'reasonBeforeSold'
         FROM event_store_events AS paused
         WHERE paused.stream_id = 'marketplace.listing-' || listing.listing_id
           AND paused.event_type = 'marketplace.listing.paused'
         ORDER BY paused.stream_version DESC
         LIMIT 1
       ) END AS pause_reason_before_sold`;

/** The catalog's picture of each Listing's item. A Listing whose item has none, or none yet, keeps its row. */
const catalogPictureJoinSql = `LEFT JOIN marketplace_catalog_item_pictures AS picture
       ON picture.catalog_item_id = listing.catalog_catalog_item_id`;

/** What the public Listing query reads: the public row's stored columns, plus the evidence its gallery is built from. */
type MarketplacePublicListingQueryRow = Readonly<{
  listing_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: unknown;
  product_summary: string | null;
  graded_card: unknown;
  price_amount: string;
  price_currency_code: string | null;
  listing_stream_version: number | null;
  shipping_allowance_percentage_bps: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  status: string;
  evidence: unknown;
  seller_display_name: string | null;
  visible_quantity: number;
}>;

function normalizeBadgeArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export type MarketplaceInventoryItemSupply = Readonly<{
  item_id: string;
  account_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_language_code: string | null;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  product_measure_snapshot: ProductMeasureSnapshot | null;
  graded_card: MarketplaceGradedCardDetails | null;
  storage_location_id: string;
  storage_location_name: string;
  ship_from_code: string;
  ship_from_address: AddressSnapshot;
  total_quantity: number;
  available_quantity: number;
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
}>;

function mapListingRow(row: MarketplaceListingPageRow): MarketplaceListingListRow {
  return {
    ...row,
    catalog_picture: row.catalog_picture ?? null,
    pause_reason: row.pause_reason ?? null,
    pause_reason_before_sold: row.pause_reason_before_sold ?? null,
    inventory_capacity_recovery_block: row.inventory_capacity_recovery_block ?? null,
    ship_from_address:
      typeof row.ship_from_address === "object" && row.ship_from_address !== null
        ? (row.ship_from_address as AddressSnapshot)
        : {
            name: "",
            line1: "",
            city: "",
            state: "",
            postalCode: "",
            country: "US",
          },
    selected_options: Array.isArray(row.selected_options)
      ? (row.selected_options as MarketplaceListingListRow["selected_options"])
      : [],
    product_measure_snapshot:
      typeof row.product_measure_snapshot === "object" && row.product_measure_snapshot !== null
        ? (row.product_measure_snapshot as ProductMeasureSnapshot)
        : null,
    graded_card:
      typeof row.graded_card === "object" && row.graded_card !== null
        ? (row.graded_card as MarketplaceGradedCardDetails)
        : null,
    evidence_requirements:
      typeof row.evidence_requirements === "object" && row.evidence_requirements !== null
        ? (row.evidence_requirements as ListingEvidenceRequirementSnapshot)
        : null,
    evidence: readStoredListingPhotos(row.evidence),
    fee_locks: Array.isArray(row.fee_locks) ? (row.fee_locks as MarketplaceListingFeeLock[]) : [],
  };
}

export async function getInventoryItemSupply(
  db: PgQueryable,
  itemId: string,
  accountId?: string,
): Promise<MarketplaceInventoryItemSupply | null> {
  const values: unknown[] = [itemId];
  const accountCondition = accountId ? "AND item.account_id = $2" : "";
  if (accountId) {
    values.push(accountId);
  }

  const result = await db.query<{
    item_id: string;
    account_id: string;
    catalog_catalog_item_id: string;
    product_id: string;
    item_language_code: string | null;
    item_title: string | null;
    item_subtitle: string | null;
    selected_options: unknown;
    product_summary: string | null;
    product_measure_snapshot: unknown;
    graded_card: unknown;
    storage_location_id: string;
    storage_location_name: string;
    ship_from_code: string;
    ship_from_address: unknown;
    total_quantity: number;
    available_quantity: number;
    acquisition_cost_amount: string | null;
    acquisition_cost_currency_code: string | null;
  }>(
    `SELECT
       item.item_id,
       item.account_id,
       item.catalog_catalog_item_id,
       item.product_id,
       catalog_item.language_code AS item_language_code,
       catalog_item.title AS item_title,
       catalog_item.subtitle AS item_subtitle,
       item.selected_options,
       item.graded_card,
       ${supplyProductColumnsSql},
       item.storage_location_id,
       location.name AS storage_location_name,
       location.ship_from_code,
       location.ship_from_address,
       item.total_quantity,
       item.total_quantity - COALESCE(active_holds.held_quantity, 0) AS available_quantity,
       item.acquisition_cost_amount,
       item.acquisition_cost_currency_code
     FROM marketplace_supply_items AS item
     INNER JOIN marketplace_supply_locations AS location
       ON location.storage_location_id = item.storage_location_id
     LEFT JOIN marketplace_catalog_items AS catalog_item
       ON catalog_item.catalog_item_id = item.catalog_catalog_item_id
     ${activeSupplyHoldQuantityJoinSql}
     WHERE item.item_id = $1
       ${accountCondition}`,
    values,
  );

  const row = result.rows[0];
  if (!row) {
    return null;
  }

  return {
    ...row,
    selected_options: Array.isArray(row.selected_options)
      ? (row.selected_options as MarketplaceInventoryItemSupply["selected_options"])
      : [],
    product_measure_snapshot:
      typeof row.product_measure_snapshot === "object" && row.product_measure_snapshot !== null
        ? (row.product_measure_snapshot as ProductMeasureSnapshot)
        : null,
    graded_card:
      typeof row.graded_card === "object" && row.graded_card !== null
        ? (row.graded_card as MarketplaceGradedCardDetails)
        : null,
    ship_from_address:
      typeof row.ship_from_address === "object" && row.ship_from_address !== null
        ? (row.ship_from_address as AddressSnapshot)
        : {
            name: "",
            line1: "",
            city: "",
            state: "",
            postalCode: "",
            country: "US",
          },
  };
}

export async function listSellerInventoryItemSupply(
  db: PgQueryable,
  params: Readonly<{ accountId: string; catalogItemId?: string; limit?: number; offset?: number }>,
): Promise<{ items: MarketplaceInventoryItemSupply[]; total: number }> {
  const limit = Math.max(1, Math.min(params.limit ?? 50, 250));
  const offset = Math.max(0, params.offset ?? 0);
  const values: unknown[] = [params.accountId];
  const catalogCondition = params.catalogItemId ? "AND item.catalog_catalog_item_id = $2" : "";

  if (params.catalogItemId) {
    values.push(params.catalogItemId);
  }

  const limitIndex = values.length + 1;
  const offsetIndex = values.length + 2;

  const selectSql = `
    SELECT
      item.item_id,
      item.account_id,
      item.catalog_catalog_item_id,
      item.product_id,
      catalog_item.language_code AS item_language_code,
      catalog_item.title AS item_title,
      catalog_item.subtitle AS item_subtitle,
      item.selected_options,
      item.graded_card,
      ${supplyProductColumnsSql},
      item.storage_location_id,
      location.name AS storage_location_name,
      location.ship_from_code,
      location.ship_from_address,
      item.total_quantity,
      item.total_quantity - COALESCE(active_holds.held_quantity, 0) AS available_quantity,
      item.acquisition_cost_amount,
      item.acquisition_cost_currency_code
    FROM marketplace_supply_items AS item
    INNER JOIN marketplace_supply_locations AS location
      ON location.storage_location_id = item.storage_location_id
    LEFT JOIN marketplace_catalog_items AS catalog_item
      ON catalog_item.catalog_item_id = item.catalog_catalog_item_id
    ${activeSupplyHoldQuantityJoinSql}
    WHERE item.account_id = $1
      ${catalogCondition}
      AND item.total_quantity - COALESCE(active_holds.held_quantity, 0) > 0`;

  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM marketplace_supply_items AS item
       ${activeSupplyHoldQuantityJoinSql}
       WHERE item.account_id = $1
         ${catalogCondition}
         AND item.total_quantity - COALESCE(active_holds.held_quantity, 0) > 0`,
      values,
    ),
    db.query<{
      item_id: string;
      account_id: string;
      catalog_catalog_item_id: string;
      product_id: string;
      item_language_code: string | null;
      item_title: string | null;
      item_subtitle: string | null;
      selected_options: unknown;
      product_summary: string | null;
      product_measure_snapshot: unknown;
      graded_card: unknown;
      storage_location_id: string;
      storage_location_name: string;
      ship_from_code: string;
      ship_from_address: unknown;
      total_quantity: number;
      available_quantity: number;
      acquisition_cost_amount: string | null;
      acquisition_cost_currency_code: string | null;
    }>(
      `${selectSql}
       ORDER BY catalog_item.title ASC, item.product_id ASC, item.item_id ASC
       LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...values, limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows.map((row) => ({
      ...row,
      selected_options: Array.isArray(row.selected_options)
        ? (row.selected_options as MarketplaceInventoryItemSupply["selected_options"])
        : [],
      product_measure_snapshot:
        typeof row.product_measure_snapshot === "object" && row.product_measure_snapshot !== null
          ? (row.product_measure_snapshot as ProductMeasureSnapshot)
          : null,
      graded_card:
        typeof row.graded_card === "object" && row.graded_card !== null
          ? (row.graded_card as MarketplaceGradedCardDetails)
          : null,
      ship_from_address:
        typeof row.ship_from_address === "object" && row.ship_from_address !== null
          ? (row.ship_from_address as AddressSnapshot)
          : {
              name: "",
              line1: "",
              city: "",
              state: "",
              postalCode: "",
              country: "US",
            },
    })),
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

export type MarketplaceUnlistedStockItem = Readonly<{
  item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string | null;
  item_subtitle: string | null;
  product_summary: string | null;
  is_graded: boolean;
  has_shipping_measure: boolean;
  available_quantity: number;
}>;

/** Stock with units left to sell and no Listing, not even a draft or a paused one. */
const unlistedStockSql = `
    FROM marketplace_supply_items AS item
    INNER JOIN marketplace_supply_locations AS location
      ON location.storage_location_id = item.storage_location_id
    LEFT JOIN marketplace_catalog_items AS catalog_item
      ON catalog_item.catalog_item_id = item.catalog_catalog_item_id
    ${activeSupplyHoldQuantityJoinSql}
    WHERE item.account_id = $1
      AND item.total_quantity - active_holds.held_quantity > 0
      AND NOT EXISTS (
        SELECT 1 FROM marketplace_listing_pages AS listing
        WHERE listing.inventory_item_id = item.item_id AND listing.status <> 'withdrawn'
      )`;

export async function countUnlistedStock(
  db: PgQueryable,
  accountId: string,
): Promise<Readonly<{ items: number; units: number }>> {
  const result = await db.query<{ items: number; units: number }>(
    `SELECT COUNT(*)::integer AS items,
       COALESCE(SUM(item.total_quantity - active_holds.held_quantity), 0)::integer AS units
     ${unlistedStockSql}`,
    [accountId],
  );
  return result.rows[0] ?? { items: 0, units: 0 };
}

export async function listUnlistedStock(
  db: PgQueryable,
  params: Readonly<{ accountId: string; afterItemId: string; limit: number }>,
): Promise<readonly MarketplaceUnlistedStockItem[]> {
  const result = await db.query<MarketplaceUnlistedStockItem>(
    `SELECT stock.item_id, stock.catalog_catalog_item_id, stock.product_id, stock.item_title, stock.item_subtitle,
       stock.product_summary, stock.is_graded, stock.available_quantity,
       COALESCE(jsonb_typeof(stock.product_measure_snapshot) = 'object', false) AS has_shipping_measure
     FROM (
       SELECT item.item_id, item.catalog_catalog_item_id, item.product_id, catalog_item.title AS item_title,
         catalog_item.subtitle AS item_subtitle, COALESCE(jsonb_typeof(item.graded_card) = 'object', false) AS is_graded,
         item.total_quantity - active_holds.held_quantity AS available_quantity,
         ${supplyProductColumnsSql}
       ${unlistedStockSql}
         AND item.item_id > $2
       ORDER BY item.item_id
       LIMIT $3
     ) AS stock
     ORDER BY stock.item_id`,
    [params.accountId, params.afterItemId, params.limit],
  );
  return result.rows;
}

export async function hasSellerSupplyLocationNamed(
  db: PgQueryable,
  params: Readonly<{ accountId: string; name: string }>,
): Promise<boolean> {
  const result = await db.query<{ exists: boolean }>(
    `SELECT EXISTS(
       SELECT 1
       FROM marketplace_supply_locations
       WHERE account_id = $1
         AND name = $2
         AND is_archived = false
     ) AS exists`,
    [params.accountId, params.name],
  );

  return result.rows[0]?.exists ?? false;
}

export async function getActiveQuantityCapForInventoryItem(
  db: PgQueryable,
  inventoryItemId: string,
  excludeListingId?: string,
): Promise<number> {
  const values: unknown[] = [inventoryItemId];
  let excludeSql = "";

  if (excludeListingId) {
    values.push(excludeListingId);
    excludeSql = `AND listing_id != $2`;
  }

  const result = await db.query<{ quantity_cap: string }>(
    `SELECT COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap
     FROM marketplace_listing_pages
     WHERE inventory_item_id = $1
       AND status = 'active'
       ${excludeSql}`,
    values,
  );

  return Number(result.rows[0]?.quantity_cap ?? 0);
}

const SELLER_LISTING_STATUSES = new Set(["draft", "active", "paused", "withdrawn"]);

/**
 * A seller's photos at the addresses buyers get: each rendition's is rebuilt from its storage key, and one
 * whose key is refused is left out. The photo itself stays, so counts and readiness do not change.
 */
function withCurrentPhotoUrls(row: MarketplaceListingListRow, base: string): MarketplaceListingListRow {
  return {
    ...row,
    evidence: row.evidence.map((photo) => ({
      ...photo,
      assetSet: {
        ...photo.assetSet,
        variants: photo.assetSet.variants.flatMap((variant) => {
          const publicUrl = listingPhotoPublicUrl(base, row.listing_id, photo.photoId, variant);
          return publicUrl === null ? [] : [{ ...variant, publicUrl }];
        }),
      },
    })),
  };
}

export async function listSellerListings(
  db: PgQueryable,
  params: Readonly<{
    accountId: string;
    limit?: number;
    offset?: number;
    status?: string;
    search?: string;
    photoDelivery?: ListingPhotoDelivery | undefined;
  }>,
): Promise<{ items: MarketplaceListingListRow[]; total: number }> {
  const limit = Math.max(1, Math.min(params.limit ?? 50, 250));
  const offset = Math.max(0, params.offset ?? 0);
  const status = params.status && SELLER_LISTING_STATUSES.has(params.status) ? params.status : null;
  const search = params.search?.trim() ? params.search.trim() : null;

  const values: unknown[] = [params.accountId];
  const conditions: string[] = [];
  if (status) {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }
  if (search) {
    values.push(`%${escapeLikePattern(search)}%`);
    conditions.push(`item_title ILIKE $${values.length} ESCAPE '\\'`);
  }
  const filterSql = conditions.map((condition) => `AND ${condition}`).join("\n       ");
  const limitIndex = values.length + 1;
  const offsetIndex = values.length + 2;

  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM marketplace_listing_pages
       WHERE account_id = $1
       ${filterSql}`,
      values,
    ),
    db.query<MarketplaceListingPageRow>(
      // The page is cut first, so the pictures are joined for its rows alone.
      `SELECT listing.*, picture.picture AS catalog_picture
       FROM (
         SELECT ${sellerListingColumnsSql}
         FROM marketplace_listing_pages AS listing
         WHERE account_id = $1
         ${filterSql}
         ORDER BY updated_at DESC, listing_id DESC
         LIMIT $${limitIndex} OFFSET $${offsetIndex}
       ) AS listing
       ${catalogPictureJoinSql}
       ORDER BY listing.updated_at DESC, listing.listing_id DESC`,
      [...values, limit, offset],
    ),
  ]);

  // Without a usable photo address of its own, a host answers the stored ones.
  const photoBase = listingPhotoPublicBase(params.photoDelivery);
  const items = itemsResult.rows.map(mapListingRow);
  return {
    items: photoBase ? items.map((row) => withCurrentPhotoUrls(row, photoBase)) : items,
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

export type MarketplaceSellerListingStatusCounts = Readonly<{
  active: number;
  draft: number;
  paused: number;
  withdrawn: number;
}>;

export async function getSellerListingStatusCounts(
  db: PgQueryable,
  accountId: string,
): Promise<MarketplaceSellerListingStatusCounts> {
  const result = await db.query<{ active: string; draft: string; paused: string; withdrawn: string }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'active') AS active,
       COUNT(*) FILTER (WHERE status = 'draft') AS draft,
       COUNT(*) FILTER (WHERE status = 'paused') AS paused,
       COUNT(*) FILTER (WHERE status = 'withdrawn') AS withdrawn
     FROM marketplace_listing_pages
     WHERE account_id = $1`,
    [accountId],
  );
  const row = result.rows[0];

  return {
    active: Number(row?.active ?? 0),
    draft: Number(row?.draft ?? 0),
    paused: Number(row?.paused ?? 0),
    withdrawn: Number(row?.withdrawn ?? 0),
  };
}

export async function getSellerListingAvailability(
  db: PgQueryable,
  accountId: string,
): Promise<MarketplaceSellerListingAvailabilityRow> {
  const result = await db.query<MarketplaceSellerListingAvailabilityRow>(
    `SELECT
       account_id,
       status,
       disabled_reason_category,
       available_again_on::text AS available_again_on,
       available_again_at::text AS available_again_at,
       disabled_at::text AS disabled_at,
       enabled_at::text AS enabled_at,
       away_window_starts_at::text AS away_window_starts_at,
       away_window_ends_at::text AS away_window_ends_at,
       away_window_reason_category,
       away_window_scope,
       offers_status,
       offers_available_again_at::text AS offers_available_again_at,
       offers_reason_category,
       updated_at::text AS updated_at
     FROM marketplace_seller_listing_availability_pages
     WHERE account_id = $1`,
    [accountId],
  );

  return (
    result.rows[0] ?? {
      account_id: accountId,
      status: "available",
      disabled_reason_category: null,
      available_again_on: null,
      available_again_at: null,
      disabled_at: null,
      enabled_at: null,
      away_window_starts_at: null,
      away_window_ends_at: null,
      away_window_reason_category: null,
      away_window_scope: "listings",
      offers_status: "available",
      offers_available_again_at: null,
      offers_reason_category: null,
      updated_at: new Date(0).toISOString(),
    }
  );
}

/**
 * Order Capacity read. Absent row (or a NULL max_open_orders) means
 * unlimited, mirroring the domain aggregate's default-unlimited-when-no-
 * stream-exists shape. Inert until the enforcement slice reads it.
 */
export async function getSellerOrderCapacity(
  db: PgQueryable,
  accountId: string,
): Promise<MarketplaceSellerOrderCapacityRow> {
  const result = await db.query<MarketplaceSellerOrderCapacityRow>(
    `SELECT
       account_id,
       max_open_orders,
       updated_at::text AS updated_at
     FROM marketplace_seller_order_capacity_pages
     WHERE account_id = $1`,
    [accountId],
  );

  return (
    result.rows[0] ?? {
      account_id: accountId,
      max_open_orders: null,
      updated_at: new Date(0).toISOString(),
    }
  );
}

export type MarketplaceDueSellerAvailabilityRestoreRow = Readonly<{
  account_id: string;
  available_again_at: string | null;
  offers_available_again_at: string | null;
}>;

/**
 * Auto-resume sweep due index: accounts whose Resume Instant has passed
 * while still marked unavailable. Ordered by `available_again_at` so the
 * sweep processes the longest-overdue accounts first within a batch; the
 * partial index backing this query only exists for
 * `status = 'unavailable' AND available_again_at IS NOT NULL`, so a legacy
 * `availableAgainOn`-only row (no resume instant) is never returned here.
 */
export async function listDueSellerAvailabilityRestores(
  db: PgQueryable,
  params: Readonly<{ now: string; limit?: number }>,
): Promise<readonly MarketplaceDueSellerAvailabilityRestoreRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  const result = await db.query<MarketplaceDueSellerAvailabilityRestoreRow>(
    `WITH candidates AS (
       (SELECT account_id, available_again_at AS resume_at
        FROM marketplace_seller_listing_availability_pages
        WHERE status = 'unavailable' AND available_again_at IS NOT NULL AND available_again_at <= $1::timestamptz
        ORDER BY available_again_at ASC, account_id ASC LIMIT $2)
       UNION ALL
       (SELECT account_id, offers_available_again_at AS resume_at
        FROM marketplace_seller_listing_availability_pages
        WHERE offers_status = 'unavailable' AND offers_available_again_at IS NOT NULL
          AND offers_available_again_at <= $1::timestamptz
        ORDER BY offers_available_again_at ASC, account_id ASC LIMIT $2)
     ), due AS (
       SELECT account_id, MIN(resume_at) AS resume_at
       FROM candidates GROUP BY account_id
       ORDER BY resume_at, account_id LIMIT $2
     )
     SELECT due.account_id,
       CASE WHEN page.status = 'unavailable' AND page.available_again_at <= $1::timestamptz
         THEN page.available_again_at::text END AS available_again_at,
       CASE WHEN page.offers_status = 'unavailable' AND page.offers_available_again_at <= $1::timestamptz
         THEN page.offers_available_again_at::text END AS offers_available_again_at
     FROM due JOIN marketplace_seller_listing_availability_pages AS page USING (account_id)
     ORDER BY due.resume_at, due.account_id`,
    [params.now, limit],
  );

  return result.rows;
}

export type MarketplaceDueSellerAwayWindowStartRow = Readonly<{
  account_id: string;
  away_window_starts_at: string;
  away_window_ends_at: string | null;
  away_window_reason_category: string;
  away_window_scope: AwayScope;
}>;

/**
 * Away Window start sweep due index: accounts with a pending window whose
 * `startsAt` has passed. Ordered by `away_window_starts_at` so the sweep
 * processes the longest-overdue windows first within a batch. The window's
 * end boundary is not queried here -- once the sweep disables the account
 * with `availableAgainAt = away_window_ends_at`, the end rides the existing
 * Resume Instant sweep (`listDueSellerAvailabilityRestores`) for free.
 */
export async function listDueSellerAwayWindowStarts(
  db: PgQueryable,
  params: Readonly<{ now: string; limit?: number }>,
): Promise<readonly MarketplaceDueSellerAwayWindowStartRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  const result = await db.query<MarketplaceDueSellerAwayWindowStartRow>(
    `SELECT
       account_id,
       away_window_starts_at::text AS away_window_starts_at,
       away_window_ends_at::text AS away_window_ends_at,
       away_window_reason_category,
       away_window_scope
     FROM marketplace_seller_listing_availability_pages
     WHERE away_window_starts_at IS NOT NULL
       AND away_window_starts_at <= $1::timestamptz
     ORDER BY away_window_starts_at ASC, account_id ASC
     LIMIT $2`,
    [params.now, limit],
  );

  return result.rows;
}

// High-dollar listing publication trust is gated on the account's OWN
// reliability as a SELLER, so this reads the as-seller reputation dimension
// (m108) — an account's history as a buyer must not unlock seller trust.
export async function getMarketplaceAccountRisk(
  db: PgQueryable,
  accountId: string,
): Promise<MarketplaceAccountRiskRow> {
  const result = await db.query<{
    account_id: string;
    badges: unknown;
    review_count: number;
    average_rating: string | null;
  }>(
    `SELECT
       account_id,
       badges,
       rating_count_as_seller AS review_count,
       average_rating_as_seller::text AS average_rating
     FROM marketplace_account_pages
     WHERE account_id = $1`,
    [accountId],
  );
  const row = result.rows[0];

  return {
    account_id: accountId,
    badges: normalizeBadgeArray(row?.badges),
    review_count: row?.review_count ?? 0,
    average_rating: row?.average_rating ?? null,
  };
}

export async function listSellerListingFeeLockReport(
  db: PgQueryable,
  params: Readonly<{ accountId: string; limit?: number; offset?: number }>,
): Promise<{ items: MarketplaceListingFeeLockReportRow[]; total: number }> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  const offset = Math.max(0, params.offset ?? 0);

  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM marketplace_listing_pages
       WHERE account_id = $1`,
      [params.accountId],
    ),
    db.query<MarketplaceListingFeeLockReportRow>(
      `SELECT
         listing_id,
         inventory_item_id,
         item_language_code,
         item_title,
         product_summary,
         status,
         price_amount,
         price_currency_code,
         quantity_cap,
         max_units_per_order,
         max_units_per_day,
         max_units_per_customer_account,
         marketplace_sales_fee_unit_amount,
         seller_net_unit_amount,
         shipping_allowance_percentage_bps,
         terms_schedule_id,
         terms_agreement_id,
         terms_resolved_at,
         fee_quote_fingerprint,
         fee_locks,
         created_at,
         updated_at
       FROM marketplace_listing_pages
       WHERE account_id = $1
       ORDER BY updated_at DESC, listing_id DESC
       LIMIT $2 OFFSET $3`,
      [params.accountId, limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows,
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

export type MarketplaceLockedFeeListingCohortWeeklyPoint = Readonly<{
  weekStart: string;
  listingsCreatedCount: number;
}>;

export type MarketplaceLockedFeeListingCohortSummary = Readonly<{
  listingsCreatedCount: number;
  lockedSellerAccountIds: readonly string[];
  weeklyListingsCreated: readonly MarketplaceLockedFeeListingCohortWeeklyPoint[];
}>;

/**
 * Platform-wide (not single-seller) summary of listings locked to a 0%
 * marketplace sales fee via a Commercial Terms agreement -- the
 * offer-economics monitor's cohort membership source. A listing
 * qualifies when its listing-time fee snapshot (`terms_agreement_id`,
 * `marketplace_sales_fee_unit_amount`) resolved through an agreement at
 * exactly 0.00, i.e. the founders-offer fee-lock mechanism (an agreement
 * is the fee-lock primitive; see
 * `commercialTermsAgreementPolicy`'s bps=0/fixed=0.00 shape) rather than the
 * standard schedule. `lockedSellerAccountIds` feeds Pricing's
 * `getSellerCohortGmvSummary`/`getSellerCohortWeeklyGmv` so the monitor can
 * report the cohort's realized GMV without Platform Operations querying
 * `marketplace_listing_pages` or `pricing_market_trades` directly.
 */
export async function getLockedFeeListingCohortSummary(
  db: PgQueryable,
  params: Readonly<{ from: string; to: string }>,
): Promise<MarketplaceLockedFeeListingCohortSummary> {
  const [totalsResult, weeklyResult] = await Promise.all([
    db.query<{ listings_created_count: string; locked_seller_account_ids: string[] | null }>(
      `SELECT
         COUNT(*)::integer AS listings_created_count,
         COALESCE(array_agg(DISTINCT account_id), ARRAY[]::text[]) AS locked_seller_account_ids
       FROM marketplace_listing_pages
       WHERE terms_agreement_id IS NOT NULL
         AND marketplace_sales_fee_unit_amount = 0
         AND created_at >= ($1::date)::timestamp AT TIME ZONE 'UTC'
         AND created_at < ($2::date + 1)::timestamp AT TIME ZONE 'UTC'`,
      [params.from, params.to],
    ),
    db.query<{ week_start: string; listings_created_count: string }>(
      `SELECT
         date_trunc('week', created_at)::date::text AS week_start,
         COUNT(*)::integer AS listings_created_count
       FROM marketplace_listing_pages
       WHERE terms_agreement_id IS NOT NULL
         AND marketplace_sales_fee_unit_amount = 0
         AND created_at >= ($1::date)::timestamp AT TIME ZONE 'UTC'
         AND created_at < ($2::date + 1)::timestamp AT TIME ZONE 'UTC'
       GROUP BY date_trunc('week', created_at)
       ORDER BY date_trunc('week', created_at) ASC`,
      [params.from, params.to],
    ),
  ]);
  const totalsRow = totalsResult.rows[0];

  return {
    listingsCreatedCount: Number(totalsRow?.listings_created_count ?? 0),
    lockedSellerAccountIds: totalsRow?.locked_seller_account_ids ?? [],
    weeklyListingsCreated: weeklyResult.rows.map((row) => ({
      weekStart: row.week_start,
      listingsCreatedCount: Number(row.listings_created_count),
    })),
  };
}

export async function getSellerListing(
  db: PgQueryable,
  listingId: string,
  accountId: string,
): Promise<MarketplaceListingListRow | null> {
  const result = await db.query<MarketplaceListingPageRow>(
    `SELECT ${sellerListingColumnsSql}, picture.picture AS catalog_picture
     FROM marketplace_listing_pages AS listing
     ${catalogPictureJoinSql}
     WHERE listing_id = $1
       AND account_id = $2`,
    [listingId, accountId],
  );

  const row = result.rows[0];
  return row ? mapListingRow(row) : null;
}

/** What a buyer could take of a Listing now: its cap or its stock that no one holds, whichever is lower. */
const buyableQuantitySql = `LEAST(
         listing.quantity_cap,
         GREATEST(item.total_quantity - COALESCE(active_holds.held_quantity, 0), 0)
       )`;

/**
 * The Listings of product $1 a buyer can buy from. The public list, its counts and its lowest price all read
 * this one set. A seller whose account is suspended, closed or unknown offers nothing, as in Discovery and Ordering.
 */
const buyableListingsSql = (exactListingSql = "") => `FROM marketplace_listing_pages AS listing
     INNER JOIN marketplace_supply_items AS item
       ON item.item_id = listing.inventory_item_id
     ${activeSupplyHoldQuantityJoinSql}
     INNER JOIN marketplace_account_pages AS account
       ON account.account_id = listing.account_id
     LEFT JOIN marketplace_seller_listing_availability_pages AS availability
       ON availability.account_id = listing.account_id
     WHERE listing.product_id = $1
       ${exactListingSql}
       AND listing.status = 'active'
       AND account.status = 'active'
       AND listing.price_currency_code IS NOT NULL
       AND listing.listing_stream_version > 0
       AND COALESCE(availability.status, 'available') = 'available'
       AND ${buyableQuantitySql} > 0`;

export async function getMarketSummaryForItem(
  db: PgQueryable,
  productId: string,
): Promise<MarketplaceMarketSummaryRow> {
  const result = await db.query<{
    lowest_price_amount: string | null;
    lowest_price_currency_code: string | null;
    active_listing_count: string;
    total_visible_quantity: string;
  }>(
    `SELECT
       CASE WHEN COUNT(DISTINCT price_currency_code) = 1
         THEN MIN(price_amount)::text ELSE NULL END AS lowest_price_amount,
       CASE WHEN COUNT(DISTINCT price_currency_code) = 1
         THEN MIN(price_currency_code) ELSE NULL END AS lowest_price_currency_code,
       COUNT(*)::text AS active_listing_count,
       COALESCE(SUM(${buyableQuantitySql}), 0)::text AS total_visible_quantity
     ${buyableListingsSql()}`,
    [productId],
  );

  return {
    lowest_price_amount: result.rows[0]?.lowest_price_amount ?? null,
    lowest_price_currency_code: result.rows[0]?.lowest_price_currency_code ?? null,
    active_listing_count: Number(result.rows[0]?.active_listing_count ?? 0),
    total_visible_quantity: Number(result.rows[0]?.total_visible_quantity ?? 0),
  };
}

export async function listItemListings(
  db: PgQueryable,
  productId: string,
  params: Readonly<{
    limit?: number;
    offset?: number;
    listingId?: string;
    photoDelivery?: ListingPhotoDelivery | undefined;
  }> = {},
): Promise<MarketplaceItemListingRow[]> {
  const photoBase = listingPhotoPublicBase(params.photoDelivery);
  const limit = Math.max(
    1,
    Math.min(params.limit ?? MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE, MARKETPLACE_ITEM_LISTINGS_MAX_PAGE_SIZE),
  );
  const offset = Math.max(0, params.offset ?? 0);
  // Constrain the same public query before paging, even when the selected offer is outside the cheapest 50.
  const exact = params.listingId !== undefined;
  const result = await db.query<MarketplacePublicListingQueryRow>(
    `SELECT
       listing.listing_id,
       listing.catalog_catalog_item_id,
       listing.product_id,
       listing.item_title,
       listing.item_subtitle,
       listing.selected_options,
       listing.product_summary,
       listing.graded_card,
       listing.price_amount,
       listing.price_currency_code,
       listing.listing_stream_version,
       listing.shipping_allowance_percentage_bps,
       listing.max_units_per_order,
       listing.max_units_per_day,
       listing.max_units_per_customer_account,
       listing.status,
       listing.evidence,
       account.display_name AS seller_display_name,
       ${buyableQuantitySql} AS visible_quantity
     ${buyableListingsSql(exact ? "AND listing.listing_id = $4" : "")}
     ORDER BY listing.price_currency_code ASC, listing.price_amount ASC, listing.updated_at DESC, listing.listing_id ASC
     LIMIT $2 OFFSET $3`,
    exact ? [productId, limit, offset, params.listingId] : [productId, limit, offset],
  );

  return result.rows.map((row) =>
    toMarketplaceItemListingRow({
      listing_id: row.listing_id,
      catalog_catalog_item_id: row.catalog_catalog_item_id,
      product_id: row.product_id,
      item_title: row.item_title,
      item_subtitle: row.item_subtitle,
      selected_options: Array.isArray(row.selected_options)
        ? (row.selected_options as MarketplaceItemListingRow["selected_options"])
        : [],
      product_summary: row.product_summary,
      graded_card:
        typeof row.graded_card === "object" && row.graded_card !== null
          ? (row.graded_card as MarketplaceGradedCardDetails)
          : null,
      price_amount: row.price_amount,
      price_currency_code: row.price_currency_code,
      listing_stream_version: row.listing_stream_version,
      shipping_allowance_percentage_bps: row.shipping_allowance_percentage_bps,
      max_units_per_order: row.max_units_per_order,
      max_units_per_day: row.max_units_per_day,
      max_units_per_customer_account: row.max_units_per_customer_account,
      status: row.status,
      seller_display_name: row.seller_display_name,
      visible_quantity: row.visible_quantity,
      // The stored evidence is read only to build the gallery; it never leaves on the row.
      public_gallery: photoBase
        ? toPublicListingGallery(readStoredListingPhotos(row.evidence), (photoId, variant) =>
            listingPhotoPublicUrl(photoBase, row.listing_id, photoId, variant),
          ).filter((image) => image.assets.length > 0)
        : [],
    }),
  );
}
