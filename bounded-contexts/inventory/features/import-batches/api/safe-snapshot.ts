import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { inventoryMutationFingerprint } from "../../../support/runtime-support/mutation-intent";
import { importRowWithinLimits, parseImportCsv, type ImportCsvRow } from "../domain/csv";
import { checkEbayImportConflicts, rowSlab } from "../domain/ebay-import-conflicts";
import {
  getInventoryImportSourceAdapter,
  hasTcgplayerLiveColumns,
  type InventoryImportQuantityMode,
  type InventoryImportSourceKey,
  type NormalizedInventoryImportRow,
} from "../domain/import-source-adapters";

export const INVENTORY_IMPORT_SNAPSHOT_PAGE_SIZE = 100;
const valueKeys = new Set([
  "catalogItemId",
  "productId",
  "storageLocationId",
  "totalQuantity",
  "acquisitionOccurredAt",
  "acquisitionCostAmount",
  "acquisitionCostCurrencyCode",
  "sellerSku",
  "listingPriceAmount",
  "listingPriceCurrencyCode",
  "listingQuantityCap",
  "rowNote",
  "importSkipReason",
  "sourceListId",
  "sourceListVersion",
  "sourceLineId",
  "sourceRowId",
  "sourcePriceAmount",
  "sourceQuantity",
  "storageLocation",
  "namesOneCard",
  "ebayGrader",
  "ebayCertificate",
]);
const liveEvidenceKeys = new Set([
  "tcgplayerSku",
  "tcgplayerProductId",
  "tcgplayerCustomListingId",
  "pendingQuantityDelta",
  "lowPriceAmount",
  "marketPriceAmount",
  "askingPriceAmount",
]);
const rowKeys = [
  "rowNumber",
  "values",
  "rawRow",
  "externalReference",
  "externalReferences",
  "selectedOptionCandidates",
  "rowFingerprint",
];
const referenceKeys = ["providerKey", "externalKey", "displayName", "targetIntent"];
const targetIntents = [
  "product-reference",
  "catalog-item-reference",
  "account-sku",
  "gtin-reference",
  "source-listing-reference",
  "source-product-reference",
];

export type InventoryImportSnapshotInput = Readonly<{
  accountId: string;
  csvText?: string;
  parsedRows?: readonly ImportCsvRow[];
  sourceKey?: InventoryImportSourceKey;
  quantityMode?: InventoryImportQuantityMode;
  defaultStorageLocationId?: string | null;
}>;

export type InventoryImportSnapshotHeader = Readonly<{
  version: 1;
  accountId: string;
  sourceKey: InventoryImportSourceKey;
  adapterVersion: number;
  quantityMode: InventoryImportQuantityMode;
  defaultStorageLocationId: string | null;
  rowCount: number;
  hash: string;
}>;
export type InventoryImportSnapshot = Readonly<{
  header: InventoryImportSnapshotHeader;
  rows: readonly NormalizedInventoryImportRow[];
}>;
type ProofNode = Readonly<{ hash: string; side: "left" | "right" }>;

function rowLeaf(row: NormalizedInventoryImportRow) {
  return inventoryMutationFingerprint({ rowNumber: row.rowNumber, rowFingerprint: row.rowFingerprint });
}

function snapshotTree(rows: readonly NormalizedInventoryImportRow[]) {
  const levels = [rows.map(rowLeaf)];
  while (levels[levels.length - 1].length > 1) {
    const previous = levels[levels.length - 1];
    const next: string[] = [];
    for (let index = 0; index < previous.length; index += 2) {
      next.push(inventoryMutationFingerprint({ left: previous[index], right: previous[index + 1] ?? previous[index] }));
    }
    levels.push(next);
  }
  return {
    root: levels[levels.length - 1][0],
    proof: (index: number): readonly ProofNode[] => {
      const proof: ProofNode[] = [];
      for (const level of levels.slice(0, -1)) {
        const right = index % 2 === 0;
        proof.push({ side: right ? "right" : "left", hash: level[right ? index + 1 : index - 1] ?? level[index] });
        index = Math.floor(index / 2);
      }
      return proof;
    },
  };
}

