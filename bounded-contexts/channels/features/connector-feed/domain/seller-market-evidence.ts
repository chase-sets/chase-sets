import {
  parseTcgplayerMarketObservationBatch,
  parseTcgplayerMarketObservationRequest,
  type SecondaryProduct,
  type TcgplayerMarketObservationBatch,
  type TcgplayerMarketObservationPosture,
  type TcgplayerMarketObservationRequest,
} from "@chase-sets/tcgplayer-market-observations";
import type { ChannelSellerMarketEvidenceAdmittedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { assertClosedRecord } from "../../connections/domain/validation";
import { ConnectorPairingError } from "./contracts";
import {
  sellerMarketEvidenceClockToleranceMs,
  sellerMarketEvidenceCoverageReconciles,
  type MarketListingsOnly,
  type MarketListingsOnlyByProduct,
} from "./seller-market-evidence-work";
import {
  marketFullReadAfterMs,
  marketSalesOverlapMs,
  sellerMarketEvidencePosture,
} from "./seller-market-evidence-pace";

export { sellerMarketEvidenceClockToleranceMs };

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// A seller's paired extension reads TCGplayer market prices for that seller only.
// Chase Sets issues each request and admits a result only for the request it issued.
export const sellerMarketEvidenceInboundKind = "seller-market-evidence/v1";
export const sellerMarketEvidenceCurrency = "USD";
export const sellerMarketEvidenceRequestLifetimeMs = 15 * 60_000;
/** An answered or expired request is kept this long after expiry, for lost-response retries and audit. */
export const sellerMarketEvidenceRequestRetentionSeconds = 7 * 86_400;
/**
 * Evidence events are permanent, so they are recorded by the Channels worker identity
 * rather than the seller's user and account. The payload carries only a pseudonym.
 */
export const sellerMarketEvidenceEventContext: EventStoreContext = {
  tenantId: "tnt_channels_worker" as never,
  audit: { performedByUserId: "usr_channels_worker" as never, forAccountId: "acc_channels_system" as never },
};
/**
 * Every number an admitted fact can carry, bounded before anything is appended. The
 * shared contract allows any safe integer; the seller's projection stores Postgres
 * integer and numeric(12,2) columns, and one durable fact out of range would stop it.
 */
export const sellerMarketEvidenceLimits = Object.freeze({
  /** A single TCGplayer sale line; far above any real order. */
  saleQuantity: 100_000,
  /** Postgres integer. */
  providerProductId: 2_147_483_647,
  /** numeric(12,2): ten whole digits. Contract prices stop at 9999999.99. */
  amountCents: 999_999_999_999,
});
/** SKU ids only scope a request (history is never read), so a few keep the claim header small. */
export const sellerMarketEvidenceSkusPerProduct = 16;

export type SellerMarketEvidenceProduct = Readonly<{
  catalogItemId: string;
  providerProductId: number;
  skuIds: readonly number[];
  listingsOnly?: MarketListingsOnly;
}>;
export type SellerMarketEvidenceRequestInput = Readonly<{
  products: readonly SellerMarketEvidenceProduct[];
  posture: TcgplayerMarketObservationPosture;
}>;
export type SellerMarketEvidenceSubmission = Readonly<{
  inboundKind: typeof sellerMarketEvidenceInboundKind;
  requestId: string;
  /** SHA-256 of the signed-in TCGplayer seller key, computed in the extension. */
  seller: string;
  /** The extension removed the seller's own listings before numbering the other sellers. */
  ownListingsExcluded: true;
  /** Canonical batch text under the shared market observation contract. */
  batch: string;
}>;
export type ParsedSellerMarketEvidenceBatch = TcgplayerMarketObservationBatch & Readonly<{ capturedAt: string }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SELLER = /^[0-9a-f]{64}$/;
const CATALOG_ITEM = /^[A-Za-z0-9_:-]{1,128}$/;

export function isSellerMarketEvidenceSubmission(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    "inboundKind" in value &&
    value.inboundKind === sellerMarketEvidenceInboundKind
  );
}

