import {
  normalizeTcgplayerExportRow,
  parseTcgplayerMoneyToMinorUnits,
} from "@chase-sets/tcgplayer-market-observations/live-export";
import {
  tcgplayerLocalSnapshotRowCeiling,
  type ChannelExportSchemaPin,
  type ChannelExportSurface,
  type ParsedTcgplayerExport,
  type TcgplayerCustomListing,
  type TcgplayerExportParseDiagnostics,
  type TcgplayerExportIngestLimits,
  type TcgplayerExportParseResult,
  type TcgplayerParsedExportRow,
  type TcgplayerRowRefusalReason,
} from "./contracts";
import { tcgplayerExportSchemaDescriptors } from "./profile";

type TokenizedCsv =
  | Readonly<{ kind: "records"; records: readonly (readonly string[])[] }>
  | Readonly<{ kind: "refused"; reason: TcgplayerRowRefusalReason }>;

export { parseTcgplayerMoneyToMinorUnits } from "@chase-sets/tcgplayer-market-observations/live-export";

export function formatTcgplayerMinorUnits(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("TCGplayer minor units must be a non-negative safe integer.");
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

export function parseTcgplayerFullExport(
  input: Readonly<{
    csv: string;
    surface: ChannelExportSurface;
    pinnedSchema?: ChannelExportSchemaPin | null;
  }>,
  limits: TcgplayerExportIngestLimits,
): TcgplayerExportParseResult {
  const diagnostics = parseTcgplayerFullExportWithDiagnostics(input, limits);
  return "parsed" in diagnostics ? diagnostics.parsed : diagnostics;
}

export function parseTcgplayerFullExportWithDiagnostics(
  input: Readonly<{
    csv: string;
    surface: ChannelExportSurface;
    pinnedSchema?: ChannelExportSchemaPin | null;
  }>,
  limits: TcgplayerExportIngestLimits,
): TcgplayerExportParseDiagnostics | Readonly<{ kind: "refused"; reason: TcgplayerRowRefusalReason }> {
  try {
    assertTcgplayerExportIngestLimits(limits);
    assertParseInput(input);
  } catch {
    return { kind: "refused", reason: "invalid-input" };
  }
  const tokenized = tokenizeLogicalRecords(input.csv, limits.maxRecords);
  if (tokenized.kind === "refused") return tokenized;
  const [header, ...records] = tokenized.records;
  if (!header || records.length === 0) return { kind: "refused", reason: "empty-export" };
  if (new Set(header).size !== header.length) return { kind: "refused", reason: "header-duplicate-column" };

  const descriptor = tcgplayerExportSchemaDescriptors.find((candidate) => candidate.surface === input.surface);
  if (!descriptor) return { kind: "refused", reason: "invalid-input" };
  if (descriptor.requiredColumns.some((column) => !header.includes(column))) {
    return { kind: "refused", reason: "header-missing-required-column" };
  }
  const expectedHeader = input.surface === "live" ? descriptor.fixedHeader : input.pinnedSchema?.header;
  if (expectedHeader && !arraysEqual(header, expectedHeader)) return { kind: "refused", reason: "header-mismatch" };

  const conditionColumn = header.includes("Condition") ? "present" : "absent";
  if (input.pinnedSchema && input.pinnedSchema.conditionColumn !== conditionColumn) {
    return { kind: "refused", reason: "header-mismatch" };
  }
  const rows: TcgplayerParsedExportRow[] = [];
  const identities = new Set<string>();
  const customListings: TcgplayerCustomListing[] = [];
  for (const [index, fields] of records.entries()) {
    if (fields.length !== header.length) return { kind: "refused", reason: "row-width-mismatch" };
    const columns = Object.fromEntries(header.map((column, index) => [column, fields[index]!]));
    const stock = normalizeTcgplayerExportRow(columns);
    if (stock.kind === "refused") return stock;
    if (stock.kind === "custom") {
      if (identities.has(`custom:${stock.id}`)) return { kind: "refused", reason: "duplicate-row-identity" };
      identities.add(`custom:${stock.id}`);
      customListings.push(readCustomListing(stock.id, columns, index + 2));
      continue;
    }
    const conditionText = columns.Condition || null;
    // Historical Channels keys encode the SKU, not a Catalog product reference.
    const externalKey = `product:${stock.sku.id}`;
    const identity = `${externalKey}\u0000${conditionText ?? ""}`;
    if (identities.has(identity)) return { kind: "refused", reason: "duplicate-row-identity" };
    identities.add(identity);
    const { "Add to Quantity": _delta, "TCG Marketplace Price": _price, ...referenceColumns } = columns;
    rows.push({
      externalKey,
      conditionText,
      totalQuantity: stock.totalQuantity,
      pendingQuantityDelta: stock.pendingQuantityDelta,
      priceAmountText: stock.askingPriceText,
      priceAmountMinor: stock.askingPriceMinor,
      referenceColumns,
      rowNumber: index + 2,
    });
  }
  if (rows.length === 0) return { kind: "refused", reason: "empty-export" };
  const parsed: ParsedTcgplayerExport = {
    kind: "parsed",
    surface: input.surface,
    header,
    conditionColumn,
    parsedRowCount: rows.length,
    completeness: "unverified",
    rows,
  };
  return { parsed, customListingRowCount: customListings.length, customListings };
}

// A value that cannot be read is kept as not known: one odd listing must not refuse the whole export.
function readCustomListing(
  externalId: string,
  columns: Readonly<Record<string, string>>,
  rowNumber: number,
): TcgplayerCustomListing {
  // PostgreSQL stores neither a NUL nor half a character in json.
  const cell = (column: string) => {
    const text = columns[column] ?? "";
    return text.includes("\0") || /\p{Cs}/u.test(text) ? "" : text;
  };
  const quantityText = cell("Total Quantity");
  const quantity = /^(?:0|[1-9]\d{0,6})$/.test(quantityText) ? Number(quantityText) : null;
  const priceAmountText = cell("TCG Marketplace Price");
  const photo = URL.parse(cell("Photo URL"));
  return {
    externalId,
    productLine: cell("Product Line"),
    setName: cell("Set Name"),
    productName: cell("Product Name"),
    title: cell("Title"),
    number: cell("Number"),
    conditionText: cell("Condition") || null,
    quantity: quantity !== null && quantity <= 1_000_000 ? quantity : null,
    priceAmountText,
    priceAmountMinor: parseTcgplayerMoneyToMinorUnits(priceAmountText),
    photoUrl: photo?.protocol === "https:" ? `https://${photo.host}${photo.pathname}` : null,
    rowNumber,
  };
}

export function serializeCsv(header: readonly string[], rows: readonly Readonly<Record<string, string>>[]): string {
  return [header, ...rows.map((row) => header.map((column) => row[column] ?? ""))]
    .map((record) => record.map(quoteCsvField).join(","))
    .join("\r\n");
}

export function tokenizeLogicalRecords(input: string, maxRecords: number): TokenizedCsv {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let quoteClosed = false;
  const finishRecord = (): TcgplayerRowRefusalReason | null => {
    record.push(field);
    records.push(record);
    record = [];
    field = "";
    quoteClosed = false;
    return records.length - 1 > maxRecords ? "record-limit-exceeded" : null;
  };
  for (let index = 0; index < input.length; index += 1) {
    const character = input.charAt(index);
    if (quoted) {
      if (character === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
          quoteClosed = true;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (quoteClosed && character !== "," && character !== "\r" && character !== "\n") {
      return { kind: "refused", reason: "invalid-input" };
    }
    if (character === '"') {
      if (field.length !== 0) return { kind: "refused", reason: "invalid-input" };
      quoted = true;
    } else if (character === ",") {
      record.push(field);
      field = "";
      quoteClosed = false;
    } else if (character === "\r" || character === "\n") {
      if (character === "\r" && input[index + 1] === "\n") index += 1;
      const refusal = finishRecord();
      if (refusal) return { kind: "refused", reason: refusal };
    } else {
      field += character;
    }
  }
  if (quoted) return { kind: "refused", reason: "unterminated-quoted-field" };
  if (field.length > 0 || record.length > 0 || quoteClosed) {
    const refusal = finishRecord();
    if (refusal) return { kind: "refused", reason: refusal };
  }
  return { kind: "records", records };
}

function quoteCsvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertTcgplayerExportIngestLimits(value: unknown): asserts value is TcgplayerExportIngestLimits {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("TCGplayer export ingest limits must be a record.");
  }
  const record = value as Record<string, unknown>;
  const maxRecords = record.maxRecords;
  if (
    Object.keys(record).length !== 1 ||
    !Object.hasOwn(record, "maxRecords") ||
    typeof maxRecords !== "number" ||
    !Number.isSafeInteger(maxRecords) ||
    maxRecords < 1 ||
    maxRecords > tcgplayerLocalSnapshotRowCeiling
  ) {
    throw new Error("maxRecords must be a safe integer from 1 through 1000000.");
  }
}

function assertParseInput(value: unknown): asserts value is Readonly<{
  csv: string;
  surface: ChannelExportSurface;
  pinnedSchema?: ChannelExportSchemaPin | null;
}> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Parse input is invalid.");
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !["csv", "surface", "pinnedSchema"].includes(key)) ||
    typeof record.csv !== "string" ||
    (record.surface !== "live" && record.surface !== "staged")
  ) {
    throw new Error("Parse input is invalid.");
  }
  if (record.pinnedSchema === undefined || record.pinnedSchema === null) return;
  if (typeof record.pinnedSchema !== "object" || Array.isArray(record.pinnedSchema)) {
    throw new Error("Pinned schema is invalid.");
  }
  const pin = record.pinnedSchema as Record<string, unknown>;
  const keys = [
    "connectionId",
    "providerKey",
    "surface",
    "header",
    "conditionColumn",
    "pinnedFromSnapshotId",
    "pinnedAt",
  ];
  if (
    Object.keys(pin).length !== keys.length ||
    Object.keys(pin).some((key) => !keys.includes(key)) ||
    typeof pin.connectionId !== "string" ||
    pin.providerKey !== "tcgplayer" ||
    pin.surface !== record.surface ||
    !Array.isArray(pin.header) ||
    pin.header.length === 0 ||
    !pin.header.every((column) => typeof column === "string") ||
    (pin.conditionColumn !== "present" && pin.conditionColumn !== "absent") ||
    typeof pin.pinnedFromSnapshotId !== "string" ||
    typeof pin.pinnedAt !== "string" ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(pin.pinnedAt) ||
    Number.isNaN(Date.parse(pin.pinnedAt))
  ) {
    throw new Error("Pinned schema is invalid.");
  }
}
