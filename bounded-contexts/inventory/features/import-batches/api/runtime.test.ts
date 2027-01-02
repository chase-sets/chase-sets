import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type {
  PgQueryResult,
  PgQueryable,
  PgTransactionalPool,
  PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import { ZERO_GLOBAL_POSITION, type EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, InventoryItemId } from "@chase-sets/primitives/typed-ids";
import { inventoryDraftListingMessageSchema } from "@chase-sets/inventory-draft-listing";
import type { InventoryCatalogItemServices } from "../../inventory-items/integrations/catalog/runtime";
import type {
  InventoryProductSchema,
  InventorySelectedOptionEntry,
} from "../../inventory-items/integrations/catalog/versioning";
import { createInventoryItemRuntime, type InventoryItemServices } from "../../inventory-items/api/runtime";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import {
  createInventoryImportBatchRuntime,
  createInventoryImportRowValidator,
  type CreateInventoryImportBatch,
  serializeCreateBatchInputForIdempotency,
  shouldDeferImportBatchParentClaimForCreateUnitMiss,
} from "./runtime";
import { inventoryImportBatchSchemaSql, inventoryImportBatchSchemaMigrations } from "../read-model/schema";
import { inventoryImportSourceProfiles, type InventoryImportSourceKey } from "../domain/import-source-profiles";
import { readFileSync } from "node:fs";
import { prepareInventoryImportSnapshot } from "./safe-snapshot";
import { contractInventoryImportSources } from "./source-migration";
import type { InventoryImportBatchDetail, InventoryImportBatchStatus } from "../read-model/queries";
import { ImportRowResolveConflict } from "../domain/row-resolve-conflict";
import { inventoryImportBatchRoutes } from "./route";
import type { InventoryApiEnv } from "../../../api";
import { createInventoryMutationRuntime } from "../../../support/runtime-support/mutation-attempt";
import { createInventoryStockReservations } from "../../inventory-items/api/stock-reservations";

type StoredBatch = Readonly<{
  batch_id: string;
  account_id: string;
  status: InventoryImportBatchStatus;
  source_key: string;
  adapter_version: number;
  quantity_mode: "add" | "replace";
  default_storage_location_id: string | null;
  total_count: number;
  accepted_count: number;
  rejected_count: number;
  committed_count: number;
  created_at: string;
  updated_at: string;
  connector_shadow?: Readonly<{ captured_at: string; superseded: boolean }> | null;
}>;

type StoredRow = Readonly<{
  row_id: string;
  batch_id: string;
  row_number: number;
  status: "accepted" | "rejected" | "committed";
  raw_row: Readonly<Record<string, string>>;
  external_reference: unknown;
  row_fingerprint: string;
  quantity_mode: "add" | "replace";
  quantity_delta: number | null;
  set_quantity: number | null;
  source_price_amount: string | null;
  resolution_status: "native" | "resolved" | "unresolved";
  catalog_item_id: string | null;
  product_id: string | null;
  selected_options: readonly InventorySelectedOptionEntry[];
  storage_location_id: string | null;
  total_quantity: number | null;
  acquisition_occurred_at: string | null;
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
  seller_sku: string | null;
  listing_price_amount: string | null;
  listing_price_currency_code: string | null;
  listing_quantity_cap: number | null;
  row_note: string | null;
  validation_errors: readonly string[];
  held_reason?: "tcgplayer_listing_review" | null;
  committed_inventory_item_id: string | null;
  committed_listing_id: string | null;
  committed_at: string | null;
  created_at: string;
  updated_at: string;
}>;

type StoredLocation = Readonly<{
  storage_location_id: string;
  account_id: string;
  name: string;
  description: string | null;
  ship_from_code: string;
  ship_from_address?: Readonly<{
    name: string;
    line1: string;
    city: string;
    state: string;
    postalCode: string;
    country: string;
  }>;
  is_archived: boolean;
  updated_at: string;
}>;

type StoredInventoryItem = Readonly<{
  item_id: string;
  account_id: string;
  catalog_catalog_item_id: string;
  product_id?: string;
  storage_location_id: string;
  total_quantity: number;
  selected_options: readonly InventorySelectedOptionEntry[];
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
  held_quantity?: number;
  updated_at: string;
}>;

type StoredAccountSkuMapping = Readonly<{
  mapping_id: string;
  account_id: string;
  seller_sku: string;
  normalized_seller_sku: string;
  catalog_item_id: string;
  selected_options: readonly InventorySelectedOptionEntry[];
  updated_at: string;
}>;

const now = "2026-05-09T00:00:00.000Z";

const unusablePrice =
  "We can't use this price. Write it as a number above 0 with at most two decimals, such as 10.50 or 1,050.00.";
const missingCurrency = "This price needs a currency. Put a code such as USD in the file's Currency column.";
const invalidCurrency =
  "The currency for this price isn't valid. Put a three-letter code such as USD in the file's Currency column.";

/** Mirrors the `to_char(... 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` row_version projection. */
function rowVersionOf(updatedAt: string) {
  return new Date(updatedAt).toISOString().replace(/Z$/, "000Z");
}

function rowFacts(
  detail: Readonly<{ rows: readonly { row_id: string; row_version: string; row_fingerprint: string }[] }>,
  rowId: string,
) {
  const row = detail.rows.find((candidate) => candidate.row_id === rowId);
  if (!row) throw new Error(`Fixture row ${rowId} is missing.`);
  return { expectedRowVersion: row.row_version, expectedRowFingerprint: row.row_fingerprint };
}

const productSchema = {
  canonicalDimensionOrder: [{ dimensionId: "condition", dimensionName: "Condition" }],
  dimensions: [
    {
      dimensionId: "condition",
      dimensionName: "Condition",
      required: true,
      appliesWhen: [],
      allowedOptions: [{ optionId: "near_mint", code: "NM", label: "Near Mint" }],
    },
  ],
} satisfies InventoryProductSchema;

const formConditionProductSchema = {
  canonicalDimensionOrder: [
    { dimensionId: "dim_form", dimensionName: "Form" },
    { dimensionId: "dim_condition", dimensionName: "Condition" },
  ],
  dimensions: [
    {
      dimensionId: "dim_form",
      dimensionName: "Form",
      required: true,
      appliesWhen: [],
      allowedOptions: [
        { optionId: "opt_raw", code: "raw", label: "Raw" },
        { optionId: "opt_graded", code: "graded", label: "Graded" },
      ],
    },
    {
      dimensionId: "dim_condition",
      dimensionName: "Condition",
      required: true,
      appliesWhen: [{ dimensionId: "dim_form", optionIds: ["opt_raw"] }],
      allowedOptions: [
        { optionId: "opt_near_mint", code: "near-mint", label: "Near Mint" },
        { optionId: "opt_damaged", code: "damaged", label: "Damaged" },
      ],
    },
  ],
} satisfies InventoryProductSchema;

class ImportBatchDb implements PgQueryable {
  public readonly queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  public readonly batches = new Map<string, StoredBatch>();
  public rows: StoredRow[] = [];
  public readonly locations = new Map<string, StoredLocation>();
  public readonly items = new Map<string, StoredInventoryItem>();
  public accountSkuMappings: StoredAccountSkuMapping[] = [];
  public channelSkuLinks: Array<Record<string, unknown> & { account_id: string; sku_id: string }> = [];
  /** Batches with a connector-shadow marker, as the commit guard reads them. */
  public shadowMarkers = new Set<string>();
  private resolveWrites = 0;

  public async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    this.queries.push({ sql, values });

    if (sql.includes("FROM inventory_import_connector_shadows WHERE batch_id = $1 FOR SHARE")) {
      return this.result(this.shadowMarkers.has(String(values[0])) ? [{ "?column?": 1 } as Row] : []);
    }

    if (sql.includes("inventory_channel_sku_fences")) {
      return this.result([]);
    }

    if (sql.includes("FROM inventory_channel_sku_links")) {
      const skuIds = values[1] as readonly string[];
      const rows = this.channelSkuLinks.filter(
        (link) => link.account_id === String(values[0]) && skuIds.includes(link.sku_id),
      );
      return this.result(rows as Row[]);
    }

    if (sql.includes("FROM inventory_import_account_sku_mappings")) {
      const accountId = String(values[0]);
      const normalizedSellerSku = String(values[1]);
      const rows = this.accountSkuMappings
        .filter((mapping) => mapping.account_id === accountId && mapping.normalized_seller_sku === normalizedSellerSku)
        .sort(
          (left, right) =>
            right.updated_at.localeCompare(left.updated_at) ||
            left.seller_sku.localeCompare(right.seller_sku) ||
            left.catalog_item_id.localeCompare(right.catalog_item_id),
        );
      return this.result(rows as Row[]);
    }

    if (sql.includes("UPDATE inventory_import_account_sku_mappings")) {
      const mappingId = String(values[0]);
      const accountId = String(values[5]);
      this.accountSkuMappings = this.accountSkuMappings.map((mapping) =>
        mapping.mapping_id === mappingId && mapping.account_id === accountId
          ? {
              ...mapping,
              seller_sku: String(values[1]),
              normalized_seller_sku: String(values[2]),
              catalog_item_id: String(values[3]),
              selected_options: JSON.parse(String(values[4])) as InventorySelectedOptionEntry[],
              updated_at: now,
            }
          : mapping,
      );
      return this.result([]);
    }

    if (sql.includes("INSERT INTO inventory_import_account_sku_mappings")) {
      this.accountSkuMappings = [
        ...this.accountSkuMappings,
        {
          mapping_id: String(values[0]),
          account_id: String(values[1]),
          seller_sku: String(values[2]),
          normalized_seller_sku: String(values[3]),
          catalog_item_id: String(values[4]),
          selected_options: JSON.parse(String(values[5])) as InventorySelectedOptionEntry[],
          updated_at: now,
        },
      ];
      return this.result([]);
    }

    if (sql.includes("FROM inventory_storage_locations") && sql.includes("storage_location_id = $1")) {
      const location = this.locations.get(String(values[0]));
      const rows = location && (!values[1] || location.account_id === values[1]) ? [location] : [];
      return this.result(rows as Row[]);
    }

    if (sql.includes("FROM inventory_storage_locations") && sql.includes("account_id = $1")) {
      const accountId = String(values[0]);
      const rows = [...this.locations.values()]
        .filter((location) => location.account_id === accountId)
        .filter((location) => !sql.includes("is_archived = false") || !location.is_archived)
        .sort(
          (left, right) => Number(left.is_archived) - Number(right.is_archived) || left.name.localeCompare(right.name),
        );
      return this.result(rows as Row[]);
    }

    if (sql.includes("FROM inventory_items AS item") && sql.includes("AS catalog_item_id")) {
      const accountId = String(values[0]);
      const rows = [...this.items.values()]
        .filter((item) => item.account_id === accountId)
        .sort(
          (left, right) => right.updated_at.localeCompare(left.updated_at) || left.item_id.localeCompare(right.item_id),
        )
        .map((item) => ({
          catalog_item_id: item.catalog_catalog_item_id,
          storage_location_id: item.storage_location_id,
          total_quantity: item.total_quantity,
          selected_options: item.selected_options,
          acquisition_cost_amount: item.acquisition_cost_amount,
          acquisition_cost_currency_code: item.acquisition_cost_currency_code,
        }));
      return this.result(rows as Row[]);
    }

    // The per-stock lock, and the items an import created that the stock list doesn't show: none here.
    if (
      sql.includes("pg_advisory_xact_lock") ||
      sql.includes("AS import_row ON import_row.batch_id = batch.batch_id")
    ) {
      return this.result([]);
    }

    if (sql.includes("JOIN inventory_items AS item")) {
      const targets = JSON.parse(String(values[1])) as readonly {
        catalog_item_id: string;
        product_id: string;
        storage_location_id: string;
      }[];
      const rows = targets.flatMap((target) =>
        this.itemsFor(String(values[0]), target).map((item) => ({
          ...target,
          item_id: item.item_id,
          total_quantity: item.total_quantity,
          held_quantity: item.held_quantity ?? 0,
        })),
      );
      return this.result(rows as Row[]);
    }

    if (sql.includes("WITH replacing AS")) {
      const replacing = this.rows.filter(
        (row) => row.batch_id === values[0] && row.quantity_mode === "replace" && row.status !== "rejected",
      );
      const sameStock = (left: StoredRow, right: StoredRow) =>
        left.catalog_item_id === right.catalog_item_id &&
        left.product_id === right.product_id &&
        left.storage_location_id === right.storage_location_id;
      const rows = replacing
        .filter(
          (row) =>
            replacing.filter((other) => sameStock(row, other)).length > 1 ||
            this.itemsFor(String(values[1]), row).length > 1,
        )
        .map((row) => ({ ...row }));
      return this.result(rows as unknown as Row[]);
    }

    if (sql.includes("SELECT 1 FROM inventory_import_batch_rows")) {
      const rowIds = values[1] as readonly string[];
      return this.result(
        this.rows.filter((row) => rowIds.includes(row.row_id) && row.status === "committed") as unknown as Row[],
      );
    }

    if (sql.includes("INSERT INTO inventory_import_batches")) {
      const batch = {
        batch_id: String(values[0]),
        account_id: String(values[1]),
        status: "uploaded",
        source_key: values[2] as StoredBatch["source_key"],
        adapter_version: Number(values[3]),
        quantity_mode: values[4] as StoredBatch["quantity_mode"],
        default_storage_location_id: typeof values[5] === "string" ? values[5] : null,
        total_count: 0,
        accepted_count: 0,
        rejected_count: 0,
        committed_count: 0,
        created_at: now,
        updated_at: now,
      } satisfies StoredBatch;
      this.batches.set(batch.batch_id, batch);
      return this.result([]);
    }

    if (sql.includes("INSERT INTO inventory_import_batch_rows")) {
      this.rows = [
        ...this.rows,
        {
          row_id: String(values[0]),
          batch_id: String(values[1]),
          row_number: Number(values[2]),
          status: values[3] as StoredRow["status"],
          raw_row: JSON.parse(String(values[4])) as Record<string, string>,
          external_reference: typeof values[5] === "string" ? JSON.parse(String(values[5])) : null,
          row_fingerprint: String(values[6]),
          quantity_mode: values[7] as StoredRow["quantity_mode"],
          quantity_delta: typeof values[8] === "number" ? values[8] : null,
          set_quantity: typeof values[9] === "number" ? values[9] : null,
          source_price_amount: typeof values[10] === "string" ? values[10] : null,
          resolution_status: values[11] as StoredRow["resolution_status"],
          catalog_item_id: typeof values[12] === "string" ? values[12] : null,
          product_id: typeof values[13] === "string" ? values[13] : null,
          selected_options: JSON.parse(String(values[14])) as InventorySelectedOptionEntry[],
          storage_location_id: typeof values[15] === "string" ? values[15] : null,
          total_quantity: typeof values[16] === "number" ? values[16] : null,
          acquisition_occurred_at: typeof values[17] === "string" ? new Date(values[17]).toISOString() : null,
          acquisition_cost_amount: typeof values[18] === "string" ? values[18] : null,
          acquisition_cost_currency_code:
            typeof (JSON.parse(String(values[4])) as Record<string, unknown>).acquisitionCostCurrencyCode === "string"
              ? String((JSON.parse(String(values[4])) as Record<string, unknown>).acquisitionCostCurrencyCode)
              : null,
          seller_sku: typeof values[19] === "string" ? values[19] : null,
          listing_price_amount: typeof values[20] === "string" ? values[20] : null,
          listing_price_currency_code:
            typeof (JSON.parse(String(values[4])) as Record<string, unknown>).listingPriceCurrencyCode === "string"
              ? String((JSON.parse(String(values[4])) as Record<string, unknown>).listingPriceCurrencyCode)
              : null,
          listing_quantity_cap: typeof values[21] === "number" ? values[21] : null,
          row_note: typeof values[22] === "string" ? values[22] : null,
          validation_errors: JSON.parse(String(values[23])) as string[],
          held_reason: (values[24] ?? null) as StoredRow["held_reason"],
          committed_inventory_item_id: null,
          committed_listing_id: null,
          committed_at: null,
          created_at: now,
          updated_at: now,
        },
      ];
      return this.result([]);
    }

    if (sql.includes("UPDATE inventory_import_batches AS batch")) {
      this.refreshBatch(String(values[0]));
      return this.result([]);
    }

    if (sql.includes("UPDATE inventory_import_batch_rows") && sql.includes("resolution_status = 'resolved'")) {
      const rowId = String(values[0]);
      // Each fence predicate applies only when the SQL carries it, so a mutant that drops one is observable.
      const fenced = (row: StoredRow) =>
        row.row_id === rowId &&
        row.batch_id === values[20] &&
        (!sql.includes("status <> 'committed'") || row.status !== "committed") &&
        (!sql.includes("updated_at = $22::timestamptz") || rowVersionOf(row.updated_at) === values[21]) &&
        (!sql.includes("row_fingerprint = $23") || row.row_fingerprint === values[22]) &&
        (!sql.includes("batch.account_id = $24") || this.batches.get(row.batch_id)?.account_id === values[23]);
      const matched = this.rows.find(fenced);
      const writtenAt = new Date(Date.parse(now) + ++this.resolveWrites).toISOString();
      this.rows = this.rows.map((row) =>
        row === matched
          ? {
              ...row,
              status: values[1] as StoredRow["status"],
              external_reference: typeof values[2] === "string" ? JSON.parse(String(values[2])) : null,
              row_fingerprint: String(values[3]),
              quantity_mode: values[4] as StoredRow["quantity_mode"],
              quantity_delta: typeof values[5] === "number" ? values[5] : null,
              set_quantity: typeof values[6] === "number" ? values[6] : null,
              source_price_amount: typeof values[7] === "string" ? values[7] : null,
              resolution_status: "resolved",
              catalog_item_id: String(values[8]),
              product_id: String(values[9]),
              selected_options: JSON.parse(String(values[10])) as InventorySelectedOptionEntry[],
              storage_location_id: String(values[11]),
              total_quantity: typeof values[12] === "number" ? values[12] : null,
              acquisition_occurred_at: typeof values[13] === "string" ? new Date(values[13]).toISOString() : null,
              acquisition_cost_amount: typeof values[14] === "string" ? values[14] : null,
              seller_sku: typeof values[15] === "string" ? values[15] : null,
              listing_price_amount: typeof values[16] === "string" ? values[16] : null,
              listing_quantity_cap: typeof values[17] === "number" ? values[17] : null,
              row_note: typeof values[18] === "string" ? values[18] : null,
              validation_errors: JSON.parse(String(values[19])) as string[],
              updated_at: writtenAt,
            }
          : row,
      );
      return this.result(matched ? ([{ row_id: rowId }] as unknown as Row[]) : []);
    }

    if (sql.includes("UPDATE inventory_import_batch_rows") && sql.includes("jsonb_to_recordset")) {
      const refusals = JSON.parse(String(values[1])) as { row_id: string; message: string }[];
      const refused = new Map(refusals.map((refusal) => [refusal.row_id, refusal.message]));
      const matched = this.rows.filter(
        (row) => row.batch_id === values[0] && row.status === "accepted" && refused.has(row.row_id),
      );
      this.rows = this.rows.map((row) =>
        matched.includes(row)
          ? { ...row, status: "rejected", validation_errors: [refused.get(row.row_id)!], updated_at: now }
          : row,
      );
      return this.result(matched as Row[]);
    }

    if (sql.includes("UPDATE inventory_import_batch_rows")) {
      const rowId = String(values[0]);
      this.rows = this.rows.map((row) =>
        row.row_id === rowId
          ? {
              ...row,
              status: "committed",
              committed_inventory_item_id: String(values[1]),
              committed_listing_id: typeof values[2] === "string" ? values[2] : null,
              committed_at: row.committed_at ?? String(values[3] ?? now),
              updated_at: now,
            }
          : row,
      );
      return this.result([]);
    }

    if (sql.includes("INSERT INTO inventory_import_draft_listing_outbox")) {
      return this.result([]);
    }

    if (sql.includes("FROM inventory_import_batches") && sql.includes("COUNT(*)")) {
      const accountId = String(values[0]);
      return this.result([
        {
          count: String([...this.batches.values()].filter((batch) => batch.account_id === accountId).length),
        } as Row,
      ]);
    }

    if (sql.includes("FROM inventory_import_batches") && sql.includes("WHERE batch_id = $1")) {
      const batch = this.batches.get(String(values[0]));
      const rows = batch && batch.account_id === values[1] ? [batch] : [];
      return this.result(rows as Row[]);
    }

    if (
      sql.includes("FROM inventory_import_batch_rows") &&
      (sql.includes("WHERE batch_id = $1") ||
        sql.includes("WHERE rows.batch_id = $1") ||
        sql.includes("WHERE import_row.batch_id = $1"))
    ) {
      const rows = this.rows
        .filter((row) => row.batch_id === values[0])
        .sort((left, right) => left.row_number - right.row_number)
        .map((row) => (sql.includes("AS row_version") ? { ...row, row_version: rowVersionOf(row.updated_at) } : row));
      return this.result(
        (sql.includes("LIMIT $2 OFFSET $3")
          ? rows.slice(Number(values[2]), Number(values[2]) + Number(values[1]))
          : rows) as Row[],
      );
    }

    // No fixture item has a name yet, as when Inventory has not received it from Catalog.
    if (sql.includes("FROM inventory_catalog_items")) {
      return this.result([]);
    }

    if (sql.includes("FROM inventory_import_batches")) {
      const accountId = String(values[0]);
      const rows = [...this.batches.values()].filter((batch) => batch.account_id === accountId);
      return this.result(rows as Row[]);
    }

    throw new Error(`Unexpected import batch query: ${sql}`);
  }

  private itemsFor(
    accountId: string,
    target: Readonly<{ catalog_item_id: string | null; product_id: string | null; storage_location_id: string | null }>,
  ) {
    return [...this.items.values()].filter(
      (item) =>
        item.account_id === accountId &&
        item.catalog_catalog_item_id === target.catalog_item_id &&
        (item.product_id === undefined || item.product_id === target.product_id) &&
        item.storage_location_id === target.storage_location_id,
    );
  }

  private refreshBatch(batchId: string) {
    const batch = this.batches.get(batchId);
    if (!batch) {
      return;
    }

    const rows = this.rows.filter((row) => row.batch_id === batchId);
    const acceptedCount = rows.filter((row) => row.status === "accepted" || row.status === "committed").length;
    const committedCount = rows.filter((row) => row.status === "committed").length;
    const rejectedCount = rows.filter((row) => row.status === "rejected").length;
    this.batches.set(batchId, {
      ...batch,
      total_count: rows.length,
      accepted_count: acceptedCount,
      rejected_count: rejectedCount,
      committed_count: committedCount,
      status: rows.length > 0 && acceptedCount > 0 && committedCount === acceptedCount ? "committed" : "uploaded",
      updated_at: now,
    });
  }

  private result<Row>(rows: Row[]): PgQueryResult<Row> {
    return { rows, rowCount: rows.length };
  }
}

