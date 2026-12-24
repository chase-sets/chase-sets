import { hc } from "hono/client";
import { honoClientResource } from "@chase-sets/http/hono-client";
import { attachResponseMetadata, type ListResponse } from "@chase-sets/http/responses";
import type { buildMarketplaceApi } from "./api";
import type { BuyerOfferPolicyRequest } from "./features/offer-policy/domain/contracts";
import type { serializeBuyerOfferPolicy } from "./features/offer-policy/api/runtime";
export type { MarketplaceMutationRecoveryResult } from "./features/mutation-recovery/domain/contracts";
import {
  recoverMarketplaceCommand,
  MarketplaceCommandRecoveryError,
  marketplaceRequestHash,
} from "./features/mutation-recovery/api/client";
import {
  marketplaceAttemptIdSchema,
  marketplaceListingCanonicalRequest,
  marketplaceOfferCanonicalRequest,
  marketplaceMutationRecoveryResultSchema,
  type MarketplaceMutationRecoveryResult,
  type MarketplaceListingMutationKind,
} from "./features/mutation-recovery/domain/contracts";
import type { MarketplaceMutationKind } from "./features/mutation-recovery/domain/contracts";
export { MarketplaceCommandRecoveryError } from "./features/mutation-recovery/api/client";
export type BuyerOfferPolicySnapshot = ReturnType<typeof serializeBuyerOfferPolicy>;
export type { BuyerOfferPolicyRequest, BuyerOfferPolicyTerms } from "./features/offer-policy/domain/contracts";

export { evidenceCoverageCodeLocaleKey } from "./features/listings/domain/evidence-coverage";
export type {
  EvidenceCoverageCode,
  EvidenceCoverageResult,
  EvidenceSlotCoverage,
} from "./features/listings/domain/evidence-coverage";

export type {
  MarketplaceBulkListingPriceUpdateInput,
  MarketplaceBulkListingPriceUpdateOutcome,
  MarketplaceItemListing,
  MarketplaceListingBatchFamily,
  MarketplaceListingBatchItem,
  MarketplaceListingBatchOutcome,
  MarketplaceListingBatchResult,
  MarketplaceListingDetail,
  MarketplaceListingEvidenceReadiness,
  MarketplaceListingFeeLockReportEntry,
  MarketplaceListingFeeHistoryEntry,
  MarketplaceListingInventoryItemOption,
  MarketplaceAnonymousListingDraftIntent,
  MarketplaceAnonymousListingDraftInput,
  MarketplaceCreateListingInput,
  MarketplaceListingAttemptInput,
  MarketplaceListingListItem,
  MarketplaceSellerListingAvailability,
  MarketplaceSellerOrderCapacity,
  MarketplaceSellerListingStatusCounts,
  MarketplaceListingTermsPreview,
  MarketplaceUpdateListingPriceInput,
  MarketplacePublicStandardTermsPreview,
  MarketplaceMarketSummary,
  MarketplaceListingEvidenceCoverage,
} from "./features/listings/api/contracts";
import { ambiguousListingRecovery } from "./features/listings/api/contracts";
export type {
  MarketplaceReportSubmissionSnapshot,
  MarketplaceReviewReportSubmissionSnapshot,
  ReportListingRequest,
  ReportReviewRequest,
} from "./features/reports/api/contracts";
export type {
  OfferMatchDetail,
  OfferMatchListItem,
  MarketplaceOffer,
  PublicOfferDetail,
  SubmittedOfferDetail,
  SubmittedOfferLifecycleAction,
  SubmittedOfferLifecycleOutcome,
  SubmittedOfferListItem,
  SubmittedOfferStatus,
  SubmittedOfferStatusCounts,
  SubmittedOfferStatusFilter,
} from "./features/offers/api/contracts";

