import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgentOAuthScopedPermissions, resolveRolePermissions } from "@chase-sets/auth-context";
import {
  aggregateSellerAttentionQueue,
  buildSellerAttentionItem,
  type SellerAttentionQueue,
  type SellerAttentionSource,
} from "@chase-sets/seller-attention-queue";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import { createMcpRoutes, type McpRequestProtocolContext } from "@chase-sets/platform-runtime/mcp";
import { marketplaceService } from "@chase-sets/platform-runtime/mcp-contracts/catalog/marketplace";
import { createSellerDeskMcpHandlers } from "./mcp";
import { Hono } from "hono";
import type { MarketplaceApiEnv } from "../../../api";
import { createSellerAttentionQueueRoutes } from "./route";
import { createSellerAttentionQueueRuntime } from "../read-model/runtime";

const actor = {
  sessionId: "sess_1",
  tenantId: "tnt_1",
  userId: "usr_1",
  accountId: "acc_seller",
  membershipId: "mem_1",
  roleKey: "manager",
  permissions: [
    "inventory.view",
    "listings.view",
    "offers.view",
    "fulfillment.view",
    "payouts.view",
    "channels.view",
    "pricing.view",
  ],
} satisfies ResolvedActor;

const protocol = {
  protocolVersion: "2025-06-18",
  stateless: false,
  clientInfo: null,
  clientCapabilities: null,
} satisfies McpRequestProtocolContext;

const QUEUE_TOOL = "marketplace.get-seller-attention-queue";

/** Calls the tool over the MCP route as an agent whose grant has exactly the scopes the tool declares. */
async function callAsAgent(sources: readonly SellerAttentionSource[]) {
  const tool = marketplaceService.tools.find(({ name }) => name === QUEUE_TOOL)!;
  const scopes = tool.permissionBoundary.requiredScopes!;
  const rolePermissions = resolveRolePermissions("owner");
  const agent: ResolvedActor = {
    ...actor,
    roleKey: "owner",
    permissions: resolveAgentOAuthScopedPermissions(scopes, rolePermissions),
    agentGrant: {
      grantId: "lpa_1",
      platformProfileUrl: "https://agent.example/.well-known/ucp",
      scopes,
      rolePermissions,
    },
  };
  const app = new Hono<{ Variables: { actor: ResolvedActor } }>();
  app.use("*", async (c, next) => {
    c.set("actor", agent);
    await next();
  });
  app.route(
    "/",
    createMcpRoutes({
      services: [marketplaceService],
      toolHandlers: createSellerDeskMcpHandlers(createSellerAttentionQueueRuntime(sources)).toolHandlers,
    }),
  );
  const response = await app.request("/", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "1",
      method: "tools/call",
      params: { name: QUEUE_TOOL, arguments: { accountId: agent.accountId } },
    }),
  });
  const { result } = (await response.json()) as {
    result: { isError?: boolean; content: unknown; structuredContent: SellerAttentionQueue };
  };
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return { agent, queue: result.structuredContent };
}

const listingItem = (entityId: string) =>
  buildSellerAttentionItem({
    source: "listing-action",
    entityId,
    severity: "info",
    summary: { code: "listing-needs-action", params: { action: "paused" } },
    observedAt: "2026-07-15T00:00:00.000Z",
  });

