import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { IdentityApiEnv } from "../../../api";
import { apiKeyRoutes } from "./route";

type ApiKeyRouteServices = Parameters<typeof apiKeyRoutes>[0];

const owner: ResolvedActor = {
  sessionId: "ses_owner",
  tenantId: "tnt_identity",
  userId: "usr_owner",
  accountId: "acc_team",
  membershipId: "mbr_owner",
  roleKey: "owner",
  permissions: ["security.manage"],
};

function listFor(actor: ResolvedActor) {
  const listApiKeys = vi.fn(async () => ({ items: [], total: 0 }));
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/api-keys", apiKeyRoutes({ listApiKeys } as unknown as ApiKeyRouteServices));
  return { app, listApiKeys };
}

describe("API key list", () => {
  it("lists a member's own keys whatever account they filter by", async () => {
    const { app, listApiKeys } = listFor(owner);
    expect((await app.request("/api-keys?accountId=acc_other&search=x")).status).toBe(200);
    expect(listApiKeys).toHaveBeenCalledExactlyOnceWith({
      userId: "usr_owner",
      status: undefined,
      limit: undefined,
      offset: undefined,
    });
  });

  it("filters a platform admin's list to the keys of one account's members", async () => {
    const { app, listApiKeys } = listFor({ ...owner, roleKey: "platform-admin" });
    expect((await app.request("/api-keys?accountId=acc_other&status=active&limit=50")).status).toBe(200);
    expect(listApiKeys).toHaveBeenCalledExactlyOnceWith({
      search: undefined,
      accountId: "acc_other",
      status: "active",
      limit: 50,
      offset: undefined,
    });
  });
});
