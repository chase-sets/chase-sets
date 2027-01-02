import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@chase-sets/localization";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { MarketplaceApiEnv } from "../../../api";
import { createMarketplaceServices } from "../../../support/runtime-support/services";
import { initialMarketplaceListingState } from "../domain/domain";
import { sendListingCommandsWithFreshAttempts } from "../tests/listing-attempt-test-support";
import { storeThatLosesAnswers } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { createAccountListingRoutes, createPublicListingRoutes } from "./route";
import { createMarketplaceListingRuntime } from "./runtime";

const guest = { "x-marketplace-anonymous-listing-draft-id": "anon_seller" };
const draft = {
  sourcePath: "/items/one",
  catalogItemId: "cat_1",
  productId: "cat_1::",
  priceAmount: "10.00",
  priceCurrencyCode: "USD",
  quantityCap: 1,
};
const refused = {
  error: {
    code: "listing_command_rejected",
    message: t("marketplace.features.listings.api.route.error.commandRejected"),
  },
};
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
};

const {
  publicationScope: _publicationScope,
  nativeVisibility: _nativeVisibility,
  nativeFeeState: _nativeFeeState,
  ...listingState
} = initialMarketplaceListingState;
const feeLock = {
  unitCount: 1,
  terms: {
    marketplaceSalesFeePercentageBps: 500,
    marketplaceSalesFeeFixedAmount: "0.00",
    marketplaceSalesFeeCapAmount: null,
    shippingAllowancePercentageBps: 500,
    termsScheduleId: null,
    termsAgreementId: null,
    termsResolvedAt: "2026-01-01T00:00:00.000Z",
  },
  marketplaceSalesFeeUnitAmount: "0.50",
  sellerNetUnitAmount: "9.50",
  feeQuoteFingerprint: "fixture",
};

/** The real Listing service behind its routes, on a database that answers `rows`. */
async function listingApp(rows: (sql: string) => unknown[] = () => [], fixedFee = "0.00") {
  const { eventStore } = createInMemoryEventStore();
  await eventStore.appendToStream({
    streamId: "marketplace.listing-lst_1",
    expectedVersion: "no_stream",
    context,
    events: [
      {
        eventType: "marketplace.listing.created",
        payload: {
          ...listingState,
          listingId: "lst_1",
          accountId: "acc_seller",
          inventoryItemId: "inv_1",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          feeLocks: [{ ...feeLock, terms: { ...feeLock.terms, marketplaceSalesFeeFixedAmount: fixedFee } }],
        },
      },
    ],
  });
  const db = {
    query: vi.fn(async (sql: string) => ({ rows: rows(sql) as never[], rowCount: 0 })),
    connect: async () => {
      throw new Error("Unexpected transaction");
    },
  };
  const { eventStore: store, loseNextAnswer, arrive } = storeThatLosesAnswers(eventStore);
  const listings = createMarketplaceListingRuntime({
    db,
    eventStore: store,
    commercialTermsResolver: createMarketplaceServices(db).commercialTermsResolver,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
  });
  const app = sendListingCommandsWithFreshAttempts(new Hono<MarketplaceApiEnv>());
  app.onError(errorHandler);
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_test",
      tenantId: "tnt_test",
      userId: "usr_seller",
      accountId: "acc_seller",
      membershipId: "mbr_test",
      roleKey: "owner",
      permissions: ["listings.view", "listings.manage"],
    });
    c.set("context", context);
    await next();
  });
  app.route("/account", createAccountListingRoutes(listings));
  app.route("/", createPublicListingRoutes(listings));
  return { app, eventStore, loseNextAnswer, arrive };
}

