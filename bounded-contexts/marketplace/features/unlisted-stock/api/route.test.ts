import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { McpRequestProtocolContext } from "@chase-sets/platform-runtime/mcp";
import type { MarketplaceApiEnv } from "../../../api";
import { createUnlistedStockMcpHandlers } from "./mcp";
import { createUnlistedStockRoutes } from "./route";
import { UnlistedStockError, type UnlistedStockServices, type UnlistedStockSummary } from "./runtime";

const actor = {
  sessionId: "sess_1",
  tenantId: "tnt_1",
  userId: "usr_1",
  accountId: "acc_seller",
  membershipId: "mem_1",
  roleKey: "manager",
  permissions: ["listings.view", "listings.manage"],
} satisfies ResolvedActor;
const context = {
  tenantId: "tnt_1",
  audit: { performedByUserId: "usr_1", forAccountId: "acc_seller" },
  trace: {},
} as never;
const summary: UnlistedStockSummary = { unlisted: { items: 3, units: 9 }, review: null };

type Services = Pick<UnlistedStockServices, "read" | "listReviewItems" | "start" | "setPrices" | "confirm">;

function setup(signedInAs: ResolvedActor | null = actor) {
  const services = {
    read: vi.fn<Services["read"]>(async () => summary),
    listReviewItems: vi.fn<Services["listReviewItems"]>(async () => []),
    start: vi.fn<Services["start"]>(async () => summary),
    setPrices: vi.fn<Services["setPrices"]>(async () => summary),
    confirm: vi.fn<Services["confirm"]>(async () => summary),
  };
  const app = new Hono<MarketplaceApiEnv>();
  app.use("*", async (c, next) => {
    if (signedInAs) c.set("actor", signedInAs);
    c.set("context", context);
    await next();
  });
  app.route("/", createUnlistedStockRoutes(services));
  const post = (path: string, body: unknown) =>
    app.request(`http://local${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const tool = (name: string, args: Record<string, unknown>) =>
    createUnlistedStockMcpHandlers(services).toolHandlers[name]!({
      actor: signedInAs,
      tool: null as never,
      arguments: args,
      request: new Request("http://local/mcp"),
      protocol: {
        protocolVersion: "2025-06-18",
        stateless: false,
        clientInfo: null,
        clientCapabilities: null,
      } satisfies McpRequestProtocolContext,
    });
  return { services, get: (path: string) => app.request(`http://local${path}`), post, tool };
}

const prices = [
  { inventoryItemId: "inv_one", priceAmount: "4.99" },
  { inventoryItemId: "inv_two", priceAmount: null },
];

describe("unlisted stock routes", () => {
  it("reads and changes only the signed-in seller's own review", async () => {
    const f = setup();
    expect(await (await f.get("/")).json()).toEqual(summary);
    expect(await (await f.get("/items?view=needs-price&limit=20&offset=40")).json()).toEqual({ items: [] });
    await f.get("/items");
    expect((await f.post("/", {})).status).toBe(200);
    expect((await f.post("/prices", { revision: 2, prices })).status).toBe(200);
    expect((await f.post("/confirm", { revision: 3 })).status).toBe(200);
    expect(f.services.read).toHaveBeenCalledWith("acc_seller");
    expect(f.services.listReviewItems.mock.calls).toEqual([
      [{ accountId: "acc_seller", view: "needs-price", limit: 20, offset: 40 }],
      [{ accountId: "acc_seller", view: "ready", limit: 50, offset: 0 }],
    ]);
    expect(f.services.start).toHaveBeenCalledWith("acc_seller");
    expect(f.services.setPrices).toHaveBeenCalledWith({ accountId: "acc_seller", revision: 2, prices });
    expect(f.services.confirm).toHaveBeenCalledWith({ accountId: "acc_seller", revision: 3 }, context);
  });

  it("asks for a sign-in, and for the permission each request needs", async () => {
    const signedOut = setup(null);
    expect((await signedOut.get("/")).status).toBe(401);
    expect((await signedOut.post("/confirm", { revision: 1 })).status).toBe(401);

    const viewer = setup({ ...actor, permissions: ["listings.view"] });
    expect((await viewer.get("/")).status).toBe(200);
    expect((await viewer.get("/items")).status).toBe(200);
    for (const [path, body] of [
      ["/", {}],
      ["/prices", { revision: 1, prices }],
      ["/confirm", { revision: 1 }],
    ] as const)
      expect((await viewer.post(path, body)).status).toBe(403);
    for (const change of [viewer.services.start, viewer.services.setPrices, viewer.services.confirm])
      expect(change).not.toHaveBeenCalled();

    const stranger = setup({ ...actor, permissions: [] });
    expect((await stranger.get("/items")).status).toBe(403);
  });

  it.each([
    ["/", { accountId: "acc_other" }],
    ["/", "not json"],
    ["/prices", { revision: 1, prices: [] }],
    ["/prices", { revision: 1, prices: [{ inventoryItemId: "inv_one" }] }],
    ["/prices", { revision: 1, prices, accountId: "acc_other" }],
    ["/confirm", {}],
    ["/confirm", { revision: 0 }],
    ["/confirm", { revision: 1, inventoryItemIds: ["inv_one"] }],
  ])("refuses POST %s with %j", async (path, body) => {
    const f = setup();
    const response = await f.post(path, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "invalid-request", message: "invalid-request" } });
    for (const change of [f.services.start, f.services.setPrices, f.services.confirm])
      expect(change).not.toHaveBeenCalled();
  });

  it.each(["?view=everything", "?limit=201", "?offset=-1", "?accountId=acc_other"])(
    "refuses GET /items%s",
    async (query) => {
      const f = setup();
      expect((await f.get(`/items${query}`)).status).toBe(400);
      expect(f.services.listReviewItems).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["invalid-request", 400],
    ["review-changed", 409],
    ["prices-expired", 409],
    ["nothing-ready", 409],
  ] as const)("answers %s with %i", async (code, status) => {
    const f = setup();
    f.services.confirm.mockRejectedValue(new UnlistedStockError(code, "What to do next."));
    const response = await f.post("/confirm", { revision: 1 });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { code, message: "What to do next." } });
  });
});

