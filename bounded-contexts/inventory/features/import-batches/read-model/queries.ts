import {
  INVENTORY_IMPORT_ROW_HELD_REASONS,
  readImportRowHeldReason,
  type InventoryImportRowHeldReason,
} from "../domain/row-held-reason";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type {
  InventoryImportExternalReference,
  InventoryImportQuantityMode,
  InventoryImportSourceKey,
} from "../domain/import-source-adapters";
import { listInventoryImportSourceProfiles } from "../domain/import-source-profiles";
import { importBatchCommitReadiness, importRowNeedsSeller } from "../domain/import-batch-review";
import {
  connectorShadowColumnSql,
  isConnectorShadowSql,
  notSupersededConnectorShadowSql,
  type InventoryImportConnectorShadow,
} from "./connector-shadows";
import { INVENTORY_IMPORT_CREATE_JOB_KINDS } from "../domain/job-kinds";
import { EARLIEST_ACQUISITION_AT } from "../../inventory-items/domain/acquisition-date";
import {
  summarizeSelectedOptions,
  type InventoryProductSchema,
} from "../../inventory-items/integrations/catalog/versioning";
import { classifyInventoryGradedSelection } from "../../inventory-items/integrations/catalog/graded-selection";
import type { StockEntry } from "../domain/stock-plan";

export type InventoryImportBatchStatus =
  | "uploaded"
  | "validating"
  | "ready-to-commit"
  | "committing"
  | "committed"
  | "partial"
  | "failed-safe"
  | "ambiguous"
  | "expired";
export type InventoryImportRowStatus = "accepted" | "rejected" | "committed";
export type InventoryImportResolutionStatus = "native" | "resolved" | "unresolved";

export type InventoryImportBatchRow = Readonly<{
  row_id: string;
  batch_id: string;
  row_number: number;
  status: InventoryImportRowStatus;
  raw_row: Readonly<Record<string, string>>;
  external_reference: InventoryImportExternalReference | null;
  row_fingerprint: string;
  quantity_mode: InventoryImportQuantityMode;
  quantity_delta: number | null;
  set_quantity: number | null;
  source_price_amount: string | null;
  resolution_status: InventoryImportResolutionStatus;
  catalog_item_id: string | null;
  product_id: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  /** The matched item's name. Null when nothing matched, or Inventory has no copy of the item yet. */
  item_title: string | null;
  /** That item's language, such as en: an English and a Japanese printing can share a title. */
  item_language_code: string | null;
  item_subtitle: string | null;
  /** The matched item's printing, such as Reverse Foil: two printings of a card share a title. */
  card_variant: string | null;
  /** The chosen options in words, such as a condition or a grade. */
  product_summary: string | null;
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
  committed_inventory_item_id: string | null;
  committed_listing_id: string | null;
  committed_at: string | null;
  created_at: string;
  updated_at: string;
  /** Opaque resolve fence: `updated_at` as UTC microsecond text. */
  row_version: string;
  needs_seller: boolean;
  /** Set when the row waits on the seller's TCGplayer listing review rather than on a fix to the row. */
  held_reason: InventoryImportRowHeldReason | null;
}>;

export type InventoryImportBatch = Readonly<{
  batch_id: string;
  account_id: string;
  status: InventoryImportBatchStatus;
  source_key: InventoryImportSourceKey;
  adapter_version: number;
  quantity_mode: InventoryImportQuantityMode;
  default_storage_location_id: string | null;
  total_count: number;
  accepted_count: number;
  rejected_count: number;
  committed_count: number;
  created_at: string;
  updated_at: string;
  /** Present when Inventory built the batch from a connector's Live export; such a batch is never applied. */
  connector_shadow?: InventoryImportConnectorShadow | null;
}>;

export type InventoryImportBatchDetail = InventoryImportBatch &
  Readonly<{
    can_commit: boolean;
    commit_ready_count: number;
    /** Rows across the whole batch that read back with a held_reason: rejected, uncommitted and held. */
    held_count: number;
    /**
     * Rows ready to import that add stock from a marketplace file and have no price we could read, so they start no
     * listing. A TCGplayer pricing export never starts one, so its rows don't count. Absent from a read that asked
     * for no rows, which a check makes once per row and never shows: it isn't counted there.
     */
    unpriced_count?: number;
    rows: readonly InventoryImportBatchRow[];
  }>;

