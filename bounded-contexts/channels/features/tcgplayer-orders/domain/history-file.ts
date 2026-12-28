import { tokenizeLogicalRecords } from "../../tcgplayer-csv/domain/csv";
import { assertHistoricalOrder, type HistoricalOrder } from "./history";
import type { TcgplayerSaleLine } from "./contracts";
import { assertRfc3339Instant } from "../../connections/domain/validation";

/** The order numbers and item IDs an order record takes. */
const ORDER_NUMBER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const NUMERIC_ID = /^[1-9]\d{0,19}$/;

export const historyHeader = "Order Number,Order Time,Status,SKU ID,Quantity,Gross Item Proceeds USD";
const required = historyHeader.split(",");
const optional = [
  "Currency",
  "Summary Order Time",
  "Order Channel",
  "Order Fulfillment",
  "Product ID",
  "Product Name",
  "Refund Status",
  "Refund Type",
  "Refund Created At",
  "Refund Amount USD",
  "Refund Origin",
];

/** What is wrong with a file, and where: `row` counts the heading line as 1. */
export type HistoryFileProblem = Readonly<{
  reason:
    | "unreadable"
    | "empty"
    | "too-many-lines"
    | "too-many-orders"
    | "missing-column"
    | "unknown-column"
    | "repeated-column"
    | "row-length"
    | "order-number"
    | "order-time"
    | "status"
    | "quantity"
    | "currency"
    | "amount"
    | "item-id"
    | "order-mismatch"
    | "order";
  row?: number;
  column?: string;
}>;
export class HistoryFileError extends Error {
  constructor(readonly problem: HistoryFileProblem) {
    super("invalid-history-file");
  }
}
function refuse(reason: HistoryFileProblem["reason"], at: Omit<HistoryFileProblem, "reason"> = {}): never {
  throw new HistoryFileError({ reason, ...at });
}

function cents(value: string, row: number, column: string) {
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) refuse("amount", { row, column });
  const [whole, part = ""] = value.split(".");
  return Number(whole) * 100 + Number(part.padEnd(2, "0"));
}
/** An instant with its zone, on a day the calendar has. */
function instant(value: string): boolean {
  try {
    assertRfc3339Instant(value);
    const day = value.slice(0, 10);
    return !value.startsWith("0000-") && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
  } catch {
    return false;
  }
}
function state(value: string, row: number): HistoricalOrder["status"] {
  switch (value.toLowerCase()) {
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "shipped":
    case "shipped - in transit":
      return "shipped";
    case "delivered":
    case "shipped - delivered":
      return "delivered";
    case "completed":
    case "completed - paid":
      return "completed";
    case "ready to ship":
      return "ready";
    case "processing":
      return "processing";
    default:
      refuse("status", { row });
  }
}
export function parseHistoryFile(csv: string): HistoricalOrder[] {
  const result = tokenizeLogicalRecords(csv.replace(/^\uFEFF/, ""), 500);
  if (result.kind !== "records") refuse(result.reason === "record-limit-exceeded" ? "too-many-lines" : "unreadable");
  if (result.records.length < 2) refuse("empty");
  const headings = result.records[0]!.map((key) => key.trim());
  const unit = headings.includes("Unit Price USD");
  const columns = unit ? [...required.slice(0, -1), "Unit Price USD"] : required;
  const missing = columns.find((key) => !headings.includes(key));
  if (missing) refuse("missing-column", { column: missing });
  const repeated = headings.find((key, index) => headings.indexOf(key) !== index);
  if (repeated !== undefined) refuse("repeated-column", { column: repeated.slice(0, 80) });
  const unknown = headings.find((key) => !columns.includes(key) && !optional.includes(key));
  if (unknown !== undefined) refuse("unknown-column", { column: unknown.slice(0, 80) });
  type Row = HistoricalOrder & { lines: TcgplayerSaleLine[]; refund: number | null };
  const orders = new Map<string, Row>();
  const firstRows = new Map<string, number>();
  const refunds = new Set<string>();
  for (const [index, record] of result.records.slice(1).entries()) {
    const row = index + 2;
    if (record.length !== headings.length) refuse("row-length", { row });
    const get = (key: string) => record[headings.indexOf(key)]?.trim() ?? "";
    const orderNumber = get("Order Number"),
      soldAt = get("Order Time").replace(" ", "T"),
      status = state(get("Status"), row);
    if (!ORDER_NUMBER.test(orderNumber)) refuse("order-number", { row });
    if (!instant(soldAt)) refuse("order-time", { row });
    const quantity = Number(get("Quantity"));
    if (!/^\d+$/.test(get("Quantity")) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1_000_000)
      refuse("quantity", { row });
    if (get("Currency") && get("Currency") !== "USD") refuse("currency", { row });
    for (const column of ["SKU ID", "Product ID"])
      if (get(column) && !NUMERIC_ID.test(get(column))) refuse("item-id", { row, column });
    const priced = unit ? "Unit Price USD" : "Gross Item Proceeds USD";
    const total = cents(get(priced), row, priced);
    let order = orders.get(orderNumber);
    if (!order) {
      order = { orderNumber, soldAt, status, lines: [], gross: null, fees: null, shipping: null, refund: null };
      orders.set(orderNumber, order);
      firstRows.set(orderNumber, row);
    }
    if (order.status !== status || order.soldAt !== soldAt) refuse("order-mismatch", { row });
    const line = (count: number, price: number) => {
      if (count)
        order!.lines.push({
          productId: get("Product ID") || null,
          skuId: get("SKU ID") || null,
          quantity: count,
          unitPriceAmount: (price / 100).toFixed(2),
        });
    };
    // Spread residual cents without rounding away a cent on a multi-item line.
    const base = unit ? total : Math.floor(total / quantity),
      extra = unit ? 0 : total % quantity;
    line(quantity - extra, base);
    line(extra, base + 1);
    const amount = get("Refund Amount USD");
    if (amount) {
      const key = JSON.stringify([
        orderNumber,
        get("Refund Created At"),
        get("Refund Type"),
        amount,
        get("Refund Origin"),
      ]);
      if (!refunds.has(key))
        order.refund = (order.refund ?? 0) + cents(amount.replace(/^-/, ""), row, "Refund Amount USD");
      refunds.add(key);
    }
  }
  if (orders.size > 100) refuse("too-many-orders");
  for (const order of orders.values())
    try {
      assertHistoricalOrder(order);
    } catch {
      refuse("order", { row: firstRows.get(order.orderNumber)! });
    }
  return [...orders.values()].sort((a, b) => (a.orderNumber < b.orderNumber ? -1 : 1));
}
