import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { contextManifest as discoveryManifest, module as discoveryModule } from "@chase-sets/discovery";
import { createDiscoverySuggestionReader, type DiscoveryServices } from "@chase-sets/discovery/server";
import { recordCommittedEvents, type StoredEvent } from "@chase-sets/event-core";
import {
  CHASE_SETS_COMMIT_RECEIPT_HEADER,
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  decodeCommitReceipt,
  encodeFreshWriteReceipt,
} from "@chase-sets/http/responses";
import { resolveApiHostMounts } from "@chase-sets/platform-runtime/api";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildPlatformApiApp } from "../src/app";
import { createPlatformDiscoverySuggestionReader } from "../src/discovery-suggestion-reader";
import { createRouteInventoryRuntime, createServiceProxy } from "./route-inventory-test-support";

beforeAll(() => {
  vi.stubEnv("OBSERVABILITY_ENABLED", "true");
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1");
  vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", "");
  vi.stubEnv("OTEL_PROPAGATORS", "tracecontext,baggage");
  vi.stubEnv("OTEL_TRACES_SAMPLER", "parentbased_traceidratio");
  vi.stubEnv("OTEL_TRACES_SAMPLER_ARG", "1");
});

afterAll(() => vi.unstubAllEnvs());

it.each([
  { runtimeProfile: "public", backend: "incumbent" },
  { runtimeProfile: "proof", backend: "incumbent" },
  { runtimeProfile: "public", backend: "reader" },
  { runtimeProfile: "proof", backend: "reader" },
] as const)(
  "keeps the suggestion, bulk preview, and item routes distinct in $runtimeProfile with $backend",
  async ({ runtimeProfile, backend }) => {
    const items = [
      { catalogItemId: "item-1", slug: "ember", title: "Ember", subtitle: null, cardVariant: null, category: null },
    ];
    const preview = {
      totalMatches: 0,
      eligibleCount: 0,
      skippedCount: 0,
      overLimit: false,
      limit: 24,
      lines: [],
      skippedItems: [],
    };
    const projection = vi.fn(async () => {
      throw new Error("The selected reader must not query the incumbent projection or policy");
    });
    const send = vi.fn(async (_request: Request) => Response.json({ items, count: 1 }));
    const suggestionReader = createDiscoverySuggestionReader("http://discovery-reader.invalid", send, 5_000);
    const suggestItems = vi.fn<DiscoveryServices["items"]["search"]["suggestItems"]>(
      backend === "reader"
        ? discoveryModule.createServices({ query: projection } as never, { suggestionReader }).items.search.suggestItems
        : async () => items,
    );
    const previewBulkAdd = vi.fn(async () => preview);
    const getItemDetail = vi.fn(async (_id: string) => null);
    const grantActor: ResolvedActor = {
      sessionId: "agent:test-grant",
      tenantId: "tenant-1",
      userId: "user-1",
      accountId: "account-1",
      membershipId: "membership-1",
      roleKey: "buyer",
      permissions: [],
      agentGrant: {
        grantId: "test-grant",
        platformProfileUrl: "https://example.test/agent",
        scopes: [],
        rolePermissions: [],
      },
    };
    const authorization = "Bearer revoked-discovery-test";
    const catalogAuthorization = "Bearer catalog-publisher-fixture";
    const catalogActor: ResolvedActor = {
      ...grantActor,
      agentGrant: undefined,
      roleKey: "platform-admin",
      permissions: ["catalog.manage"],
    };
    const resolveActor = vi.fn(async (request: Request) => {
      const header = request.headers.get("Authorization");
      if (header === catalogAuthorization) return catalogActor;
      return header === authorization ? grantActor : null;
    });
    const isActiveGrant = vi.fn(async (_accountId: string, _grantId: string) => false);
    const unused = createServiceProxy();
    const runtime = createRouteInventoryRuntime({
      catalog: Object.create(unused as object, {
        items: {
          value: {
            previewBulkPublish: async () => ({ items: [] }),
            commandHandler: async (input: unknown) => {
              expect(input).toMatchObject({
                streamId: "catalog.item-cat_fixture",
                command: { type: "PublishCatalogItem" },
              });
              const at = new Date().toISOString() as StoredEvent["occurredAt"];
              // Stand in for the committed append, not for the route or its receipt encoder.
              recordCommittedEvents([
                {
                  eventId: "evt_catalog" as StoredEvent["eventId"],
                  streamId: "catalog.item-cat_fixture",
                  streamVersion: 1,
                  globalPosition: "42" as StoredEvent["globalPosition"],
                  tenantId: "tenant-1" as StoredEvent["tenantId"],
                  eventType: "catalog.catalog-item.published",
                  payload: {},
                  metadata: {},
                  occurredAt: at,
                  recordedAt: at,
                  performedByUserId: "user-1" as StoredEvent["performedByUserId"],
                  forAccountId: "account-1" as StoredEvent["forAccountId"],
                },
              ]);
              return { version: 1, state: { status: "published" } };
            },
          },
        },
      }),
      identity: Object.create(unused as object, {
        agentGrantRevocations: { value: { isActiveGrant }, enumerable: true },
      }),
      discovery: {
        items: { search: { suggestItems, previewBulkAdd }, detail: { getItemDetail }, market: unused },
        productAlerts: unused,
        savedListPicker: unused,
        categories: unused,
        browse: unused,
        googleShoppingSync: unused,
      },
    });
    const searchProjection = "discovery-search-item-projection";
    const detailProjection = "discovery-item-detail-projection";
    const marketProjection = "discovery-market-projection";
    const catalogPositions = new Map([
      [searchProjection, "7"],
      [detailProjection, "42"],
      [marketProjection, "42"],
    ]);
    const projectionGroups = runtime.projectionGroups.map((group) => {
      if (group.targetContextName !== "discovery" || !catalogPositions.has(group.projectionName)) return group;
      expect(group.sourceContextNames).toContain("catalog");
      return {
        ...group,
        subscriptionRunners: [
          {
            sourceContextName: "catalog",
            refreshStatus: async () => ({
              lastGlobalPosition: catalogPositions.get(group.projectionName)!,
              state: "running",
            }),
          },
        ],
      };
    });
    const app = Reflect.apply(buildPlatformApiApp, undefined, [
      { ...runtime, projectionGroups },
      { runtimeProfile, resolveActor, readConsistency: { timeoutMs: 0 } },
    ]);
    const root = "/api/marketplace/items";
    const inventory = discoveryManifest.readAfterWriteRouteInventory.find(
      (entry) => entry.id === "discovery.catalog-publish-to-suggestions-receipt",
    );
    const destination = inventory?.destination;
    expect(destination).toMatchObject({
      apiContextName: "discovery",
      apiMountPath: "/api/marketplace",
      apiRoutePath: "/items/suggest",
    });
    const mounts = resolveApiHostMounts(runtime as unknown as Parameters<typeof resolveApiHostMounts>[0]).filter(
      (mount) => mount.contextName === destination?.apiContextName && mount.mountPath === destination?.apiMountPath,
    );
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toMatchObject({
      readFreshnessRoutes: expect.arrayContaining([
        expect.objectContaining({ routePath: "/items/suggest", methods: ["GET", "HEAD"], useServingContext: true }),
      ]),
      router: { routes: expect.arrayContaining([expect.objectContaining({ method: "GET", path: "/items/suggest" })]) },
    });

    const blank = await app.request(root + "/suggest?q=%20");
    expect(blank.status).toBe(200);
    expect(await blank.json()).toEqual({ items: [], count: 0 });
    expect(suggestItems).not.toHaveBeenCalled();
    expect(isActiveGrant).not.toHaveBeenCalled();

    const anonymous = await app.request(root + "/suggest?q=ember&q=ignored&limit=1000000000000000000000");
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toEqual({ items, count: 1 });
    expect(suggestItems.mock.calls).toEqual([["ember", 1e21, { signal: expect.any(AbortSignal) }]]);
    if (backend === "reader") {
      expect(new URL(send.mock.calls[0]![0].url).search).toBe("?q=ember&limit=8");
      send.mockClear();
    }
    suggestItems.mockClear();

    resolveActor.mockClear();
    const suggestion = await app.request(root + "/suggest?%71=ignored&q=ember&q=last&%6Cimit=1&limit=2junk", {
      headers: { Authorization: authorization },
    });
    expect(suggestion.status).toBe(200);
    expect(await suggestion.json()).toEqual({ items, count: 1 });
    expect(resolveActor.mock.calls.map(([request]) => request.headers.get("Authorization"))).toContain(authorization);
    expect(isActiveGrant).toHaveBeenCalledWith(grantActor.accountId, grantActor.agentGrant?.grantId);
    expect(isActiveGrant.mock.invocationCallOrder[0]).toBeLessThan(suggestItems.mock.invocationCallOrder[0]!);
    expect(suggestItems.mock.calls).toEqual([["ember", 2, { signal: expect.any(AbortSignal) }]]);
    if (backend === "reader") {
      expect(isActiveGrant.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
    }

    const bulk = await app.request(root + "/bulk-cart-preview");
    expect(bulk.status).toBe(200);
    expect(await bulk.json()).toEqual(preview);
    expect(previewBulkAdd).toHaveBeenCalledTimes(1);
    expect(getItemDetail).not.toHaveBeenCalled();

    const item = await app.request(root + "/suggestion");
    expect(item.status).toBe(404);
    expect(getItemDetail.mock.calls).toEqual([["suggestion"]]);
    expect(suggestItems).toHaveBeenCalledTimes(1);

    const head = await app.request(root + "/suggest?q=ember&limit=2", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("application/json");
    expect(await head.text()).toBe("");
    expect(suggestItems.mock.calls).toEqual([
      ["ember", 2, { signal: expect.any(AbortSignal) }],
      ["ember", 2, { signal: expect.any(AbortSignal) }],
    ]);

    const write = await app.request(root + "/suggest?q=ember", { method: "POST" });
    expect(write.status).toBe(404);
    expect(suggestItems).toHaveBeenCalledTimes(2);

    const catalogWrite = {
      method: "POST",
      headers: { Authorization: catalogAuthorization, "Content-Type": "application/json" },
      body: "{}",
    };
    const previewResponse = await app.request("/api/catalog/items/bulk-publish/preview", catalogWrite);
    expect(previewResponse.status).toBe(200);
    expect(previewResponse.headers.has(CHASE_SETS_COMMIT_RECEIPT_HEADER)).toBe(false);

    const published = await app.request("/api/catalog/items/cat_fixture/publish", catalogWrite);
    expect(published.status).toBe(200);
    const sources = decodeCommitReceipt(published.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER));
    expect(sources).toEqual([{ sourceContextName: "catalog", maxGlobalPosition: "42", eventIds: ["evt_catalog"] }]);
    const receipt = encodeFreshWriteReceipt({ observedAtMs: Date.now(), sources });
    const headers = { [CHASE_SETS_READ_AFTER_WRITE_HEADER]: receipt };
    // A receipt on an ordinary item read still waits only on its own dependencies.
    const receiptItem = await app.request(root + "/suggestion", { headers });
    expect(receiptItem.status).toBe(404);
    expect(getItemDetail.mock.calls).toEqual([["suggestion"], ["suggestion"]]);

    async function expectSuggestionPending(projectionName: string, requestHeaders = headers) {
      const stale = await app.request(root + "/suggest?q=ember", { headers: requestHeaders });
      expect(stale.status).toBe(503);
      expect(await stale.json()).toMatchObject({
        error: {
          code: "projection_freshness_timeout",
          pending: [{ targetContextName: "discovery", projectionName, lastGlobalPosition: "7" }],
        },
      });
      const staleHead = await app.request(root + "/suggest?q=ember", { method: "HEAD", headers: requestHeaders });
      expect(staleHead.status).toBe(503);
      expect(await staleHead.text()).toBe("");
      expect(suggestItems).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledTimes(backend === "reader" ? 2 : 0);
    }

    const conflictingHint = { ...headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: "fulfillment" };
    await expectSuggestionPending(searchProjection);
    await expectSuggestionPending(searchProjection, conflictingHint);
    // Keep the pre-existing item-detail and market gates matched by /items/:id.
    catalogPositions.set(searchProjection, "42");
    for (const projectionName of [detailProjection, marketProjection]) {
      catalogPositions.set(projectionName, "7");
      await expectSuggestionPending(projectionName);
      await expectSuggestionPending(projectionName, conflictingHint);
      catalogPositions.set(projectionName, "42");
    }

    const current = await app.request(root + "/suggest?q=ember", {
      headers: { ...conflictingHint, Authorization: authorization, Cookie: "synthetic=session" },
    });
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({ items, count: 1 });
    expect(suggestItems).toHaveBeenCalledTimes(3);

    const currentHead = await app.request(root + "/suggest?q=ember", { method: "HEAD", headers: conflictingHint });
    expect(currentHead.status).toBe(200);
    expect(currentHead.headers.get("content-type")).toContain("application/json");
    expect(await currentHead.text()).toBe("");
    expect(suggestItems).toHaveBeenCalledTimes(4);

    if (backend === "reader") {
      expect(
        send.mock.calls.map(([request]) => [request.method, new URL(request.url).search, [...request.headers]]),
      ).toEqual([
        ["GET", "?q=ember&limit=2", [["accept", "application/json"]]],
        ["GET", "?q=ember&limit=2", [["accept", "application/json"]]],
        ["GET", "?q=ember&limit=8", [["accept", "application/json"]]],
        ["GET", "?q=ember&limit=8", [["accept", "application/json"]]],
      ]);
      send.mockResolvedValueOnce(new Response("internal detail", { status: 503 }));
    } else {
      suggestItems.mockRejectedValueOnce(new Error("internal detail"));
    }
    const failure = await app.request(root + "/suggest?q=ember");
    expect(failure.status).toBe(500);
    expect(await failure.json()).toEqual({ error: { code: "internal_error", message: "Internal server error." } });
    expect(send).toHaveBeenCalledTimes(backend === "reader" ? 5 : 0);
    expect(projection).not.toHaveBeenCalled();
  },
);

it("attributes the selected reader's wire request without forwarding caller baggage or credentials", async () => {
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const incomingSpanId = "00f067aa0ba902b7";
  const traceparent = `00-${traceId}-${incomingSpanId}-01`;
  const captured: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    captured.push(request.headers);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ items: [], count: 0 }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 loopback test server");
    const projection = vi.fn(async () => {
      throw new Error("The selected reader must not query the incumbent projection or policy");
    });
    const suggestionReader = createPlatformDiscoverySuggestionReader(`http://127.0.0.1:${address.port}`, 5_000);
    const discovery = discoveryModule.createServices({ query: projection } as never, { suggestionReader });
    const app = Reflect.apply(buildPlatformApiApp, undefined, [
      createRouteInventoryRuntime({ discovery }),
      { runtimeProfile: "public", resolveActor: async () => null, readConsistency: { timeoutMs: 0 } },
    ]);
    const result = await app.request("/api/marketplace/items/suggest?q=ember", {
      headers: {
        traceparent,
        baggage: "synthetic-private=caller-value",
        authorization: "Bearer synthetic-actor",
        cookie: "synthetic=session",
      },
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ items: [], count: 0 });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    expect(captured[0]?.traceparent).not.toBe(traceparent);
    expect(captured[0]?.baggage).toBeUndefined();
    expect(captured[0]?.authorization).toBeUndefined();
    expect(captured[0]?.cookie).toBeUndefined();
    expect(projection).not.toHaveBeenCalled();
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});