function verifyRowProof(
  header: InventoryImportSnapshotHeader,
  row: NormalizedInventoryImportRow,
  index: number,
  value: unknown,
) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= header.rowCount || !Array.isArray(value)) invalid();
  let width = header.rowCount;
  let hash = rowLeaf(row);
  let step = 0;
  while (width > 1) {
    const node = object(value[step++], ["hash", "side"]);
    const right = index % 2 === 0;
    if (node.side !== (right ? "right" : "left") || typeof node.hash !== "string" || !/^[a-f0-9]{64}$/.test(node.hash))
      invalid();
    if (right && index + 1 === width && node.hash !== hash) invalid();
    hash = inventoryMutationFingerprint(right ? { left: hash, right: node.hash } : { left: node.hash, right: hash });
    width = Math.ceil(width / 2);
    index = Math.floor(index / 2);
  }
  const { hash: expected, ...metadata } = header;
  if (step !== value.length || inventoryMutationFingerprint({ ...metadata, root: hash }) !== expected) invalid();
}

/** The largest row number the stored rows can hold. */
const MAX_ROW_NUMBER = 2_147_483_647;

function invalid(): never {
  throw new InventoryDomainError("Import source snapshot is invalid; reselect the source or reconcile this attempt.");
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !keys.includes(key))) invalid();
  return result;
}

/**
 * Text that looks like a link, a file path or a credential. Trading cards are named "Token: Yami
 * Yugi", so a word after "token:" or "secret:" and a space is a name unless it is long and unbroken.
 */
const unsafeText =
  /(?:\b(?:https?|file|s3):\/\/|\b[A-Za-z]:[\\/]|\\\\|\b(?:password|authorization|credential)\s*[:=]|\b(?:secret|token)\s*(?:=|:(?!\s)|:\s+[^\s]{24,}))/i;

function safeText(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 1_024 ||
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/u.test(value) ||
    unsafeText.test(value)
  )
    invalid();
  return value.trim();
}

export const INVENTORY_IMPORT_LEGACY_VALUE_MARKER = "[legacy import value redacted during source migration]";

export function sanitizeInventoryImportLegacyText(value: unknown): string {
  try {
    return safeText(value);
  } catch {
    return INVENTORY_IMPORT_LEGACY_VALUE_MARKER;
  }
}

function isValueKey(key: string, includeLiveEvidence = true) {
  return (
    valueKeys.has(key) || (includeLiveEvidence && liveEvidenceKeys.has(key)) || /^option:[A-Za-z0-9_-]+$/.test(key)
  );
}

function isSafeStoredText(value: unknown) {
  return typeof value === "string" && sanitizeInventoryImportLegacyText(value) === value;
}

/**
 * A retained raw row already in the snapshot's safe value shape, including one a
 * previous migration redacted. Re-normalizing it through its source adapter would
 * only lose adapter-derived values, so it is left as stored.
 */
export function isInventoryImportSafeRawRow(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, text]) =>
    key === "legacyMigrationWarnings"
      ? Array.isArray(text) &&
        text.every(
          (warning) =>
            warning &&
            typeof warning === "object" &&
            !Array.isArray(warning) &&
            Object.values(warning).every(isSafeStoredText),
        )
      : isValueKey(key) && isSafeStoredText(text),
  );
}

function safeValues(value: unknown): Readonly<Record<string, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const result: Record<string, string> = {};
  for (const [key, text] of Object.entries(value)) {
    if (!isValueKey(key)) invalid();
    result[key] = safeText(text);
  }
  return result;
}