function catalogServices(): InventoryCatalogItemServices {
  return {
    getExternalProductReference: async (providerKey, externalKey) => {
      if (
        (providerKey === "tcgplayer" && externalKey === "sku:tcg_sku_1") ||
        (providerKey === "shopify" && externalKey === "variant:987")
      ) {
        return {
          provider_key: providerKey,
          external_key: externalKey,
          catalog_item_id: "cat_active",
          selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
          updated_at: now,
        };
      }

      return null;
    },
    getExternalCatalogItemReference: async (providerKey, externalKey) => {
      if (providerKey === "tcgplayer" && externalKey === "product:12345") {
        return {
          provider_key: providerKey,
          external_key: externalKey,
          catalog_item_id: "cat_active",
          updated_at: now,
        };
      }

      return null;
    },
    getCatalogItemByGtin: async (gtin) => {
      if (gtin === "00307418529636") {
        return {
          gtin,
          catalog_item_id: "cat_active",
          product_form: "booster-box",
          updated_at: now,
        };
      }

      return null;
    },
    getCatalogItem: async (itemId) => {
      if (itemId === "cat_unknown") {
        return null;
      }

      return {
        catalog_item_id: itemId,
        language_code: "en",
        title: itemId,
        subtitle: null,
        blueprint_id: null,
        status: itemId === "cat_inactive" ? "draft" : "active",
        product_schema:
          itemId === "cat_form_condition"
            ? formConditionProductSchema
            : itemId === "cat_bad_schema"
              ? { ...productSchema, canonicalDimensionOrder: [] }
              : productSchema,
        updated_at: now,
      };
    },
    projectors: [],
  };
}

function itemServices(
  onCreate: (params: Parameters<InventoryItemServices["createItem"]>[0]) => void,
  onAdjust: (params: Parameters<InventoryItemServices["adjustItem"]>[0]) => void,
): InventoryItemServices {
  return {
    commandHandler: async () => {
      throw new Error("Not used by import batch tests.");
    },
    createItem: async (params) => {
      const itemId = params.itemIdOverride ?? ("inv_generated" as InventoryItemId);
      onCreate(params);
      return { itemId, version: 1 };
    },
    adjustItem: async (params) => {
      onAdjust(params);
      return { itemId: params.itemId, version: 2 };
    },
    ensureListingStock: vi.fn(async () => undefined) as never,
    readIntakeCards: async () => [],
    previewIntakeCost: vi.fn(async () => undefined) as never,
    intakeStock: vi.fn(async () => undefined) as never,
    listItems: async () => ({ items: [], total: 0 }),
    getItem: async () => null,
    readCurrentStock: async () => {
      throw new Error("Not used by import batch tests.");
    },
    projectors: [],
  };
}

function runtime(
  db: ImportBatchDb,
  itemIds: InventoryItemId[] = [],
  adjustments: Array<Parameters<InventoryItemServices["adjustItem"]>[0]> = [],
  creations: Array<Parameters<InventoryItemServices["createItem"]>[0]> = [],
  catalogItems: InventoryCatalogItemServices = catalogServices(),
  items: InventoryItemServices = itemServices(
    (params) => {
      creations.push(params);
      itemIds.push(params.itemIdOverride ?? ("inv_generated" as InventoryItemId));
    },
    (params) => adjustments.push(params),
  ),
  staleHostPorts: object = {},
) {
  const services = createInventoryImportBatchRuntime({
    ...staleHostPorts,
    db,
    catalogItems,
    items,
  });
  const validateRow = createInventoryImportRowValidator({ db, catalogItems });
  return {
    ...services,
    // These unit tests seed review fixtures through the production validator.
    // Durable acceptance and worker transactions are exercised by the DB suite.
    createBatch: async (params: CreateInventoryImportBatch, _context: EventStoreContext) => {
      const snapshot = prepareInventoryImportSnapshot(params);
      const batchId = `imb_unit_${db.batches.size + 1}`;
      for (const sourceRow of snapshot.rows) {
        const row = await validateRow(
          params.accountId,
          sourceRow,
          snapshot.header.quantityMode,
          snapshot.header.sourceKey,
        );
        db.rows.push({
          row_id: `imr_${batchId.slice(4)}_${sourceRow.rowNumber}`,
          batch_id: batchId,
          row_number: sourceRow.rowNumber,
          status: row.status,
          raw_row: {
            ...sourceRow.rawRow,
            ...(row.acquisitionCostCurrencyCode
              ? { acquisitionCostCurrencyCode: row.acquisitionCostCurrencyCode }
              : {}),
            ...(row.listingPriceCurrencyCode ? { listingPriceCurrencyCode: row.listingPriceCurrencyCode } : {}),
          },
          external_reference: row.externalReference,
          row_fingerprint: row.rowFingerprint,
          quantity_mode: row.quantityMode,
          quantity_delta: row.quantityDelta,
          set_quantity: row.setQuantity,
          source_price_amount: row.sourcePriceAmount,
          resolution_status: row.resolutionStatus,
          catalog_item_id: row.catalogItemId,
          product_id: row.productId,
          selected_options: row.selectedOptions,
          storage_location_id: row.storageLocationId,
          total_quantity: row.totalQuantity,
          acquisition_occurred_at: row.acquisitionOccurredAt,
          acquisition_cost_amount: row.acquisitionCostAmount,
          acquisition_cost_currency_code: row.acquisitionCostCurrencyCode,
          seller_sku: row.sellerSku,
          listing_price_amount: row.listingPriceAmount,
          listing_price_currency_code: row.listingPriceCurrencyCode,
          listing_quantity_cap: row.listingQuantityCap,
          row_note: row.rowNote,
          validation_errors: row.validationErrors,
          held_reason: row.heldReason,
          committed_inventory_item_id: null,
          committed_listing_id: null,
          committed_at: null,
          created_at: now,
          updated_at: now,
        });
      }
      const rows = db.rows.filter((row) => row.batch_id === batchId);
      db.batches.set(batchId, {
        batch_id: batchId,
        account_id: params.accountId,
        status: "uploaded",
        source_key: snapshot.header.sourceKey,
        adapter_version: snapshot.header.adapterVersion,
        quantity_mode: snapshot.header.quantityMode,
        default_storage_location_id: snapshot.header.defaultStorageLocationId,
        total_count: rows.length,
        accepted_count: rows.filter((row) => row.status === "accepted").length,
        rejected_count: rows.filter((row) => row.status === "rejected").length,
        committed_count: 0,
        created_at: now,
        updated_at: now,
      });
      return (await services.getBatch(batchId, params.accountId))!;
    },
  };
}

const context = {
  tenantId: "tnt_1",
  audit: {
    performedByUserId: "usr_1",
    forAccountId: "acc_1",
  },
} as EventStoreContext;

function dbWithLocations() {
  const db = new ImportBatchDb();
  db.locations.set("loc_active", {
    storage_location_id: "loc_active",
    account_id: "acc_1",
    name: "Active shelf",
    description: null,
    ship_from_code: "CHI",
    ship_from_address: {
      name: "Seller",
      line1: "1 Main St",
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
    },
    is_archived: false,
    updated_at: now,
  });
  db.locations.set("loc_archived", {
    storage_location_id: "loc_archived",
    account_id: "acc_1",
    name: "Archived shelf",
    description: null,
    ship_from_code: "CHI",
    is_archived: true,
    updated_at: now,
  });
  db.locations.set("loc_back_room", {
    storage_location_id: "loc_back_room",
    account_id: "acc_1",
    name: "Back Room",
    description: null,
    ship_from_code: "CHI",
    is_archived: false,
    updated_at: now,
  });
  return db;
}

function addAccountSkuMapping(
  db: ImportBatchDb,
  input: Readonly<{
    mappingId?: string;
    accountId?: string;
    sellerSku: string;
    catalogItemId?: string;
    selectedOptions?: readonly InventorySelectedOptionEntry[];
  }>,
) {
  db.accountSkuMappings = [
    ...db.accountSkuMappings,
    {
      mapping_id: input.mappingId ?? `sku_map_${db.accountSkuMappings.length + 1}`,
      account_id: input.accountId ?? "acc_1",
      seller_sku: input.sellerSku,
      normalized_seller_sku: input.sellerSku.trim().toLowerCase(),
      catalog_item_id: input.catalogItemId ?? "cat_active",
      selected_options: input.selectedOptions ?? [{ dimensionId: "condition", optionId: "near_mint" }],
      updated_at: now,
    },
  ];
}

