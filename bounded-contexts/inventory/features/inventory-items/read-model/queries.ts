import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { escapeLikePattern, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type {
  InventoryAdjustmentReason,
  InventoryProducerAdjustmentReason,
} from "@chase-sets/event-core/public-event-payloads";
import type { GradedCardDetails } from "../domain/domain";
import type { InventoryHoldRow } from "../../holds/read-model/queries";
import {
  readStoredSchema,
  readStoredSelectedOptions,
  summarizeSelectedOptions,
  type InventoryProductSchema,
  type InventorySelectedOptionEntry,
} from "../integrations/catalog/versioning";

export type InventoryItemListRow = Readonly<{
  item_id: string;
  account_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  language_code: string | null;
  item_title: string | null;
  item_subtitle: string | null;
  /** Which printing of a card it is, in Catalog's own words; null for a sealed product or when it has none. */
  card_variant: string | null;
  selected_options: readonly InventorySelectedOptionEntry[];
  product_summary: string | null;
  graded_card: GradedCardDetails | null;
  storage_location_id: string;
  storage_location_name: string;
  ship_from_code: string;
  ship_from_address: AddressSnapshot;
  total_quantity: number;
  held_quantity: number;
  available_quantity: number;
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
  created_at: string;
  updated_at: string;
}>;

export type InventoryItemDetailRow = InventoryItemListRow &
  Readonly<{
    holds: readonly InventoryHoldRow[];
    ledger: readonly InventoryItemLedgerRow[];
  }>;

export type InventoryItemLedgerKind =
  | "created"
  | "adjusted"
  | "offline-sale"
  | "hold-placed"
  | "hold-converted"
  | "hold-consumed"
  | "hold-released"
  | "hold-expired"
  | "restock-decision";

export type InventoryItemLedgerRow = Readonly<{
  ledger_entry_id: string;
  item_id: string;
  account_id: string;
  occurred_at: string;
  kind: InventoryItemLedgerKind;
  quantity_delta: number | null;
  hold_quantity: number | null;
  purpose: string | null;
  reason: string;
  reason_code: InventoryAdjustmentReason | InventoryProducerAdjustmentReason | null;
  note: string | null;
  sale_price_amount: string | null;
  channel: string | null;
  source_ref: unknown;
  actor: "seller" | "system";
  event_type: string;
  stream_id: string;
  stream_version: number;
  recorded_at: string;
}>;

type BaseInventoryItemRow = Readonly<{
  total_count: number;
  item_id: string;
  account_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  selected_options: unknown;
  graded_card: unknown;
  storage_location_id: string;
  storage_location_name: string;
  ship_from_code: string;
  ship_from_address: unknown;
  total_quantity: number;
  held_quantity: number;
  available_quantity: number;
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
  created_at: string;
  updated_at: string;
}>;

export type InventoryListingStockItemRow = Readonly<{
  item_id: string;
  total_quantity: number;
  held_quantity: number;
  available_quantity: number;
}>;

export type InventoryHoldableItemRow = Readonly<{
  item_id: string;
  account_id: string;
  total_quantity: number;
  held_quantity: number;
  available_quantity: number;
}>;

export type NativeInventoryExportItemRow = Readonly<{
  catalog_item_id: string;
  storage_location_id: string;
  total_quantity: number;
  selected_options: readonly InventorySelectedOptionEntry[];
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
}>;

type CatalogItemSummaryRow = Readonly<{
  catalog_item_id: string;
  language_code: string;
  title: string;
  subtitle: string | null;
  blueprint_id: string | null;
  card_variant: string | null;
  product_schema: unknown;
}>;

const { blueprints } = catalogSeedIds;
/** An imported sealed product keeps its form key, such as `booster-pack`, as its variant, so only cards have a printing. */
const CARD_BLUEPRINT_IDS: readonly string[] = [
  blueprints.pokemonCardSingle,
  blueprints.magicCardPrint,
  blueprints.onePieceCardPrint,
  blueprints.lorcanaCardPrint,
  blueprints.yugiohCardPrint,
];

async function loadCatalogItemSummaries(db: PgQueryable, catalogItemIds: readonly string[]) {
  if (catalogItemIds.length === 0) {
    return new Map<string, CatalogItemSummaryRow>();
  }

  const tableResult = await db.query<{ table_name: string | null }>(
    `SELECT to_regclass('public.inventory_catalog_items') AS table_name`,
  );

  if (!tableResult.rows[0]?.table_name) {
    return new Map<string, CatalogItemSummaryRow>();
  }

  const result = await db.query<CatalogItemSummaryRow>(
    `SELECT catalog_item_id, language_code, title, subtitle, blueprint_id, card_variant, product_schema
     FROM inventory_catalog_items
     WHERE catalog_item_id = ANY($1::text[])`,
    [catalogItemIds],
  );

  return new Map(result.rows.map((row) => [row.catalog_item_id, row]));
}

function enrichInventoryItemRows(
  rows: readonly BaseInventoryItemRow[],
  catalogItems: ReadonlyMap<string, CatalogItemSummaryRow>,
): InventoryItemListRow[] {
  return rows.map((row) => {
    const { total_count: _totalCount, ...itemRow } = row;
    const catalogItem = catalogItems.get(row.catalog_catalog_item_id);
    const selectedOptions = readStoredSelectedOptions(row.selected_options);
    const productSchema =
      typeof catalogItem?.product_schema === "object" && catalogItem.product_schema !== null
        ? (catalogItem.product_schema as InventoryProductSchema)
        : null;

    return {
      ...itemRow,
      language_code: catalogItem?.language_code ?? null,
      item_title: catalogItem?.title ?? null,
      item_subtitle: catalogItem?.subtitle ?? null,
      card_variant:
        (CARD_BLUEPRINT_IDS.includes(catalogItem?.blueprint_id ?? "") && catalogItem?.card_variant?.trim()) || null,
      selected_options: selectedOptions,
      product_summary: readStoredSchema(() => summarizeSelectedOptions(productSchema, selectedOptions)) || null,
      graded_card:
        typeof row.graded_card === "object" && row.graded_card !== null ? (row.graded_card as GradedCardDetails) : null,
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
  });
}

const MAX_SEARCH_LENGTH = 100;
const MAX_SEARCH_WORDS = 8;

/** Every accented Latin letter that is a plain letter with one or more marks, beside that letter. */
const ACCENTED_LETTERS: ReadonlyMap<string, string> = new Map(
  Array.from({ length: 0x250 - 0xc0 }, (_, index) => String.fromCharCode(0xc0 + index)).flatMap((letter) => {
    const plain = letter.normalize("NFD").replace(/\p{M}+/gu, "");
    return plain !== letter && /^[A-Za-z]$/.test(plain) ? [[letter, plain] as const] : [];
  }),
);

/** Folds the same letters in SQL as `foldAccents` does here, so "pokemon" and "Pokémon" are one word. */
const foldAccentsSql = (value: string) =>
  `translate(${value}, '${[...ACCENTED_LETTERS.keys()].join("")}', '${[...ACCENTED_LETTERS.values()].join("")}')`;
const foldAccents = (value: string) =>
  Array.from(value.normalize("NFC"), (letter) => ACCENTED_LETTERS.get(letter) ?? letter).join("");

/** One escaped LIKE pattern for each different word of a search, or none when there is nothing to search for. */
function searchPatterns(search: string | null | undefined): string[] {
  const text = Array.from((search ?? "").replaceAll("\0", " ").trim())
    .slice(0, MAX_SEARCH_LENGTH)
    .join("");
  return [...new Set(foldAccents(text).toLowerCase().split(/\s+/).filter(Boolean))]
    .slice(0, MAX_SEARCH_WORDS)
    .map((word) => `%${escapeLikePattern(word)}%`);
}

/**
 * Every word has to be somewhere in what the seller knows the item by: its title, its subtitle (which
 * names the set), its number, its printing, or their own SKU for that item and its options.
 *
 * A word's SKUs are an uncorrelated IN, which Postgres reads once and hashes. Joining the account's
 * SKUs to its items instead let the planner compare every item with every SKU.
 */
const SEARCH_JOIN = `
         LEFT JOIN inventory_catalog_items AS catalog_item
           ON catalog_item.catalog_item_id = item.catalog_catalog_item_id`;
const SEARCHED_WORDS = foldAccentsSql(
  "concat_ws(' ', catalog_item.title, catalog_item.subtitle, catalog_item.card_number, catalog_item.card_variant)",
);
const searchCondition = (pattern: string) => `
           AND (
             ${SEARCHED_WORDS} ILIKE ${pattern}
             OR (item.catalog_catalog_item_id, item.selected_options) IN (
               SELECT sku.catalog_item_id, sku.selected_options
               FROM inventory_import_account_sku_mappings AS sku
               WHERE sku.account_id = $1
                 AND ${foldAccentsSql("sku.normalized_seller_sku")} ILIKE ${pattern}
             )
           )`;

export async function listInventoryItems(
  db: PgQueryable,
  params: Readonly<{
    accountId: string;
    limit?: number;
    offset?: number;
    catalogItemId?: string | null;
    productId?: string | null;
    storageLocationId?: string | null;
    availability?: "available" | "held" | "out-of-stock" | null;
    search?: string | null;
  }>,
) {
  const limit = Math.max(1, Math.min(params.limit ?? 50, 250));
  const offset = Math.max(0, params.offset ?? 0);
  const catalogItemId = params.catalogItemId?.trim() || null;
  const productId = params.productId?.trim() || null;
  const storageLocationId = params.storageLocationId?.trim() || null;
  const availability = params.availability ?? null;
  const patterns = searchPatterns(params.search);
  const searching = patterns.length > 0;

  const sql = `WITH matching_items AS (
         SELECT
           item.item_id,
           item.account_id,
           item.catalog_catalog_item_id,
           item.product_id,
           item.selected_options,
           item.graded_card,
           item.storage_location_id,
           item.total_quantity,
           COALESCE(active_holds.held_quantity, 0) AS held_quantity,
           item.total_quantity - COALESCE(active_holds.held_quantity, 0) AS available_quantity,
           item.acquisition_cost_amount,
           item.acquisition_cost_currency_code,
           item.created_at,
           item.updated_at,
           COUNT(*) OVER()::integer AS total_count
         FROM inventory_items AS item
         LEFT JOIN LATERAL (
           SELECT SUM(quantity)::integer AS held_quantity
           FROM inventory_holds
           WHERE inventory_holds.item_id = item.item_id
             AND status = 'active'
         ) AS active_holds
           ON true${searching ? SEARCH_JOIN : ""}
         WHERE item.account_id = $1
           AND ($4::text IS NULL OR item.catalog_catalog_item_id = $4)
           AND ($5::text IS NULL OR item.product_id = $5)
           AND ($6::text IS NULL OR item.storage_location_id = $6)
           AND (
             $7::text IS NULL
             OR ($7 = 'available' AND item.total_quantity - COALESCE(active_holds.held_quantity, 0) > 0)
             OR ($7 = 'held' AND COALESCE(active_holds.held_quantity, 0) > 0)
             OR ($7 = 'out-of-stock' AND item.total_quantity - COALESCE(active_holds.held_quantity, 0) = 0)
           )${patterns.map((_, index) => searchCondition(`$${8 + index}`)).join("")}
       ),
       paged_items AS (
         SELECT *
         FROM matching_items
         ORDER BY updated_at DESC, item_id ASC
         LIMIT $2
         OFFSET $3
       )
       SELECT
         item.total_count,
         item.item_id,
         item.account_id,
         item.catalog_catalog_item_id,
         item.product_id,
         item.selected_options,
         item.graded_card,
         item.storage_location_id,
         location.name AS storage_location_name,
         location.ship_from_code,
         location.ship_from_address,
         item.total_quantity,
         item.held_quantity,
         item.available_quantity,
         item.acquisition_cost_amount::text AS acquisition_cost_amount,
         item.acquisition_cost_currency_code,
         item.created_at,
         item.updated_at
       FROM paged_items AS item
       INNER JOIN inventory_storage_locations AS location
         ON location.storage_location_id = item.storage_location_id
       ORDER BY item.updated_at DESC, item.item_id ASC
       `;
  const read = (rows: number, start: number) =>
    db.query<BaseInventoryItemRow>(sql, [
      params.accountId,
      rows,
      start,
      catalogItemId,
      productId,
      storageLocationId,
      availability,
      ...patterns,
    ]);

  const itemsResult = await read(limit, offset);
  // The count comes with the rows, so a page past the last item has none: ask the first item for it.
  const counted = offset > 0 && itemsResult.rows.length === 0 ? await read(1, 0) : itemsResult;

  const catalogItems = await loadCatalogItemSummaries(db, [
    ...new Set(itemsResult.rows.map((row) => row.catalog_catalog_item_id)),
  ]);
  const items = enrichInventoryItemRows(itemsResult.rows, catalogItems);

  return {
    items,
    total: Number(counted.rows[0]?.total_count ?? 0),
  };
}

/**
 * What the export says in place of an option that can't be read. It isn't any card's option and no card has a
 * choice by that name, so an import of the same file refuses the row instead of guessing.
 */
const unreadableOption = "unreadable";
/** A choice the import can read back as a column of its own. */
const optionColumn = /^[A-Za-z0-9_-]+$/;
/** How many of the items with unreadable options one log entry names. */
const unreadableItemsLogged = 50;

/** An item's options for the export, with the unreadable ones marked: under their choice when it is known. */
function exportedOptions(stored: unknown): Readonly<{ options: InventorySelectedOptionEntry[]; unreadable: number }> {
  const entries: readonly unknown[] = Array.isArray(stored) ? stored : [stored];
  const options: InventorySelectedOptionEntry[] = [];
  const unread: unknown[] = [];
  for (const entry of entries) {
    const [option] = readStoredSelectedOptions([entry]);
    if (option?.dimensionId.trim() && option.optionId.trim()) options.push(option);
    else unread.push(entry);
  }
  const named = new Set(options.map((option) => option.dimensionId));
  for (const entry of unread) {
    const dimensionId = (entry as Readonly<{ dimensionId?: unknown }> | null)?.dimensionId;
    const known = typeof dimensionId === "string" && optionColumn.test(dimensionId) && !named.has(dimensionId);
    options.push({ dimensionId: known ? dimensionId : unreadableOption, optionId: unreadableOption });
  }
  return { options, unreadable: unread.length };
}

export async function listNativeInventoryExportItems(
  db: PgQueryable,
  params: Readonly<{
    accountId: string;
  }>,
): Promise<NativeInventoryExportItemRow[]> {
  const result = await db.query<
    Readonly<{
      item_id: string;
      catalog_item_id: string;
      storage_location_id: string;
      total_quantity: number;
      selected_options: unknown;
      acquisition_cost_amount: string | null;
      acquisition_cost_currency_code: string | null;
    }>
  >(
    `SELECT
       item.item_id,
       item.catalog_catalog_item_id AS catalog_item_id,
       item.storage_location_id,
       item.total_quantity,
       item.selected_options,
       item.acquisition_cost_amount::text AS acquisition_cost_amount,
       item.acquisition_cost_currency_code
     FROM inventory_items AS item
     WHERE item.account_id = $1
     ORDER BY item.updated_at DESC, item.item_id ASC`,
    [params.accountId],
  );

  const unreadable: Readonly<{ itemId: string; options: number }>[] = [];
  const exported = result.rows.map(({ item_id: itemId, ...row }) => {
    const read = exportedOptions(row.selected_options);
    if (read.unreadable > 0) unreadable.push({ itemId, options: read.unreadable });
    return { ...row, selected_options: read.options };
  });
  if (unreadable.length > 0) {
    console.warn("inventory.export.options-unreadable", {
      accountId: params.accountId,
      itemCount: unreadable.length,
      items: unreadable.slice(0, unreadableItemsLogged),
    });
  }
  return exported;
}

/** A certification number as it is compared: without spaces, a leading # or a difference of case. */
const certificationKeySql = (value: string) =>
  `regexp_replace(regexp_replace(upper(normalize(${value}, NFKC)), '\\s', '', 'g'), '^#', '')`;

/** Whether the account already has this slab in stock: one card carries each company's certification number. */
export async function hasSlabInStock(
  db: PgQueryable,
  params: Readonly<{ accountId: string; gradingCompany: string; certificationNumber: string }>,
) {
  // Text such as "N/A" or "000" names no card.
  if (!/[1-9]/.test(params.certificationNumber)) return false;
  const result = await db.query(
    `SELECT 1
     FROM inventory_items AS item
     WHERE item.account_id = $1
       AND item.total_quantity > 0
       AND upper(item.graded_card->>'gradingCompany') = upper($2::text)
       AND ${certificationKeySql("item.graded_card->>'certificationNumber'")} = ${certificationKeySql("$3::text")}
     LIMIT 1`,
    [params.accountId, params.gradingCompany, params.certificationNumber],
  );
  return result.rows.length > 0;
}

export async function getInventoryItem(db: PgQueryable, itemId: string, accountId: string) {
  const result = await db.query<BaseInventoryItemRow>(
    `SELECT
       item.item_id,
       item.account_id,
       item.catalog_catalog_item_id,
       item.product_id,
       item.selected_options,
       item.graded_card,
       item.storage_location_id,
       location.name AS storage_location_name,
       location.ship_from_code,
       location.ship_from_address,
       item.total_quantity,
       COALESCE(active_holds.held_quantity, 0) AS held_quantity,
       item.total_quantity - COALESCE(active_holds.held_quantity, 0) AS available_quantity,
       item.acquisition_cost_amount::text AS acquisition_cost_amount,
       item.acquisition_cost_currency_code,
       item.created_at,
       item.updated_at
     FROM inventory_items AS item
     INNER JOIN inventory_storage_locations AS location
       ON location.storage_location_id = item.storage_location_id
     LEFT JOIN LATERAL (
       SELECT SUM(quantity)::integer AS held_quantity
       FROM inventory_holds
       WHERE inventory_holds.item_id = item.item_id
         AND status = 'active'
     ) AS active_holds
       ON true
     WHERE item.item_id = $1
       AND item.account_id = $2`,
    [itemId, accountId],
  );

  const row = result.rows[0];
  if (!row) {
    return null;
  }

  const holdsResult = await db.query<InventoryHoldRow>(
    `SELECT
       hold_id,
       account_id,
       item_id,
       quantity,
       reason,
       notes,
       purpose,
       source_ref,
       expires_at,
       status,
       created_at,
       updated_at,
       released_at,
       release_reason
     FROM inventory_holds
     WHERE item_id = $1
       AND account_id = $2
     ORDER BY created_at DESC, hold_id DESC`,
    [itemId, accountId],
  );

  const ledgerResult = await db.query<InventoryItemLedgerRow>(
    `SELECT
       ledger_entry_id,
       item_id,
       account_id,
       occurred_at,
       kind,
       quantity_delta,
       hold_quantity,
       purpose,
       reason,
       CASE WHEN kind = 'adjusted' THEN COALESCE(reason_code, 'correction') ELSE reason_code END AS reason_code,
       note,
       sale_price_amount,
       channel,
       source_ref,
       actor,
       event_type,
       stream_id,
       stream_version::integer AS stream_version,
       recorded_at
     FROM inventory_item_ledger
     WHERE item_id = $1
       AND account_id = $2
     ORDER BY occurred_at DESC, ledger_entry_id DESC
     LIMIT 50`,
    [itemId, accountId],
  );

  const catalogItems = await loadCatalogItemSummaries(db, [row.catalog_catalog_item_id]);
  const [enriched] = enrichInventoryItemRows([row], catalogItems);

  return {
    ...enriched,
    holds: holdsResult.rows,
    ledger: ledgerResult.rows,
  } satisfies InventoryItemDetailRow;
}

export async function getInventoryHoldableItem(
  db: PgQueryable,
  params: Readonly<{
    itemId: string;
    accountId: string;
  }>,
): Promise<InventoryHoldableItemRow | null> {
  const result = await db.query<InventoryHoldableItemRow>(
    `SELECT
       item.item_id,
       item.account_id,
       item.total_quantity,
       COALESCE(active_holds.held_quantity, 0)::integer AS held_quantity,
       item.total_quantity - COALESCE(active_holds.held_quantity, 0)::integer AS available_quantity
     FROM inventory_items AS item
     LEFT JOIN LATERAL (
       SELECT SUM(quantity)::integer AS held_quantity
       FROM inventory_holds
       WHERE inventory_holds.item_id = item.item_id
         AND status = 'active'
     ) AS active_holds
       ON true
     WHERE item.item_id = $1
       AND item.account_id = $2`,
    [params.itemId, params.accountId],
  );

  return result.rows[0] ?? null;
}

export async function getInventoryItemForListingStock(
  db: PgQueryable,
  params: Readonly<{
    itemId: string;
    accountId: string;
    catalogItemId: string;
    productId: string;
    selectedOptions: readonly InventorySelectedOptionEntry[];
    gradedCard: GradedCardDetails | null;
    storageLocationId: string;
  }>,
): Promise<InventoryListingStockItemRow | null> {
  const result = await db.query<InventoryListingStockItemRow>(
    `SELECT
       item.item_id,
       item.total_quantity,
       COALESCE(active_holds.held_quantity, 0)::integer AS held_quantity,
       item.total_quantity - COALESCE(active_holds.held_quantity, 0)::integer AS available_quantity
     FROM inventory_items AS item
     LEFT JOIN LATERAL (
       SELECT SUM(quantity)::integer AS held_quantity
       FROM inventory_holds
       WHERE inventory_holds.item_id = item.item_id
         AND status = 'active'
     ) AS active_holds
       ON true
     WHERE item.account_id = $1
       AND item.item_id = $2
       AND item.catalog_catalog_item_id = $3
       AND item.product_id = $4
       AND item.selected_options = $5::jsonb
       AND item.graded_card IS NOT DISTINCT FROM $6::jsonb
       AND item.storage_location_id = $7
     ORDER BY item.created_at ASC, item.item_id ASC
     LIMIT 1`,
    [
      params.accountId,
      params.itemId,
      params.catalogItemId,
      params.productId,
      JSON.stringify(params.selectedOptions),
      params.gradedCard ? JSON.stringify(params.gradedCard) : null,
      params.storageLocationId,
    ],
  );

  return result.rows[0] ?? null;
}
