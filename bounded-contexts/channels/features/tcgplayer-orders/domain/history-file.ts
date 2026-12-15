import { tokenizeLogicalRecords } from "../../tcgplayer-csv/domain/csv";
import { assertHistoricalOrder, type HistoricalOrder } from "./history";
import type { TcgplayerSaleLine } from "./contracts";

export const historyHeader = "Order Number,Order Time,Status,SKU ID,Quantity,Unit Price USD";
export function parseHistoryFile(csv: string): HistoricalOrder[] {
  const result = tokenizeLogicalRecords(csv.replace(/^\uFEFF/, ""), 500);
  if (
    result.kind !== "records" ||
    result.records.length < 2 ||
    JSON.stringify(result.records[0]) !== JSON.stringify(historyHeader.split(","))
  )
    invalid();
  const orders = new Map<string, HistoricalOrder & { lines: TcgplayerSaleLine[] }>();
  for (const row of result.records.slice(1)) {
    const [orderNumber, soldAt, status, skuId, quantity, unitPriceAmount] = row;
    if (
      row.length !== 6 ||
      !orderNumber ||
      !soldAt ||
      !quantity ||
      !unitPriceAmount ||
      !status ||
      !/^\d+$/.test(quantity) ||
      !["cancelled", "completed", "delivered", "shipped"].includes(status)
    )
      invalid();
    let order = orders.get(orderNumber);
    if (!order) {
      order = {
        orderNumber,
        soldAt,
        status: status as HistoricalOrder["status"],
        lines: [],
        gross: null,
        fees: null,
        shipping: null,
        refund: null,
      };
      orders.set(orderNumber, order);
    }
    if (order.status !== status || order.soldAt !== soldAt) invalid();
    order.lines.push({ productId: null, skuId: skuId || null, quantity: Number(quantity), unitPriceAmount });
  }
  if (orders.size > 100) invalid();
  for (const order of orders.values()) assertHistoricalOrder(order);
  return [...orders.values()].sort((a, b) => (a.orderNumber < b.orderNumber ? -1 : 1));
}
function invalid(): never {
  throw new Error("invalid-history-file");
}
