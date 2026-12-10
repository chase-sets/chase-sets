import type { CatalogServices } from "@chase-sets/catalog/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import * as platformOperations from "@chase-sets/platform-operations/server";
import { afterEach, expect, it, vi } from "vitest";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

afterEach(() => vi.restoreAllMocks());

it.each(["landing", "public"] as const)("binds Provider Connections at the %s API mount", async (runtimeProfile) => {
  const channelsQuery = vi.fn<PgQueryable["query"]>();
  const unexpectedStorage = vi.fn(async (): Promise<never> => {
    throw new Error("Only the Channels read model may be queried.");
  });
  const bind = vi.spyOn(platformOperations, "createProviderConnectionsCrossContext");
  const runtime = createPlatformApiHost({
    runtimeProfile,
    pools: Object.fromEntries(
      getPlatformApiContextsForRuntimeProfile(runtimeProfile).map((name) => [
        name,
        { query: name === "channels" ? channelsQuery : unexpectedStorage, connect: unexpectedStorage },
      ]),
    ),
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    },
  });
  expect(bind).toHaveBeenCalledTimes(1);
  if (runtimeProfile === "landing") {
    expect(bind.mock.results[0]?.value).not.toHaveProperty("channels");
  } else {
    expect(bind.mock.results[0]?.value).toHaveProperty("channels", expect.any(Function));
    channelsQuery.mockResolvedValue({ rows: [] });
  }
  expect(channelsQuery).not.toHaveBeenCalled();

  let canView = false;
  const app = buildPlatformApiApp(runtime, {
    runtimeProfile,
    resolveActor: async () => ({
      sessionId: "sess_synthetic",
      tenantId: "tenant_synthetic",
      userId: "user_synthetic",
      accountId: "acc_synthetic",
      membershipId: "member_synthetic",
      roleKey: "platform-admin",
      permissions: canView ? ["provider-connections.view"] : [],
    }),
  });
  const request = () => app.request("/api/platform/provider-connections");
  expect((await request()).status).toBe(403);
  expect(channelsQuery).not.toHaveBeenCalled();

  canView = true;
  Reflect.deleteProperty(runtime.services, "catalog");
  const beforeCatalog = await request();
  expect(beforeCatalog.status).toBe(200);
  expect(await beforeCatalog.json()).toMatchObject({ catalog: { state: "unavailable", rows: [] } });

  const generatedAt = "2026-01-01T00:00:00.000Z";
  const readCatalog = vi.fn<CatalogServices["sourceObservations"]["getCatalogIntegrationControlPlaneReadiness"]>();
  readCatalog.mockResolvedValue({
    generatedAt,
    rolloutControls: { generatedAt, controls: [] },
    units: [],
    providerUsage: [],
  });
  const sourceObservations = { getCatalogIntegrationControlPlaneReadiness: readCatalog };
  Reflect.set(runtime.services, "catalog", { sourceObservations });
  channelsQuery.mockClear().mockResolvedValueOnce({
    rows: [
      { connection_id: "conn_synthetic", account_id: "acc_synthetic", provider_key: "synthetic", status: "active" },
    ],
  });

  const response = await request();
  expect(response.status).toBe(200);
  const snapshot = await response.json();
  expect(snapshot.catalog).toEqual({ state: "available", rows: [] });
  expect(readCatalog).toHaveBeenCalledExactlyOnceWith();
  expect(readCatalog.mock.contexts[0]).toBe(sourceObservations);
  if (runtimeProfile === "landing") {
    expect(snapshot.channels).toEqual({ state: "unavailable", rows: [] });
    expect(channelsQuery).not.toHaveBeenCalled();
  } else {
    expect(snapshot.channels).toEqual({
      state: "available",
      rows: [
        {
          id: "conn_synthetic",
          accountId: "acc_synthetic",
          provider: "synthetic",
          status: "active",
          owner: "channels",
          capability: "channel-connection",
          credentialReadiness: "unknown",
          health: "unknown",
          observedAt: null,
          destination: null,
          freshness: null,
          ageSeconds: null,
          freshnessState: "unknown",
        },
      ],
    });
    expect(channelsQuery).toHaveBeenCalledTimes(2);
    expect(channelsQuery).toHaveBeenNthCalledWith(1, expect.stringContaining("FROM channel_connections"), [null, 100]);
    expect(channelsQuery).toHaveBeenNthCalledWith(2, expect.stringContaining("FROM channel_connection_health"), [
      ["conn_synthetic"],
    ]);
  }
  expect(unexpectedStorage).not.toHaveBeenCalled();
});
