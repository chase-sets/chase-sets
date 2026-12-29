import { actsAsPlatformAdmin } from "@chase-sets/auth-context";
import { t } from "@chase-sets/localization";
import { hasPermission } from "@chase-sets/platform-runtime/auth";
import { Hono } from "hono";
import type { IdentityApiEnv } from "../../../api";
import { accountAccessHubFocus, accountAccessHubReader, type AccessHubServices } from "./runtime";

function forbidden() {
  return {
    error: {
      code: "authorization_forbidden",
      message: t("identity.features.accounts.api.route.forbidden"),
    },
  };
}

export function accessHubRoutes(services: AccessHubServices) {
  const app = new Hono<IdentityApiEnv>();

  app.get("/", async (c) => {
    const actor = c.var.actor;
    if (!actor) {
      return c.json(forbidden(), 403);
    }

    return c.json(
      await services.getHome({
        search: c.req.query("search"),
        scopeAccountId: actsAsPlatformAdmin(actor) ? null : actor.accountId,
        includeMemberships: hasPermission(actor, "memberships.view"),
        includeInvitations: hasPermission(actor, "memberships.manage"),
        includeApiKeys: hasPermission(actor, "security.manage"),
        reader: accountAccessHubReader(actor),
      }),
    );
  });

  app.get("/accounts/:accountId", async (c) => {
    const actor = c.var.actor;
    const accountId = c.req.param("accountId");
    if (!actor || (!actsAsPlatformAdmin(actor) && actor.accountId !== accountId)) {
      return c.json(forbidden(), 403);
    }

    const { userId, membershipId, invitationId, apiKeyId } = c.req.query();
    const focus = accountAccessHubFocus({ userId, membershipId, invitationId, apiKeyId }, actor.userId);
    const hub = await services.getAccount(accountId, accountAccessHubReader(actor), focus);
    if (!hub) {
      return c.json(
        { error: { code: "not_found", message: t("identity.features.accounts.api.route.account.not.found") } },
        404,
      );
    }
    return c.json(hub);
  });

  app.get("/users/:userId/account", async (c) => {
    const actor = c.var.actor;
    const userId = c.req.param("userId");
    if (!actor || (!actsAsPlatformAdmin(actor) && actor.userId !== userId)) {
      return c.json(forbidden(), 403);
    }
    return c.json(await services.getUserAccountLink(userId));
  });

  return app;
}
