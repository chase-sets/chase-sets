import {
  isTcgplayerCustomListingId,
  normalizeTcgplayerExportRow,
} from "@chase-sets/tcgplayer-market-observations/live-export";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { parseImportCsv, type ImportCsvRow } from "./csv";
import {
  getInventoryImportSourceProfile,
  inventoryImportSourceProfiles,
  listInventoryImportSourceProfiles,
  type InventoryImportCandidateTargetIntent,
  type InventoryImportExternalReferenceCandidate,
  type InventoryImportSourceKey,
  type InventoryImportSourceProfile,
  type InventoryImportValueMapping,
  type InventoryImportValueTransform,
} from "./import-source-profiles";

export type { InventoryImportCandidateTargetIntent, InventoryImportSourceKey };

export type InventoryImportQuantityMode = "add" | "replace";
/** What an import row's stock adjustment says it was, by the row's quantity mode. */
export const importAdjustmentReasons = {
  add: "Import quantity adjustment",
  replace: "Import exact quantity",
} as const satisfies Record<InventoryImportQuantityMode, string>;

export type InventoryImportExternalReference = Readonly<{
  providerKey: string;
  externalKey: string;
  displayName: string | null;
  targetIntent?: InventoryImportCandidateTargetIntent;
}>;

export type InventoryImportSelectedOptionCandidate = Readonly<{
  dimensionKey: string;
  value: string;
}>;

export type NormalizedInventoryImportRow = Readonly<{
  rowNumber: number;
  values: Readonly<Record<string, string>>;
  rawRow: Readonly<Record<string, string>>;
  externalReference: InventoryImportExternalReference | null;
  externalReferences: readonly InventoryImportExternalReference[];
  selectedOptionCandidates: readonly InventoryImportSelectedOptionCandidate[];
  rowFingerprint: string;
}>;

export type InventoryImportSourceAdapter = Readonly<{
  sourceKey: InventoryImportSourceKey;
  adapterVersion: number;
  normalize: (
    input: Readonly<{
      csvText?: string;
      parsedRows?: readonly ImportCsvRow[];
      quantityMode: InventoryImportQuantityMode;
      defaultStorageLocationId?: string | null;
    }>,
  ) => readonly NormalizedInventoryImportRow[];
}>;

function clean(value: string | undefined | null) {
  return (value ?? "").trim();
}

