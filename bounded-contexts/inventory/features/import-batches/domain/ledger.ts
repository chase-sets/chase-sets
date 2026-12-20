import {
  normalizeTcgplayerExportRow,
  tcgplayerLiveExportHeader,
} from "@chase-sets/tcgplayer-market-observations/live-export";
import { createHash } from "node:crypto";
import { centsToMoneyAmount, tryMoneyToCents, normalizeMoneyAmount } from "@chase-sets/primitives/money";
import { parseReceiptCost } from "../../inventory-items/domain/receipt-cost";
import { normalizeInventoryImportSellerSku } from "../read-model/account-sku-mappings";
import { parseImportCsvWithHeaders, type ImportCsvRow } from "./csv";

export const ledgerHeader =
  "format,source,asOf,part,parts,records,kind,recordId,revision,sellerSku,location,game,form,language,currency,quantity,price,costStatus,totalCost,occurredAt";
export const ledgerTemplate =
  ledgerHeader +
  "\r\nledger-v1,example,2026-10-01T00:00:00Z,1,1,1,stock,stock-1,1,CARD-1,Main,Magic,Raw,English,USD,4,2.50,,,\r\n";
const columns = ledgerHeader.split(",");
export function ledgerDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export class LedgerInputError extends Error {
  constructor(
    readonly row: number,
    readonly reason: string,
  ) {
    super("invalid-ledger");
  }
}
function invalid(): never {
  throw new Error("invalid-ledger");
}
function number(value: string, maximum: number, min = 1) {
  if (!/^(?:0|[1-9]\d{0,9})$/.test(value) || Number(value) > maximum || Number(value) < min) invalid();
  return Number(value);
}
function key(value: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,79}$/.test(value)) invalid();
  return value;
}
function label(value: string) {
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .&'():_\/-]{0,79}$/u.test(value)) invalid();
  return value;
}
function timestamp(value: string) {
  if (
    !/^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) ||
    new Date(value).toISOString().replace(".000Z", "Z") !== value
  )
    invalid();
  return value;
}
type Fields = Readonly<Record<string, string>>;
function envelope(row: Fields) {
  if (
    Object.keys(row).length !== columns.length ||
    columns.some((k) => !Object.hasOwn(row, k)) ||
    row.format !== "ledger-v1"
  )
    invalid();
  const parts = number(row.parts, 100);
  const records = number(row.records, parts * 1000, parts);
  return { source: key(row.source), asOf: timestamp(row.asOf), part: number(row.part, parts), parts, records };
}
function checked<T>(row: number, reason: string, read: () => T) {
  try {
    return read();
  } catch (e) {
    if (e instanceof LedgerInputError) throw e;
    throw new LedgerInputError(row, reason);
  }
}
function normalize(row: Fields, asOf: string, line: number) {
  const { kind, currency } = row;
  if (!["stock", "receipt", "pending", "order"].includes(kind) || !/^[A-Z]{3}$/.test(currency)) invalid();
  const quantity = checked(line, "quantity", () => number(row.quantity, 2_147_483_647, kind === "stock" ? 0 : 1));
  const occurredAt = kind === "stock" ? null : checked(line, "date", () => timestamp(row.occurredAt));
  if (occurredAt ? occurredAt > asOf : row.occurredAt) throw new LedgerInputError(line, "date");
  if (row.price && (kind !== "stock" || tryMoneyToCents(row.price) === null)) throw new LedgerInputError(line, "price");
  const purchase = kind === "receipt" || kind === "pending";
  if (!purchase && (row.costStatus || row.totalCost)) throw new LedgerInputError(line, "cost");
  const cost = purchase
    ? checked(line, "cost", () =>
        parseReceiptCost(
          row.costStatus === "unknown" && !row.totalCost
            ? { kind: "unknown" }
            : { kind: row.costStatus, totalAmount: row.totalCost, currencyCode: currency },
        ),
      )
    : null;
  return {
    kind,
    id: key(row.recordId),
    revision: number(row.revision, 2_147_483_647),
    sku: label(row.sellerSku),
    location: label(row.location),
    game: label(row.game),
    form: label(row.form),
    language: label(row.language),
    currency,
    quantity,
    price: row.price ? normalizeMoneyAmount(row.price) : null,
    cost,
    occurredAt,
  };
}
export type LedgerRow = ReturnType<typeof normalize> & {
  sourceCard?: { title: string; printing: string; condition: string; pending: number };
};
export type LedgerChunk = {
  run: Omit<ReturnType<typeof envelope>, "asOf"> & { asOf: string | null };
  records: LedgerRow[];
};
export const tcgplayerFilePrefix = "tcgplayer/";
function exportedCard(value: string) {
  if (value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) invalid();
  return value;
}
// Seller Portal provides no export timestamp, physical location or record
// version. A content-addressed namespace keeps each file immutable. Slash is
// deliberately outside the allowed seller-supplied ledger namespace.
function snapshot(headers: string[], rows: ImportCsvRow[]): LedgerChunk {
  const columns = headers.filter((value) => value !== "My Store Reserve Quantity" && value !== "My Store Price");
  if (rows.length > 50000) throw new LedgerInputError(1, "file-limit");
  if (
    headers.length - columns.length === 1 ||
    columns.length !== tcgplayerLiveExportHeader.length ||
    tcgplayerLiveExportHeader.some((value, index) => value !== columns[index])
  )
    throw new LedgerInputError(1, "portal-header");
  if (!rows.length) throw new LedgerInputError(1, "portal-empty");
  const ids = new Set<string>();
  const records: LedgerRow[] = [];
  for (const { values, rowNumber } of rows) {
    const record = checked(rowNumber, "portal-row", () => {
      const stock = normalizeTcgplayerExportRow(values);
      if (stock.kind === "custom") {
        // Custom Portal rows have no provider SKU. They remain part of the source file's
        // input but are intentionally absent from the immutable stock ledger records.
        if (ids.has(stock.id)) throw new LedgerInputError(rowNumber, "duplicate");
        ids.add(stock.id);
        return null;
      }
      if (stock.kind === "refused" || stock.sku.id.length > 32) invalid();
      const id = stock.sku.id;
      if (ids.has(id)) throw new LedgerInputError(rowNumber, "duplicate");
      ids.add(id);
      if (stock.askingPriceText && stock.askingPriceMinor === null) throw new LedgerInputError(rowNumber, "price");
      const condition = exportedCard(values.Condition);
      return {
        kind: "stock",
        id,
        sku: id,
        revision: 1,
        quantity: stock.totalQuantity,
        currency: "USD",
        price: stock.askingPriceMinor === null ? null : centsToMoneyAmount(stock.askingPriceMinor),
        sourceCard: {
          title: exportedCard(values["Product Name"]),
          printing: exportedCard(values["Set Name"]),
          condition,
          pending: stock.pendingQuantityDelta,
        },
        game: exportedCard(values["Product Line"]),
        form: condition,
        language: "",
        location: "",
        cost: null,
        occurredAt: null,
      };
    });
    if (record) records.push(record);
  }
  return {
    run: {
      source: tcgplayerFilePrefix + ledgerDigest(records),
      asOf: null,
      part: 1,
      parts: 1,
      records: records.length,
    },
    records,
  };
}
export function parseLedger(text: string): LedgerChunk {
  const { rows, headers } = parseImportCsvWithHeaders(text);
  if (headers.some((name) => name.toLowerCase() === "tcgplayer id")) return snapshot(headers, rows);
  if (Buffer.byteLength(text) > 1048576 || rows.length > 1000) throw new LedgerInputError(1, "ledger-limit");
  if (!rows.length) invalid();
  const run = checked(rows[0]!.rowNumber, "export", () => envelope(rows[0]!.values));
  if (rows.length > run.records || run.source === "example") throw new LedgerInputError(2, "export");
  const ids = new Set<string>();
  const records = rows.map(({ values, rowNumber }) => {
    if (JSON.stringify(checked(rowNumber, "export", () => envelope(values))) !== JSON.stringify(run))
      throw new LedgerInputError(rowNumber, "export");
    const row = checked(rowNumber, "identity", () => normalize(values, run.asOf, rowNumber));
    const token = JSON.stringify([row.kind, row.id]);
    if (ids.has(token)) throw new LedgerInputError(rowNumber, "duplicate");
    ids.add(token);
    return row;
  });
  return { run, records };
}
type Card = { title?: string | null; printing?: string | null; language?: string | null; options?: string[] };
export type Holding = Card & {
  combined?: boolean;
  item: string | null;
  location: string;
  available: number;
  skus: string[];
};
type Group = Pick<LedgerRow, "game" | "form" | "language" | "location" | "currency">;
type Reason = "duplicate" | "unresolved" | "quantity" | "extra";
type Difference = Card & {
  item: string | null;
  reason: Reason;
  sku: string | null;
  location: string;
  expected: number | null;
  available: number | null;
  price: string | null;
  currency: string | null;
};
function card(item: Holding | null | undefined, source?: LedgerRow["sourceCard"]) {
  return {
    item: item?.combined ? null : (item?.item ?? null),
    title: item?.title || source?.title,
    printing: item?.printing || source?.printing,
    language: item?.language,
    options: item?.options?.length ? item.options : source?.condition ? [source.condition] : [],
  };
}
function matchKey(sku: string, location: string) {
  return JSON.stringify([normalizeInventoryImportSellerSku(sku), location]);
}