describe("Seller Desk MCP handlers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("answers a connected agent and leaves out the channel and repricing work it may not read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const loadChannels = vi.fn(async () => []);
    const loadRepricing = vi.fn(async () => []);
    const { agent, queue } = await callAsAgent([
      { id: "channel-action", load: loadChannels },
      { id: "pricing-repricing", load: loadRepricing },
      { id: "listing-action", load: async () => [listingItem("lst_1")] },
    ]);

    expect([...agent.permissions].sort()).toEqual([
      "fulfillment.view",
      "inventory.view",
      "listings.view",
      "offers.view",
      "payouts.view",
    ]);
    expect(loadChannels).not.toHaveBeenCalled();
    expect(loadRepricing).not.toHaveBeenCalled();
    expect(queue.items).toEqual([listingItem("lst_1")]);
    expect(queue.sources).toEqual([
      {
        id: "channel-action",
        status: "unavailable",
        itemCount: 0,
        reason: "No permission to view sales channels.",
        reasonCode: "permission-required",
      },
      {
        id: "pricing-repricing",
        status: "unavailable",
        itemCount: 0,
        reason: "No permission to view repricing.",
        reasonCode: "permission-required",
      },
      { id: "listing-action", status: "available", itemCount: 1 },
    ]);
    expect(queue.degraded).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns the 100 most urgent items and counts them all", async () => {
    const listings = Array.from({ length: 150 }, (_, index) => listingItem(`lst_${index}`));
    const offer = buildSellerAttentionItem({
      source: "offer-response",
      entityId: "off_1",
      severity: "warning",
      summary: { code: "offer-awaiting-response", params: {} },
      observedAt: "2026-07-15T00:00:00.000Z",
    });
    const { queue } = await callAsAgent([
      { id: "listing-action", load: async () => listings },
      { id: "offer-response", load: async () => [offer] },
    ]);

    expect(queue.items).toHaveLength(100);
    expect(queue.items[0]).toEqual(offer);
    expect(queue.rollup.total).toBe(151);
    expect(queue.rollup.bySource["listing-action"]).toBe(150);
  });

  it("logs why a source failed and gives the agent only a plain sentence", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { agent, queue } = await callAsAgent([
      { id: "channel-action", load: async () => [] },
      {
        id: "listing-action",
        load: async () => {
          throw new Error('relation "marketplace_listing_pages" does not exist');
        },
      },
    ]);

    expect(queue.sources[1]).toEqual({
      id: "listing-action",
      status: "unavailable",
      itemCount: 0,
      reason: "This could not be read right now. Try again later.",
      reasonCode: "read-failed",
    });
    expect(JSON.stringify(queue)).not.toContain("marketplace_listing_pages");
    expect(warn.mock.calls).toEqual([
      [
        "[marketplace] a seller attention source could not be read for an agent",
        {
          sourceId: "listing-action",
          accountId: agent.accountId,
          error: 'relation "marketplace_listing_pages" does not exist',
        },
      ],
    ]);
  });

  it("channel-action-shared-facades carries the identical mixed descriptor and single rollup over HTTP and MCP", async () => {
    const item = buildSellerAttentionItem({
      source: "channel-action",
      entityId: "synthetic-connection",
      severity: "critical",
      summary: {
        code: "channel-action-open",
        params: {
          reasonCount: 1,
          topReason: "polling",
          manualReason: "recovery",
          connectionId: "synthetic-connection",
        },
      },
      observedAt: "2026-09-13T00:00:00Z",
    });
    const queue = createSellerAttentionQueueRuntime([{ id: "channel-action", load: async () => [item] }]);
    const app = new Hono<MarketplaceApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      await next();
    });
    app.route("/", createSellerAttentionQueueRoutes(queue));
    const web = await (await app.request("http://local/")).json();
    const handlers = createSellerDeskMcpHandlers(queue);
    const mcp = await handlers.toolHandlers["marketplace.get-seller-attention-queue"]({
      actor,
      tool: null as never,
      arguments: { accountId: actor.accountId },
      request: new Request("http://local/mcp"),
      protocol,
    });
    expect(web).toEqual(mcp);
    expect(web.items).toEqual([item]);
    expect(web.rollup.total).toBe(1);
    expect(web.rollup.bySource["channel-action"]).toBe(1);
  });
  it("returns the same aggregated queue object that the web Seller Desk consumes", async () => {
    const expected = await aggregateSellerAttentionQueue(
      [
        {
          id: "listing-action",
          load: async () => [
            buildSellerAttentionItem({
              source: "listing-action",
              entityId: "lst_1",
              severity: "info",
              summary: { code: "listing-needs-action", params: { action: "paused" } },
              observedAt: "2026-07-15T00:00:00.000Z",
            }),
          ],
        },
      ],
      { accountId: "acc_seller", now: "2026-07-15T12:00:00.000Z" },
    );
    const loadQueue = vi.fn(async () => expected);
    const handlers = createSellerDeskMcpHandlers({ loadQueue }, () => "2026-07-15T12:00:00.000Z");

    const result = await handlers.toolHandlers["marketplace.get-seller-attention-queue"]?.({
      actor,
      tool: null as never,
      arguments: { accountId: "acc_seller" },
      request: new Request("https://api.test/mcp"),
      protocol,
    });

    expect(result).toEqual(expected);
    expect(loadQueue).toHaveBeenCalledWith({ accountId: "acc_seller", now: "2026-07-15T12:00:00.000Z" }, new Map());
  });

  it("rejects an account outside the authenticated seller scope", async () => {
    const handlers = createSellerDeskMcpHandlers({ loadQueue: vi.fn() });

    await expect(
      handlers.toolHandlers["marketplace.get-seller-attention-queue"]?.({
        actor,
        tool: null as never,
        arguments: { accountId: "acc_other" },
        request: new Request("https://api.test/mcp"),
        protocol,
      }),
    ).rejects.toThrow("accountId must match the authenticated actor account.");
  });
});
