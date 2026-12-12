import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { DiscoveryApiEnv } from "../../../api";
import { createSavedListPickerRoutes } from "./route";
import type { SavedListPickerServices } from "./runtime";

function buildApp(actor: DiscoveryApiEnv["Variables"]["actor"], services: SavedListPickerServices) {
  const app = new Hono<DiscoveryApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/account/saved-lists", createSavedListPickerRoutes(services));
  return app;
}

function actor(permissions: string[] = ["accounts.view"]): NonNullable<DiscoveryApiEnv["Variables"]["actor"]> {
  return {
    sessionId: "ses_1",
    tenantId: "tnt_identity",
    userId: "usr_1",
    accountId: "acc_1",
    membershipId: "mbr_1",
    roleKey: "owner",
    permissions,
  };
}

describe("Discovery Saved List Addition routes", () => {
  it("returns the signed-in account's local recent-list view", async () => {
    const items = [
      {
        listId: "lst_2",
        title: "Cards to trade",
        lineCount: 0,
        trackedUnitCount: 0,
        version: 1,
        changedAt: "2026-07-14T00:00:00.000Z",
      },
      {
        listId: "lst_1",
        title: "Trade targets",
        lineCount: 2,
        trackedUnitCount: 5,
        version: 4,
        changedAt: "2026-07-14T00:00:00.000Z",
      },
    ];
    const services: SavedListPickerServices = {
      listRecent: vi.fn(async () => items),
    };
    const response = await buildApp(actor(), services).request(
      "/account/saved-lists/recent?ownerAccountId=acc_other&accountId=acc_other&limit=1",
      { headers: { "x-account-id": "acc_other" } },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ items, total: 2, count: 2 });
    expect(services.listRecent).toHaveBeenCalledExactlyOnceWith({ ownerAccountId: "acc_1" });
  });

  it("returns an empty list and zero counts for an account without recent saved lists", async () => {
    const services: SavedListPickerServices = { listRecent: vi.fn(async () => []) };
    const response = await buildApp({ ...actor(), accountId: "acc_other" }, services).request(
      "/account/saved-lists/recent?ownerAccountId=acc_1",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ items: [], total: 0, count: 0 });
    expect(services.listRecent).toHaveBeenCalledExactlyOnceWith({ ownerAccountId: "acc_other" });
  });

  it("requires authentication", async () => {
    const services: SavedListPickerServices = { listRecent: vi.fn(async () => []) };
    const response = await buildApp(null, services).request("/account/saved-lists/recent?accountId=acc_1");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: { code: "authentication_required", message: "Sign in to manage Saved Lists." },
    });
    expect(services.listRecent).not.toHaveBeenCalled();
  });

  it("requires account read permission", async () => {
    const services: SavedListPickerServices = { listRecent: vi.fn(async () => []) };
    const response = await buildApp(actor([]), services).request("/account/saved-lists/recent");

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: { code: "authorization_forbidden", message: "This account cannot manage Saved Lists." },
    });
    expect(services.listRecent).not.toHaveBeenCalled();
  });
});
