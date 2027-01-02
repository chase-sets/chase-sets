import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { runListingChangeProbe } from "./smoke-listing-changes.mjs";

const host = "https://marketplace.staging.chasesets.com";
const staging = {
  STRIPE_MONEY_SMOKE_ENVIRONMENT: "staging",
  SMOKE_LISTING_CHANGES: "true",
  SMOKE_LISTING_CHANGES_RETRY_MS: "1",
};
const registered = { accountId: "acc_smoke", email: "smoke@chasesets.test" };
const workflow = (name) => readFileSync(`.github/workflows/${name}`, "utf8");
const listings = "/api/marketplace/account/listings";
const away = "/api/marketplace/account/listing-availability";
const unlisted = "/api/marketplace/account/unlisted-stock";
const stock = "/api/inventory/items";
const pictures = "https://assets.staging.chasesets.com";
const bucket = "https://chase-sets-staging-catalog-assets.nyc3.digitaloceanspaces.com";
const evidence = "/api/marketplace/operations/return-intake/evidence";
const evidenceKey = "return-intake/a1b2/rie_1/c3d4.png";
const unanswered = "unanswered";

/** What a card's page tells of a listing. */
const offer = (id, { price = "17.99", graded = null, option = "chc_1" } = {}) => ({
  catalog_catalog_item_id: id,
  product_id: `${id}::`,
  selected_options: [{ dimensionId: "dim_1", optionId: option, label: "its condition" }],
  price_amount: price,
  price_currency_code: "USD",
  graded_card: graded,
});

const receiptOf = (sourceContextName) =>
  encodeURIComponent(JSON.stringify([{ sourceContextName, maxGlobalPosition: "7", eventIds: ["evt_1"] }]));

const webp = { "Content-Type": "image/webp" };
const answer = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

/**
 * An API that keeps the changes and finds one that it made under the same name. What it tells of them is one read late.
 * `refuse` may answer a request instead, and `lose` makes the change and loses the answer.
 */