function safeRow(row: NormalizedInventoryImportRow): NormalizedInventoryImportRow {
  const live =
    row.values.pendingQuantityDelta !== undefined &&
    (row.externalReference?.providerKey === "tcgplayer" || row.values.importSkipReason !== undefined);
  const {
    namesOneCard: _claimed,
    ebayGrader: _grader,
    ebayCertificate: _certificate,
    ...given
  } = {
    ...row.rawRow,
    ...row.values,
  };
  const values = Object.fromEntries(
    Object.entries(given)
      .filter(([key]) => isValueKey(key, live))
      .map(([key, text]) => [key, safeText(text)]),
  );
  // Kept only together, as the card they name. A file can't say itself that a row names one card.
  const slab = rowSlab(row.values);
  if (slab) {
    values.namesOneCard = "true";
    if (isSafeStoredText(slab.gradingCompany) && isSafeStoredText(slab.certificationNumber)) {
      values.ebayGrader = slab.gradingCompany;
      values.ebayCertificate = slab.certificationNumber;
    }
  }
  const externalReferences = row.externalReferences.map((reference) => ({
    providerKey: safeText(reference.providerKey),
    externalKey: safeText(reference.externalKey),
    displayName: reference.displayName === null ? null : safeText(reference.displayName),
    ...(reference.targetIntent ? { targetIntent: reference.targetIntent } : {}),
  }));
  const selectedOptionCandidates = row.selectedOptionCandidates.map((candidate) => ({
    dimensionKey: safeText(candidate.dimensionKey),
    value: safeText(candidate.value),
  }));
  for (const [key, text] of Object.entries(row.rawRow)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (
      ["condition", "form"].includes(normalized) &&
      text.trim() &&
      !selectedOptionCandidates.some((candidate) => candidate.dimensionKey.toLowerCase() === normalized)
    ) {
      selectedOptionCandidates.push({ dimensionKey: normalized, value: safeText(text) });
    }
  }
  const intent = {
    rowNumber: row.rowNumber,
    values,
    rawRow: values,
    externalReference: externalReferences[0] ?? null,
    externalReferences,
    selectedOptionCandidates,
  };
  return { ...intent, rowFingerprint: inventoryMutationFingerprint(intent) };
}

// Retained history needs safe row evidence, never a new executable job or inferred job intent.
export function sanitizeInventoryImportLegacyRow(sourceKey: InventoryImportSourceKey | undefined, row: ImportCsvRow) {
  const [normalized] = getInventoryImportSourceAdapter(sourceKey).normalize({
    parsedRows: [row],
    quantityMode: "replace",
  });
  return readInventoryImportSnapshotRow(safeRow(normalized)).rawRow;
}

/** Rows an old adapter normalized kept a location's name only in their raw columns. */
function retainedLocationName(rawRow: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const named = Object.entries(rawRow).find(
    ([key, text]) =>
      ["storagelocation", "storagelocationname", "location", "locationname"].includes(
        key.toLowerCase().replace(/[^a-z0-9]/g, ""),
      ) && text.trim(),
  );
  return named ? { storageLocation: named[1] } : {};
}

export function prepareInventoryImportLegacySnapshot(
  input: InventoryImportSnapshotInput,
  normalizedRows?: readonly NormalizedInventoryImportRow[],
): InventoryImportSnapshot {
  if (normalizedRows) {
    // The old adapter could bind the wrong Product and synthesize a draft. Check
    // original headers before safeRow discards them; these jobs need reconciliation.
    if (
      normalizedRows.some(
        (row) =>
          (input.sourceKey === "tcgplayer-csv" ||
            (!input.sourceKey && row.externalReference?.providerKey === "tcgplayer")) &&
          hasTcgplayerLiveColumns(row.rawRow ?? row.values),
      )
    )
      throw new InventoryDomainError("Legacy TCGplayer Live mapping requires reconciliation.");
    const rows = normalizedRows.map((row) =>
      safeRow({
        ...row,
        values: { ...retainedLocationName(row.rawRow ?? row.values), ...row.values },
        rawRow: row.rawRow ?? row.values,
        externalReferences: row.externalReferences ?? (row.externalReference ? [row.externalReference] : []),
        selectedOptionCandidates: row.selectedOptionCandidates ?? [],
      }),
    );
    return snapshotFromRows(input, rows, "legacy");
  }
  // Retained v0 jobs were accepted by the original permissive CSV reader.
  // This reader is never used for a new request or a v1 stored snapshot.
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  const text = input.csvText ?? "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') {
        cell += '"';
        index++;
      } else quoted = !quoted;
    } else if (char === "," && !quoted) {
      record.push(cell);
      cell = "";
    } else if ((char === "\r" || char === "\n") && !quoted) {
      if (char === "\r" && text[index + 1] === "\n") index++;
      record.push(cell);
      records.push(record);
      record = [];
      cell = "";
    } else cell += char;
  }
  record.push(cell);
  records.push(record);
  const retained = records.filter((row) => row.some((value) => value.trim()));
  const headers = retained[0]?.map((header) => header.trim()) ?? [];
  const parsedRows =
    input.parsedRows ??
    retained.slice(1).map((cells, index) => ({
      rowNumber: index + 2,
      values: Object.fromEntries(
        headers.flatMap((header, column) => (header ? [[header, cells[column]?.trim() ?? ""]] : [])),
      ),
    }));
  const adapter = getInventoryImportSourceAdapter(input.sourceKey);
  return snapshotFromRows(
    input,
    adapter.normalize({ ...input, parsedRows, quantityMode: input.quantityMode ?? "add" }).map(safeRow),
    "legacy",
  );
}