function normalizeHeader(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** The first matching column that holds a value: a file may carry an empty column beside the one it fills. */
function valueByHeader(row: ImportCsvRow, candidates: readonly string[] | undefined, ebayDescriptor = false) {
  if (!candidates || candidates.length === 0) {
    return "";
  }

  const normalizedCandidates = new Set(candidates.map(normalizeHeader));
  const entry = Object.entries(row.values).find(([header, value]) => {
    if (!value.trim()) return false;
    const name =
      ebayDescriptor && /^CDA?:/iu.test(header)
        ? header.replace(/^CDA?:/iu, "").replace(/(?:-\s*)?\(ID:\s*\d+\)\s*$/iu, "")
        : header;
    return normalizedCandidates.has(normalizeHeader(name));
  });

  return clean(entry?.[1]);
}

/** The storage location a row names, in the order of the profile's columns, not the file's. */
function storageLocationName(row: ImportCsvRow, headers: readonly string[] = []) {
  const filled = Object.entries(row.values).filter(([, value]) => value.trim());
  for (const name of headers.map(normalizeHeader)) {
    const column = filled.find(([header]) => normalizeHeader(header) === name);
    if (column) return clean(column[1]);
  }
  return "";
}

/** Takes commas out only where they separate thousands, so "10,50" is refused rather than read as 1050. */
function integerText(value: string) {
  const text = value.trim();
  return /^-?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(text) ? text.replaceAll(",", "") : text;
}

function decimalText(value: string) {
  return integerText(value.replaceAll("$", ""));
}

function transformValue(value: string, transform: InventoryImportValueTransform | undefined): string {
  switch (transform) {
    case "decimal":
      return decimalText(value);
    case "integer":
      return integerText(value);
    case "positive-integer-or-empty":
      return Number(value) > 0 ? value : "";
    default:
      return clean(value);
  }
}

function mappedValue(
  mapping: InventoryImportValueMapping,
  row: ImportCsvRow,
  values: Readonly<Record<string, string>>,
  input: Parameters<InventoryImportSourceAdapter["normalize"]>[0],
) {
  const existing = values[mapping.targetKey] ?? row.values[mapping.targetKey] ?? "";
  const copied = mapping.copyFrom ? (values[mapping.copyFrom] ?? "") : "";
  const fromHeaders = valueByHeader(
    row,
    mapping.headers,
    mapping.targetKey === "ebayGrader" || mapping.targetKey === "ebayCertificate",
  );
  const fromDefault =
    mapping.defaultFromInput === "defaultStorageLocationId" && !clean(values.storageLocation)
      ? clean(input.defaultStorageLocationId)
      : "";
  const fromFallback =
    mapping.fallbackValueKeys?.map((key) => values[key] ?? "").find((value) => value.trim().length > 0) ?? "";
  const raw = existing || copied || fromHeaders || fromDefault || fromFallback;

  return transformValue(raw, mapping.transform);
}

function displayName(values: Readonly<Record<string, string>>, keys: readonly string[]) {
  return (
    keys
      .map((key) => values[key])
      .filter(Boolean)
      .join(" | ") || null
  );
}

function externalReference(
  candidate: InventoryImportExternalReferenceCandidate,
  externalValue: string,
  candidateDisplayName: string | null,
): InventoryImportExternalReference | null {
  const normalizedProvider = candidate.providerKey.trim().toLowerCase();
  const rawValue = externalValue.trim();
  const normalizedKey = rawValue ? `${candidate.externalKeyPrefix}${rawValue}`.trim().toLowerCase() : "";

  return normalizedProvider && normalizedKey
    ? {
        providerKey: normalizedProvider,
        externalKey: normalizedKey,
        displayName: candidateDisplayName?.trim() || null,
        targetIntent: candidate.targetIntent,
      }
    : null;
}

function externalReferences(
  profile: InventoryImportSourceProfile,
  row: ImportCsvRow,
  values: Readonly<Record<string, string>>,
  candidateDisplayName: string | null,
) {
  const references = profile.externalReferenceCandidates
    .map((candidate) => {
      const externalValue = candidate.valueKey
        ? (values[candidate.valueKey] ?? "")
        : valueByHeader(row, candidate.headers);
      return externalReference(candidate, externalValue, candidateDisplayName);
    })
    .filter((reference): reference is InventoryImportExternalReference => Boolean(reference));
  const seen = new Set<string>();

  return references.filter((reference) => {
    const key = `${reference.providerKey}:${reference.externalKey}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function selectedOptionCandidates(
  profile: InventoryImportSourceProfile,
  row: ImportCsvRow,
): readonly InventoryImportSelectedOptionCandidate[] {
  const candidates = [
    ...profile.selectedOptionInference
      .map((rule) => ({
        dimensionKey: rule.dimensionKey,
        value: valueByHeader(row, rule.headers),
      }))
      .filter((candidate) => candidate.value.length > 0),
    ...(profile.nativePassthrough ? nativeSelectedOptionCandidates(row) : []),
  ];
  const seen = new Set<string>();

  return candidates.filter((candidate) => {
    const key = `${normalizeHeader(candidate.dimensionKey)}:${normalizeHeader(candidate.value)}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function nativeSelectedOptionCandidates(row: ImportCsvRow): readonly InventoryImportSelectedOptionCandidate[] {
  return Object.entries(row.values)
    .filter(([key, value]) => key.trim().toLowerCase().startsWith("option:") && value.trim().length > 0)
    .map(([key, value]) => ({
      dimensionKey: key.trim().slice("option:".length).trim(),
      value: value.trim(),
    }))
    .filter((candidate) => candidate.dimensionKey.length > 0);
}

function fingerprint(
  sourceKey: InventoryImportSourceKey,
  rowNumber: number,
  values: Readonly<Record<string, string>>,
  references: readonly InventoryImportExternalReference[],
  selectedOptions: readonly InventoryImportSelectedOptionCandidate[],
) {
  return [
    sourceKey,
    rowNumber,
    references
      .map((reference) => `${reference.providerKey}:${reference.externalKey}:${reference.targetIntent ?? ""}`)
      .join(","),
    selectedOptions
      .map((candidate) => `${normalizeHeader(candidate.dimensionKey)}:${normalizeHeader(candidate.value)}`)
      .sort()
      .join(","),
    values.catalogItemId ?? "",
    values.storageLocationId ?? "",
    values.totalQuantity ?? "",
    values.acquisitionOccurredAt ?? "",
    values.listingPriceAmount ?? "",
    values.listingPriceCurrencyCode ?? "",
  ].join("|");
}

function rowsForInput(input: Parameters<InventoryImportSourceAdapter["normalize"]>[0]) {
  return input.parsedRows ?? parseImportCsv(input.csvText ?? "");
}

export function hasTcgplayerLiveColumns(values: Readonly<Record<string, string>>) {
  return Object.keys(values).some((key) => ["tcgplayerid", "addtoquantity"].includes(normalizeHeader(key)));
}

/** Why a listing of the seller's own is not imported. */
export const customTcgplayerListingReason = "Custom TCGplayer listings have no TCGplayer SKU to link.";

function liveStockValues(
  row: ImportCsvRow,
  locationName: string,
  defaultStorageLocationId?: string | null,
): Readonly<Record<string, string>> | null {
  // Manual review re-enters the adapter with only the safe, normalized fields.
  const retained = !hasTcgplayerLiveColumns(row.values);
  if (retained && (row.values.pendingQuantityDelta === undefined || row.values.tcgplayerSku === undefined)) return null;
  const columns = new Map(Object.entries(row.values).map(([key, text]) => [normalizeHeader(key), text.trim()]));
  const storage = {
    storageLocationId: columns.get("storagelocationid") || (locationName ? "" : clean(defaultStorageLocationId)),
    ...(locationName ? { storageLocation: locationName } : {}),
  };
  const tcgplayerCustomListingId = columns.get("tcgplayercustomlistingid") || "";
  const tcgplayerId = tcgplayerCustomListingId || columns.get("tcgplayerid") || columns.get("tcgplayersku") || "";
  if (isTcgplayerCustomListingId(tcgplayerId)) {
    const title = columns.get("productname") || columns.get("title") || "";
    const setName = columns.get("setname") ?? "";
    const label = [tcgplayerId, title, setName].filter(Boolean).join(" | ");
    return {
      tcgplayerCustomListingId: tcgplayerId,
      tcgplayerSku: "",
      tcgplayerProductId: "",
      ...storage,
      totalQuantity: "0",
      sourceQuantity: "0",
      pendingQuantityDelta: "0",
      lowPriceAmount: "",
      marketPriceAmount: "",
      askingPriceAmount: "",
      sourcePriceAmount: "",
      condition: columns.get("condition") ?? "",
      rowNote: `Not imported: custom TCGplayer listing ${label} has no TCGplayer SKU to link.`,
      importSkipReason: customTcgplayerListingReason,
    };
  }
  const stock = normalizeTcgplayerExportRow(
    {
      "TCGplayer Id": tcgplayerId,
      "Total Quantity": columns.get("totalquantity") ?? "",
      "Add to Quantity": columns.get("addtoquantity") ?? columns.get("pendingquantitydelta") ?? "0",
      "TCG Low Price": columns.get("tcglowprice") ?? columns.get("lowpriceamount") ?? "",
      "TCG Market Price": columns.get("tcgmarketprice") ?? columns.get("marketpriceamount") ?? "",
      "TCG Marketplace Price": columns.get("tcgmarketplaceprice") ?? columns.get("askingpriceamount") ?? "",
    },
    columns.get("tcgplayerproductid") ?? columns.get("productid"),
  );
  if (stock.kind === "refused")
    throw new InventoryDomainError(`Invalid TCGplayer Live stock row ${row.rowNumber}: ${stock.reason}.`);
  if (stock.kind === "custom")
    throw new InventoryDomainError(`Invalid TCGplayer Live stock row ${row.rowNumber}: custom listing.`);
  const title = columns.get("productname") || columns.get("title") || "";
  const setName = columns.get("setname") ?? "";
  const condition = columns.get("condition") ?? "";
  return {
    tcgplayerSku: stock.sku.id,
    tcgplayerProductId: stock.product?.id ?? "",
    ...storage,
    totalQuantity: String(stock.totalQuantity),
    sourceQuantity: String(stock.totalQuantity),
    pendingQuantityDelta: String(stock.pendingQuantityDelta),
    lowPriceAmount: stock.lowPriceText,
    marketPriceAmount: stock.marketPriceText,
    askingPriceAmount: stock.askingPriceText,
    // Only exactly representable asking prices fit the generic numeric(12, 2) evidence column.
    sourcePriceAmount:
      stock.askingPriceMinor !== null && stock.askingPriceMinor < 1_000_000_000_000
        ? (stock.askingPriceMinor / 100).toFixed(2)
        : "",
    condition,
    rowNote: retained ? (row.values.rowNote ?? "") : [title, setName, condition].filter(Boolean).join(" | "),
  };
}

/** A row that is not read keeps its number and why, and in a Live export that it is one of those. */
function refusedRow(
  sourceKey: InventoryImportSourceKey,
  row: ImportCsvRow,
  refusal: string,
): NormalizedInventoryImportRow {
  const isLive = sourceKey === "tcgplayer-csv" && hasTcgplayerLiveColumns(row.values);
  const values: Record<string, string> = {
    importSkipReason: refusal,
    ...(isLive ? { pendingQuantityDelta: "0" } : {}),
  };
  return {
    rowNumber: row.rowNumber,
    values,
    rawRow: values,
    externalReference: null,
    externalReferences: [],
    selectedOptionCandidates: [],
    rowFingerprint: fingerprint(sourceKey, row.rowNumber, values, [], []),
  };
}

function createCsvImportAdapter(profile: InventoryImportSourceProfile): InventoryImportSourceAdapter {
  return {
    sourceKey: profile.sourceKey,
    adapterVersion: profile.adapterVersion,
    normalize: (input) =>
      rowsForInput(input).map((row) => {
        if (row.refusal !== undefined) return refusedRow(profile.sourceKey, row, row.refusal);
        const locationName = storageLocationName(row, profile.storageLocationNameHeaders);
        const stock =
          profile.sourceKey === "tcgplayer-csv"
            ? liveStockValues(row, locationName, input.defaultStorageLocationId)
            : null;
        const values: Record<string, string> = stock ?? (profile.nativePassthrough ? { ...row.values } : {});
        if (!stock) {
          if (locationName) values.storageLocation = locationName;
          for (const mapping of profile.values) {
            values[mapping.targetKey] = mappedValue(mapping, row, values, input);
          }
          const rowNoteKeys = profile.rowNoteValueKeys ?? profile.displayNameValueKeys;
          if (rowNoteKeys.length > 0) {
            values.rowNote = displayName(values, rowNoteKeys) ?? "";
          }
        }

        // Never merge native, account-SKU or listing fields from a Live export into stock evidence.
        const source = stock ? { rowNumber: row.rowNumber, values: stock } : row;
        const name = stock ? stock.rowNote || null : displayName(values, profile.displayNameValueKeys);
        const references = externalReferences(profile, source, values, name);
        const optionCandidates = selectedOptionCandidates(profile, source);

        return {
          rowNumber: row.rowNumber,
          values,
          rawRow: source.values,
          externalReference: references[0] ?? null,
          externalReferences: references,
          selectedOptionCandidates: optionCandidates,
          rowFingerprint: fingerprint(profile.sourceKey, row.rowNumber, values, references, optionCandidates),
        };
      }),
  };
}

const adapters = Object.fromEntries(
  inventoryImportSourceProfiles.map((profile) => [profile.sourceKey, createCsvImportAdapter(profile)]),
) as Record<InventoryImportSourceKey, InventoryImportSourceAdapter>;

export const nativeCsvImportAdapter = adapters["native-csv"];
export const savedListImportAdapter = adapters["saved-list"];
export const tcgplayerCsvImportAdapter = adapters["tcgplayer-csv"];
export const ebayCsvImportAdapter = adapters["ebay-csv"];
export const shopifyCsvImportAdapter = adapters["shopify-csv"];
export const whatnotCsvImportAdapter = adapters["whatnot-csv"];
export const cardTraderCsvImportAdapter = adapters["cardtrader-csv"];

export function getInventoryImportSourceAdapter(sourceKey: string | null | undefined): InventoryImportSourceAdapter {
  const profile = getInventoryImportSourceProfile(sourceKey);
  if (!profile) {
    const normalized = clean(sourceKey) || "native-csv";
    throw new Error("Unsupported inventory import source.");
  }

  return adapters[profile.sourceKey];
}

export function inventoryImportSourceLabel(sourceKey: InventoryImportSourceKey) {
  return getInventoryImportSourceProfile(sourceKey)?.label ?? sourceKey;
}

export function listInventoryImportSources() {
  return listInventoryImportSourceProfiles().map((profile) => ({
    sourceKey: profile.sourceKey,
    label: profile.label,
    kind: profile.kind,
    adapterVersion: profile.adapterVersion,
  }));
}