describe("inventory import batch runtime", () => {
  it("records a custom TCGplayer listing as a rejected row without aborting numeric rows", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        quantityMode: "replace",
        defaultStorageLocationId: "loc_active",
        csvText: [
          "TCGplayer Id,Product Name,Set Name,Condition,Total Quantity,TCG Marketplace Price",
          "12345,Card,Set,NM,3,1.00",
          "C-12345,Custom Bundle,Set,NM,2,2.00",
        ].join("\n"),
      },
      context,
    );
    expect(batch.rows).toHaveLength(2);
    expect(batch.rows.find((row) => row.row_number === 3)?.validation_errors).toEqual([
      "Custom TCGplayer listings have no TCGplayer SKU to link.",
    ]);
    const customRow = batch.rows.find((row) => row.row_number === 3)!;
    await expect(
      services.resolveRow(
        {
          accountId: "acc_1" as AccountId,
          batchId: batch.batch_id,
          rowId: customRow.row_id,
          ...rowFacts(batch, customRow.row_id),
          catalogItemId: "cat_reviewed",
          storageLocationId: "loc_active",
          selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        },
        context,
      ),
    ).rejects.toThrow("Custom TCGplayer listings have no TCGplayer SKU to link and cannot be manually resolved.");
  });

  it.each([
    { status: "committing", ready: 1, rollout: true, message: "Import commit is already running." },
    { status: "committed", ready: 0, rollout: true, message: "Import batch has no accepted rows waiting to commit." },
    { status: "uploaded", ready: 0, rollout: true, message: "Import batch has no accepted rows waiting to commit." },
    {
      status: "ready-to-commit",
      ready: 1,
      rollout: false,
      message: "Import stock progression is disabled; Product review remains available.",
    },
    {
      status: "expired",
      ready: 1,
      rollout: false,
      message: "Import batch expired; create a new import from the source.",
    },
    ...(["validating", "failed-safe", "ambiguous"] as const).map((status) => ({
      status,
      ready: 1,
      rollout: false,
      message: "Import validation must finish before committing rows.",
    })),
  ] as const)(
    "enqueue refusal precedes all writes: $status/$ready/$rollout",
    async ({ status, ready, rollout, message }) => {
      const db = dbWithLocations();
      const batch = await runtime(db).createBatch(
        {
          accountId: "acc_1" as AccountId,
          parsedRows: [
            {
              rowNumber: 1,
              values: {
                catalogItemId: "cat_active",
                storageLocationId: "loc_active",
                totalQuantity: "2",
                "option:condition": "near_mint",
              },
            },
          ],
        },
        context,
      );
      db.batches.set(batch.batch_id, {
        ...db.batches.get(batch.batch_id)!,
        status,
        accepted_count: ready,
        committed_count: 0,
      });
      const services = createInventoryImportBatchRuntime({
        db,
        catalogItems: catalogServices(),
        items: itemServices(
          () => undefined,
          () => undefined,
        ),
        importProductRollout: { stockProgressionEnabled: rollout },
      });
      const before = db.queries.length;
      await expect(
        services.enqueueCommitBatchJob({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context),
      ).rejects.toThrow(message);
      expect(db.queries.slice(before).every(({ sql }) => /^\s*SELECT\b/.test(sql))).toBe(true);
    },
  );

  it.each([undefined, true, false])(
    "getBatch applies the host stock-progression rollout to can_commit: %s",
    async (stockProgressionEnabled) => {
      const db = dbWithLocations();
      const batch = await runtime(db).createBatch(
        {
          accountId: "acc_1" as AccountId,
          parsedRows: [
            {
              rowNumber: 1,
              values: {
                catalogItemId: "cat_active",
                storageLocationId: "loc_active",
                totalQuantity: "2",
                "option:condition": "near_mint",
              },
            },
          ],
        },
        context,
      );
      const services = createInventoryImportBatchRuntime({
        db,
        items: itemServices(
          () => undefined,
          () => undefined,
        ),
        catalogItems: catalogServices(),
        importProductRollout: stockProgressionEnabled === undefined ? undefined : { stockProgressionEnabled },
      });
      expect(await services.getBatch(batch.batch_id, "acc_1", { limit: 0 })).toMatchObject({
        rows: [],
        can_commit: stockProgressionEnabled !== false,
        commit_ready_count: 1,
      });
    },
  );

  it.each(["native-csv", "saved-list"] as const)(
    "resolveRow answers the next needs-seller row: %s",
    async (sourceKey) => {
      const db = dbWithLocations();
      const services = runtime(db);
      const batch = await services.createBatch(
        {
          accountId: "acc_1" as AccountId,
          sourceKey,
          defaultStorageLocationId: "loc_active",
          parsedRows: Array.from({ length: 101 }, (_, index) => ({
            rowNumber: index + 1,
            values: {
              catalogItemId: index === 0 || index === 100 ? "cat_unknown" : "cat_active",
              storageLocationId: "loc_active",
              totalQuantity: "2",
              "option:condition": "near_mint",
            },
          })),
        },
        context,
      );
      const resolve = (current: typeof batch, rowId: string) =>
        services.resolveRow(
          {
            accountId: "acc_1" as AccountId,
            batchId: batch.batch_id,
            rowId,
            ...rowFacts(current, rowId),
            catalogItemId: "cat_active",
            storageLocationId: "loc_active",
            selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
          },
          context,
        );
      const next = await resolve(batch, batch.rows[0]!.row_id);
      expect(next).toMatchObject({
        next_needs_seller_row_id: `imr_${batch.batch_id.slice(4)}_101`,
        can_commit: true,
        commit_ready_count: 100,
      });
      expect(next.rows[0]?.needs_seller).toBe(false);
      // Row 101 sits beyond the first 100-row page; the resolve authority still decides it from the full batch.
      expect((await resolve(next, next.next_needs_seller_row_id!)).next_needs_seller_row_id).toBeNull();
    },
  );

  it("looks up item names to show a batch, never for a command on a whole one", async () => {
    const db = dbWithLocations();
    const accountId = "acc_1" as AccountId;
    const services = runtime(db);
    const batch = await services.createBatch(
      {
        accountId,
        defaultStorageLocationId: "loc_active",
        parsedRows: ["cat_unknown", "cat_active"].map((catalogItemId, index) => ({
          rowNumber: index + 1,
          values: {
            catalogItemId,
            storageLocationId: "loc_active",
            totalQuantity: "2",
            "option:condition": "near_mint",
          },
        })),
      },
      context,
    );
    const batchId = batch.batch_id;
    const halted = createInventoryImportBatchRuntime({
      db,
      catalogItems: catalogServices(),
      items: itemServices(
        () => undefined,
        () => undefined,
      ),
      importProductRollout: { stockProgressionEnabled: false },
    });
    /** How often the step read the batch's rows, and how often it looked up their names. */
    const reads = async (step: () => Promise<unknown>) => {
      const before = db.queries.length;
      await step();
      const count = (part: string) => db.queries.slice(before).filter(({ sql }) => sql.includes(part)).length;
      return { rows: count("WHERE import_row.batch_id = $1"), names: count("FROM inventory_catalog_items") };
    };
    const rowId = batch.rows[0]!.row_id;
    expect({
      resolve: await reads(() =>
        services.resolveRow(
          {
            accountId,
            batchId,
            rowId,
            ...rowFacts(batch, rowId),
            catalogItemId: "cat_active",
            storageLocationId: "loc_active",
            selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
          },
          context,
        ),
      ),
      enqueueCommit: await reads(() =>
        expect(halted.enqueueCommitBatchJob({ accountId, batchId }, context)).rejects.toThrow(
          "progression is disabled",
        ),
      ),
      commit: await reads(() => services.commitBatch({ accountId, batchId }, context)),
      show: await reads(() => services.getBatch(batchId, accountId)),
    }).toEqual({
      resolve: { rows: 2, names: 0 },
      enqueueCommit: { rows: 1, names: 0 },
      commit: { rows: 2, names: 0 },
      show: { rows: 1, names: 1 },
    });
  });

  const sources = inventoryImportSourceProfiles.map((profile) => profile.sourceKey);
  const cases = [
    "missing",
    "nonexistent",
    "inactive",
    "source-mismatched",
    "option-incomplete",
    "schema-invalid",
    "schema-definition-invalid",
    "complete",
  ] as const;
  function sourceValues(kind: (typeof cases)[number]): Record<string, string> {
    const values: Record<string, string> = {
      catalogItemId:
        kind === "nonexistent"
          ? "cat_unknown"
          : kind === "inactive"
            ? "cat_inactive"
            : kind === "schema-definition-invalid"
              ? "cat_bad_schema"
              : "cat_active",
      storageLocationId: "loc_active",
      totalQuantity: "2",
      Quantity: "2",
      Price: "3.00",
      Currency: "USD",
      listingPriceAmount: "3.00",
      listingPriceCurrencyCode: "USD",
      listingQuantityCap: "2",
      "option:condition": "near_mint",
      sellerSku: "review-sku",
      "Seller SKU": "review-sku",
      SKU: "review-sku",
    };
    if (kind === "missing") delete values.catalogItemId;
    if (kind === "option-incomplete") delete values["option:condition"];
    if (kind === "schema-invalid") values["option:unknown"] = "invalid";
    if (kind === "source-mismatched") values.productId = "stale_product";
    return values;
  }

  it.each(sources.flatMap((sourceKey) => cases.map((kind) => ({ sourceKey, kind }))))(
    "AC-01 $sourceKey/$kind validates final Product state and rejects the old-native behavior",
    async ({ sourceKey, kind }) => {
      const services = runtime(dbWithLocations());
      const batch = await services.createBatch(
        {
          accountId: "acc_1" as AccountId,
          sourceKey,
          defaultStorageLocationId: "loc_active",
          parsedRows: [{ rowNumber: 1, values: sourceValues(kind) }],
        },
        context,
      );
      const row = batch.rows[0]!;
      if (kind === "complete") {
        expect(row).toMatchObject({
          status: "accepted",
          product_id: "cat_active::condition:near_mint",
          resolution_status: "native",
        });
      } else {
        expect(row).toMatchObject({ status: "rejected", product_id: null, resolution_status: "unresolved" });
        expect(row.validation_errors.length).toBeGreaterThan(0);
      }
    },
  );

  it("refuses a row number that isn't one or can't be stored", async () => {
    const create = (rowNumber: number) =>
      runtime(dbWithLocations()).createBatch(
        {
          accountId: "acc_1" as AccountId,
          sourceKey: sources[0]!,
          defaultStorageLocationId: "loc_active",
          parsedRows: [{ rowNumber, values: sourceValues("complete") }],
        },
        context,
      );
    expect((await create(2_147_483_647)).rows).toHaveLength(1);
    for (const rowNumber of [2_147_483_648, 1.5, { toString: 1 } as never])
      await expect(create(rowNumber)).rejects.toThrow("Import source snapshot is invalid");
  });

  it.each(
    sources.flatMap((sourceKey) => cases.filter((kind) => kind !== "complete").map((kind) => ({ sourceKey, kind }))),
  )(
    "AC-08 $sourceKey/$kind confirms fresh selection without stale source veto; only native SKU persists",
    async ({ sourceKey, kind }) => {
      const db = dbWithLocations();
      const creations: Array<Parameters<InventoryItemServices["createItem"]>[0]> = [];
      const services = runtime(db, [], [], creations);
      const values = sourceValues(kind);
      values["option:Condition"] = "stale-duplicate";
      const batch = await services.createBatch(
        {
          accountId: "acc_1" as AccountId,
          sourceKey,
          defaultStorageLocationId: "loc_active",
          parsedRows: [{ rowNumber: 1, values }],
        },
        context,
      );
      const before = db.queries.length;
      const resolved = await services.resolveRow(
        {
          accountId: "acc_1" as AccountId,
          batchId: batch.batch_id,
          rowId: batch.rows[0]!.row_id,
          ...rowFacts(batch, batch.rows[0]!.row_id),
          catalogItemId: "cat_active",
          storageLocationId: "loc_active",
          selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        },
        context,
      );
      expect(resolved.rows[0]).toMatchObject({
        status: "accepted",
        product_id: "cat_active::condition:near_mint",
        resolution_status: "resolved",
      });
      const mappingWrites = db.queries
        .slice(before)
        .filter(({ sql }) => /(?:INSERT INTO|UPDATE) inventory_import_account_sku_mappings/.test(sql));
      expect(mappingWrites).toHaveLength(sourceKey === "native-csv" ? 1 : 0);
      await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);
      expect(creations).toHaveLength(1);
    },
  );

  it.each(sources)("AC-02 explicit %s identity performs zero candidate lookups", async (sourceKey) => {
    const db = dbWithLocations();
    const catalog = catalogServices();
    const productLookup = vi.spyOn(catalog, "getExternalProductReference");
    const itemLookup = vi.spyOn(catalog, "getExternalCatalogItemReference");
    const gtinLookup = vi.spyOn(catalog, "getCatalogItemByGtin");
    const services = runtime(db, [], [], [], catalog);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey,
        defaultStorageLocationId: "loc_active",
        parsedRows: [
          {
            rowNumber: 1,
            values: {
              ...sourceValues("complete"),
              "Product ID": "12345",
              GTIN: "00307418529636",
              "Variant Barcode": "00307418529636",
            },
          },
        ],
      },
      context,
    );
    expect(batch.rows[0]?.product_id).toBe("cat_active::condition:near_mint");
    expect(productLookup).not.toHaveBeenCalled();
    expect(itemLookup).not.toHaveBeenCalled();
    expect(gtinLookup).not.toHaveBeenCalled();
    expect(db.queries.filter(({ sql }) => sql.includes("FROM inventory_import_account_sku_mappings"))).toHaveLength(0);
  });

  it.each(["invalid-gtin", "mapped-invalid-high", "missing-high-valid-lower", "ambiguous-sku"])(
    "AC-02 ordered candidate lookup control %s",
    async (kind) => {
      const db = dbWithLocations();
      const catalog = { ...catalogServices() };
      const events: string[] = [];
      catalog.getCatalogItemByGtin = vi.fn(async (gtin) => {
        events.push(`gtin:${gtin}`);
        return null;
      });
      catalog.getExternalCatalogItemReference = vi.fn(async (_provider, key) => {
        events.push(key);
        return (key === "product:12345" && kind !== "ambiguous-sku") || key === "handle:lower"
          ? { provider_key: "tcgplayer", external_key: key, catalog_item_id: "cat_active", updated_at: now }
          : null;
      });
      catalog.getExternalProductReference = vi.fn(async (_provider, key) => {
        events.push(key);
        return kind === "mapped-invalid-high"
          ? {
              provider_key: "tcgplayer",
              external_key: key,
              catalog_item_id: "cat_inactive",
              selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
              updated_at: now,
            }
          : null;
      });
      if (kind === "ambiguous-sku") {
        addAccountSkuMapping(db, { sellerSku: "review-sku", catalogItemId: "cat_active" });
        addAccountSkuMapping(db, { sellerSku: "review-sku", catalogItemId: "cat_other" });
      }
      const sourceKey: InventoryImportSourceKey =
        kind === "invalid-gtin" || kind === "ambiguous-sku" ? "shopify-csv" : "tcgplayer-csv";
      const values = sourceValues("complete");
      delete values.catalogItemId;
      values["Product ID"] = "12345";
      values["Variant ID"] = "missing";
      values["Variant SKU"] = "review-sku";
      values["Variant Barcode"] = "00307418529635";
      values.Handle = "lower";
      const batch = await runtime(db, [], [], [], catalog).createBatch(
        {
          accountId: "acc_1" as AccountId,
          sourceKey,
          defaultStorageLocationId: "loc_active",
          parsedRows: [{ rowNumber: 1, values }],
        },
        context,
      );
      if (kind === "mapped-invalid-high" || kind === "ambiguous-sku") {
        expect(batch.rows[0]).toMatchObject({ product_id: null, resolution_status: "unresolved" });
        if (kind === "mapped-invalid-high") expect(events).not.toContain("product:12345");
        if (kind === "ambiguous-sku") {
          expect(events).not.toContain("handle:lower");
          expect(events.some((entry) => entry.startsWith("gtin:"))).toBe(false);
        }
      } else {
        expect(batch.rows[0]?.product_id).toBe("cat_active::condition:near_mint");
        expect(events).toContain("product:12345");
        expect(events.some((entry) => entry.startsWith("gtin:"))).toBe(false);
      }
    },
  );

  it("AC-02 valid GTIN precedes the stable profile order", async () => {
    const catalog = catalogServices();
    const gtin = vi.spyOn(catalog, "getCatalogItemByGtin");
    const product = vi.spyOn(catalog, "getExternalProductReference");
    const values = sourceValues("complete");
    delete values.catalogItemId;
    values["Variant ID"] = "mapped-lower";
    values["Variant Barcode"] = "00307418529636";
    const batch = await runtime(dbWithLocations(), [], [], [], catalog).createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "shopify-csv",
        defaultStorageLocationId: "loc_active",
        parsedRows: [{ rowNumber: 1, values }],
      },
      context,
    );
    expect(batch.rows[0]?.resolution_status).toBe("resolved");
    expect(gtin).toHaveBeenCalledWith("00307418529636");
    expect(product).not.toHaveBeenCalled();
  });

  it("AC-09 both live callers retain the one validator; deleting either caller fails the census", () => {
    const source = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8");
    const callerNames = ["resolveBatchRow", "processNextCreateBatchWorkUnit"];
    const census = (text: string) =>
      callerNames.every((name) => {
        const start = text.indexOf(`async function ${name}(`);
        const end = text.indexOf("\n  async function ", start + 1);
        return start >= 0 && /await validateRow\(/.test(text.slice(start, end < 0 ? undefined : end));
      });
    expect(census(source)).toBe(true);
    for (const name of callerNames) {
      const start = source.indexOf(`async function ${name}(`);
      const end = source.indexOf("\n  async function ", start + 1);
      const body = source.slice(start, end < 0 ? undefined : end);
      expect(census(source.replace(body, body.replace("await validateRow(", "await omittedValidator(")))).toBe(false);
    }
  });

  it("AC-08 native confirmation with a blank SKU never persists a mapping", async () => {
    const db = dbWithLocations();
    const services = runtime(db);
    const values = sourceValues("source-mismatched");
    delete values.sellerSku;
    delete values["Seller SKU"];
    delete values.SKU;
    const batch = await services.createBatch(
      { accountId: "acc_1" as AccountId, parsedRows: [{ rowNumber: 1, values }] },
      context,
    );
    const before = db.queries.length;
    const resolved = await services.resolveRow(
      {
        accountId: "acc_1" as AccountId,
        batchId: batch.batch_id,
        rowId: batch.rows[0]!.row_id,
        ...rowFacts(batch, batch.rows[0]!.row_id),
        catalogItemId: "cat_active",
        storageLocationId: "loc_active",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
      },
      context,
    );
    expect(resolved.rows[0]?.status).toBe("accepted");
    expect(
      db.queries
        .slice(before)
        .filter(({ sql }) => /(?:INSERT INTO|UPDATE) inventory_import_account_sku_mappings/.test(sql)),
    ).toHaveLength(0);
  });
  it("creates the Product resolution scan index only through the concurrent migration", () => {
    expect(inventoryImportBatchSchemaSql).not.toContain("inventory_import_batch_rows_product_resolution_scan_idx");
    const migration = inventoryImportBatchSchemaMigrations.find(
      ({ migrationId }) => migrationId === "20261006_inventory_import_product_resolution_scan",
    );
    expect(migration?.statements).toEqual([
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS inventory_import_batch_rows_product_resolution_scan_idx
  ON inventory_import_batch_rows (created_at, row_id)
  WHERE status = 'rejected' AND committed_at IS NULL`,
    ]);
  });

  it("issue-10918 creates the draft handoff scan indexes only through the concurrent migration", () => {
    expect(inventoryImportBatchSchemaSql).not.toContain("inventory_import_batch_rows_handoff_scan_idx");
    expect(inventoryImportBatchSchemaSql).not.toContain("inventory_import_draft_listing_outbox_lineage_idx");
    const migration = inventoryImportBatchSchemaMigrations.find(
      ({ migrationId }) => migrationId === "20261101_inventory_import_draft_handoff_scan",
    );
    expect(migration?.dataStep).toBeUndefined();
    expect(migration?.statements).toEqual([
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS inventory_import_batch_rows_handoff_scan_idx
  ON inventory_import_batch_rows (created_at, row_id)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS inventory_import_draft_listing_outbox_lineage_idx
  ON inventory_import_draft_listing_outbox (created_at, message_id)`,
    ]);
  });

  it("expands safe readers without recreating contracted private upload columns", () => {
    expect(inventoryImportBatchSchemaSql).not.toMatch(/\b(?:csv_text|parsed_rows|source_filename)\b/);
    expect(inventoryImportBatchSchemaSql).toContain("ADD COLUMN IF NOT EXISTS snapshot_version integer NULL");
    expect(inventoryImportBatchSchemaSql).toContain("ADD COLUMN IF NOT EXISTS seller_sku text NULL");
    expect(inventoryImportBatchSchemaSql).toContain(
      "ADD COLUMN IF NOT EXISTS listing_price_amount numeric(12, 2) NULL",
    );
    expect(inventoryImportBatchSchemaSql).toContain("ADD COLUMN IF NOT EXISTS committed_listing_id text NULL");
    expect(inventoryImportBatchSchemaSql).toContain("CREATE TABLE IF NOT EXISTS inventory_import_account_sku_mappings");
    expect(inventoryImportBatchSchemaSql).toContain("inventory_import_account_sku_mappings_lookup_idx");
  });

  it("drops the raw-source columns only in the ledgered contraction after the safe-snapshot readers", () => {
    const migrationIds = inventoryImportBatchSchemaMigrations.map(({ migrationId }) => migrationId);
    const contraction =
      inventoryImportBatchSchemaMigrations[migrationIds.indexOf("20261016_inventory_import_safe_snapshots") + 1];
    expect(contraction?.migrationId).toBe("20261020_inventory_import_raw_source_contraction");
    expect(contraction?.dataStep).toBe(contractInventoryImportSources);
    expect(contraction?.statements.map((sql) => sql.replace(/\s+/g, " ").trim())).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      "ALTER TABLE inventory_import_batch_job_inputs DROP COLUMN IF EXISTS csv_text, DROP COLUMN IF EXISTS parsed_rows, DROP COLUMN IF EXISTS source_filename",
      "ALTER TABLE inventory_import_batches DROP COLUMN IF EXISTS source_filename",
    ]);
    for (const migration of inventoryImportBatchSchemaMigrations.filter((candidate) => candidate !== contraction))
      expect(migration.statements.join("\n")).not.toMatch(/\b(?:csv_text|parsed_rows|source_filename)\b/);
  });

  it("names a dropped raw-source column in no runtime SQL", () => {
    for (const file of [
      "./runtime.ts",
      "./source-migration.ts",
      "../read-model/queries.ts",
      "../read-model/seller-attention-source.ts",
    ]) {
      const literals = readFileSync(new URL(file, import.meta.url), "utf8").match(/`[^`]*`|"(?:[^"\\\n]|\\.)*"/g) ?? [];
      expect(
        literals.filter(
          (text) =>
            /\b(?:SELECT|INSERT|UPDATE|DELETE|ALTER)\b/.test(text) &&
            /\b(?:csv_text|parsed_rows|source_filename)\b/.test(text),
        ),
        file,
      ).toEqual([]);
    }
  });

  it("never contracts import sources from a worker poll", async () => {
    const statements: string[] = [];
    const query = (async (sql: string) => {
      statements.push(sql);
      return { rows: [], rowCount: 0 };
    }) as PgQueryable["query"];
    const services = runtime({ query, connect: async () => ({ query, release: () => undefined }) } as never);

    expect(await services.processNextImportBatchJob({ claimOwnerId: "poll-synthetic", claimTtlMs: 30_000 })).toBe(0);

    expect(statements.length).toBeGreaterThan(0);
    expect(
      statements.filter((sql) => /inventory-import-source-cutover|information_schema|\bLOCK\s+TABLE\b/i.test(sql)),
    ).toEqual([]);
  });

  it("only defers parent job reconciliation while create work-unit capacity is exhausted", () => {
    expect(shouldDeferImportBatchParentClaimForCreateUnitMiss("workflow_budget_exhausted")).toBe(true);
    expect(shouldDeferImportBatchParentClaimForCreateUnitMiss("job_budget_exhausted")).toBe(true);
    expect(shouldDeferImportBatchParentClaimForCreateUnitMiss("none_available")).toBe(false);
    expect(shouldDeferImportBatchParentClaimForCreateUnitMiss("claimed")).toBe(false);
    expect(shouldDeferImportBatchParentClaimForCreateUnitMiss(undefined)).toBe(false);
  });

  it("does not touch import storage or claim more work after shutdown", async () => {
    const db = dbWithLocations();
    const query = vi.spyOn(db, "query");
    const services = runtime(db);
    const controller = new AbortController();
    controller.abort();
    expect(
      await services.processNextImportBatchJob({
        claimOwnerId: "stopped",
        claimTtlMs: 30_000,
        signal: controller.signal,
      }),
    ).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it("compares retried staged input independently of JSON object key order", () => {
    const base = {
      accountId: "acc_1" as AccountId,
      sourceKey: "saved-list" as const,
      quantityMode: "add" as const,
    };
    const original = serializeCreateBatchInputForIdempotency({
      ...base,
      parsedRows: [{ rowNumber: 1, values: { sourceLineId: "sll_1", totalQuantity: "2" } }],
    });
    const jsonbReload = serializeCreateBatchInputForIdempotency({
      ...base,
      parsedRows: [{ rowNumber: 1, values: { totalQuantity: "2", sourceLineId: "sll_1" } }],
    });

    expect(jsonbReload).toBe(original);
  });

  it("rejects empty queued import validation before staging a durable job", async () => {
    const services = runtime(dbWithLocations());

    await expect(
      services.enqueueCreateBatchJob(
        {
          accountId: "acc_1" as AccountId,
          csvText: "catalogItemId,storageLocationId,totalQuantity,option:condition\n",
        },
        context,
      ),
    ).rejects.toThrow("Import CSV must include at least one row.");
  });

  it("rejects Saved List imports outside the authorized account", async () => {
    const services = runtime(dbWithLocations());
    const wrongAccountContext: EventStoreContext = {
      tenantId: "tnt_1" as never,
      audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_other" as AccountId },
    };

    await expect(
      services.createSavedListImportBatch(
        {
          requestId: "request_1",
          accountId: "acc_1" as AccountId,
          source: { sourceKind: "saved-list", listId: "svl_1", listVersion: 1, lines: [] },
        },
        wrongAccountContext,
      ),
    ).rejects.toThrow("does not match the authorized account");
  });

  it("routes Saved List rows with no location through canonical review and row repair", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "saved-list",
        quantityMode: "add",
        parsedRows: [
          {
            rowNumber: 1,
            values: {
              sourceListId: "svl_1",
              sourceListVersion: "4",
              sourceLineId: "sll_1",
              sourceRowId: "saved-list:svl_1:v4:sll_1",
              catalogItemId: "cat_active",
              productId: "cat_active::condition:near_mint",
              totalQuantity: "2",
              "option:condition": "near_mint",
            },
          },
        ],
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "rejected",
      catalog_item_id: "cat_active",
      product_id: "cat_active::condition:near_mint",
      acquisition_cost_amount: null,
    });
    expect(batch.rows[0]?.validation_errors).toContain("storageLocationId or defaultStorageLocationId is required.");

    const repaired = await services.resolveRow(
      {
        batchId: batch.batch_id,
        rowId: batch.rows[0]!.row_id,
        ...rowFacts(batch, batch.rows[0]!.row_id),
        accountId: "acc_1" as AccountId,
        catalogItemId: "cat_active",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        storageLocationId: "loc_active",
      },
      context,
    );
    expect(repaired.rows[0]).toMatchObject({ status: "accepted", storage_location_id: "loc_active" });
  });

  it("keeps changed Saved List Product evidence in review", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "saved-list",
        quantityMode: "add",
        parsedRows: [
          {
            rowNumber: 1,
            values: {
              sourceListId: "svl_1",
              sourceListVersion: "4",
              sourceLineId: "sll_1",
              sourceRowId: "saved-list:svl_1:v4:sll_1",
              catalogItemId: "cat_active",
              productId: "stale_product",
              storageLocationId: "loc_active",
              totalQuantity: "2",
              "option:condition": "near_mint",
            },
          },
        ],
      },
      context,
    );

    expect(batch.rows[0]?.status).toBe("rejected");
    expect(batch.rows[0]?.validation_errors).toContain(
      "The source Product no longer matches the current Catalog selection.",
    );
  });

  it("builds native CSV templates from account active storage locations only", async () => {
    const services = runtime(dbWithLocations());

    const template = await services.getNativeCsvTemplate({ accountId: "acc_1" as AccountId });

    expect(template).toContain(
      "catalogItemId,storageLocationId,totalQuantity,acquisitionOccurredAt,option:form,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote",
    );
    expect(template).toContain("loc_active");
    expect(template).toContain("Example for Active shelf");
    expect(template).not.toContain("loc_archived");
  });

  it("exports current account inventory in native CSV import format", async () => {
    const db = dbWithLocations();
    db.items.set("inv_1", {
      item_id: "inv_1",
      account_id: "acc_1",
      catalog_catalog_item_id: "cat_active",
      storage_location_id: "loc_active",
      total_quantity: 6,
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
      acquisition_cost_amount: "1.25",
      acquisition_cost_currency_code: "CAD",
      updated_at: now,
    });
    db.items.set("inv_other", {
      item_id: "inv_other",
      account_id: "acc_other",
      catalog_catalog_item_id: "cat_other",
      storage_location_id: "loc_active",
      total_quantity: 99,
      selected_options: [],
      acquisition_cost_amount: null,
      acquisition_cost_currency_code: null,
      updated_at: now,
    });
    const services = runtime(db);

    const csv = await services.getNativeCsvExport({ accountId: "acc_1" as AccountId });

    expect(csv).toBe(
      [
        "catalogItemId,storageLocationId,totalQuantity,acquisitionOccurredAt,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap,rowNote",
        "cat_active,loc_active,6,,near_mint,1.25,CAD,,,,,",
      ].join("\n"),
    );
    expect(csv).not.toContain("cat_other");
  });

  it("accepts valid dynamic option rows and rejects row-level validation failures", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceFilename: "stock.csv",
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
          "cat_active,loc_active,2,near_mint,1.25,CAD,4.50,USD,1",
          "cat_unknown,loc_active,2,near_mint,,,,,",
          "cat_inactive,loc_active,2,near_mint,,,,,",
          "cat_active,loc_active,2,bad_option,,,,,",
          "cat_active,loc_archived,2,near_mint,,,,,",
          "cat_active,loc_active,0,near_mint,,,,,",
          "cat_active,loc_active,2,near_mint,bad-money,CAD,,,",
          "cat_active,loc_active,2,near_mint,,,4.50,,",
          "cat_active,loc_active,2,near_mint,,,4.50,US,1",
          "cat_active,loc_active,2,near_mint,1.25,,,,",
          "cat_active,loc_active,2,near_mint,1.25,cad,,,",
        ].join("\n"),
      },
      context,
    );

    expect(batch.total_count).toBe(11);
    expect(batch.accepted_count).toBe(1);
    expect(batch.rejected_count).toBe(10);
    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      product_id: "cat_active::condition:near_mint",
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
      acquisition_cost_amount: "1.25",
      acquisition_cost_currency_code: "CAD",
      listing_price_amount: "4.50",
      listing_price_currency_code: "USD",
      listing_quantity_cap: 1,
    });
    expect(batch.rows.slice(1).flatMap((row) => row.validation_errors)).toEqual(
      expect.arrayContaining([
        "Catalog item was not found.",
        "Catalog item must be active.",
        "Selected options must use an allowed option for Condition.",
        "Storage location is archived.",
        "add imports require totalQuantity to be a non-zero whole number.",
        "acquisitionCostAmount must be a zero-or-greater amount with at most two decimals.",
        "acquisitionCostAmount and acquisitionCostCurrencyCode must be supplied together.",
        "acquisitionCostCurrencyCode must be an uppercase three-letter ISO-4217 code.",
        "listingQuantityCap is required when listingPriceAmount is set.",
        "listingPriceCurrencyCode is required when listingPriceAmount is set.",
        "listingPriceCurrencyCode must be a three-letter ISO-4217 code.",
      ]),
    );
  });

  it("accepts native option columns that use visible dimension and option labels", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:form,option:condition,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
          "cat_form_condition,loc_active,1,Raw,Damaged,5.55,USD,1",
          "cat_form_condition,loc_active,2,Raw,Near Mint,6.66,USD,1",
          "cat_unknown,loc_active,3,Raw,Near Mint,7.77,USD,1",
        ].join("\n"),
      },
      context,
    );

    expect(batch).toMatchObject({
      total_count: 3,
      accepted_count: 2,
      rejected_count: 1,
    });
    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      product_id: "cat_form_condition::dim_form:opt_raw|dim_condition:opt_damaged",
      selected_options: [
        { dimensionId: "dim_form", optionId: "opt_raw" },
        { dimensionId: "dim_condition", optionId: "opt_damaged" },
      ],
      listing_price_amount: "5.55",
      listing_price_currency_code: "USD",
      listing_quantity_cap: 1,
    });
    expect(batch.rows[1]).toMatchObject({
      status: "accepted",
      product_id: "cat_form_condition::dim_form:opt_raw|dim_condition:opt_near_mint",
      selected_options: [
        { dimensionId: "dim_form", optionId: "opt_raw" },
        { dimensionId: "dim_condition", optionId: "opt_near_mint" },
      ],
      listing_price_amount: "6.66",
      listing_price_currency_code: "USD",
      listing_quantity_cap: 1,
    });
    expect(batch.rows[2]).toMatchObject({
      status: "rejected",
      validation_errors: ["Catalog item was not found."],
    });
  });

  it("accepts storage location labels when storageLocationId is omitted", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,storageLocation,totalQuantity,option:condition",
          "cat_active,Active shelf,2,near_mint",
        ].join("\n"),
      },
      context,
    );

    expect(batch).toMatchObject({
      accepted_count: 1,
      rejected_count: 0,
    });
    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      storage_location_id: "loc_active",
    });
  });

  it("matches friendly storage location headers in any case", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,Storage Location Name,totalQuantity,option:condition",
          "cat_active,back room,2,near_mint",
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      storage_location_id: "loc_back_room",
    });
  });

  it("rejects unknown storage location labels with valid active choices", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["catalogItemId,Location,totalQuantity,option:condition", "cat_active,Missing shelf,2,near_mint"].join(
          "\n",
        ),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "rejected",
      storage_location_id: null,
      validation_errors: [
        "Storage location 'Missing shelf' was not found. Valid active storage locations: Active shelf, Back Room.",
      ],
    });
  });

  it("rejects ambiguous duplicate storage location labels", async () => {
    const db = dbWithLocations();
    db.locations.set("loc_active_duplicate", {
      storage_location_id: "loc_active_duplicate",
      account_id: "acc_1",
      name: "Active Shelf",
      description: null,
      ship_from_code: "CHI",
      is_archived: false,
      updated_at: now,
    });
    const services = runtime(db);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,Location Name,totalQuantity,option:condition",
          "cat_active,active shelf,2,near_mint",
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "rejected",
      storage_location_id: null,
      validation_errors: ["Storage location 'active shelf' is ambiguous. Use storageLocationId instead."],
    });
  });

  describe("storage location names", () => {
    const validateLocation = async (label: string, names: Readonly<Record<string, string>>) => {
      const db = dbWithLocations();
      for (const [id, name] of Object.entries(names)) {
        db.locations.set(id, { ...db.locations.get("loc_active")!, storage_location_id: id, name });
      }
      const batch = await runtime(db).createBatch(
        {
          accountId: "acc_1" as AccountId,
          csvText: `catalogItemId,Location,totalQuantity,option:condition\ncat_active,"${label}",2,near_mint`,
        },
        context,
      );
      const { status, storage_location_id, validation_errors } = batch.rows[0]!;
      return { status, storage_location_id, validation_errors };
    };

    it.each([
      ["a different name in the same script", "倉庫", { loc_shelf: "棚" }],
      ["the same Latin part beside another name", "棚 A1", { loc_store: "倉庫 A1" }],
      ["names that differ only in a mark", "が", { loc_plain: "か" }],
      ["names that differ only in an accented letter", "Café", { loc_plain: "Caf" }],
      ["other numbers around a separator", "1-12", { loc_plain: "11-2" }],
      ["a number with a decimal point", "Bin 1.5", { loc_plain: "Bin 15" }],
      ["a fraction", "Box ½", { loc_plain: "Box 12" }],
      ["symbols only", "---", { loc_plain: "***" }],
    ])("does not take %s for a match", async (_name, label, names) => {
      expect(await validateLocation(label, names)).toEqual({
        status: "rejected",
        storage_location_id: null,
        validation_errors: [
          expect.stringContaining(`Storage location '${label}' was not found. Valid active storage locations: `),
        ],
      });
    });

    it.each([
      ["its own name", "棚", "棚", "棚!"],
      ["another case", " СКЛАД 2 ", "Склад 2", "Склад-2"],
      ["an accent written as a separate mark", "Cafe\u0301", "Café", "Cafe"],
      ["a separator between digits", "1-12", "1-12", "11-2"],
      ["a grade sign", "a+", "A+", "A"],
      ["symbols only", "***", "***", "---"],
    ])("matches %s beside a name that looks like it", async (_name, label, name, other) => {
      expect(await validateLocation(label, { loc_other: other, loc_named: name })).toEqual({
        status: "accepted",
        storage_location_id: "loc_named",
        validation_errors: [],
      });
    });

    it.each([
      ["other punctuation", "back-room", {}, "'Back Room'"],
      ["full-width letters and digits", "ＢＯＸ　１２", { loc_box: "Box 12" }, "'Box 12'"],
      ["a missing sign", "A", { loc_plus: "A+" }, "'A+'"],
      ["two locations it could mean", "Bin 1/5", { loc_dot: "Bin 1.5", loc_dash: "Bin 1-5" }, "'Bin 1-5' or 'Bin 1.5'"],
    ])("asks for the exact name instead of guessing for %s", async (_name, label, names, close) => {
      expect(await validateLocation(label, names)).toEqual({
        status: "rejected",
        storage_location_id: null,
        validation_errors: [`Storage location '${label}' was not found. Did you mean ${close}? Use the exact name.`],
      });
    });
  });

  it("accepts native rows resolved by account-scoped seller SKU mappings", async () => {
    const db = dbWithLocations();
    addAccountSkuMapping(db, { sellerSku: "Box-A-001" });
    const services = runtime(db);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["Seller SKU,storageLocationId,totalQuantity", "Box-A-001,loc_active,2"].join("\n"),
      },
      context,
    );

    expect(batch).toMatchObject({
      accepted_count: 1,
      rejected_count: 0,
    });
    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      resolution_status: "resolved",
      external_reference: {
        providerKey: "account",
        externalKey: "sku:box-a-001",
        targetIntent: "account-sku",
      },
      catalog_item_id: "cat_active",
      product_id: "cat_active::condition:near_mint",
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
      seller_sku: "Box-A-001",
    });
  });

  it("keeps seller SKU mappings isolated by account", async () => {
    const db = dbWithLocations();
    addAccountSkuMapping(db, { accountId: "acc_other", sellerSku: "Shared-SKU", catalogItemId: "cat_other" });
    addAccountSkuMapping(db, { accountId: "acc_1", sellerSku: "Shared-SKU", catalogItemId: "cat_active" });
    const services = runtime(db);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["sellerSku,storageLocationId,totalQuantity", "Shared-SKU,loc_active,2"].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      catalog_item_id: "cat_active",
    });
  });

  it("rejects unknown native seller SKUs for review", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["sellerSku,storageLocationId,totalQuantity", "missing-sku,loc_active,2"].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "rejected",
      resolution_status: "unresolved",
      catalog_item_id: null,
      validation_errors: ["Seller SKU 'missing-sku' is not mapped for this account.", "Catalog item id is required."],
    });
  });

  it("persists picker-fixed native seller SKU mappings so reruns auto-accept", async () => {
    const db = dbWithLocations();
    const services = runtime(db);
    const firstBatch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["sellerSku,storageLocationId,totalQuantity", "box-a-101,loc_active,2"].join("\n"),
      },
      context,
    );

    const fixedBatch = await services.resolveRow(
      {
        accountId: "acc_1" as AccountId,
        batchId: firstBatch.batch_id,
        rowId: firstBatch.rows[0]!.row_id,
        ...rowFacts(firstBatch, firstBatch.rows[0]!.row_id),
        catalogItemId: "cat_active",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        storageLocationId: "loc_active",
      },
      context,
    );
    const rerunBatch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["sellerSku,storageLocationId,totalQuantity", "box-a-101,loc_active,2"].join("\n"),
      },
      context,
    );

    expect(fixedBatch).toMatchObject({
      accepted_count: 1,
      rejected_count: 0,
    });
    expect(fixedBatch.rows[0]).toMatchObject({
      status: "accepted",
      resolution_status: "resolved",
      catalog_item_id: "cat_active",
      product_id: "cat_active::condition:near_mint",
      validation_errors: [],
    });
    expect(db.accountSkuMappings).toEqual([
      expect.objectContaining({
        account_id: "acc_1",
        seller_sku: "box-a-101",
        normalized_seller_sku: "box-a-101",
        catalog_item_id: "cat_active",
        selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
      }),
    ]);
    expect(rerunBatch.rows[0]).toMatchObject({
      status: "accepted",
      resolution_status: "resolved",
      catalog_item_id: "cat_active",
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
    });
  });

  it("updates one existing account seller SKU mapping from a picker fix", async () => {
    const db = dbWithLocations();
    addAccountSkuMapping(db, { sellerSku: "stale-sku", catalogItemId: "cat_unknown", selectedOptions: [] });
    const services = runtime(db);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["sellerSku,storageLocationId,totalQuantity", "stale-sku,loc_active,2"].join("\n"),
      },
      context,
    );

    await services.resolveRow(
      {
        accountId: "acc_1" as AccountId,
        batchId: batch.batch_id,
        rowId: batch.rows[0]!.row_id,
        ...rowFacts(batch, batch.rows[0]!.row_id),
        catalogItemId: "cat_active",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        storageLocationId: "loc_active",
      },
      context,
    );

    expect(db.accountSkuMappings).toHaveLength(1);
    expect(db.accountSkuMappings[0]).toMatchObject({
      seller_sku: "stale-sku",
      catalog_item_id: "cat_active",
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
    });
  });

  it("rejects duplicate seller SKU mappings instead of guessing", async () => {
    const db = dbWithLocations();
    addAccountSkuMapping(db, { mappingId: "sku_map_1", sellerSku: "duplicate-sku", catalogItemId: "cat_active" });
    addAccountSkuMapping(db, { mappingId: "sku_map_2", sellerSku: "duplicate-sku", catalogItemId: "cat_other" });
    const services = runtime(db);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["sellerSku,storageLocationId,totalQuantity", "duplicate-sku,loc_active,2"].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "rejected",
      catalog_item_id: null,
      validation_errors: [
        "Seller SKU 'duplicate-sku' has multiple mappings for this account: cat_active (condition:near_mint), cat_other (condition:near_mint).",
        "Catalog item id is required.",
      ],
    });
  });

  it("rejects picker fixes when duplicate seller SKU mappings name conflicting choices", async () => {
    const db = dbWithLocations();
    addAccountSkuMapping(db, { mappingId: "sku_map_1", sellerSku: "duplicate-sku", catalogItemId: "cat_active" });
    addAccountSkuMapping(db, { mappingId: "sku_map_2", sellerSku: "duplicate-sku", catalogItemId: "cat_other" });
    const services = runtime(db);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: ["sellerSku,storageLocationId,totalQuantity", "duplicate-sku,loc_active,2"].join("\n"),
      },
      context,
    );

    await expect(
      services.resolveRow(
        {
          accountId: "acc_1" as AccountId,
          batchId: batch.batch_id,
          rowId: batch.rows[0]!.row_id,
          ...rowFacts(batch, batch.rows[0]!.row_id),
          catalogItemId: "cat_active",
          selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
          storageLocationId: "loc_active",
        },
        context,
      ),
    ).rejects.toThrow(
      "Seller SKU 'duplicate-sku' has multiple mappings for this account: cat_active (condition:near_mint), cat_other (condition:near_mint).",
    );
  });

  it("stocks a row at its own location id, then the location it names, then the upload's default", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        defaultStorageLocationId: "loc_back_room",
        csvText: [
          "catalogItemId,storageLocationId,storageLocation,totalQuantity,option:condition",
          "cat_active,loc_active,Missing shelf,2,near_mint",
          "cat_active,,active shelf,2,near_mint",
          "cat_active,,,2,near_mint",
          "cat_active,,Missing shelf,2,near_mint",
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows.map((row) => [row.status, row.storage_location_id])).toEqual([
      ["accepted", "loc_active"],
      ["accepted", "loc_active"],
      ["accepted", "loc_back_room"],
      ["rejected", null],
    ]);
    expect(batch.rows[3]?.validation_errors).toEqual([
      "Storage location 'Missing shelf' was not found. Valid active storage locations: Active shelf, Back Room.",
    ]);
  });

  it.each([
    {
      file: "TCGplayer Live export",
      header: "TCGplayer Id,Product Name,Condition,Total Quantity,Add to Quantity,Location",
      cells: "Near Mint,2,0",
    },
    { file: "TCGplayer CSV", header: "TCGplayer SKU,Product Name,Condition,Quantity,Location", cells: "Near Mint,2" },
  ])("keeps a $file row at the location it names, until the seller picks another", async ({ header, cells }) => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        quantityMode: "replace",
        defaultStorageLocationId: "loc_back_room",
        csvText: [header, `8001,Charizard,${cells},Active shelf`, `8002,Pikachu,${cells},Missing shelf`].join("\n"),
      },
      context,
    );

    expect(batch.rows.map((row) => row.storage_location_id)).toEqual(["loc_active", null]);
    expect(batch.rows[1]?.validation_errors).toContain(
      "Storage location 'Missing shelf' was not found. Valid active storage locations: Active shelf, Back Room.",
    );

    const rowId = batch.rows[1]!.row_id;
    const fixed = await services.resolveRow(
      {
        accountId: "acc_1" as AccountId,
        batchId: batch.batch_id,
        rowId,
        ...rowFacts(batch, rowId),
        catalogItemId: "cat_active",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        storageLocationId: "loc_active",
      },
      context,
    );
    expect(fixed.rows[1]).toMatchObject({ status: "accepted", storage_location_id: "loc_active" });
  });

  it("keeps rejected-only validation batches reviewable", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: "catalogItemId,storageLocationId,totalQuantity,option:condition\ncat_active,loc_active,2,",
      },
      context,
    );

    expect(batch).toMatchObject({
      status: "uploaded",
      total_count: 1,
      accepted_count: 0,
      rejected_count: 1,
      committed_count: 0,
    });
    expect(batch.rows[0]?.validation_errors).toContain("Selected options must include Condition.");
  });

  it("issue-10918 commits through the durable outbox only, never a direct draft creator", async () => {
    const db = dbWithLocations();
    const directCreator = vi.fn();
    const services = runtime(db, [], [], [], catalogServices(), undefined, { draftListingCreator: directCreator });
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
          "cat_active,loc_active,3,near_mint,5.00,USD,2",
        ].join("\n"),
      },
      context,
    );
    const committed = await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);

    expect(directCreator).not.toHaveBeenCalled();
    const outboxInserts = db.queries.filter((query) =>
      query.sql.includes("INSERT INTO inventory_import_draft_listing_outbox"),
    );
    expect(committed.rows).toHaveLength(1);
    expect(outboxInserts.map((query) => query.values[0])).toEqual(committed.rows.map((row) => row.row_id));
    expect(committed.rows.map((row) => row.committed_listing_id)).toEqual(
      committed.rows.map((row) => row.row_id.replace(/^imr_/, "lst_")),
    );
  });

  it("commits accepted rows idempotently without duplicating inventory or draft listings", async () => {
    const itemIds: InventoryItemId[] = [];
    const db = dbWithLocations();
    const services = runtime(db, itemIds);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
          "cat_active,loc_active,3,near_mint,5.00,USD,2",
        ].join("\n"),
      },
      context,
    );

    const firstCommit = await services.commitBatch(
      { accountId: "acc_1" as AccountId, batchId: batch.batch_id },
      context,
    );
    const queriesBeforeReplay = db.queries.length;
    const secondCommit = await services.commitBatch(
      { accountId: "acc_1" as AccountId, batchId: batch.batch_id },
      context,
    );

    expect(itemIds).toHaveLength(1);
    expect(firstCommit.rows[0]?.committed_inventory_item_id).toBe(itemIds[0]);
    expect(firstCommit.rows[0]?.committed_listing_id).toBeDefined();
    const outboxInsert = db.queries.find((query) =>
      query.sql.includes("INSERT INTO inventory_import_draft_listing_outbox"),
    );
    expect(outboxInsert).toBeDefined();
    expect(outboxInsert?.values[0]).toBe(firstCommit.rows[0]?.row_id);
    const outboxMessage = inventoryDraftListingMessageSchema.parse(JSON.parse(String(outboxInsert?.values[6])));
    expect(outboxMessage).toMatchObject({
      messageId: firstCommit.rows[0]?.row_id,
      snapshot: { committedAt: expect.any(String) },
    });
    expect(outboxMessage.snapshot.committedAt).toBe(firstCommit.rows[0]?.committed_at);
    expect(secondCommit).toEqual(firstCommit);
    expect(db.queries.slice(queriesBeforeReplay).some((query) => query.sql.trimStart().startsWith("UPDATE"))).toBe(
      false,
    );
    expect(secondCommit.rows[0]).toMatchObject(firstCommit.rows[0] ?? {});
    const existingTargetQuery = db.queries.find(
      (query) => query.sql.includes("JOIN inventory_items AS item") && query.sql.includes("inventory_holds"),
    );
    expect(existingTargetQuery?.sql).toContain("LEFT JOIN LATERAL");
    expect(existingTargetQuery?.sql).toContain("WHERE inventory_holds.item_id = item.item_id");
    expect(existingTargetQuery?.sql).not.toContain("GROUP BY item_id");
  });

  it("preserves an import-supplied acquisition occurrence through staging and inventory creation", async () => {
    const db = dbWithLocations();
    const creations: Array<Parameters<InventoryItemServices["createItem"]>[0]> = [];
    const services = runtime(db, [], [], creations);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        defaultStorageLocationId: "loc_active",
        csvText: [
          "Product ID,Quantity,Acquired At,Condition,TCG Marketplace Price,Currency",
          "12345,2,2026-05-01T12:30:00-05:00,Near Mint,10.00,USD",
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      acquisition_occurred_at: "2026-05-01T17:30:00.000Z",
      status: "accepted",
    });
    await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);
    expect(creations[0]?.acquisitionOccurrence).toEqual({
      kind: "occurred",
      occurredAt: "2026-05-01T17:30:00.000Z",
      source: "import-supplied",
    });
  });

  it("preserves a native import's source-authored acquisition denomination through inventory creation", async () => {
    const creations: Array<Parameters<InventoryItemServices["createItem"]>[0]> = [];
    const services = runtime(dbWithLocations(), [], [], creations);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode",
          "cat_active,loc_active,2,near_mint,1.25,CAD",
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      acquisition_cost_amount: "1.25",
      acquisition_cost_currency_code: "CAD",
    });
    await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);
    expect(creations[0]).toMatchObject({
      acquisitionCostAmount: "1.25",
      acquisitionCostCurrencyCode: "CAD",
    });
  });

  it("rejects timezone-less acquisition occurrence input instead of substituting import time", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,acquisitionOccurredAt",
          "cat_active,loc_active,2,near_mint,2026-09-01T12:30:00",
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({ acquisition_occurred_at: null, status: "rejected" });
    expect(batch.rows[0]?.validation_errors).toContain(
      "acquisitionOccurredAt must be a valid timezone-bearing RFC3339 instant.",
    );
  });

  it("accepts a sold-out row whatever its purchase date says", async () => {
    const batch = await runtime(dbWithLocations()).createBatch(
      {
        accountId: "acc_1" as AccountId,
        quantityMode: "replace",
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,acquisitionOccurredAt",
          "cat_active,loc_active,0,near_mint,0026-09-01T12:30:00Z",
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({ acquisition_occurred_at: null, status: "accepted", validation_errors: [] });
  });

  it.each([
    ["0026-09-01T12:30:00Z", "Purchase date is before 1900. Check the year."],
    ["2026-09-01T12:30:00+20:00", "Purchase date has a time zone that doesn't exist. Check the end of the date."],
    ["2026-02-30T12:30:00Z", "Purchase date isn't a real date. Check the day and month."],
    ["9999-01-01T00:00:00Z", "Purchase date is in the future. Check the date."],
  ])("rejects a row whose purchase date %s cannot be right", async (occurredAt, reason) => {
    const batch = await runtime(dbWithLocations()).createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,acquisitionOccurredAt",
          `cat_active,loc_active,2,near_mint,${occurredAt}`,
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({ acquisition_occurred_at: null, status: "rejected" });
    expect(batch.rows[0]?.validation_errors).toContain(reason);
  });

  it("maps replace and signed add adjustments to correction or intake and emits nothing for zero", async () => {
    const db = dbWithLocations();
    const adjustments: Array<Parameters<InventoryItemServices["adjustItem"]>[0]> = [];
    const services = runtime(db, [], adjustments);
    // One import per count: two Replace rows for the same stock in one file are refused.
    const replaceBatches: InventoryImportBatchDetail[] = [];
    for (const [quantity, occurredAt] of [
      ["12", "2026-05-01T10:00:00Z"],
      ["8", ""],
      ["10", ""],
    ]) {
      replaceBatches.push(
        await services.createBatch(
          {
            accountId: "acc_1" as AccountId,
            quantityMode: "replace",
            csvText: [
              "catalogItemId,storageLocationId,totalQuantity,option:condition,acquisitionOccurredAt",
              `cat_active,loc_active,${quantity},near_mint,${occurredAt}`,
            ].join("\n"),
          },
          context,
        ),
      );
    }
    db.items.set("inv_existing", {
      item_id: "inv_existing",
      account_id: "acc_1",
      catalog_catalog_item_id: "cat_active",
      product_id: replaceBatches[0]?.rows[0]?.product_id ?? undefined,
      storage_location_id: "loc_active",
      total_quantity: 10,
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
      acquisition_cost_amount: null,
      acquisition_cost_currency_code: null,
      updated_at: now,
    });

    for (const batch of replaceBatches) {
      await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);
    }

    const addBatch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        quantityMode: "add",
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,acquisitionOccurredAt,acquisitionCostAmount,acquisitionCostCurrencyCode",
          "cat_active,loc_active,3,near_mint,2026-05-02T10:00:00Z,1.25,CAD",
          "cat_active,loc_active,-2,near_mint,,,",
          "cat_active,loc_active,0,near_mint,,,",
        ].join("\n"),
      },
      context,
    );
    db.rows = db.rows.map((row) =>
      row.batch_id === addBatch.batch_id && row.total_quantity === null
        ? { ...row, status: "accepted", quantity_delta: 0, validation_errors: [] }
        : row,
    );
    await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: addBatch.batch_id }, context);

    expect(adjustments.map(({ quantityDelta, reasonCode }) => ({ quantityDelta, reasonCode }))).toEqual([
      { quantityDelta: 2, reasonCode: "correction" },
      { quantityDelta: -2, reasonCode: "correction" },
      { quantityDelta: 3, reasonCode: "intake" },
      { quantityDelta: -2, reasonCode: "correction" },
    ]);
    expect(adjustments[0]?.acquisitionOccurrence).toEqual({
      kind: "occurred",
      occurredAt: "2026-05-01T10:00:00.000Z",
      source: "import-supplied",
    });
    expect(adjustments[1]).not.toHaveProperty("acquisitionOccurrence");
    expect(adjustments[2]?.acquisitionOccurrence).toEqual({
      kind: "occurred",
      occurredAt: "2026-05-02T10:00:00.000Z",
      source: "import-supplied",
    });
    expect(adjustments[3]).not.toHaveProperty("acquisitionOccurrence");
    expect(adjustments[2]?.receiptCost).toEqual({ kind: "actual", unitAmount: "1.25", currencyCode: "CAD" });
    expect(adjustments[3]).not.toHaveProperty("receiptCost");
  });

  it("marks mixed imports committed after accepted rows commit while preserving rejected rows", async () => {
    const itemIds: InventoryItemId[] = [];
    const db = dbWithLocations();
    const services = runtime(db, itemIds);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        csvText: [
          "catalogItemId,storageLocationId,totalQuantity,option:condition,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
          "cat_active,loc_active,2,near_mint,4.44,USD,1",
          "cat_unknown,loc_active,2,near_mint,,,",
        ].join("\n"),
      },
      context,
    );

    const committed = await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);

    expect(itemIds).toHaveLength(1);
    expect(committed).toMatchObject({
      status: "committed",
      total_count: 2,
      accepted_count: 1,
      rejected_count: 1,
      committed_count: 1,
    });
    expect(committed.rows).toEqual([
      expect.objectContaining({
        status: "committed",
        committed_inventory_item_id: itemIds[0],
      }),
      expect.objectContaining({
        status: "rejected",
        validation_errors: ["Catalog item was not found."],
        committed_inventory_item_id: null,
      }),
    ]);
  });

  it("resolves Live stock only by SKU, not a colliding product number or title", async () => {
    const catalog = catalogServices();
    const lookupItem = vi.fn(catalog.getExternalCatalogItemReference);
    const services = runtime(dbWithLocations(), [], [], [], {
      ...catalog,
      getExternalCatalogItemReference: lookupItem,
      getExternalProductReference: async (providerKey, key) =>
        providerKey === "tcgplayer" && (key === "sku:12345" || key === "sku:54321")
          ? {
              provider_key: providerKey,
              external_key: key,
              catalog_item_id: key === "sku:12345" ? "cat_sku" : "cat_other",
              selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
              updated_at: now,
            }
          : null,
    });
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        defaultStorageLocationId: "loc_active",
        csvText: [
          "TCGplayer Id,Product Line,Set Name,Product Name,Title,Number,Rarity,Condition,TCG Market Price,TCG Direct Low,TCG Low Price With Shipping,TCG Low Price,Total Quantity,Add to Quantity,TCG Marketplace Price,Photo URL",
          "12345,Game,Set,Card,,1,Rare,Near Mint,3.25,2.10,2.50,1.80,4,-2,4.2600,",
          "54321,Game,Set,Other,,2,Rare,Near Mint,2.75,,,1.30,0,5,3.00,",
          "99999,Game,Set,Card,,1,Rare,Near Mint,3.25,,,1.80,1,0,,",
        ].join("\n"),
      },
      context,
    );

    expect(lookupItem).not.toHaveBeenCalled();
    expect(batch.quantity_mode).toBe("replace");
    expect(batch.rows).toMatchObject([
      {
        status: "accepted",
        product_id: "cat_sku::condition:near_mint",
        external_reference: { externalKey: "sku:12345", targetIntent: "product-reference" },
        set_quantity: 4,
        quantity_delta: null,
        source_price_amount: "4.26",
        raw_row: {
          tcgplayerSku: "12345",
          pendingQuantityDelta: "-2",
          lowPriceAmount: "1.80",
          marketPriceAmount: "3.25",
          askingPriceAmount: "4.2600",
        },
      },
      {
        status: "accepted",
        product_id: "cat_other::condition:near_mint",
        set_quantity: 0,
        quantity_delta: null,
        raw_row: { pendingQuantityDelta: "5" },
      },
      { status: "rejected", resolution_status: "unresolved", product_id: null, catalog_item_id: null },
    ]);
    expect(batch.rows[2]?.validation_errors).toContain(
      "External product reference is not mapped to a Chase Sets catalog item.",
    );
    for (const row of batch.rows) {
      expect(row).toMatchObject({
        listing_price_amount: null,
        listing_price_currency_code: null,
        listing_quantity_cap: null,
        seller_sku: null,
      });
    }

    const rowId = batch.rows[2]!.row_id;
    const reviewed = await services.resolveRow(
      {
        accountId: "acc_1" as AccountId,
        batchId: batch.batch_id,
        rowId,
        ...rowFacts(batch, rowId),
        catalogItemId: "cat_reviewed",
        storageLocationId: "loc_active",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
      },
      context,
    );
    expect(reviewed.rows[2]).toMatchObject({
      status: "accepted",
      product_id: "cat_reviewed::condition:near_mint",
      external_reference: { externalKey: "sku:99999" },
      set_quantity: 1,
      row_note: "Card | Set | Near Mint",
      source_price_amount: null,
      listing_price_amount: null,
      listing_quantity_cap: null,
    });
  });

  it("stocks Live SKUs through the seller's own link and holds unresolved ones out with a plain reason", async () => {
    const db = dbWithLocations();
    const link = (accountId: string, skuId: string, fields: Record<string, unknown>) => ({
      account_id: accountId,
      provider_key: "tcgplayer",
      sku_id: skuId,
      connection_id: "conn_1",
      evidence_digest: "0".repeat(64),
      listing: {},
      reason: null,
      facts: null,
      catalog_item_id: null,
      dimension_id: null,
      selected_options: [],
      product_id: null,
      seller_selection: [],
      ignored: false,
      attempts: 1,
      revision: 2,
      ...fields,
    });
    const linked = { state: "matched", catalog_item_id: "cat_linked", product_id: "cat_linked::condition:near_mint" };
    db.channelSkuLinks = [
      link("acc_1", "12345", { ...linked, selected_options: [{ dimensionId: "condition", optionId: "near_mint" }] }),
      link("acc_1", "54321", { state: "needs-you", reason: "choose-printing", catalog_item_id: "cat_sku" }),
      link("acc_1", "77777", { ...linked, ignored: true }),
      link("acc_other", "88888", linked),
      link("acc_1", "66666", { state: "matching" }),
    ];
    const catalog = catalogServices();
    const services = runtime(db, [], [], [], {
      ...catalog,
      // A global SKU reference exists for every row; the account's own link still decides.
      getExternalProductReference: async (providerKey, key) => ({
        provider_key: providerKey,
        external_key: key,
        catalog_item_id: "cat_sku",
        selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
        updated_at: now,
      }),
    });
    const header =
      "TCGplayer Id,Product Line,Set Name,Product Name,Title,Number,Rarity,Condition,TCG Market Price,TCG Direct Low,TCG Low Price With Shipping,TCG Low Price,Total Quantity,Add to Quantity,TCG Marketplace Price,Photo URL";
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        defaultStorageLocationId: "loc_active",
        csvText: [
          header,
          ...["12345", "54321", "77777", "88888", "66666"].map(
            (sku) => `${sku},Game,Set,Card,,1,Rare,Near Mint,1.00,,,1.00,2,0,1.00,`,
          ),
        ].join("\n"),
      },
      context,
    );

    expect(batch.rows.map((row) => [row.status, row.product_id])).toEqual([
      ["accepted", "cat_linked::condition:near_mint"],
      ["rejected", null],
      ["rejected", null],
      // Another account's link is not this seller's evidence; the row keeps today's resolution.
      ["accepted", "cat_sku::condition:near_mint"],
      // A link still matching holds the row instead of falling through to the global reference.
      ["rejected", null],
    ]);
    // The plain reason leads; the import's generic unresolved-row message follows it.
    expect(batch.rows[1]?.validation_errors?.[0]).toBe(
      "Confirm which printing this is in your TCGplayer listing review to stock it.",
    );
    expect(batch.rows[2]?.validation_errors?.[0]).toBe("You chose to ignore this item, so it isn't stocked.");
    expect(batch.rows[4]?.validation_errors?.[0]).toBe(
      "We're still matching this TCGplayer listing to the catalog. Check the import again in a few minutes.",
    );
    expect(batch.rows[1]).toMatchObject({ resolution_status: "unresolved", catalog_item_id: null });
    // The hold is a closed code a screen can count, decided with it; matched rows and other accounts' links carry none.
    expect((await services.getBatch(batch.batch_id, "acc_1"))!.rows.map((row) => row.held_reason)).toEqual([
      null,
      "tcgplayer_listing_review",
      "tcgplayer_listing_review",
      null,
      "tcgplayer_listing_review",
    ]);
    for (const row of batch.rows) {
      expect(row.validation_errors?.join(" ") ?? "").not.toMatch(/choose-|matching'|needs-you|not-in-catalog|cat_/);
    }
  });

  it("gates manual fixes and commits on the seller's SKU link and refuses once the link no longer admits the row", async () => {
    const db = dbWithLocations();
    const link = (skuId: string, fields: Record<string, unknown>) => ({
      account_id: "acc_1",
      provider_key: "tcgplayer",
      sku_id: skuId,
      connection_id: "conn_1",
      evidence_digest: "0".repeat(64),
      listing: {},
      reason: null,
      facts: null,
      catalog_item_id: null,
      dimension_id: null,
      selected_options: [],
      product_id: null,
      seller_selection: [],
      ignored: false,
      attempts: 1,
      claim_generation: 1,
      revision: 2,
      ...fields,
    });
    const matched = {
      state: "matched",
      catalog_item_id: "cat_active",
      product_id: "cat_active::condition:near_mint",
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
    };
    db.channelSkuLinks = [link("12345", matched), link("54321", { state: "excluded", reason: "not-in-catalog" })];
    // Each gated row commits inside one transaction; record what ran inside it.
    const transactions: Array<Readonly<{ sql: readonly string[]; created: number }>> = [];
    const creations: Array<Parameters<InventoryItemServices["createItem"]>[0]> = [];
    const services = runtime(db, [], [], creations, catalogServices(), undefined, {
      runInTransaction: async <T>(_context: EventStoreContext, work: () => Promise<T>) => {
        const start = db.queries.length;
        const created = creations.length;
        try {
          return await work();
        } finally {
          transactions.push({
            sql: db.queries.slice(start).map((query) => query.sql),
            created: creations.length - created,
          });
        }
      },
    });
    const header = "TCGplayer Id,Product Line,Set Name,Product Name,Title,Number,Rarity,Condition,Total Quantity";
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        defaultStorageLocationId: "loc_active",
        csvText: [header, "12345,Game,Set,Card,,1,Rare,Near Mint,2", "54321,Game,Set,Card,,1,Rare,Near Mint,2"].join(
          "\n",
        ),
      },
      context,
    );
    expect(batch.rows.map((row) => row.status)).toEqual(["accepted", "rejected"]);

    // A manual fix cannot pick a product for a SKU the seller's link holds out.
    const heldRowId = batch.rows[1]!.row_id;
    await expect(
      services.resolveRow(
        {
          accountId: "acc_1" as AccountId,
          batchId: batch.batch_id,
          rowId: heldRowId,
          catalogItemId: "cat_active",
          storageLocationId: "loc_active",
          selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
          ...rowFacts(batch, heldRowId),
        },
        context,
      ),
    ).rejects.toThrow("This item isn't in the Chase Sets catalog yet, so it isn't stocked.");

    // The link reopens after validation: the accepted row must not stock the old Product.
    db.channelSkuLinks = [link("12345", { state: "matching" })];
    await expect(
      services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context),
    ).rejects.toThrow("We're still matching this TCGplayer listing to the catalog.");
    expect(db.items.size).toBe(0);

    // Matched to a different Product since validation: still refused.
    db.channelSkuLinks = [link("12345", { ...matched, product_id: "cat_active::condition:lightly_played" })];
    await expect(
      services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context),
    ).rejects.toThrow("This TCGplayer listing is matched to a different product.");
    expect(db.items.size).toBe(0);

    db.channelSkuLinks = [link("12345", matched)];
    const committed = await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);
    expect(committed.rows[0]).toMatchObject({ status: "committed" });

    // Every commit attempt locked the SKU's fence and link first, in the transaction that writes its stock.
    expect(transactions.map((transaction) => transaction.created)).toEqual([0, 0, 1]);
    for (const transaction of transactions) {
      const fence = transaction.sql.findIndex(
        (sql) => sql.includes("FROM inventory_channel_sku_fences") && sql.includes("FOR UPDATE"),
      );
      const link = transaction.sql.findIndex(
        (sql) => sql.includes("FROM inventory_channel_sku_links") && sql.includes("FOR UPDATE"),
      );
      expect(fence).toBeGreaterThanOrEqual(0);
      expect(link).toBeGreaterThan(fence);
    }
    expect(transactions[2]!.sql.at(-1)).toContain("SET status = 'committed'");
  });

  it("does not apply a Live balance or its pending delta as an additive import", () => {
    expect(() =>
      prepareInventoryImportSnapshot({
        accountId: "acc_1",
        sourceKey: "tcgplayer-csv",
        quantityMode: "add",
        csvText: "TCGplayer Id,Total Quantity,Add to Quantity\n12345,4,-2",
      }),
    ).toThrow("TCGplayer Live snapshots require a separate replace import.");
  });

  it("does not treat a delta alone as a Live balance", () => {
    expect(() =>
      prepareInventoryImportSnapshot({
        accountId: "acc_1",
        sourceKey: "tcgplayer-csv",
        quantityMode: "replace",
        csvText: "TCGplayer Id,Add to Quantity\n12345,2",
      }),
    ).toThrow("Invalid TCGplayer Live stock row 2: invalid-integer.");
  });

  it("uses only an explicit product ID as the item fallback in a reordered Live CSV", async () => {
    const batch = await runtime(dbWithLocations()).createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        defaultStorageLocationId: "loc_active",
        quantityMode: "replace",
        csvText: [
          "Add to Quantity,TCG Marketplace Price,TCGplayer Id,Product ID,TCG Low Price,Condition,TCG Market Price,Total Quantity,Currency,listingQuantityCap",
          "3,4.26,99999,12345,1.80,Near Mint,3.25,4,USD,4",
        ].join("\n"),
      },
      context,
    );
    expect(batch.rows).toMatchObject([
      {
        status: "accepted",
        product_id: "cat_active::condition:near_mint",
        external_reference: { externalKey: "product:12345", targetIntent: "catalog-item-reference" },
        set_quantity: 4,
        quantity_delta: null,
        source_price_amount: "4.26",
        raw_row: {
          tcgplayerSku: "99999",
          tcgplayerProductId: "12345",
          pendingQuantityDelta: "3",
          lowPriceAmount: "1.80",
          marketPriceAmount: "3.25",
        },
        listing_price_amount: null,
        listing_price_currency_code: null,
        listing_quantity_cap: null,
      },
    ]);
  });

  it("resolves mapped TCGplayer rows and rejects unmapped external references", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        quantityMode: "replace",
        defaultStorageLocationId: "loc_active",
        csvText: [
          "TCGplayer SKU,Product Name,Set Name,Condition,Quantity,TCG Marketplace Price,Currency",
          "tcg_sku_1,Charizard,Base Set,Near Mint,4,12.50,USD",
          "tcg_unknown,Pikachu,Jungle,Lightly Played,2,1.25,USD",
        ].join("\n"),
      },
      context,
    );

    expect(batch).toMatchObject({
      source_key: "tcgplayer-csv",
      quantity_mode: "replace",
      accepted_count: 1,
      rejected_count: 1,
    });
    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      resolution_status: "resolved",
      external_reference: {
        providerKey: "tcgplayer",
        externalKey: "sku:tcg_sku_1",
      },
      catalog_item_id: "cat_active",
      seller_sku: "tcg_sku_1",
      set_quantity: 4,
      source_price_amount: "12.50",
      listing_price_currency_code: "USD",
    });
    expect(batch.rows[1]?.validation_errors).toContain(
      "External product reference is not mapped to a Chase Sets catalog item.",
    );
  });

  it("tries ordered external reference candidates before sending rows to review", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        quantityMode: "replace",
        defaultStorageLocationId: "loc_active",
        csvText: [
          "TCGplayer SKU,Product ID,Product Name,Set Name,Condition,Quantity,TCG Marketplace Price,Currency",
          "missing_sku,12345,Pikachu,Jungle,Near Mint,4,12.50,USD",
        ].join("\n"),
      },
      context,
    );

    expect(batch).toMatchObject({
      accepted_count: 1,
      rejected_count: 0,
    });
    expect(batch.rows[0]).toMatchObject({
      resolution_status: "resolved",
      external_reference: {
        providerKey: "tcgplayer",
        externalKey: "product:12345",
      },
      catalog_item_id: "cat_active",
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
    });
  });

  it("resolves TCGplayer Product ID-only rows only when selected options are inferable", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "tcgplayer-csv",
        quantityMode: "replace",
        defaultStorageLocationId: "loc_active",
        csvText: [
          "Product ID,Product Name,Set Name,Condition,Quantity,TCG Marketplace Price,Currency",
          "12345,Pikachu,Jungle,Near Mint,4,12.50,USD",
          "12345,Pikachu,Jungle,Damaged,2,1.25,USD",
        ].join("\n"),
      },
      context,
    );

    expect(batch).toMatchObject({
      accepted_count: 1,
      rejected_count: 1,
    });
    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      resolution_status: "resolved",
      external_reference: {
        providerKey: "tcgplayer",
        externalKey: "product:12345",
      },
      catalog_item_id: "cat_active",
      selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
    });
    expect(batch.rows[1]).toMatchObject({
      status: "rejected",
      resolution_status: "unresolved",
      catalog_item_id: "cat_active",
      product_id: null,
    });
    expect(batch.rows[1]?.validation_errors).toContain("Selected options must include Condition.");
  });

  it("accepts mapped Shopify exports through the same import workflow", async () => {
    const services = runtime(dbWithLocations());
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey: "shopify-csv",
        quantityMode: "replace",
        defaultStorageLocationId: "loc_active",
        csvText:
          "Title,Variant ID,Variant SKU,Variant Inventory Qty,Variant Price,Currency\nCharizard,987,box-1,2,9.50,USD",
      },
      context,
    );

    expect(batch.rows[0]).toMatchObject({
      status: "accepted",
      resolution_status: "resolved",
      external_reference: {
        providerKey: "shopify",
        externalKey: "variant:987",
      },
      listing_price_amount: "9.50",
      listing_price_currency_code: "USD",
      listing_quantity_cap: 2,
    });
  });

  describe("marketplace rows that change stock without a listing draft", () => {
    const accountId = "acc_1" as AccountId;
    const marketplaceFiles = [
      { sourceKey: "tcgplayer-csv", id: "TCGplayer SKU", quantity: "Quantity", price: "TCG Marketplace Price" },
      { sourceKey: "ebay-csv", id: "Item number", quantity: "Available quantity", price: "Current price" },
      { sourceKey: "shopify-csv", id: "Variant ID", quantity: "Variant Inventory Qty", price: "Variant Price" },
      { sourceKey: "whatnot-csv", id: "Listing ID", quantity: "Quantity", price: "Price" },
      { sourceKey: "cardtrader-csv", id: "Article ID", quantity: "Quantity", price: "Price" },
    ] as const;
    type MarketplaceFile = (typeof marketplaceFiles)[number];
    const noDraft = {
      listing_price_amount: null,
      listing_price_currency_code: null,
      listing_quantity_cap: null,
    };

    function workspace(options: Readonly<{ mapped?: boolean }> = {}) {
      const db = dbWithLocations();
      db.items.set("inv_existing", {
        item_id: "inv_existing",
        account_id: accountId,
        catalog_catalog_item_id: "cat_active",
        product_id: "cat_active::condition:near_mint",
        storage_location_id: "loc_active",
        total_quantity: 5,
        selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
        acquisition_cost_amount: null,
        acquisition_cost_currency_code: null,
        updated_at: now,
      });
      const adjustments: Array<Parameters<InventoryItemServices["adjustItem"]>[0]> = [];
      const services = runtime(db, [], adjustments, [], {
        ...catalogServices(),
        getExternalProductReference: async (providerKey, externalKey) =>
          options.mapped === false
            ? null
            : {
                provider_key: providerKey,
                external_key: externalKey,
                catalog_item_id: "cat_active",
                selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
                updated_at: now,
              },
      });
      return {
        services,
        adjustments,
        drafts: () =>
          db.queries
            .filter((query) => query.sql.includes("INSERT INTO inventory_import_draft_listing_outbox"))
            .map((query) => inventoryDraftListingMessageSchema.parse(JSON.parse(String(query.values[6]))).snapshot),
        importRow: (
          file: MarketplaceFile,
          quantityMode: "add" | "replace",
          row: Readonly<{ quantity: string; price?: string; currency?: string }>,
        ) => {
          const columns = [
            [file.id, "123456"],
            [file.quantity, row.quantity],
            ...(row.price === undefined ? [] : [[file.price, row.price]]),
            ...(row.currency === undefined ? [] : [["Currency", row.currency]]),
          ];
          return services.createBatch(
            {
              accountId,
              sourceKey: file.sourceKey,
              quantityMode,
              defaultStorageLocationId: "loc_active",
              csvText: [columns.map(([name]) => name).join(","), columns.map(([, value]) => value).join(",")].join(
                "\n",
              ),
            },
            context,
          );
        },
      };
    }

    it("covers every marketplace file", () => {
      expect(marketplaceFiles.map(({ sourceKey }) => sourceKey)).toEqual(
        inventoryImportSourceProfiles
          .filter((profile) => !("nativePassthrough" in profile))
          .map(({ sourceKey }) => sourceKey),
      );
    });

    describe.each(marketplaceFiles)("$sourceKey", (file) => {
      it.each([
        { name: "no price column", row: { quantity: "8" } },
        { name: "no price column but a currency", row: { quantity: "8", currency: "USD" } },
        { name: "an empty price", row: { quantity: "8", price: "", currency: "USD" } },
        { name: "an empty price and currency", row: { quantity: "8", price: "", currency: "" } },
      ])("imports stock only from a row with $name", async ({ row }) => {
        const { services, adjustments, drafts, importRow } = workspace();
        const batch = await importRow(file, "replace", row);
        expect(batch.rows).toMatchObject([
          { status: "accepted", validation_errors: [], set_quantity: 8, source_price_amount: null, ...noDraft },
        ]);

        const committed = await services.commitBatch({ accountId, batchId: batch.batch_id }, context);
        expect(committed.rows).toMatchObject([{ status: "committed", committed_listing_id: null }]);
        expect(adjustments.map(({ quantityDelta }) => quantityDelta)).toEqual([3]);
        expect(drafts()).toEqual([]);
      });

      it.each([
        { name: "a sold-out Replace row", quantityMode: "replace", quantity: "0", stockChange: -5 },
        { name: "an Add row that removes stock", quantityMode: "add", quantity: "-2", stockChange: -2 },
      ] as const)("changes stock without a draft for $name", async ({ quantityMode, quantity, stockChange }) => {
        const { services, adjustments, drafts, importRow } = workspace();
        for (const currency of ["USD", ""]) {
          const batch = await importRow(file, quantityMode, { quantity, price: "10.00", currency });
          expect(batch.rows).toMatchObject([
            {
              status: "accepted",
              validation_errors: [],
              total_quantity: Number(quantity),
              source_price_amount: "10.00",
              ...noDraft,
            },
          ]);
          if (!currency) continue;
          const committed = await services.commitBatch({ accountId, batchId: batch.batch_id }, context);
          expect(committed.rows).toMatchObject([{ status: "committed", committed_listing_id: null }]);
        }
        expect(adjustments.map(({ quantityDelta }) => quantityDelta)).toEqual([stockChange]);
        expect(drafts()).toEqual([]);
      });

      it.each(["add", "replace"] as const)("still drafts a stocked %s row with a price and currency", async (mode) => {
        const { services, drafts, importRow } = workspace();
        const batch = await importRow(file, mode, { quantity: "4", price: "10.00", currency: "usd" });
        expect(batch.rows).toMatchObject([
          {
            status: "accepted",
            source_price_amount: "10.00",
            listing_price_amount: "10.00",
            listing_price_currency_code: "USD",
            listing_quantity_cap: 4,
          },
        ]);
        await services.commitBatch({ accountId, batchId: batch.batch_id }, context);
        expect(drafts()).toMatchObject([
          { priceAmount: "10.00", priceCurrencyCode: "USD", quantityCap: 4, totalQuantity: 4 },
        ]);
      });

      it.each([
        { written: "0.3500", price: "0.35" },
        { written: "17.1200", price: "17.12" },
        { written: '"1,050.0000"', price: "1050.00" },
        { written: "4.5000000", price: "4.50" },
      ])("reads $written, which has only zeros after the cents, as $price", async ({ written, price }) => {
        const { services, drafts, importRow } = workspace();
        const batch = await importRow(file, "replace", { quantity: "4", price: written, currency: "USD" });
        expect(batch.rows).toMatchObject([
          { status: "accepted", validation_errors: [], source_price_amount: price, listing_price_amount: price },
        ]);
        await services.commitBatch({ accountId, batchId: batch.batch_id }, context);
        expect(drafts()).toMatchObject([{ priceAmount: price, priceCurrencyCode: "USD", quantityCap: 4 }]);
      });

      it.each([
        { price: "10.505", source: null },
        { price: "0.3501", source: null },
        { price: "0.0049", source: null },
        { price: "0.0000", source: "0.00" },
      ])("refuses $price and never rounds it", async ({ price, source }) => {
        const { importRow } = workspace();
        const batch = await importRow(file, "replace", { quantity: "4", price, currency: "USD" });
        expect(batch.rows).toMatchObject([
          {
            status: "rejected",
            validation_errors: [unusablePrice],
            source_price_amount: source,
            listing_price_amount: null,
          },
        ]);
      });

      it.each([
        { name: "missing", currency: undefined, message: missingCurrency },
        { name: "empty", currency: "", message: missingCurrency },
        { name: "invalid", currency: "US", message: invalidCurrency },
      ])("rejects a stocked price whose currency is $name", async ({ currency, message }) => {
        const batch = await workspace().importRow(file, "replace", { quantity: "4", price: "10.00", currency });
        expect(batch.rows).toMatchObject([{ status: "rejected", validation_errors: [message] }]);
      });

      it.each([
        { name: "a sold-out", row: { quantity: "0", price: "10.00", currency: "USD" }, price: "10.00" },
        { name: "an unpriced", row: { quantity: "8" }, price: null },
      ])("lets the seller fix the product of $name row", async ({ row, price }) => {
        const { services, importRow } = workspace({ mapped: false });
        const batch = await importRow(file, "replace", row);
        expect(batch.rows).toMatchObject([{ status: "rejected", resolution_status: "unresolved" }]);
        const rowId = batch.rows[0]!.row_id;
        const fixed = await services.resolveRow(
          {
            accountId,
            batchId: batch.batch_id,
            rowId,
            ...rowFacts(batch, rowId),
            catalogItemId: "cat_active",
            storageLocationId: "loc_active",
            selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
          },
          context,
        );
        expect(fixed.rows).toMatchObject([
          {
            status: "accepted",
            set_quantity: Number(row.quantity),
            source_price_amount: price,
            listing_price_amount: null,
            listing_quantity_cap: null,
          },
        ]);
      });
    });

    it.each(["N/A", "10,50", "sold"])("ignores the price %s of a row that stocks nothing", async (price) => {
      const { services } = workspace();
      const batch = await services.createBatch(
        {
          accountId,
          sourceKey: "shopify-csv",
          quantityMode: "replace",
          defaultStorageLocationId: "loc_active",
          parsedRows: [
            {
              rowNumber: 2,
              values: { "Variant ID": "987", "Variant Inventory Qty": "0", "Variant Price": price, Currency: "USD" },
            },
          ],
        },
        context,
      );
      expect(batch.rows).toMatchObject([
        { status: "accepted", validation_errors: [], set_quantity: 0, source_price_amount: null, ...noDraft },
      ]);
    });

    it.each(["10,50", "N/A", "0.00"])("refuses the price %s of a stocked row once, in plain words", async (price) => {
      const { services } = workspace();
      const batch = await services.createBatch(
        {
          accountId,
          sourceKey: "shopify-csv",
          quantityMode: "replace",
          defaultStorageLocationId: "loc_active",
          parsedRows: [
            {
              rowNumber: 2,
              values: { "Variant ID": "987", "Variant Inventory Qty": "4", "Variant Price": price, Currency: "USD" },
            },
          ],
        },
        context,
      );
      expect(batch.rows).toMatchObject([
        {
          status: "rejected",
          validation_errors: [unusablePrice],
          listing_price_amount: null,
        },
      ]);
    });

    it("reads the amounts of a Chase Sets CSV the same way", async () => {
      const row = (cost: string, price: string) => `cat_active,loc_active,4,near_mint,${cost},USD,${price},USD,4`;
      const batch = await runtime(dbWithLocations()).createBatch(
        {
          accountId,
          csvText: [
            "catalogItemId,storageLocationId,totalQuantity,option:condition,acquisitionCostAmount,acquisitionCostCurrencyCode,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
            row("0.0000", "0.3500"),
            row("1.005", "10.505"),
          ].join("\n"),
        },
        context,
      );
      expect(batch.rows[0]).toMatchObject({
        status: "accepted",
        acquisition_cost_amount: "0.00",
        listing_price_amount: "0.35",
      });
      expect(batch.rows[1]!.validation_errors).toEqual([
        "acquisitionCostAmount must be a zero-or-greater amount with at most two decimals.",
        "listingPriceAmount must be a positive amount with at most two decimals.",
      ]);
    });

    it("keeps the listing rules of a Chase Sets CSV", async () => {
      const batch = await runtime(dbWithLocations()).createBatch(
        {
          accountId,
          quantityMode: "replace",
          csvText: [
            "catalogItemId,storageLocationId,totalQuantity,option:condition,listingPriceAmount,listingPriceCurrencyCode,listingQuantityCap",
            "cat_active,loc_active,0,near_mint,10.00,USD,",
            "cat_active,loc_active,0,near_mint,10.00,USD,1",
            "cat_active,loc_active,4,near_mint,,USD,",
            "cat_active,loc_active,4,near_mint,10.00,,4",
          ].join("\n"),
        },
        context,
      );
      expect(batch.rows.map((row) => row.validation_errors)).toEqual([
        ["listingQuantityCap is required when listingPriceAmount is set."],
        ["listingQuantityCap cannot exceed totalQuantity."],
        [
          "listingPriceAmount is required when listingQuantityCap is set.",
          "listingQuantityCap is required when listingPriceAmount is set.",
        ],
        ["listingPriceCurrencyCode is required when listingPriceAmount is set."],
      ]);
    });

    it("keeps unedited TCGplayer pricing exports as stock with a source price", async () => {
      const batch = await runtime(dbWithLocations()).createBatch(
        {
          accountId,
          sourceKey: "tcgplayer-csv",
          quantityMode: "replace",
          defaultStorageLocationId: "loc_active",
          csvText: [
            "TCGplayer Id,Product ID,Condition,Total Quantity,Add to Quantity,TCG Marketplace Price",
            "99999,12345,Near Mint,3,0,4.26",
            "99999,12345,Near Mint,0,0,4.26",
          ].join("\n"),
        },
        context,
      );
      expect(batch.rows).toMatchObject([
        { status: "accepted", set_quantity: 3, source_price_amount: "4.26", ...noDraft },
        { status: "accepted", set_quantity: 0, source_price_amount: "4.26", ...noDraft },
      ]);
    });
  });

  describe("rows that cannot change stock", () => {
    const accountId = "acc_1" as AccountId;
    const nearMint = [{ dimensionId: "condition", optionId: "near_mint" }];

    function workspace(existing: Readonly<{ total: number; held: number }> | null) {
      const db = dbWithLocations();
      if (existing) {
        db.items.set("inv_existing", {
          item_id: "inv_existing",
          account_id: accountId,
          catalog_catalog_item_id: "cat_active",
          product_id: "cat_active::condition:near_mint",
          storage_location_id: "loc_active",
          total_quantity: existing.total,
          held_quantity: existing.held,
          selected_options: nearMint,
          acquisition_cost_amount: null,
          acquisition_cost_currency_code: null,
          updated_at: now,
        });
      }
      const adjustments: Array<Parameters<InventoryItemServices["adjustItem"]>[0]> = [];
      const creations: Array<Parameters<InventoryItemServices["createItem"]>[0]> = [];
      const services = runtime(db, [], adjustments, creations);
      return {
        services,
        adjustments,
        creations,
        importRows: (quantityMode: "add" | "replace", rows: readonly (readonly [string, number])[]) =>
          services.createBatch(
            {
              accountId,
              quantityMode,
              csvText: [
                "catalogItemId,storageLocationId,totalQuantity,option:condition",
                ...rows.map(([item, quantity]) => `${item},loc_active,${quantity},near_mint`),
              ].join("\n"),
            },
            context,
          ),
      };
    }

    it.each([
      {
        name: "a Replace row below what is held",
        existing: { total: 5, held: 2 },
        mode: "replace",
        quantity: 0,
        reason:
          "2 of this item are held, for example for an order, so stock can't go below 2. This row was not imported. Use a higher quantity, or upload this row again when the hold ends.",
      },
      {
        name: "an Add row that takes away more than there is",
        existing: { total: 5, held: 0 },
        mode: "add",
        quantity: -6,
        reason:
          "This row takes away more than you have at this location. It was not imported. Check the quantity, then upload this row again.",
      },
      {
        name: "an Add row that takes away held stock",
        existing: { total: 5, held: 4 },
        mode: "add",
        quantity: -3,
        reason:
          "4 of this item are held, for example for an order, so stock can't go below 4. This row was not imported. Take away fewer, or upload this row again when the hold ends.",
      },
      {
        name: "an Add row that takes away stock that isn't there",
        existing: null,
        mode: "add",
        quantity: -1,
        reason:
          "This row takes away more than you have at this location. It was not imported. Check the quantity, then upload this row again.",
      },
      {
        name: "an Add row that adds more than an item can hold",
        existing: { total: 2_147_483_647, held: 0 },
        mode: "add",
        quantity: 1,
        reason:
          "This row would bring this item above 2,147,483,647, the most we can record. It was not imported. Check the quantity, then upload this row again.",
      },
    ] as const)("refuses $name and imports the rest", async ({ existing, mode, quantity, reason }) => {
      const { services, adjustments, creations, importRows } = workspace(existing);
      const batch = await importRows(mode, [
        ["cat_active", quantity],
        ["cat_other", 4],
      ]);
      const committed = await services.commitBatch({ accountId, batchId: batch.batch_id }, context);
      expect(committed).toMatchObject({
        status: "committed",
        accepted_count: 1,
        rejected_count: 1,
        committed_count: 1,
      });
      expect(committed.rows).toMatchObject([
        { status: "rejected", validation_errors: [reason], committed_at: null, needs_seller: false },
        { status: "committed", validation_errors: [] },
      ]);
      expect(adjustments).toEqual([]);
      expect(creations).toMatchObject([{ catalogItemId: "cat_other", totalQuantity: 4 }]);
    });

    it("holds every Replace row that sets the same stock and names the rows", async () => {
      const { services, adjustments, creations, importRows } = workspace({ total: 5, held: 0 });
      const batch = await importRows("replace", [
        ["cat_active", 3],
        ["cat_other", 4],
        ["cat_active", 0],
      ]);
      const [first, , last] = batch.rows;
      const message = `Rows ${first!.row_number} and ${last!.row_number} set the stock of the same item at the same location, so they can't be imported as they are. Put the total in one row, then upload that row again.`;
      const committed = await services.commitBatch({ accountId, batchId: batch.batch_id }, context);
      expect(committed.rows).toMatchObject([
        { status: "rejected", validation_errors: [message] },
        { status: "committed", validation_errors: [] },
        { status: "rejected", validation_errors: [message] },
      ]);
      expect(adjustments).toEqual([]);
      expect(creations).toMatchObject([{ catalogItemId: "cat_other" }]);
    });

    it("still adds every Add row for the same stock", async () => {
      const { services, adjustments, importRows } = workspace({ total: 5, held: 0 });
      const batch = await importRows("add", [
        ["cat_active", 3],
        ["cat_active", 2],
      ]);
      const committed = await services.commitBatch({ accountId, batchId: batch.batch_id }, context);
      expect(committed).toMatchObject({ committed_count: 2, rejected_count: 0 });
      expect(adjustments.map(({ quantityDelta }) => quantityDelta)).toEqual([3, 2]);
    });

    it("refuses a row fix that would set stock another row of the file already sets", async () => {
      const { services, importRows } = workspace(null);
      const batch = await importRows("replace", [
        ["cat_active", 3],
        ["cat_unknown", 7],
      ]);
      const [ready, unmatched] = batch.rows;
      expect(unmatched).toMatchObject({ status: "rejected" });
      await expect(
        services.resolveRow(
          {
            accountId,
            batchId: batch.batch_id,
            rowId: unmatched!.row_id,
            ...rowFacts(batch, unmatched!.row_id),
            catalogItemId: "cat_active",
            storageLocationId: "loc_active",
            selectedOptions: nearMint,
          },
          context,
        ),
      ).rejects.toThrow(
        `Rows ${ready!.row_number} and ${unmatched!.row_number} set the stock of the same item at the same location, so they can't be imported as they are.`,
      );
      expect((await services.getBatch(batch.batch_id, accountId))?.rows).toMatchObject([
        { status: "accepted" },
        { status: "rejected" },
      ]);
    });
  });

  it("bounds staged input retention deletes", async () => {
    const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
    const services = createInventoryImportBatchRuntime({
      db: {
        query: async <Row = Record<string, unknown>>(sql: string, values: readonly unknown[] = []) => {
          calls.push({ sql, values });
          if (sql.includes("AS scan_until")) {
            return {
              rows: [{ scan_until: "2026-05-03T00:00:00.000000Z", lineage_started_at: null }] as Row[],
              rowCount: 1,
            };
          }
          return { rows: [] as Row[], rowCount: 0 };
        },
      },
      catalogItems: catalogServices(),
      items: itemServices(
        () => undefined,
        () => undefined,
      ),
    });

    const result = await services.pruneImportBatchJobRetention({
      completedBefore: "2026-05-01T00:00:00.000Z",
      stagedInputCreatedBefore: "2026-05-02T00:00:00.000Z",
      limit: 17,
    });

    const stagedInputDelete = calls.find((call) => call.sql.includes("inventory_import_batch_job_inputs AS input"));
    expect(stagedInputDelete?.sql).toContain("WITH expired AS");
    expect(stagedInputDelete?.sql).toContain("LIMIT $2");
    expect(stagedInputDelete?.sql).toContain("status IN ('queued', 'running')");
    expect(stagedInputDelete?.values[1]).toBe(17);
    expect(calls.findIndex((call) => call.sql.includes("DELETE FROM inventory_switch_runs"))).toBeGreaterThan(
      calls.indexOf(stagedInputDelete!),
    );
    const genericPrune = calls.find((call) => call.sql.includes("job_kind <> ALL($3::text[])"));
    expect(genericPrune?.values[2]).toContain("commit");
    const commitPrune = calls.find(
      (call) => call.sql.includes("DELETE FROM inventory_import_batch_jobs") && call.sql.includes("outbox.receipt"),
    );
    expect(commitPrune?.values).toEqual(["2026-05-01T00:00:00.000Z", 17, "commit", null]);
    expect(result).toMatchObject({
      commitJobsHeld: false,
      connectorShadows: 0,
      handoffs: { complete: true, since: "2026-04-30T00:00:00.000Z" },
    });
    // Superseded connector shadows that finished validating after their connection's last export.
    const shadowCleanup = calls.find((call) => call.sql.includes("FROM inventory_import_connector_shadows AS shadow"));
    expect(shadowCleanup?.sql).toContain("shadow.superseded_at IS NOT NULL");
    expect(shadowCleanup?.sql).toContain("INSERT INTO inventory_import_source_cleanup");
    expect(shadowCleanup?.values).toEqual([null, null, 17]);
    // Both cleanups lock staged inputs first, in one order and skipping held ones, before the shared audit key.
    const inputLock =
      /ORDER BY input\.created_at ASC, input\.input_id ASC\s+(?:LIMIT \$\d+\s+)?FOR UPDATE OF input SKIP LOCKED/;
    const expiry = calls.find((call) => call.sql.includes("'precommit-resume-window-expired'"));
    expect(expiry?.sql).toMatch(inputLock);
    expect(shadowCleanup?.sql).toMatch(inputLock);
    for (const cleanup of [expiry!.sql, shadowCleanup!.sql])
      expect(cleanup.search(inputLock)).toBeLessThan(cleanup.indexOf("INSERT INTO inventory_import_source_cleanup"));
  });
});

