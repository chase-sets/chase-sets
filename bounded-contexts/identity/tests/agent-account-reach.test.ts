import {
  AGENT_OAUTH_COMMERCE_SCOPES,
  resolveAgentOAuthScopedPermissions,
  resolveRolePermissions,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import type { McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityApiEnv } from "../api";
import { createAccessHubMcpHandlers } from "../features/access-hub/api/mcp";
import { accessHubRoutes } from "../features/access-hub/api/route";
import { assertOwnerAuthorization } from "../features/account-management/api/owners";
import { createAccountMcpHandlers } from "../features/accounts/api/mcp";
import { accountRoutes } from "../features/accounts/api/route";
import { createApiKeyMcpHandlers } from "../features/api-keys/api/mcp";
import { apiKeyRoutes } from "../features/api-keys/api/route";
import { createInvitationMcpHandlers } from "../features/invitations/api/mcp";
import { invitationRoutes } from "../features/invitations/api/route";
import { createMembershipMcpHandlers } from "../features/memberships/api/mcp";
import { membershipRoutes } from "../features/memberships/api/route";
import { shippingAddressRoutes } from "../features/shipping-addresses/api/route";
import { createUserMcpHandlers } from "../features/users/api/mcp";
import { userRoutes } from "../features/users/api/route";

vi.mock("../features/invitations/integrations/request-invitation-acceptance-link", () => ({
  requestInvitationAcceptanceLink: vi.fn(async () => undefined),
}));

/** Every record is either the actor's `own` or belongs to an `other` account and person. */
type Side = "own" | "other";

const member = {
  sessionId: "ses_own",
  tenantId: "tnt_identity",
  userId: "usr_own",
  accountId: "acc_own",
  membershipId: "mbr_own",
};

function agentOf(roleKey: "platform-admin" | "owner"): ResolvedActor {
  const rolePermissions = resolveRolePermissions(roleKey);
  return {
    ...member,
    roleKey,
    permissions: resolveAgentOAuthScopedPermissions(AGENT_OAUTH_COMMERCE_SCOPES, rolePermissions),
    agentGrant: {
      grantId: "agr_own",
      platformProfileUrl: "https://agent.example/profile",
      scopes: AGENT_OAUTH_COMMERCE_SCOPES,
      rolePermissions,
    },
  };
}

const signedInAdmin: ResolvedActor = {
  ...member,
  roleKey: "platform-admin",
  permissions: resolveRolePermissions("platform-admin"),
};
const adminsAgent = agentOf("platform-admin");
const ownersAgent = agentOf("owner");
const agents = [
  ["a platform admin's agent", adminsAgent],
  ["an owner's agent", ownersAgent],
] as const;
const signedInOwner: ResolvedActor = {
  ...member,
  roleKey: "owner",
  permissions: resolveRolePermissions("owner"),
};
const everyoneElse = [...agents, ["a signed-in owner", signedInOwner]] as const;

const sideOf = (id: string): Side => (id.endsWith("_other") ? "other" : "own");
const rowOf = (id: string) => ({
  account_id: `acc_${sideOf(id)}`,
  user_id: `usr_${sideOf(id)}`,
  api_key_id: id,
  role_key: "viewer",
  status: id.startsWith("ivt_") ? "pending" : "active",
});
const oneRow = () => vi.fn(async (id: string) => rowOf(id));
const noRows = () => vi.fn(async (_query: unknown) => ({ items: [], total: 0 }));

function createServices() {
  const commandHandler = vi.fn(async (_input: unknown) => ({
    storedEvents: [{ eventId: "evt_1", globalPosition: "1" }],
    version: 2,
    state: { status: "active", badges: [], keyPrefix: "key" },
  }));
  return {
    commandHandler,
    enableOwnAuthMethod: commandHandler,
    switchOffAuthMethod: commandHandler,
    getHome: vi.fn(async (_query: unknown) => ({})),
    getAccount: oneRow(),
    getUserAccountLink: oneRow(),
    getAccountForRead: oneRow(),
    getAccountState: vi.fn(async () => ({ status: "active" })),
    listAccounts: noRows(),
    wallet: {
      read: vi.fn(async () => ({
        currencyCode: "usd",
        available: "0.00",
        pending: "0.00",
        prepaid: "0.00",
        unfinished: false,
        payoutUnderWay: false,
      })),
    },
    getUser: oneRow(),
    listUsers: noRows(),
    getUserByEmail: vi.fn(async () => null),
    getUserByPhone: vi.fn(async () => null),
    getMembership: oneRow(),
    listMemberships: noRows(),
    countActiveOwnersForAccount: vi.fn(async () => 2),
    getInvitationForRead: oneRow(),
    listInvitations: noRows(),
    getApiKey: oneRow(),
    listApiKeys: noRows(),
    listShippingAddresses: vi.fn(async () => []),
    verifyShippingAddress: vi.fn(async (address: unknown) => ({ status: "verified", address })),
    db: { query: vi.fn(async () => ({ rows: [{}], rowCount: 1 })) },
    auth: { issueOpaqueToken: () => "key_0123456789abcdef", hashSecret: () => "hash" },
  };
}

let services: ReturnType<typeof createServices>;
beforeEach(() => {
  services = createServices();
});

function identityRoutes() {
  const app = new Hono<IdentityApiEnv>();
  const all = services as never;
  app.route("/access-hub", accessHubRoutes(all));
  app.route("/accounts", accountRoutes(all));
  app.route("/accounts/:accountId/shipping-addresses", shippingAddressRoutes(all));
  app.route("/users", userRoutes(all));
  app.route("/memberships", membershipRoutes(all, all));
  app.route("/invitations", invitationRoutes(all, all));
  app.route("/api-keys", apiKeyRoutes(all));
  return app;
}

function send(actor: ResolvedActor, method: string, path: string, body?: unknown) {
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("context", {
      tenantId: "tnt_identity" as never,
      audit: { performedByUserId: actor.userId as never, forAccountId: actor.accountId as never },
    });
    await next();
  });
  app.route("/", identityRoutes());
  return app.request(path, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

const expiresAt = "2099-01-01T00:00:00.000Z";
const enforcement = { reason: "operator-other", reference: null };
const address = { name: "Sam", line1: "1 Main St", city: "Austin", state: "TX", postalCode: "78701", country: "US" };

type RouteCase = readonly [method: string, path: string, body: (side: Side) => unknown];
const noBody = () => undefined;

/** Reach decided by whose account or person the record is. */
const memberRoutes: readonly RouteCase[] = [
  ["GET", "/access-hub/accounts/:accountId", noBody],
  ["GET", "/access-hub/users/:userId/account", noBody],
  ["PUT", "/accounts/:id", () => ({ name: "Name", displayName: "Name" })],
  ["POST", "/accounts/:id/suspend", () => enforcement],
  ["POST", "/accounts/:id/reactivate", () => enforcement],
  ["POST", "/accounts/:id/close", () => enforcement],
  ["GET", "/accounts/:id", noBody],
  ["GET", "/accounts/:accountId/shipping-addresses", noBody],
  ["POST", "/accounts/:accountId/shipping-addresses", () => address],
  ["PUT", "/accounts/:accountId/shipping-addresses/:shippingAddressId", () => address],
  ["POST", "/accounts/:accountId/shipping-addresses/:shippingAddressId/default", () => ({})],
  ["POST", "/accounts/:accountId/shipping-addresses/:shippingAddressId/archive", () => ({})],
  ["PUT", "/users/:id", () => ({ displayName: "Name", givenName: "Given", familyName: "Family" })],
  ["POST", "/users/:id/auth-methods", () => ({ authMethod: "passkey" })],
  ["DELETE", "/users/:id/auth-methods/:authMethod", noBody],
  ["GET", "/users/:id", noBody],
  [
    "POST",
    "/memberships",
    (side) => ({ membershipId: "mbr_new", userId: "usr_new", accountId: `acc_${side}`, roleKey: "viewer" }),
  ],
  ["PUT", "/memberships/:id/role", () => ({ roleKey: "viewer" })],
  ["POST", "/memberships/:id/revoke", () => ({})],
  ["POST", "/memberships/:id/reinstate", () => ({})],
  ["GET", "/memberships/:id", noBody],
  [
    "POST",
    "/invitations",
    (side) => ({ invitationId: "ivt_new", accountId: `acc_${side}`, email: "a@b.test", roleKey: "viewer", expiresAt }),
  ],
  ["POST", "/invitations/:id/resend", () => ({ expiresAt })],
  ["POST", "/invitations/:id/cancel", () => ({})],
  ["POST", "/invitations/:id/decline", () => ({})],
  ["GET", "/invitations/:id", noBody],
  ["POST", "/api-keys", (side) => ({ userId: `usr_${side}`, name: "Key" })],
  ["POST", "/api-keys/:id/rotate", () => ({})],
  ["POST", "/api-keys/:id/revoke", () => ({})],
  ["GET", "/api-keys/:id", noBody],
];

/** Only a platform admin, whoever the record belongs to. */
const adminRoutes: readonly RouteCase[] = [
  ["POST", "/accounts", (side) => ({ accountId: `acc_${side}`, name: "Name", accountType: "personal" })],
  ["POST", "/accounts/:id/badges", () => ({ badgeKey: "founding-account" })],
  ["DELETE", "/accounts/:id/badges/:badgeKey", noBody],
  [
    "POST",
    "/users/:id/contact-methods",
    () => ({ contactMethodId: "ctm_1", contactMethodType: "email", value: "a@b.test" }),
  ],
  ["POST", "/users/:id/contact-methods/:contactMethodId/verify", () => ({})],
  ["POST", "/users/:id/suspend", () => ({})],
  ["POST", "/users/:id/reactivate", () => ({})],
];

const lists = [
  ["/accounts", "listAccounts", "getAccountForRead", "acc_own"],
  ["/users", "listUsers", "getUser", "usr_own"],
  ["/memberships", "listMemberships", { accountId: "acc_own" }],
  ["/invitations", "listInvitations", { accountId: "acc_own" }],
  ["/api-keys", "listApiKeys", { userId: "usr_own" }],
  ["/access-hub", "getHome", { scopeAccountId: "acc_own" }],
] as const;

/** Decided by a permission only platform staff hold, so the role widens nothing there. */
const otherRoutes = ["POST /users"];

const idPrefix: Readonly<Record<string, string>> = {
  accounts: "acc",
  users: "usr",
  memberships: "mbr",
  invitations: "ivt",
  "api-keys": "key",
};

function pathFor(pattern: string, side: Side) {
  return pattern
    .replace(":accountId", `acc_${side}`)
    .replace(":userId", `usr_${side}`)
    .replace(":shippingAddressId", "adr_1")
    .replace(":contactMethodId", "ctm_1")
    .replace(":authMethod", "passkey")
    .replace(":badgeKey", "founding-account")
    .replace(":id", `${idPrefix[pattern.split("/")[1]!]}_${side}`);
}

describe("who an Identity route reaches", () => {
  it("covers every route these features serve", () => {
    const served = identityRoutes().routes.map(({ method, path }) => `${method} ${path}`);
    const covered = [
      ...[...memberRoutes, ...adminRoutes].map(([method, path]) => `${method} ${path}`),
      ...lists.map(([path]) => `GET ${path}`),
      ...otherRoutes,
    ];
    expect([...new Set(served)].sort()).toEqual([...covered].sort());
  });

  it("gives both agents what the routes' permission checks ask for", () => {
    for (const [, agent] of agents) {
      expect(agent.permissions).toEqual(
        expect.arrayContaining([
          "accounts.view",
          "accounts.manage",
          "memberships.view",
          "memberships.manage",
          "security.manage",
        ]),
      );
    }
  });

  describe.each(memberRoutes)("%s %s", (method, pattern, body) => {
    it("lets a signed-in platform admin reach anyone", async () => {
      expect((await send(signedInAdmin, method, pathFor(pattern, "other"), body("other"))).ok).toBe(true);
    });

    it.each(agents)("keeps %s to its own account and person", async (_who, agent) => {
      expect((await send(agent, method, pathFor(pattern, "other"), body("other"))).status).toBe(403);
      expect(services.commandHandler).not.toHaveBeenCalled();
      expect((await send(agent, method, pathFor(pattern, "own"), body("own"))).ok).toBe(true);
    });
  });

  describe.each(adminRoutes)("%s %s", (method, pattern, body) => {
    it("lets a signed-in platform admin reach anyone", async () => {
      expect((await send(signedInAdmin, method, pathFor(pattern, "other"), body("other"))).ok).toBe(true);
    });

    it.each(everyoneElse)("refuses %s", async (_who, agent) => {
      for (const side of ["own", "other"] as const) {
        expect((await send(agent, method, pathFor(pattern, side), body(side))).status).toBe(403);
      }
      expect(services.commandHandler).not.toHaveBeenCalled();
    });
  });

  describe.each(lists)("GET %s", (path, list, scope, id?: string) => {
    it("searches everyone for a signed-in platform admin", async () => {
      expect((await send(signedInAdmin, "GET", `${path}?search=other`)).status).toBe(200);
      expect(services[list]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ search: "other" }));
      if (typeof scope !== "string") {
        for (const key of Object.keys(scope)) {
          expect((services[list].mock.calls[0]![0] as Record<string, unknown>)[key] ?? null).toBeNull();
        }
      }
    });

    it.each(agents)("lists only what belongs to %s", async (_who, agent) => {
      const response = await send(agent, "GET", `${path}?search=other&accountId=acc_other`);
      expect(response.status).toBe(200);
      if (typeof scope === "string") {
        expect(services[list]).not.toHaveBeenCalled();
        expect(services[scope]).toHaveBeenCalledExactlyOnceWith(id);
        await expect(response.json()).resolves.toMatchObject({ total: 1 });
      } else {
        expect(services[list]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(scope));
      }
    });
  });
});

