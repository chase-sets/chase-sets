import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { SettlementApiEnv } from "../../../api";
import { normalizeSupportHoldReleaseReason } from "../domain/support-hold-operator-release";
import { createSupportHoldOperatorReleaseMcpHandlers } from "./support-hold-operator-release-mcp";
import { createSupportHoldOperatorReleaseRoutes } from "./support-hold-operator-release-route";
import type {
  ReleaseSupportHoldResult,
  SupportHoldOperatorReleaseServices,
} from "./support-hold-operator-release-runtime";

const MANAGE = "payout-review-holds.manage";
const context = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: "usr_operator", forAccountId: "acc_platform" },
  trace: {},
};
const actorWith = (permissions: readonly string[]) => ({
  sessionId: "ses_synthetic",
  tenantId: "tnt_synthetic",
  userId: "usr_operator",
  accountId: "acc_platform",
  membershipId: "mem_synthetic",
  roleKey: "synthetic",
  permissions,
});
const holds = { items: [{ support_request_id: "sup_1", hold_version: 4, releasable: true }], total: 1 };
const path = "/accounts/acc_seller/support-holds";

function fakeServices(
  result: ReleaseSupportHoldResult = { outcome: "released", support_request_id: "sup_1", hold_version: 4 },
) {
  return {
    list: vi.fn(async () => holds),
    release: vi.fn(async (input: { reason: string }) => {
      normalizeSupportHoldReleaseReason(input.reason);
      return result;
    }),
  };
}

function setUp(permissions: readonly string[] | null, result?: ReleaseSupportHoldResult) {
  const services = fakeServices(result);
  const app = new Hono<SettlementApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", permissions && actorWith(permissions));
    c.set("context", permissions && (context as never));
    await next();
  });
  app.route("/", createSupportHoldOperatorReleaseRoutes(services as unknown as SupportHoldOperatorReleaseServices));
  const release = (body: unknown) =>
    app.request(`${path}/sup_1/release`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const tools = createSupportHoldOperatorReleaseMcpHandlers(services as unknown as SupportHoldOperatorReleaseServices);
  const call = (name: string, args: Record<string, unknown>) =>
    tools[name]!({ actor: permissions && actorWith(permissions), arguments: args } as never);
  return { app, services, release, call };
}

const input = { accountId: "acc_seller", supportRequestId: "sup_1", holdVersion: 4, reason: "The buyer confirmed it." };

describe("operator release of a hold: route and tool", () => {
  it("lists an account's holds for an operator and for no participant", async () => {
    for (const permissions of [[MANAGE], ["payouts.platform.view"]]) {
      const { app, services, call } = setUp(permissions);
      const response = await app.request(path);
      expect([response.status, await response.json()]).toEqual([200, holds]);
      expect(await call("settlement.list-support-holds", { accountId: "acc_seller" })).toEqual(holds);
      expect(services.list.mock.calls).toEqual([["acc_seller"], ["acc_seller"]]);
    }
    for (const [permissions, status] of [
      [null, 401],
      [["payouts.view", "payouts.request"], 403],
    ] as const) {
      const { app, services, call } = setUp(permissions);
      expect((await app.request(path)).status).toBe(status);
      await expect(call("settlement.list-support-holds", { accountId: "acc_seller" })).rejects.toThrow(/permission/);
      expect(services.list).not.toHaveBeenCalled();
    }
  });

  it("releases a hold for the operator who asked, by the same command either way", async () => {
    const { services, release, call } = setUp([MANAGE]);
    const response = await release({ holdVersion: 4, reason: input.reason });
    expect(response.status).toBe(200);
    const answer = await response.json();
    expect(answer).toEqual({ outcome: "released", support_request_id: "sup_1", hold_version: 4 });
    expect(await call("settlement.release-support-hold", input)).toEqual(answer);
    expect(services.release.mock.calls).toEqual([
      [input, context],
      [input, context],
    ]);
  });

  it("keeps the release from everyone without the permission to manage holds", async () => {
    for (const [permissions, status] of [
      [null, 401],
      [["payouts.view", "payouts.request"], 403],
      [["payouts.platform.view", "wallet-adjustments.approve"], 403],
    ] as const) {
      const { services, release, call } = setUp(permissions);
      expect((await release({ holdVersion: 4, reason: input.reason })).status).toBe(status);
      await expect(call("settlement.release-support-hold", input)).rejects.toThrow(MANAGE);
      expect(services.release).not.toHaveBeenCalled();
    }
  });

  it("refuses a release without a reason or the version that was seen", async () => {
    const { release, call } = setUp([MANAGE]);
    for (const body of [
      null,
      { reason: input.reason },
      { holdVersion: "4", reason: input.reason },
      { holdVersion: 4 },
      { holdVersion: 4, reason: "   " },
      { holdVersion: 4, reason: "x".repeat(501) },
    ]) {
      const response = await release(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "validation_failed" } });
    }
    for (const change of [{ reason: undefined }, { reason: "  " }, { holdVersion: "4" }, { supportRequestId: "" }])
      await expect(call("settlement.release-support-hold", { ...input, ...change })).rejects.toThrow();
  });

  it.each([
    ["not-found", 404, "not_found"],
    ["own-sale", 403, "authorization_forbidden"],
    ["accounts-unread", 503, "operator_accounts_unavailable"],
    ["stale", 409, "hold_changed"],
    ["not-held", 409, "hold_ended"],
    ["in-progress", 409, "hold_in_progress"],
  ] as const)("answers a refusal for %s with %i", async (reason, status, code) => {
    const { release, call } = setUp([MANAGE], { outcome: "refused", reason });
    const response = await release({ holdVersion: 4, reason: input.reason });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { code, message: expect.any(String) } });
    expect(await call("settlement.release-support-hold", input)).toEqual({ outcome: "refused", reason });
  });
});