describe("commit derives graded card details", () => {
  const whenGraded = [{ dimensionId: "dim_form", optionIds: ["opt_graded"] }];
  const gradedSchema = (gradeRequired: boolean) =>
    ({
      canonicalDimensionOrder: [
        { dimensionId: "dim_form", dimensionName: "Form" },
        { dimensionId: "dim_company", dimensionName: "Grading Company" },
        { dimensionId: "dim_grade", dimensionName: "Grade" },
      ],
      dimensions: [
        {
          dimensionId: "dim_form",
          dimensionName: "Form",
          required: true,
          appliesWhen: [],
          allowedOptions: [
            { optionId: "opt_raw", code: "raw", label: "Raw" },
            { optionId: "opt_graded", code: "graded", label: "Graded" },
          ],
        },
        {
          dimensionId: "dim_company",
          dimensionName: "Grading Company",
          required: true,
          appliesWhen: whenGraded,
          allowedOptions: [{ optionId: "opt_psa", code: "psa", label: "PSA" }],
        },
        {
          dimensionId: "dim_grade",
          dimensionName: "Grade",
          required: gradeRequired,
          appliesWhen: whenGraded,
          allowedOptions: [{ optionId: "opt_ten", code: "ten", label: "10" }],
        },
      ],
    }) satisfies InventoryProductSchema;
  const schemas: Record<string, InventoryProductSchema> = {
    cat_graded_required: gradedSchema(true),
    cat_graded_optional: gradedSchema(false),
  };
  const graded = { "option:dim_form": "opt_graded", "option:dim_company": "opt_psa", "option:dim_grade": "opt_ten" };

  function setup() {
    const db = dbWithLocations();
    const catalog = catalogServices();
    const catalogItems: InventoryCatalogItemServices = {
      ...catalog,
      getCatalogItem: async (itemId) => {
        const item = await catalog.getCatalogItem(itemId);
        return item && itemId in schemas ? { ...item, product_schema: schemas[itemId]! } : item;
      },
    };
    const { eventStore, streams } = createInMemoryEventStore();
    // The real create runtime, not a createItem stub: derivation and refusals run on the emitted events.
    const items = createInventoryItemRuntime(
      {
        eventStore,
        db,
        checkpointStore: {
          loadCheckpoint: async () => ZERO_GLOBAL_POSITION,
          saveCheckpoint: async () => undefined,
        },
      },
      catalogItems,
      { listStorageLocations: vi.fn() } as never,
    );
    const createItem = vi.spyOn(items, "createItem");
    const services = runtime(db, [], [], [], catalogItems, items);
    async function batchOf(catalogItemId: string, options: Record<string, string>) {
      return services.createBatch(
        {
          accountId: "acc_1" as AccountId,
          sourceKey: "native-csv",
          defaultStorageLocationId: "loc_active",
          parsedRows: [{ rowNumber: 1, values: { catalogItemId, totalQuantity: "2", ...options } }],
        },
        context,
      );
    }
    return { services, eventStore, streams, createItem, batchOf };
  }

  it("commits a graded row with the card derived from its options and a null certification number", async () => {
    const { services, eventStore, createItem, batchOf } = setup();
    const batch = await batchOf("cat_graded_required", graded);
    expect(batch.rows[0]).toMatchObject({ status: "accepted" });
    await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);

    expect(createItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ certificationNumber: null }),
      expect.anything(),
    );
    expect(createItem.mock.calls[0]![0]).not.toHaveProperty("gradedCard");
    const itemId = batch.rows[0]!.row_id.replace(/^imr_/, "inv_");
    const events = await eventStore.readStream({ streamId: `inventory.item-${itemId}` });
    expect(events.map((event) => event.eventType)).toEqual(["inventory.item.created"]);
    expect(events[0]!.payload).toMatchObject({
      selectedOptions: [
        { dimensionId: "dim_form", optionId: "opt_graded" },
        { dimensionId: "dim_company", optionId: "opt_psa" },
        { dimensionId: "dim_grade", optionId: "opt_ten" },
      ],
      gradedCard: {
        gradingCompany: "PSA",
        grade: "10",
        certificationNumber: null,
        population: null,
        conditionDescriptors: [],
      },
    });
  });

  it("commits a raw row from the same schema without a card", async () => {
    const { services, eventStore, batchOf } = setup();
    const batch = await batchOf("cat_graded_required", { "option:dim_form": "opt_raw" });
    await services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context);
    const itemId = batch.rows[0]!.row_id.replace(/^imr_/, "inv_");
    const events = await eventStore.readStream({ streamId: `inventory.item-${itemId}` });
    expect(events[0]!.payload).toMatchObject({ gradedCard: null });
  });

  it("refuses an optional grade left out with the missing-details text and writes no item", async () => {
    const { services, streams, batchOf } = setup();
    const { "option:dim_grade": _grade, ...withoutGrade } = graded;
    const batch = await batchOf("cat_graded_optional", withoutGrade);
    expect(batch.rows[0]).toMatchObject({ status: "accepted" });
    await expect(
      services.commitBatch({ accountId: "acc_1" as AccountId, batchId: batch.batch_id }, context),
    ).rejects.toThrow("Choose a grading company and grade before creating a Graded inventory item.");
    expect([...streams.keys()].filter((streamId) => streamId.startsWith("inventory.item-"))).toEqual([]);
  });

  it("keeps the schema validation error for a required grade left out", async () => {
    const { batchOf } = setup();
    const { "option:dim_grade": _grade, ...withoutGrade } = graded;
    const batch = await batchOf("cat_graded_required", withoutGrade);
    expect(batch.rows[0]).toMatchObject({ status: "rejected" });
    expect(batch.rows[0]!.validation_errors).toContain("Selected options must include Grade.");
  });
});

