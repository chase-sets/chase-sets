import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { runMarketplaceReadProbe } from "./smoke-marketplace-reads.mjs";

const host = "https://marketplace.staging.chasesets.com";
const registered = { accountId: "acc_smoke", email: "smoke@chasesets.test" };
const own = "/api/marketplace/account";
const policy = "/api/marketplace/listing-evidence-policy";
const words = "words nobody should print";

/** An API where the seller has one listing and nobody has an offer, an order or a review. */
function answerTo(pathname, listing) {
  const missing = [{ error: { code: "not_found", message: words } }, 404];
  const page = [{ items: [], total: 0, count: 0 }];
  if (pathname === `${own}/listings`) return [{ items: listing ? [{ listing_id: listing }] : [] }];
  if (pathname === `${own}/supply-locations/exists`) return [{ exists: false }];
  if (pathname.endsWith("/fee-history")) {
    return pathname.includes(`/${listing}/`)
      ? [{ items: [{ price_amount: "248.00" }] }]
      : [{ error: { code: "listing_not_found" } }, 404];
  }
  if (pathname.startsWith(`${own}/listings/batch/`)) return [{ identity: null, phase: "ambiguous", items: [] }];
  if (pathname.endsWith("/terms-preview")) return [{ error: { code: "validation_failed", message: words } }, 400];
  if (pathname.startsWith("/api/marketplace/mutation-attempts/")) return [{ ownerStatus: "not-observed" }];
  if (pathname === `/api/marketplace/accounts/${registered.accountId}/review-summary`) {
    return [{ account_id: registered.accountId, account_display_name: null }];
  }
  if (pathname === policy) return [{ current: { value: { rules: [] } } }];
  if (pathname === `${policy}/selectors`) return [{ catalogItems: [] }];
  const isPage = /\/(items|offer-policies|written|received|reviews)$/.test(pathname);
  return isPage ? page : missing;
}

async function run({ env = {}, baseUrl = host, account = registered, listing = "lst_1", refuse = () => null } = {}) {
  const asked = [];
  const fetchImpl = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    asked.push({ ...init, pathname, searchParams, by: new Headers(init.headers).get("Authorization") });
    const refused = refuse(pathname);
    if (refused === "unanswered") throw new TypeError(words);
    const [body, status = 200] = refused ?? answerTo(pathname, listing);
    return new Response(JSON.stringify(body), { status });
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await runMarketplaceReadProbe(baseUrl, {
    env: { STRIPE_MONEY_SMOKE_ENVIRONMENT: "staging", SMOKE_MARKETPLACE_READS: "true", ...env },
    fetchImpl,
    headers: new Headers({ Authorization: "Bearer the seller" }),
    adminHeaders: new Headers({ Authorization: "Bearer the operator" }),
    registered: account,
  }).catch((error) => ({ error: error.message }));
  const warnings = warn.mock.calls.map(([line]) => line);
  warn.mockRestore();
  return { result, asked, warnings };
}

describe("Marketplace read probe", () => {
  it("asks for what the pages read, changes nothing and limits the time of every request", async () => {
    const { result, asked, warnings } = await run();
    expect(result).toEqual({ status: "ok", reads: 18 });
    expect(warnings).toEqual([]);
    expect(asked).toHaveLength(19);
    expect(asked.every(({ method, body }) => method === "GET" && body === undefined)).toBe(true);
    expect(asked.every(({ signal }) => signal instanceof AbortSignal)).toBe(true);
    expect(new Set(asked.map(({ pathname }) => pathname)).size).toBe(19);
    expect(asked.map(({ pathname }) => pathname)).toContain(`${own}/listings/lst_1/fee-history`);
  });

  it("asks as the seller, as a visitor for what is public and as the operator for the policy alone", async () => {
    const { asked } = await run();
    const of = (by) => asked.filter((one) => one.by === by).map(({ pathname }) => pathname);
    const account = `/api/marketplace/accounts/${registered.accountId}`;
    expect(of(null)).toEqual([`${account}/review-summary`, `${account}/reviews`]);
    expect(of("Bearer the operator")).toEqual([policy, `${policy}/selectors`]);
    expect(of("Bearer the seller")).toHaveLength(15);
  });

  it("asks for the fees of a missing listing where the seller has none", async () => {
    const { result, asked } = await run({ listing: null });
    expect(result.status).toBe("ok");
    expect(asked.some(({ pathname }) => pathname === `${own}/listings/lst_staging_smoke_missing/fee-history`)).toBe(
      true,
    );
  });

  it.each([
    ["without the setting", { env: { SMOKE_MARKETPLACE_READS: "" } }],
    ["in production", { env: { STRIPE_MONEY_SMOKE_ENVIRONMENT: "production" } }],
    ["at production's address", { baseUrl: "https://marketplace.chasesets.com" }],
    ["for an account that was there before", { account: null }],
  ])("asks nothing %s", async (_, options) => {
    const { result, asked } = await run(options);
    expect(result).toBe("skipped");
    expect(asked).toEqual([]);
  });

  it.each([
    ["/written", [{ error: { code: "internal_error", message: words } }, 500], "return 200, got 500 internal_error."],
    ["/written", [{}], "be told in the usual form."],
    ["/written", "unanswered", "be answered."],
    ["/terms-preview", [{ error: { code: "other" } }, 400], "be refused as validation_failed, got other."],
    ["/selectors", [{ error: { code: "no" } }, 403], "return 200, got 403 no."],
  ])("fails where %s answers with something else", async (ending, answer, told) => {
    const { result, asked } = await run({ refuse: (path) => (path.endsWith(ending) ? answer : null) });
    expect(result.error).toMatch(/^Expected [a-z ]+ to /);
    expect(result.error.endsWith(told)).toBe(true);
    expect(asked).toHaveLength(19);
  });

  it("tries every read and only warns with that setting, in one line without names", async () => {
    const failed = [{ error: { code: "internal_error", message: words } }, 500];
    const { result, asked, warnings } = await run({ env: { SMOKE_MARKETPLACE_READS: "warn" }, refuse: () => failed });
    expect(asked).toHaveLength(19);
    expect(result.status).toBe("failed");
    expect(warnings).toEqual([`::warning title=Staging Marketplace reads::${result.reason}`]);
    expect(result.reason.match(/got 500 internal_error\./g)).toHaveLength(19);
    expect(result.reason).not.toMatch(/words|acc_|lst_/);
  });

  it("is set in the staging part of the release alone, and only warns", () => {
    const set = readdirSync(".github/workflows").flatMap((name) => {
      const source = readFileSync(`.github/workflows/${name}`, "utf8");
      return [...source.matchAll(/SMOKE_MARKETPLACE_READS: \S+/g)].map(({ 0: line, index }) => [
        name,
        line,
        source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: staging", index) >
          source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: production", index),
      ]);
    });
    expect(set).toEqual([["platform-production.yml", "SMOKE_MARKETPLACE_READS: warn", true]]);
  });
});