async function post(path: string, body: unknown, rows?: (sql: string) => unknown[]) {
  const { app } = await listingApp(rows);
  const response = await app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...guest },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("Listing refusals a seller can put right", () => {
  it.each([
    ["a price that is not money", { priceAmount: "ten" }],
    ["a price of nothing", { priceAmount: "0" }],
    ["no quantity", { quantityCap: 0 }],
    ["more units than can be kept", { quantityCap: 2_147_483_648 }],
    ["part of a card as a purchase limit", { purchaseLimits: { maxUnitsPerOrder: 1.5 } }],
    ["a page on another site", { sourcePath: "//elsewhere.example" }],
    ["no item", { catalogItemId: " " }],
  ])("refuses a saved draft with %s", async (_case, change) => {
    expect(await post("/guest/listing-draft-intents", { ...draft, ...change })).toEqual({ status: 400, body: refused });
  });

  it("refuses one saved draft too many", async () => {
    const rows = (sql: string) => (sql.includes("count(*)") ? [{ count: "1000000" }] : []);
    expect(await post("/guest/listing-draft-intents", draft, rows)).toEqual({ status: 400, body: refused });
  });

  it("refuses to claim a saved draft that is gone", async () => {
    expect(await post("/account/listing-draft-intents/ldi_1/claim", {})).toEqual({ status: 400, body: refused });
  });

  it.each([
    ["/account/listings/preview", "ten"],
    ["/account/listings/preview", "0"],
    ["/terms/public-standard/listing-preview", ""],
    ["/terms/public-standard/listing-preview", "-1.00"],
    ["/account/listings/lst_1/price", "ten"],
    ["/account/listings/lst_1/price", "10.001"],
  ])("refuses at %s the price '%s'", async (path, priceAmount) => {
    expect(await post(path, { priceAmount, priceCurrencyCode: "USD" })).toEqual({ status: 400, body: refused });
  });

  it("refuses more open orders than can be kept", async () => {
    expect(await post("/account/order-capacity", { maxOpenOrders: 2_147_483_648 })).toMatchObject({
      status: 400,
      body: { error: { code: "order_capacity_invalid" } },
    });
  });

  it("refuses a price that its own sales fee would use up", async () => {
    const { app, eventStore } = await listingApp(undefined, "0.30");
    const before = await eventStore.readAll();
    const response = await app.request("/account/listings/lst_1/price", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ priceAmount: "0.01", priceCurrencyCode: "USD" }),
    });
    expect([response.status, await response.json()]).toEqual([
      400,
      {
        error: {
          code: "listing_price_below_fee",
          message: "The sales fee is more than this price, so a sale would cost you money. Enter a higher price.",
        },
      },
    ]);
    expect(await eventStore.readAll()).toEqual(before);
  });

  it.each([
    ["an id with a character no id has", "lst_1 2", 400, "listing_request_id_invalid"],
    ["an id that is not text", 7, 400, "listing_request_id_invalid"],
    ["a listing there is none of", "lst_2", 404, "listing_not_found"],
  ])("refuses to check a price for %s", async (_case, listingId, status, code) => {
    expect(await post("/account/listings/preview", { priceAmount: "10.00", listingId })).toMatchObject({
      status,
      body: { error: { code } },
    });
  });

  it("refuses to check a price that the listing's own sales fee would use up, as saving it is refused", async () => {
    const { app } = await listingApp(undefined, "0.30");
    for (const [path, body] of [
      ["/account/listings/preview", { priceAmount: "0.01", listingId: "lst_1" }],
      ["/account/listings/lst_1/price", { priceAmount: "0.01", priceCurrencyCode: "USD" }],
    ] as const) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect([response.status, (await response.json()).error.code]).toEqual([400, "listing_price_below_fee"]);
    }
  });

  it("still answers a plain 500 when a good price has no fee terms", async () => {
    expect(await post("/account/listings/preview", { priceAmount: "10.00" })).toMatchObject({
      status: 500,
      body: { error: { code: "internal_error" } },
    });
  });
});