describe("unlisted stock MCP tools", () => {
  it("call the same review as the routes", async () => {
    const f = setup();
    const accountId = "acc_seller";
    expect(await f.tool("marketplace.get-unlisted-stock-review", { accountId })).toEqual({
      ...summary,
      view: "ready",
      items: [],
    });
    expect(f.services.listReviewItems).toHaveBeenCalledWith({ accountId, view: "ready", limit: 50, offset: 0 });
    // Items are read after the revision, so ones that changed in between are refused when it is sent back.
    expect(f.services.read.mock.invocationCallOrder[0]).toBeLessThan(
      f.services.listReviewItems.mock.invocationCallOrder[0]!,
    );
    expect(await f.tool("marketplace.start-unlisted-stock-review", { accountId })).toEqual(summary);
    expect(f.services.start).toHaveBeenCalledWith(accountId);
    await f.tool("marketplace.set-unlisted-stock-prices", { accountId, revision: 2, prices });
    expect(f.services.setPrices).toHaveBeenCalledWith({ accountId, revision: 2, prices });
    await f.tool("marketplace.confirm-unlisted-stock-listings", { accountId, revision: 3 });
    expect(f.services.confirm).toHaveBeenCalledWith({ accountId, revision: 3 }, context);
  });

  it("refuse another account, a dry run and a missing revision", async () => {
    const f = setup();
    const confirm = "marketplace.confirm-unlisted-stock-listings";
    await expect(f.tool(confirm, { accountId: "acc_other", revision: 1 })).rejects.toThrow("must match");
    await expect(f.tool(confirm, { accountId: "acc_seller", revision: 1, dryRun: true })).rejects.toThrow("dryRun");
    await expect(f.tool(confirm, { accountId: "acc_seller" })).rejects.toThrow();
    await expect(f.tool(confirm, { revision: 1 })).rejects.toThrow("accountId is required");
    expect(f.services.confirm).not.toHaveBeenCalled();
  });
});
