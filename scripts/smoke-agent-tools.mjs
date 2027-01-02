// A few calls as an account's agent makes them. The staging money smoke links an agent to the account it registered
// itself, reads with it, puts a card in the cart and takes it out, and ends the link.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readEnv } from "./lib/cli-options.mjs";
import { asking, assert, assertStatus, isStagingSmoke, productForSale, steps } from "./lib/staging-smoke.mjs";
import { nativeMcpHeadersForRevision, nativeMcpJsonRpcRequestForRevision } from "./platform-smoke-native-mcp.mjs";

const OAUTH = "/ucp/oauth";
/** Where the browser would be sent with the code. Nothing listens there, and the smoke never goes there. */
const CALLBACK = "http://127.0.0.1/staging-smoke";
const REVISION = "2026-07-28";
const CALLS_MS = 180_000;
const ENDING_MS = 60_000;
const TRIES = 5;
/** Without those that could request a payout, or manage listings, offers, labels or the account. */
const SCOPES = [
  "account:read",
  "dev.ucp.shopping.checkout:manage",
  "dev.ucp.shopping.order:read",
  "fulfillment:read",
  "inventory:read",
  "listings:read",
  "payouts:read",
  "support:read",
];
const MISSING_PAYMENT = `pay_${"0".repeat(26)}`;

const isPage = (told) => Array.isArray(told.items);

/** Each read by who makes it: what it is called, the tool, what it is given and what its answer has to be. */
const agentsReads = (accountId, itemSlug) => [
  ["the account", "identity.get-account", { accountId }],
  ["a card", "discovery.get-item-detail", { itemSlug }],
  ["the stock", "inventory.list-items", { accountId, limit: 5 }, isPage],
  ["the listings", "marketplace.list-listings", { accountId, limit: 5 }, isPage],
  ["the reputation", "marketplace.get-reputation-summary", { accountId }],
  ["what sales earned", "channels.get-sale-earnings", { accountId }],
  ["the cart", "checkout.get-cart", { accountId }],
  ["the purchases", "ordering.list-orders", { accountId, limit: 5 }, isPage],
  ["the shipments", "fulfillment.list-shipments", { accountId }, isPage],
  ["the wallet", "settlement.get-wallet", { accountId }],
  ["the support requests", "platform-operations.list-support-requests", { accountId, limit: 5 }, isPage],
  ["a missing payment", "payments.get-payment", { accountId, paymentId: MISSING_PAYMENT }, "Payment not found."],
];
/** An account's agent can't be allowed to ask for prices or as an operator, so people call these with their own sign-in. */
const sellersReads = (accountId, catalogItemId) => [
  ["what a card could cost", "pricing.recommend-price", { accountId, catalogItemId, limit: 5 }, isPage],
];
const OPERATORS_READS = [["the Blueprints", "catalog.list-blueprints", { limit: 5 }, isPage]];

/**
 * It runs on staging alone and only for an account that this run registered. Every read is tried. Whatever fails, the
 * card is taken out of the cart, and every link of the account is ended, also one whose token never arrived. With
 * "warn" the failures are told and the release goes on; with "true" they stop it. What is told names no account, card,
 * link or key.
 *
 * The agent's registration, a name and an address, stays, since there is no way to remove one.
 */
export async function runAgentToolProbe(baseUrl, { env, fetchImpl, headers, registered, adminHeaders }) {
  const mode = readEnv("SMOKE_AGENT_TOOLS", env);
  if ((mode !== "true" && mode !== "warn") || !isStagingSmoke(baseUrl, env) || !registered) {
    return "skipped";
  }
  const { accountId } = registered;
  const retryMs = Number(readEnv("SMOKE_AGENT_TOOLS_RETRY_MS", env) ?? 2_000);
  const signal = AbortSignal.timeout(CALLS_MS);
  const by = (named, limit = signal) =>
    asking(baseUrl, { fetchImpl: staying(fetchImpl), headers: named, signal: limit });
  const asSeller = by(headers);
  const { step, outcome } = steps();

  const product = await step(() => productForSale(asSeller.ask));
  const itemSlug = await step(() => slugOfACard(asSeller));
  const token = await step(() => link(asSeller, new URL(baseUrl).origin));
  let reads = 0;
  const all = async (who, list) => {
    for (const [label, tool, given, wanted] of list) {
      await step(() => read(who, label, tool, given, wanted));
      reads += 1;
    }
  };
  await all(by(adminHeaders), OPERATORS_READS);
  if (product) await all(asSeller, sellersReads(accountId, product.catalogItemId));
  const named = new Headers({ Authorization: `Bearer ${token}` });
  const line = { id: null };
  if (token) {
    if (itemSlug) await all(by(named), agentsReads(accountId, itemSlug));
    if (product) await step(() => addToCart(by(named), accountId, product, line, retryMs));
  }
  const agent = by(named, AbortSignal.timeout(ENDING_MS));
  if (line.id) await step(() => again(retryMs, () => takeOut(agent, accountId, line)));
  if (token) await step(() => again(retryMs, () => end(agent, token)));
  const asOwner = by(headers, AbortSignal.timeout(ENDING_MS));
  await step(() => again(retryMs, () => endAll(asOwner)));
  if (token) await step(() => isEnded(by(named, AbortSignal.timeout(ENDING_MS)), accountId));
  return outcome(mode, "Staging agent tools", { reads });
}

/** An answer that sends elsewhere is looked at, not followed: it carries the consent or the code. */
const staying = (fetchImpl) => (url, init) => fetchImpl(url, { ...init, redirect: "manual" });

async function slugOfACard({ ask }) {
  const { items } =
    (await ask("the search for a card's page", "/api/marketplace/items?search=charizard&limit=1")) ?? {};
  const slug = items?.[0]?.slug;
  assert(typeof slug === "string" && slug, "Expected the search for a card's page to find one.");
  return slug;
}

