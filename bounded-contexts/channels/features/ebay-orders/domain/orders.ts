import { createHash } from "node:crypto";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import type { ChannelSaleLineV1 } from "../../publication-port/domain/contracts";
import type { ChannelExternalSaleUnmappableReason } from "../../reconciliation/read-model/sale-target";
import { ebayLineRefunded } from "./refunds";

const minute = 60_000;
const day = 24 * 60 * minute;
export const ebayOrderReading = {
  pollMs: 5 * minute,
  // Each read repeats the last day, so an order eBay listed late is still seen.
  overlapMs: day,
  windowMs: 2 * day,
  // Once a day the last month is read again to notice cancellations.
  recheckMs: day,
  recheckBackMs: 30 * day,
  // That read also finds orders sold up to this long ago that eBay changed since, such as by a late
  // refund. It covers what earnings show, and a settled line must be kept for longer.
  changedBackMs: 90 * day,
  // A card that sold this shortly before it was added may be in the stock that was added for it.
  addedAskBackMs: day,
  pageSize: 200,
  // The most orders eBay returns when they are asked for by number.
  namedOrders: 50,
  maximumPages: 50,
  maximumPageBytes: 8 * 1024 * 1024,
} as const;

export type EbayOrderReadProblem = "access-denied" | "unavailable" | "unreadable" | "too-many-orders";
export class EbayOrderReadError extends Error {
  constructor(readonly problem: EbayOrderReadProblem) {
    super(problem);
    this.name = "EbayOrderReadError";
  }
}

/** One order line, without anything about the buyer. */
export type EbayOrderLine = Readonly<{
  orderId: string;
  lineItemId: string;
  listingId: string;
  /** The hashed SKU that identifies a managed offer; null when eBay names no SKU. */
  variation: string | null;
  quantity: number | null;
  /** What the buyer paid for one unit, or null when eBay's amount cannot be read as US dollars. */
  unitPriceAmount: string | null;
  soldAt: string;
  cancelled: boolean;
  /** The buyer got back what this line cost, so its stock may be with the seller again. Null when eBay does not say. */
  refunded: boolean | null;
}>;
export type EbayOrders<T> = Readonly<{ total: number; orderIds: readonly string[]; orders: readonly T[] }>;

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EbayOrderReadError("unreadable");
  return value as Record<string, unknown>;
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,128}$/u.test(value)) throw new EbayOrderReadError("unreadable");
  return value;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new EbayOrderReadError("unreadable");
  return value;
}
// The largest count a stored line can hold; anything above is not a real order.
const maximumLineQuantity = 2_147_483_647;
function unitPrice(line: Record<string, unknown>, quantity: number | null): string | null {
  // eBay states a line's price for all its units, and the discounted price only when there is one.
  const cost = line.discountedLineItemCost ?? line.lineItemCost;
  if (quantity === null || !cost || typeof cost !== "object") return null;
  const { value, currency } = cost as Record<string, unknown>;
  const total = currency === "USD" && typeof value === "string" ? tryMoneyToCents(value) : null;
  if (total === null) return null;
  const units = BigInt(quantity);
  return centsToMoneyAmount((total * 2n + units) / (units * 2n));
}

// Identities and times must be readable or the whole read fails and is retried: a skipped order
// would leave stock too high without anyone knowing. An unreadable count or price stays on its line.
export function parseEbayOrders<T>(
  value: unknown,
  read: (order: Record<string, unknown>, lines: readonly EbayOrderLine[], orderId: string, soldAt: string) => T,
): EbayOrders<T> {
  const page = record(value);
  if (typeof page.total !== "number" || !Number.isSafeInteger(page.total) || page.total < 0)
    throw new EbayOrderReadError("unreadable");
  // eBay leaves an empty list out of its answer instead of sending [].
  const found = page.orders === undefined && page.total === 0 ? [] : list(page.orders);
  const orderIds: string[] = [];
  const orders = found.map((item) => {
    const order = record(item);
    const orderId = identifier(order.orderId);
    orderIds.push(orderId);
    const created = typeof order.creationDate === "string" ? Date.parse(order.creationDate) : Number.NaN;
    if (!Number.isFinite(created)) throw new EbayOrderReadError("unreadable");
    const soldAt = new Date(created).toISOString();
    // Any other state counts the sale: too little stock is safer than selling something twice.
    const cancelled = order.cancelStatus ? record(order.cancelStatus).cancelState === "CANCELED" : false;
    const lines = list(order.lineItems).map((entry): EbayOrderLine => {
      const line = record(entry);
      const quantity =
        typeof line.quantity === "number" &&
        Number.isInteger(line.quantity) &&
        line.quantity > 0 &&
        line.quantity <= maximumLineQuantity
          ? line.quantity
          : null;
      return {
        orderId,
        lineItemId: identifier(line.lineItemId),
        listingId: identifier(line.legacyItemId),
        variation:
          typeof line.sku === "string" && line.sku.length ? createHash("sha256").update(line.sku).digest("hex") : null,
        quantity,
        unitPriceAmount: unitPrice(line, quantity),
        soldAt,
        cancelled,
        refunded: ebayLineRefunded(order, line),
      };
    });
    return read(order, lines, orderId, soldAt);
  });
  return { total: page.total, orderIds, orders };
}