describe("issue-7169-ac7 resolve authority", () => {
  const unresolvedRows = [
    {
      rowNumber: 1,
      values: {
        catalogItemId: "cat_unknown",
        storageLocationId: "loc_active",
        totalQuantity: "2",
        "option:condition": "near_mint",
      },
    },
  ];
  const fix = {
    accountId: "acc_1" as AccountId,
    catalogItemId: "cat_active",
    storageLocationId: "loc_active",
    selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
  };
  const resolveWrites = (db: ImportBatchDb) =>
    db.queries.filter(
      (query) => query.sql.includes("UPDATE inventory_import_batch_rows") && query.sql.includes("'resolved'"),
    ).length;

  async function seeded(sourceKey: InventoryImportSourceKey = "native-csv") {
    const db = dbWithLocations();
    const services = runtime(db);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        sourceKey,
        defaultStorageLocationId: "loc_active",
        parsedRows: unresolvedRows,
      },
      context,
    );
    return { db, services, batch, rowId: batch.rows[0]!.row_id };
  }

  async function refusal(work: Promise<unknown>) {
    const error = await work.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ImportRowResolveConflict);
    return (error as ImportRowResolveConflict).code;
  }

  it("accepts the caller's current row facts and moves the row version", async () => {
    const { db, services, batch, rowId } = await seeded();
    const resolved = await services.resolveRow(
      { ...fix, batchId: batch.batch_id, rowId, ...rowFacts(batch, rowId) },
      context,
    );
    expect(resolved.rows[0]).toMatchObject({ status: "accepted", resolution_status: "resolved" });
    expect(resolved.rows[0]!.row_version).not.toBe(batch.rows[0]!.row_version);
    expect(resolveWrites(db)).toBe(1);
  });

  it("stale-resolve-wins: refuses facts the caller read before another resolve, without a write", async () => {
    const { db, services, batch, rowId } = await seeded();
    await services.resolveRow({ ...fix, batchId: batch.batch_id, rowId, ...rowFacts(batch, rowId) }, context);
    const before = structuredClone(db.rows);
    const batchBefore = structuredClone(db.batches.get(batch.batch_id));
    expect(
      await refusal(
        services.resolveRow(
          { ...fix, batchId: batch.batch_id, rowId, storageLocationId: "loc_active", ...rowFacts(batch, rowId) },
          context,
        ),
      ),
    ).toBe("stale_row_facts");
    expect(db.rows).toEqual(before);
    expect(db.batches.get(batch.batch_id)).toEqual(batchBefore);
  });

  it("terminal-row-reruns: refuses a committed row even with its current facts, without a write", async () => {
    const { db, services, batch, rowId } = await seeded();
    db.rows = db.rows.map((row) => ({ ...row, status: "committed" as const, committed_at: now }));
    const current = (await services.getBatch(batch.batch_id, "acc_1" as AccountId))!;
    const before = structuredClone(db.rows);
    expect(
      await refusal(
        services.resolveRow({ ...fix, batchId: batch.batch_id, rowId, ...rowFacts(current, rowId) }, context),
      ),
    ).toBe("terminal_row");
    expect(db.rows).toEqual(before);
    expect(resolveWrites(db)).toBe(0);
  });

  it.each([
    ["date-only version", "2026-05-09", "fp", "invalid_row_facts"],
    ["offset version", "2026-05-09T00:00:00.000000+00:00", "fp", "invalid_row_facts"],
    ["PostgreSQL text version", "2026-05-09 00:00:00.000000+00", "fp", "invalid_row_facts"],
    ["millisecond version", "2026-05-09T00:00:00.000Z", "fp", "invalid_row_facts"],
    ["numeric version", 1746748800000, "fp", "invalid_row_facts"],
    ["null version", null, "fp", "invalid_row_facts"],
    ["missing version", undefined, "fp", "invalid_row_facts"],
    ["impossible version", "2026-02-30T25:61:00.000000Z", "fp", "invalid_row_facts"],
    ["empty version", "", "fp", "missing_row_facts"],
    ["empty fingerprint", "2026-05-09T00:00:00.000000Z", "", "missing_row_facts"],
    ["numeric fingerprint", "2026-05-09T00:00:00.000000Z", 7, "invalid_row_facts"],
    ["control fingerprint", "2026-05-09T00:00:00.000000Z", "fp\u0000", "invalid_row_facts"],
    ["oversized fingerprint", "2026-05-09T00:00:00.000000Z", "f".repeat(2049), "invalid_row_facts"],
  ] as const)("refuses malformed caller facts before any read: %s", async (_case, version, fingerprint, code) => {
    const { db, services, batch, rowId } = await seeded();
    const queries = db.queries.length;
    expect(
      await refusal(
        services.resolveRow(
          {
            ...fix,
            batchId: batch.batch_id,
            rowId,
            expectedRowVersion: version as never,
            expectedRowFingerprint: fingerprint as never,
          },
          context,
        ),
      ),
    ).toBe(code);
    expect(db.queries).toHaveLength(queries);
  });

  it("refuses a cross-batch row and an unknown batch as row_not_found", async () => {
    const { db, services, batch, rowId } = await seeded();
    const other = await services.createBatch(
      { accountId: "acc_1" as AccountId, defaultStorageLocationId: "loc_active", parsedRows: unresolvedRows },
      context,
    );
    const otherRowId = other.rows[0]!.row_id;
    expect(
      await refusal(
        services.resolveRow(
          { ...fix, batchId: batch.batch_id, rowId: otherRowId, ...rowFacts(other, otherRowId) },
          context,
        ),
      ),
    ).toBe("row_not_found");
    expect(
      await refusal(services.resolveRow({ ...fix, batchId: "imb_missing", rowId, ...rowFacts(batch, rowId) }, context)),
    ).toBe("row_not_found");
    expect(resolveWrites(db)).toBe(0);
  });

  it("fails a legacy empty-fingerprint row closed", async () => {
    const { db, services, batch, rowId } = await seeded();
    db.rows = db.rows.map((row) => ({ ...row, row_fingerprint: "" }));
    expect(
      await refusal(
        services.resolveRow(
          {
            ...fix,
            batchId: batch.batch_id,
            rowId,
            expectedRowVersion: batch.rows[0]!.row_version,
            expectedRowFingerprint: "legacy",
          },
          context,
        ),
      ),
    ).toBe("missing_row_facts");
    expect(resolveWrites(db)).toBe(0);
  });

  it.each(["validating", "committing", "failed-safe", "ambiguous", "expired"] as const)(
    "refuses while the batch is %s",
    async (status) => {
      const { db, services, batch, rowId } = await seeded();
      db.batches.set(batch.batch_id, { ...db.batches.get(batch.batch_id)!, status });
      expect(
        await refusal(
          services.resolveRow({ ...fix, batchId: batch.batch_id, rowId, ...rowFacts(batch, rowId) }, context),
        ),
      ).toBe("batch_not_resolvable");
      expect(resolveWrites(db)).toBe(0);
    },
  );

  it.each(["partial", "committed"] as const)("resolves a nonterminal row while the batch is %s", async (status) => {
    const { db, services, batch, rowId } = await seeded();
    db.batches.set(batch.batch_id, { ...db.batches.get(batch.batch_id)!, status });
    const resolved = await services.resolveRow(
      { ...fix, batchId: batch.batch_id, rowId, ...rowFacts(batch, rowId) },
      context,
    );
    expect(resolved.rows[0]).toMatchObject({ status: "accepted" });
  });

  describe("through the HTTP route and the real mutation attempt executor", () => {
    function attemptStore(db: ImportBatchDb) {
      const receipts = new Map<string, Record<string, unknown>>();
      let pending = new Map<string, Record<string, unknown>>();
      const query = async (sql: string, values: readonly unknown[] = []) => {
        if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SELECT pg_advisory_xact_lock|SELECT set_config)/.test(sql)) {
          if (sql === "COMMIT") {
            for (const [key, receipt] of pending) receipts.set(key, receipt);
            pending = new Map();
          }
          if (sql === "ROLLBACK") pending = new Map();
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith("SELECT * FROM inventory_mutation_attempts")) {
          const receipt = pending.get(String(values[0])) ?? receipts.get(String(values[0]));
          return { rows: receipt ? [receipt] : [], rowCount: receipt ? 1 : 0 };
        }
        if (sql.includes("INSERT INTO inventory_mutation_attempts")) {
          const [attemptKey, tenantId, actorUserId, accountId, family, targetId, intentHash, requestingAccountId] =
            values;
          pending.set(String(attemptKey), {
            attempt_key: attemptKey,
            tenant_id: tenantId,
            actor_user_id: actorUserId,
            account_id: accountId,
            requesting_account_id: requestingAccountId,
            family,
            target_id: targetId,
            intent_hash: intentHash,
            fingerprint_version: 1,
            receipt_version: 1,
            status: "accepted",
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("UPDATE inventory_mutation_attempts SET status = 'succeeded'")) {
          const accepted = pending.get(String(values[0]));
          if (!accepted) return { rows: [], rowCount: 0 };
          pending.set(String(values[0]), {
            ...accepted,
            status: "succeeded",
            result: JSON.parse(String(values[7])),
            result_hash: values[8],
            completed_at: now,
          });
          return { rows: [{ attempt_key: values[0] }], rowCount: 1 };
        }
        return db.query(sql, values);
      };
      const pool = { query, connect: async () => ({ query, release: () => undefined }) };
      return { pool: pool as unknown as PgTransactionalPool, receipts };
    }

    async function attemptedApp() {
      const seed = await seeded();
      const store = attemptStore(seed.db);
      const events = {} as PostgresEventStore;
      const mutations = createInventoryMutationRuntime(
        store.pool,
        events,
        createInventoryStockReservations(store.pool, events),
      );
      const services = createInventoryImportBatchRuntime({
        db: mutations.db,
        catalogItems: catalogServices(),
        items: itemServices(
          () => undefined,
          () => undefined,
        ),
        executeMutation: mutations.execute,
      });
      const app = new Hono<InventoryApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", { accountId: "acc_1", permissions: ["inventory.manage"] } as never);
        c.set("context", context);
        await next();
      });
      app.route("/", inventoryImportBatchRoutes(services));
      const post = (attemptId: string, body: Record<string, unknown>) =>
        app.request(`/${seed.batch.batch_id}/rows/${seed.rowId}/resolve`, {
          method: "POST",
          headers: { "content-type": "application/json", "Inventory-Mutation-Attempt": attemptId },
          body: JSON.stringify(body),
        });
      const body = (detail: typeof seed.batch, overrides: Record<string, unknown> = {}) => ({
        catalogItemId: fix.catalogItemId,
        selectedOptions: fix.selectedOptions,
        storageLocationId: fix.storageLocationId,
        ...rowFacts(detail, seed.rowId),
        ...overrides,
      });
      return { ...seed, ...store, post, body };
    }

    it("accepts only the current row version fingerprint and stable attempt", async () => {
      const { db, receipts, post, body, batch, rowId } = await attemptedApp();
      const attempt = "2f1d6c4e-8a3b-4c5d-9e6f-7a8b9c0d1e2f";

      const first = await post(attempt, body(batch));
      expect(first.status).toBe(200);
      expect(((await first.json()) as { rows: Array<{ status: string }> }).rows[0]?.status).toBe("accepted");
      expect([...receipts.values()]).toEqual([
        expect.objectContaining({
          family: "import-resolve-row",
          target_id: rowId,
          status: "succeeded",
          result: { batchId: batch.batch_id, rowId },
        }),
      ]);
      expect(resolveWrites(db)).toBe(1);
      const afterFirst = structuredClone(db.rows);

      // Same attempt, same caller facts: replays the receipt without a second write.
      expect((await post(attempt, body(batch))).status).toBe(200);
      expect(resolveWrites(db)).toBe(1);
      expect(db.rows).toEqual(afterFirst);

      // New attempt still carrying the facts read before the first write: stale, no write, no receipt.
      const stale = await post("3a2b1c0d-9e8f-4a6b-8c4d-2e1f0a9b8c7d", body(batch));
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({
        error: { code: "stale_row_facts", message: new ImportRowResolveConflict("stale_row_facts").message },
      });
      expect(db.rows).toEqual(afterFirst);
      expect(receipts.size).toBe(1);

      // The first attempt reused with a different fix: changed intent, no write.
      const changed = await post(attempt, body(batch, { storageLocationId: "loc_other" }));
      expect(changed.status).toBe(409);
      expect(((await changed.json()) as { error: { code: string } }).error.code).toBe("attempt_conflict");
      expect(db.rows).toEqual(afterFirst);
      expect(receipts.size).toBe(1);
    });

    it("rolls a refused attempted resolve back without a receipt, so the same attempt can retry", async () => {
      const { db, receipts, post, body, batch } = await attemptedApp();
      db.batches.set(batch.batch_id, { ...db.batches.get(batch.batch_id)!, status: "committing" });
      const attempt = "4b3c2d1e-0f9a-4b7c-8d5e-3f2a1b0c9d8e";
      const refused = await post(attempt, body(batch));
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("batch_not_resolvable");
      expect(receipts.size).toBe(0);
      db.batches.set(batch.batch_id, { ...db.batches.get(batch.batch_id)!, status: "uploaded" });
      expect((await post(attempt, body(batch))).status).toBe(200);
      expect(receipts.size).toBe(1);
    });
  });
});

