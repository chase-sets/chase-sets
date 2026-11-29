import type { ResolvedActor } from "@chase-sets/auth-context";
import { CHASE_SETS_READ_AFTER_WRITE_HEADER, encodeFreshWriteReceipt } from "@chase-sets/http/responses";
import { expect, it, vi } from "vitest";
import { buildPlatformApiApp } from "../src/app";
import { createRouteInventoryRuntime, createServiceProxy } from "./route-inventory-test-support";

it.each(["public", "proof"] as const)(
  "keeps the suggestion, bulk preview, and item routes distinct in %s",
  async (runtimeProfile) => {
    const items = [{ catalogItemId: "item-1", slug: "ember", title: "Ember", subtitle: null, category: null }];
    const preview = {
      totalMatches: 0,
      eligibleCount: 0,
      skippedCount: 0,
      overLimit: false,
      limit: 24,
      lines: [],
      skippedItems: [],
    };
    const suggestItems = vi.fn(async (_query: string, _limit?: number) => items);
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
    const resolveActor = vi.fn(async (request: Request) =>
      request.headers.get("Authorization") === authorization ? grantActor : null,
    );
    const isActiveGrant = vi.fn(async (_accountId: string, _grantId: string) => false);
    const unused = createServiceProxy();
    const runtime = createRouteInventoryRuntime({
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
    let catalogPosition = "7";
    const projectionName = "discovery-item-detail-projection";
    const projectionGroups = runtime.projectionGroups.map((group) =>
      group.targetContextName === "discovery" && group.projectionName === projectionName
        ? {
            ...group,
            subscriptionRunners: [
              {
                sourceContextName: "catalog",
                refreshStatus: async () => ({ lastGlobalPosition: catalogPosition, state: "running" }),
              },
            ],
          }
        : group,
    );
    const app = Reflect.apply(buildPlatformApiApp, undefined, [
      { ...runtime, projectionGroups },
      { runtimeProfile, resolveActor, readConsistency: { timeoutMs: 0 } },
    ]);
    const root = "/api/marketplace/items";

    const blank = await app.request(root + "/suggest?q=%20");
    expect(blank.status).toBe(200);
    expect(await blank.json()).toEqual({ items: [], count: 0 });
    expect(suggestItems).not.toHaveBeenCalled();
    expect(isActiveGrant).not.toHaveBeenCalled();

    const anonymous = await app.request(root + "/suggest?q=ember&q=ignored&limit=2");
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toEqual({ items, count: 1 });
    expect(suggestItems.mock.calls).toEqual([["ember", 2, { signal: expect.any(AbortSignal) }]]);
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

    // The item-detail freshness declaration currently also matches /items/suggest.
    const receipt = encodeFreshWriteReceipt({
      observedAtMs: Date.now(),
      sources: [{ sourceContextName: "catalog", maxGlobalPosition: "42", eventIds: ["evt_catalog"] }],
    });
    const headers = { [CHASE_SETS_READ_AFTER_WRITE_HEADER]: receipt };
    const stale = await app.request(root + "/suggest?q=ember", { headers });
    expect(stale.status).toBe(503);
    expect(await stale.json()).toMatchObject({
      error: {
        code: "projection_freshness_timeout",
        pending: [{ targetContextName: "discovery", projectionName, lastGlobalPosition: "7" }],
      },
    });
    expect(suggestItems).toHaveBeenCalledTimes(2);

    const staleHead = await app.request(root + "/suggest?q=ember", { method: "HEAD", headers });
    expect(staleHead.status).toBe(503);
    expect(await staleHead.text()).toBe("");
    expect(suggestItems).toHaveBeenCalledTimes(2);

    catalogPosition = "42";
    const current = await app.request(root + "/suggest?q=ember", { headers });
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({ items, count: 1 });
    expect(suggestItems).toHaveBeenCalledTimes(3);

    const currentHead = await app.request(root + "/suggest?q=ember", { method: "HEAD", headers });
    expect(currentHead.status).toBe(200);
    expect(currentHead.headers.get("content-type")).toContain("application/json");
    expect(await currentHead.text()).toBe("");
    expect(suggestItems).toHaveBeenCalledTimes(4);

    suggestItems.mockRejectedValueOnce(new Error("internal detail"));
    const failure = await app.request(root + "/suggest?q=ember");
    expect(failure.status).toBe(500);
    expect(await failure.json()).toEqual({ error: { code: "internal_error", message: "Internal server error." } });
  },
);
