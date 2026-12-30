import { resolveRolePermissions } from "@chase-sets/auth-context";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { IdentityApiEnv } from "../../../api";
import { accessHubRoutes } from "./route";
import { accountAccessHubFocus, type AccessHubServices } from "./runtime";

const admin: ResolvedActor = {
  sessionId: "ses_admin",
  tenantId: "tnt_identity",
  userId: "usr_platform_admin",
  accountId: "acc_platform_admin",
  membershipId: "mbr_platform_admin",
  roleKey: "platform-admin",
  permissions: ["accounts.view", "memberships.view", "security.manage"],
};

function buildApp(services: Readonly<Record<string, unknown>>, actor: ResolvedActor | null = admin) {
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    if (actor) c.set("actor", actor);
    await next();
  });
  app.route("/access-hub", accessHubRoutes(services as unknown as AccessHubServices));
  return app;
}

describe("access hub routes", () => {
  it("reads an account's workspace focused on the record its address names and on the reader", async () => {
    const getAccount = vi.fn(async () => ({ account: { account_id: "acc_platform_admin" }, membership_total: 7619 }));
    const app = buildApp({ getAccount });

    const response = await app.request(
      "/access-hub/accounts/acc_platform_admin?userId=usr_9&membershipId=+mbr_9+&invitationId=&apiKeyId=key_9",
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ account: { account_id: "acc_platform_admin" }, membership_total: 7619 });
    expect(getAccount).toHaveBeenCalledWith("acc_platform_admin", expect.anything(), {
      userIds: ["usr_9", "usr_platform_admin"],
      membershipIds: ["mbr_9"],
      invitationIds: [],
      apiKeyIds: ["key_9"],
    });
  });

  it("keeps the account boundary: another account's member is refused before any read", async () => {
    const getAccount = vi.fn();
    const owner = { ...admin, roleKey: "owner", accountId: "acc_mine", userId: "usr_owner" };
    const app = buildApp({ getAccount }, owner);

    expect((await app.request("/access-hub/accounts/acc_other?userId=usr_9")).status).toBe(403);
    expect((await buildApp({ getAccount }, null).request("/access-hub/accounts/acc_mine")).status).toBe(403);
    expect(getAccount).not.toHaveBeenCalled();
  });

  it.each([
    ["a platform admin", { ...admin, permissions: resolveRolePermissions("platform-admin") }, true, true, true],
    [
      "a platform admin's agent",
      {
        ...admin,
        permissions: ["accounts.view", "memberships.view"],
        agentGrant: { grantId: "agr_1", platformProfileUrl: "https://agent.example", scopes: [], rolePermissions: [] },
      },
      false,
      false,
      false,
    ],
    ["an owner", { ...admin, roleKey: "owner", permissions: resolveRolePermissions("owner") }, true, true, false],
    ["a viewer", { ...admin, roleKey: "viewer", permissions: resolveRolePermissions("viewer") }, false, false, false],
  ] as const)("reads a workspace as far as %s may see it", async (_who, actor, people, apiKeys, formerMembers) => {
    const getAccount = vi.fn(async () => ({}));
    const getHome = vi.fn(async () => ({}));
    const app = buildApp({ getAccount, getHome }, actor as ResolvedActor);
    expect((await app.request("/access-hub/accounts/acc_platform_admin")).status).toBe(200);
    expect(getAccount).toHaveBeenCalledWith(
      "acc_platform_admin",
      { userId: "usr_platform_admin", people, apiKeys, formerMembers },
      expect.anything(),
    );
    await app.request("/access-hub");
    expect(getHome).toHaveBeenCalledWith(
      expect.objectContaining({
        includeInvitations: people,
        includeApiKeys: apiKeys,
        reader: { userId: "usr_platform_admin", people, apiKeys, formerMembers },
      }),
    );
  });

  it("answers 404 for an account that does not exist", async () => {
    const app = buildApp({ getAccount: vi.fn(async () => null) });
    const response = await app.request("/access-hub/accounts/acc_missing");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("ignores empty and implausibly long focus IDs and names each record once", () => {
    expect(
      accountAccessHubFocus(
        { userId: "usr_reader", membershipId: "  ", invitationId: `ivt_${"x".repeat(200)}`, apiKeyId: null },
        "usr_reader",
      ),
    ).toEqual({ userIds: ["usr_reader"], membershipIds: [], invitationIds: [], apiKeyIds: [] });
  });
});