describe("connector Live export shadow batches are never applied (issue 12490 criterion 4)", () => {
  async function shadowBatch(shadow: boolean) {
    const db = dbWithLocations();
    const creations: Array<Parameters<InventoryItemServices["createItem"]>[0]> = [];
    const services = runtime(db, [], [], creations);
    const batch = await services.createBatch(
      {
        accountId: "acc_1" as AccountId,
        defaultStorageLocationId: "loc_active",
        parsedRows: [
          {
            rowNumber: 1,
            values: { catalogItemId: "cat_active", totalQuantity: "2", "option:condition": "near_mint" },
          },
          { rowNumber: 2, values: { catalogItemId: "cat_unknown", totalQuantity: "1" } },
        ],
      },
      context,
    );
    if (shadow) {
      db.batches.set(batch.batch_id, {
        ...db.batches.get(batch.batch_id)!,
        connector_shadow: { captured_at: "2026-12-16T12:00:00.000Z", superseded: false },
      });
      db.shadowMarkers.add(batch.batch_id);
    }
    return { db, services, creations, batchId: batch.batch_id };
  }

  it("keeps the status older releases refuse through every count refresh", async () => {
    // Releases before the marker read the stored status first and refuse to commit or fix an expired batch. The
    // database test proves the header insert and the round trip; unit fixtures seed batches without the header.
    const { db, services, batchId } = await shadowBatch(false);
    await services.commitBatch({ accountId: "acc_1" as AccountId, batchId }, context);
    const refreshes = db.queries.filter(
      (query) =>
        query.sql.includes("UPDATE inventory_import_batches") &&
        query.sql.includes("accepted_count = counts.accepted_count"),
    );
    expect(refreshes.length).toBeGreaterThan(0);
    for (const refresh of refreshes)
      expect(refresh.sql).toMatch(
        /WHEN EXISTS \(\s*SELECT 1 FROM inventory_import_connector_shadows AS shadow_marker WHERE shadow_marker\.batch_id = batch\.batch_id\)\s*THEN 'expired'/,
      );
  });

  it("reads its rows read-only: validation errors stay, nothing asks the seller for a fix or counts as ready", async () => {
    const { services, batchId } = await shadowBatch(true);
    const detail = (await services.getBatch(batchId, "acc_1"))!;
    expect(detail).toMatchObject({ can_commit: false, commit_ready_count: 0 });
    expect(detail.rows.map((row) => row.needs_seller)).toEqual([false, false]);
    expect(detail.rows[1]!.validation_errors.length).toBeGreaterThan(0);
    const person = await shadowBatch(false);
    expect((await person.services.getBatch(person.batchId, "acc_1"))!.rows.map((row) => row.needs_seller)).toEqual([
      false,
      true,
    ]);
  });

  it("refuses inside the row's commit when the marker appears after the batch was read", async () => {
    const { db, services, creations, batchId } = await shadowBatch(false);
    db.shadowMarkers.add(batchId);
    await expect(services.commitBatch({ accountId: "acc_1" as AccountId, batchId }, context)).rejects.toThrow(
      "checked automatically from your TCGplayer listings",
    );
    expect(creations).toEqual([]);
    expect(db.rows.filter((row) => row.status === "committed")).toEqual([]);
  });

  it("reads as not committable and refuses every commit and row fix before any write", async () => {
    const { db, services, creations, batchId } = await shadowBatch(true);
    const detail = (await services.getBatch(batchId, "acc_1"))!;
    expect(detail).toMatchObject({ can_commit: false, connector_shadow: { superseded: false } });
    const refusal = "checked automatically from your TCGplayer listings";
    const before = db.queries.length;
    await expect(services.commitBatch({ accountId: "acc_1" as AccountId, batchId }, context)).rejects.toThrow(refusal);
    await expect(services.enqueueCommitBatchJob({ accountId: "acc_1" as AccountId, batchId }, context)).rejects.toThrow(
      refusal,
    );
    const held = detail.rows[1]!;
    await expect(
      services.resolveRow(
        {
          accountId: "acc_1" as AccountId,
          batchId,
          rowId: held.row_id,
          ...rowFacts(detail, held.row_id),
          catalogItemId: "cat_active",
          storageLocationId: "loc_active",
          selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        },
        context,
      ),
    ).rejects.toThrow(refusal);
    expect(db.queries.slice(before).every(({ sql }) => /^\s*SELECT\b/.test(sql))).toBe(true);
    expect(creations).toEqual([]);
  });

  it("leaves a batch a person started committable", async () => {
    const { services, creations, batchId } = await shadowBatch(false);
    expect(await services.getBatch(batchId, "acc_1")).toMatchObject({ can_commit: true });
    await services.commitBatch({ accountId: "acc_1" as AccountId, batchId }, context);
    expect(creations).toHaveLength(1);
  });
});
