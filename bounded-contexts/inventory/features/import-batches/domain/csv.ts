export type ImportCsvRow = Readonly<{
  rowNumber: number;
  /** All empty in a row that is refused. */
  values: Readonly<Record<string, string>>;
  /** Why the row is not read, for its seller. The rest of the file is. */
  refusal?: string;
}>;

/** A row of a file before its columns have names. */
type CsvRecord = Readonly<{ cells: string[]; isLong: boolean }>;

/** A row with more than this is none of a list of cards. */
export const importRowLimits = { columns: 2_000, bytes: 256 * 1_024 } as const;

const utf8 = new TextEncoder();

/** How much of a row there is, unless it is too short for it to matter. */
function isTooLong(text: string) {
  return text.length * 3 > importRowLimits.bytes && utf8.encode(text).length > importRowLimits.bytes;
}

function refusedRow(rowNumber: number, columns: readonly string[], refusal: string): ImportCsvRow {
  return { rowNumber, values: Object.fromEntries(columns.map((column) => [column, ""])), refusal };
}

function tooLongMessage(rowNumber: number) {
  return `Row ${rowNumber} is larger than 256 KiB, the most one row may have. Shorten it, then import it again.`;
}

/** A row that was read before, or why it is refused. */
export function importRowWithinLimits(row: ImportCsvRow): ImportCsvRow {
  const columns = Object.keys(row.values);
  if (columns.length > importRowLimits.columns) {
    const refusal = `Row ${row.rowNumber} has more than 2,000 columns, the most one row may have. Leave out those you don't need, then import it again.`;
    return refusedRow(row.rowNumber, columns, refusal);
  }
  return isTooLong(Object.entries(row.values).flat().join(""))
    ? refusedRow(row.rowNumber, columns, tooLongMessage(row.rowNumber))
    : row;
}

export type NativeInventoryImportTemplateStorageLocation = Readonly<{
  storage_location_id: string;
  name: string;
}>;

export type NativeInventoryExportRow = Readonly<{
  catalog_item_id: string;
  storage_location_id: string;
  total_quantity: number;
  acquisition_occurred_at?: string | null;
  selected_options: readonly Readonly<{
    dimensionId: string;
    optionId: string;
  }>[];
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
  seller_sku?: string | null;
  listing_price_amount?: string | null;
  listing_price_currency_code?: string | null;
  listing_quantity_cap?: number | null;
  row_note?: string | null;
}>;

export const nativeInventoryImportCsvTemplateHeaders = [
  "catalogItemId",
  "storageLocationId",
  "totalQuantity",
  "acquisitionOccurredAt",
  "option:form",
  "option:condition",
  "acquisitionCostAmount",
  "acquisitionCostCurrencyCode",
  "sellerSku",
  "listingPriceAmount",
  "listingPriceCurrencyCode",
  "listingQuantityCap",
  "rowNote",
] as const;

export function buildNativeInventoryImportCsvTemplate(
  storageLocations: readonly NativeInventoryImportTemplateStorageLocation[],
) {
  const rows = storageLocations.map((location) => [
    "cat_example",
    location.storage_location_id,
    "1",
    "",
    "Raw",
    "Near Mint",
    "",
    "",
    "",
    "",
    "",
    "",
    `Example for ${location.name}`,
  ]);

  return [nativeInventoryImportCsvTemplateHeaders, ...rows].map((row) => row.map(csvCell).join(",")).join("\n");
}

export function buildNativeInventoryExportCsv(rows: readonly NativeInventoryExportRow[]) {
  const optionColumns = nativeInventoryExportOptionColumns(rows);
  const headers = [
    "catalogItemId",
    "storageLocationId",
    "totalQuantity",
    "acquisitionOccurredAt",
    ...optionColumns.map((dimensionId) => `option:${dimensionId}`),
    "acquisitionCostAmount",
    "acquisitionCostCurrencyCode",
    "sellerSku",
    "listingPriceAmount",
    "listingPriceCurrencyCode",
    "listingQuantityCap",
    "rowNote",
  ];

  const csvRows = rows.map((row) => {
    const selectedOptions = new Map(row.selected_options.map((option) => [option.dimensionId, option.optionId]));
    return [
      row.catalog_item_id,
      row.storage_location_id,
      String(row.total_quantity),
      row.acquisition_occurred_at ?? "",
      ...optionColumns.map((dimensionId) => selectedOptions.get(dimensionId) ?? ""),
      row.acquisition_cost_amount ?? "",
      row.acquisition_cost_currency_code ?? "",
      row.seller_sku ?? "",
      row.listing_price_amount ?? "",
      row.listing_price_currency_code ?? "",
      row.listing_quantity_cap == null ? "" : String(row.listing_quantity_cap),
      row.row_note ?? "",
    ];
  });

  return [headers, ...csvRows].map((row) => row.map(csvCell).join(",")).join("\n");
}

/**
 * Why a whole file could not be read, and the spreadsheet row it stopped at. The message is for the
 * log; the route words the reason for the seller.
 */
