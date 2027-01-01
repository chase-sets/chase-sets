import { hc } from "hono/client";
import { honoClientResource } from "@chase-sets/http/hono-client";
import { attachResponseMetadata } from "@chase-sets/http/responses";
import type { buildMarketplaceApi } from "./api";
import type { MarketplaceCreateListingInput, MarketplaceListingAttemptInput } from "./features/listings/api/contracts";
import { hashMarketplaceRequest } from "./features/mutation-recovery/api/attempt";
import { recoverMarketplaceCommand, type RecoverableOfferCommand } from "./features/mutation-recovery/api/client";
import {
  marketplaceAttemptIdSchema,
  marketplaceMutationRecoveryResultSchema,
  marketplaceOfferCanonicalRequest,
  type MarketplaceMutationRecoveryResult,
} from "./features/mutation-recovery/domain/contracts";
import { listingCommandInput } from "./support/request-support/listing-attempt";

type MarketplaceApiApp = ReturnType<typeof buildMarketplaceApi>;

/** Marketplace's refusal as the caller reads it: the status, and the body with its code. */
export class MarketplaceApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(marketplaceApiErrorMessage(status, body));
  }
}

export type MarketplaceApiClientOptions = Readonly<{
  baseUrl: string;
  fetch: typeof globalThis.fetch;
}>;

function errorField(body: unknown, field: "message" | "code"): string | null {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : null;
  const value = error && typeof error === "object" ? (error as Record<string, unknown>)[field] : null;
  return typeof value === "string" && value.trim() ? value : null;
}

function marketplaceApiErrorMessage(status: number, body: unknown) {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : null;
  if (typeof error === "string") return error;
  return errorField(body, "message") ?? errorField(body, "code") ?? `API error ${status}`;
}

/**
 * Whether Marketplace answered the command itself. Anything else may have been applied, so it is looked up.
 * The one server error that is an answer says offers can't be accepted right now: it is sent before the offer is accepted.
 */
function isDefiniteMarketplaceCommandResponse(error: unknown): boolean {
  if (!(error instanceof MarketplaceApiError)) return false;
  const code = errorField(error.body, "code");
  return error.status < 500 ? code !== "history_incomplete" : code === "offer_order_admission_unavailable";
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new MarketplaceApiError(response.status, await response.json().catch(() => null));
  }
  return attachResponseMetadata(await response.json(), response) as T;
}

/**
 * The commands Checkout sends when a buyer's Offer or a seller's Sell List is confirmed.
 * Server only: it hashes requests with `node:crypto`, and the package offers it from `./server` alone.
 */
export function createMarketplaceApiClient({ baseUrl, fetch }: MarketplaceApiClientOptions) {
  const client = honoClientResource(hc<MarketplaceApiApp>(baseUrl, { fetch }));
  const recoveredAcceptances = new Map<string, MarketplaceMutationRecoveryResult>();
  const lookupAttempt = async (attemptId: string, kind: RecoverableOfferCommand, target: string, requestHash: string) =>
    parseJsonResponse(
      await fetch(
        `${baseUrl}/mutation-attempts/${encodeURIComponent(attemptId)}?${new URLSearchParams({ kind, target, requestHash })}`,
      ),
    );

  return {
    /** Written out as a request so the mutation inventory keeps this command and its fingerprint. */
    async createListing(body: MarketplaceCreateListingInput) {
      marketplaceAttemptIdSchema.parse(body.idempotencyKey);
      return parseJsonResponse(
        await fetch(`${baseUrl}/account/listings`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(listingCommandInput("listing.create", { ...body })),
        }),
      );
    },
    async publishListing(
      id: string,
      body: MarketplaceListingAttemptInput & Readonly<{ feeQuoteFingerprint?: string | null }>,
    ) {
      marketplaceAttemptIdSchema.parse(body.idempotencyKey);
      const { requestHash } = listingCommandInput("listing.publish", { ...body, listingId: id });
      return parseJsonResponse(
        await client.account.listings[":id"].publish.$post({ param: { id }, json: { ...body, requestHash } }),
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
        send: async () => parseJsonResponse(await client.account.offers.submitted.$post({ json: body })),
      });
    },
    async acceptOfferMatch(id: string, body: Record<string, unknown> & { sourceActionKey: string }) {
      return recoverMarketplaceCommand({
        attemptId: body.sourceActionKey,
        mutationKind: "offer.accept",
        onRecovered: (observed) => {
          recoveredAcceptances.set(body.sourceActionKey, observed as MarketplaceMutationRecoveryResult);
        },
        target: id,
        request: { ...body, offerId: id },
        isCommandResponse: isDefiniteMarketplaceCommandResponse,
        lookup: (requestHash) => lookupAttempt(body.sourceActionKey, "offer.accept", id, requestHash),
        send: async () =>
          parseJsonResponse(await client.account.offers.matches[":id"].accept.$post({ param: { id }, json: body })),
      });
    },
    /** What the acceptance did, without a second read when recovering its lost answer already read it. */
    async getOfferAcceptanceAttempt(
      id: string,
      body: Record<string, unknown> & { sourceActionKey: string },
    ): Promise<MarketplaceMutationRecoveryResult> {
      const requestHash = hashMarketplaceRequest(
        marketplaceOfferCanonicalRequest("offer.accept", { ...body, offerId: id }),
      );
      const recovered = recoveredAcceptances.get(body.sourceActionKey);
      if (recovered?.target.id === id && recovered.canonicalRequestHash === requestHash) return recovered;
      const observed = await lookupAttempt(body.sourceActionKey, "offer.accept", id, requestHash);
      marketplaceMutationRecoveryResultSchema.parse(observed);
      return observed as MarketplaceMutationRecoveryResult;
    },
  };
}
