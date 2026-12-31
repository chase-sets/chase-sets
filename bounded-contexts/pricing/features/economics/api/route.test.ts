import {
  resolveAgentOAuthScopedPermissions,
  resolveRolePermissions,
  AGENT_OAUTH_COMMERCE_SCOPES,
  type AuthenticatedApiEnv,
} from "@chase-sets/auth-context";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { initialEconomicsOverridesState } from "../domain/overrides";
import { createEconomicsRoutes } from "./route";

function app(execute = vi.fn(), permissions: readonly string[] = resolveRolePermissions("owner")) {
  const host = new Hono<AuthenticatedApiEnv>();
  host.use("*", async (c, next) => {
    c.set("actor", { accountId: "synthetic-owner-account", permissions } as never);
    c.set("context", {
      tenantId: "synthetic-tenant",
      audit: { performedByUserId: "synthetic-user", forAccountId: "synthetic-owner-account" },
    } as never);
    await next();
  });
  host.route("/economics", createEconomicsRoutes({ execute } as never));
  return host;
}

const common = { scope: { kind: "native-marketplace" }, currency: "usd", expectedVersion: 0 };
const overrideRequests = [
  ["set", { ...common, factName: "turnaroundDays", value: 14, setAt: "2026-09-07T06:01:00Z" }],
  ["clear", { ...common, factName: "turnaroundDays", clearedAt: "2026-09-07T06:02:00Z" }],
  ["clear-all", { ...common, clearedAt: "2026-09-07T06:03:00Z" }],
] as const;
const post = (host: ReturnType<typeof app>, path: string, body: unknown) =>
  host.request(`/economics/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const agentOf = (roleKey: string) =>
  resolveAgentOAuthScopedPermissions(AGENT_OAUTH_COMMERCE_SCOPES, resolveRolePermissions(roleKey));

describe("who may use the Economics API", () => {
  it.each([
    ["owner", resolveRolePermissions("owner"), 200],
    ["manager", resolveRolePermissions("manager"), 200],
    ["fulfillment", resolveRolePermissions("fulfillment"), 403],
    ["viewer", resolveRolePermissions("viewer"), 403],
    ["an owner's agent with every scope", agentOf("owner"), 403],
    ["someone without permissions", [], 403],
  ])("%s", async (_who, permissions, overrideStatus) => {
    const execute = vi.fn(async ({ key }) => initialEconomicsOverridesState(key));
    const host = app(execute, permissions);

    for (const [path, body] of overrideRequests) {
      const response = await post(host, `overrides/${path}`, body);
      expect(response.status).toBe(overrideStatus);
      if (overrideStatus === 403) expect(await response.json()).toEqual({ error: { code: "authorization_forbidden" } });
    }
    expect(execute).toHaveBeenCalledTimes(overrideStatus === 200 ? overrideRequests.length : 0);
  });
});

describe("Economics API routes", () => {
  it("rejects requests without authenticated actor context", async () => {
    const execute = vi.fn();
    const host = new Hono<AuthenticatedApiEnv>();
    host.route("/economics", createEconomicsRoutes({ execute } as never));

    const overrideResponse = await host.request("/economics/overrides/clear-all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: { kind: "native-marketplace" },
        currency: "usd",
        expectedVersion: 0,
        clearedAt: "2026-09-07T06:03:00Z",
      }),
    });

    expect(overrideResponse.status).toBe(401);
    expect(execute).not.toHaveBeenCalled();
  });

  it("executes set/clear/clear-all with actor context and explicit versions", async () => {
    const execute = vi.fn(async ({ key }) => initialEconomicsOverridesState(key));
    const target = app(execute);
    for (const [path, body] of overrideRequests) {
      const response = await post(target, `overrides/${path}`, body);
      expect(response.status).toBe(200);
    }
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      key: { accountId: "synthetic-owner-account", scopeKey: "native-marketplace", currency: "usd" },
      command: { type: "SetEconomicsFactOverride", expectedVersion: 0 },
    });
  });
});