describe("a seller command that names nothing", () => {
  const listingCommands = [
    ["POST", "price"],
    ["POST", "quantity-cap"],
    ["POST", "purchase-limits"],
    ["POST", "certification-number"],
    ["POST", "publish"],
    ["POST", "pause"],
    ["POST", "withdraw"],
    ["POST", "photos/reorder"],
    ["POST", "photos/views"],
    ["POST", "photos/lpho_1/classify"],
    ["DELETE", "photos/lpho_1"],
  ] as const;
  const fields: Record<string, unknown> = {
    price: { priceAmount: "12.00", priceCurrencyCode: "USD" },
    "certification-number": { certificationNumber: "123" },
  };

  it.each(listingCommands)("refuses at %s %s a listing id with a character no id has", async (method, command) => {
    const { app } = await listingApp();
    for (const id of ["lst_1%202", "lst_1%00"]) {
      const response = await app.request(`/account/listings/${id}/${command}`, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(method === "DELETE" ? {} : { body: JSON.stringify(fields[command] ?? {}) }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "listing_request_id_invalid",
          message: t("marketplace.features.listings.api.route.error.idInvalid"),
        },
      });
    }
  });

  it.each([
    "/account/listings",
    "/account/listings/preview",
    "/account/listings/evidence-readiness/preview",
    "/account/listings/prices/bulk",
    "/account/listings/batch",
    "/account/listings/lst_1/price",
    "/account/listings/lst_1/quantity-cap",
    "/account/listings/lst_1/purchase-limits",
    "/account/listings/lst_1/publish",
    "/account/listings/lst_1/pause",
    "/account/listings/lst_1/withdraw",
    "/account/listings/lst_1/photos/reorder",
    "/account/listings/lst_1/photos/views",
    "/account/listings/lst_1/photos/lpho_1/classify",
    "/account/listing-availability/disable",
    "/account/listing-availability/enable",
    "/account/listing-availability/away-window",
    "/account/order-capacity",
    "/guest/listing-draft-intents",
    "/terms/public-standard/listing-preview",
  ])("refuses at %s a body it cannot read, and stores nothing", async (path) => {
    const { app, eventStore } = await listingApp();
    const before = await eventStore.readAll();
    for (const body of ['{"reasonCategory":"travel","availableAg', "null", "[]"]) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...guest, "Idempotency-Key": "seller_unread_body_0001" },
        body,
      });
      expect([body, response.status, await response.json()]).toEqual([
        body,
        400,
        {
          error: {
            code: "validation_failed",
            message: "We couldn't read this request, so nothing was changed. Check it and try again.",
          },
        },
      ]);
    }
    expect(await eventStore.readAll()).toEqual(before);
  });

  it.each([
    ["/account/listing-availability/disable", 200],
    ["/account/listing-availability/enable", 200],
    ["/account/listings/lst_1/withdraw", 200],
    // The fixture is a draft, which these two refuse for reasons of their own.
    ["/account/listings/lst_1/pause", "listing_command_rejected"],
    ["/account/listings/lst_1/publish", "listing_command_rejected"],
  ])("still takes %s without a body", async (path, expected) => {
    for (const body of [undefined, "", " \n"]) {
      const { app } = await listingApp();
      const response = await app.request(path, {
        method: "POST",
        headers: { "Idempotency-Key": "seller_absent_body_0001" },
        body,
      });
      const answer = await response.json();
      expect(response.status === 200 ? 200 : answer.error.code).toBe(expected);
    }
  });
});
describe("two different changes at the same moment", () => {
  it.each([
    ["price", (n: number) => ({ priceAmount: `1${n}.00`, priceCurrencyCode: "USD" })],
    ["purchase-limits", (n: number) => ({ purchaseLimits: { [n === 1 ? "maxUnitsPerOrder" : "maxUnitsPerDay"]: 1 } })],
    ["withdraw", () => ({})],
  ] as const)("asks the later of two to look again: %s", async (command, fields) => {
    const { app, eventStore } = await listingApp();
    const before = (await eventStore.readAll()).length;
    const answers = await Promise.all(
      [1, 2].map(async (n) => {
        const response = await app.request(`/account/listings/lst_1/${command}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": `seller_same_moment_000${n}` },
          body: JSON.stringify(fields(n)),
        });
        return { status: response.status, body: await response.json() };
      }),
    );
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(answers.find((answer) => answer.status === 409)!.body).toEqual({
      error: {
        code: "listing_changed",
        message: "Something changed while we were saving, so your change wasn't made. Check it and try again.",
      },
    });
    expect(await eventStore.readAll()).toHaveLength(before + 1);
  });
});

describe("a change whose answer from the database was lost", () => {
  const changes = [
    ["listings/lst_1/price", { priceAmount: "12.00", priceCurrencyCode: "USD" }],
    ["listings/lst_1/purchase-limits", { purchaseLimits: { maxUnitsPerOrder: 1 } }],
    ["listings/lst_1/withdraw", {}],
    ["listing-availability/disable", {}],
    ["order-capacity", { maxOpenOrders: 3 }],
  ] as const;

  it.each(changes)("is never said not to be made, and is made once when sent again: %s", async (path, body) => {
    const { app, eventStore, loseNextAnswer, arrive } = await listingApp();
    const before = (await eventStore.readAll()).length;
    const send = async () => {
      const response = await app.request(`/account/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "seller_lost_answer_0001" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    loseNextAnswer("under way");
    expect(await send()).toMatchObject({ status: 500, body: { error: { code: "internal_error" } } });
    await arrive();
    expect((await send()).status).toBe(200);
    expect(await eventStore.readAll()).toHaveLength(before + 1);
  });

  it("is unknown in a batch too, and made once when the batch is sent again", async () => {
    const { app, eventStore, loseNextAnswer, arrive } = await listingApp();
    const ofListing = () => eventStore.readStream({ streamId: "marketplace.listing-lst_1" });
    const before = (await ofListing()).length;
    const send = async () => {
      const response = await app.request("/account/listings/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "seller_lost_answer_0002" },
        body: JSON.stringify({
          batchId: "seller_lost_answer_0002",
          family: "listing.withdraw",
          listingIds: ["lst_1"],
        }),
      });
      return ((await response.json()) as { items: { outcome: string }[] }).items.map(({ outcome }) => outcome);
    };
    loseNextAnswer("under way");
    expect(await send()).toEqual(["unknown"]);
    await arrive();
    expect(await send()).toEqual(["succeeded"]);
    expect(await ofListing()).toHaveLength(before + 1);
  });
});

describe("what each of several photos shows, in one request", () => {
  const photo = (photoId: string, sortOrder: number, picture = photoId, view: string | null = null) => ({
    photoId,
    status: "active",
    assetSet: { sourceHash: picture, source: { width: 900, height: 1200 }, variants: [] },
    altText: null,
    slotId: view,
    viewKind: view,
    capturedAt: null,
    uploadedAt: "2026-01-01T00:00:00.000Z",
    replacesPhotoId: null,
    sortOrder,
  });
  const shows = (photoId: string, view: string) => ({ photoId, slotId: view, viewKind: view });
  const both = [shows("lpho_2", "front"), shows("lpho_3", "back")];

  async function listingWith(photos: readonly object[]) {
    const { app, eventStore } = await listingApp();
    await eventStore.appendToStream({
      streamId: "marketplace.listing-lst_1",
      expectedVersion: 1,
      context,
      events: [{ eventType: "marketplace.listing.photos-added", payload: { evidence: photos } as never }],
    });
    const say = async (views: unknown) => {
      const response = await app.request("/account/listings/lst_1/photos/views", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ views }),
      });
      return { status: response.status, body: await response.json() };
    };
    const said = async () =>
      (await eventStore.readAll()).slice(2).map(({ eventType, payload }) => {
        const { photoId, slotId, viewKind } = payload as Record<string, unknown>;
        return [eventType, photoId, slotId, viewKind];
      });
    return { say, said };
  }
  const three = [photo("lpho_1", 0), photo("lpho_2", 1), photo("lpho_3", 2)];

  it("saves them all, and the same request again changes nothing", async () => {
    const { say, said } = await listingWith(three);
    const saved = { status: 200, body: { id: "lst_1", version: 4, status: "photos-classified" } };
    expect(await say(both)).toEqual(saved);
    const events = [
      ["marketplace.listing.photo-classified", "lpho_2", "front", "front"],
      ["marketplace.listing.photo-classified", "lpho_3", "back", "back"],
    ];
    expect(await said()).toEqual(events);
    expect(await say(both)).toEqual(saved);
    expect(await said()).toEqual(events);
  });

  it("stores two sends at the same moment once", async () => {
    const { say, said } = await listingWith(three);
    const answers = await Promise.all([say(both), say(both)]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(await said()).toHaveLength(2);
  });

  it("gives a view to another photo when the one that has it does not do", async () => {
    const { say, said } = await listingWith([photo("lpho_1", 0, "small", "front"), photo("lpho_2", 1)]);
    expect((await say([shows("lpho_2", "front")])).status).toBe(200);
    expect(await said()).toEqual([["marketplace.listing.photo-classified", "lpho_2", "front", "front"]]);
  });

  it.each([
    ["is not on the listing", three, [...both, shows("lpho_9", "slab")], "lpho_9", 409, "listing_photo_view_gone"],
    [
      "is the second for one view",
      three,
      [shows("lpho_1", "front"), shows("lpho_3", "front")],
      "lpho_3",
      400,
      "listing_photo_view_taken",
    ],
    [
      "is the same picture as another in the request",
      [photo("lpho_1", 0, "one"), photo("lpho_2", 1, "one")],
      [shows("lpho_1", "front"), shows("lpho_2", "back")],
      "lpho_1",
      400,
      "listing_photo_view_same_picture",
    ],
    [
      "is the picture another view has already",
      [photo("lpho_1", 0, "one", "back"), photo("lpho_2", 1, "one")],
      [shows("lpho_2", "front")],
      "lpho_2",
      400,
      "listing_photo_view_same_picture",
    ],
  ] as const)("saves nothing and names the photo that %s", async (_why, photos, views, photoId, status, code) => {
    const { say, said } = await listingWith(photos);
    expect(await say(views)).toEqual({
      status,
      body: { error: { code, message: expect.stringMatching(/nothing was saved/i), photoId } },
    });
    expect(await said()).toEqual([]);
  });

  it.each([
    [undefined],
    [[]],
    [[null]],
    [[...both, { photoId: "lpho_1" }]],
    [[shows("lpho_1", "front"), shows("lpho_1", "back")]],
    [[shows("lpho_1", "Not a view!")]],
    [Array.from({ length: 201 }, (_, index) => shows(`lpho_${index}`, `view-${index}`))],
  ])("refuses a request that does not say it once for each photo: %#", async (views) => {
    const { say, said } = await listingWith(three);
    expect(await say(views)).toEqual({ status: 400, body: refused });
    expect(await said()).toEqual([]);
  });
});

describe("a repeated seller command", () => {
  it.each([
    ["POST", "/account/listing-availability/disable", { reasonCategory: "travel" }],
    ["POST", "/account/listing-availability/enable", {}],
    [
      "POST",
      "/account/listing-availability/away-window",
      { reasonCategory: "travel", startsAt: "2099-10-01T00:00:00Z", endsAt: "2099-10-08T00:00:00Z" },
    ],
    ["POST", "/account/order-capacity", { maxOpenOrders: 3 }],
    ["DELETE", "/account/order-capacity", {}],
    ["POST", "/account/listings/lst_1/price", { priceAmount: "12.00", priceCurrencyCode: "USD" }],
    ["POST", "/account/listings/lst_1/withdraw", {}],
  ])("tells a page what to wait for at %s %s", async (method, path, body) => {
    const { app, eventStore } = await listingApp();
    if (path.endsWith("/enable"))
      await app.request("/account/listing-availability/disable", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "seller_setting_earlier_1" },
        body: JSON.stringify({ reasonCategory: "travel" }),
      });
    if (method === "DELETE")
      await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "seller_setting_earlier_1" },
        body: JSON.stringify({ maxOpenOrders: 3 }),
      });
    const send = () =>
      app.request(path, {
        method,
        headers: { "Content-Type": "application/json", "Idempotency-Key": "seller_setting_repeat_01" },
        ...(method === "DELETE" ? {} : { body: JSON.stringify(body) }),
      });
    const first = await send();
    expect(first.status).toBe(200);
    const stored = (await eventStore.readAll()).at(-1)!;
    const repeated = await send();
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(await first.json());
    expect(repeated.headers.get("Chase-Sets-Commit-Position")).toBe(stored.globalPosition);
    expect(repeated.headers.get("Chase-Sets-Commit-Event-Ids")).toContain(stored.eventId);
    expect(repeated.headers.get("Chase-Sets-Commit-Receipt")).toBeTruthy();
    expect((await eventStore.readAll()).at(-1)).toEqual(stored);
  });
});