export function readInventoryImportSnapshotRow(value: unknown): NormalizedInventoryImportRow {
  const row = object(value, rowKeys);
  if (!Number.isSafeInteger(row.rowNumber) || Number(row.rowNumber) < 1) invalid();
  safeValues(row.values);
  safeValues(row.rawRow);
  if (inventoryMutationFingerprint(row.values) !== inventoryMutationFingerprint(row.rawRow)) invalid();
  if (
    !Array.isArray(row.externalReferences) ||
    row.externalReferences.length > 32 ||
    !Array.isArray(row.selectedOptionCandidates) ||
    row.selectedOptionCandidates.length > 64
  )
    invalid();
  for (const value of row.externalReferences) {
    const reference = object(value, referenceKeys);
    if (!safeText(reference.providerKey) || !safeText(reference.externalKey)) invalid();
    if (reference.displayName !== null) safeText(reference.displayName);
    if (reference.targetIntent !== undefined && !targetIntents.includes(String(reference.targetIntent))) invalid();
  }
  if (
    inventoryMutationFingerprint(row.externalReference) !==
    inventoryMutationFingerprint(row.externalReferences[0] ?? null)
  )
    invalid();
  for (const value of row.selectedOptionCandidates) {
    const candidate = object(value, ["dimensionKey", "value"]);
    if (!safeText(candidate.dimensionKey) || !safeText(candidate.value)) invalid();
  }
  const { rowFingerprint, ...intent } = row;
  if (rowFingerprint !== inventoryMutationFingerprint(intent)) invalid();
  return row as unknown as NormalizedInventoryImportRow;
}

export function prepareInventoryImportSnapshot(input: InventoryImportSnapshotInput): InventoryImportSnapshot {
  const quantityMode = input.quantityMode ?? "add";
  if (quantityMode !== "add" && quantityMode !== "replace") invalid();
  const adapter = getInventoryImportSourceAdapter(input.sourceKey);
  const sourceRowNumbers = adapter.sourceKey === "ebay-csv" ? ([] as number[]) : undefined;
  const read = input.parsedRows ?? parseImportCsv(input.csvText ?? "", sourceRowNumbers);
  const seen = new Set<number>();
  for (const value of read) {
    // Only this file's own reader says that a row is refused.
    const row = object(value, input.parsedRows ? ["rowNumber", "values"] : ["rowNumber", "values", "refusal"]);
    const { rowNumber } = row;
    if (typeof rowNumber !== "number" || !Number.isSafeInteger(rowNumber)) invalid();
    if (rowNumber < 1 || rowNumber > MAX_ROW_NUMBER || seen.has(rowNumber)) invalid();
    seen.add(rowNumber);
    if (
      !row.values ||
      typeof row.values !== "object" ||
      Array.isArray(row.values) ||
      Object.values(row.values).some(
        (text) => typeof text !== "string" || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/u.test(text),
      )
    )
      invalid();
  }
  const parsedRows = input.parsedRows ? read.map(importRowWithinLimits) : read;
  if (!parsedRows.length) throw new InventoryDomainError("Import CSV must include at least one row.");
  if (adapter.sourceKey === "saved-list" && parsedRows.length > 10_000) invalid();
  const rows = adapter.normalize({ ...input, parsedRows, quantityMode });
  if (sourceRowNumbers) checkEbayImportConflicts(rows, sourceRowNumbers);
  return snapshotFromRows(input, rows.map(safeRow), "new");
}