import type {
  MarketplaceBulkListingPriceUpdateInput,
  ListingRecovery,
  ListingRecoveryPreparation,
  ListingRecoveryPreparationResult,
  ListingRecoveryReference,
  MarketplaceBulkListingPriceUpdateOutcome,
  MarketplaceItemListing,
  MarketplaceListingBatchResult,
  MarketplaceListingDetail,
  MarketplaceListingEvidenceReadiness,
  MarketplaceListingFeeLockReportEntry,
  MarketplaceListingFeeHistoryEntry,
  MarketplaceListingInventoryItemOption,
  MarketplaceAnonymousListingDraftIntent,
  MarketplaceAnonymousListingDraftInput,
  MarketplaceCreateListingInput,
  MarketplaceListingAttemptInput,
  MarketplaceListingListItem,
  MarketplaceSellerListingAvailability,
  MarketplaceSellerOrderCapacity,
  MarketplaceSellerListingStatusCounts,
  MarketplaceListingTermsPreview,
  MarketplaceUpdateListingPriceInput,
  MarketplacePublicStandardTermsPreview,
  MarketplaceMarketSummary,
  MarketplaceListingEvidenceCoverage,
} from "./features/listings/api/contracts";
import type {
  MarketplaceReportSubmissionSnapshot,
  MarketplaceReviewReportSubmissionSnapshot,
  ReportListingRequest,
  ReportReviewRequest,
} from "./features/reports/api/contracts";
import type {
  OfferMatchDetail,
  OfferMatchListItem,
  PublicOfferDetail,
  SubmittedOfferDetail,
  SubmittedOfferLifecycleAction,
  SubmittedOfferLifecycleOutcome,
  SubmittedOfferListItem,
  SubmittedOfferStatus,
  SubmittedOfferStatusCounts,
  SubmittedOfferStatusFilter,
} from "./features/offers/api/contracts";

type MarketplaceApiApp = ReturnType<typeof buildMarketplaceApi>;

const DEFAULT_BASE_URL = "/api/marketplace";

export class MarketplaceApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(marketplaceApiErrorMessage(status, body));
  }
}

function isDefiniteMarketplaceCommandResponse(error: unknown): boolean {
  if (!(error instanceof MarketplaceApiError) || error.status >= 500) return false;
  const body = error.body;
  return !(
    body &&
    typeof body === "object" &&
    "error" in body &&
    body.error &&
    typeof body.error === "object" &&
    "code" in body.error &&
    body.error.code === "history_incomplete"
  );
}

export interface MarketplaceApiClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  headers?: HeadersInit | (() => HeadersInit);
  credentials?: RequestCredentials;
}

function resolveHeaders(headers?: HeadersInit | (() => HeadersInit)) {
  return typeof headers === "function" ? headers() : headers;
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) {
    return {};
  }
  return Object.fromEntries(new Headers(headers).entries());
}

function queryFromString(query: string) {
  const params = new URLSearchParams(query);
  return Object.fromEntries(params.entries());
}

async function listingRequest(
  kind: MarketplaceListingMutationKind,
  body: Record<string, unknown> & MarketplaceListingAttemptInput,
) {
  marketplaceAttemptIdSchema.parse(body.idempotencyKey);
  const { listingId: _listingId, ...wire } = body;
  const snapshot =
    typeof body.inventorySnapshot === "string" ? JSON.parse(body.inventorySnapshot) : body.inventorySnapshot;
  const request =
    kind === "listing.create" && !body.inventoryItemId && snapshot && typeof snapshot === "object"
      ? { ...body, inventoryItemId: (snapshot as Record<string, unknown>).inventoryItemId }
      : body;
  return {
    ...wire,
    requestHash: body.requestHash ?? (await marketplaceRequestHash(marketplaceListingCanonicalRequest(kind, request))),
  };
}

function marketplaceApiErrorMessage(status: number, body: unknown) {
  if (!body || typeof body !== "object" || !("error" in body)) {
    return `API error ${status}`;
  }

  const error = (body as { error?: unknown }).error;
  if (!error || typeof error !== "object") {
    return String(error ?? `API error ${status}`);
  }

  const message = (error as { message?: unknown }).message;
  if (typeof message === "string" && message.trim()) {
    return message;
  }

  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.trim()) {
    return code;
  }

  return `API error ${status}`;
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    throw new MarketplaceApiError(response.status, errorBody);
  }

  return attachResponseMetadata(await response.json(), response) as T;
}