async function run({
  env = {},
  baseUrl = host,
  account = registered,
  mayList = true,
  refuse = () => null,
  lose = () => false,
  offers = [
    offer("cat_graded", { graded: {} }),
    offer("cat_dear", { price: "389.00" }),
    offer("cat_mint", { option: "chc_seed_condition_mint" }),
    offer("cat_1"),
  ],
  receipt = receiptOf("marketplace"),
  hasAccount = true,
  isBehind = false,
  picturesAt = pictures,
  picture = () => new Response("webp", { headers: webp }),
  keep = () => answer({ attachment: { storageKey: evidenceKey } }, 201),
  evidencePicture = () => new Response("", { status: 403 }),
} = {}) {
  const asked = [];
  const loaded = [];
  const kept = [];
  const made = new Map();
  const shown = new Map();
  const shop = { status: "available", away_window_starts_at: null };
  const item = { units: 0 };
  const review = { status: "none", revision: 0, price: null };
  const listing = { id: null };
  const wasOnSale = [];
  const late = (key, told) => {
    const before = shown.get(key);
    shown.set(key, JSON.stringify(told));
    return before === undefined ? null : JSON.parse(before);
  };
  const change = (pathname, body, method) => {
    if (pathname === `${away}/away-window`) {
      const isFree = shop.status === "available" && shop.away_window_starts_at === null;
      if (method === "POST" && !isFree) return [{ error: { code: "command_rejected" } }, 409];
      shop.away_window_starts_at = method === "POST" ? body.startsAt : null;
      return [{ status: shop.status }];
    }
    if (pathname === `${away}/enable`) {
      shop.status = "available";
      shop.openedWith = item.units;
      return [{ status: "available" }];
    }
    if (pathname === unlisted) {
      Object.assign(review, { status: "pricing", revision: review.revision + 1 });
      return [{ review: { ...review } }];
    }
    if (pathname === `${unlisted}/prices`) {
      if (body.revision !== review.revision) return [{ error: { code: "review-changed" } }, 409];
      const [{ inventoryItemId, priceAmount }] = body.prices;
      Object.assign(review, { revision: review.revision + 1, price: { inventoryItemId, priceAmount } });
      return [{ review: { ...review } }];
    }
    if (pathname === `${away}/disable`) {
      shop.away_window_starts_at = null;
      shop.status = "unavailable";
      return [{ status: "unavailable" }, 200, receipt ? { "Chase-Sets-Commit-Receipt": receipt } : {}];
    }
    if (pathname === `${stock}/listing-stock/ensure`) {
      item.units = body.quantity;
      return [{ inventoryItemId: "inv_1" }, 201];
    }
    if (pathname === `${stock}/inv_1/adjustments`) {
      item.units += body.quantityDelta;
      return [{ id: "inv_1", status: "adjusted" }];
    }
    if (pathname === listings) {
      Object.assign(listing, {
        id: body.listingIdOverride,
        status: "draft",
        price_amount: body.priceAmount,
        quantity_cap: body.quantityCap,
        evidence: [],
      });
      return [{ id: listing.id, status: "draft" }, 201];
    }
    if (pathname === `${listings}/preview`) return [{ fee_quote_fingerprint: `the fee at ${body.priceAmount}` }];
    if (pathname === `${listings}/prices/bulk`) {
      const [{ listingId, priceAmount }] = body.updates;
      if (listingId === listing.id) listing.price_amount = priceAmount;
      return [{ items: [{ listingId, outcome: listingId === listing.id ? "applied" : "error" }] }];
    }
    if (pathname === `${listings}/batch`) {
      if (body.family === "listing.pause") listing.status = "paused";
      return [{ items: body.listingIds.map((targetId) => ({ targetId, outcome: "succeeded" })) }];
    }
    const [id, what, photoId] = pathname.slice(listings.length + 1).split("/");
    if (id !== listing.id) return [{ error: { code: "listing_not_found" } }, 404];
    if (what === "photos" && method === "POST") {
      const variants = ["thumbnail", "search-card"].map((role) => ({ role, publicUrl: `${picturesAt}/${role}.webp` }));
      listing.evidence = [{ photoId: "pho_1", status: "active", assetSet: { variants } }];
    }
    if (what === "photos" && method === "DELETE") {
      listing.evidence = listing.evidence.map((one) => (one.photoId === photoId ? { ...one, status: "removed" } : one));
    }
    if (what === "publish") {
      listing.status = "active";
      wasOnSale.push({ shop: shop.status, price: listing.price_amount });
    }
    if (what === "pause") listing.status = "paused";
    if (what === "withdraw") listing.status = "withdrawn";
    if (what === "purchase-limits") listing.max_units_per_order = body.maxUnitsPerOrder;
    if (what === "price") listing.price_amount = body.priceAmount;
    if (what === "quantity-cap") {
      if (body.feeQuoteFingerprint !== `the fee at ${listing.price_amount}`) {
        return [{ error: { code: "fee_quote_stale" } }, 409];
      }
      listing.quantity_cap = body.quantityCap;
    }
    return [{ id, status: what }];
  };
  const fetchImpl = async (url, init) => {
    const { pathname, origin } = new URL(url);
    const headers = new Headers(init.headers);
    if (pathname === evidence || pathname === `/${evidenceKey}`) {
      kept.push({ url, headers, body: init.body });
      return pathname === evidence ? keep() : evidencePicture(origin);
    }
    if (origin !== host) {
      loaded.push({ url, headers });
      return picture(origin);
    }
    const isForm = init.body instanceof FormData;
    const body = init.body && !isForm ? JSON.parse(init.body) : init.body;
    const times = asked.filter((one) => one.pathname === pathname && one.method === init.method).length;
    asked.push({ method: init.method, pathname, headers, body, signal: init.signal });
    const refused = refuse(pathname, init.method, times);
    if (refused === unanswered) throw new TypeError("words nobody should print");
    if (refused) return answer({ error: { code: refused[1], message: "words nobody should print" } }, refused[0]);
    if (init.method !== "GET") {
      const named = headers.get(pathname.startsWith(stock) ? "Inventory-Mutation-Attempt" : "Idempotency-Key");
      // The preview only asks, and a review and a photo have no attempts.
      const isUnnamed =
        pathname === `${listings}/preview` || pathname.startsWith(unlisted) || pathname.includes("/photos");
      if (isUnnamed) return answer(...change(pathname, body, init.method));
      const name = named ?? body?.batchId;
      if (!name) return answer({ error: { code: "invalid_attempt" } }, 400);
      if (!made.has(name)) made.set(name, change(pathname, body, init.method));
      if (lose(pathname, times)) throw new TypeError("words nobody should print");
      return answer(...made.get(name));
    }
    if (pathname === "/api/marketplace/items")
      return answer({ items: offers.map((one, slug) => ({ slug: `${slug}` })) });
    if (pathname.startsWith("/api/marketplace/items/")) {
      return answer({ market_listings: [offers[Number(pathname.split("/").at(-1))]] });
    }
    if (pathname === `/api/marketplace/accounts/${registered.accountId}`) {
      // Reads in order: no account yet, one without a name, the account, and then one that waits for the shop.
      if (!headers.has("Chase-Sets-Read-After-Write")) {
        if (times === 0) return answer({ error: { code: "not_found" } }, 404);
        return answer({
          account_id: registered.accountId,
          account_display_name: hasAccount && times > 1 ? "Smoke" : null,
        });
      }
      if (isBehind || times === 3) return answer({ error: { code: "projection_freshness_timeout" } }, 503);
      return answer({ account_id: registered.accountId, account_display_name: "Smoke" });
    }
    if (pathname === away) {
      return answer(late("shop", shop) ?? { status: "available", away_window_starts_at: null });
    }
    if (pathname === unlisted) {
      const told = { review: { ...review } };
      // A worker prices the stock after the first read.
      if (review.status === "pricing") Object.assign(review, { status: "ready", revision: review.revision + 1 });
      return answer(told);
    }
    if (pathname === `${unlisted}/items`) return answer({ items: review.price ? [review.price] : [] });
    if (pathname === "/api/marketplace/account/listing-inventory") {
      return answer({ items: late("stock", item) ? [{ item_id: "inv_1" }] : [] });
    }
    const told = pathname === `${listings}/${listing.id}` ? late("listing", listing) : null;
    return told ? answer(told) : answer({ error: { code: "not_found" } }, 404);
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await runListingChangeProbe(baseUrl, {
    env: { ...staging, ...env },
    fetchImpl,
    headers: new Headers({ Authorization: "Bearer session_smoke" }),
    adminHeaders: new Headers({ Authorization: "Bearer session_admin" }),
    registered: account,
    mayList,
  }).catch((error) => ({ error: error.message }));
  const warnings = warn.mock.calls.map(([line]) => line);
  warn.mockRestore();
  const changes = asked.filter(({ method }) => method !== "GET");
  return { result, asked, loaded, kept, changes, warnings, shop, item, listing, review, wasOnSale };
}
const steps = ({ changes, listing }) =>
  changes.map(({ pathname }) => pathname.replace(`${listings}/${listing.id}/`, "").replace(/^\/api\//, ""));
const endsWith = (ending, told) => (path) => (path.endsWith(ending) ? told : null);

describe("listing change probe", () => {
  it("lists a card of a shop that is away, changes the listing and leaves nothing on sale or in stock", async () => {
    const ran = await run();
    expect(ran.result).toEqual({
      status: "ok",
      readsUntilStocked: 2,
      readsUntilOnSale: 2,
      readsUntilChanged: 2,
      readsUntilPaused: 2,
      readsUntilBackOnSale: 2,
      readsUntilChangedTogether: 2,
    });
    expect(ran.warnings).toEqual([]);
    expect(steps(ran)).toEqual([
      "marketplace/account/listing-availability/away-window",
      "marketplace/account/listing-availability/away-window",
      "marketplace/account/listing-availability/disable",
      "marketplace/account/listing-availability/enable",
      "marketplace/account/listing-availability/disable",
      "inventory/items/listing-stock/ensure",
      "marketplace/account/unlisted-stock",
      "marketplace/account/unlisted-stock/prices",
      "marketplace/account/listings",
      "marketplace/account/listings",
      "photos",
      "photos/pho_1",
      "publish",
      "price",
      "marketplace/account/listings/preview",
      "quantity-cap",
      "purchase-limits",
      "pause",
      "publish",
      "marketplace/account/listings/prices/bulk",
      "marketplace/account/listings/batch",
      "withdraw",
      "inventory/items/inv_1/adjustments",
    ]);
    expect(ran.changes.slice(0, 2).map(({ method }) => method)).toEqual(["POST", "DELETE"]);
    expect(ran.review.price).toEqual({ inventoryItemId: "inv_1", priceAmount: "249.00" });
    expect(ran.listing).toMatchObject({
      status: "withdrawn",
      price_amount: "249.00",
      quantity_cap: 2,
      max_units_per_order: 1,
    });
    expect(ran.listing.id).toMatch(/^lst_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(ran.item.units).toBe(0);
    expect(ran.shop).toEqual({ status: "unavailable", away_window_starts_at: null, openedWith: 0 });
    expect(ran.wasOnSale).toEqual([
      { shop: "unavailable", price: "249.00" },
      { shop: "unavailable", price: "248.00" },
    ]);

    const [first, again] = ran.changes.filter(({ pathname }) => pathname === listings);
    expect(again.body).toEqual(first.body);
    expect(again.headers.get("Idempotency-Key")).toBe(first.headers.get("Idempotency-Key"));
  });

  it("takes a card that somebody sells ungraded and for less, so that it is never the lowest", async () => {
    const { changes } = await run();
    const stocked = changes.find(({ pathname }) => pathname.endsWith("/ensure"));
    expect(stocked.body).toMatchObject({
      catalogItemId: "cat_1",
      selectedOptions: [{ dimensionId: "dim_1", optionId: "chc_1" }],
    });
    const { result, listing } = await run({ offers: [offer("cat_dear", { price: "389.00" })] });
    expect(result.error).toContain("test data");
    expect(listing.id).toBeNull();
  });

  it("sets the shop to away once Discovery knows the seller, and stocks nothing before Discovery has read that", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { asked } = await run();
    clock.mockRestore();
    const at = (ending) => asked.findLastIndex(({ pathname }) => pathname.endsWith(ending));
    const page = asked.flatMap((one, index) =>
      one.pathname === `/api/marketplace/accounts/${registered.accountId}` ? [{ ...one, index }] : [],
    );
    expect(page).toHaveLength(5);
    const [before, after] = [page.slice(0, 3), page.slice(3)];
    expect(before.every(({ headers }) => !headers.has("Chase-Sets-Read-After-Write"))).toBe(true);
    expect(before.at(-1).index).toBeLessThan(at("/disable"));
    expect(after[0].index).toBeGreaterThan(at("/disable"));
    expect(after.at(-1).index).toBeLessThan(at("/ensure"));
    for (const { headers } of after) {
      expect(headers.get("Chase-Sets-Read-Target-Context")).toBe("discovery");
      const { observedAtMs, sources } = JSON.parse(decodeURIComponent(headers.get("Chase-Sets-Read-After-Write")));
      expect(sources).toEqual([{ sourceContextName: "marketplace", maxGlobalPosition: "7", eventIds: ["evt_1"] }]);
      expect(observedAtMs).toBe(now - 5_000);
    }

    for (const [options, made] of [
      [{ hasAccount: false }, 4],
      [{ isBehind: true }, 5],
      [{ receipt: null }, 5],
      [{ receipt: receiptOf("inventory") }, 5],
    ]) {
      const { result, changes } = await run(options);
      expect(result.error).toMatch(/^Expected /);
      expect(changes).toHaveLength(made);
    }
  });

  it("stocks nothing where the shop would not open again", async () => {
    const ran = await run({ refuse: endsWith("/enable", [500, "internal_error"]), receipt: null });
    expect(ran.result.error).toContain("Expected opening the shop again to return 200, got 500 internal_error.");
    expect(ran.item.units).toBe(0);
    expect(ran.listing.id).toBeNull();
  });

  it.each(["/away-window", "/unlisted-stock", "/unlisted-stock/prices"])(
    "tells that %s failed and lists the card all the same",
    async (ending) => {
      const ran = await run({ refuse: endsWith(ending, [500, "internal_error"]) });
      expect(ran.result.error).toMatch(/^Expected [a-z ]+ to return 200, got 500 internal_error\.$/);
      expect(ran.wasOnSale).toHaveLength(2);
      expect(ran.listing.status).toBe("withdrawn");
      expect(ran.shop.status).toBe("unavailable");
    },
  );

  it("adds a photo, loads its pictures without signing in and takes it away before the listing is on sale", async () => {
    const { changes, loaded, listing } = await run();
    const added = changes.find(({ pathname }) => pathname.endsWith("/photos"));
    expect(added.headers.has("Content-Type")).toBe(false);
    const file = added.body.get("evidence");
    expect(file.type).toBe("image/png");
    const bytes = Buffer.from(await file.arrayBuffer());
    expect(bytes.subarray(1, 4).toString()).toBe("PNG");
    expect(bytes.subarray(-8, -4).toString()).toBe("IEND");
    expect(loaded.map(({ url }) => url)).toEqual([
      `${pictures}/thumbnail.webp`,
      `${bucket}/thumbnail.webp`,
      `${pictures}/search-card.webp`,
      `${bucket}/search-card.webp`,
    ]);
    expect(loaded.every(({ headers }) => !headers.has("Authorization"))).toBe(true);
    expect(listing.evidence.map(({ status }) => status)).toEqual(["removed"]);
  });

  it.each([
    [
      { refuse: endsWith("/photos", [500, "internal_error"]) },
      "Expected adding a photo to return 200, got 500 internal",
    ],
    [{ picture: () => new Response("", { status: 403 }) }, "Expected a picture of the photo to return 200, got 403"],
    [{ picture: () => new Response("{}") }, "Expected a picture of the photo to be a picture."],
    [
      { picture: (origin) => new Response("", { status: origin === bucket ? 404 : 200, headers: webp }) },
      "Expected a picture of the photo in the bucket to return 200, got 404",
    ],
    [{ picturesAt: "https://elsewhere.example" }, "to be where staging's pictures are."],
  ])("tells what failed of the photo and lists the card all the same", async (options, reason) => {
    const ran = await run(options);
    expect(ran.result.error).toContain(reason);
    expect(ran.loaded.every(({ url }) => [pictures, bucket].includes(new URL(url).origin))).toBe(true);
    expect(ran.listing.evidence.every(({ status }) => status === "removed")).toBe(true);
    expect(ran.wasOnSale).toHaveLength(2);
    expect(ran.listing.status).toBe("withdrawn");
    expect(ran.item.units).toBe(0);
  });

  it("stores a picture of a returned parcel as the admin and finds it closed to everybody else", async () => {
    const { kept } = await run();
    expect(kept.map(({ url }) => url)).toEqual([
      `${host}${evidence}`,
      `${pictures}/${evidenceKey}`,
      `${bucket}/${evidenceKey}`,
    ]);
    expect(kept.map(({ headers }) => headers.get("Authorization"))).toEqual(["Bearer session_admin", null, null]);
    expect(kept[0].body.get("facilityId")).toBe("staging-smoke");
    expect(kept[0].body.get("evidence").type).toBe("image/png");
  });

  it.each([
    [{ evidencePicture: () => new Response("png") }, "that picture without signing in to return 403, got 200"],
    [
      { evidencePicture: (origin) => new Response("", { status: origin === pictures ? 403 : 200 }) },
      "that picture without signing in to return 403, got 200",
    ],
    [{ keep: () => answer({ error: { code: "forbidden" } }, 403) }, "to return 201, got 403 forbidden"],
    [{ keep: () => answer({ attachment: { storageKey: "https://elsewhere" } }, 201) }, "to say where it is kept."],
  ])("fails where a picture of a returned parcel is not kept as it should be", async (options, reason) => {
    const ran = await run(options);
    expect(ran.result.error).toContain(reason);
    expect(ran.listing.status).toBe("withdrawn");
    expect(ran.item.units).toBe(0);
  });

  it("knows the conditions that need a photo by the ids the catalog gives them", () => {
    const ids = readFileSync("contracts/catalog-seed/ids.ts", "utf8");
    expect(ids).toContain('mint: "chc_seed_condition_mint"');
    expect(ids).toContain('pristine: "chc_seed_condition_pristine"');
  });

  it("finds the stock whose first answer was lost", async () => {
    const ran = await run({ lose: (path, times) => path.endsWith("/ensure") && times === 0 });
    expect(ran.result.status).toBe("ok");
    expect(steps(ran).filter((step) => step.endsWith("/ensure"))).toHaveLength(2);
    expect(ran.item.units).toBe(0);
  });

  it("makes as many changes as the release expects to count", async () => {
    const { changes } = await run();
    const source = workflow("platform-production.yml");
    for (const prefix of [`${away}/`, unlisted, listings, `${stock}/`]) {
      const expected = new RegExp(`tell "[a-z ]+" "?(\\d+)[^\n]* ${prefix}\n`).exec(source)?.[1];
      expect(changes.filter(({ pathname }) => pathname.startsWith(prefix))).toHaveLength(Number(expected));
    }
  });

  it.each([
    ["without the setting", { env: { SMOKE_LISTING_CHANGES: "" } }],
    ["in production", { env: { STRIPE_MONEY_SMOKE_ENVIRONMENT: "production" } }],
    ["at production's address", { baseUrl: "https://marketplace.chasesets.com" }],
    ["at an address that only looks like staging's", { baseUrl: `${host}.example.com` }],
    ["for an account that was there before", { account: null }],
  ])("asks nothing %s", async (_, options) => {
    const { result, asked } = await run(options);
    expect(result).toBe("skipped");
    expect(asked).toEqual([]);
  });

  it("asks nothing for a seller that may not list yet", async () => {
    const { result, asked } = await run({ mayList: false });
    expect(result.status).toBe("skipped");
    expect(asked).toEqual([]);
  });

  it("stocks nothing where the shop is not away", async () => {
    const { result, changes } = await run({ refuse: endsWith("/disable", [500, "internal_error"]) });
    expect(result.error).toBe(
      "Expected being away to return 200, got 500 internal_error. " +
        "Expected setting the shop to away to return 200, got 500 internal_error.",
    );
    expect(changes).toHaveLength(4);
  });

  it.each(["/publish", "/price", "/preview", "/quantity-cap", "/purchase-limits", "/pause", "/prices/bulk", "/batch"])(
    "withdraws and empties after %s failed",
    async (ending) => {
      const ran = await run({ refuse: endsWith(ending, [500, "internal_error"]) });
      expect(ran.result.error).toMatch(/^Expected [a-z ]+ to return 200, got 500 internal_error\.$/);
      expect(ran.listing.status).toBe("withdrawn");
      expect(ran.item.units).toBe(0);
    },
  );

  it("withdraws a listing whose first answer was lost, and takes none for an answer", async () => {
    const lost = await run({ lose: (path, times) => path === listings && times === 0 });
    expect(lost.result.error).toBe("Expected listing the card to be answered.");
    expect(lost.listing.status).toBe("withdrawn");
    expect(lost.item.units).toBe(0);

    const none = await run({ refuse: (path) => (path === listings ? unanswered : null) });
    expect(none.result.error).toBe("Expected listing the card to be answered.");
    expect(none.changes.filter(({ pathname }) => pathname.endsWith("/withdraw"))).toHaveLength(1);
    expect(none.item.units).toBe(0);
  });

  it("finds a withdrawal and an emptied stock whose answers were lost", async () => {
    const ran = await run({ lose: (path, times) => /\/(withdraw|adjustments)$/.test(path) && times === 0 });
    expect(ran.result.status).toBe("ok");
    expect(steps(ran).slice(-4)).toEqual([
      "withdraw",
      "withdraw",
      "inventory/items/inv_1/adjustments",
      "inventory/items/inv_1/adjustments",
    ]);
    expect(ran.item.units).toBe(0);
  });

  it.each([408, 409, 429])("asks again for a withdrawal that was refused for now with %s", async (status) => {
    const ran = await run({
      refuse: (path, _, times) => (path.endsWith("/withdraw") && times === 0 ? [status, "not_now"] : null),
    });
    expect(ran.result.status).toBe("ok");
    expect(ran.listing.status).toBe("withdrawn");
  });

  it("empties the stock also where the listing could not be withdrawn, and tells both faults", async () => {
    const ran = await run({
      refuse: (path) => (/\/(pause|withdraw)$/.test(path) ? [503, "service_unavailable"] : null),
    });
    expect(ran.result.error).toBe(
      "Expected pausing the listing to return 200, got 503 service_unavailable. " +
        "Expected withdrawing the listing to return 200, got 503 service_unavailable.",
    );
    expect(ran.changes.filter(({ pathname }) => pathname.endsWith("/withdraw"))).toHaveLength(5);
    expect(ran.item.units).toBe(0);
  });

  it("waits while the card's details are on their way", async () => {
    const loading = (path, _, times) =>
      path.endsWith("/publish") && times === 0 ? [409, "listing_item_details_loading"] : null;
    const ran = await run({ refuse: loading });
    expect(ran.result.status).toBe("ok");
    expect(steps(ran).filter((step) => step === "publish")).toHaveLength(3);
  });

  it("only warns with that setting, and gives every request a time limit", async () => {
    const { result, warnings, asked } = await run({
      refuse: endsWith("/price", unanswered),
      env: { SMOKE_LISTING_CHANGES: "warn" },
    });
    const reason = "Expected changing the price to be answered.";
    expect(result).toEqual({ status: "failed", reason });
    expect(warnings).toEqual([`::warning title=Staging listing changes::${reason}`]);
    expect(asked.every(({ signal }) => signal instanceof AbortSignal)).toBe(true);
  });

  it("is set in the staging part of the release alone, and only warns", () => {
    const set = readdirSync(".github/workflows").flatMap((name) => {
      const source = workflow(name);
      return [...source.matchAll(/SMOKE_LISTING_CHANGES: \S+/g)].map(({ 0: line, index }) => [
        name,
        line,
        source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: staging", index) >
          source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: production", index),
      ]);
    });
    expect(set).toEqual([["platform-production.yml", "SMOKE_LISTING_CHANGES: warn", true]]);
  });
});
