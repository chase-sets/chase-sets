import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER, getResponseMetadata } from "@chase-sets/http/responses";
import { CHASE_SETS_INTERNAL_API_ORIGIN_ENV } from "@chase-sets/platform-runtime/http";
import { hashMarketplaceRequest } from "../../features/mutation-recovery/api/attempt";
import {
  marketplaceListingCanonicalRequest,
  marketplaceOfferCanonicalRequest,
} from "../../features/mutation-recovery/domain/contracts";
import { MarketplaceApiError } from "../../client";
import { createMarketplaceRequestApiClient } from "./api-client";

const API = "https://api.internal.test/api/marketplace";
const ATTEMPT = "checkout_attempt_00000001";
const accountId = "acc_caller";
const committedAt = { "Chase-Sets-Consistency": "eventual", "Chase-Sets-Commit-Position": "42" };
const newListing = { inventoryItemId: "inv_1", priceAmount: "10.00", priceCurrencyCode: "USD", quantityCap: 1 };
const offer = {
  attemptId: ATTEMPT,
  offerId: "off_1",
  catalogItemId: "cat_1",
  productId: "prd_1",
  itemTitle: "Charizard",
  shippingDestinationSnapshot: { name: "Pat", line1: "1 Main St", city: "Reno", state: "NV", postalCode: "89501" },
  priceAmount: "10.00",
  priceCurrencyCode: "USD",
  quantityRequested: 1,
};
const offerHash = hashMarketplaceRequest(marketplaceOfferCanonicalRequest("offer.submit", offer));
const acceptance = { sourceActionKey: ATTEMPT, listingId: "lst_1", feeQuoteFingerprint: "fee_1" };
const acceptanceHash = hashMarketplaceRequest(
  marketplaceOfferCanonicalRequest("offer.accept", { ...acceptance, offerId: "off_1" }),
);
const offerLookup = `${API}/mutation-attempts/${ATTEMPT}?kind=offer.submit&target=prd_1&requestHash=${offerHash}`;
const acceptanceLookup = `${API}/mutation-attempts/${ATTEMPT}?kind=offer.accept&target=off_1&requestHash=${acceptanceHash}`;

const lost = () => {
  throw new TypeError("response lost after commit");
};
const refusal = (status: number, code: string, message?: string) => () =>
  Response.json({ error: { code, ...(message ? { message } : {}) } }, { status });

/** What Marketplace records for the submitted Offer. */
function submittedAttempt(changes: Record<string, unknown> = {}) {
  const target = { kind: "product", id: "prd_1" };
  return {
    schemaVersion: 1,
    mutationKind: "offer.submit",
    attemptKeyFingerprint: hashMarketplaceRequest([accountId, "offer.submit", target, ATTEMPT]),
    actorBinding: { accountId },
    target,
    canonicalRequestHash: offerHash,
    ownerStatus: "committed",
    ownerReceipt: { id: "off_1", version: 1 },
    ...changes,
  };
}

/** What Marketplace records for the accepted Offer. */
function acceptedAttempt() {
  return {
    schemaVersion: 1,
    mutationKind: "offer.accept",
    attemptKeyFingerprint: createHash("sha256").update(ATTEMPT).digest("hex"),
    actorBinding: { accountId },
    target: { kind: "offer", id: "off_1" },
    canonicalRequestHash: acceptanceHash,
    ownerStatus: "committed",
    ownerReceipt: { id: "off_1", version: 2 },
  };
}