/**
 * What a row's fix answers: the whole batch, and the next row that needs the seller. Its rows carry no item names
 * (item_title and the fields read with it are null), so a fix never looks up the names of a whole batch. Read the
 * batch to show them.
 */
export type InventoryImportBatchResolution = InventoryImportBatchDetail &
  Readonly<{ next_needs_seller_row_id: string | null }>;

type ImportBatchRowItemNames = Pick<
  InventoryImportBatchRow,
  "item_title" | "item_language_code" | "item_subtitle" | "card_variant" | "product_summary"
>;

type RawImportBatchRow = Omit<
  InventoryImportBatchRow,
  | "raw_row"
  | "external_reference"
  | "selected_options"
  | "validation_errors"
  | "needs_seller"
  | "held_reason"
  | keyof ImportBatchRowItemNames
> &
  Readonly<{
    raw_row: unknown;
    external_reference: unknown;
    selected_options: unknown;
    validation_errors: unknown;
    held_reason?: unknown;
  }>;

const IMPORT_BATCH_CREATE_JOB_KINDS_SQL = INVENTORY_IMPORT_CREATE_JOB_KINDS.map((kind) => `'${kind}'`).join(", ");
const MARKETPLACE_FILE_SOURCE_KEYS_SQL = listInventoryImportSourceProfiles()
  .filter((profile) => !profile.nativePassthrough)
  .map((profile) => `'${profile.sourceKey}'`)
  .join(", ");
const IMPORT_COMMIT_CENSUS_PAGE_SIZE = 100;
const IMPORT_ITEM_NAMES_PAGE_SIZE = 500;
const UNNAMED_ITEM: ImportBatchRowItemNames = {
  item_title: null,
  item_language_code: null,
  item_subtitle: null,
  card_variant: null,
  product_summary: null,
};

export type InventoryImportCommitParentCensus = Readonly<{
  total: number;
  completed: number;
  complete: boolean;
}>;

export type InventoryImportCommitCensusRow = Readonly<{
  row_id: string;
  batch_id: string;
  row_number: number;
  status: string;
}>;

type CommitCensusUnit = Readonly<{
  unit_id: string;
  unit_kind: string;
  state: string;
  payload: unknown;
  result: unknown;
  claim_owner_id: string | null;
  claim_token: string | null;
  claimed_until: string | Date | null;
}>;

type CommitCensusOutcome = Readonly<{
  row_id: string;
  batch_id: string;
  status: string;
  commit_generation: number | string;
  committed_at: string | Date | null;
}>;