export function parseEbayOrderPage(value: unknown) {
  const { total, orderIds, orders } = parseEbayOrders(value, (_order, lines) => lines);
  return { total, orderIds, lines: orders.flat() };
}

/**
 * An eBay listing whose stock the seller manages here, with the times that say which sales the
 * confirmed stock count already includes. The check that confirmed it began at `countedFrom` and
 * had read eBay's quantities by `salesFrom`. A sale in between may or may not be in that count.
 */
export type EbaySaleLink = Readonly<{
  listingId: string;
  variation: string;
  countedFrom: string;
  salesFrom: string;
}>;

export type EbayOrderLineState = "pending" | "recording" | "recorded" | "unmapped" | "refused" | "in-check";
export type EbayOrderLineDetail =
  | ChannelExternalSaleUnmappableReason
  | "sku-missing"
  | "amount-unreadable"
  | "inventory-refused"
  // The quantity, or a refund the seller already acted on, is no longer what it was.
  | "quantity-changed"
  | "refunded";
export type StoredEbayOrderLine = Readonly<{
  state: EbayOrderLineState;
  detail: EbayOrderLineDetail | null;
  variation: string | null;
  quantity: number | null;
  unitPriceAmount: string | null;
  cancelled: boolean;
  /** The seller said they dealt with it. */
  checked: boolean;
}>;

function classify(
  line: EbayOrderLine,
  links: readonly EbaySaleLink[],
): Pick<StoredEbayOrderLine, "state" | "detail"> | null {
  const link = links.find(
    (candidate) =>
      candidate.listingId === line.listingId && (line.variation === null || candidate.variation === line.variation),
  );
  // Not stock the seller manages here, or already in the count the seller confirmed.
  if (!link || line.soldAt < link.countedFrom) return null;
  if (line.variation === null) return { state: "unmapped", detail: "sku-missing" };
  if (line.soldAt < link.salesFrom) return { state: "in-check", detail: null };
  if (line.quantity === null || line.unitPriceAmount === null) return { state: "refused", detail: "amount-unreadable" };
  return { state: "pending", detail: null };
}

/**
 * What a read of one order line changes. `null` leaves everything as it is; `"drop"` forgets a line
 * that was cancelled before its sale reached Inventory, or that turns out to have sold other stock. Once recording starts, the stored facts are
 * the ones Inventory was given, so a later difference asks the seller instead of rewriting them.
 * A recorded sale that is refunded in full or cancelled asks about its stock once, whichever comes
 * first. Only a refund that did not go through after all changes that: a question nobody answered is
 * taken back, and the seller is asked to check the sale again once they may have acted on it, or once
 * shipping has given the order up, even if this line never showed the refund.
 */
