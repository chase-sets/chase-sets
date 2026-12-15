import { createHash } from "node:crypto";
import { tryMoneyToCents, normalizeMoneyAmount } from "@chase-sets/primitives/money";
import { parseReceiptCost } from "../../inventory-items/domain/receipt-cost";
import { normalizeInventoryImportSellerSku } from "../read-model/account-sku-mappings";
import { parseImportCsv } from "./csv";

export const ledgerHeader =
  "format,source,asOf,part,parts,records,kind,recordId,revision,sellerSku,location,game,form,language,currency,quantity,price,costStatus,totalCost,occurredAt";
export const ledgerTemplate =
  ledgerHeader +
  "\r\nledger-v1,example,2026-10-01T00:00:00Z,1,1,1,stock,stock-1,1,CARD-1,Main,Magic,Raw,English,USD,4,2.50,,,\r\n";
const columns = ledgerHeader.split(",");
export function ledgerDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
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
function normalize(row: Fields, asOf: string) {
  const { kind, currency } = row;
  if (!["stock", "receipt", "pending", "order"].includes(kind) || !/^[A-Z]{3}$/.test(currency)) invalid();
  const quantity = number(row.quantity, 2_147_483_647, kind === "stock" ? 0 : 1);
  const occurredAt = kind === "stock" ? null : timestamp(row.occurredAt);
  if (occurredAt ? occurredAt > asOf : row.occurredAt) invalid();
  if (row.price && (kind !== "stock" || tryMoneyToCents(row.price) === null)) invalid();
  const purchase = kind === "receipt" || kind === "pending";
  if (!purchase && (row.costStatus || row.totalCost)) invalid();
  const cost = purchase
    ? parseReceiptCost(
        row.costStatus === "unknown" && !row.totalCost
          ? { kind: "unknown" }
          : { kind: row.costStatus, totalAmount: row.totalCost, currencyCode: currency },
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
export function parseLedger(text: string) {
  const rows = parseImportCsv(text);
  if (!rows.length || rows.length > 1000) invalid();
  const run = envelope(rows[0]!.values);
  if (rows.length > run.records || run.source === "example") invalid();
  const ids = new Set<string>();
  const records = rows.map(({ values }) => {
    if (JSON.stringify(envelope(values)) !== JSON.stringify(run)) invalid();
    const row = normalize(values, run.asOf);
    const token = JSON.stringify([row.kind, row.id]);
    if (ids.has(token)) invalid();
    ids.add(token);
    return row;
  });
  return { run, records };
}
export type LedgerChunk = ReturnType<typeof parseLedger>;
export type LedgerRow = LedgerChunk["records"][number];
export type Holding = { item: string; location: string; available: number; skus: string[] };
type Group = Pick<LedgerRow, "game" | "form" | "language" | "location" | "currency">;
type Reason = "duplicate" | "unresolved" | "quantity" | "extra";
type Difference = {
  reason: Reason;
  sku: string | null;
  location: string;
  expected: number | null;
  available: number | null;
  price: string | null;
  currency: string | null;
};
function matchKey(sku: string, location: string) {
  return JSON.stringify([normalizeInventoryImportSellerSku(sku), location]);
}

// Check the entire inventory, not a result page. A second stock row pointing at
// one item is a collision even if the two quantities would add up correctly.
export function compareLedger(stock: LedgerRow[], holdings: Holding[], offset: number) {
  const targets = new Map<string, Holding | null>();
  for (const item of holdings)
    for (const sku of item.skus) {
      const key = matchKey(sku, item.location);
      targets.set(key, targets.has(key) ? null : item);
    }
  const references = new Map<string, number>();
  const rows = stock.map((row) => {
    const key = matchKey(row.sku, row.location);
    const item = targets.get(key);
    const ref = item ? "item:" + item.item : "sku:" + key;
    references.set(ref, (references.get(ref) ?? 0) + 1);
    return { row, item, ref };
  });
  const units = { agree: 0, differ: 0, duplicated: 0, unresolved: 0, expected: 0, available: 0 };
  const prices = { unpriced: 0, unverified: 0 };
  const groups = new Map<string, Group & { expected: number; available: number; differences: number }>();
  const differences: Difference[] = [];
  const consumed = new Set<string>();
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
    if (item && !consumed.has(item.item) && !duplicate) {
      totals.available += item.available;
      consumed.add(item.item);
    }
    let reason: Reason;
    if (duplicate) {
      units.duplicated++;
      reason = "duplicate";
    } else if (!item) {
      units.unresolved++;
      reason = "unresolved";
    } else if (item.available !== quantity) {
      units.differ++;
      reason = "quantity";
    } else {
      units.agree++;
      continue;
    }
    totals.differences++;
    differences.push({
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
    if (consumed.has(item.item) || item.available === 0) continue;
    const totals = group({ game: "", form: "", language: "", currency: "", location: item.location });
    totals.available += item.available;
    if (references.has("item:" + item.item)) continue;
    totals.differences++;
    units.differ++;
    differences.push({
      reason: "extra",
      sku: item.skus[0] ?? null,
      location: item.location,
      expected: null,
      available: item.available,
      price: null,
      currency: null,
    });
  }
  return {
    units,
    prices,
    differenceCount: differences.length,
    groups: [...groups.values()].slice(offset, offset + 25),
    groupCount: groups.size,
    differences: differences.slice(offset, offset + 25),
    next: Math.max(groups.size, differences.length) > offset + 25 ? offset + 25 : null,
    previous: offset ? Math.max(0, offset - 25) : null,
  };
}
