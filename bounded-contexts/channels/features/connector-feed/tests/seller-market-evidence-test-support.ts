import {
  canonicalizeTcgplayerMarketObservationBatch,
  type TcgplayerMarketObservationBatch,
  type TcgplayerMarketObservationPosture,
  type TcgplayerMarketObservationRequest,
} from "@chase-sets/tcgplayer-market-observations";
import { sellerMarketEvidenceInboundKind, type SellerMarketEvidenceSubmission } from "../domain/seller-market-evidence";

export const evidencePosture: TcgplayerMarketObservationPosture = {
  salesOffset: 0,
  salesLimit: 25,
  salesPageSize: 25,
  salesPageBudget: 1,
  salesConditions: [],
  salesLanguages: [],
  salesVariants: [],
  salesListingType: "All",
  listingsVerifiedOnly: false,
  listingsPageSize: 50,
  listingsPageBudget: 1,
  listingsDeliveredCeiling: "1000.00",
  historyRange: "annual",
  timeoutMs: 10_000,
};
export const evidenceProducts = [
  { catalogItemId: "cat_evidence_b", providerProductId: 202, skuIds: [2021] },
  { catalogItemId: "cat_evidence_a", providerProductId: 101, skuIds: [1011, 1012] },
] as const;
export const sellerDigest = "a".repeat(64);
export const otherSellerDigest = "b".repeat(64);

type BatchOptions = Readonly<{
  requestedAt?: string;
  observedAt?: string;
  productIds?: readonly number[];
  posture?: TcgplayerMarketObservationPosture;
  unitPrice?: string;
  saleQuantity?: number;
  listingPrice?: string;
  listingShipping?: string;
}>;

/** A canonical secondary batch answering every product in the request. */
export function evidenceBatch(request: TcgplayerMarketObservationRequest, options: BatchOptions = {}): string {
  const requestedAt = options.requestedAt ?? request.issuedAt;
  const observedAt = options.observedAt ?? new Date(Date.parse(requestedAt) + 1_000).toISOString();
  const batch = {
    contractVersion: 1,
    requestId: request.requestId,
    phase: "secondary",
    posture: options.posture ?? request.posture,
    products: (options.productIds ?? request.products.map((product) => product.productId)).map((productId) => ({
      productId,
      sales: {
        status: "observed",
        httpStatusClass: "none",
        credentialsMode: "include",
        requestedAt,
        responseObservedAt: observedAt,
        rejectedRows: 0,
        rows: [
          {
            condition: "Near Mint",
            variant: "Normal",
            language: "English",
            listingType: "ListingWithoutPhotos",
            quantity: options.saleQuantity ?? 1,
            purchasePrice: options.unitPrice ?? "4.25",
            shippingPrice: "0.99",
            orderDate: "2026-10-06T18:30:00.000Z",
          },
        ],
        coverage: "complete",
        pagesFetched: 1,
        returnedCount: 1,
        firstReportedTotal: 1,
        lastReportedTotal: 1,
        firstResultCount: 1,
        lastResultCount: 1,
        lastNextPage: "",
      },
      listings: {
        status: "observed",
        httpStatusClass: "none",
        credentialsMode: "include",
        requestedAt,
        responseObservedAt: observedAt,
        rejectedRows: 0,
        rows: [
          {
            sellerOrdinal: 1,
            condition: "Near Mint",
            printing: "Normal",
            language: "English",
            price: options.listingPrice ?? "4.50",
            sellerShippingPrice: options.listingShipping ?? "1.25",
          },
          {
            sellerOrdinal: 2,
            condition: "Near Mint",
            printing: "Normal",
            language: "English",
            price: "4.75",
            sellerShippingPrice: "0.00",
          },
        ],
        coverage: "complete",
        pagesFetched: 1,
        returnedCount: 2,
        reportedTotal: 2,
      },
      history: {
        status: "not-requested",
        httpStatusClass: "none",
        credentialsMode: null,
        requestedAt: null,
        responseObservedAt: null,
        rejectedRows: 0,
        rows: [],
        coverage: "unknown",
        resultCount: 0,
        bucketCount: 0,
      },
    })),
  } as unknown as TcgplayerMarketObservationBatch;
  return canonicalizeTcgplayerMarketObservationBatch(batch);
}

export function evidenceSubmission(
  request: TcgplayerMarketObservationRequest,
  overrides: Readonly<{ seller?: string; batch?: string; requestId?: string }> = {},
): SellerMarketEvidenceSubmission {
  return {
    inboundKind: sellerMarketEvidenceInboundKind,
    requestId: overrides.requestId ?? request.requestId,
    seller: overrides.seller ?? sellerDigest,
    ownListingsExcluded: true,
    batch: overrides.batch ?? evidenceBatch(request),
  };
}