function joinApiPath(baseUrl: string, path: string) {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export function createMarketplaceApiClient({
  baseUrl = DEFAULT_BASE_URL,
  fetch = globalThis.fetch,
  headers: initialHeaders,
  credentials = "include",
}: MarketplaceApiClientOptions = {}) {
  const configuredFetch: typeof globalThis.fetch = (input, init = {}) =>
    fetch(input, {
      ...init,
      credentials: init.credentials ?? credentials,
    });
  const client = honoClientResource(
    hc<MarketplaceApiApp>(baseUrl, {
      fetch: configuredFetch,
    }),
  );
  const headers = resolveHeaders(initialHeaders);
  const recoveredAcceptances = new Map<string, MarketplaceMutationRecoveryResult>();
  const lookupAttempt = async (attemptId: string, kind: MarketplaceMutationKind, target: string, requestHash: string) =>
    parseJsonResponse(
      await configuredFetch(
        joinApiPath(
          baseUrl,
          `/mutation-attempts/${encodeURIComponent(attemptId)}?${new URLSearchParams({ kind, target, requestHash })}`,
        ),
        { headers },
      ),
    );

  const recoverListingBatch = async ({
    batchId,
    mutationKind,
    bulk,
  }: ListingRecoveryReference): Promise<ListingRecovery> =>
    parseJsonResponse(
      await configuredFetch(
        joinApiPath(
          baseUrl,
          `/account/listings/batch/${encodeURIComponent(batchId)}?${new URLSearchParams({ family: mutationKind, bulk: String(bulk) })}`,
        ),
        { headers },
      ),
    );

  return {
    async prepareListingBatch(input: ListingRecoveryPreparation): Promise<ListingRecoveryPreparationResult> {
      const preparationHeaders = new Headers(headers);
      preparationHeaders.set("Content-Type", "application/json");
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/account/listings/batch/prepare"), {
          method: "POST",
          headers: preparationHeaders,
          body: JSON.stringify(input),
        }),
      );
    },
    recoverListingBatch,
    async recoverInterruptedListingSend(reference: ListingRecoveryReference | null, error: unknown) {
      if (!reference || isDefiniteMarketplaceCommandResponse(error)) return null;
      return recoverListingBatch(reference).catch(() => ambiguousListingRecovery);
    },
    async retryListingBatch(
      reference: ListingRecoveryReference,
    ): Promise<{ recovery: ListingRecovery; sent: ListingRecovery["items"] }> {
      try {
        return await parseJsonResponse(
          await configuredFetch(joinApiPath(baseUrl, "/account/listings/batch/retry"), {
            method: "POST",
            headers: { "content-type": "application/json", ...headersToRecord(headers) },
            body: JSON.stringify(reference),
          }),
        );
      } catch (error) {
        if (!isDefiniteMarketplaceCommandResponse(error)) throw error;
        const recovery = await recoverListingBatch(reference).catch(() => ambiguousListingRecovery);
        // A transport rejection does not change the recovered outcome of any target.
        return {
          recovery,
          sent: recovery.retryTargetIds.map((targetId) => ({ targetId, outcome: "error" })),
        };
      }
    },
    async listBuyerOfferPolicies(
      offerIds: readonly string[] = [],
    ): Promise<{ items: BuyerOfferPolicySnapshot[]; nextCursor: string | null }> {
      const query = new URLSearchParams();
      for (const offerId of offerIds) query.append("offerId", offerId);
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, `/account/offer-policies?${query}`), { headers }),
      );
    },
    async getBuyerOfferPolicy(policyId: string): Promise<BuyerOfferPolicySnapshot> {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, `/account/offer-policies/${encodeURIComponent(policyId)}`), {
          headers,
        }),
      );
    },
    async commandBuyerOfferPolicy(
      policyId: string,
      command: BuyerOfferPolicyRequest,
    ): Promise<BuyerOfferPolicySnapshot> {
      const { attemptId, ...request } = command;
      const result = await recoverMarketplaceCommand<BuyerOfferPolicySnapshot>({
        attemptId,
        mutationKind: "offer-policy.command",
        target: policyId,
        request,
        isCommandResponse: isDefiniteMarketplaceCommandResponse,
        lookup: (requestHash) => lookupAttempt(attemptId, "offer-policy.command", policyId, requestHash),
        resolveReceipt: async (receipt) => {
          const snapshot = await parseJsonResponse<BuyerOfferPolicySnapshot>(
            await configuredFetch(joinApiPath(baseUrl, `/account/offer-policies/${encodeURIComponent(policyId)}`), {
              headers,
            }),
          );
          if (snapshot.version !== receipt.version) throw new MarketplaceCommandRecoveryError("ambiguous");
          return snapshot;
        },
        send: async () =>
          parseJsonResponse<BuyerOfferPolicySnapshot>(
            await configuredFetch(
              joinApiPath(baseUrl, `/account/offer-policies/${encodeURIComponent(policyId)}/commands`),
              {
                method: "POST",
                headers: { ...headersToRecord(headers), "content-type": "application/json" },
                body: JSON.stringify(command),
              },
            ),
          ),
      });
      if (!("policyId" in result)) throw new MarketplaceCommandRecoveryError("ambiguous");
      return result;
    },
    async getMarketSummary(productId: string): Promise<MarketplaceMarketSummary> {
      return parseJsonResponse(
        await client["products"][":productId"]["market-summary"].$get({
          param: { productId },
          header: headers,
        }),
      );
    },
    async listItemListings(productId: string): Promise<ListResponse<MarketplaceItemListing>> {
      return parseJsonResponse(
        await client["products"][":productId"].listings.$get({
          param: { productId },
          header: headers,
        }),
      );
    },
    async previewPublicStandardListingTerms(
      body: Record<string, unknown>,
      options: Readonly<{ signal?: AbortSignal }> = {},
    ): Promise<MarketplacePublicStandardTermsPreview> {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/terms/public-standard/listing-preview"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(body),
          signal: options.signal,
        }),
      );
    },
    async createAnonymousListingDraftIntent(
      anonymousOwnerId: string,
      body: MarketplaceAnonymousListingDraftInput,
      options: Readonly<{ signal?: AbortSignal }> = {},
    ): Promise<MarketplaceAnonymousListingDraftIntent> {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/guest/listing-draft-intents"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
            "x-marketplace-anonymous-listing-draft-id": anonymousOwnerId,
          },
          body: JSON.stringify(body),
          signal: options.signal,
        }),
      );
    },
    lookupMutationAttempt: lookupAttempt,
    async reportListing(
      listingId: string,
      anonymousReporterId: string | null,
      body: ReportListingRequest,
    ): Promise<MarketplaceReportSubmissionSnapshot> {
      return parseJsonResponse(
        await client.listings[":id"].report.$post({
          param: { id: listingId },
          json: body,
          header: {
            ...headersToRecord(headers),
            ...(anonymousReporterId ? { "x-marketplace-anonymous-report-id": anonymousReporterId } : {}),
          },
        }),
      );
    },
    async reportReview(
      reviewId: string,
      body: ReportReviewRequest,
    ): Promise<MarketplaceReviewReportSubmissionSnapshot> {
      return parseJsonResponse(
        await client.reviews[":id"].report.$post({
          param: { id: reviewId },
          json: body,
          header: headers,
        }),
      );
    },
    async listSellerListings(query = ""): Promise<
      ListResponse<MarketplaceListingListItem> & {
        limit: number;
        offset: number;
        statusCounts: MarketplaceSellerListingStatusCounts;
      }
    > {
      return parseJsonResponse(
        await client.account.listings.$get({
          query: queryFromString(query),
          header: headers,
        }),
      );
    },
    async listSellerListingInventory(query = ""): Promise<ListResponse<MarketplaceListingInventoryItemOption>> {
      return parseJsonResponse(
        await client.account["listing-inventory"].$get({
          query: queryFromString(query),
          header: headers,
        }),
      );
    },
    async hasSellerSupplyLocationNamed(name: string): Promise<boolean> {
      const response = await client.account["supply-locations"].exists.$get({
        query: { name },
        header: headers,
      });
      const body = await parseJsonResponse<{ exists: boolean }>(response);
      return body.exists;
    },
    async getSellerListingAvailability(): Promise<MarketplaceSellerListingAvailability> {
      return parseJsonResponse(
        await client.account["listing-availability"].$get({
          header: headers,
        }),
      );
    },
    async disableSellerListingAvailability(body: Record<string, unknown> & MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account["listing-availability"].disable.$post({
          json: await listingRequest("seller.availability", { ...body, status: "unavailable" }),
          header: headers,
        }),
      );
    },
    async enableSellerListingAvailability(body: MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account["listing-availability"].enable.$post({
          json: await listingRequest("seller.availability", { ...body, status: "available" }),
          header: headers,
        }),
      );
    },
    async scheduleSellerAwayWindow(body: Record<string, unknown> & MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account["listing-availability"]["away-window"].$post({
          json: await listingRequest("seller.away", { ...body, action: "schedule" }),
          header: headers,
        }),
      );
    },
    async cancelScheduledAwayWindow(body: MarketplaceListingAttemptInput) {
      const attempt = await listingRequest("seller.away", { ...body, action: "cancel" });
      return parseJsonResponse(
        await client.account["listing-availability"]["away-window"].$delete({
          header: {
            ...headersToRecord(headers),
            "Idempotency-Key": attempt.idempotencyKey,
            "Chase-Sets-Request-Hash": attempt.requestHash,
          },
        }),
      );
    },
    async getSellerOrderCapacity(): Promise<MarketplaceSellerOrderCapacity> {
      return parseJsonResponse(
        await client.account["order-capacity"].$get({
          header: headers,
        }),
      );
    },
    async setSellerOrderCapacity(maxOpenOrders: number, body: MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account["order-capacity"].$post({
          json: await listingRequest("seller.order-capacity", { ...body, maxOpenOrders }),
          header: headers,
        }),
      );
    },
    async clearSellerOrderCapacity(body: MarketplaceListingAttemptInput) {
      const attempt = await listingRequest("seller.order-capacity", { ...body, maxOpenOrders: null });
      return parseJsonResponse(
        await client.account["order-capacity"].$delete({
          header: {
            ...headersToRecord(headers),
            "Idempotency-Key": attempt.idempotencyKey,
            "Chase-Sets-Request-Hash": attempt.requestHash,
          },
        }),
      );
    },
    async claimAnonymousListingDraftIntent(
      anonymousOwnerId: string,
      intentId: string,
    ): Promise<MarketplaceAnonymousListingDraftIntent> {
      return parseJsonResponse(
        await configuredFetch(
          joinApiPath(baseUrl, `/account/listing-draft-intents/${encodeURIComponent(intentId)}/claim`),
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...headersToRecord(headers),
              "x-marketplace-anonymous-listing-draft-id": anonymousOwnerId,
            },
            body: JSON.stringify({}),
          },
        ),
      );
    },
    async getSellerListing(id: string): Promise<MarketplaceListingDetail> {
      return parseJsonResponse(
        await client.account.listings[":id"].$get({
          param: { id },
          header: headers,
        }),
      );
    },
    async getSellerListingEvidenceCoverage(id: string, now?: string): Promise<MarketplaceListingEvidenceCoverage> {
      const query = now ? `?now=${encodeURIComponent(now)}` : "";
      return parseJsonResponse(
        await configuredFetch(
          joinApiPath(baseUrl, `/account/listings/${encodeURIComponent(id)}/evidence-coverage${query}`),
          { headers },
        ),
      );
    },
    async getSellerListingFeeHistory(
      id: string,
    ): Promise<{ items: MarketplaceListingFeeHistoryEntry[]; total: number; count: number }> {
      return parseJsonResponse(
        await client.account.listings[":id"]["fee-history"].$get({
          param: { id },
          header: headers,
        }),
      );
    },
    async listSellerListingFeeLockReport(query = ""): Promise<ListResponse<MarketplaceListingFeeLockReportEntry>> {
      return parseJsonResponse(
        await client.account.listings["fee-lock-report"].$get({
          query: queryFromString(query),
          header: headers,
        }),
      );
    },
    async createListing(body: MarketplaceCreateListingInput, options: Readonly<{ signal?: AbortSignal }> = {}) {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/account/listings"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(await listingRequest("listing.create", { ...body })),
          signal: options.signal,
        }),
      );
    },
    async createListingWithPhotos(formData: FormData) {
      const attempt = await listingRequest("listing.create", {
        ...Object.fromEntries(formData),
        idempotencyKey: String(formData.get("idempotencyKey") ?? ""),
        requestHash: formData.get("requestHash") ? String(formData.get("requestHash")) : undefined,
        quantityCap: formData.get("quantityCap") ? Number(formData.get("quantityCap")) : null,
        purchaseLimits: Object.fromEntries(
          ["maxUnitsPerOrder", "maxUnitsPerDay", "maxUnitsPerCustomerAccount"].map((key) => [
            key,
            formData.get(key) ? Number(formData.get(key)) : null,
          ]),
        ),
      });
      formData.set("requestHash", attempt.requestHash);
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/account/listings"), {
          method: "POST",
          headers,
          body: formData,
        }),
      );
    },
    async addListingPhotos(id: string, formData: FormData) {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, `/account/listings/${encodeURIComponent(id)}/photos`), {
          method: "POST",
          headers,
          body: formData,
        }),
      );
    },
    async updateListingPhotoClassification(id: string, photoId: string, body: Record<string, unknown>) {
      return parseJsonResponse(
        await configuredFetch(
          joinApiPath(
            baseUrl,
            `/account/listings/${encodeURIComponent(id)}/photos/${encodeURIComponent(photoId)}/classify`,
          ),
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...headersToRecord(headers),
            },
            body: JSON.stringify(body),
          },
        ),
      );
    },
    async replaceListingPhoto(id: string, photoId: string, formData: FormData) {
      return parseJsonResponse(
        await configuredFetch(
          joinApiPath(
            baseUrl,
            `/account/listings/${encodeURIComponent(id)}/photos/${encodeURIComponent(photoId)}/replace`,
          ),
          {
            method: "POST",
            headers,
            body: formData,
          },
        ),
      );
    },
    async removeListingPhoto(id: string, photoId: string) {
      return parseJsonResponse(
        await configuredFetch(
          joinApiPath(baseUrl, `/account/listings/${encodeURIComponent(id)}/photos/${encodeURIComponent(photoId)}`),
          { method: "DELETE", headers },
        ),
      );
    },
    async reorderListingPhotos(id: string, orderedPhotoIds: readonly string[]) {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, `/account/listings/${encodeURIComponent(id)}/photos/reorder`), {
          method: "POST",
          headers: { "content-type": "application/json", ...headersToRecord(headers) },
          body: JSON.stringify({ orderedPhotoIds }),
        }),
      );
    },
    async previewListingTerms(
      body: Record<string, unknown>,
      options: Readonly<{ signal?: AbortSignal }> = {},
    ): Promise<MarketplaceListingTermsPreview> {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/account/listings/preview"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(body),
          signal: options.signal,
        }),
      );
    },
    async previewListingEvidenceReadiness(
      body: Record<string, unknown>,
      options: Readonly<{ signal?: AbortSignal }> = {},
    ): Promise<MarketplaceListingEvidenceReadiness> {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/account/listings/evidence-readiness/preview"), {
          method: "POST",
          headers: { "content-type": "application/json", ...headersToRecord(headers) },
          body: JSON.stringify(body),
          signal: options.signal,
        }),
      );
    },
    async updateListingPrice(
      id: string,
      body: MarketplaceUpdateListingPriceInput,
      options: Readonly<{ signal?: AbortSignal }> = {},
    ) {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, `/account/listings/${encodeURIComponent(id)}/price`), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(await listingRequest("listing.update-price", { ...body, listingId: id })),
          signal: options.signal,
        }),
      );
    },
    /** A caller that retries (e.g. a Pricing job) passes its stable `batchId` so the retry reads the same vector. */
    async applyBulkListingPriceUpdates(
      body: Readonly<{ batchId: string; updates: readonly MarketplaceBulkListingPriceUpdateInput[] }>,
      options: Readonly<{ signal?: AbortSignal }> = {},
    ): Promise<ListResponse<MarketplaceBulkListingPriceUpdateOutcome>> {
      const { batchId } = body;
      marketplaceAttemptIdSchema.parse(batchId);
      const updates = await Promise.all(
        body.updates.map(async (update) => ({
          ...update,
          requestHash:
            update.requestHash ??
            (await marketplaceRequestHash(marketplaceListingCanonicalRequest("listing.update-price", { ...update }))),
        })),
      );
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/account/listings/prices/bulk"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
            "Idempotency-Key": batchId,
          },
          body: JSON.stringify({ updates }),
          signal: options.signal,
        }),
      );
    },
    /** One bulk pause or withdraw: one batch id, one target attempt per Listing, and the terminal vector back. */
    async applyListingBatch(
      body: Readonly<{ batchId: string; family: "listing.pause" | "listing.withdraw"; listingIds: readonly string[] }>,
    ): Promise<MarketplaceListingBatchResult> {
      return parseJsonResponse(
        await configuredFetch(joinApiPath(baseUrl, "/account/listings/batch"), {
          method: "POST",
          headers: { "content-type": "application/json", ...headersToRecord(headers) },
          body: JSON.stringify(body),
        }),
      );
    },
    async updateListingQuantityCap(id: string, body: Record<string, unknown> & MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account.listings[":id"]["quantity-cap"].$post({
          param: { id },
          json: await listingRequest("listing.update-quantity", { ...body, listingId: id }),
          header: headers,
        }),
      );
    },
    async updateListingPurchaseLimits(id: string, body: Record<string, unknown> & MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account.listings[":id"]["purchase-limits"].$post({
          param: { id },
          json: await listingRequest("listing.update-purchase-limits", { ...body, listingId: id }),
          header: headers,
        }),
      );
    },
    async setListingCertificationNumber(
      id: string,
      body: MarketplaceListingAttemptInput & { certificationNumber: string },
    ) {
      return parseJsonResponse(
        await client.account.listings[":id"]["certification-number"].$post({
          param: { id },
          json: await listingRequest("listing.set-certification-number", { ...body, listingId: id }),
          header: headers,
        }),
      );
    },
    async publishListing(id: string, body: Record<string, unknown> & MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account.listings[":id"].publish.$post({
          param: { id },
          json: await listingRequest("listing.publish", { ...body, listingId: id }),
          header: headers,
        }),
      );
    },
    async pauseListing(id: string, body: MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account.listings[":id"].pause.$post({
          param: { id },
          json: await listingRequest("listing.pause", { ...body, listingId: id }),
          header: headers,
        }),
      );
    },
    async withdrawListing(id: string, body: MarketplaceListingAttemptInput) {
      return parseJsonResponse(
        await client.account.listings[":id"].withdraw.$post({
          param: { id },
          json: await listingRequest("listing.withdraw", { ...body, listingId: id }),
          header: headers,
        }),
      );
    },
    async listSubmittedOffers(
      query = "",
    ): Promise<ListResponse<SubmittedOfferListItem> & { statusCounts?: SubmittedOfferStatusCounts }> {
      return parseJsonResponse(
        await client.account.offers.submitted.$get({
          query: queryFromString(query),
          header: headers,
        }),
      );
    },
    async getSubmittedOffer(id: string): Promise<SubmittedOfferDetail> {
      return parseJsonResponse(
        await client.account.offers.submitted[":id"].$get({
          param: { id },
          header: headers,
        }),
      );
    },
    async createSubmittedOffer(body: Record<string, unknown> & { attemptId: string }): Promise<unknown> {
      return recoverMarketplaceCommand({
        attemptId: body.attemptId,
        mutationKind: "offer.submit",
        target: String(body.productId),
        request: body,
        isCommandResponse: isDefiniteMarketplaceCommandResponse,
        lookup: (requestHash) => lookupAttempt(body.attemptId, "offer.submit", String(body.productId), requestHash),
        send: async () =>
          parseJsonResponse(
            await client.account.offers.submitted.$post({
              json: body,
              header: headers,
            }),
          ),
      });
    },
    async updateSubmittedOfferPrice(id: string, body: Record<string, unknown> & { attemptId: string }) {
      return recoverMarketplaceCommand({
        attemptId: body.attemptId,
        mutationKind: "offer.update-price",
        target: id,
        request: { ...body, offerId: id },
        isCommandResponse: isDefiniteMarketplaceCommandResponse,
        lookup: (requestHash) => lookupAttempt(body.attemptId, "offer.update-price", id, requestHash),
        send: async () =>
          parseJsonResponse(
            await client.account.offers.submitted[":id"].price.$patch({
              param: { id },
              json: body,
              header: headers,
            }),
          ),
      });
    },
    async changeSubmittedOfferLifecycle(
      id: string,
      action: SubmittedOfferLifecycleAction,
    ): Promise<{ id: string; version: number; status: string; outcome: "changed" | "unchanged" }> {
      return parseJsonResponse(
        await client.account.offers.submitted[":id"][action].$post({
          param: { id },
          json: {},
          header: headers,
        }),
      );
    },
    async bulkChangeSubmittedOfferLifecycle(
      action: SubmittedOfferLifecycleAction,
      offerIds: readonly string[],
    ): Promise<ListResponse<SubmittedOfferLifecycleOutcome>> {
      return parseJsonResponse(
        await client.account.offers.submitted.bulk.$post({
          json: { action, offerIds },
          header: headers,
        }),
      );
    },
    async listOfferMatches(query = ""): Promise<ListResponse<OfferMatchListItem>> {
      return parseJsonResponse(
        await client.account.offers.matches.$get({
          query: queryFromString(query),
          header: headers,
        }),
      );
    },
    async getOfferMatch(id: string): Promise<OfferMatchDetail> {
      return parseJsonResponse(
        await client.account.offers.matches[":id"].$get({
          param: { id },
          header: headers,
        }),
      );
    },
    async getPublicOffer(id: string): Promise<PublicOfferDetail> {
      return parseJsonResponse(
        await client.account.offers.public[":id"].$get({
          param: { id },
          header: headers,
        }),
      );
    },
    async previewOfferAcceptanceTerms(id: string, listingId: string): Promise<MarketplaceListingTermsPreview> {
      return parseJsonResponse(
        await client.account.offers.matches[":id"]["terms-preview"].$get({
          param: { id },
          query: { listingId },
          header: headers,
        }),
      );
    },
    async getOfferAcceptanceAttempt(
      id: string,
      body: Record<string, unknown> & { sourceActionKey: string },
    ): Promise<MarketplaceMutationRecoveryResult> {
      const requestHash = await marketplaceRequestHash(
        marketplaceOfferCanonicalRequest("offer.accept", { ...body, offerId: id }),
      );
      const recovered = recoveredAcceptances.get(body.sourceActionKey);
      if (recovered?.target.id === id && recovered.canonicalRequestHash === requestHash) return recovered;
      const observed = await lookupAttempt(body.sourceActionKey, "offer.accept", id, requestHash);
      marketplaceMutationRecoveryResultSchema.parse(observed);
      return observed as MarketplaceMutationRecoveryResult;
    },
    async acceptOfferMatch(id: string, body: Record<string, unknown> & { sourceActionKey: string }) {
      return recoverMarketplaceCommand({
        attemptId: body.sourceActionKey,
        mutationKind: "offer.accept",
        onRecovered: (_recovery, observed) => {
          recoveredAcceptances.set(body.sourceActionKey, observed as MarketplaceMutationRecoveryResult);
        },
        target: id,
        request: { ...body, offerId: id },
        isCommandResponse: isDefiniteMarketplaceCommandResponse,
        lookup: (requestHash) => lookupAttempt(body.sourceActionKey, "offer.accept", id, requestHash),
        send: async () =>
          parseJsonResponse(
            await client.account.offers.matches[":id"].accept.$post({
              param: { id },
              json: body,
              header: headers,
            }),
          ),
      });
    },
    async declineOfferMatch(id: string, body: { attemptId: string }) {
      return recoverMarketplaceCommand({
        attemptId: body.attemptId,
        mutationKind: "offer.decline",
        target: id,
        request: { offerId: id },
        isCommandResponse: isDefiniteMarketplaceCommandResponse,
        lookup: (requestHash) => lookupAttempt(body.attemptId, "offer.decline", id, requestHash),
        send: async () =>
          parseJsonResponse(
            await client.account.offers.matches[":id"].decline.$post({
              param: { id },
              json: body,
              header: headers,
            }),
          ),
      });
    },
    async getOfferPaymentAuthorization(): Promise<OfferPaymentAuthorizationSnapshot> {
      return parseJsonResponse(await configuredFetch(joinApiPath(baseUrl, "/account/offer-payment"), { headers }));
    },
    async commandOfferPaymentAuthorization(
      accountId: string,
      command: AuthorizationRequest,
    ): Promise<AuthorizationResult> {
      const { attemptId, ...request } = command;
      const kind = "offer-payment-authorization.command";
      const send = async () => {
        const result = await parseJsonResponse<AuthorizationResult>(
          await configuredFetch(joinApiPath(baseUrl, "/account/offer-payment/commands"), {
            method: "POST",
            headers: { ...headersToRecord(headers), "content-type": "application/json" },
            body: JSON.stringify(command),
          }),
        );
        authorizationResultSchema.parse(result);
        return result;
      };
      const result = await recoverMarketplaceCommand<AuthorizationResult>({
        attemptId,
        mutationKind: kind,
        target: accountId,
        request,
        send,
        isCommandResponse: isDefiniteMarketplaceCommandResponse,
        lookup: (requestHash) => lookupAttempt(attemptId, kind, accountId, requestHash),
        resolveReceipt: async (receipt) => {
          const replay = await send().catch((error: unknown) => {
            throw new MarketplaceCommandRecoveryError("ambiguous", error);
          });
          if (replay.authorizationId !== receipt.id || replay.version !== receipt.version)
            throw new MarketplaceCommandRecoveryError("ambiguous");
          return replay;
        },
      });
      if (!("authorizationId" in result)) throw new MarketplaceCommandRecoveryError("ambiguous");
      return result;
    },
  };
}

// Keep the existing source-attested client methods at their recorded line numbers.
import {
  authorizationResultSchema,
  type AuthorizationRequest,
  type AuthorizationResult,
} from "./features/offer-payment-authorization/domain/contracts";
import type { createOfferPaymentAuthorization } from "./features/offer-payment-authorization/api/runtime";
export type {
  AuthorizationRequest,
  AuthorizationResult,
} from "./features/offer-payment-authorization/domain/contracts";
export type OfferPaymentAuthorizationSnapshot = Awaited<
  ReturnType<ReturnType<typeof createOfferPaymentAuthorization>["read"]>
>;

export const marketplaceApi = createMarketplaceApiClient();
export type MarketplaceApiClient = ReturnType<typeof createMarketplaceApiClient>;