function commitCensusReconciliationRequired(): never {
  throw new Error("Import commit outcomes require reconciliation.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Proves commit completion against the immutable accepted-row input and the
 * durable row outcomes. Every page is read to exhaustion; counters and the
 * presence of a work-unit container are never completion authority.
 */
export async function censusImportCommitParent(
  db: PgQueryable,
  input: Readonly<{
    jobId: string;
    inputId: string;
    batchId: string;
    accountId: string;
    acceptedRows: readonly InventoryImportCommitCensusRow[];
  }>,
): Promise<InventoryImportCommitParentCensus> {
  const total = input.acceptedRows.length;
  const acceptedRows = new Map<string, { rowNumber: number; batchId: string; status: string }>();
  const completedRows = new Set<string>();
  let ordinal = 0;
  let completed = 0;
  let sawNonterminal = false;

  for (;;) {
    const page = await db.query<{
      ordinal: number | string;
      row_id: string | null;
      row_number: number | string | null;
      expected_batch_id: string | null;
      expected_status: string | null;
      unit: CommitCensusUnit | null;
      outcome: CommitCensusOutcome | null;
    }>(
      `SELECT ($3::integer + frozen.ordinal)::integer AS ordinal,
              frozen.value->>'row_id' AS row_id,
              frozen.value->>'row_number' AS row_number,
              frozen.value->>'batch_id' AS expected_batch_id,
              frozen.value->>'status' AS expected_status,
              jsonb_build_object(
                'unit_id', unit.unit_id,
                'unit_kind', unit.unit_kind,
                'state', unit.state,
                'payload', unit.payload,
                'result', unit.result,
                'claim_owner_id', unit.claim_owner_id,
                'claim_token', unit.claim_token,
                'claimed_until', unit.claimed_until
              ) AS unit,
              jsonb_build_object(
                'row_id', outcome.row_id,
                'batch_id', outcome.batch_id,
                'status', outcome.status,
                'commit_generation', outcome.commit_generation,
                'committed_at', outcome.committed_at
              ) AS outcome
       FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS frozen(value, ordinal)
       LEFT JOIN inventory_import_batch_work_units AS unit
         ON unit.job_id = $2 AND unit.unit_id = frozen.value->>'row_id'
       LEFT JOIN inventory_import_batch_rows AS outcome
         ON outcome.row_id = frozen.value->>'row_id'
       ORDER BY frozen.ordinal
       LIMIT $4`,
      [
        JSON.stringify(input.acceptedRows.slice(ordinal, ordinal + IMPORT_COMMIT_CENSUS_PAGE_SIZE)),
        input.jobId,
        ordinal,
        IMPORT_COMMIT_CENSUS_PAGE_SIZE,
      ],
    );
    if (page.rows.length === 0) {
      if (ordinal < total) return commitCensusReconciliationRequired();
      break;
    }
    for (const row of page.rows) {
      const nextOrdinal = Number(row.ordinal);
      if (!Number.isSafeInteger(nextOrdinal) || nextOrdinal <= ordinal) return commitCensusReconciliationRequired();
      ordinal = nextOrdinal;
      if (
        typeof row.row_id !== "string" ||
        row.row_id.length === 0 ||
        typeof row.expected_batch_id !== "string" ||
        typeof row.expected_status !== "string"
      )
        return commitCensusReconciliationRequired();
      const rowNumber = Number(row.row_number);
      if (
        !Number.isSafeInteger(rowNumber) ||
        rowNumber < 0 ||
        row.expected_batch_id !== input.batchId ||
        !["accepted", "committed"].includes(row.expected_status)
      )
        return commitCensusReconciliationRequired();
      if (acceptedRows.has(row.row_id)) return commitCensusReconciliationRequired();
      acceptedRows.set(row.row_id, { rowNumber, batchId: row.expected_batch_id, status: row.expected_status });
      const unit = row.unit;
      const outcome = row.outcome;
      if (!unit || !outcome || unit.unit_id !== row.row_id || unit.unit_kind !== "commit-row-v1")
        return commitCensusReconciliationRequired();
      if (
        outcome.row_id !== row.row_id ||
        outcome.batch_id !== input.batchId ||
        !["accepted", "committed", "rejected"].includes(outcome.status)
      ) {
        return commitCensusReconciliationRequired();
      }
      if (unit.claim_owner_id !== null || unit.claim_token !== null || unit.claimed_until !== null) {
        return commitCensusReconciliationRequired();
      }
      if (unit.state === "queued") {
        if (outcome.status !== "accepted" && outcome.status !== "committed")
          return commitCensusReconciliationRequired();
        sawNonterminal = true;
        continue;
      }
      // A row settles as committed, or as refused because its item couldn't give up the stock.
      const refused = unit.state === "skipped";
      if (!refused && unit.state !== "completed") return commitCensusReconciliationRequired();
      if (!isRecord(unit.payload) || Number(unit.payload.rowNumber) !== rowNumber)
        return commitCensusReconciliationRequired();
      if (
        !isRecord(unit.result) ||
        unit.result.rowId !== row.row_id ||
        unit.result.status !== (refused ? "rejected" : "committed")
      )
        return commitCensusReconciliationRequired();
      if (refused) {
        if (outcome.status !== "rejected" || outcome.committed_at !== null) return commitCensusReconciliationRequired();
      } else if (
        outcome.status !== "committed" ||
        !Number.isSafeInteger(Number(outcome.commit_generation)) ||
        Number(outcome.commit_generation) < 1 ||
        outcome.committed_at === null
      ) {
        return commitCensusReconciliationRequired();
      }
      if (completedRows.has(row.row_id)) return commitCensusReconciliationRequired();
      completedRows.add(row.row_id);
      completed += 1;
    }
  }

  if (ordinal !== total || acceptedRows.size !== total || completedRows.size !== completed) {
    return commitCensusReconciliationRequired();
  }

  let afterUnitId = "";
  let unitCount = 0;
  for (;;) {
    const units = await db.query<CommitCensusUnit>(
      `SELECT unit_id, unit_kind, state, payload, result, claim_owner_id, claim_token, claimed_until
       FROM inventory_import_batch_work_units
       WHERE job_id = $1 AND unit_id > $2
       ORDER BY unit_id
       LIMIT $3`,
      [input.jobId, afterUnitId, IMPORT_COMMIT_CENSUS_PAGE_SIZE],
    );
    if (units.rows.length === 0) break;
    for (const unit of units.rows) {
      afterUnitId = unit.unit_id;
      unitCount += 1;
      if (unit.unit_kind !== "commit-row-v1" || !acceptedRows.has(unit.unit_id))
        return commitCensusReconciliationRequired();
    }
  }
  if (unitCount !== total) return commitCensusReconciliationRequired();

  return { total, completed, complete: total > 0 && !sawNonterminal && completed === total };
}

// A shadow's stored 'expired' is for releases before the marker (connector-shadows.ts); its status is derived.
const IMPORT_BATCH_STATUS_SQL = `CASE
  WHEN status = 'expired' AND NOT ${isConnectorShadowSql("inventory_import_batches.batch_id")} THEN 'expired'
  WHEN total_count > 0
   AND accepted_count > 0
   AND committed_count = accepted_count
    THEN 'committed'
  WHEN EXISTS (SELECT 1 FROM inventory_import_batch_jobs AS job
    WHERE job.payload->>'batchId' = inventory_import_batches.batch_id
      AND job.payload->>'accountId' = inventory_import_batches.account_id
      AND job.job_kind = ANY(ARRAY[${IMPORT_BATCH_CREATE_JOB_KINDS_SQL}]::text[]) AND job.status = 'failed') THEN 'failed-safe'
  WHEN EXISTS (SELECT 1 FROM inventory_import_batch_jobs AS job
    WHERE job.payload->>'batchId' = inventory_import_batches.batch_id
      AND job.payload->>'accountId' = inventory_import_batches.account_id
      AND job.job_kind = ANY(ARRAY[${IMPORT_BATCH_CREATE_JOB_KINDS_SQL}]::text[]) AND job.status IN ('queued', 'running')) THEN 'validating'
  WHEN EXISTS (SELECT 1 FROM inventory_import_batch_jobs AS job
    WHERE job.payload->>'batchId' = inventory_import_batches.batch_id
      AND job.payload->>'accountId' = inventory_import_batches.account_id
      AND job.job_kind = 'commit' AND job.status IN ('queued', 'running')) THEN 'committing'
  WHEN committed_count > 0 THEN 'partial'
  WHEN EXISTS (SELECT 1 FROM inventory_import_batch_jobs AS job
    WHERE job.payload->>'batchId' = inventory_import_batches.batch_id
      AND job.payload->>'accountId' = inventory_import_batches.account_id
      AND job.job_kind = ANY(ARRAY[${IMPORT_BATCH_CREATE_JOB_KINDS_SQL}]::text[]) AND job.status = 'completed'
      AND (job.progress->>'total')::integer <> inventory_import_batches.total_count) THEN 'ambiguous'
  WHEN total_count > 0 THEN 'ready-to-commit'
  ELSE 'uploaded'
END`;

/** Skipped for a shadow, a TCGplayer export that can hold every listing a seller has. */
const UNPRICED_COUNT_SQL = `CASE WHEN ${isConnectorShadowSql("inventory_import_batches.batch_id")} THEN 0 ELSE
         (SELECT count(*)::integer FROM inventory_import_batch_rows AS unpriced_row
          WHERE unpriced_row.batch_id = inventory_import_batches.batch_id
            AND inventory_import_batches.source_key IN (${MARKETPLACE_FILE_SOURCE_KEYS_SQL})
            AND unpriced_row.status = 'accepted' AND unpriced_row.total_quantity > 0
            AND unpriced_row.source_price_amount IS NULL
            AND unpriced_row.raw_row->>'pendingQuantityDelta' IS NULL)
       END`;

function normalizeRow(row: RawImportBatchRow, sourceKey: InventoryImportSourceKey): InventoryImportBatchRow {
  const importSkipReason =
    typeof row.raw_row === "object" && row.raw_row !== null && !Array.isArray(row.raw_row)
      ? (row.raw_row as Record<string, unknown>).importSkipReason
      : undefined;
  return {
    ...row,
    ...UNNAMED_ITEM,
    needs_seller: importRowNeedsSeller({
      sourceKey,
      status: row.status,
      resolutionStatus: row.resolution_status,
      productId: row.product_id,
      committedAt: row.committed_at,
      importSkipReason: typeof importSkipReason === "string" && importSkipReason.length > 0 ? importSkipReason : null,
    }),
    // Only a row still rejected and uncommitted can be held. The stored code is advisory: a release that
    // predates it resolves or commits a row without clearing it.
    held_reason:
      row.status === "rejected" && (row.committed_at === null || row.committed_at === undefined)
        ? readImportRowHeldReason(row.held_reason)
        : null,
    acquisition_occurred_at:
      row.acquisition_occurred_at === null || row.acquisition_occurred_at === undefined
        ? null
        : new Date(row.acquisition_occurred_at).toISOString(),
    committed_at:
      row.committed_at === null || row.committed_at === undefined ? null : new Date(row.committed_at).toISOString(),
    raw_row:
      typeof row.raw_row === "object" && row.raw_row !== null && !Array.isArray(row.raw_row)
        ? (row.raw_row as Record<string, string>)
        : {},
    external_reference:
      typeof row.external_reference === "object" &&
      row.external_reference !== null &&
      !Array.isArray(row.external_reference)
        ? (row.external_reference as InventoryImportExternalReference)
        : null,
    selected_options: Array.isArray(row.selected_options)
      ? (row.selected_options as InventoryImportBatchRow["selected_options"])
      : [],
    validation_errors: Array.isArray(row.validation_errors)
      ? row.validation_errors.filter((value): value is string => typeof value === "string")
      : [],
  };
}

/** What a stored product schema says about a selection; null when the schema can't be read. */
function readStoredSchema<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    // These reads only use the two stored values, so a wrong shape is the one way they raise a TypeError.
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/**
 * The chosen options in words. A stored product schema that is not the shape it should be leaves this row without
 * them, rather than the whole batch without an answer.
 */
function chosenOptionsInWords(
  schema: InventoryProductSchema | null,
  selection: InventoryImportBatchRow["selected_options"],
): string | null {
  return readStoredSchema(() => summarizeSelectedOptions(schema, selection)) || null;
}

/**
 * Names each row's matched item from Inventory's copy of the catalog, as the stock list does. A read of
 * a whole batch goes a page at a time, so it never holds every item's product schema at once.
 */
async function nameImportBatchRows(
  db: PgQueryable,
  rows: readonly InventoryImportBatchRow[],
): Promise<InventoryImportBatchRow[]> {
  const named: InventoryImportBatchRow[] = [];
  for (let start = 0; start < rows.length; start += IMPORT_ITEM_NAMES_PAGE_SIZE) {
    const page = rows.slice(start, start + IMPORT_ITEM_NAMES_PAGE_SIZE);
    const itemIds = [...new Set(page.flatMap((row) => (row.catalog_item_id ? [row.catalog_item_id] : [])))];
    if (itemIds.length === 0) {
      named.push(...page);
      continue;
    }
    const items = await db.query<{
      catalog_item_id: string;
      language_code: string;
      title: string;
      subtitle: string | null;
      card_variant: string | null;
      product_schema: InventoryProductSchema | null;
    }>(
      `SELECT catalog_item_id, language_code, title, subtitle, card_variant, product_schema
       FROM inventory_catalog_items
       WHERE catalog_item_id = ANY($1::text[])`,
      [itemIds],
    );
    const byId = new Map(items.rows.map((item) => [item.catalog_item_id, item]));
    for (const row of page) {
      const item = row.catalog_item_id ? byId.get(row.catalog_item_id) : undefined;
      // An item whose name has not arrived is stored with an empty title.
      named.push(
        item?.title.trim()
          ? {
              ...row,
              item_title: item.title,
              item_language_code: item.language_code,
              item_subtitle: item.subtitle,
              card_variant: item.card_variant,
              product_summary: chosenOptionsInWords(item.product_schema, row.selected_options),
            }
          : row,
      );
    }
  }
  return named;
}

export async function getImportBatch(
  db: PgQueryable,
  batchId: string,
  accountId: string,
  page?: Readonly<{ limit: number; offset?: number }>,
  options?: Readonly<{
    stockProgressionEnabled?: boolean;
    /** False for a command that only needs the rows' own facts: it reads every row and shows none. */
    itemNames?: boolean;
  }>,
): Promise<InventoryImportBatchDetail | null> {
  const countsUnpriced = page?.limit !== 0;
  const batchResult = await db.query<
    InventoryImportBatch & Readonly<{ held_count?: number | string | null; unpriced_count?: number | string | null }>
  >(
    `SELECT
       batch_id,
       account_id,
       ${IMPORT_BATCH_STATUS_SQL} AS status,
       source_key,
       adapter_version,
       quantity_mode,
       default_storage_location_id,
       total_count,
       accepted_count,
       rejected_count,
       committed_count,
       created_at,
       updated_at,
       ${connectorShadowColumnSql},
       (SELECT count(*)::integer FROM inventory_import_batch_rows AS held_row
        WHERE held_row.batch_id = inventory_import_batches.batch_id
          AND held_row.status = 'rejected' AND held_row.committed_at IS NULL
          AND held_row.held_reason IN (${INVENTORY_IMPORT_ROW_HELD_REASONS.map((reason) => `'${reason}'`).join(", ")})
       ) AS held_count,
       ${countsUnpriced ? UNPRICED_COUNT_SQL : "NULL::integer"} AS unpriced_count
     FROM inventory_import_batches
     WHERE batch_id = $1
       AND account_id = $2`,
    [batchId, accountId],
  );
  const stored = batchResult.rows[0];
  if (!stored) {
    return null;
  }
  const { held_count: heldCount, unpriced_count: unpricedCount, ...batch } = stored;

  const rows = await db.query<RawImportBatchRow>(
    `SELECT
       row_id,
       batch_id,
       row_number,
       status,
       raw_row,
       external_reference,
       row_fingerprint,
       quantity_mode,
       quantity_delta,
       set_quantity,
       source_price_amount::text,
       resolution_status,
       catalog_item_id,
       product_id,
       selected_options,
       storage_location_id,
       total_quantity,
       -- A row stored before such dates were refused still imports its stock, without a purchase date.
       (SELECT acquisition_occurred_at::text
         WHERE acquisition_occurred_at >= '${EARLIEST_ACQUISITION_AT}'::timestamptz) AS acquisition_occurred_at,
       acquisition_cost_amount::text,
       NULLIF(raw_row->>'acquisitionCostCurrencyCode', '') AS acquisition_cost_currency_code,
       seller_sku,
       listing_price_amount::text,
       NULLIF(raw_row->>'listingPriceCurrencyCode', '') AS listing_price_currency_code,
       listing_quantity_cap,
       row_note,
       validation_errors,
       held_reason,
       committed_inventory_item_id,
       CASE WHEN outbox.state = 'failed' THEN NULL
            ELSE import_row.committed_listing_id END AS committed_listing_id,
       committed_at,
       import_row.created_at,
       import_row.updated_at,
       to_char(import_row.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS row_version
     FROM inventory_import_batch_rows AS import_row
     LEFT JOIN inventory_import_draft_listing_outbox AS outbox
       ON outbox.message_id = import_row.row_id
      AND outbox.import_batch_id = import_row.batch_id
     WHERE import_row.batch_id = $1
     ORDER BY import_row.row_number ASC${page ? " LIMIT $2 OFFSET $3" : ""}`,
    page ? [batchId, Math.max(0, Math.min(page.limit, 100)), Math.max(0, page.offset ?? 0)] : [batchId],
  );

  const readiness = importBatchCommitReadiness({
    status: batch.status,
    acceptedCount: batch.accepted_count,
    committedCount: batch.committed_count,
    stockProgressionEnabled: options?.stockProgressionEnabled,
  });
  // A shadow is never applied: nothing is ready to commit and no row asks the seller for a fix here.
  const shadow = Boolean(batch.connector_shadow);
  const normalizedRows = rows.rows.map((row) => {
    const normalized = normalizeRow(row, batch.source_key);
    return shadow ? { ...normalized, needs_seller: false } : normalized;
  });
  return {
    ...batch,
    held_count: Number(heldCount ?? 0),
    ...(countsUnpriced ? { unpriced_count: Number(unpricedCount ?? 0) } : {}),
    can_commit: readiness.canCommit && !shadow,
    commit_ready_count: shadow ? 0 : readiness.commitReadyCount,
    rows: options?.itemNames === false ? normalizedRows : await nameImportBatchRows(db, normalizedRows),
  };
}

/** The item, printing and location a row stocks. */
export type InventoryImportStockTarget = Readonly<{
  catalog_item_id: string;
  product_id: string;
  storage_location_id: string;
}>;

/**
 * The Replace rows whose stock takes more than their own quantity to decide, and only those: a file can hold
 * thousands. Either another row of the file sets the same stock, the seller has several entries of it, or the
 * row is one graded card that sold out.
 */
export async function listSharedStockRows(db: PgQueryable, batchId: string, accountId: string) {
  const result = await db.query<
    InventoryImportStockTarget &
      Pick<InventoryImportBatchRow, "row_id" | "row_number" | "status" | "quantity_mode" | "raw_row" | "set_quantity">
  >(
    `WITH replacing AS (
       SELECT row_id, catalog_item_id, product_id, storage_location_id,
         count(*) OVER (PARTITION BY catalog_item_id, product_id, storage_location_id) AS rows_for_stock
       FROM inventory_import_batch_rows
       WHERE batch_id = $1 AND quantity_mode = 'replace' AND status IN ('accepted', 'committed')
         AND catalog_item_id IS NOT NULL AND product_id IS NOT NULL AND storage_location_id IS NOT NULL
     ), several AS (
       SELECT catalog_catalog_item_id, product_id, storage_location_id
       FROM inventory_items
       WHERE account_id = $2
       GROUP BY catalog_catalog_item_id, product_id, storage_location_id
       HAVING count(*) > 1
     )
     SELECT import_row.row_id, import_row.row_number, import_row.status, import_row.quantity_mode,
       import_row.raw_row, import_row.set_quantity, import_row.catalog_item_id, import_row.product_id,
       import_row.storage_location_id
     FROM replacing
     LEFT JOIN several ON several.catalog_catalog_item_id = replacing.catalog_item_id
       AND several.product_id = replacing.product_id
       AND several.storage_location_id = replacing.storage_location_id
     JOIN inventory_import_batch_rows AS import_row ON import_row.row_id = replacing.row_id
     WHERE replacing.rows_for_stock > 1 OR several.product_id IS NOT NULL
       OR (import_row.set_quantity = 0 AND import_row.raw_row->>'namesOneCard' = 'true')
     ORDER BY import_row.row_number`,
    [batchId, accountId],
  );
  return result.rows;
}

/** Which of these rows are graded cards of an eBay file, the only kind with a place for their certificates. */
export async function findGradedEbayRows(
  db: PgQueryable,
  batchId: string,
  rowIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const graded = new Set<string>();
  for (let start = 0; start < rowIds.length; start += IMPORT_ITEM_NAMES_PAGE_SIZE) {
    const page = await db.query<
      Pick<InventoryImportBatchRow, "row_id" | "selected_options"> &
        Readonly<{ product_schema: InventoryProductSchema | null }>
    >(
      `SELECT import_row.row_id, import_row.selected_options, item.product_schema
       FROM inventory_import_batches AS batch
       JOIN inventory_import_batch_rows AS import_row ON import_row.batch_id = batch.batch_id
       JOIN inventory_catalog_items AS item ON item.catalog_item_id = import_row.catalog_item_id
       WHERE batch.batch_id = $1 AND batch.source_key = 'ebay-csv' AND import_row.row_id = ANY($2::text[])`,
      [batchId, rowIds.slice(start, start + IMPORT_ITEM_NAMES_PAGE_SIZE)],
    );
    for (const { row_id, selected_options, product_schema } of page.rows) {
      const kind = readStoredSchema(() => classifyInventoryGradedSelection(product_schema, selected_options).kind);
      if (kind === "graded") graded.add(row_id);
    }
  }
  return graded;
}

/** Every inventory item the seller has for these targets, oldest first. */
export async function listStockEntries(
  db: PgQueryable,
  accountId: string,
  targets: readonly InventoryImportStockTarget[],
) {
  const result = await db.query<InventoryImportStockTarget & StockEntry>(
    `SELECT
       item.item_id,
       item.catalog_catalog_item_id AS catalog_item_id,
       item.product_id,
       item.storage_location_id,
       item.total_quantity,
       COALESCE(active_holds.held_quantity, 0)::integer AS held_quantity,
       item.graded_card->>'certificationNumber' IS NOT NULL AS names_card
     FROM jsonb_to_recordset($2::jsonb) AS target(catalog_item_id text, product_id text, storage_location_id text)
     JOIN inventory_items AS item
       ON item.account_id = $1
      AND item.catalog_catalog_item_id = target.catalog_item_id
      AND item.product_id = target.product_id
      AND item.storage_location_id = target.storage_location_id
     LEFT JOIN LATERAL (
       SELECT SUM(quantity)::integer AS held_quantity
       FROM inventory_holds
       WHERE inventory_holds.item_id = item.item_id
         AND status = 'active'
     ) AS active_holds
       ON true
     ORDER BY item.created_at ASC, item.item_id ASC`,
    [
      accountId,
      JSON.stringify(
        targets.map(({ catalog_item_id, product_id, storage_location_id }) => ({
          catalog_item_id,
          product_id,
          storage_location_id,
        })),
      ),
    ],
  );
  return result.rows;
}

/**
 * The items of one stock that the stock list is behind on: listed ones with later events in their stream, then
 * those import rows wrote that it doesn't show yet, oldest first. An item keeps its Product and location, so
 * the rows that wrote it still say which stock it is.
 */
export async function listItemIdsAheadOfStockList(
  db: PgQueryable,
  accountId: string,
  target: InventoryImportStockTarget,
): Promise<readonly string[]> {
  const result = await db.query<{ item_id: string }>(
    `SELECT item.item_id, NULL::timestamptz AS written_at
     FROM inventory_items AS item
     JOIN event_store_streams AS stream ON stream.stream_id = 'inventory.item-' || item.item_id
     WHERE item.account_id = $1
       AND item.storage_location_id = $2
       AND item.catalog_catalog_item_id = $3
       AND item.product_id = $4
       AND stream.current_version > item.last_stream_version
     UNION ALL
     SELECT import_row.committed_inventory_item_id, min(import_row.committed_at)
     FROM inventory_import_batches AS batch
     JOIN inventory_import_batch_rows AS import_row ON import_row.batch_id = batch.batch_id
     JOIN event_store_streams AS stream ON stream.stream_id = 'inventory.item-' || import_row.committed_inventory_item_id
     WHERE batch.account_id = $1
       AND import_row.storage_location_id = $2
       AND import_row.catalog_item_id = $3
       AND import_row.product_id = $4
       AND import_row.status = 'committed'
       AND import_row.committed_inventory_item_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM inventory_items AS item WHERE item.item_id = import_row.committed_inventory_item_id
       )
     GROUP BY import_row.committed_inventory_item_id
     ORDER BY written_at NULLS FIRST, item_id`,
    [accountId, target.storage_location_id, target.catalog_item_id, target.product_id],
  );
  return result.rows.map((row) => row.item_id);
}

export async function listImportBatches(
  db: PgQueryable,
  params: Readonly<{ accountId: string; limit?: number; offset?: number }>,
) {
  const limit = Math.max(1, Math.min(params.limit ?? 25, 100));
  const offset = Math.max(0, params.offset ?? 0);
  const [countResult, itemResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM inventory_import_batches
       WHERE account_id = $1
         AND ${notSupersededConnectorShadowSql("inventory_import_batches.batch_id")}`,
      [params.accountId],
    ),
    db.query<InventoryImportBatch>(
      `SELECT
         batch_id,
         account_id,
         ${IMPORT_BATCH_STATUS_SQL} AS status,
         source_key,
         adapter_version,
         quantity_mode,
         default_storage_location_id,
         total_count,
         accepted_count,
         rejected_count,
         committed_count,
         created_at,
         updated_at,
         ${connectorShadowColumnSql}
       FROM inventory_import_batches
       WHERE account_id = $1
         AND ${notSupersededConnectorShadowSql("inventory_import_batches.batch_id")}
       ORDER BY updated_at DESC, batch_id DESC
       LIMIT $2 OFFSET $3`,
      [params.accountId, limit, offset],
    ),
  ]);

  return {
    items: itemResult.rows,
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}