type ToolCase = readonly [tool: string, args: (side: Side) => Record<string, unknown>];

const memberTools: readonly ToolCase[] = [
  ["identity.get-account-access-hub", (side) => ({ accountId: `acc_${side}` })],
  ["identity.get-user-account-link", (side) => ({ userId: `usr_${side}` })],
  ["identity.get-account", (side) => ({ accountId: `acc_${side}` })],
  [
    "identity.update-user-profile",
    (side) => ({ userId: `usr_${side}`, displayName: "Name", givenName: "Given", familyName: "Family" }),
  ],
  ["identity.enable-user-auth-method", (side) => ({ userId: `usr_${side}`, authMethod: "passkey" })],
  ["identity.disable-user-auth-method", (side) => ({ userId: `usr_${side}`, authMethod: "passkey" })],
  ["identity.get-api-key", (side) => ({ apiKeyId: `key_${side}` })],
  ["identity.revoke-api-key", (side) => ({ apiKeyId: `key_${side}` })],
  ["identity.get-membership", (side) => ({ membershipId: `mbr_${side}` })],
  ["identity.change-membership-role", (side) => ({ membershipId: `mbr_${side}`, roleKey: "viewer" })],
  ["identity.revoke-membership", (side) => ({ membershipId: `mbr_${side}` })],
  ["identity.reinstate-membership", (side) => ({ membershipId: `mbr_${side}` })],
  ["identity.create-invitation", (side) => ({ accountId: `acc_${side}`, email: "a@b.test", roleKey: "viewer" })],
  [
    "identity.create-and-send-invitation",
    (side) => ({ accountId: `acc_${side}`, email: "a@b.test", roleKey: "viewer" }),
  ],
  ["identity.get-invitation", (side) => ({ invitationId: `ivt_${side}` })],
  ["identity.resend-invitation", (side) => ({ invitationId: `ivt_${side}`, expiresAt })],
  ["identity.resend-and-send-invitation", (side) => ({ invitationId: `ivt_${side}`, expiresAt })],
  ["identity.cancel-invitation", (side) => ({ invitationId: `ivt_${side}` })],
  ["identity.decline-invitation", (side) => ({ invitationId: `ivt_${side}` })],
];

