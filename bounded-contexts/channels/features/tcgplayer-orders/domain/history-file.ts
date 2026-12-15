import { tokenizeLogicalRecords } from "../../tcgplayer-csv/domain/csv";
import { assertHistoricalOrder, type HistoricalOrder } from "./history";
import type { TcgplayerSaleLine } from "./contracts";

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
function cents(value: string) {
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) invalid();
  const [whole, part = ""] = value.split(".");
  return Number(whole) * 100 + Number(part.padEnd(2, "0"));
}
function state(value: string): HistoricalOrder["status"] {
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
      invalid();
  }
}
export function parseHistoryFile(csv: string): HistoricalOrder[] {
  const result = tokenizeLogicalRecords(csv.replace(/^\uFEFF/, ""), 500);
  if (result.kind !== "records" || result.records.length < 2) invalid();
  const headings = result.records[0]!.map((key) => key.trim());
  const unit = headings.includes("Unit Price USD");
  const columns = unit ? [...required.slice(0, -1), "Unit Price USD"] : required;
  if (
    new Set(headings).size !== headings.length ||
    columns.some((key) => !headings.includes(key)) ||
    headings.some((key) => !columns.includes(key) && !optional.includes(key))
  )
    invalid();
  type Row = HistoricalOrder & { lines: TcgplayerSaleLine[]; refund: number | null };
  const orders = new Map<string, Row>();
  const refunds = new Set<string>();
  for (const row of result.records.slice(1)) {
    if (row.length !== headings.length) invalid();
    const get = (key: string) => row[headings.indexOf(key)]?.trim() ?? "";
    const orderNumber = get("Order Number"),
      soldAt = get("Order Time").replace(" ", "T"),
      status = state(get("Status"));
    const quantity = Number(get("Quantity"));
    if (
      !/^\d+$/.test(get("Quantity")) ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > 1_000_000 ||
      (get("Currency") && get("Currency") !== "USD")
    )
      invalid();
    const total = cents(get(unit ? "Unit Price USD" : "Gross Item Proceeds USD"));
    let order = orders.get(orderNumber);
    if (!order) {
      order = { orderNumber, soldAt, status, lines: [], gross: null, fees: null, shipping: null, refund: null };
      orders.set(orderNumber, order);
    }
    if (order.status !== status || order.soldAt !== soldAt) invalid();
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
      if (!refunds.has(key)) order.refund = (order.refund ?? 0) + cents(amount.replace(/^-/, ""));
      refunds.add(key);
    }
  }
  if (orders.size > 100) invalid();
  for (const order of orders.values()) assertHistoricalOrder(order);
  return [...orders.values()].sort((a, b) => (a.orderNumber < b.orderNumber ? -1 : 1));
}
function invalid(): never {
  throw new Error("invalid-history-file");
}
