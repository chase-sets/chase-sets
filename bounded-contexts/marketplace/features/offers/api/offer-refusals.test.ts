import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import type { MarketplaceApiEnv } from "../../../api";
import { createAccountOfferMatchRoutes, createAccountSubmittedOfferRoutes } from "./route";
import { createMarketplaceOfferRuntime, type MarketplaceOfferServices } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_buyer" as never, forAccountId: "acc_buyer" as never },
};
const address = { name: "Buyer", line1: "1 Main", city: "Chicago", state: "IL", postalCode: "60601", country: "US" };
const request = {
  attemptId: "offer_refusal_attempt_0001",
  offerId: "off_1",
  catalogItemId: "cat_1",
  productId: "cat_1::",
  itemTitle: "Card",
  selectedOptions: [],
  shippingDestinationSnapshot: address,
  priceAmount: "10.00",
  priceCurrencyCode: "USD",
  quantityRequested: 1,
};
const fault = { status: 500, body: { error: { code: "internal_error", message: expect.any(String) } } };

function app(services: MarketplaceOfferServices) {
  const routes = new Hono<MarketplaceApiEnv>();
  routes.onError(errorHandler);
  routes.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_test",
      tenantId: "tnt_test",
      userId: "usr_buyer",
      accountId: "acc_buyer",
      membershipId: "mbr_test",
      roleKey: "owner",
      permissions: ["offers.view", "offers.manage", "listings.view"],
    });
    c.set("context", context);
    await next();
  });
  routes.route("/account", createAccountSubmittedOfferRoutes(services));
  routes.route("/account", createAccountOfferMatchRoutes(services));
  return routes;
}