function snapshotFromRows(
  input: InventoryImportSnapshotInput,
  rows: readonly NormalizedInventoryImportRow[],
  origin: "new" | "legacy",
): InventoryImportSnapshot {
  const adapter = getInventoryImportSourceAdapter(input.sourceKey);
  const live =
    adapter.sourceKey === "tcgplayer-csv" && rows.some((row) => row.values.pendingQuantityDelta !== undefined);
  // An omitted mode in a retained job already meant add. Never reinterpret that accepted intent.
  const quantityMode = input.quantityMode ?? (live && origin === "new" ? "replace" : "add");
  if (live && (quantityMode !== "replace" || rows.some((row) => row.values.pendingQuantityDelta === undefined))) {
    throw new InventoryDomainError("TCGplayer Live snapshots require a separate replace import.");
  }
  if (
    !rows.length ||
    !["add", "replace"].includes(quantityMode) ||
    new Set(rows.map((row) => row.rowNumber)).size !== rows.length
  )
    invalid();
  for (const row of rows) readInventoryImportSnapshotRow(row);
  const metadata = {
    version: 1 as const,
    accountId: safeText(input.accountId),
    sourceKey: adapter.sourceKey,
    adapterVersion: adapter.adapterVersion,
    quantityMode,
    defaultStorageLocationId:
      input.defaultStorageLocationId == null ? null : safeText(input.defaultStorageLocationId) || null,
    rowCount: rows.length,
  };
  return {
    header: { ...metadata, hash: inventoryMutationFingerprint({ ...metadata, root: snapshotTree(rows).root }) },
    rows,
  };
}

export async function stageInventoryImportSnapshot(
  db: PgQueryable,
  inputId: string,
  snapshot: InventoryImportSnapshot,
) {
  const { header, rows } = snapshot;
  const tree = snapshotTree(rows);
  const { hash, ...metadata } = header;
  if (inventoryMutationFingerprint({ ...metadata, root: tree.root }) !== hash || rows.length !== header.rowCount)
    invalid();
  await db.query(
    `INSERT INTO inventory_import_batch_job_inputs
    (input_id, account_id, snapshot_version, snapshot_hash, row_count, source_key, adapter_version, quantity_mode, default_storage_location_id, created_at)
    VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, now()) ON CONFLICT (input_id) DO UPDATE
    SET snapshot_version = EXCLUDED.snapshot_version, snapshot_hash = EXCLUDED.snapshot_hash,
      row_count = EXCLUDED.row_count, source_key = EXCLUDED.source_key, adapter_version = EXCLUDED.adapter_version,
      quantity_mode = EXCLUDED.quantity_mode, default_storage_location_id = EXCLUDED.default_storage_location_id
    WHERE inventory_import_batch_job_inputs.account_id = EXCLUDED.account_id
      AND inventory_import_batch_job_inputs.snapshot_version IS NULL`,
    [
      inputId,
      header.accountId,
      header.hash,
      header.rowCount,
      header.sourceKey,
      header.adapterVersion,
      header.quantityMode,
      header.defaultStorageLocationId,
    ],
  );
  const retained = await loadInventoryImportSnapshotHeader(db, inputId, header.accountId);
  if (inventoryMutationFingerprint(retained) !== inventoryMutationFingerprint(header)) invalid();
  for (let offset = 0; offset < rows.length; offset += INVENTORY_IMPORT_SNAPSHOT_PAGE_SIZE) {
    await db.query(
      `INSERT INTO inventory_import_snapshot_rows (input_id, row_number, snapshot_version, row_hash, snapshot_row, row_index, row_proof)
      SELECT $1, (row->>'rowNumber')::integer, 1, row->>'rowFingerprint', row - 'rowIndex' - 'proof', (row->>'rowIndex')::integer, row->'proof'
      FROM jsonb_array_elements($2::jsonb) AS row ON CONFLICT (input_id, row_number) DO NOTHING`,
      [
        inputId,
        JSON.stringify(
          rows
            .slice(offset, offset + INVENTORY_IMPORT_SNAPSHOT_PAGE_SIZE)
            .map((row, index) => ({ ...row, rowIndex: offset + index, proof: tree.proof(offset + index) })),
        ),
      ],
    );
  }
}

