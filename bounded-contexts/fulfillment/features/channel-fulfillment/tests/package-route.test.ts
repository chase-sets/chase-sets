import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { FulfillmentApiEnv } from "../../../api";
import { createChannelPackageRoutes } from "../api/package-route";

const ATTEMPT = "123e4567-e89b-42d3-a456-426614174000";
const IDEMPOTENCY = "123e4567-e89b-42d3-a456-426614174001";

function service(overrides: Record<string, unknown> = {}) {
  return {
    pack: vi.fn(async () => ({ packageId: "pkg_1", version: 1, state: "packed" })),
    dispatch: vi.fn(async () => ({ packageId: "pkg_1", version: 2, state: "dispatched" })),
    ...overrides,
  };
}

function appWithActor(permissions: readonly string[], packageService = service()) {
  const app = new Hono<FulfillmentApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_1",
      tenantId: "tnt_1",
      userId: "usr_1",
      accountId: "acc_seller",
      membershipId: "mbr_1",
      roleKey: "owner",
      permissions,
    });
    c.set("context", {
      tenantId: "tnt_1" as never,
      audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_seller" as never },
    });
    await next();
  });
  app.route("/", createChannelPackageRoutes(packageService));
  return { app, packageService };
}

describe("channel package routes", () => {
  it("requires the existing fulfillment viewer permission", async () => {
    const app = createChannelPackageRoutes(service());
    const response = await app.request("/pkg_1/pack", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "authentication_required" } });
  });

  it("rejects a viewer that lacks fulfillment.manage", async () => {
    const { app } = appWithActor(["fulfillment.view"]);
    const response = await app.request("/pkg_1/pack", { method: "POST", body: "{}" });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "authorization_forbidden" } });
  });

  it("validates pack attempts before invoking the service", async () => {
    const { app, packageService } = appWithActor(["fulfillment.view", "fulfillment.manage"]);
    const response = await app.request("/pkg_1/pack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: "bad", expectedVersion: -1, mode: "unknown" }),
    });
    expect(response.status).toBe(400);
    expect(packageService.pack).not.toHaveBeenCalled();
  });

  it("passes one-tap pack commands to the service", async () => {
    const { app, packageService } = appWithActor(["fulfillment.view", "fulfillment.manage"]);
    const response = await app.request("/pkg_1/pack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: ATTEMPT, expectedVersion: 0, mode: "all" }),
    });
    expect(response.status).toBe(200);
    expect(packageService.pack).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: "tnt_1" }),
      { packageId: "pkg_1", attempt: ATTEMPT, expectedVersion: 0, mode: "all", counts: undefined },
    );
  });

  it("supports partial line packing with validated counts", async () => {
    const { app, packageService } = appWithActor(["fulfillment.view", "fulfillment.manage"]);
    const response = await app.request("/pkg_1/pack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: ATTEMPT, expectedVersion: 2, mode: "line", counts: { line_1: 1 } }),
    });
    expect(response.status).toBe(200);
    expect(packageService.pack).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ mode: "line", counts: { line_1: 1 }, expectedVersion: 2 }),
    );
  });

  it("maps stale pack versions to a conflict without retrying", async () => {
    const pack = vi.fn(async () => {
      throw new Error("expectedVersion is stale");
    });
    const { app } = appWithActor(["fulfillment.view", "fulfillment.manage"], service({ pack }));
    const response = await app.request("/pkg_1/pack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: ATTEMPT, expectedVersion: 3, mode: "all" }),
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "expectedVersion is stale" } });
    expect(pack).toHaveBeenCalledTimes(1);
  });

  it("requires an idempotency key before dispatch", async () => {
    const { app, packageService } = appWithActor(["fulfillment.view", "fulfillment.manage"]);
    const response = await app.request("/pkg_1/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: ATTEMPT, expectedVersion: 1 }),
    });
    expect(response.status).toBe(400);
    expect(packageService.dispatch).not.toHaveBeenCalled();
  });

  it("passes dispatch idempotency and expected version to the service", async () => {
    const { app, packageService } = appWithActor(["fulfillment.view", "fulfillment.manage"]);
    const response = await app.request("/pkg_1/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: ATTEMPT, expectedVersion: 1, idempotencyKey: IDEMPOTENCY }),
    });
    expect(response.status).toBe(200);
    expect(packageService.dispatch).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      packageId: "pkg_1",
      attempt: ATTEMPT,
      expectedVersion: 1,
      idempotencyKey: IDEMPOTENCY,
    });
  });

  it("maps a missing package to a conflict response", async () => {
    const dispatch = vi.fn(async () => {
      throw new Error("package_not_found");
    });
    const { app } = appWithActor(["fulfillment.view", "fulfillment.manage"], service({ dispatch }));
    const response = await app.request("/pkg_missing/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: ATTEMPT, expectedVersion: 1, idempotencyKey: IDEMPOTENCY }),
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "package_not_found" } });
  });
});