/** Answers each request in turn, and fails the test on one more. */
function answering(...answers: Array<() => Response>) {
  const remaining = [...answers];
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const answer = remaining.shift();
    if (!answer) throw new Error("Marketplace was asked once too often.");
    return answer();
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function client() {
  return createMarketplaceRequestApiClient(
    new Request("https://app.test/checkout/chk_1", { headers: { cookie: "chase_sets_session=tok_1" } }),
  );
}

function sent(fetch: ReturnType<typeof answering>) {
  return fetch.mock.calls.map(([url, init]) => {
    const headers = new Headers(init?.headers);
    expect(headers.get("cookie")).toBe("chase_sets_session=tok_1");
    expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("marketplace");
    return {
      url: String(url),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : null,
    };
  });
}

beforeEach(() => {
  vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.internal.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("the Listing commands Checkout sends", () => {
  it("creates a Listing under the caller's key and the hash of what it asks for", async () => {
    const created = { id: "lst_1", version: 1 };
    const fetch = answering(() => Response.json(created, { headers: committedAt }));

    const result = await client().createListing({ idempotencyKey: ATTEMPT, ...newListing });

    expect(result).toEqual(created);
    expect(getResponseMetadata(result as object)).toMatchObject({ consistency: { commitPosition: "42" } });
    expect(sent(fetch)).toEqual([
      {
        url: `${API}/account/listings`,
        method: "POST",
        body: {
          idempotencyKey: ATTEMPT,
          ...newListing,
          requestHash: hashMarketplaceRequest(marketplaceListingCanonicalRequest("listing.create", newListing)),
        },
      },
    ]);
  });

  it("publishes the named Listing with the fee quote the seller saw", async () => {
    const fetch = answering(() => Response.json({ id: "lst_1", version: 2 }));

    await client().publishListing("lst_1", { idempotencyKey: ATTEMPT, feeQuoteFingerprint: "fee_1" });

    expect(sent(fetch)).toEqual([
      {
        url: `${API}/account/listings/lst_1/publish`,
        method: "POST",
        body: {
          idempotencyKey: ATTEMPT,
          feeQuoteFingerprint: "fee_1",
          requestHash: hashMarketplaceRequest(
            marketplaceListingCanonicalRequest("listing.publish", { listingId: "lst_1" }),
          ),
        },
      },
    ]);
  });

  it("keeps a hash the caller already holds, so Marketplace can refuse one that does not match", async () => {
    const fetch = answering(() => Response.json({ id: "lst_1", version: 2 }));
    await client().publishListing("lst_1", { idempotencyKey: ATTEMPT, requestHash: "0".repeat(64) });
    expect(sent(fetch)[0]!.body.requestHash).toBe("0".repeat(64));
  });

  it("refuses a key Marketplace could not use before asking it", async () => {
    const fetch = answering();
    await expect(client().createListing({ idempotencyKey: "", ...newListing })).rejects.toThrow();
    await expect(client().publishListing("lst_1", { idempotencyKey: "" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("hands the caller Marketplace's status, body and sentence when it refuses", async () => {
    const publish = () => client().publishListing("lst_1", { idempotencyKey: ATTEMPT });

    answering(refusal(409, "listing_evidence_incomplete"));
    await expect(publish()).rejects.toBeInstanceOf(MarketplaceApiError);
    answering(refusal(409, "listing_evidence_incomplete", "Add the photos first."));
    await expect(publish()).rejects.toMatchObject({
      status: 409,
      body: { error: { code: "listing_evidence_incomplete", message: "Add the photos first." } },
      message: "Add the photos first.",
    });
    answering(refusal(409, "listing_withdrawn"));
    await expect(publish()).rejects.toMatchObject({ status: 409, message: "listing_withdrawn" });
    answering(() => new Response("Bad gateway", { status: 502 }));
    await expect(publish()).rejects.toMatchObject({ status: 502, body: null, message: "API error 502" });
  });
});

describe("the Offer commands Checkout sends", () => {
  it("submits an Offer once when Marketplace answers", async () => {
    const fetch = answering(() => Response.json({ id: "off_1", version: 1 }, { headers: committedAt }));

    const result = await client().createSubmittedOffer(offer);

    expect(result).toEqual({ id: "off_1", version: 1 });
    expect(getResponseMetadata(result as object)).toMatchObject({ consistency: { commitPosition: "42" } });
    expect(sent(fetch)).toEqual([{ url: `${API}/account/offers/submitted`, method: "POST", body: offer }]);
  });

  it("refuses an Offer without a usable attempt before asking Marketplace", async () => {
    const fetch = answering();
    await expect(client().createSubmittedOffer({ ...offer, attemptId: "short" })).rejects.toMatchObject({
      phase: "failed-safe",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["the answer is lost", lost],
    ["Marketplace fails", refusal(503, "unavailable")],
    ["Marketplace cannot read its own history", refusal(409, "history_incomplete")],
  ])("looks the Offer up when %s, and returns its receipt without sending it again", async (_when, answer) => {
    const fetch = answering(answer, () => Response.json(submittedAttempt(), { headers: committedAt }));

    const result = await client().createSubmittedOffer(offer);

    expect(result).toEqual({ id: "off_1", version: 1 });
    expect(getResponseMetadata(result as object)).toMatchObject({ consistency: { commitPosition: "42" } });
    expect(sent(fetch)).toEqual([
      { url: `${API}/account/offers/submitted`, method: "POST", body: offer },
      { url: offerLookup, method: "GET", body: null },
    ]);
  });

  it.each([
    [
      "was not observed",
      () => Response.json(submittedAttempt({ ownerStatus: "not-observed", ownerReceipt: undefined })),
    ],
    ["was a different request", () => Response.json(submittedAttempt({ canonicalRequestHash: "0".repeat(64) }))],
    ["belongs to another attempt", () => Response.json(submittedAttempt({ attemptKeyFingerprint: "0".repeat(64) }))],
    ["is for another product", () => Response.json(submittedAttempt({ target: { kind: "product", id: "prd_2" } }))],
    ["cannot be read either", refusal(503, "unavailable")],
  ])("says the result is unconfirmed when the attempt %s", async (_why, lookup) => {
    const fetch = answering(lost, lookup);
    await expect(client().createSubmittedOffer(offer)).rejects.toMatchObject({
      phase: "ambiguous",
      cause: expect.any(TypeError),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("passes on a definite refusal without looking it up", async () => {
    const fetch = answering(refusal(409, "attempt_conflict"));
    await expect(client().createSubmittedOffer(offer)).rejects.toMatchObject({
      status: 409,
      message: "attempt_conflict",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("passes on that offers can't be accepted right now, without looking the acceptance up", async () => {
    const message = "We can't accept offers right now. Try again in a few minutes.";
    const fetch = answering(refusal(503, "offer_order_admission_unavailable", message));
    await expect(client().acceptOfferMatch("off_1", acceptance)).rejects.toMatchObject({ status: 503, message });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an outage", refusal(503, "unavailable")],
    ["a failure without a readable answer", () => new Response("Bad gateway", { status: 502 })],
  ])("keeps an acceptance unconfirmed after %s", async (_what, answer) => {
    const fetch = answering(answer, refusal(503, "unavailable"));
    await expect(client().acceptOfferMatch("off_1", acceptance)).rejects.toMatchObject({ phase: "ambiguous" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("accepts an Offer, then reads what the acceptance did", async () => {
    const fetch = answering(
      () => Response.json({ offerId: "off_1", version: 2 }),
      () => Response.json(acceptedAttempt()),
    );
    const marketplace = client();

    await expect(marketplace.acceptOfferMatch("off_1", acceptance)).resolves.toMatchObject({ offerId: "off_1" });
    await expect(marketplace.getOfferAcceptanceAttempt("off_1", acceptance)).resolves.toEqual(acceptedAttempt());

    expect(sent(fetch)).toEqual([
      { url: `${API}/account/offers/matches/off_1/accept`, method: "POST", body: acceptance },
      { url: acceptanceLookup, method: "GET", body: null },
    ]);
  });

  it("does not read a recovered acceptance a second time", async () => {
    const fetch = answering(lost, () => Response.json(acceptedAttempt()));
    const marketplace = client();

    await expect(marketplace.acceptOfferMatch("off_1", acceptance)).resolves.toEqual({ id: "off_1", version: 2 });
    await expect(marketplace.getOfferAcceptanceAttempt("off_1", acceptance)).resolves.toEqual(acceptedAttempt());

    expect(sent(fetch).map(({ url }) => url)).toEqual([`${API}/account/offers/matches/off_1/accept`, acceptanceLookup]);
  });
});
