import { describe, expect, it, vi } from "vitest";
import { parseEbayOAuthConfiguration, ebaySetupDeclaration } from "../domain/configuration";
import { Hono } from "hono";
import type { DeploymentEnvironment } from "@chase-sets/platform-runtime/config-schema";
import { module as channelsModule } from "../../../index";
import { buildChannelsApi, type ChannelsApiEnv } from "../../../api";
import { channelProviderRegistry } from "../../publication-port/api/registry";
import { testContext } from "../../connections/tests/test-support";

describe("ebay-sandbox-registration-gate", () => {
  it("serves exactly the host-gated Connect list, not a marketplace registry", async () => {
    for (const enabled of [false, true]) {
      const db = {
        query: async () => ({ rows: [] }),
        connect: async () => {
          throw new Error("not-used");
        },
      };
      const services = channelsModule.createServices(db, {
        channelSaleRecorder: async () => {
          throw new Error("not-used");
        },
        ebayOAuthConfiguration: enabled ? parseEbayOAuthConfiguration("sandbox", "app", "secret", "runame") : null,
      });
      const app = new Hono<ChannelsApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", { accountId: "acc_owner", permissions: ["channels.view", "channels.manage"] });
        c.set("context", testContext);
        await next();
      });
      app.route("/", buildChannelsApi(services, { deploymentEnvironment: "test" }));
      const response = await app.request("/connections/providers");
      expect(await response.json()).toEqual({
        items: [
          { providerKey: "tcgplayer", environment: "sandbox" },
          ...(enabled ? [{ providerKey: "ebay", environment: "sandbox" }] : []),
        ],
      });
      const detail = vi.spyOn(services.ebayConnection!, "detail").mockResolvedValue({
        status: "pending-setup",
        environment: "sandbox",
        capabilities: ["connection", "sellerSetup"],
        remoteRevocation: null,
        renewalNeeded: true,
      });
      const existing = await app.request("/ebay/connections/synthetic-connection");
      expect(existing.status).toBe(200);
      expect(await existing.json()).toMatchObject({
        status: "pending-setup",
        authorizationAvailable: enabled,
        renewalNeeded: true,
      });
      expect(detail).toHaveBeenCalledWith({ accountId: "acc_owner", connectionId: "synthetic-connection" });
      if (!enabled) {
        expect((await app.request("/ebay/consent")).status).toBe(404);
        for (const [path, body] of [
          ["start", { publication: false, connectionId: null }],
          ["callback", { state: "a".repeat(43), code: "synthetic-code" }],
          ["declined", { state: "a".repeat(43) }],
        ] as const) {
          const rejected = await app.request(`/ebay/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          expect(rejected.status).toBe(409);
          expect(await rejected.json()).toEqual({ error: { code: "unavailable" } });
        }
      }
      const rejected = await app.request("/ebay/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ publication: false, connectionId: null, environment: "production" }),
      });
      expect(rejected.status).not.toBe(200);
      await expect(
        services.connections.connectChannel(
          { connectionId: "synthetic-id", accountId: "acc_owner", providerKey: "ebay" },
          { deploymentEnvironment: "test" },
          testContext,
        ),
      ).rejects.toMatchObject({ code: "invalid-input" });
    }
    expect(channelProviderRegistry.list().some((provider) => provider.providerKey === "ebay")).toBe(false);
  });
  it("connects real accounts only where the production deployment turned them on", async () => {
    const production = parseEbayOAuthConfiguration("production", "app", "PRD-secret", "runame", true);
    const db = {
      query: async () => ({ rows: [] }),
      connect: async () => {
        throw new Error("not-used");
      },
    };
    const providers = async (
      ebayOAuthConfiguration: typeof production,
      deploymentEnvironment: DeploymentEnvironment,
    ) => {
      const services = channelsModule.createServices(db, {
        channelSaleRecorder: async () => {
          throw new Error("not-used");
        },
        ebayOAuthConfiguration,
      });
      const app = new Hono<ChannelsApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", { accountId: "acc_owner", permissions: ["channels.view", "channels.manage"] });
        c.set("context", testContext);
        await next();
      });
      app.route("/", buildChannelsApi(services, { deploymentEnvironment }));
      const { items } = (await (await app.request("/connections/providers")).json()) as {
        items: { providerKey: string; environment: string }[];
      };
      return items.filter((item) => item.providerKey === "ebay");
    };
    expect(await providers(production, "production")).toEqual([{ providerKey: "ebay", environment: "production" }]);
    // Neither environment's connection is ever offered in the other's deployment.
    expect(await providers(production, "staging")).toEqual([]);
    expect(await providers(parseEbayOAuthConfiguration("sandbox", "app", "secret", "runame"), "production")).toEqual(
      [],
    );
  });
  it("requires all three host-owned values, and an explicit switch for real accounts", () => {
    expect(parseEbayOAuthConfiguration("production", "app", "PRD-secret", "runame")).toBeNull();
    expect(parseEbayOAuthConfiguration("production", "app", "PRD-secret", "runame", false)).toBeNull();
    expect(parseEbayOAuthConfiguration("other", "app", "PRD-secret", "runame", true)).toBeNull();
    expect(parseEbayOAuthConfiguration("production", "app", "PRD-secret", "runame", true)).toEqual({
      environment: "production",
      clientId: "app",
      clientSecret: "PRD-secret",
      ruName: "runame",
    });
    // Turned on without usable values, or with the test application's secret, is a broken deployment.
    for (const values of [
      ["", "PRD-secret", "runame"],
      ["app", "", "runame"],
      ["app", "PRD-secret", undefined],
      ["app", "PRD-secret\n", "runame"],
      ["app", "SBX-secret", "runame"],
    ])
      expect(() => parseEbayOAuthConfiguration("production", values[0], values[1], values[2], true)).toThrow(
        /^ebay_production_connection_configuration_invalid$/,
      );
    // The switch does not turn a test deployment into a real one, nor may it hold the real secret.
    expect(parseEbayOAuthConfiguration("sandbox", "app", "secret", "runame", true)?.environment).toBe("sandbox");
    expect(parseEbayOAuthConfiguration("sandbox", "app", "PRD-secret", "runame")).toBeNull();
    for (const missing of [0, 1, 2]) {
      const values = ["app", "secret", "runame"];
      values[missing] = "";
      expect(parseEbayOAuthConfiguration("sandbox", ...(values as [string, string, string]))).toBeNull();
    }
    expect(parseEbayOAuthConfiguration("sandbox", "app", "secret", "runame")).toEqual({
      environment: "sandbox",
      clientId: "app",
      clientSecret: "secret",
      ruName: "runame",
    });
    expect(ebaySetupDeclaration("production")).toMatchObject({ providerKey: "ebay", environment: "production" });
    expect(ebaySetupDeclaration("sandbox").requirements).toEqual({
      credential: "required",
      requiredPolicyKeys: ["ebay.fulfillment", "ebay.payment", "ebay.return"],
      binding: "one-or-more-current",
    });
  });
});
