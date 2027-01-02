import type { ChannelSaleLineV1 } from "../../publication-port/domain/contracts";
import { canonicalJson } from "../../listing-composition/domain/canonical-json";
import { assertClosedRecord, assertRfc3339Instant } from "../../connections/domain/validation";

export const tcgplayerOrderLimits = { lines: 500, pages: 1000, orders: 100000, bytes: 262144 } as const;
export type TcgplayerSaleLine = Readonly<{
  productId: string | null;
  skuId: string | null;
  quantity: number;
  unitPriceAmount: string;
}>;
export type TcgplayerOrderObservation = Readonly<{
  version: 1;
  kind: "order";
  pullId: string;
  orderNumber: string;
  soldAt: string;
  cancelled: boolean;
  lines: readonly TcgplayerSaleLine[];
}>;
export type TcgplayerPullSummary = Readonly<{
  version: 1;
  kind: "summary";
  pullId: string;
  totalOrders: number;
  pages: readonly Readonly<{ offset: number; count: number; totalOrders: number }>[];
  range: Readonly<{ from: string; to: string }>;
  filter: "all" | "unshipped" | "shipped";
  completion: "complete" | "unknown";
  unknownReason: "page-cap" | "detail-missing" | "pagination-drift" | "request-failed" | null;
}>;
export type TcgplayerOrderRecord = TcgplayerOrderObservation | TcgplayerPullSummary;

/**
 * The pull class of sale observations composed from the seller's order-history details. The class
 * has no pull summary, so it is never reconciled as a pull, and a connector inbound record may not
 * claim it.
 */
export const historyAbsorptionPullId = "history-absorption.v1";
export function isHistoryAbsorptionPull(pullId: unknown): boolean {
  return pullId === historyAbsorptionPullId;
}

/**
 * A connection's sale absorption cutoff. Order-history details sold at or after `absorbFrom`
 * record sales; a null `absorbFrom` records none. Details sold from `intervalFrom` up to the
 * cutoff fall in the snapshot capture interval: the applied Live export may or may not already
 * count them, so they raise attention and never record a sale. Earlier details are history only.
 */
export type TcgplayerSaleAbsorption = Readonly<{ absorbFrom: string | null; intervalFrom: string | null }>;
export type TcgplayerSaleAbsorptionState = Readonly<{
  enabled: boolean;
  absorbFrom: string | null;
  snapshotCapturedAt: string | null;
  revision: number;
}>;

/**
 * What the seller sees beside the automatic-sales switch. `lastReadAt` is the last time the paired
 * browser read the seller's TCGplayer orders; it never claims that every order was read.
 * `signIn` is set while that browser must sign in again (`wrong-seller`: as the connected
 * seller), with the one place to do it. `openGaps` counts orders whose sale is waiting to record
 * with nothing for the seller to do, and `toCheck` holds the ones the seller must look at.
 */
export type TcgplayerAutomaticSalesStatus = TcgplayerSaleAbsorptionState &
  Readonly<{
    lastReadAt: string | null;
    signIn: "sign-in" | "wrong-seller" | null;
    recoveryUrl: string | null;
    openGaps: number;
    toCheck: Readonly<{ count: number; orders: readonly TcgplayerOrderToCheck[] }>;
  }>;

/**
 * Why the seller should look at an order. `unmapped`: no stock is matched to the item. `location`:
 * its storage location is not in the connection. `unidentified`: TCGplayer did not say which item
 * sold. `refused`: the sale could not be recorded, or the order changed after it was. `in-check`:
 * sold while stock was being read. `cancelled` and `late`: the sale was recorded, then cancelled or
 * long after it was made. `sale-absent`: shipped without a recorded sale. `which-card`: a card listed with its photo
 * shares the SKU that sold, so only the seller knows which one it was; `cards` names them.
 */
export type TcgplayerOrderCheckReason =
  | "unmapped"
  | "location"
  | "unidentified"
  | "refused"
  | "in-check"
  | "cancelled"
  | "late"
  | "sale-absent"
  | "which-card";
export type TcgplayerOrderToCheck = Readonly<{
  orderNumber: string;
  soldAt: string | null;
  reasons: readonly TcgplayerOrderCheckReason[];
  items: readonly Readonly<{
    title: string | null;
    /** The set, number and condition, as the seller's TCGplayer export names them. */
    description: string | null;
    productId: string | null;
    quantity: number;
    /** The stock the item is matched to, when it is. */
    inventoryItemId: string | null;
  }>[];
  /** Items of the order beyond the ones listed. */
  moreItems: number;
  /** Each sold line that could be one of several cards. Absent when there is none. */
  cards?: readonly Readonly<{
    productId: string;
    skuId: string;
    choices: readonly Readonly<{
      inventoryItemId: string;
      title: string | null;
      /** The grading company and grade of a graded card. */
      grade: string | null;
      /** Whether it is the one listed with its own photo. */
      photo: boolean;
      /** Whether the whole line can be recorded on it. What can't be, the seller settles by hand. */
      canChoose: boolean;
    }>[];
  }>[];
}>;