export async function loadInventoryImportSnapshotHeader(
  db: PgQueryable,
  inputId: string,
  accountId: string,
): Promise<InventoryImportSnapshotHeader> {
  const result = await db.query<{
    account_id: string;
    snapshot_version: number;
    snapshot_hash: string;
    row_count: number;
    source_key: InventoryImportSourceKey;
    adapter_version: number;
    quantity_mode: InventoryImportQuantityMode;
    default_storage_location_id: string | null;
  }>(
    `SELECT account_id, snapshot_version, snapshot_hash, row_count, source_key, adapter_version, quantity_mode, default_storage_location_id
    FROM inventory_import_batch_job_inputs WHERE input_id = $1 AND account_id = $2`,
    [inputId, accountId],
  );
  const row = result.rows[0];
  if (
    !row ||
    row.account_id !== accountId ||
    row.snapshot_version !== 1 ||
    !/^[a-f0-9]{64}$/.test(row.snapshot_hash) ||
    !Number.isSafeInteger(row.row_count) ||
    row.row_count < 1 ||
    row.adapter_version !== getInventoryImportSourceAdapter(row.source_key).adapterVersion ||
    !["add", "replace"].includes(row.quantity_mode) ||
    (row.source_key === "saved-list" && row.row_count > 10_000)
  )
    invalid();
  if (row.default_storage_location_id !== null) safeText(row.default_storage_location_id);
  return {
    version: 1,
    accountId,
    sourceKey: row.source_key,
    adapterVersion: row.adapter_version,
    quantityMode: row.quantity_mode,
    defaultStorageLocationId: row.default_storage_location_id,
    rowCount: row.row_count,
    hash: row.snapshot_hash,
  };
}

export async function loadInventoryImportSnapshotPage(
  db: PgQueryable,
  inputId: string,
  accountId: string,
  after = 0,
  rowNumber?: number,
) {
  const header = await loadInventoryImportSnapshotHeader(db, inputId, accountId);
  const page = await db.query<{
    row_number: number;
    snapshot_version: number;
    row_hash: string;
    snapshot_row: unknown;
    row_index: number;
    row_proof: unknown;
  }>(
    `SELECT row_number, snapshot_version, row_hash, snapshot_row, row_index, row_proof FROM inventory_import_snapshot_rows
     WHERE input_id = $1 AND row_number > $2 AND ($3::integer IS NULL OR row_number = $3)
     ORDER BY row_number LIMIT $4`,
    [inputId, after, rowNumber ?? null, INVENTORY_IMPORT_SNAPSHOT_PAGE_SIZE],
  );
  let previous = after;
  const rows = page.rows.map((value) => {
    const row = readInventoryImportSnapshotRow(value.snapshot_row);
    if (
      value.snapshot_version !== 1 ||
      value.row_hash !== row.rowFingerprint ||
      value.row_number !== row.rowNumber ||
      row.rowNumber <= previous
    )
      invalid();
    verifyRowProof(header, row, value.row_index, value.row_proof);
    previous = row.rowNumber;
    return row;
  });
  if (rowNumber !== undefined && (rows.length !== 1 || rows[0].rowNumber !== rowNumber)) invalid();
  return { header, rows };
}
