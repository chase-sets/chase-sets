import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { runAgentToolProbe } from "./smoke-agent-tools.mjs";

const host = "https://marketplace.staging.chasesets.com";
const registered = { accountId: "acc_smoke", email: "smoke@chasesets.test" };
const words = "words nobody should print";
const catalog = JSON.parse(readFileSync("deployables/platform-api/native/src/agent_tools/services.json", "utf8"));
const known = new Map(catalog.services.flatMap(({ tools = [] }) => tools).map((tool) => [tool.name, tool]));
const reads = [
  "catalog.list-blueprints",
  "pricing.recommend-price",
  "identity.get-account",
  "discovery.get-item-detail",
  "inventory.list-items",
  "marketplace.list-listings",
  "marketplace.get-reputation-summary",
  "channels.get-sale-earnings",
  "checkout.get-cart",
  "ordering.list-orders",
  "fulfillment.list-shipments",
  "settlement.get-wallet",
  "platform-operations.list-support-requests",
  "payments.get-payment",
];
const changes = ["checkout.add-cart-line", "checkout.add-cart-line", "checkout.remove-cart-line"];
const every = [...reads, ...changes, "identity.get-account"];
const inside = { told: { isError: true, content: [{ type: "text", text: "Internal server error." }] } };

/** An API that links an agent, keeps its one cart line and knows its token until the link is ended. */
function api(refuse) {
  const asked = [];
  const state = { lines: new Map(), token: null, wish: null };
  const tool = ({ name, arguments: given }, by) => {
    if (by === "Bearer the agent" && !state.token) return { status: 401 };
    const refused = refuse(name, asked.filter((one) => one.tool === name).length, by);
    if (refused) return refused;
    const told = (structuredContent) => ({ told: { structuredContent, isError: false } });
    const { title, guardrails } = known.get(name);
    if (guardrails.confirmation.required && !(given.confirmed && given.confirmationText === `${title}.`)) {
      return { told: { isError: true, content: [{ type: "text", text: words }] } };
    }
    if (name === "payments.get-payment") {
      return { told: { isError: true, content: [{ type: "text", text: "Payment not found." }] } };
    }
    if (name === "checkout.add-cart-line") {
      if (!state.lines.has(given.idempotencyKey)) state.lines.set(given.idempotencyKey, `line_${state.lines.size}`);
      return told({ cartLineId: state.lines.get(given.idempotencyKey) });
    }
    if (name === "checkout.remove-cart-line") {
      for (const [key, line] of state.lines) if (line === given.cartLineId) state.lines.delete(key);
      return told({ cartLineId: given.cartLineId, status: "removed" });
    }
    return told({ items: [] });
  };
  const answer = (method, { pathname, searchParams }, body, by) => {
    if (pathname === "/mcp") {
      const { status = 200, told } = tool(body.params, by);
      return [{ jsonrpc: "2.0", id: 1, ...(told ? { result: told } : {}) }, status];
    }
    const refused = refuse(`${method} ${pathname}`, asked.length, by);
    if (refused?.isLost) state.token = "the agent";
    if (refused) return [{ error: { code: "internal_error", message: words } }, refused.status];
    if (pathname === "/api/marketplace/items") return [{ items: [{ slug: "a-card" }] }];
    if (pathname === "/api/marketplace/items/a-card") {
      const option = { dimensionId: "dim_1", optionId: "opt_1", label: words };
      return [
        { market_listings: [{ catalog_catalog_item_id: "cat_1", product_id: "prd_1", selected_options: [option] }] },
      ];
    }
    if (pathname === "/ucp/oauth/register") return [{ client_id: "client_1" }, 201];
    if (pathname === "/ucp/oauth/authorize" && method === "GET") {
      state.wish = Object.fromEntries(searchParams);
      return [null, 302, "/account/agents/consent?consent_token=secret_consent"];
    }
    if (pathname === "/ucp/oauth/authorize") {
      return [null, 302, `${state.wish.redirect_uri}?code=secret_code&state=${state.wish.state}`];
    }
    if (pathname === "/ucp/oauth/token") {
      const isSame = createHash("sha256").update(body.code_verifier).digest("base64url") === state.wish.code_challenge;
      if (!isSame || body.code !== "secret_code") return [{ error: "invalid_grant" }, 400];
      state.token = "the agent";
      return [{ access_token: state.token }];
    }
    if (pathname === "/ucp/oauth/authorizations" && by === "Bearer the seller") {
      const links = [{ id: "grant_0", status: "revoked" }];
      return [{ authorizations: state.token ? [...links, { id: "grant_1", status: "active" }] : links }];
    }
    if (pathname === "/ucp/oauth/authorizations/grant_1/revoke" && by === "Bearer the seller") {
      state.token = null;
      return [{ revoked: true }];
    }
    if (pathname === "/ucp/oauth/revoke") {
      if (body.token === state.token) state.token = null;
      return [{}];
    }
    return [{}, 404];
  };
  const fetchImpl = async (url, init) => {
    const at = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const sent = new Headers(init.headers);
    const by = sent.get("Authorization");
    asked.push({ ...init, sent, by, body, pathname: at.pathname, tool: body?.params?.name });
    const [told, status = 200, location] = answer(init.method, at, body, by);
    return new Response(told && JSON.stringify(told), { status, headers: location ? { location } : {} });
  };
  return { asked, state, fetchImpl };
}

