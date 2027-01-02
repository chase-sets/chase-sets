import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { runAccountChangeProbe } from "./smoke-account-changes.mjs";

const host = "https://marketplace.staging.chasesets.com";
const staging = {
  STRIPE_MONEY_SMOKE_ENVIRONMENT: "staging",
  SMOKE_ACCOUNT_CHANGES: "true",
  SMOKE_ACCOUNT_CHANGES_RETRY_MS: "1",
};
const registered = { accountId: "acc_smoke", email: "smoke@chasesets.test" };
const workflow = (name) => readFileSync(`.github/workflows/${name}`, "utf8");

/** An API that keeps the changes. The recent lists show one only when they are read a second time. */
async function run({ env = {}, baseUrl = host, account = registered, refuse = () => null, product = true } = {}) {
  const asked = [];
  const settings = { web: true, "product-alerts": true };
  const preferences = { colorMode: "system", locale: "en", timeZone: "UTC" };
  const done = new Map();
  let list = null;
  let shown = null;
  let claimed = null;
  const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const added = (command, destination, quantity) => {
    if (!done.has(command)) {
      if (destination.kind === "new") list = { listId: destination.listId, trackedUnitCount: 0 };
      list = { ...list, lineCount: 1, trackedUnitCount: list.trackedUnitCount + quantity };
      done.set(command, { lineCount: 1, trackedUnitCount: list.trackedUnitCount });
    }
    return { listId: list.listId, command: { savedList: { membership: done.get(command) } } };
  };
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url);
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : undefined;
    asked.push({ method: init.method, pathname, headers, body, signal: init.signal });
    const refused = refuse(pathname, init.method);
    if (refused) return answer({ error: { code: refused[1], message: "words nobody should print" } }, refused[0]);
    if (pathname === "/api/notifications/preferences") {
      return answer({ items: Object.entries(settings).map(([key, enabled]) => ({ key, enabled })) });
    }
    if (pathname.startsWith("/api/notifications/preferences/")) {
      settings[pathname.split("/").at(-1)] = body.enabled;
      return answer({});
    }
    if (pathname === "/api/identity/preferences") {
      if (init.method === "GET") return answer(preferences);
      const key = headers.get("Idempotency-Key");
      const replayed = done.has(key);
      if (!replayed) done.set(key, Object.assign(preferences, body, { locale: body.locale.replace("-gb", "-GB") }));
      return answer({ replayed, preferences });
    }
    if (pathname.startsWith("/api/notifications/center/")) return answer({ status: "read" });
    if (pathname === "/api/marketplace/items") return answer({ items: [{ slug: "unlisted" }, { slug: "listed" }] });
    if (pathname.startsWith("/api/marketplace/items/")) {
      const listing = {
        catalog_catalog_item_id: "cat_1",
        product_id: "cat_1::",
        selected_options: [{ dimensionId: "dim_1", optionId: "chc_1", label: "Near Mint" }],
      };
      return answer({ market_listings: product && pathname.endsWith("/listed") ? [listing] : [] });
    }
    if (pathname === "/api/collections/guest/saved-list-intents") return answer({ intent: { intentId: "sli_1" } }, 201);
    if (pathname === "/api/collections/account/lists/recent") {
      const items = shown ? [shown] : [];
      shown = list;
      return answer({ items, count: items.length });
    }
    if (pathname === "/api/collections/account/list-additions") {
      return answer(added(body.addCommandId, body.destination, body.trackedQuantity));
    }
    if (pathname === "/api/collections/account/saved-list-intents/sli_1/claim") {
      const alreadyClaimed = claimed !== null;
      claimed = body;
      return answer({ ...added("the guest's", body.destination, body.trackedQuantity), alreadyClaimed });
    }
    return answer({ error: { code: "not_found" } }, 404);
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await runAccountChangeProbe(baseUrl, {
    env: { ...staging, ...env },
    fetchImpl,
    headers: new Headers({ Authorization: "Bearer session_smoke" }),
    registered: account,
  }).catch((error) => ({ error: error.message }));
  const warnings = warn.mock.calls.map(([line]) => line);
  warn.mockRestore();
  return { result, asked, warnings, settings, preferences };
}
const changes = (asked, prefix) => asked.filter((one) => one.method !== "GET" && one.pathname.startsWith(prefix));