export function planEbayOrderLine(
  line: EbayOrderLine,
  links: readonly EbaySaleLink[],
  stored: StoredEbayOrderLine | null,
  /** Shipping was told that the order was refunded, and does not take it up again. */
  givenUp = false,
): StoredEbayOrderLine | "drop" | null {
  if (stored?.state === "recording" || stored?.state === "recorded") {
    const over = stored.cancelled || stored.detail === "refunded";
    const cancelled = stored.cancelled || line.cancelled;
    const changed = line.quantity !== null && line.quantity !== stored.quantity;
    const kept = !cancelled && line.refunded === false;
    const undone = over && kept;
    let { detail } = stored;
    if (undone) detail = stored.checked || givenUp || changed ? "quantity-changed" : null;
    // Noted at once, and asked as soon as Inventory has the sale.
    else if (!over && line.refunded && !line.cancelled) detail = "refunded";
    else if (!over && (changed || (givenUp && kept))) detail = "quantity-changed";
    if (cancelled === stored.cancelled && detail === stored.detail) return null;
    return { ...stored, cancelled, detail, checked: over && !undone && stored.checked };
  }
  if (line.cancelled) return stored ? "drop" : null;
  // eBay may name the SKU only later, and a later answer that leaves it out changes nothing.
  const variation = line.variation ?? stored?.variation ?? null;
  const detail = (line.refunded ?? stored?.detail === "refunded") ? "refunded" : null;
  if (stored?.checked) return null;
  if (
    stored &&
    stored.variation === variation &&
    stored.quantity === line.quantity &&
    stored.unitPriceAmount === line.unitPriceAmount
  )
    return stored.state === "pending" && stored.detail !== detail ? { ...stored, detail } : null;
  const plan = classify({ ...line, variation }, links);
  // The SKU may show that the line sold stock the seller does not manage here.
  if (!plan) return stored ? "drop" : null;
  const { quantity, unitPriceAmount } = line;
  return {
    ...plan,
    detail: plan.state === "pending" ? detail : plan.detail,
    variation,
    quantity,
    unitPriceAmount,
    cancelled: false,
    checked: false,
  };
}

export type EbayOrderProgress = Readonly<{
  /** The earliest time the sales of any managed listing or added card count from. */
  countedFrom: Date;
  readThrough: Date | null;
  /** Where the current monthly re-read continues; null between re-reads. */
  recheckThrough: Date | null;
  recheckStartedAt: Date | null;
}>;
export type EbayOrderWindow = Readonly<{ kind: "new" | "recheck"; from: Date; to: Date }>;

/** The next stretch of orders to read, or null when nothing is due yet. */
export function nextEbayOrderWindow(progress: EbayOrderProgress, now: Date): EbayOrderWindow | null {
  const { overlapMs, pollMs, recheckBackMs, recheckMs, windowMs } = ebayOrderReading;
  const at = now.getTime();
  const counted = progress.countedFrom.getTime();
  const through = progress.readThrough?.getTime() ?? null;
  if (through === null || at - through >= pollMs) {
    const from = through === null ? counted : Math.max(through - overlapMs, counted);
    return from < at ? { kind: "new", from: new Date(from), to: new Date(Math.min(at, from + windowMs)) } : null;
  }
  const due = progress.recheckStartedAt === null || at - progress.recheckStartedAt.getTime() >= recheckMs;
  const from = progress.recheckThrough?.getTime() ?? (due ? Math.max(at - recheckBackMs, counted) : null);
  const stop = through - overlapMs;
  return from !== null && from < stop
    ? { kind: "recheck", from: new Date(from), to: new Date(Math.min(stop, from + windowMs)) }
    : null;
}

/** Progress after every order in a window was read. */
export function afterEbayOrderWindow(
  progress: EbayOrderProgress,
  window: EbayOrderWindow,
  now: Date,
): EbayOrderProgress {
  if (window.kind === "new") return { ...progress, readThrough: window.to };
  const done = window.to.getTime() >= progress.readThrough!.getTime() - ebayOrderReading.overlapMs;
  return {
    ...progress,
    recheckThrough: done ? null : window.to,
    recheckStartedAt: progress.recheckThrough === null ? now : progress.recheckStartedAt,
  };
}

/** Waits longer after each failure in a row: 1, 2, 4 and so on, up to 60 minutes. */
export const ebayOrderRetryMs = (failures: number) => Math.min(60, 2 ** Math.min(failures - 1, 6)) * minute;

const ebayLineIdentity = "ebay-order-line/v1";

/**
 * The seller binding outlives a reconnect, so an order read again through a new connection is the
 * same sale to Inventory.
 */
export function ebayOrderSaleKey(
  environment: ChannelEnvironment,
  bindingId: string,
  line: Pick<EbayOrderLine, "orderId" | "lineItemId">,
): ChannelSaleLineV1["saleKey"] {
  return {
    version: "v1",
    providerKey: "ebay",
    sellerEnvironmentLineage: JSON.stringify(["ebay-seller/v1", environment, bindingId]),
    orderLineIdentity: JSON.stringify([ebayLineIdentity, line.orderId, line.lineItemId]),
  };
}

/** The eBay line item behind a sale's line, or nothing when it is not a line of this order. */
export function ebayLineItemOf(orderId: string, orderLineIdentity: string): string | null {
  try {
    const [version, order, lineItemId] = JSON.parse(orderLineIdentity) as unknown[];
    return version === ebayLineIdentity && order === orderId && typeof lineItemId === "string" ? lineItemId : null;
  } catch {
    return null;
  }
}