// Check the entire inventory, not a result page. A second stock row pointing at
// one item is a collision even if the two quantities would add up correctly.
export function compareLedger(stock: LedgerRow[], holdings: Holding[], offset: number, groupOffset = 0) {
  const targets = new Map<string, Holding | null>();
  for (const item of holdings)
    for (const sku of item.skus) {
      const key = matchKey(sku, item.location);
      targets.set(key, targets.has(key) ? null : item);
    }
  // A linked product may have no item yet. Its aliases still identify the
  // same target, but two different empty targets must never be merged.
  const references = new Map<string | Holding, number>();
  const rows = stock.map((row) => {
    const key = matchKey(row.sku, row.location);
    const item = targets.get(key);
    const ref = item ?? key;
    references.set(ref, (references.get(ref) ?? 0) + 1);
    return { row, item, ref };
  });
  const units = { agreeingUnits: 0, agree: 0, differ: 0, duplicated: 0, unresolved: 0, expected: 0, available: 0 };
  const prices = { unpriced: 0, unverified: 0 };
  const groups = new Map<string, Group & { expected: number; available: number; differences: number }>();
  const differences: Difference[] = [];
  const soldOutUnlinked = { count: 0, examples: [] as string[] };
  const consumed = new Set<Holding>();
  function group(dimensions: Group) {
    const key = JSON.stringify(dimensions);
    if (!groups.has(key)) groups.set(key, { ...dimensions, expected: 0, available: 0, differences: 0 });
    return groups.get(key)!;
  }
  for (const { row, item, ref } of rows) {
    const { game, form, language, location, currency, quantity, sku, price } = row;
    const totals = group({ game, form, language, location, currency });
    totals.expected += quantity;
    units.expected += quantity;
    if (price === null) prices.unpriced++;
    else prices.unverified++;
    const duplicate = references.get(ref)! > 1;
    if (item && !consumed.has(item) && !duplicate) {
      totals.available += item.available;
      consumed.add(item);
    }
    let reason: Reason;
    if (duplicate) {
      units.duplicated++;
      reason = "duplicate";
    } else if (!item && !row.sourceCard && quantity === 0 && !targets.has(matchKey(sku, location))) {
      units.agree++;
      continue;
    } else if (!item) {
      units.unresolved++;
      reason = "unresolved";
    } else if (item.available !== quantity) {
      units.differ++;
      reason = "quantity";
    } else {
      units.agree++;
      units.agreeingUnits += quantity;
      continue;
    }
    totals.differences++;
    if (row.sourceCard && reason === "unresolved" && quantity === 0) {
      soldOutUnlinked.count++;
      if (soldOutUnlinked.examples.length < 5) soldOutUnlinked.examples.push(sku);
      continue;
    }
    differences.push({
      ...card(item, row.sourceCard),
      reason,
      sku,
      location,
      expected: quantity,
      available: item?.available ?? null,
      price,
      currency,
    });
  }
  for (const item of holdings) {
    units.available += item.available;
    if (consumed.has(item) || item.available === 0) continue;
    const totals = group({ game: "", form: "", language: "", currency: "", location: item.location });
    totals.available += item.available;
    if (references.has(item)) continue;
    totals.differences++;
    units.differ++;
    differences.push({
      ...card(item),
      reason: "extra",
      sku: item.skus[0] ?? null,
      location: item.location,
      expected: null,
      available: item.available,
      price: null,
      currency: null,
    });
  }
  // Prioritize differences that affect stock before slicing into pages.
  const affectsStock = (row: Difference) => Number(Boolean(row.expected || row.available));
  differences.sort((a, b) => affectsStock(b) - affectsStock(a));
  return {
    units,
    prices,
    soldOutUnlinked,
    differenceCount: differences.length + soldOutUnlinked.count,
    groups: [...groups.values()].slice(groupOffset, groupOffset + 25),
    groupCount: groups.size,
    differences: differences.slice(offset, offset + 25),
    next: differences.length > offset + 25 ? offset + 25 : null,
    offset,
    groupOffset,
    nextGroup: groups.size > groupOffset + 25 ? groupOffset + 25 : null,
    previousGroup: groupOffset ? Math.max(0, groupOffset - 25) : null,
    previous: offset ? Math.max(0, offset - 25) : null,
  };
}