/** What an agent's program and its person do together: it registers, they agree, and it takes its token for the code. */
async function link({ send }, origin) {
  const verifier = randomBytes(48).toString("base64url");
  const state = randomUUID();
  const registration = await send("registering an agent", `${OAUTH}/register`, {
    body: { client_name: "Staging smoke", redirect_uris: [CALLBACK], scope: SCOPES.join(" ") },
    isSignedIn: false,
  });
  assertStatus("registering an agent", registration, 201);
  const clientId = registration.told?.client_id;
  assert(typeof clientId === "string" && clientId, "Expected the agent to get a name.");

  const wish = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: SCOPES.join(" "),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const asked = await send("asking for consent", `${OAUTH}/authorize?${wish}`);
  assertStatus("asking for consent", asked, 302);
  const consent = sentTo(asked, origin).searchParams.get("consent_token");
  assert(consent, "Expected asking for consent to lead to its page.");

  const agreed = await send("agreeing", `${OAUTH}/authorize`, {
    body: { decision: "approve", consent_token: consent },
    named: { Origin: origin },
  });
  assertStatus("agreeing", agreed, 302);
  const back = sentTo(agreed, origin);
  assert(`${back.origin}${back.pathname}` === CALLBACK, "Expected agreeing to lead back to the agent.");
  assert(back.searchParams.get("state") === state, "Expected the agent to get its own state back.");

  const given = await send("taking a token for the code", `${OAUTH}/token`, {
    body: {
      grant_type: "authorization_code",
      code: back.searchParams.get("code"),
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    },
    isSignedIn: false,
  });
  assertStatus("taking a token for the code", given, 200);
  assert(typeof given.told?.access_token === "string", "Expected a token for the code.");
  return given.told.access_token;
}

const sentTo = ({ headers }, origin) => new URL(headers.get("location") ?? "/", origin);

/** Calls a tool. `told` is its answer, `refusal` its words where it refused. */
async function call({ send }, label, tool, given) {
  const answer = await send(label, "/mcp", {
    body: nativeMcpJsonRpcRequestForRevision(REVISION, 1, "tools/call", { name: tool, arguments: given }),
    named: nativeMcpHeadersForRevision(REVISION, "tools/call", tool),
  });
  const { error, result } = answer.told ?? {};
  const refusal = error ? String(error.message) : result?.isError ? String(result.content?.[0]?.text) : null;
  return { ...answer, told: result?.structuredContent, refusal };
}

async function read(who, label, tool, given, wanted) {
  const answer = await call(who, label, tool, given);
  assertStatus(label, answer, 200);
  if (typeof wanted === "string") {
    assert(answer.refusal === wanted, `Expected ${label} to be refused as missing.`);
    return;
  }
  const { told } = answer;
  assertDone(label, answer);
  assert(!wanted || wanted(told), `Expected ${label} to be told in the usual form.`);
}

function assertDone(label, { refusal, told }) {
  const why = refusal === "Internal server error." ? "it failed inside" : "it was refused";
  assert(refusal === null, `Expected ${label} to be answered, but ${why}.`);
  assert(told && typeof told === "object" && !Array.isArray(told), `Expected ${label} to be told in the usual form.`);
}

/** `title` is the tool's. Whoever confirms a change writes it down, with a full stop. */
async function change(who, label, [tool, title], given) {
  const answer = await call(who, label, tool, { ...given, confirmed: true, confirmationText: `${title}.` });
  assertStatus(label, answer, 200);
  assertDone(label, answer);
  return answer.told;
}

/** The same request twice, as an agent sends it that lost the answer. There is one line either way. */
async function addToCart(who, accountId, product, line, retryMs) {
  const given = { accountId, ...product, quantity: 1, idempotencyKey: randomUUID() };
  const add = async (label) => {
    const { cartLineId } = await change(who, label, ["checkout.add-cart-line", "Add Cart Line"], given);
    assert(typeof cartLineId === "string" && cartLineId, `Expected ${label} to name the line.`);
    return cartLineId;
  };
  line.id = await again(retryMs, () => add("putting a card in the cart"));
  assert((await add("repeating that request")) === line.id, "Expected repeating that request to name the same line.");
}

async function takeOut(who, accountId, line) {
  line.key ??= randomUUID();
  const label = "taking the card out of the cart";
  const given = { accountId, cartLineId: line.id, idempotencyKey: line.key };
  const told = await change(who, label, ["checkout.remove-cart-line", "Remove Cart Line"], given);
  assert(told.status === "removed", `Expected ${label} to remove it.`);
}

async function end({ send }, token) {
  const label = "ending the link";
  assertStatus(label, await send(label, `${OAUTH}/revoke`, { body: { token }, isSignedIn: false }), 200);
}

/** Ends as the account's owner what is left, which the agent's own request may not have reached. */
async function endAll({ ask }) {
  const label = "ending what is left of the link";
  const { authorizations } = (await ask(label, `${OAUTH}/authorizations`)) ?? {};
  assert(Array.isArray(authorizations), `Expected ${label} to find the account's links.`);
  for (const { id, status } of authorizations) {
    if (status === "revoked") continue;
    const told = await ask(label, `${OAUTH}/authorizations/${encodeURIComponent(id)}/revoke`, { body: {} });
    assert(told?.revoked === true, `Expected ${label} to end it.`);
  }
}

async function isEnded(who, accountId) {
  const label = "a call after the link was ended";
  assertStatus(label, await call(who, label, "identity.get-account", { accountId }), 401);
}

/** What ends something is tried a few times, because nobody else does it, and so is what has to be known to end it. */
async function again(retryMs, run) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}
