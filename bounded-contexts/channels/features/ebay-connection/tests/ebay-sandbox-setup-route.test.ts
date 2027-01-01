import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { buildChannelsApi, type ChannelsApiEnv } from "../../../api";
import { createChannelsServicesForTest } from "../../../tests/channels-services-test-support";
import { testContext } from "../../connections/tests/test-support";
import { EbaySetupError } from "../domain/setup-material";
import { readSetupLists } from "../api/setup-listing";
import { choice, grant, setupRead } from "./setup-fixtures";

function harness(permissions = ["channels.view", "channels.manage"]) {
  const services = createChannelsServicesForTest();
  const load = vi.spyOn(services.ebaySellerSetup!, "load");
  const select = vi.spyOn(services.ebaySellerSetup!, "select");
  const listingMatches = vi.spyOn(services.ebaySellerSetup!, "listingMatches");
  const app = new Hono<ChannelsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", { accountId: "acc_owner", permissions });
    c.set("context", testContext);
    await next();
  });
  app.route("/", buildChannelsApi(services));
  const path = "/ebay/connections/synthetic-connection/setup";
  const post = (body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { services, app, path, post, load, select, listingMatches };
}

describe("cards whose eBay listing is gone", () => {
  const answer = { itemId: "item-1", seen: null, confirm: true };
  const post = { method: "POST", body: JSON.stringify(answer), headers: { "content-type": "application/json" } };
  function cardHarness(permissions: string[]) {
    const test = harness(permissions);
    const missingCards = vi
      .spyOn(test.services.ebayCardOrigins, "missingCards")
      .mockResolvedValue({ total: 0, cards: [] });
    const confirmStillHere = vi
      .spyOn(test.services.ebayCardOrigins, "confirmStillHere")
      .mockResolvedValue({ total: 0, cards: [] });
    return { ...test, missingCards, confirmStillHere };
  }

  it.each([
    ["channels.view", 403, 403],
    ["listings.manage", 403, 403],
    ["channels.view,channels.manage", 200, 403],
    ["channels.view,channels.manage,listings.manage", 200, 200],
  ])("with %s answers %i to reading and %i to the seller's word", async (held, read, write) => {
    const { app, missingCards, confirmStillHere } = cardHarness(held.split(","));
    expect((await app.request("/ebay/missing-cards")).status).toBe(read);
    expect((await app.request("/ebay/missing-cards", post)).status).toBe(write);
    expect(missingCards.mock.calls).toEqual(read === 200 ? [["acc_owner"]] : []);
    expect(confirmStillHere.mock.calls).toEqual(write === 200 ? [["acc_owner", answer]] : []);
  });
});

describe("eBay sales routes", () => {
  const path = "/ebay/connections/synthetic-connection";
  const target = { accountId: "acc_owner", connectionId: "synthetic-connection" };
  const sales = {
    access: true,
    listings: 2,
    readThrough: "2026-12-20T10:00:00.000Z",
    problem: null,
    toCheck: { count: 0, orders: [] },
  };
  const answer = { orderId: "11-1", lineItemId: "22", outcome: "handled" };
  const post = {
    method: "POST",
    body: JSON.stringify(answer),
    headers: { "content-type": "application/json" },
  };
  function salesHarness(permissions: string[]) {
    const test = harness(permissions);
    vi.spyOn(test.services.ebayConnection!, "detail").mockResolvedValue({
      ...target,
      environment: "sandbox",
      status: "active",
      capabilities: [],
      remoteRevocation: null,
    } as never);
    const salesStatus = vi.spyOn(test.services.ebayOrders, "salesStatus").mockResolvedValue(sales);
    const answerOrder = vi.spyOn(test.services.ebayOrders, "answerOrder").mockResolvedValue(sales);
    return { ...test, salesStatus, answerOrder };
  }
  it("shows sales only to someone who may see orders", async () => {
    const reader = salesHarness(["channels.view", "orders.view"]);
    expect(await (await reader.app.request(path)).json()).toMatchObject({ status: "active", sales });
    expect(reader.salesStatus).toHaveBeenCalledExactlyOnceWith(target);
    const other = salesHarness(["channels.view", "channels.manage"]);
    expect(await (await other.app.request(path)).json()).toMatchObject({ status: "active", sales: null });
    expect(other.salesStatus).not.toHaveBeenCalled();
  });
  it("takes an answer only from someone who may see and change orders and change channels, for their own account", async () => {
    for (const permissions of [
      ["channels.view", "orders.view", "orders.manage"],
      ["channels.view", "channels.manage", "orders.view"],
      ["channels.view", "channels.manage", "orders.manage"],
    ]) {
      const test = salesHarness(permissions);
      expect((await test.app.request(`${path}/orders/checked`, post)).status).toBe(403);
      expect(test.answerOrder).not.toHaveBeenCalled();
    }
    const test = salesHarness(["channels.view", "channels.manage", "orders.view", "orders.manage"]);
    const response = await test.app.request(`${path}/orders/checked`, post);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ sales });
    expect(test.answerOrder).toHaveBeenCalledExactlyOnceWith(target, answer);
  });
});

