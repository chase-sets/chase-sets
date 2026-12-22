import { createChannelsServicesForTest } from "../../../tests/channels-services-test-support";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { buildChannelsApi, type ChannelsApiEnv } from "../../../api";
import { channelConnectionRoutes } from "../api/route";
import {
  ChannelConnectionError,
  type ChannelConnectionServices,
  type ChannelConnectionState,
  type PublicChannelConnection,
} from "../domain/contracts";
import { testContext } from "./test-support";
import { createUnavailableOutboundSyncServices } from "../../outbound-sync/tests/test-support";
import { createUnavailableListingCompositionServices } from "../../listing-composition/tests/service-stub";

const dto: PublicChannelConnection = {
  connectionId: "connection_1",
  providerKey: "fixture-provider",
  environment: "sandbox",
  status: "active",
  createdAt: "2026-09-05T00:00:00.000Z",
  allowedActions: ["pause", "disconnect"],
  storageLocationIds: ["location_1"],
};

describe("channel-connection-http-contract", () => {
  it("adds connect and activate while preserving the five existing connection method/path rows", () => {
    const routes = channelConnectionRoutes(createServices()).routes.map(({ method, path }) => `${method} ${path}`);
    expect(routes).toEqual([
      "POST /",
      "POST /:id/activate",
      "GET /",
      "GET /providers",
      "GET /:id",
      "POST /:id/pause",
      "POST /:id/resume",
      "POST /:id/disconnect",
    ]);
  });

  it("returns the exact closed DTO across list, detail, and all three committed mutations", async () => {
    const app = createApp(createServices());
    for (const [request, expectedStatus] of [
      [
        new Request("http://local/api/channels/connections", {
          method: "POST",
          body: JSON.stringify({ providerKey: "fixture-provider" }),
        }),
        201,
      ],
      [
        new Request("http://local/api/channels/connections/connection_1/activate", {
          method: "POST",
          body: JSON.stringify({ storageLocationIds: [] }),
        }),
        200,
      ],
      [new Request("http://local/api/channels/connections"), 200],
      [new Request("http://local/api/channels/connections/connection_1"), 200],
      [new Request("http://local/api/channels/connections/connection_1/pause", { method: "POST" }), 200],
      [new Request("http://local/api/channels/connections/connection_1/resume", { method: "POST" }), 200],
      [new Request("http://local/api/channels/connections/connection_1/disconnect", { method: "POST" }), 200],
    ] as const) {
      const response = await app.request(request);
      expect(response.status).toBe(expectedStatus);
      const body = await response.json();
      const item = "items" in body ? body.items[0] : body;
      expect(Object.keys(item)).toEqual([
        "connectionId",
        "providerKey",
        "environment",
        "status",
        "createdAt",
        "allowedActions",
        "storageLocationIds",
      ]);
      expect(item).toEqual(dto);
      expect(JSON.stringify(body)).not.toMatch(/accountId|credentialReference|bindings|adversarial-secret-marker/);
    }
  });

  it("rejects renamed actions, malformed activation, request bodies, and invalid paging uniformly", async () => {
    const app = createApp(createServices());
    for (const [path, method, expected] of [
      ["/api/channels/connections/connection_1/paused", "POST", 404],
      ["/api/channels/connections/connect", "POST", 404],
      ["/api/channels/connections/connection_1/activate", "POST", 400],
      ["/api/channels/connections?unknown=x", "GET", 400],
      ["/api/channels/connections?limit=101", "GET", 400],
      ["/api/channels/connections?status=unknown", "GET", 400],
    ] as const) {
      expect((await app.request(`http://local${path}`, { method })).status).toBe(expected);
    }
    const bodyResponse = await app.request("http://local/api/channels/connections/connection_1/resume", {
      method: "POST",
      body: JSON.stringify({ credentialReference: "should-not-be-accepted" }),
    });
    expect(bodyResponse.status).toBe(400);
  });

  it("normalizes absent and foreign detail to the same 404", async () => {
    const services = createServices();
    services.getConnection = async () => null;
    const response = await createApp(services).request("http://local/api/channels/connections/foreign");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: "connection-not-found", message: "connection-not-found" },
    });
  });
  it.each(["pause", "disconnect"])("reports %s closure pending as a conflict, never an applied DTO", async (action) => {
    const services = createServices();
    const pending = async () => {
      throw new ChannelConnectionError("connection-change-pending");
    };
    services.pauseChannelConnection = pending;
    services.disconnectChannelConnection = pending;
    const response = await createApp(services).request(`http://local/api/channels/connections/connection_1/${action}`, {
      method: "POST",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "connection-change-pending", message: "connection-change-pending" },
    });
  });
});

function createApp(services: ChannelConnectionServices, permissions = ["channels.view", "channels.manage"]) {
  const app = new Hono<ChannelsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", { accountId: "acc_owner", permissions });
    c.set("context", testContext);
    await next();
  });
  app.route(
    "/api/channels",
    buildChannelsApi({
      ...createChannelsServicesForTest(),
      connections: services,
      outboundSync: createUnavailableOutboundSyncServices(),
      listingComposition: createUnavailableListingCompositionServices(),
      projectors: [],
    }),
  );
  return app;
}

function createServices(): ChannelConnectionServices {
  const state: ChannelConnectionState = {
    ...dto,
    accountId: "acc_owner",
    credentialReference: "credential-reference-1",
    bindings: [{ storageLocationId: "location_1", revision: 1 }],
  };
  const command = async () => ({ state, version: 2, newEvents: [], storedEvents: [] });
  return {
    connectChannel: command,
    activateChannelConnection: command,
    pauseChannelConnection: command,
    resumeChannelConnection: command,
    disconnectChannelConnection: command,
    getConnection: async () => dto,
    listConnections: async () => ({ items: [dto] }),
    projectors: [],
  };
}