describe("account change probe", () => {
  it("makes each change, repeats it under the same ids and puts the setting back", async () => {
    const { result, asked, warnings, settings, preferences } = await run();
    expect(result).toEqual({
      status: "ok",
      notifications: { status: "ok" },
      preferences: { status: "ok" },
      savedList: { status: "ok", readsUntilShown: 2 },
    });
    expect(warnings).toEqual([]);
    expect(settings).toEqual({ web: true, "product-alerts": true });

    const turned = changes(asked, "/api/notifications/preferences/").map(({ body }) => body.enabled);
    expect(turned).toEqual([false, false, true]);

    expect(preferences).toEqual({ colorMode: "system", locale: "en", timeZone: "UTC" });
    const [told, repeated, back] = changes(asked, "/api/identity/preferences");
    expect(told.body).toEqual({ locale: "cy-gb", timeZone: "Pacific/Chatham" });
    expect(repeated.body).toEqual(told.body);
    const keys = [told, repeated, back].map(({ headers }) => headers.get("Idempotency-Key"));
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);

    const [made, again, more] = changes(asked, "/api/collections/account/list-additions").map(({ body }) => body);
    expect(again).toEqual(made);
    expect(more.destination).toEqual({ kind: "existing", listId: made.destination.listId });
    expect(more.addCommandId).not.toBe(made.addCommandId);
    expect(made.product).toEqual({
      catalogItemId: "cat_1",
      productId: "cat_1::",
      selectedOptions: [{ dimensionId: "dim_1", optionId: "chc_1" }],
    });
    const ulid = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
    expect(made.destination.listId).toMatch(new RegExp(`^svl_${ulid}$`));
    expect(made.destination.createCommandId).toMatch(new RegExp(`^slc_${ulid}$`));
    expect(made.addCommandId).toMatch(new RegExp(`^slc_${ulid}$`));
    expect(made.lineId).toMatch(new RegExp(`^sll_${ulid}$`));

    const guestHeader = "x-collections-anonymous-saved-list-id";
    const [kept] = changes(asked, "/api/collections/guest/");
    expect(kept.headers.has("Authorization")).toBe(false);
    const guest = kept.headers.get(guestHeader);
    expect(guest).toMatch(/^anon_[0-9a-f-]{36}$/);
    const claims = changes(asked, "/api/collections/account/saved-list-intents/");
    expect(claims).toHaveLength(2);
    for (const { headers, body } of claims) {
      expect(headers.get(guestHeader)).toBe(guest);
      expect(headers.get("Authorization")).toBe("Bearer session_smoke");
      expect(body).toEqual(claims[0].body);
    }
  });

  it("makes as many changes as the release expects to count", async () => {
    const { asked } = await run();
    const source = workflow("platform-production.yml");
    for (const prefix of [
      "/api/notifications/preferences/",
      "/api/notifications/center/",
      "/api/identity/preferences",
      "/api/collections/",
    ]) {
      const expected = new RegExp(`tell "[a-z ]+" (\\d+) ${prefix}\n`).exec(source)?.[1];
      expect(changes(asked, prefix)).toHaveLength(Number(expected));
    }
  });

  it.each([
    ["without the setting", { env: { SMOKE_ACCOUNT_CHANGES: "" } }],
    ["in production", { env: { STRIPE_MONEY_SMOKE_ENVIRONMENT: "production" } }],
    ["at production's address", { baseUrl: "https://marketplace.chasesets.com" }],
    ["at an address that only looks like staging's", { baseUrl: `${host}.example.com` }],
    ["for an account that was there before", { account: null }],
  ])("asks nothing %s", async (_, options) => {
    const { result, asked } = await run(options);
    expect(result).toBe("skipped");
    expect(asked).toEqual([]);
  });

  it("stops the release, or only warns, with the status and code alone", async () => {
    const refuse = (path) => (path.endsWith("/list-additions") ? [500, "internal_error"] : null);
    const reason = "Expected making a list with a card to return 200, got 500 internal_error.";
    expect((await run({ refuse })).result).toEqual({ error: reason });
    const { result, warnings } = await run({ refuse, env: { SMOKE_ACCOUNT_CHANGES: "warn" } });
    expect(result).toEqual({ status: "failed", reason });
    expect(warnings).toEqual([`::warning title=Staging account changes::${reason}`]);
  });

  it("tries the others where one fails, and tells all failures at once", async () => {
    const refuse = (path, method) =>
      path === "/api/identity/preferences" && method === "PUT"
        ? [400, "invalid_preferences"]
        : path.endsWith("/claim") || path.endsWith("/read-all")
          ? [500, "internal_error"]
          : null;
    const { result, asked } = await run({ refuse });
    expect(result.error).toBe(
      "Expected marking every notification as read to return 200, got 500 internal_error. " +
        "Expected changing the language and time zone to return 200, got 400 invalid_preferences. " +
        "Expected putting the guest's card on the list to return 200, got 500 internal_error.",
    );
    expect(changes(asked, "/api/collections/account/list-additions")).toHaveLength(3);
  });

  it("gives every request a time limit, and only warns when one is not answered", async () => {
    const refuse = (path) => {
      if (path.endsWith("/claim")) throw new TypeError("words nobody should print");
      return null;
    };
    const { result, asked } = await run({ refuse, env: { SMOKE_ACCOUNT_CHANGES: "warn" } });
    const reason = "Expected putting the guest's card on the list to be answered.";
    expect(result).toEqual({ status: "failed", reason });
    expect(asked.every(({ signal }) => signal instanceof AbortSignal)).toBe(true);
  });

  it("names the test data when nobody sells a card", async () => {
    const { result } = await run({ product: false });
    expect(result.error).toContain("test data");
  });

  it("is set in the staging part of the release alone, and only warns", () => {
    const set = readdirSync(".github/workflows").flatMap((name) => {
      const source = workflow(name);
      return [...source.matchAll(/SMOKE_ACCOUNT_CHANGES: \S+/g)].map(({ 0: line, index }) => [
        name,
        line,
        source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: staging", index) >
          source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: production", index),
      ]);
    });
    expect(set).toEqual([["platform-production.yml", "SMOKE_ACCOUNT_CHANGES: warn", true]]);
  });
});
