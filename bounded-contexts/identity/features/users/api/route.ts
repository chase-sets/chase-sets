import { actsAsPlatformAdmin } from "@chase-sets/auth-context";
import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import { submitAccountManagement } from "../../account-management/api/route-support";
import type { AccountManagementServices } from "../../account-management/api/runtime";
import { parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import type { IdentityApiEnv } from "../../../api";
import { parseContactMethodId } from "./contact-method-id";
import { contactMethodInUseMessage, isHeldByAnotherUser } from "./contact-method-holder";
import type { UserServices } from "./runtime";
import { UserProfileFieldError } from "../domain/errors";
import { hasPermission } from "../../../support/request-support/permissions";
import type { AuthMethodKey } from "../../../support/runtime-support/common";

function canManageUser(actor: IdentityApiEnv["Variables"]["actor"], userId: string) {
  return !actor || actsAsPlatformAdmin(actor) || actor.userId === userId;
}

function isPlatformAdmin(actor: IdentityApiEnv["Variables"]["actor"]) {
  return Boolean(actor && actsAsPlatformAdmin(actor));
}

function forbidden() {
  return {
    error: {
      code: "authorization_forbidden",
      message: t("identity.features.users.api.route.forbidden"),
    },
  };
}

function contactMethodInUse() {
  return { error: { code: "contact_method_in_use", message: contactMethodInUseMessage() } };
}

function badRequest(message: string) {
  return {
    error: {
      code: "validation_error",
      message,
    },
  };
}

function isAuthMethodKey(value: string): value is AuthMethodKey {
  return (
    value === "password" ||
    value === "magic-link" ||
    value === "passkey" ||
    value === "sms-code" ||
    value === "social-login"
  );
}

export function userRoutes(services: UserServices, accountManagement?: AccountManagementServices) {
  const app = new Hono<IdentityApiEnv>();

  app.post("/", async (c) => {
    const actor = c.var.actor;
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    if (!hasPermission(actor, "security.platform.manage")) return c.json(forbidden(), 403);

    const body = await c.req.json();
    const userId = parseTypedIdBoundary(body.userId, "usr", "userId");
    if (
      typeof body.primaryEmail === "string" &&
      (await isHeldByAnotherUser(services, userId, "email", body.primaryEmail))
    ) {
      return c.json(contactMethodInUse(), 409);
    }
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: {
        type: "CreateUser",
        userId,
        displayName: body.displayName,
        givenName: body.givenName,
        familyName: body.familyName,
        primaryEmail: body.primaryEmail,
      },
      context: c.get("context"),
    });
    return c.json({ id: userId, version: result.version, status: result.state.status }, 201);
  });

  app.put("/:id", async (c) => {
    const userId = parseTypedIdBoundary(c.req.param("id"), "usr", "userId");
    if (c.req.header("Idempotency-Key") !== undefined) {
      const attempted = await submitAccountManagement(c, accountManagement, "update-user", userId, await c.req.json());
      if (attempted) return attempted;
    }
    if (!canManageUser(c.var.actor, userId)) {
      return c.json(forbidden(), 403);
    }
    const body = await c.req.json();
    try {
      const result = await services.commandHandler({
        streamId: `identity.user-${userId}`,
        command: {
          type: "UpdateUserProfile",
          displayName: body.displayName,
          givenName: body.givenName,
          familyName: body.familyName,
        },
        context: c.get("context"),
      });
      return c.json({ id: userId, version: result.version, status: result.state.status });
    } catch (error) {
      if (!(error instanceof UserProfileFieldError)) throw error;
      const message = error.message;
      return c.json(
        { error: { code: "validation_failed", message, details: [{ field: error.field, code: error.code, message }] } },
        400,
      );
    }
  });

  app.post("/:id/contact-methods", async (c) => {
    const userId = parseTypedIdBoundary(c.req.param("id"), "usr", "userId");
    if (!isPlatformAdmin(c.var.actor)) {
      return c.json(forbidden(), 403);
    }
    const body = await c.req.json();
    if (
      typeof body.value === "string" &&
      (body.contactMethodType === "email" || body.contactMethodType === "phone") &&
      (await isHeldByAnotherUser(services, userId, body.contactMethodType, body.value))
    ) {
      return c.json(contactMethodInUse(), 409);
    }
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: {
        type: "AddContactMethod",
        contactMethodId: parseTypedIdBoundary(body.contactMethodId, "ctm", "contactMethodId"),
        contactMethodType: body.contactMethodType,
        value: body.value,
      },
      context: c.get("context"),
    });
    return c.json({ id: userId, version: result.version, status: result.state.status });
  });

  app.post("/:id/contact-methods/:contactMethodId/verify", async (c) => {
    const userId = parseTypedIdBoundary(c.req.param("id"), "usr", "userId");
    const contactMethodId = parseContactMethodId(c.req.param("contactMethodId"), userId);
    if (!isPlatformAdmin(c.var.actor)) {
      return c.json(forbidden(), 403);
    }
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: {
        type: "VerifyContactMethod",
        contactMethodId,
        verifiedAt: new Date().toISOString(),
      },
      context: c.get("context"),
    });
    return c.json({ id: userId, version: result.version, status: result.state.status });
  });

  app.post("/:id/auth-methods", async (c) => {
    const userId = parseTypedIdBoundary(c.req.param("id"), "usr", "userId");
    if (!canManageUser(c.var.actor, userId)) {
      return c.json(forbidden(), 403);
    }
    const body = await c.req.json();
    const result =
      c.var.actor && !actsAsPlatformAdmin(c.var.actor)
        ? await services.enableOwnAuthMethod({ userId, authMethod: body.authMethod, context: c.get("context") })
        : await services.commandHandler({
            streamId: `identity.user-${userId}`,
            command: { type: "EnableAuthMethod", authMethod: body.authMethod },
            context: c.get("context"),
          });
    if (!result) return c.json(forbidden(), 403);
    return c.json({ id: userId, version: result.version, status: result.state.status });
  });

  app.delete("/:id/auth-methods/:authMethod", async (c) => {
    const userId = parseTypedIdBoundary(c.req.param("id"), "usr", "userId");
    if (!canManageUser(c.var.actor, userId)) {
      return c.json(forbidden(), 403);
    }
    const authMethod = c.req.param("authMethod");
    if (!isAuthMethodKey(authMethod)) {
      return c.json(badRequest(t("identity.features.users.api.route.auth.method.invalid")), 400);
    }
    const result = await services.switchOffAuthMethod({ userId, authMethod, context: c.get("context") });
    if (result === "last-method") {
      const message = t("identity.features.users.api.route.auth.method.last");
      return c.json({ error: { code: "last_sign_in_method", message } }, 409);
    }
    return c.json({ id: userId, version: result.version, status: result.state.status });
  });

  app.post("/:id/suspend", async (c) => {
    const userId = parseTypedIdBoundary(c.req.param("id"), "usr", "userId");
    if (!isPlatformAdmin(c.var.actor)) {
      return c.json(forbidden(), 403);
    }
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: { type: "SuspendUser" },
      context: c.get("context"),
    });
    return c.json({ id: userId, version: result.version, status: result.state.status });
  });

  app.post("/:id/reactivate", async (c) => {
    const userId = parseTypedIdBoundary(c.req.param("id"), "usr", "userId");
    if (!isPlatformAdmin(c.var.actor)) {
      return c.json(forbidden(), 403);
    }
    const result = await services.commandHandler({
      streamId: `identity.user-${userId}`,
      command: { type: "ReactivateUser" },
      context: c.get("context"),
    });
    return c.json({ id: userId, version: result.version, status: result.state.status });
  });

  app.get("/", async (c) => {
    const actor = c.var.actor;
    const { search, status, limit, offset } = c.req.query();
    if (actor && !actsAsPlatformAdmin(actor)) {
      const user = await services.getUser(actor.userId);
      const items = user ? [user] : [];
      return c.json({ items, total: items.length, count: items.length });
    }

    const result = await services.listUsers({
      search,
      status,
      limit: Number(limit) || undefined,
      offset: Number(offset) || undefined,
    });
    return c.json({ items: result.items, total: result.total, count: result.items.length });
  });

  app.get("/:id", async (c) => {
    const actor = c.var.actor;
    const userId = parseTypedIdBoundary(c.req.param("id"), "usr", "userId");
    if (actor && !canManageUser(actor, userId)) {
      return c.json(forbidden(), 403);
    }

    const user = await services.getUser(userId);
    if (!user) {
      return c.json(
        { error: { code: "not_found", message: t("identity.features.users.api.route.user.not.found") } },
        404,
      );
    }
    return c.json(user);
  });

  return app;
}