export class ImportCsvError extends Error {
  constructor(
    readonly reason: "encoding" | "size" | "headers" | "columns" | "quotes",
    readonly row: number | null,
    message: string,
  ) {
    super(message);
    this.name = "ImportCsvError";
  }
}

export function parseImportCsv(text: string, sourceRowNumbers?: number[]): ImportCsvRow[] {
  return parseImportCsvWithHeaders(text, sourceRowNumbers, true).rows;
}

/** Without `isLimited` a row may be as large as its file, as in a stock record, which counts only whole. */
export function parseImportCsvWithHeaders(
  text: string,
  sourceRowNumbers?: number[],
  isLimited = false,
): { headers: string[]; rows: ImportCsvRow[] } {
  if (/[\u0000\uFFFD]/u.test(text)) {
    throw new ImportCsvError("encoding", null, "Import CSV contains invalid text encoding.");
  }
  // Stored row identities count nonempty records. Diagnostics can also point
  // back to the original spreadsheet rows, including gaps before the header.
  const spreadsheetRows: number[] = [];
  const records = parseRecords(text).filter(({ cells }, index) => {
    if (!cells.some((value) => value.trim().length > 0)) return false;
    spreadsheetRows.push(index + 1);
    return true;
  });
  for (const row of spreadsheetRows) sourceRowNumbers?.push(row);
  if (records.length === 0) {
    return { headers: [], rows: [] };
  }

  const { cells: names, isLong: areNamesLong } = records[0];
  if (isLimited && (areNamesLong || names.length > importRowLimits.columns)) {
    throw new ImportCsvError("size", spreadsheetRows[0] ?? 1, "Import CSV has too many or too long headers.");
  }
  const headers = names.map((header) => header.trim());
  const normalizedHeaders = headers.map((header) => header.toLowerCase().replace(/[^a-z0-9:]+/g, ""));
  if (headers.some((header) => !header) || new Set(normalizedHeaders).size !== headers.length) {
    throw new ImportCsvError("headers", spreadsheetRows[0] ?? 1, "Import CSV headers must be nonempty and unique.");
  }
  const rows = records.slice(1).map(({ cells: record, isLong }, index) => {
    if (record.length !== headers.length) {
      throw new ImportCsvError(
        "columns",
        spreadsheetRows[index + 1] ?? index + 2,
        "Import CSV row does not match its headers.",
      );
    }

    if (isLimited && isLong) return refusedRow(index + 2, headers, tooLongMessage(index + 2));

    const values: Record<string, string> = {};
    headers.forEach((header, headerIndex) => {
      if (header.length > 0) {
        values[header] = record[headerIndex]?.trim() ?? "";
      }
    });

    return { rowNumber: index + 2, values };
  });
  return { headers, rows };
}

function nativeInventoryExportOptionColumns(rows: readonly NativeInventoryExportRow[]) {
  const dimensionIds: string[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    for (const option of row.selected_options) {
      const dimensionId = option.dimensionId.trim();
      if (dimensionId.length > 0 && !seen.has(dimensionId)) {
        seen.add(dimensionId);
        dimensionIds.push(dimensionId);
      }
    }
  }

  return dimensionIds;
}

function csvCell(value: string) {
  if (!/[",\r\n]/.test(value)) {
    return value;
  }

  return `"${value.replace(/"/g, '""')}"`;
}

function parseRecords(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let start = 0;
  let currentRecord: string[] = [];
  let currentValue = "";
  let inQuotes = false;
  let closedQuote = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (char === '"') {
      if (inQuotes && next === '"') {
        currentValue += '"';
        index += 1;
        continue;
      }
      if (!inQuotes && (currentValue.length > 0 || closedQuote)) {
        throw new ImportCsvError("quotes", records.length + 1, "Import CSV has a quote outside a quoted cell.");
      }
      closedQuote = inQuotes;
      inQuotes = !inQuotes;
      continue;
    }

    if (char === "," && !inQuotes) {
      currentRecord.push(currentValue);
      currentValue = "";
      closedQuote = false;
      continue;
    }

    if ((char === "\n" || char === "\r") && !inQuotes) {
      currentRecord.push(currentValue);
      records.push({ cells: currentRecord, isLong: isTooLong(text.slice(start, index)) });
      if (char === "\r" && next === "\n") {
        index += 1;
      }
      start = index + 1;
      currentRecord = [];
      currentValue = "";
      closedQuote = false;
      continue;
    }

    if (closedQuote) {
      throw new ImportCsvError("quotes", records.length + 1, "Import CSV has text after a closed quoted cell.");
    }
    currentValue += char;
  }

  if (inQuotes) {
    throw new ImportCsvError("quotes", records.length + 1, "Import CSV has an unclosed quoted cell.");
  }
  currentRecord.push(currentValue);
  records.push({ cells: currentRecord, isLong: isTooLong(text.slice(start)) });
  return records;
}
