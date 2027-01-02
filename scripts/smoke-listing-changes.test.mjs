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
const stock = "/api/inventory/items";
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
} = {}) {
  const asked = [];
  const made = new Map();
  const shown = new Map();
  const shop = { status: "available" };
  const item = { units: 0 };
  const listing = { id: null };
  const wasOnSale = [];
  const answer = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
  const late = (key, told) => {
    const before = shown.get(key);
    shown.set(key, JSON.stringify(told));
    return before === undefined ? null : JSON.parse(before);
  };
  const change = (pathname, body) => {
    if (pathname === `${away}/disable`) {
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
      });
      return [{ id: listing.id, status: "draft" }, 201];
    }
    if (pathname === `${listings}/preview`) return [{ fee_quote_fingerprint: `the fee at ${body.priceAmount}` }];
    const [id, what] = pathname.slice(listings.length + 1).split("/");
    if (id !== listing.id) return [{ error: { code: "listing_not_found" } }, 404];
    if (what === "publish") {
      listing.status = "active";
      wasOnSale.push({ shop: shop.status, price: listing.price_amount });
    }
    if (what === "pause") listing.status = "paused";
    if (what === "withdraw") listing.status = "withdrawn";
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
    const { pathname } = new URL(url);
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const times = asked.filter((one) => one.pathname === pathname && one.method === init.method).length;
    asked.push({ method: init.method, pathname, headers, body, signal: init.signal });
    const refused = refuse(pathname, init.method, times);
    if (refused === unanswered) throw new TypeError("words nobody should print");
    if (refused) return answer({ error: { code: refused[1], message: "words nobody should print" } }, refused[0]);
    if (init.method === "POST") {
      const name = headers.get(pathname.startsWith(stock) ? "Inventory-Mutation-Attempt" : "Idempotency-Key");
      // It only asks.
      if (pathname === `${listings}/preview`) return answer(...change(pathname, body));
      if (!name) return answer({ error: { code: "invalid_attempt" } }, 400);
      if (!made.has(name)) made.set(name, change(pathname, body));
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
    if (pathname === away) return answer(late("shop", shop) ?? { status: "available" });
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
    registered: account,
    mayList,
  }).catch((error) => ({ error: error.message }));
  const warnings = warn.mock.calls.map(([line]) => line);
  warn.mockRestore();
  const changes = asked.filter(({ method }) => method === "POST");
  return { result, asked, changes, warnings, shop, item, listing, wasOnSale };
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
    });
    expect(ran.warnings).toEqual([]);
    expect(steps(ran)).toEqual([
      "marketplace/account/listing-availability/disable",
      "inventory/items/listing-stock/ensure",
      "marketplace/account/listings",
      "marketplace/account/listings",
      "publish",
      "price",
      "marketplace/account/listings/preview",
      "quantity-cap",
      "pause",
      "publish",
      "withdraw",
      "inventory/items/inv_1/adjustments",
    ]);
    expect(ran.listing).toMatchObject({ status: "withdrawn", price_amount: "248.00", quantity_cap: 2 });
    expect(ran.listing.id).toMatch(/^lst_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(ran.item.units).toBe(0);
    expect(ran.shop.status).toBe("unavailable");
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
    const at = (ending) => asked.findIndex(({ pathname }) => pathname.endsWith(ending));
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
      [{ hasAccount: false }, 0],
      [{ isBehind: true }, 1],
      [{ receipt: null }, 1],
      [{ receipt: receiptOf("inventory") }, 1],
    ]) {
      const { result, changes } = await run(options);
      expect(result.error).toMatch(/^Expected /);
      expect(changes).toHaveLength(made);
    }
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
    for (const prefix of [`${away}/`, listings, `${stock}/`]) {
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
    expect(result.error).toBe("Expected setting the shop to away to return 200, got 500 internal_error.");
    expect(changes).toHaveLength(1);
  });

  it.each(["/publish", "/price", "/preview", "/quantity-cap", "/pause"])(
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
