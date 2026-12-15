import {
  parseTcgplayerMarketObservationBatch,
  parseTcgplayerMarketObservationRequest,
  type SecondaryProduct,
  type TcgplayerMarketObservationBatch,
  type TcgplayerMarketObservationPosture,
  type TcgplayerMarketObservationRequest,
} from "@chase-sets/tcgplayer-market-observations";
import type { ChannelSellerMarketEvidenceAdmittedPayload } from "@chase-sets/event-core/public-event-payloads";
import { assertClosedRecord } from "../../connections/domain/validation";
import { ConnectorPairingError } from "./contracts";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// A seller's paired extension reads TCGplayer market prices for that seller only.
// Chase Sets issues each request and admits a result only for the request it issued.
export const sellerMarketEvidenceInboundKind = "seller-market-evidence/v1";
export const sellerMarketEvidenceCurrency = "USD";
/** Clock skew allowed between the seller's browser and the database. */
export const sellerMarketEvidenceClockToleranceMs = 120_000;
export const sellerMarketEvidenceRequestLifetimeMs = 15 * 60_000;

export type SellerMarketEvidenceProduct = Readonly<{
  catalogItemId: string;
  providerProductId: number;
  skuIds: readonly number[];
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
    if (!CATALOG_ITEM.test(product.catalogItemId) || ids.has(product.providerProductId)) invalid();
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
  return { ...batch, capturedAt: new Date(capturedAt).toISOString() };
}

export function sellerMarketEvidencePayload(
  scope: Readonly<{ accountId: string; connectionId: string }>,
  request: TcgplayerMarketObservationRequest,
  catalogItems: Readonly<Record<string, string>>,
  batch: ParsedSellerMarketEvidenceBatch,
): ChannelSellerMarketEvidenceAdmittedPayload {
  return {
    requestId: request.requestId,
    accountId: scope.accountId,
    connectionId: scope.connectionId,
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
          coverage: product.sales.coverage,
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
          coverage: product.listings.coverage,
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
