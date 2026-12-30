import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { createMcpRoutes } from "@chase-sets/platform-runtime/mcp";
import { marketplaceService } from "@chase-sets/platform-runtime/mcp-contracts/catalog/marketplace";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createMarketplaceAttempt, hashMarketplaceRequest } from "../../mutation-recovery/api/attempt";
import { offerAcceptanceResultSchema } from "./attempt-result";
import { marketplaceOfferCanonicalRequest } from "../../mutation-recovery/domain/contracts";
import { managedFixture } from "../tests/managed-fixture";
import { context, seedOffer } from "../../offer-policy/tests/fixtures";
import type { OfferOrderAdmissionPort } from "../domain/order-admission";
import { createMarketplaceOfferMcpHandlers } from "./mcp";

const refusal = {
  status: "refused",
  code: "seller_order_capacity_reached",
  limit: 5,
  openOrders: 5,
  needed: 1,
  fits: 0,
} as const;
const refusalWords =
  "This would take you past your open order limit (5), counting sales still in progress. Ship an order or raise your limit, then try again.";

async function fixture() {
  const port = {
    admit: vi.fn<OfferOrderAdmissionPort["admit"]>(async () => ({ status: "admitted" })),
    cancel: vi.fn<OfferOrderAdmissionPort["cancel"]>(async () => undefined),
  };
  const f = await managedFixture(createInMemoryEventStore().eventStore, undefined, { kind: "available", port });
  const params = await f.acceptance();
  const actor = { ...context, audit: { ...context.audit, forAccountId: params.sellerAccountId } };
  return {
    ...f,
    port,
    params,
    actor,
    accept: (changed = {}) => f.offers.acceptOffer({ ...params, ...changed }, actor),
  };
}