async function run({ env = {}, baseUrl = host, account = registered, refuse = () => null } = {}) {
  const { asked, state, fetchImpl } = api(refuse);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await runAgentToolProbe(baseUrl, {
    env: {
      STRIPE_MONEY_SMOKE_ENVIRONMENT: "staging",
      SMOKE_AGENT_TOOLS: "true",
      SMOKE_AGENT_TOOLS_RETRY_MS: "0",
      ...env,
    },
    fetchImpl,
    headers: new Headers({ Authorization: "Bearer the seller" }),
    adminHeaders: new Headers({ Authorization: "Bearer the operator" }),
    registered: account,
  }).catch((error) => ({ error: error.message }));
  const warnings = warn.mock.calls.map(([line]) => line);
  warn.mockRestore();
  return { result, asked, state, warnings, tools: asked.map(({ tool }) => tool).filter(Boolean) };
}

describe("Agent tool probe", () => {
  it("links an agent, reads, puts a card in the cart and takes it out, and ends the link", async () => {
    const { result, asked, state, warnings, tools } = await run();
    expect(result).toEqual({ status: "ok", reads: 14 });
    expect(warnings).toEqual([]);
    expect(tools).toEqual(every);
    expect(state.lines.size).toBe(0);
    expect(state.token).toBeNull();
    expect(asked.every(({ signal, redirect }) => signal instanceof AbortSignal && redirect === "manual")).toBe(true);
    expect(asked.every(({ pathname }) => !pathname.startsWith("/staging-smoke"))).toBe(true);
  });

  it("calls as the agent, except where only a person may", async () => {
    const { asked } = await run();
    const of = (by) => asked.filter((one) => one.by === by && one.tool).map(({ tool }) => tool);
    expect(of("Bearer the operator")).toEqual(["catalog.list-blueprints"]);
    expect(of("Bearer the seller")).toEqual(["pricing.recommend-price"]);
    expect(of("Bearer the agent")).toEqual(every.slice(2));
  });

  it("asks for no permission that could move money or manage what the seller has", async () => {
    const { asked } = await run();
    const { scope } = asked.find(({ pathname }) => pathname.endsWith("/register")).body;
    expect(scope.split(" ").filter((one) => !one.endsWith(":read"))).toEqual(["dev.ucp.shopping.checkout:manage"]);
  });

  it("gives each tool only what its schema names, and all that it requires", async () => {
    const { asked } = await run();
    for (const { tool, body } of asked.filter((one) => one.tool)) {
      const { properties, required = [] } = known.get(tool).inputSchema;
      const given = Object.keys(body.params.arguments);
      expect([tool, given.filter((name) => !(name in properties))]).toEqual([tool, []]);
      expect([tool, required.filter((name) => !given.includes(name))]).toEqual([tool, []]);
    }
  });

  it("repeats the change under its own key", async () => {
    const { asked } = await run();
    const [first, again, removal] = asked.filter(({ tool }) => changes.includes(tool)).map(({ body }) => body.params);
    expect(again.arguments).toEqual(first.arguments);
    expect(removal.arguments.idempotencyKey).not.toBe(first.arguments.idempotencyKey);
  });

  it.each([
    ["without the setting", { env: { SMOKE_AGENT_TOOLS: "" } }],
    ["in production", { env: { STRIPE_MONEY_SMOKE_ENVIRONMENT: "production" } }],
    ["at production's address", { baseUrl: "https://marketplace.chasesets.com" }],
    ["for an account that was there before", { account: null }],
  ])("asks nothing %s", async (_, options) => {
    const { result, asked } = await run(options);
    expect(result).toBe("skipped");
    expect(asked).toEqual([]);
  });

  it.each([
    ["ordering.list-orders", inside, "Expected the purchases to be answered, but it failed inside."],
    [
      "settlement.get-wallet",
      { told: { isError: true, content: [{ type: "text", text: words }] } },
      "Expected the wallet to be answered, but it was refused.",
    ],
    ["inventory.list-items", { told: { structuredContent: {} } }, "Expected the stock to be told in the usual form."],
    ["payments.get-payment", inside, "Expected a missing payment to be refused as missing."],
    ["identity.get-account", { status: 503 }, "Expected the account to return 200, got 503 none."],
  ])("goes on and ends the link where %s fails", async (name, answer, told) => {
    const { result, state, tools } = await run({ refuse: (tool) => (tool === name ? answer : null) });
    expect(result.error.startsWith(told)).toBe(true);
    expect(tools).toEqual(every);
    expect(state.token).toBeNull();
  });

  it("takes the card out and ends the link after a repetition that made a second line", async () => {
    const second = (tool, count) =>
      tool === "checkout.add-cart-line" && count === 2
        ? { told: { structuredContent: { cartLineId: "line_9" } } }
        : null;
    const { result, state } = await run({ refuse: second });
    expect(result.error).toBe("Expected repeating that request to name the same line.");
    expect(state.lines.size).toBe(0);
    expect(state.token).toBeNull();
  });

  it("tries again to take the card out and to end the link", async () => {
    let failed = 0;
    const { result, state, tools } = await run({
      refuse: (name) =>
        (name === "checkout.remove-cart-line" || name === "POST /ucp/oauth/revoke") && (failed += 1) % 3 !== 0
          ? { status: 503 }
          : null,
    });
    expect(result.status).toBe("ok");
    expect(tools.filter((tool) => tool === "checkout.remove-cart-line")).toHaveLength(3);
    expect(state.token).toBeNull();
  });

  it("ends the link as the account's owner where the agent can't", async () => {
    const { result, state } = await run({
      refuse: (name) => (name === "POST /ucp/oauth/revoke" ? { status: 500 } : null),
    });
    expect(result.error).toBe("Expected ending the link to return 200, got 500 internal_error.");
    expect(state.token).toBeNull();
  });

  it("ends a link whose token never arrived", async () => {
    const { result, state, tools } = await run({
      refuse: (name) => (name === "POST /ucp/oauth/token" ? { status: 502, isLost: true } : null),
    });
    expect(result.error).toBe("Expected taking a token for the code to return 200, got 502 internal_error.");
    expect(tools).toEqual(reads.slice(0, 2));
    expect(state.token).toBeNull();
  });

  it("says so where the link still works after it was ended", async () => {
    const { result } = await run({ refuse: (name) => (name.endsWith("/revoke") ? { status: 500 } : null) });
    expect(result.error).toBe(
      "Expected ending the link to return 200, got 500 internal_error. " +
        "Expected ending what is left of the link to return 200, got 500 internal_error. " +
        "Expected a call after the link was ended to return 401, got 200 none.",
    );
  });

  it("takes a card out whose line it learned only from the repeated request", async () => {
    const { result, state, tools } = await run({
      refuse: (name, count) => (name === "checkout.add-cart-line" && count === 1 ? { status: 502 } : null),
    });
    expect(result.status).toBe("ok");
    expect(tools.filter((tool) => tool === "checkout.add-cart-line")).toHaveLength(3);
    expect(state.lines.size).toBe(0);
  });

  it.each([
    "POST /ucp/oauth/register",
    "GET /ucp/oauth/authorize",
    "POST /ucp/oauth/authorize",
    "POST /ucp/oauth/token",
  ])("calls nothing as an agent where %s fails", async (name) => {
    const { result, tools } = await run({ refuse: (asked) => (asked === name ? { status: 500 } : null) });
    expect(result.error).toMatch(/^Expected [a-z ]+ to return \d+, got 500 internal_error\.$/);
    expect(tools).toEqual(reads.slice(0, 2));
  });

  it("only warns with that setting, in one line without names", async () => {
    const { result, warnings } = await run({
      env: { SMOKE_AGENT_TOOLS: "warn" },
      refuse: (name) => (name.includes(".") ? { status: 500 } : null),
    });
    expect(result.status).toBe("failed");
    expect(warnings).toEqual([`::warning title=Staging agent tools::${result.reason}`]);
    expect(result.reason).not.toMatch(/words|acc_|cat_|prd_|line_|client_|secret|the agent/);
  });

  it("is set in the staging part of the release alone, and only warns", () => {
    const set = readdirSync(".github/workflows").flatMap((name) => {
      const source = readFileSync(`.github/workflows/${name}`, "utf8");
      return [...source.matchAll(/SMOKE_AGENT_TOOLS: \S+/g)].map(({ 0: line, index }) => [
        name,
        line,
        source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: staging", index) >
          source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: production", index),
      ]);
    });
    expect(set).toEqual([["platform-production.yml", "SMOKE_AGENT_TOOLS: warn", true]]);
  });
});
