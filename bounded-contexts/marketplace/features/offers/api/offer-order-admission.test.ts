import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { managedFixture } from "../tests/managed-fixture";
import { context } from "../../offer-policy/tests/fixtures";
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
  "You're at your limit on open orders (5). Ship an order or raise your limit, then accept this offer.";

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
          buyerAccountId: "acc_buyer",
          listingId: f.params.listingId,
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
    expect(f.port.admit.mock.calls[0]![0].offers[0]!.sourceId).toBe("batch_one");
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

  it("answers an agent with the same code and words", async () => {
    const f = await fixture();
    f.port.admit.mockResolvedValue(refusal);
    const services = { ...f.offers, acceptOffer: () => f.accept() };
    await expect(
      createMarketplaceOfferMcpHandlers(services).toolHandlers["marketplace.accept-offer"]!({
        actor: {
          sessionId: "ses_one",
          tenantId: "tnt_marketplace",
          userId: "usr_seller",
          accountId: f.params.sellerAccountId,
          permissions: ["listings.view", "offers.manage"],
        },
        arguments: {
          accountId: f.params.sellerAccountId,
          offerId: f.params.offerId,
          listingId: f.params.listingId,
          attemptId: "agent_attempt_identity_0001",
          requestHash: "sha256",
        },
      } as never),
    ).rejects.toMatchObject({ code: "seller_order_capacity_reached", message: refusalWords });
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

  it("accepts nothing where Ordering is not mounted", async () => {
    const f = await managedFixture(createInMemoryEventStore().eventStore, undefined, { kind: "not-mounted" });
    const params = await f.acceptance();
    const before = await f.store.readAll();
    await expect(
      f.offers.acceptOffer(params, { ...context, audit: { ...context.audit, forAccountId: params.sellerAccountId } }),
    ).rejects.toMatchObject({
      code: "offer_order_admission_unavailable",
      message: "We can't accept offers right now. Try again in a few minutes.",
    });
    expect(await f.store.readAll()).toEqual(before);
  });
});