describe("new eBay listing routes", () => {
  const path = "/ebay/connections/synthetic-connection/new-listings";
  const target = { accountId: "acc_owner", connectionId: "synthetic-connection" };
  const post = {
    method: "POST",
    body: JSON.stringify({ listings: "ready" }),
    headers: { "content-type": "application/json" },
  };
  function listingHarness(permissions?: string[]) {
    const test = harness(permissions);
    const newListings = vi.spyOn(test.services.ebayNewListings, "newListings");
    return { ...test, newListings };
  }
  it("requires management access before reading or listing", async () => {
    const test = listingHarness(["channels.view"]);
    expect((await test.app.request(path)).status).toBe(403);
    expect((await test.app.request(path, post)).status).toBe(403);
    expect(test.newListings).not.toHaveBeenCalled();
  });
  it("lists for the signed-in account and says when there was nothing to list", async () => {
    const test = listingHarness();
    const nothing = { count: 0, items: [] };
    const view = { needs: null, ready: nothing, waiting: nothing, refused: nothing, problems: [], withoutPhoto: 0 };
    test.newListings.mockResolvedValue(view);
    const read = await test.app.request(path);
    expect(read.headers.get("Cache-Control")).toBe("no-store");
    expect(await read.json()).toEqual(view);
    expect(test.newListings).toHaveBeenLastCalledWith(target);
    expect((await test.app.request(path, post)).status).toBe(200);
    expect(test.newListings).toHaveBeenLastCalledWith(target, { value: { listings: "ready" }, context: testContext });
    test.newListings.mockRejectedValue(new EbaySetupError("generation-conflict"));
    const refused = await test.app.request(path, post);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "generation-conflict" } });
  });
});

describe("eBay existing offer routes", () => {
  const path = "/ebay/connections/synthetic-connection/listing-matches";
  const post = {
    method: "POST",
    body: JSON.stringify({ intent: "scan" }),
    headers: { "content-type": "application/json" },
  };
  it("requires management access before reading or linking offers", async () => {
    const test = harness(["channels.view"]);
    expect((await test.app.request(path)).status).toBe(403);
    expect((await test.app.request(path, post)).status).toBe(403);
    expect(test.listingMatches).not.toHaveBeenCalled();
  });
  it("binds the authenticated account and returns the durable receipt before the result is ready", async () => {
    const test = harness();
    const target = { accountId: "acc_owner", connectionId: "synthetic-connection" };
    const summary = { summary: true, needsAccess: false, linked: 0, held: true };
    const screen = {
      found: 0,
      needsAccess: false,
      linked: 0,
      pending: 0,
      needsReview: 0,
      untouched: 0,
      rows: [],
      priceChanges: 0,
      quantityChanges: 0,
      unknown: 0,
      proof: "a".repeat(64),
      held: false,
      canReview: false,
      legacy: { census: "complete" as const, adoptable: 0, rows: [] },
    };
    const receipt = { state: "checking" as const, checked: 0, total: null };
    test.listingMatches.mockResolvedValueOnce(summary).mockResolvedValueOnce(receipt).mockResolvedValue(screen);
    expect(await (await test.app.request(path)).json()).toEqual(summary);
    expect(test.listingMatches).toHaveBeenCalledExactlyOnceWith(target);
    const response = await test.app.request(path, post);
    expect(await response.json()).toEqual(receipt);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(test.listingMatches).toHaveBeenLastCalledWith(target, { value: { intent: "scan" }, context: testContext });
    expect(await (await test.app.request(path)).json()).toEqual(screen);
    expect(test.listingMatches).toHaveBeenLastCalledWith(target);
    test.listingMatches.mockRejectedValue(new Error("private observation"));
    const refused = await test.app.request(path, post);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "unavailable" } });
  });
});