async function send(services: MarketplaceOfferServices, method: string, path: string, body?: unknown) {
  const response = await app(services).request(`/account${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body ?? {}) }),
  });
  return { status: response.status, body: await response.json() };
}

/** The real Offer service, on an event store the test can write to. */
function offerService(catalogStatus: string | null = "active") {
  const { eventStore } = createInMemoryEventStore();
  const services = createMarketplaceOfferRuntime({
    eventStore,
    offerLifecycleAdmission: { check: async () => ({ admitted: true }) as const },
    db: {
      query: vi.fn(async (sql: string) => ({
        rows: sql.includes("marketplace_catalog_items") && catalogStatus ? [{ status: catalogStatus }] : [],
      })) as never,
    },
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    commercialTermsResolver: {} as never,
  });
  return { eventStore, services };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const commands = [
  ["submitOffer", "POST", "/offers/submitted", request],
  ["updateOfferPrice", "PATCH", "/offers/submitted/off_1/price", request],
  ["changeOfferLifecycle", "POST", "/offers/submitted/off_1/pause", {}],
  ["previewOfferAcceptanceTerms", "GET", "/offers/matches/off_1/terms-preview?listingId=lst_1", undefined],
  ["acceptOffer", "POST", "/offers/matches/off_1/accept", { listingId: "lst_1" }],
  ["declineOfferMatch", "POST", "/offers/matches/off_1/decline", {}],
] as const;

describe("Offer requests that fail", () => {
  it.each(commands)("%s answers a fault on our side without its details", async (command, method, path, body) => {
    const services = {
      [command]: async () => {
        throw new Error('relation "marketplace_private" does not exist');
      },
    } as unknown as MarketplaceOfferServices;
    const answer = await send(services, method, path, body);
    expect(answer).toMatchObject(fault);
    expect(JSON.stringify(answer.body)).not.toContain("marketplace_private");
  });

  it.each(commands)("%s answers a lost race as a conflict", async (command, method, path, body) => {
    const services = {
      [command]: async () => {
        throw Object.assign(new Error("Expected version 1."), { code: "concurrency_conflict" });
      },
    } as unknown as MarketplaceOfferServices;
    expect(await send(services, method, path, body)).toMatchObject({
      status: 409,
      body: { error: { code: "conflict" } },
    });
  });

  it.each([
    [{ priceAmount: "ten" }, "Offer price amount must be a valid decimal within the supported money range."],
    [{ priceAmount: "0" }, "Offer price amount must be greater than zero."],
    [{ priceCurrencyCode: "dollars" }, "Offer price currency code must be a three-letter ISO-4217 code."],
    [{ quantityRequested: 0 }, "Offer quantity requested must be a positive whole number."],
    [{ productId: "cat_1::other" }, "Offer product id does not match the selected options."],
    [{ shippingDestinationSnapshot: { ...address, city: "" } }, /^Shipping destination .*is required\.$/],
    [{ offerId: "lst_1" }, /offerId/],
  ])("refuses to submit %j in words the buyer can use", async (change, message) => {
    expect(await send(offerService().services, "POST", "/offers/submitted", { ...request, ...change })).toMatchObject({
      status: 400,
      body: {
        error: {
          code: "validation_failed",
          message: typeof message === "string" ? message : expect.stringMatching(message),
        },
      },
    });
  });

  it.each([
    [null, "Catalog item not found."],
    ["archived", "Offers may only reference active catalog items."],
  ])("refuses an Offer on an item that is %s", async (status, message) => {
    expect(await send(offerService(status).services, "POST", "/offers/submitted", request)).toEqual({
      status: 400,
      body: { error: { code: "validation_failed", message } },
    });
  });

  it("refuses to decline an Offer that is not a match, and a decline without a body", async () => {
    const { services } = offerService();
    expect(await send(services, "POST", "/offers/matches/off_1/decline", { attemptId: request.attemptId })).toEqual({
      status: 400,
      body: { error: { code: "validation_failed", message: "Offer not found." } },
    });
    for (const body of ["", "{}"])
      expect(await send(services, "POST", "/offers/matches/off_1/decline", body)).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_attempt" } },
      });
  });

  const attemptId = request.attemptId;
  it.each([
    ["POST", "/offers/submitted", { ...request, productId: "cat_1:: 2" }, "product ID"],
    ["POST", "/offers/submitted", { ...request, productId: undefined }, "product ID"],
    ["POST", "/offers/submitted", { ...request, catalogItemId: "cat_1\u0000" }, "item ID"],
    ["POST", "/offers/submitted", { ...request, offerId: "off_1 2" }, "offer ID"],
    ["PATCH", "/offers/submitted/off_1%202/price", request, "offer ID"],
    ["POST", "/offers/submitted/off_1%00/pause", {}, "offer ID"],
    ["POST", "/offers/submitted/bulk", { action: "pause", offerIds: ["off_1", "off_1 2"] }, "offer ID"],
    ["GET", "/offers/matches/off_1/terms-preview?listingId=lst_1%00", undefined, "listing ID"],
    ["POST", "/offers/matches/off_1%202/accept", { sourceActionKey: attemptId, listingId: "lst_1" }, "offer ID"],
    ["POST", "/offers/matches/off_1/accept", { sourceActionKey: attemptId, listingId: "lst_1 2" }, "listing ID"],
    ["POST", "/offers/matches/off_1%202/decline", { attemptId }, "offer ID"],
  ])("refuses at %s %s an id with a character no id has (%#)", async (method, path, body, named) => {
    expect(await send(offerService().services, method, path, body)).toEqual({
      status: 400,
      body: {
        error: { code: "validation_failed", message: `That ${named} isn't valid. Check it and try again.` },
      },
    });
  });

  it.each([
    ["POST", "/offers/submitted"],
    ["PATCH", "/offers/submitted/off_1/price"],
    ["POST", "/offers/matches/off_1/accept"],
    ["POST", "/offers/matches/off_1/decline"],
  ])("refuses at %s %s a body it cannot read, and stores nothing", async (method, path) => {
    const { eventStore, services } = offerService();
    for (const body of ['{"attemptId":"offer_refusal_attempt_0001","pri', "null", "[]"])
      expect([body, await send(services, method, path, body)]).toEqual([
        body,
        {
          status: 400,
          body: {
            error: {
              code: "validation_failed",
              message: "We couldn't read this request, so nothing was changed. Check it and try again.",
            },
          },
        },
      ]);
    expect(await eventStore.readAll()).toEqual([]);
  });

  it("refuses a bulk change whose body it cannot read", async () => {
    for (const body of ["null", "[]", "{"])
      expect([body, (await send(offerService().services, "POST", "/offers/submitted/bulk", body)).status]).toEqual([
        body,
        400,
      ]);
  });

  it("names no stored data for an Offer event it does not know", async () => {
    const { eventStore, services } = offerService();
    await eventStore.appendToStream({
      streamId: "marketplace.offer-off_1",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: "marketplace.offer.from-a-later-release", payload: { line1: "1 Private Street" } }],
    });
    const answer = await send(services, "PATCH", "/offers/submitted/off_1/price", request);
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "history_incomplete" } } });
    expect(JSON.stringify([answer.body, vi.mocked(console.error).mock.calls])).not.toContain("Private Street");
  });
});
