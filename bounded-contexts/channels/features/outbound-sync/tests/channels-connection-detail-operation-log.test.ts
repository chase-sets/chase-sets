import { createChannelsServicesForTest } from "../../../tests/channels-services-test-support";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { buildChannelsApi, type ChannelsApiEnv } from "../../../api";
import type { ChannelConnectionServices } from "../../connections/domain/contracts";
import { createUnavailableListingCompositionServices } from "../../listing-composition/tests/service-stub";
import { OutboundSyncError, type OutboundSyncServices } from "../domain/contracts";
import { createUnavailableOutboundSyncServices } from "./test-support";
import { readStagedHolds } from "../api/staged-holds";

const marketplaceOpenApiPath = path.resolve(import.meta.dirname, "../../../../../docs/api/marketplace.openapi.json");

describe("channels-connection-detail-operation-log", () => {
  it("shows seller action first, then what stops every listing, and ranks each group by listing count", async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        { reason: "staged-unavailable", listings: 1, reconnect_id: null },
        { reason: "staged-invalid", listings: 2, reconnect_id: null },
        { reason: "staged-signIn", listings: 3, reconnect_id: null },
        { reason: "staged-session", listings: 1, reconnect_id: "own" },
        { reason: "staged-unlinked", listings: 4, reconnect_id: null },
      ],
    });
    const holds = await readStagedHolds({ query }, { accountId: "acc-owner" });
    expect(holds.map(({ reason }) => reason)).toEqual(["signIn", "invalid", "session", "unavailable", "unlinked"]);
    expect(holds[2]?.reconnectId).toBe("own");
  });

  it("reads inventory holds only for the signed-in Channels viewer and refuses account overrides", async () => {
    const items = [{ heldListings: 1, summary: "1 listing on hold.", nextAction: "We'll retry automatically." }];
    const readInventorySyncHolds = vi.fn(async () => items);
    const services = { ...createUnavailableOutboundSyncServices(), readInventorySyncHolds };
    const path = "/api/channels/connections/sync/holds";
    const app = createApp(connections(), services);
    expect((await createApp(connections(), services, []).request(path)).status).toBe(403);
    expect((await app.request(path + "?accountId=foreign")).status).toBe(400);
    expect(readInventorySyncHolds).not.toHaveBeenCalled();
    const response = await app.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ items });
    expect(readInventorySyncHolds).toHaveBeenCalledWith("acc-owner");
  });

  it("authenticates through the Channels API and returns a complete account-scoped result", async () => {
    const readLog = vi.fn(async () => ({ items: [], completeness: { kind: "complete" as const, total: 0 } }));
    const readSummary = vi.fn(async () => ({
      completeness: { kind: "complete" as const, total: 0 },
      succeeded: 0,
      failed: 0,
      pending: 0,
      inFlight: 0,
      blocked: 0,
      inlineEventToProviderAckMs: { p50: null, p95: null, p99: null },
      claimedEventToProviderAckMs: { p50: null, p95: null, p99: null },
    }));
    const app = createApp(connections(), {
      ...createUnavailableOutboundSyncServices(),
      readOutboundOperationLog: readLog,
      readOutboundOperationSummary: readSummary,
    });
    const response = await app.request("http://local/api/channels/connections/connection-a/outbound-operations");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      connection: { connectionId: "connection-a" },
      log: { items: [], completeness: { kind: "complete", total: 0 } },
      summary: { completeness: { kind: "complete", total: 0 } },
    });
    expect(readLog).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "acc-owner", connectionId: "connection-a" }),
    );
    expect(readSummary).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "acc-owner", connectionId: "connection-a" }),
    );
  });

  it("makes a foreign connection byte-identical to missing and performs no operation read", async () => {
    const readLog = vi.fn();
    const readSummary = vi.fn();
    const app = createApp(connections(), {
      ...createUnavailableOutboundSyncServices(),
      readOutboundOperationLog: readLog,
      readOutboundOperationSummary: readSummary,
    });
    const missing = await app.request("http://local/api/channels/connections/missing/outbound-operations");
    const foreign = await app.request("http://local/api/channels/connections/foreign/outbound-operations");
    expect({ status: missing.status, body: await missing.text() }).toEqual({
      status: foreign.status,
      body: await foreign.text(),
    });
    expect(readLog).not.toHaveBeenCalled();
    expect(readSummary).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed", "not-a-date"],
    ["empty", ""],
  ])("rejects a %s `to` with the stable invalid_request 400 before any operation read", async (_case, to) => {
    const readLog = vi.fn();
    const readSummary = vi.fn();
    const app = createApp(connections(), {
      ...createUnavailableOutboundSyncServices(),
      readOutboundOperationLog: readLog,
      readOutboundOperationSummary: readSummary,
    });
    const response = await app.request(
      `http://local/api/channels/connections/connection-a/outbound-operations?to=${encodeURIComponent(to)}`,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "invalid_request", message: "invalid_request" } });
    expect(readLog).not.toHaveBeenCalled();
    expect(readSummary).not.toHaveBeenCalled();
  });

  it("derives the default window from a valid `to` and leaves the remaining query validation to the service", async () => {
    const readLog = vi.fn(async () => ({ items: [], completeness: { kind: "complete" as const, total: 0 } }));
    const readSummary = vi.fn(async () => {
      throw new OutboundSyncError("invalid-input");
    });
    const app = createApp(connections(), {
      ...createUnavailableOutboundSyncServices(),
      readOutboundOperationLog: readLog,
      readOutboundOperationSummary: readSummary,
    });
    const response = await app.request(
      "http://local/api/channels/connections/connection-a/outbound-operations?to=2026-09-07T19:00:00.000Z&limit=7",
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "invalid_request", message: "invalid_request" } });
    expect(readLog).toHaveBeenCalledWith({ accountId: "acc-owner", connectionId: "connection-a", limit: 7 });
    expect(readSummary).toHaveBeenCalledWith({
      accountId: "acc-owner",
      connectionId: "connection-a",
      window: { from: "2026-08-08T19:00:00.000Z", to: "2026-09-07T19:00:00.000Z" },
    });
  });

  it("emits a connection whose 200 body conforms exactly to the documented OutboundConnection schema", async () => {
    const app = createApp(connections(), {
      ...createUnavailableOutboundSyncServices(),
      readOutboundOperationLog: async () => ({ items: [], completeness: { kind: "complete" as const, total: 0 } }),
      readOutboundOperationSummary: async () => ({
        completeness: { kind: "complete" as const, total: 0 },
        succeeded: 0,
        failed: 0,
        pending: 0,
        inFlight: 0,
        blocked: 0,
        inlineEventToProviderAckMs: { p50: null, p95: null, p99: null },
        claimedEventToProviderAckMs: { p50: null, p95: null, p99: null },
      }),
    });
    const response = await app.request("http://local/api/channels/connections/connection-a/outbound-operations");
    expect(response.status).toBe(200);
    const { connection } = (await response.json()) as { connection: Record<string, unknown> };
    const schema = readOutboundConnectionSchema();

    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(connection).sort()).toEqual([...schema.required].sort());
    expect(Object.keys(connection).sort()).toEqual(Object.keys(schema.properties).sort());
    expect(schema.properties.createdAt).toEqual({ type: "string", format: "date-time" });
    for (const [key, property] of Object.entries(schema.properties)) {
      const actualType = Array.isArray(connection[key]) ? "array" : typeof connection[key];
      expect({ key, type: actualType }).toEqual({ key, type: property.type });
      if (property.enum) expect(property.enum).toContain(connection[key]);
      if (property.format === "date-time")
        expect(new Date(String(connection[key])).toISOString()).toBe(connection[key]);
    }
  });
});