export function assertTcgplayerOrderRecord(value: unknown): asserts value is TcgplayerOrderRecord {
  assertClosedRecord(
    value,
    [
      "version",
      "kind",
      "pullId",
      "orderNumber",
      "soldAt",
      "cancelled",
      "lines",
      "totalOrders",
      "pages",
      "range",
      "filter",
      "completion",
      "unknownReason",
    ],
    "order record",
  );
  if (value.kind === "order") {
    assertClosedRecord(value, ["version", "kind", "pullId", "orderNumber", "soldAt", "cancelled", "lines"], "order");
    text(value.orderNumber);
    assertRfc3339Instant(value.soldAt);
    if (
      typeof value.cancelled !== "boolean" ||
      !Array.isArray(value.lines) ||
      value.lines.length > tcgplayerOrderLimits.lines
    )
      invalid();
    for (const line of value.lines) {
      assertClosedRecord(line, ["productId", "skuId", "quantity", "unitPriceAmount"], "sale line");
      numericId(line.productId);
      numericId(line.skuId);
      integer(line.quantity, 1, 1000000);
      if (typeof line.unitPriceAmount !== "string" || !/^(0|[1-9]\d{0,9})\.\d{2}$/.test(line.unitPriceAmount))
        invalid();
    }
  } else {
    assertClosedRecord(
      value,
      ["version", "kind", "pullId", "totalOrders", "pages", "range", "filter", "completion", "unknownReason"],
      "pull summary",
    );
    if (value.kind !== "summary") invalid();
    integer(value.totalOrders, 0, tcgplayerOrderLimits.orders);
    if (!Array.isArray(value.pages) || value.pages.length > tcgplayerOrderLimits.pages) invalid();
    for (const page of value.pages) {
      assertClosedRecord(page, ["offset", "count", "totalOrders"], "pull page");
      integer(page.offset, 0, tcgplayerOrderLimits.orders);
      integer(page.count, 0, tcgplayerOrderLimits.orders);
      integer(page.totalOrders, 0, tcgplayerOrderLimits.orders);
    }
    assertClosedRecord(value.range, ["from", "to"], "pull range");
    assertRfc3339Instant(value.range.from);
    assertRfc3339Instant(value.range.to);
    if (Date.parse(value.range.from) > Date.parse(value.range.to)) invalid();
    if (!["all", "unshipped", "shipped"].includes(String(value.filter))) invalid();
    if (value.completion === "complete") {
      if (value.unknownReason !== null) invalid();
    } else if (
      value.completion !== "unknown" ||
      !["page-cap", "detail-missing", "pagination-drift", "request-failed"].includes(String(value.unknownReason))
    )
      invalid();
  }
  if (value.version !== 1) invalid();
  text(value.pullId);
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > tcgplayerOrderLimits.bytes) invalid();
}

export async function composeTcgplayerOrderInbound(record: TcgplayerOrderRecord) {
  assertTcgplayerOrderRecord(record);
  const snapshot = structuredClone(record);
  const basis =
    snapshot.kind === "order"
      ? ["tcgplayer-order-admission/v1", snapshot.pullId, snapshot.orderNumber, snapshot]
      : ["tcgplayer-pull-summary/v1", snapshot.pullId, snapshot];
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(basis)))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return {
    inboundKind: "order" as const,
    externalReference: `${snapshot.kind === "order" ? "tcgo" : "tcgp"}.v1:${digest}`,
    payload: { version: 1 as const, records: [snapshot] },
  };
}

export function tcgplayerSaleKey(
  accountId: string,
  connectionId: string,
  orderNumber: string,
  line: TcgplayerSaleLine,
): ChannelSaleLineV1["saleKey"] {
  const orderLineIdentity = tcgplayerOrderLineIdentity(orderNumber, line);
  if (orderLineIdentity === null) invalid();
  return {
    version: "v1",
    providerKey: "tcgplayer",
    sellerEnvironmentLineage: JSON.stringify(["tcgplayer-connector/v1", accountId, connectionId]),
    orderLineIdentity,
  };
}

/** How a line of an order is named wherever its sale is recorded. Null when TCGplayer did not say what it is. */
export function tcgplayerOrderLineIdentity(orderNumber: string, line: TcgplayerSaleLine): string | null {
  if (line.productId === null || line.skuId === null) return null;
  return JSON.stringify(["tcgplayer-order-line/v1", orderNumber, line.productId, line.skuId]);
}

export function ambiguousLineIndexes(order: Pick<TcgplayerOrderObservation, "lines">): ReadonlySet<number> {
  const keys = order.lines.map((line) => JSON.stringify([line.productId, line.skuId]));
  return new Set(
    order.lines.flatMap((line, index) =>
      line.productId === null || line.skuId === null || keys.indexOf(keys[index]!) !== keys.lastIndexOf(keys[index]!)
        ? [index]
        : [],
    ),
  );
}

export function pullSummaryGap(summary: TcgplayerPullSummary): string | null {
  if (summary.completion !== "complete") return summary.unknownReason;
  if (summary.pages.length === 0) return "missing-page";
  let offset = 0;
  const seen = new Set<number>();
  for (const page of summary.pages) {
    if (
      seen.has(page.offset) ||
      page.offset !== offset ||
      page.totalOrders !== summary.totalOrders ||
      (page.count === 0 && summary.totalOrders !== 0)
    )
      return "pagination-drift";
    seen.add(page.offset);
    offset += page.count;
  }
  return offset === summary.totalOrders ? null : "missing-page";
}

function numericId(value: unknown) {
  if (value !== null && (typeof value !== "string" || !/^[1-9]\d{0,19}$/.test(value))) invalid();
}
function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) invalid();
}
function integer(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid();
}
function invalid(): never {
  throw new Error("invalid-tcgplayer-order-record");
}