const adminTools: readonly ToolCase[] = [
  ["identity.list-accounts", () => ({})],
  ["identity.update-account-profile", (side) => ({ accountId: `acc_${side}`, name: "Name", displayName: "Name" })],
  ["identity.suspend-account", (side) => ({ accountId: `acc_${side}`, ...enforcement })],
  ["identity.reactivate-account", (side) => ({ accountId: `acc_${side}`, ...enforcement })],
  ["identity.close-account", (side) => ({ accountId: `acc_${side}`, ...enforcement })],
  ["identity.assign-account-badge", (side) => ({ accountId: `acc_${side}`, badgeKey: "founding-account" })],
  ["identity.remove-account-badge", (side) => ({ accountId: `acc_${side}`, badgeKey: "founding-account" })],
  [
    "identity.add-user-contact-method",
    (side) => ({ userId: `usr_${side}`, contactMethodType: "email", value: "a@b.test" }),
  ],
  ["identity.verify-user-contact-method", (side) => ({ userId: `usr_${side}`, contactMethodId: "ctm_1" })],
  ["identity.suspend-user", (side) => ({ userId: `usr_${side}` })],
  ["identity.reactivate-user", (side) => ({ userId: `usr_${side}` })],
];

const listTools = [
  ["identity.list-users", "listUsers", "getUser", "usr_own"],
  ["identity.list-memberships", "listMemberships", { accountId: "acc_own" }],
  ["identity.list-invitations", "listInvitations", { accountId: "acc_own" }],
  ["identity.list-api-keys", "listApiKeys", { userId: "usr_own" }],
] as const;