export function assertSellerMarketEvidenceSubmission(
  value: unknown,
  maxBytes: number,
): asserts value is SellerMarketEvidenceSubmission {
  try {
    assertClosedRecord(
      value,
      ["inboundKind", "requestId", "seller", "ownListingsExcluded", "batch"],
      "market evidence",
    );
  } catch {
    invalid();
  }
  if (
    value.inboundKind !== sellerMarketEvidenceInboundKind ||
    typeof value.requestId !== "string" ||
    !UUID.test(value.requestId) ||
    typeof value.seller !== "string" ||
    !SELLER.test(value.seller) ||
    // Never admit listings that could still include the seller's own asks.
    value.ownListingsExcluded !== true ||
    typeof value.batch !== "string" ||
    value.batch.length === 0 ||
    new TextEncoder().encode(value.batch).byteLength > maxBytes
  )
    invalid();
}

export function buildSellerMarketEvidenceRequest(
  requestId: string,
  issuedAt: string,
  input: SellerMarketEvidenceRequestInput,
): TcgplayerMarketObservationRequest {
  if (input.products.length === 0) invalid();
  const ids = new Set<number>();
  for (const product of input.products) {
    if (
      !CATALOG_ITEM.test(product.catalogItemId) ||
      ids.has(product.providerProductId) ||
      !within(product.providerProductId, 1, sellerMarketEvidenceLimits.providerProductId)
    )
      invalid();
    ids.add(product.providerProductId);
  }
  const products = [...input.products]
    .sort((left, right) => left.providerProductId - right.providerProductId)
    .map((product) => ({
      productId: product.providerProductId,
      skuIds: [...product.skuIds],
      skuTargetCount: product.skuIds.length,
    }));
  try {
    return parseTcgplayerMarketObservationRequest({
      contractVersion: 1,
      requestId,
      phase: "secondary",
      issuedAt,
      products,
      posture: input.posture,
    });
  } catch {
    return invalid();
  }
}

/**
 * Parses the batch against the exact request Chase Sets issued: the same products in the
 * same order, the same endpoint policy, and endpoint times inside the request window.
 */
export function parseSellerMarketEvidenceBatch(
  submission: SellerMarketEvidenceSubmission,
  request: TcgplayerMarketObservationRequest,
  now: Date,
): ParsedSellerMarketEvidenceBatch {
  let batch: TcgplayerMarketObservationBatch;
  try {
    batch = parseTcgplayerMarketObservationBatch(submission.batch, request);
  } catch {
    return invalid();
  }
  const earliest = Date.parse(request.issuedAt) - sellerMarketEvidenceClockToleranceMs;
  const latest = now.getTime() + sellerMarketEvidenceClockToleranceMs;
  let capturedAt: number | null = null;
  for (const product of batch.products as readonly SecondaryProduct[])
    for (const endpoint of [product.sales, product.listings, product.history]) {
      for (const instant of [endpoint.requestedAt, endpoint.responseObservedAt]) {
        if (instant === null) continue;
        const at = Date.parse(instant);
        if (at < earliest || at > latest) invalid();
      }
      if (endpoint.responseObservedAt !== null)
        capturedAt = Math.max(capturedAt ?? 0, Date.parse(endpoint.responseObservedAt));
    }
  // A batch with nothing observed is not evidence of anything.
  if (capturedAt === null) invalid();
  if (!(batch.products as readonly SecondaryProduct[]).every(sellerMarketEvidenceCoverageReconciles)) invalid();
  assertSellerMarketEvidenceBounds(batch);
  return { ...batch, capturedAt: new Date(capturedAt).toISOString() };
}

/** What is remembered of a card's last read, so that the next one can be smaller. */
export type MarketReadState = Readonly<{
  /** The newest sale any read of the card has seen; null when it had none. */
  latestSaleAt: Date | null;
  /** From this time on, the next read must be a full one. */
  fullReadAfter: Date;
}>;

/**
 * Someone who is not signed in to TCGplayer sees only a card's five newest sales and is told that five
 * is all there are. This comes from the notes of a seller's own pricing tool; Chase Sets has not
 * checked it. A card with exactly five sales looks the same, and no price is better than one from a
 * part of the sales, so such a read counts as no read of the sales.
 */
const salesShownSignedOut = 5;
export function salesMayBeSignedOutView({ sales }: SecondaryProduct): boolean {
  return sales.status === "observed" && sales.coverage === "complete" && sales.returnedCount === salesShownSignedOut;
}

/**
 * Whether both reads of a card were answered. A page that failed part way leaves coverage unknown. A
 * reported total that contradicts the rows, or changed between two pages, leaves it inconsistent.
 */
