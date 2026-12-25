import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { IdentityApiEnv } from "../../../api";
import { membershipRoutes } from "./route";
import type { MembershipServices } from "./runtime";

type MembershipAccountReader = Parameters<typeof membershipRoutes>[1];

const actor: ResolvedActor = {
  sessionId: "ses_owner",
  tenantId: "tnt_identity",
  userId: "usr_owner",
  accountId: "acc_team",
  membershipId: "mbr_owner",
  roleKey: "owner",
  permissions: ["memberships.manage", "memberships.view"],
};

function buildApp(services: MembershipServices, accounts: MembershipAccountReader, roleKey = actor.roleKey) {
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", { ...actor, roleKey });
    c.set("context", {
      tenantId: actor.tenantId,
      audit: {
        performedByUserId: actor.userId,
        forAccountId: actor.accountId,
      },
      trace: {},
    } as EventStoreContext);
    await next();
  });
  app.route("/memberships", membershipRoutes(services, accounts));
  return app;
}

function createServices(
  overrides: Readonly<{
    activeOwnerCount?: number;
    accountStatus?: "active" | "suspended" | "closed";
    membershipRoleKey?: string;
  }> = {},
) {
  const commandHandler = vi.fn(async () => ({
    version: 2,
    state: { status: "active" },
    newEvents: [],
    storedEvents: [],
  }));
  const services = {
    commandHandler,
    getMembership: vi.fn(async () => ({
      membership_id: "mbr_owner",
      user_id: "usr_owner",
      account_id: "acc_team",
      role_key: overrides.membershipRoleKey ?? "owner",
      role_permissions: [],
      status: "active",
      user_display_name: "Owner",
      user_primary_email: "owner@example.com",
      account_display_name: "Team",
      account_name: "Team",
      updated_at: "2026-07-15T00:00:00.000Z",
    })),
    countActiveOwnersForAccount: vi.fn(async () => overrides.activeOwnerCount ?? 1),
    getMembershipState: vi.fn(async () => null),
    listMemberships: vi.fn(async () => ({ items: [], total: 0 })),
    getActiveMembershipForUserAccount: vi.fn(async () => null),
    listMembershipsForUser: vi.fn(async () => []),
    projectors: [],
  } as unknown as MembershipServices;
  const accounts = {
    getAccountState: vi.fn(async () => ({ status: overrides.accountStatus ?? "active" })),
  } satisfies MembershipAccountReader;
  return { services, accounts, commandHandler };
}

describe("membership list", () => {
  it("lists only the actor's account by equality, whatever search was asked", async () => {
    const { services, accounts } = createServices();
    const response = await buildApp(services, accounts).request("/memberships?search=acc_other&limit=5");

    expect(response.status).toBe(200);
    expect(services.listMemberships).toHaveBeenCalledExactlyOnceWith({
      accountId: "acc_team",
      status: undefined,
      limit: 5,
      offset: undefined,
    });
  });

  it("keeps a member to their own account whatever account they filter by, and filters a platform admin's list", async () => {
    const { services, accounts } = createServices();
    await buildApp(services, accounts).request("/memberships?accountId=acc_other");
    expect(services.listMemberships).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: "acc_team" }));

    const admin = new Hono<IdentityApiEnv>();
    admin.use("*", async (c, next) => {
      c.set("actor", { ...actor, roleKey: "platform-admin" });
      await next();
    });
    admin.route("/memberships", membershipRoutes(services, accounts));
    await admin.request("/memberships?accountId=+acc_other+&offset=50");
    expect(services.listMemberships).toHaveBeenLastCalledWith({
      search: undefined,
      accountId: "acc_other",
      status: undefined,
      limit: undefined,
      offset: 50,
    });
    await admin.request("/memberships?accountId=");
    expect(services.listMemberships).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: undefined }));
  });
});

describe("acting on someone with a higher role", () => {
  const writes = [
    ["change", "/memberships/mbr_owner/role", { method: "PUT", body: JSON.stringify({ roleKey: "viewer" }) }],
    ["remove", "/memberships/mbr_owner/revoke", { method: "POST" }],
    ["restore", "/memberships/mbr_owner/reinstate", { method: "POST" }],
  ] as const;

  it.each(writes)("refuses a manager who tries to %s an owner", async (_operation, path, init) => {
    const { services, accounts, commandHandler } = createServices();
    const response = await buildApp(services, accounts, "manager").request(path, {
      ...init,
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "authorization_forbidden" } });
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it.each(writes)("refuses an actor with an unknown role who tries to %s a viewer", async (_operation, path, init) => {
    const { services, accounts, commandHandler } = createServices({ membershipRoleKey: "viewer" });
    const response = await buildApp(services, accounts, "mystery").request(path, {
      ...init,
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(403);
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it.each(writes)("lets a manager %s another manager, and says who acted", async (_operation, path, init) => {
    const { services, accounts, commandHandler } = createServices({ membershipRoleKey: "manager" });
    const response = await buildApp(services, accounts, "manager").request(path, {
      ...init,
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(commandHandler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        command: expect.objectContaining({ assignmentAuthority: { type: "actor", roleKey: "manager" } }),
      }),
    );
  });
});

describe("membership owner invariant", () => {
  it.each([
    ["demote", "/memberships/mbr_owner/role", { method: "PUT", body: JSON.stringify({ roleKey: "manager" }) }],
    ["revoke", "/memberships/mbr_owner/revoke", { method: "POST" }],
  ])("rejects attempting to %s an account's last active owner", async (_operation, path, init) => {
    const { services, accounts, commandHandler } = createServices();
    const response = await buildApp(services, accounts).request(path, {
      ...init,
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "conflict" },
    });
    expect(commandHandler).not.toHaveBeenCalled();
  });

  it("allows removing an owner when another active owner remains", async () => {
    const { services, accounts, commandHandler } = createServices({ activeOwnerCount: 2 });
    const response = await buildApp(services, accounts).request("/memberships/mbr_owner/revoke", {
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(commandHandler).toHaveBeenCalledOnce();
  });

  it("allows explicit membership teardown after the account is closed", async () => {
    const { services, accounts, commandHandler } = createServices({ accountStatus: "closed" });
    const response = await buildApp(services, accounts).request("/memberships/mbr_owner/revoke", {
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(services.countActiveOwnersForAccount).not.toHaveBeenCalled();
    expect(commandHandler).toHaveBeenCalledOnce();
  });

  it("does not query owner counts when changing a non-owner membership", async () => {
    const { services, accounts, commandHandler } = createServices({ membershipRoleKey: "manager" });
    const response = await buildApp(services, accounts).request("/memberships/mbr_owner/role", {
      method: "PUT",
      body: JSON.stringify({ roleKey: "viewer" }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(services.countActiveOwnersForAccount).not.toHaveBeenCalled();
    expect(commandHandler).toHaveBeenCalledOnce();
  });
});