describe("a place among the seller's open orders before an Offer is accepted", () => {
  it("asks for the Offer's Order, and keeps the place once the acceptance commits", async () => {
    const f = await fixture();
    const append = vi.spyOn(f.store, "appendToStreams");
    f.port.admit.mockImplementationOnce(async () => {
      expect(append).not.toHaveBeenCalled();
      return { status: "admitted" };
    });
    await f.accept();
    expect(f.port.admit).toHaveBeenCalledExactlyOnceWith({
      attemptId: expect.any(String),
      sellerAccountId: f.params.sellerAccountId,
      offers: [
        {
          sourceId: f.params.offerId,
          sourceType: "offer",
          offerId: f.params.offerId,
          buyerAccountId: "acc_buyer",
          listingId: f.params.listingId,
          quantity: 2,
          shippingDestinationSnapshot: expect.objectContaining({ country: "US" }),
        },
      ],
    });
    expect(f.port.cancel).not.toHaveBeenCalled();
    // The same attempt sent again is answered from its record.
    await f.accept();
    expect(f.port.admit).toHaveBeenCalledTimes(1);
  });

  it("names the acceptance batch as the Order's source", async () => {
    const f = await fixture();
    await f.accept({ acceptanceBatchId: "batch_one", acceptanceBatchSize: 2 });
    expect(f.port.admit.mock.calls[0]![0].offers).toEqual([
      expect.objectContaining({ sourceId: "batch_one", sourceType: "batch" }),
    ]);
  });

  it("asks for every open Offer of the batch it is told about, once, and refuses the sale whole", async () => {
    const f = await fixture();
    await seedOffer(f.store, "off_other_buyer", "acc_other_buyer");
    const batch = {
      acceptanceBatchId: "batch_one",
      acceptanceBatchSize: 3,
      acceptanceBatchOffers: [
        { offerId: f.params.offerId, listingId: f.params.listingId },
        { offerId: "off_other_buyer" as never, listingId: "lst_other" },
        { offerId: "off_unknown" as never, listingId: "lst_other" },
      ],
    };
    f.port.admit.mockResolvedValueOnce({ ...refusal, openOrders: 4, needed: 2, fits: 1 });
    await expect(f.accept(batch)).rejects.toMatchObject({
      code: "seller_order_capacity_reached",
      message:
        "This sale needs 2 open orders. Your limit (5) leaves room for 1, counting sales still in progress. Ship orders or raise your limit, then try again.",
    });
    const place = { sourceId: "batch_one", sourceType: "batch" };
    expect(f.port.admit.mock.calls[0]![0].offers).toEqual([
      expect.objectContaining({ ...place, buyerAccountId: "acc_buyer", listingId: f.params.listingId }),
      expect.objectContaining({ ...place, buyerAccountId: "acc_other_buyer", listingId: "lst_other" }),
    ]);
    // Without a batch the list means nothing.
    await f.accept({ acceptanceBatchOffers: batch.acceptanceBatchOffers });
    expect(f.port.admit.mock.calls[1]![0].offers).toHaveLength(1);
  });

  it.each([
    ["an empty name", { acceptanceBatchId: "", acceptanceBatchSize: 1 }],
    ["a blank name", { acceptanceBatchId: "  ", acceptanceBatchSize: 1 }],
    ["a name with spaces around it", { acceptanceBatchId: " batch_one", acceptanceBatchSize: 1 }],
    ["a name with a control character", { acceptanceBatchId: "batch\u0000one", acceptanceBatchSize: 1 }],
    ["a name that is too long", { acceptanceBatchId: "b".repeat(513), acceptanceBatchSize: 1 }],
    ["a size that is too large", { acceptanceBatchId: "batch_one", acceptanceBatchSize: 101 }],
    ["a size of zero", { acceptanceBatchId: "batch_one", acceptanceBatchSize: 0 }],
    ["a size that is not whole", { acceptanceBatchId: "batch_one", acceptanceBatchSize: 1.5 }],
    ["a size that is not a number", { acceptanceBatchId: "batch_one", acceptanceBatchSize: Number.NaN }],
    ["a size that is too large, without a name", { acceptanceBatchSize: 101 }],
  ])("refuses a batch with %s before it asks for a place", async (_case, batch) => {
    const f = await fixture();
    await expect(f.accept(batch)).rejects.toMatchObject({
      name: "MarketplaceOfferDomainError",
      message:
        "That batch isn't valid. Give it a name of up to 512 characters, with no spaces around it, and a size from 1 to 100.",
    });
    expect(f.port.admit).not.toHaveBeenCalled();
    // Nothing was recorded either, so the corrected request goes through under the same key.
    await expect(f.accept()).resolves.toMatchObject({ offerId: f.params.offerId });
  });

  it("answers a repeated acceptance from its record, whatever name an earlier release took", async () => {
    const batch = { acceptanceBatchId: " batch_one ", acceptanceBatchSize: 2 };
    const accepted = structuredClone(await (await fixture()).accept());
    const f = await fixture();
    const { sourceActionKey, ...request } = { ...f.params, ...batch };
    await createMarketplaceAttempt(
      f.store,
      {
        attemptId: sourceActionKey,
        request,
        mutationKind: "offer.accept",
        accountId: f.params.sellerAccountId,
        target: { kind: "offer", id: f.params.offerId },
      },
      offerAcceptanceResultSchema,
    ).commit([], accepted, { id: accepted.offerId, version: accepted.version }, f.actor);
    await expect(f.accept(batch)).resolves.toEqual(accepted);
    expect(f.port.admit).not.toHaveBeenCalled();
  });

  it("accepts the longest name and the largest size a batch can have", async () => {
    const f = await fixture();
    await f.accept({ acceptanceBatchId: "b".repeat(512), acceptanceBatchSize: 100 });
    expect(f.port.admit).toHaveBeenCalledTimes(1);
  });

  it("refuses a Listing photo whose capture time can't be recorded before it asks for a place", async () => {
    const f = await fixture();
    const photo = (capturedAt: string | null) => ({
      eventType: "marketplace.listing.photos-added",
      payload: {
        evidence: [
          {
            photoId: "lpho_1",
            originalFilename: null,
            altText: null,
            slotId: null,
            viewKind: null,
            status: "active",
            sortOrder: 0,
            capturedAt,
            uploadedAt: "2026-01-01T00:00:00.000Z",
            assetRevision: "rev-hash",
            replacesPhotoId: null,
            assetSet: {
              kind: "listing-photo",
              sourceHash: "hash",
              source: {
                role: "source",
                width: 600,
                height: 840,
                density: null,
                mediaType: "image/webp",
                storageKey: "listings/source.webp",
                publicUrl: "https://assets.test/source.webp",
                byteSize: 1234,
                generatedAt: "2026-01-01T00:00:00.000Z",
              },
              variants: [],
            },
          },
        ],
      },
    });
    const store = async (capturedAt: string | null, expectedVersion: number) =>
      f.store.appendToStream({
        streamId: `marketplace.listing-${f.params.listingId}`,
        expectedVersion,
        context: f.actor,
        events: [photo(capturedAt)],
      });
    await store("last Tuesday", 2);
    const changed = await f.acceptance();
    await expect(f.accept(changed)).rejects.toMatchObject({
      name: "MarketplaceOfferDomainError",
      message: "A photo on this listing has a capture time we can't read. Correct or clear it, then accept the offer.",
    });
    expect(f.port.admit).not.toHaveBeenCalled();
    await store(null, 3);
    await expect(f.accept(await f.acceptance())).resolves.toMatchObject({ offerId: f.params.offerId });
  });

  it("reads no more named Offers than the batch holds, a few at a time", async () => {
    const f = await fixture();
    const named = Array.from({ length: 20 }, (_, index) => `off_named_${index}`);
    const read: string[] = [];
    let reading = 0;
    let mostAtOnce = 0;
    const readStream = f.store.readStream.bind(f.store);
    vi.spyOn(f.store, "readStream").mockImplementation(async (...args) => {
      const offerId = named.find((id) => JSON.stringify(args).includes(`marketplace.offer-${id}"`));
      if (!offerId) return readStream(...args);
      read.push(offerId);
      mostAtOnce = Math.max(mostAtOnce, ++reading);
      await new Promise((resolve) => setTimeout(resolve, 1));
      reading -= 1;
      return readStream(...args);
    });
    await f.accept({
      acceptanceBatchId: "batch_one",
      acceptanceBatchSize: 13,
      acceptanceBatchOffers: named.map((offerId) => ({ offerId, listingId: "lst_other" })),
    });
    expect(read).toEqual(named.slice(0, 12));
    expect(mostAtOnce).toBe(5);
  });

  it("accepts nothing at the limit, says so in words, and accepts the same attempt once there is room", async () => {
    const f = await fixture();
    f.port.admit.mockResolvedValueOnce(refusal);
    const before = await f.store.readAll();
    await expect(f.accept()).rejects.toMatchObject({
      code: "seller_order_capacity_reached",
      message: refusalWords,
      details: { limit: 5, openOrders: 5, needed: 1, fits: 0 },
    });
    expect(await f.store.readAll()).toEqual(before);
    expect(f.port.cancel).not.toHaveBeenCalled();
    await expect(f.accept()).resolves.toMatchObject({ offerId: f.params.offerId });
  });

  it("accepts nothing when other sales took the Listing's units, and says how many are left", async () => {
    const f = await fixture();
    const { listingId } = f.params;
    const units = { listingId, needed: 2, left: 1 };
    f.port.admit.mockResolvedValueOnce({ status: "refused", code: "listing_quantity_reached", ...units });
    const before = await f.store.readAll();
    await expect(f.accept()).rejects.toMatchObject({
      code: "listing_quantity_reached",
      message:
        "This listing has 1 left to sell, counting sales still in progress, and you're accepting 2. Raise the listing's quantity, then try again.",
      details: units,
    });
    expect(await f.store.readAll()).toEqual(before);
    await expect(f.accept()).resolves.toMatchObject({ offerId: f.params.offerId });
  });

  it("tells an agent the numbers, and to use a new idempotency key once there is room", async () => {
    const f = await fixture();
    f.port.admit.mockResolvedValueOnce(refusal);
    const app = new Hono<{ Variables: { actor: ResolvedActor | null } }>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_one",
        tenantId: "tnt_marketplace",
        userId: "usr_seller",
        accountId: f.params.sellerAccountId,
        membershipId: "mbr_one",
        roleKey: "owner",
        permissions: ["listings.view", "offers.manage"],
      });
      await next();
    });
    app.route(
      "/",
      createMcpRoutes({
        services: [
          {
            ...marketplaceService,
            tools: marketplaceService.tools.filter((tool) => tool.name === "marketplace.accept-offer"),
            resources: [],
          },
        ],
        toolHandlers: {
          "marketplace.accept-offer": createMarketplaceOfferMcpHandlers(f.offers).toolHandlers[
            "marketplace.accept-offer"
          ]!,
        },
        resourceHandlers: {},
        allowInMemoryIdempotencyStoreForTests: true,
      }),
    );
    const { offerId, listingId, feeQuoteFingerprint } = f.params;
    const call = async (idempotencyKey: string) => {
      const response = await app.request("/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: idempotencyKey,
          method: "tools/call",
          params: {
            name: "marketplace.accept-offer",
            arguments: {
              accountId: f.params.sellerAccountId,
              offerId,
              listingId,
              feeQuoteFingerprint,
              attemptId: "agent_attempt_identity_0001",
              requestHash: hashMarketplaceRequest(
                marketplaceOfferCanonicalRequest("offer.accept", { offerId, listingId, feeQuoteFingerprint }),
              ),
              idempotencyKey,
              confirmed: true,
              confirmationText: "Accept Offer.",
            },
          },
        }),
      });
      return ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    };

    const refused = await call("agent-key-1");
    expect(refused).toMatchObject({
      isError: true,
      content: [
        {
          text: `${refusalWords} Now: 5 of 5 places taken. Once there is room, call again with a new idempotencyKey: this one repeats this answer.`,
        },
      ],
    });
    expect(await call("agent-key-1")).toEqual(refused);
    expect(f.port.admit).toHaveBeenCalledTimes(1);
    expect((await call("agent-key-2")).isError).not.toBe(true);
    expect(f.port.admit).toHaveBeenCalledTimes(2);
  });

  it("returns the first acceptance when a concurrent request accepted this Offer and took the last place", async () => {
    const f = await fixture();
    f.port.admit.mockImplementationOnce(async () => {
      await f.accept({ sourceActionKey: "concurrent_acceptance_identity" });
      return refusal;
    });
    await expect(f.accept()).resolves.toMatchObject({ offerId: f.params.offerId });
    expect((await f.store.readAll()).filter((event) => event.eventType === "marketplace.offer.accepted")).toHaveLength(
      1,
    );
  });

  it.each([
    ["gives back only its own place when nothing was committed", { code: "concurrency_conflict" }, true],
    ["keeps the place when the commit's outcome is unknown", {}, false],
  ])("%s", async (_name, properties, cancelled) => {
    const f = await fixture();
    vi.spyOn(f.store, "appendToStreams").mockRejectedValueOnce(Object.assign(new Error("append failed"), properties));
    await expect(f.accept()).rejects.toThrow();
    const { attemptId } = f.port.admit.mock.calls[0]![0];
    expect(f.port.cancel.mock.calls).toEqual(cancelled ? [[{ attemptId }]] : []);
    await f.accept();
    expect(f.port.admit.mock.calls[1]![0].attemptId).not.toBe(attemptId);
  });

  it("reports the conflict itself when the place cannot be given back", async () => {
    const f = await fixture();
    f.port.cancel.mockRejectedValueOnce(new Error("Ordering is unreachable."));
    vi.spyOn(f.store, "appendToStreams").mockRejectedValueOnce(
      Object.assign(new Error("append failed"), { code: "concurrency_conflict" }),
    );
    await expect(f.accept()).rejects.toMatchObject({ code: "managed_offer_conflict" });
  });

  it("accepts nothing, says to try again, and gives its place back when Ordering cannot answer", async () => {
    const f = await fixture();
    const failure = new Error("connection terminated");
    f.port.admit.mockRejectedValueOnce(failure);
    f.port.cancel.mockRejectedValueOnce(failure);
    const before = await f.store.readAll();
    await expect(f.accept()).rejects.toMatchObject({
      code: "offer_order_admission_unavailable",
      message: "We can't accept offers right now. Try again in a few minutes.",
      cause: failure,
    });
    expect(await f.store.readAll()).toEqual(before);
    const { attemptId } = f.port.admit.mock.calls[0]![0];
    expect(f.port.cancel.mock.calls).toEqual([[{ attemptId }]]);
    await expect(f.accept()).resolves.toMatchObject({ offerId: f.params.offerId });
  });

  it.each([
    ["is not mounted", { kind: "not-mounted" } as const],
    ["was never bound", null],
  ])("accepts nothing where Ordering %s", async (_name, offerOrderAdmission) => {
    const store = createInMemoryEventStore().eventStore;
    const { offers, acceptance } = await managedFixture(store, undefined, offerOrderAdmission);
    const params = await acceptance();
    const before = await store.readAll();
    await expect(
      offers.acceptOffer(params, { ...context, audit: { ...context.audit, forAccountId: params.sellerAccountId } }),
    ).rejects.toMatchObject({
      code: "offer_order_admission_unavailable",
      message: "We can't accept offers right now. Try again in a few minutes.",
    });
    expect(await store.readAll()).toEqual(before);
  });
});
