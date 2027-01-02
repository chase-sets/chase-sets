// What the staging money smoke needs to change something as the seller it registered itself.
import { readEnv } from "./cli-options.mjs";

const STAGING_MARKETPLACE_ORIGIN = "https://marketplace.staging.chasesets.com";
const LONGEST_MS = 30_000;

/** Only a smoke of staging, at staging's own address. */
export function isStagingSmoke(baseUrl, env) {
  return (
    readEnv("STRIPE_MONEY_SMOKE_ENVIRONMENT", env) === "staging" &&
    URL.parse(baseUrl)?.origin === STAGING_MARKETPLACE_ORIGIN
  );
}

/**
 * How a probe asks. `send` tells the status, the error's code, the body and the headers; `ask` wants one status and tells
 * the body. What an error says names the step, the status and the code alone. A body is sent as JSON, or as a form where it
 * is one. `from` is another address than the API's.
 */
export function asking(baseUrl, { fetchImpl, headers, signal }) {
  const send = async (
    label,
    path,
    { body, method = body ? "POST" : "GET", named = {}, isSignedIn = true, from = baseUrl } = {},
  ) => {
    const sent = new Headers(isSignedIn ? headers : {});
    const isForm = body instanceof FormData;
    if (body && !isForm) sent.set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(named)) sent.set(name, value);
    // A request that hangs would hold the release, which this never may.
    const limit = AbortSignal.timeout(LONGEST_MS);
    const response = await fetchImpl(`${from}${path}`, {
      method,
      headers: sent,
      ...(body ? { body: isForm ? body : JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    }).catch(() => {
      throw new Error(`Expected ${label} to be answered.`);
    });
    const told = await response.json().catch(() => null);
    const code = typeof told?.error?.code === "string" ? told.error.code : "none";
    return { status: response.status, code, told, headers: response.headers };
  };
  const ask = async (label, path, { status = 200, ...how } = {}) => {
    const answer = await send(label, path, how);
    assertStatus(label, answer, status);
    return answer.told;
  };
  return { send, ask };
}

/** Takes steps one after the other, also after one that failed, and tells all failures at once. */
export function steps() {
  const failures = [];
  const step = async (run) => {
    try {
      return await run();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "unknown");
      return undefined;
    }
  };
  const outcome = (mode, title, results) => {
    if (failures.length === 0) return { status: "ok", ...results };
    const reason = failures.join(" ");
    if (mode === "true") throw new Error(reason);
    console.warn(`::warning title=${title}::${reason}`);
    return { status: "failed", reason };
  };
  return { step, outcome };
}

export function assertStatus(label, { status, code }, expected) {
  assert(status === expected, `Expected ${label} to return ${expected}, got ${status} ${code}.`);
}

export function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** A Product that somebody sells, as its listing names it. */
export async function productForSale(ask, suits = () => true) {
  const { items } = (await ask("the search for a card", "/api/marketplace/items?search=charizard")) ?? {};
  assert(Array.isArray(items), "Expected the search for a card to answer with a list.");
  for (const { slug } of items.slice(0, 10)) {
    const item = await ask("a card's page", `/api/marketplace/items/${encodeURIComponent(slug)}`);
    const listings = Array.isArray(item?.market_listings) ? item.market_listings : [];
    const listing = listings.find((one) => one?.product_id && Array.isArray(one.selected_options) && suits(one));
    if (listing) {
      return {
        catalogItemId: listing.catalog_catalog_item_id,
        productId: listing.product_id,
        selectedOptions: listing.selected_options.map(({ dimensionId, optionId }) => ({ dimensionId, optionId })),
      };
    }
  }
  throw new Error("Found no card with a listing that the smoke can use. That points to the test data first.");
}
