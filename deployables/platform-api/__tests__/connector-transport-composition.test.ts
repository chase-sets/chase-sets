import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { CHANNEL_CONNECTOR_SCOPE_FAMILY } from "@chase-sets/auth-context";
import { module as channelsModule, TCGPLAYER_CONNECTOR_REDIRECT_URI } from "@chase-sets/channels";
import {
  isChannelsServices,
  type ChannelsServices,
  type ConnectorTransportServices,
  readAdmittedConnectorInboundEvents,
} from "@chase-sets/channels/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { Hono } from "hono";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

describe("connector-feed-bootstrap-and-manifest", () => {
  it("refuses malformed late-mounted Auth before registration touches storage", async () => {
    const unexpectedStorage = vi.fn((): never => {
      throw new Error("unexpected-storage");
    });
    const authQuery = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] });
    const auditQuery = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] });
    const runtime = createPlatformApiHost({
      pools: Object.fromEntries(
        getPlatformApiContextsForRuntimeProfile("public").map((name) => [
          name,
          {
            query: name === "auth" ? authQuery : name === "channels" ? auditQuery : unexpectedStorage,
            connect: unexpectedStorage,
          },
        ]),
      ),
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
      },
    });
    const channels = runtime.services.channels;
    if (!isChannelsServices(channels)) throw new Error("Expected mounted Channels services.");
    const app = buildPlatformApiApp(runtime);
    const mountedAuth = runtime.services.auth;
    const registration = {
      redirect_uri: TCGPLAYER_CONNECTOR_REDIRECT_URI,
      scope: CHANNEL_CONNECTOR_SCOPE_FAMILY.scopes.join(" "),
      token_endpoint_auth_method: "none",
    };
    const postRegistration = (path: string, input = registration) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
    const route = "/channel-connector/oauth/register";

    Reflect.deleteProperty(runtime.services, "auth");
    await expect(channels.connectorFeed.register(registration)).rejects.toThrow(
      "Connector authentication is unavailable.",
    );
    Reflect.set(runtime.services, "auth", { db: { query: authQuery } });
    await expect(channels.connectorFeed.register(registration)).rejects.toThrow(
      "Connector authentication is unavailable.",
    );
    expect(auditQuery).not.toHaveBeenCalled();
    const unavailable = await postRegistration(route);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: "unavailable" });
    expect(unavailable.headers.get("location")).toBeNull();

    Reflect.set(runtime.services, "auth", mountedAuth);
    const unpinned = await postRegistration(route, {
      ...registration,
      redirect_uri: "https://synthetic.example/callback",
    });
    expect(unpinned.status).toBe(400);
    expect(await unpinned.json()).toEqual({ error: "invalid-request" });
    expect(unpinned.headers.get("location")).toBeNull();
    expect((await postRegistration("/api/channels-webhooks/register")).status).toBe(404);
    expect(app.routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: "POST", path: "/api/channels-webhooks/ebay/account-deletion" }),
      ]),
    );
    expect(authQuery).not.toHaveBeenCalled();

    const accepted = await postRegistration(route);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ...registration, client_id: expect.stringMatching(/^cc_client_/) });
    expect(authQuery).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("INSERT INTO auth_connector_clients"), [
      expect.stringMatching(/^cc_client_/),
      TCGPLAYER_CONNECTOR_REDIRECT_URI,
      expect.any(String),
    ]);
    expect(unexpectedStorage).not.toHaveBeenCalled();
  });

  it("retains the actual aggregate, public handoff export and existing sessionless mount ordinals", async () => {
    const unavailable = async (): Promise<never> => {
      throw new Error("unexpected-db-call");
    };
    const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] });
    const services = channelsModule.createServices(
      { query, connect: unavailable },
      { channelSaleRecorder: unavailable },
    );
    expectTypeOf(services).toEqualTypeOf<ChannelsServices>();
    expectTypeOf(services.connectorFeed.claim).toEqualTypeOf<ConnectorTransportServices["claim"]>();
    expect(isChannelsServices(services)).toBe(true);
    expect(typeof readAdmittedConnectorInboundEvents).toBe("function");
    const claim = vi
      .spyOn(services.connectorFeed, "claim")
      .mockResolvedValue({ reservation: null, pollWindowSeconds: 60, connectionState: "active" });
    vi.spyOn(services.connectorFeed, "resolveTransportPolicy").mockResolvedValue({
      leaseMs: 1_800_000,
      pollWindowSeconds: 60,
      maxOperationsPerClaim: 100,
      maxIngestBytes: 33_554_432,
      maxIngestRecords: 100_000,
      liveExportIntervalSeconds: 21_600,
    });
    const mounts = channelsModule.buildApis(services);
    expect(mounts.map(({ mountPath, contextMountOrdinal }) => ({ mountPath, contextMountOrdinal }))).toEqual([
      { mountPath: "/api/channels", contextMountOrdinal: 1 },
      { mountPath: "/channel-connector/oauth", contextMountOrdinal: 2 },
      { mountPath: "/api/channels-webhooks", contextMountOrdinal: 3 },
    ]);
    const credential = mounts.find((mount) => mount.mountPath === "/channel-connector/oauth");
    if (!(credential?.router instanceof Hono)) throw new Error("missing-connector-router");
    expect(credential.router.routes.filter((route) => route.method === "POST").map((route) => route.path)).toEqual([
      "/register",
      "/token",
      "/revoke",
      "/connections/:connectionId/claim",
      "/connections/:connectionId/report",
      "/connections/:connectionId/ingest",
    ]);
    const app = new Hono();
    for (const mount of mounts) {
      if (!(mount.router instanceof Hono)) throw new Error("invalid-context-router");
      app.route(mount.mountPath, mount.router);
    }
    const response = await app.request("/channel-connector/oauth/connections/connection_test/claim", {
      method: "POST",
      headers: { authorization: "Bearer synthetic-connector", "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reservation: null, pollWindowSeconds: 60 });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]?.[3]).toBe("claim");
    expect(
      credential.router.routes.some(
        (route) => route.method === "GET" && route.path === "/tcgplayer-staged-import-dispatch-policy",
      ),
    ).toBe(true);
    const floor = await app.request(
      "/channel-connector/oauth/tcgplayer-staged-import-dispatch-policy?reservationId=synthetic&requestNonce=" +
        "a".repeat(32),
    );
    expect(floor.status).toBe(403);
    expect(await floor.json()).toEqual({ code: "authorization-refused" });
    expect(query.mock.calls.at(-1)?.[1]?.[3]).toBe("tcgplayer-staged-import-dispatch-policy");
    const denied = await app.request("/api/channels/connections");
    expect(denied.status).toBe(401);
  });
  it.each([
    "verifyCredential",
    "claim",
    "report",
    "ingest",
    "readAdmittedConnectorInboundEvents",
    "readStagedImportDispatchPolicy",
    "withGrantAuthority",
  ])("does not accept an aggregate missing %s", (method) => {
    const unavailable = async (): Promise<never> => {
      throw new Error("unexpected-db-call");
    };
    const services = channelsModule.createServices(
      { query: unavailable, connect: unavailable },
      { channelSaleRecorder: unavailable },
    );
    expect(
      isChannelsServices({
        ...services,
        connectorFeed: Object.fromEntries(Object.entries(services.connectorFeed).filter(([key]) => key !== method)),
      }),
    ).toBe(false);
  });
});
