import { assertClosedRecord } from "../../connections/domain/validation";
import { assertTcgplayerOrderRecord, type TcgplayerSaleLine } from "./contracts";
import { composeTcgplayerOrderObservation } from "./detail";

export const historyPageSize = 25;
const states = ["cancelled", "shipped", "delivered", "completed", "processing", "ready", "other"] as const;
export type HistoricalOrder = Readonly<{
  orderNumber: string;
  soldAt: string;
  status: (typeof states)[number];
  lines: readonly TcgplayerSaleLine[];
  gross: number | null;
  fees: number | null;
  shipping: number | null;
  refund: number | null;
}>;
export type HistoryWork = Readonly<{
  scanId: string;
  lease: string;
  offset: number;
  orderNumber: string | null;
  seller: string | null;
  expiresAt: number;
  /** Lists only the orders waiting to ship. Sent only to a connector that says it can read them. */
  newOrders?: true;
}>;
export type HistoryResult =
  | { kind: "page"; seller: string; references: string[]; signatures?: (string | null)[]; total: number }
  | { kind: "detail"; seller: string; order: HistoricalOrder }
  | { kind: "sign-in" | "unavailable" | "wrong-seller" | "missing" | "unreadable" };

/**
 * Whether TCGplayer answered this read of the seller's orders. The connector then asks for its next
 * read right away; anything else waits, so a failing read is never repeated in a tight loop.
 */
export function historyReadAnswered({ kind }: HistoryResult): boolean {
  return kind === "page" || kind === "detail" || kind === "missing";
}

export function historyReference(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) invalid();
}
function invalid(): never {
  throw new Error("invalid-order-history");
}
function money(value: unknown): number | null {
  if (value == null) return null;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    Math.abs(value * 100 - Math.round(value * 100)) > 0.000001
  )
    invalid();
  return Math.round(value * 100);
}
export function assertHistoricalOrder(value: unknown): asserts value is HistoricalOrder {
  assertClosedRecord(
    value,
    ["orderNumber", "soldAt", "status", "lines", "gross", "fees", "shipping", "refund"],
    "history",
  );
  assertTcgplayerOrderRecord({
    version: 1,
    kind: "order",
    pullId: "history",
    orderNumber: value.orderNumber,
    soldAt: value.soldAt,
    cancelled: value.status === "cancelled",
    lines: value.lines,
  });
  if (
    typeof value.soldAt !== "string" ||
    value.soldAt.startsWith("0000-") ||
    new Date(value.soldAt.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== value.soldAt.slice(0, 10)
  )
    invalid();
  if (!states.some((state) => state === value.status)) invalid();
  for (const amount of [value.gross, value.shipping, value.fees, value.refund])
    if (
      amount !== null &&
      (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0 || amount > 999_999_999_999)
    )
      invalid();
}
export function assertHistoryResult(value: unknown): asserts value is HistoryResult {
  assertClosedRecord(value, ["kind", "seller", "order", "references", "signatures", "total"], "history response");
  if (value.kind === "page" || value.kind === "detail") {
    if (typeof value.seller !== "string" || !/^[0-9a-f]{64}$/.test(value.seller)) invalid();
    if (value.kind === "page") {
      assertClosedRecord(value, ["kind", "seller", "references", "signatures", "total"], "page");
      if (
        !Array.isArray(value.references) ||
        value.references.length > historyPageSize ||
        typeof value.total !== "number" ||
        !Number.isSafeInteger(value.total) ||
        value.total < value.references.length ||
        value.total > 1_000_000
      )
        invalid();
      for (const ref of value.references) historyReference(ref);
      if (
        value.signatures !== undefined &&
        (!Array.isArray(value.signatures) ||
          value.signatures.length !== value.references.length ||
          value.signatures.some((sig) => sig !== null && (typeof sig !== "string" || !/^[0-9a-f]{64}$/.test(sig))))
      )
        invalid();
    } else {
      assertClosedRecord(value, ["kind", "seller", "order"], "detail");
      assertHistoricalOrder(value.order);
    }
    return;
  }
  assertClosedRecord(value, ["kind"], "failure");
  if (
    value.kind !== "sign-in" &&
    value.kind !== "unavailable" &&
    value.kind !== "wrong-seller" &&
    value.kind !== "missing" &&
    value.kind !== "unreadable"
  )
    invalid();
}

// Keep evidence for every provider line. Without an immutable line id a repeated
// SKU is part of this order's quantity, never a second order or stock command.
export function historicalDetail(detail: unknown): HistoricalOrder {
  const { orderNumber, soldAt, lines } = composeTcgplayerOrderObservation("history", detail);
  const source = detail as Record<string, unknown>;
  const transaction = source.transaction as Record<string, unknown> | undefined;
  const status =
    source.status === "Canceled"
      ? "cancelled"
      : source.status === "Shipped - In Transit"
        ? "shipped"
        : source.status === "Shipped - Delivered"
          ? "delivered"
          : source.status === "Completed - Paid"
            ? "completed"
            : source.status === "Processing"
              ? "processing"
              : source.status === "Ready to Ship"
                ? "ready"
                : "other";
  const refund = Array.isArray(source.refunds)
    ? source.refunds.reduce<number>((sum, entry) => sum + (money(entry.amount) ?? invalid()), 0)
    : null;
  const order = {
    orderNumber,
    soldAt,
    status,
    lines,
    gross: money(transaction?.grossAmount),
    fees: money(transaction?.feeAmount),
    shipping: money(transaction?.shippingAmount),
    refund,
  };
  assertHistoricalOrder(order);
  return order;
}