function readOutboundConnectionSchema() {
  const document = JSON.parse(readFileSync(marketplaceOpenApiPath, "utf8")) as {
    components: {
      schemas: Record<
        string,
        {
          additionalProperties?: boolean;
          required: readonly string[];
          properties: Record<string, { type: string; enum?: readonly string[]; format?: string }>;
        }
      >;
    };
  };
  return document.components.schemas.OutboundConnection;
}

function createApp(
  connectionsService: ChannelConnectionServices,
  outboundSync: OutboundSyncServices,
  permissions = ["channels.view"],
) {
  const app = new Hono<ChannelsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", { accountId: "acc-owner", permissions });
    await next();
  });
  app.route(
    "/api/channels",
    buildChannelsApi({
      ...createChannelsServicesForTest(),
      connections: connectionsService,
      listingComposition: createUnavailableListingCompositionServices(),
      outboundSync,
      projectors: [],
    }),
  );
  return app;
}

function connections(): ChannelConnectionServices {
  const unavailable = async (): Promise<never> => Promise.reject(new Error("not reached"));
  return {
    connectChannel: unavailable,
    activateChannelConnection: unavailable,
    pauseChannelConnection: unavailable,
    resumeChannelConnection: unavailable,
    disconnectChannelConnection: unavailable,
    getConnection: async ({ accountId, connectionId }) =>
      accountId === "acc-owner" && connectionId === "connection-a"
        ? {
            connectionId,
            providerKey: "synthetic-provider",
            environment: "sandbox",
            status: "active",
            createdAt: "2026-09-07T18:00:00.000Z",
            allowedActions: ["pause", "disconnect"],
            storageLocationIds: ["location-a"],
          }
        : null,
    listConnections: unavailable,
    projectors: [],
  };
}