/** Its boundary is the actor's own account for everybody, a platform admin included. */
const ownAccountTools = ["identity.get-account"];

function identityTools(): Readonly<Record<string, McpToolHandler>> {
  const all = services as never;
  return {
    ...createAccessHubMcpHandlers(all).toolHandlers,
    ...createAccountMcpHandlers(all).toolHandlers,
    ...createUserMcpHandlers(all).toolHandlers,
    ...createApiKeyMcpHandlers(all, services.db as never).toolHandlers,
    ...createMembershipMcpHandlers(all, all).toolHandlers,
    ...createInvitationMcpHandlers(all, all).toolHandlers,
  };
}

const call = async (actor: ResolvedActor, tool: string, args: Record<string, unknown>) =>
  identityTools()[tool]!({ actor, arguments: args, request: new Request("https://identity.test/") } as never);

describe("who an Identity tool reaches", () => {
  /** What the MCP runtime hands an operator tool once the operator authority admitted the call. */
  const admittedAgent: ResolvedActor = {
    ...agentOf("platform-admin"),
    permissions: resolveRolePermissions("platform-admin"),
    operatorAuthorityGranted: true,
  };
  const operators = [
    ["a signed-in platform admin", signedInAdmin],
    ["an agent the operator authority admitted", admittedAgent],
  ] as const;

  it("covers every tool these features serve", () => {
    expect(Object.keys(identityTools()).sort()).toEqual(
      [...memberTools, ...adminTools, ...listTools].map(([tool]) => tool).sort(),
    );
  });

  describe.each(memberTools)("%s", (tool, args) => {
    it.each(operators)("lets %s reach the records it serves", async (_who, operator) => {
      await expect(call(operator, tool, args(ownAccountTools.includes(tool) ? "own" : "other"))).resolves.toBeDefined();
    });

    it.each(agents)("keeps %s to its own account and person", async (_who, agent) => {
      await expect(call(agent, tool, args("other"))).rejects.toThrow();
      expect(services.commandHandler).not.toHaveBeenCalled();
      await expect(call(agent, tool, args("own"))).resolves.toBeDefined();
    });
  });

  describe.each(adminTools)("%s", (tool, args) => {
    it.each(operators)("lets %s use it", async (_who, operator) => {
      await expect(call(operator, tool, args("other"))).resolves.toBeDefined();
    });

    it.each(everyoneElse)("refuses %s", async (_who, agent) => {
      await expect(call(agent, tool, args("other"))).rejects.toThrow("Platform-admin authority is required.");
      await expect(call(agent, tool, args("own"))).rejects.toThrow("Platform-admin authority is required.");
    });
  });

  describe.each(listTools)("%s", (tool, list, scope, id?: string) => {
    it.each(operators)("searches everyone for %s", async (_who, operator) => {
      await call(operator, tool, { search: "other" });
      expect(services[list]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ search: "other" }));
    });

    it.each(agents)("lists only what belongs to %s", async (_who, agent) => {
      await call(agent, tool, { search: "other" });
      if (typeof scope === "string") {
        expect(services[list]).not.toHaveBeenCalled();
        expect(services[scope]).toHaveBeenCalledExactlyOnceWith(id);
      } else {
        expect(services[list]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(scope));
      }
    });
  });
});

describe("withdrawing an account's consent", () => {
  const withdraw = (actor: ResolvedActor) =>
    assertOwnerAuthorization(
      {
        kind: "consent",
        id: "cns_own",
        streamId: "identity.consent-cns_own",
        state: { id: "cns_own", userId: "usr_own", accountId: "acc_own", subjectType: "account" },
      } as never,
      { action: "withdraw", target: "cns_own", fields: {}, hash: "hash" } as never,
      actor,
    );

  it("asks an agent for the account's own permission, whoever linked it", () => {
    expect(() => withdraw({ ...signedInAdmin, permissions: [] })).not.toThrow();
    expect(() => withdraw(adminsAgent)).not.toThrow();
    expect(() => withdraw({ ...adminsAgent, permissions: [] })).toThrow("authorization_forbidden");
    expect(() => withdraw({ ...ownersAgent, permissions: [] })).toThrow("authorization_forbidden");
  });
});