describe("ebay-sandbox-setup-route", () => {
  it("loads seller setup for the authenticated account and requested connection", async () => {
    const test = harness();
    const setup = {
      selection: null,
      lists: await readSetupLists(grant(), setupRead),
      problems: [],
      rechecking: false,
      canCreateLocations: true,
    };
    test.load.mockResolvedValue(setup);

    const response = await test.app.request(test.path);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(setup);
    expect(test.load).toHaveBeenCalledExactlyOnceWith({
      accountId: "acc_owner",
      connectionId: "synthetic-connection",
    });
    expect(test.select).not.toHaveBeenCalled();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("selects seller setup with the submitted choices and request context", async () => {
    const test = harness();
    const command = choice();
    const selection = {
      connectionId: "synthetic-connection",
      setupGeneration: 1,
      policies: command.policies.map((item) => ({ ...item, materialFingerprint: `v1:${"a".repeat(64)}` })),
      locationPairs: command.locationPairs.map((item) => ({ ...item, materialFingerprint: `v1:${"b".repeat(64)}` })),
    };
    const result = { selection, status: "active" as const };
    test.select.mockResolvedValue(result);

    const response = await test.post(command);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(test.select).toHaveBeenCalledExactlyOnceWith(
      { accountId: "acc_owner", connectionId: "synthetic-connection" },
      command,
      testContext,
    );
    expect(test.load).not.toHaveBeenCalled();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("returns a closed conflict response when setup selection is refused", async () => {
    const test = harness();
    test.select.mockRejectedValue(new EbaySetupError("generation-conflict"));

    const response = await test.post(choice());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "generation-conflict" } });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("custom label routes", () => {
  const path = "/ebay/connections/synthetic-connection/listing-labels";
  const target = { accountId: "acc_owner", connectionId: "synthetic-connection" };
  const post = {
    method: "POST",
    body: JSON.stringify({ intent: "read" }),
    headers: { "content-type": "application/json" },
  };
  it("requires management access before reading a list or confirming one", async () => {
    const test = harness(["channels.view"]);
    const listingLabels = vi.spyOn(test.services.ebayListingLabels, "listingLabels");
    expect((await test.app.request(path)).status).toBe(403);
    expect((await test.app.request(path, post)).status).toBe(403);
    expect(listingLabels).not.toHaveBeenCalled();
  });
  it("works for the signed-in account, and offers and takes nothing where labels are off", async () => {
    const test = harness();
    // The setting is absent here, as it is wherever nobody turned it on.
    const read = await test.app.request(path);
    expect(read.headers.get("Cache-Control")).toBe("no-store");
    expect(await read.json()).toEqual({ enabled: false });
    const off = await test.app.request(path, post);
    expect([off.status, await off.json()]).toEqual([409, { error: { code: "unavailable" } }]);
    const listingLabels = vi.spyOn(test.services.ebayListingLabels, "listingLabels");
    listingLabels.mockRejectedValue(new EbaySetupError("generation-conflict"));
    const refused = await test.app.request(path, post);
    expect([refused.status, await refused.json()]).toEqual([409, { error: { code: "generation-conflict" } }]);
    expect(listingLabels).toHaveBeenLastCalledWith(target, { value: { intent: "read" }, context: testContext });
  });
});

describe("routes for photos from eBay listings", () => {
  const path = "/ebay/connections/synthetic-connection/listing-photos";
  const target = { accountId: "acc_owner", connectionId: "synthetic-connection" };
  const everything = ["channels.view", "channels.manage", "inventory.manage", "listings.manage"];
  const value = { intent: "bring", listingIds: ["110000000001"] };
  const post = { method: "POST", body: JSON.stringify(value), headers: { "content-type": "application/json" } };
  it.each([
    [["channels.view"], 403, 403],
    [["channels.view", "channels.manage"], 200, 403],
    [["channels.view", "channels.manage", "inventory.manage"], 200, 403],
    [["channels.view", "channels.manage", "listings.manage"], 200, 403],
    [everything, 200, 200],
  ])("with %j answers a look with %i and a change with %i", async (permissions, look, change) => {
    const test = harness(permissions);
    const listingPhotos = vi
      .spyOn(test.services.ebayListingPhotos, "listingPhotos")
      .mockResolvedValue({ enabled: false });
    expect((await test.app.request(path)).status).toBe(look);
    expect((await test.app.request(path, post)).status).toBe(change);
    expect(listingPhotos).toHaveBeenCalledTimes([look, change].filter((status) => status === 200).length);
  });
  it("works for the signed-in account and one page at a time, and offers nothing where the setting is off", async () => {
    const test = harness(everything);
    const read = await test.app.request(path);
    expect(read.headers.get("Cache-Control")).toBe("no-store");
    expect(await read.json()).toEqual({ enabled: false });
    const off = await test.app.request(path, post);
    expect([off.status, await off.json()]).toEqual([409, { error: { code: "unavailable" } }]);
    const listingPhotos = vi
      .spyOn(test.services.ebayListingPhotos, "listingPhotos")
      .mockResolvedValue({ enabled: false });
    await test.app.request(path + "?page=3");
    expect(listingPhotos).toHaveBeenLastCalledWith(target, 3);
    await test.app.request(path, post);
    expect(listingPhotos).toHaveBeenLastCalledWith(target, 1, { value, context: testContext });
    listingPhotos.mockClear();
    for (const query of ["?page=0", "?page=x", "?page=1&page=2", "?account=other"]) {
      const refused = await test.app.request(path + query);
      expect([refused.status, await refused.json()]).toEqual([409, { error: { code: "invalid-request" } }]);
    }
    expect(listingPhotos).not.toHaveBeenCalled();
  });
});

describe("routes for stock from eBay listings", () => {
  const path = "/ebay/connections/synthetic-connection/listing-stock";
  const target = { accountId: "acc_owner", connectionId: "synthetic-connection" };
  const post = {
    method: "POST",
    body: JSON.stringify({ intent: "read" }),
    headers: { "content-type": "application/json" },
  };
  it.each([
    [["channels.view"], 403, 403],
    [["channels.view", "channels.manage"], 200, 403],
    [["channels.view", "channels.manage", "inventory.manage"], 200, 403],
    [["channels.view", "channels.manage", "listings.manage"], 200, 403],
    [["channels.view", "channels.manage", "inventory.manage", "listings.manage"], 200, 200],
  ])("with %j answers a look with %i and an order with %i", async (permissions, look, order) => {
    const test = harness(permissions);
    const listingStock = vi.spyOn(test.services.ebayListingStock, "listingStock").mockResolvedValue({ enabled: false });
    expect((await test.app.request(path)).status).toBe(look);
    expect((await test.app.request(path, post)).status).toBe(order);
    expect(listingStock).toHaveBeenCalledTimes([look, order].filter((status) => status === 200).length);
  });
  it("works for the signed-in account, and offers and takes nothing where the setting is off", async () => {
    const test = harness(["channels.view", "channels.manage", "inventory.manage", "listings.manage"]);
    const read = await test.app.request(path);
    expect(read.headers.get("Cache-Control")).toBe("no-store");
    expect(await read.json()).toEqual({ enabled: false });
    const off = await test.app.request(path, post);
    expect([off.status, await off.json()]).toEqual([409, { error: { code: "unavailable" } }]);
    const listingStock = vi.spyOn(test.services.ebayListingStock, "listingStock");
    listingStock.mockRejectedValue(new EbaySetupError("generation-conflict"));
    const refused = await test.app.request(path, post);
    expect([refused.status, await refused.json()]).toEqual([409, { error: { code: "generation-conflict" } }]);
    expect(listingStock).toHaveBeenLastCalledWith(target, { value: { intent: "read" }, context: testContext });
  });
});