export function marketProductRead({ sales, listings }: SecondaryProduct): boolean {
  return [sales, listings].every(
    (endpoint) =>
      endpoint.status === "observed" && endpoint.coverage !== "unknown" && endpoint.coverage !== "inconsistent",
  );
}

/** The products whose sales were left out for `salesMayBeSignedOutView`, as their ids. */
export function marketProductsWithFiveSales(products: readonly SecondaryProduct[]): readonly string[] {
  return products.filter(salesMayBeSignedOutView).map(({ productId }) => String(productId));
}

/**
 * What one read of a card adds, and what to remember of it. A read of only the newest page leaves out
 * sales already recorded, except those of the overlap. Its page may not reach back to the newest known
 * sale; the sales in between are then missing, so the next read is a full one. So is the read after
 * a full one that found a whole page of sales in one day. The state is null when the card was not read.
 */
export function settleMarketRead(
  product: SecondaryProduct,
  read: Readonly<{ full: boolean; known: MarketReadState | null; capturedAt: Date; now: Date }>,
): Readonly<{ product: SecondaryProduct; state: MarketReadState | null }> {
  const { full, known, capturedAt, now } = read;
  // Its asks are still good. Its sales are published as a read that is not known to be whole, which sets no price.
  if (salesMayBeSignedOutView(product))
    return { product: { ...product, sales: { ...product.sales, coverage: "unknown" } }, state: null };
  const soldAt = (sale: SecondaryProduct["sales"]["rows"][number]) => Date.parse(sale.orderDate);
  const { rows, coverage } = product.sales;
  const latestKnown = known?.latestSaleAt?.getTime() ?? null;
  const kept =
    full || latestKnown === null ? rows : rows.filter((sale) => soldAt(sale) >= latestKnown - marketSalesOverlapMs);
  const trimmed = kept.length === rows.length ? product : { ...product, sales: { ...product.sales, rows: kept } };
  if (!marketProductRead(product)) return { product: trimmed, state: null };
  // A sale dated after the read is a provider error. Remembered, it would hide every later sale.
  const times = rows
    .map(soldAt)
    .filter((at) => at <= capturedAt.getTime())
    .sort((left, right) => right - left);
  const latest = Math.max(latestKnown ?? -Infinity, times[0] ?? -Infinity);
  const pageEnd = times[sellerMarketEvidencePosture.salesPageSize - 1];
  // With a refused row none of this read's sales count (`publishedCoverage`), yet the newest is remembered below, so
  // the next read takes them all again. A read that remembers nothing, as above, needs no such thing.
  const gap =
    product.sales.rejectedRows > 0 ||
    (full
      ? pageEnd !== undefined && pageEnd > capturedAt.getTime() - marketSalesOverlapMs
      : // Only a read that ended before its page budget has seen every sale there is.
        coverage !== "complete" && (latestKnown === null || !times.some((at) => at <= latestKnown)));
  return {
    product: trimmed,
    state: {
      latestSaleAt: Number.isFinite(latest) ? new Date(latest) : null,
      fullReadAfter: gap ? now : full || !known ? new Date(now.getTime() + marketFullReadAfterMs) : known.fullReadAfter,
    },
  };
}

// Report a product check, not a price for every variant. Empty results and
// bounded samples are valid checks; a broken page or a refused row is not.
export function marketProductChecks(products: readonly SecondaryProduct[], admittedAt: Date) {
  const checks: Record<string, string> = {};
  for (const product of products) {
    const { productId, sales, listings } = product;
    if (
      salesMayBeSignedOutView(product) ||
      [sales, listings].some(
        (endpoint) =>
          endpoint.status !== "observed" ||
          endpoint.responseObservedAt === null ||
          endpoint.coverage === "unknown" ||
          endpoint.coverage === "inconsistent" ||
          endpoint.rejectedRows > 0,
      )
    )
      continue;
    // Both reads must still be fresh. Browser skew must not extend freshness.
    checks[String(productId)] = new Date(
      Math.min(admittedAt.getTime(), Date.parse(sales.responseObservedAt!), Date.parse(listings.responseObservedAt!)),
    ).toISOString();
  }
  return checks;
}

/**
 * What Pricing may take from an endpoint's rows. With a refused row, neither the number of sales nor the sellers up to a
 * price are known, and the rows that are left don't show it, so such a read sets no price.
 */
