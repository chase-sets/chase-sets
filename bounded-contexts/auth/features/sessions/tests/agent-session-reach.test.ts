import {
  AGENT_OAUTH_COMMERCE_SCOPES,
  resolveAgentOAuthScopedPermissions,
  resolveRolePermissions,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthApiEnv } from "../../../api";
import { createAuthSessionMcpHandlers } from "../api/mcp";
import { sessionRoutes } from "../api/route";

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
    sessionId: "ucp:agr_own",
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
/** What the MCP runtime hands an operator tool once the operator authority admitted the call. */
const admittedAgent: ResolvedActor = { ...agentOf("platform-admin"), operatorAuthorityGranted: true };
const agents = [
  ["a platform admin's agent", agentOf("platform-admin")],
  ["an owner's agent", agentOf("owner")],
] as const;

function createServices() {
  return {
    commandHandler: vi.fn(async (_input: unknown) => ({ version: 2, state: { status: "active" } })),
    getSession: vi.fn(async (id: string) =>
      id === "ses_unknown" ? null : { session_id: id, user_id: id.replace("ses_", "usr_") },
    ),
    isActiveMember: vi.fn(async (_userId: string, _accountId: string) => true),
    listSessions: vi.fn(async (_query: unknown) => ({ items: [], total: 0 })),
  };
}

let services: ReturnType<typeof createServices>;
beforeEach(() => {
  services = createServices();
});

function send(actor: ResolvedActor, method: string, path: string, body?: unknown) {
  const app = new Hono<AuthApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    c.set("context", {} as never);
    await next();
  });
  app.route("/sessions", sessionRoutes(services as never));
  return app.request(path, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

describe("whose sessions a route reaches", () => {
  const routes = [
    ["GET", "/sessions/:id", undefined],
    ["POST", "/sessions/:id/revoke", {}],
    ["POST", "/sessions/:id/switch-account", { accountId: "acc_own" }],
  ] as const;

  it("covers every session route", () => {
    expect(
      sessionRoutes(services as never)
        .routes.map(({ method, path }) => `${method} /sessions${path === "/" ? "" : path}`)
        .sort(),
    ).toEqual([...routes.map(([method, path]) => `${method} ${path}`), "GET /sessions"].sort());
  });

  describe.each(routes)("%s %s", (method, pattern, body) => {
    it("lets a signed-in platform admin reach anyone's", async () => {
      expect((await send(signedInAdmin, method, pattern.replace(":id", "ses_other"), body)).status).toBe(200);
    });

    it.each(agents)("keeps %s to its own person's", async (_who, agent) => {
      const other = await send(agent, method, pattern.replace(":id", "ses_other"), body);
      const unknown = await send(agent, method, pattern.replace(":id", "ses_unknown"), body);
      expect(other.status).toBe(404);
      expect([other.status, await other.text()]).toEqual([unknown.status, await unknown.text()]);
      expect(services.commandHandler).not.toHaveBeenCalled();
      expect((await send(agent, method, pattern.replace(":id", "ses_own"), body)).status).toBe(200);
    });
  });

  it("searches everyone's for a signed-in platform admin", async () => {
    expect((await send(signedInAdmin, "GET", "/sessions?search=usr_other")).status).toBe(200);
    expect(services.listSessions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ search: "usr_other" }));
  });

  it.each(agents)("lists only its own person's for %s", async (_who, agent) => {
    expect((await send(agent, "GET", "/sessions?search=usr_other")).status).toBe(200);
    expect(services.listSessions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: "usr_own" }));
  });
});

describe("whose sessions a tool reaches", () => {
  const operators = [
    ["a signed-in platform admin", signedInAdmin],
    ["an agent the operator authority admitted", admittedAgent],
  ] as const;
  const tools = [
    ["auth.get-session", {}],
    ["auth.revoke-session", {}],
    ["auth.switch-session-account", { accountId: "acc_own" }],
  ] as const;
  const handlers = () => createAuthSessionMcpHandlers(services as never).toolHandlers;
  const call = async (actor: ResolvedActor, tool: string, args: Record<string, unknown>) =>
    handlers()[tool]!({ actor, arguments: args } as never);

  it("covers every session tool", () => {
    expect(Object.keys(handlers()).sort()).toEqual([...tools.map(([tool]) => tool), "auth.list-sessions"].sort());
  });

  describe.each(tools)("%s", (tool, args) => {
    it.each(operators)("lets %s reach anyone's", async (_who, operator) => {
      await expect(call(operator, tool, { ...args, sessionId: "ses_other" })).resolves.toBeDefined();
    });

    it.each(agents)("keeps %s to its own person's", async (_who, agent) => {
      for (const sessionId of ["ses_other", "ses_unknown"])
        await expect(call(agent, tool, { ...args, sessionId })).rejects.toThrow("Session not found.");
      expect(services.commandHandler).not.toHaveBeenCalled();
      await expect(call(agent, tool, { ...args, sessionId: "ses_own" })).resolves.toBeDefined();
    });
  });

  it("switches only to an account the person still belongs to", async () => {
    services.isActiveMember.mockResolvedValue(false);
    await expect(
      call(signedInAdmin, "auth.switch-session-account", { sessionId: "ses_own", accountId: "acc_own" }),
    ).rejects.toThrow("Session cannot switch to an unavailable account.");
    expect(services.isActiveMember).toHaveBeenCalledWith("usr_own", "acc_own");
    expect(services.commandHandler).not.toHaveBeenCalled();
  });

  it.each(operators)("auth.list-sessions searches everyone's for %s", async (_who, operator) => {
    await call(operator, "auth.list-sessions", { search: "usr_other" });
    expect(services.listSessions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ search: "usr_other" }));
  });

  it.each(agents)("auth.list-sessions lists only its own person's for %s", async (_who, agent) => {
    await call(agent, "auth.list-sessions", { search: "usr_other" });
    expect(services.listSessions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: "usr_own" }));
  });
});