function publishedCoverage({ coverage, rejectedRows }: SecondaryProduct["sales"] | SecondaryProduct["listings"]) {
  return rejectedRows > 0 && coverage !== "inconsistent" ? "unknown" : coverage;
}

export function sellerMarketEvidencePayload(
  subject: string,
  request: TcgplayerMarketObservationRequest,
  catalogItems: Readonly<Record<string, string>>,
  batch: ParsedSellerMarketEvidenceBatch,
  listingsOnly: MarketListingsOnlyByProduct = {},
): ChannelSellerMarketEvidenceAdmittedPayload {
  return {
    requestId: request.requestId,
    subject,
    providerKey: "tcgplayer",
    currencyCode: sellerMarketEvidenceCurrency,
    issuedAt: request.issuedAt,
    capturedAt: batch.capturedAt,
    products: (batch.products as readonly SecondaryProduct[]).map((product) => {
      const catalogItemId = catalogItems[String(product.productId)];
      if (!catalogItemId) return invalid();
      return {
        catalogItemId,
        providerProductId: product.productId,
        sales: {
          status: product.sales.status,
          coverage: publishedCoverage(product.sales),
          rows: product.sales.rows.map((sale) => ({
            condition: sale.condition,
            variant: sale.variant,
            language: sale.language,
            listingType: sale.listingType,
            quantity: sale.quantity,
            unitPriceAmount: sale.purchasePrice,
            shippingAmount: sale.shippingPrice,
            soldAt: sale.orderDate,
          })),
        },
        listings: {
          status: product.listings.status,
          coverage: publishedCoverage(product.listings),
          ...listingsOnly[String(product.productId)],
          rows: product.listings.rows.map((listing) => ({
            sellerOrdinal: listing.sellerOrdinal,
            condition: listing.condition,
            printing: listing.printing,
            language: listing.language,
            deliveredAmount: centsToMoney(moneyToCents(listing.price) + moneyToCents(listing.sellerShippingPrice)),
          })),
        },
      };
    }),
  };
}

/**
 * The payloads that carry one answer, in append order. An answer too large for one event is split
 * between its products, never inside one: consumers keep the first event that names a product and
 * its request. A product that is too large by itself is left for the event store to refuse.
 */
export function splitSellerMarketEvidencePayload(
  payload: ChannelSellerMarketEvidenceAdmittedPayload,
  maxBytes: number,
): readonly ChannelSellerMarketEvidenceAdmittedPayload[] {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const available = maxBytes - bytes({ ...payload, products: [] });
  const parts: ChannelSellerMarketEvidenceAdmittedPayload["products"][number][][] = [];
  let used = Number.POSITIVE_INFINITY;
  for (const product of payload.products) {
    // Counted with the comma that separates it from the next one.
    const size = bytes(product) + 1;
    if (used + size > available) {
      parts.push([]);
      used = 0;
    }
    parts.at(-1)!.push(product);
    used += size;
  }
  return parts.map((products) => ({ ...payload, products }));
}

/** Refuses the whole batch if any number would not fit the seller's projection. */
export function assertSellerMarketEvidenceBounds(batch: TcgplayerMarketObservationBatch): void {
  const limits = sellerMarketEvidenceLimits;
  const amount = (value: number) => within(value, 0, limits.amountCents);
  for (const product of batch.products as readonly SecondaryProduct[]) {
    if (!within(product.productId, 1, limits.providerProductId)) invalid();
    for (const sale of product.sales.rows)
      if (
        !within(sale.quantity, 0, limits.saleQuantity) ||
        !amount(moneyToCents(sale.purchasePrice)) ||
        !amount(moneyToCents(sale.shippingPrice))
      )
        invalid();
    product.listings.rows.forEach((listing, index) => {
      // Ordinals number the other sellers in order of appearance, so none exceeds the row count.
      if (
        !within(listing.sellerOrdinal, 1, index + 1) ||
        !amount(moneyToCents(listing.price) + moneyToCents(listing.sellerShippingPrice))
      )
        invalid();
    });
  }
}

function within(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}
function moneyToCents(value: string): number {
  const [whole, fraction] = value.split(".");
  return Number(whole) * 100 + Number(fraction);
}
function centsToMoney(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
function invalid(): never {
  throw new ConnectorPairingError("invalid-request");
}
