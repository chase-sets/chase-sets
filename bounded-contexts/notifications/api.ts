import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import { ProviderWebhookError } from "@chase-sets/http/provider-errors";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import { Hono } from "hono";
import {
  isNotificationPreferenceKey,
  type NotificationPreferenceKey,
  type NotificationsServices,
} from "./features/notification-center/api/services";
import { t } from "./features/notification-center/ui/localization/translator";
import {
  invalidNotificationPreferenceMessage,
  unreadableNotificationPreferenceMessage,
} from "./features/preferences/ui/localization/translator";

export type NotificationsApiEnv = AuthenticatedApiEnv;

const defaultFeedSnapshotQuery = Object.freeze({
  includeRead: true,
  limit: 25,
  offset: 0,
});

function requireAccountAccess(c: { get(key: "actor"): NotificationsApiEnv["Variables"]["actor"] }) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("notifications.api.authentication.required"),
          },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  if (!actor.permissions.includes("accounts.view")) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authorization_forbidden",
            message: t("notifications.api.forbidden"),
          },
        }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  return { actor, response: null };
}

function parsePreferenceKey(value: string): NotificationPreferenceKey | null {
  return isNotificationPreferenceKey(value) ? value : null;
}

/** What a query asks for, or null when it is no number or an offset that no BIGINT holds. */
function parsePage(limitParam: string | undefined, offsetParam: string | undefined) {
  const limit = Number(limitParam ?? defaultFeedSnapshotQuery.limit);
  const offset = Number(offsetParam ?? defaultFeedSnapshotQuery.offset);
  return Number.isNaN(limit) || Number.isNaN(offset) || offset >= 2 ** 63 ? null : { limit, offset };
}

/** Null unless the whole body arrived and says on or off, so that a save cut short changes nothing. */
async function readPreferenceEnabled(request: { json(): Promise<unknown> }): Promise<boolean | null> {
  const body = await request.json().catch(() => null);
  const enabled = (body as { enabled?: unknown } | null)?.enabled;
  return typeof enabled === "boolean" ? enabled : null;
}

/**
 * The address a provider called and signed. The proxy ends TLS, so the request's own address can say
 * http where the provider signed https.
 */
function publicRequestUrl(request: Request): string {
  const { pathname, search } = new URL(request.url);
  return `${resolvePublicRequestOrigin(request)}${pathname}${search}`;
}

async function loadFeedSnapshot(services: NotificationsServices, accountId: string) {
  const items = await services.feed.listWebNotifications({
    accountId,
    ...defaultFeedSnapshotQuery,
  });

  return {
    items,
    count: items.length,
    unread: await services.feed.countUnreadWebNotifications({ accountId }),
  };
}

export function buildNotificationsApi(services: NotificationsServices) {
  const app = new Hono<NotificationsApiEnv>();

  app.get("/center", async (c) => {
    const access = requireAccountAccess(c);
    if (access.response) return access.response;

    const page = parsePage(c.req.query("limit"), c.req.query("offset"));
    if (!page) {
      return c.json({ error: { code: "invalid_query", message: t("notifications.api.page.invalid") } }, 400);
    }
    const includeRead = c.req.query("includeRead") !== "false";
    const items = await services.feed.listWebNotifications({
      accountId: access.actor.accountId,
      includeRead,
      ...page,
    });

    return c.json({
      items,
      count: items.length,
      unread: await services.feed.countUnreadWebNotifications({
        accountId: access.actor.accountId,
      }),
    });
  });

  app.get("/center/unread-count", async (c) => {
    const access = requireAccountAccess(c);
    if (access.response) return access.response;

    return c.json({
      unread: await services.feed.countUnreadWebNotifications({
        accountId: access.actor.accountId,
      }),
    });
  });

  app.post("/center/:deliveryId/read", async (c) => {
    const access = requireAccountAccess(c);
    if (access.response) return access.response;

    await services.feed.markWebNotificationRead({
      accountId: access.actor.accountId,
      deliveryId: c.req.param("deliveryId"),
    });

    return c.json({
      status: "read",
      feed: await loadFeedSnapshot(services, access.actor.accountId),
    });
  });

  app.post("/center/read-all", async (c) => {
    const access = requireAccountAccess(c);
    if (access.response) return access.response;

    await services.feed.markAllWebNotificationsRead({
      accountId: access.actor.accountId,
    });

    return c.json({
      status: "read",
      feed: await loadFeedSnapshot(services, access.actor.accountId),
    });
  });

  app.get("/preferences", async (c) => {
    const access = requireAccountAccess(c);
    if (access.response) return access.response;

    return c.json({
      items: await services.preferences.listPreferences(access.actor.accountId),
    });
  });

  app.post("/preferences/:key", async (c) => {
    const access = requireAccountAccess(c);
    if (access.response) return access.response;

    const key = parsePreferenceKey(c.req.param("key"));
    if (!key) {
      return c.json(
        {
          error: {
            code: "invalid_preference",
            message: invalidNotificationPreferenceMessage(),
          },
        },
        400,
      );
    }

    const enabled = await readPreferenceEnabled(c.req);
    if (enabled === null) {
      return c.json({ error: { code: "invalid_request", message: unreadableNotificationPreferenceMessage() } }, 400);
    }
    const preference = await services.preferences.setPreference({
      accountId: access.actor.accountId,
      key,
      enabled,
    });

    return c.json({ item: preference });
  });

  return app;
}

export function buildNotificationsProviderWebhookApi(services: NotificationsServices) {
  const app = new Hono();

  app.post("/email/webhooks", async (c) => {
    try {
      const rawBody = await c.req.raw.text();
      const event = await services.emailWebhookGateway.processEmailWebhook({
        rawBody,
        contentType: c.req.header("Content-Type") ?? null,
      });

      if (!event) {
        return c.json({ status: "ignored" });
      }

      const result = await services.emailMessages.recordProviderEvent(event);

      return c.json({
        status: result.recorded ? "recorded" : "duplicate",
        event_kind: event.eventKind,
        provider_message_id: event.providerMessageId,
      });
    } catch (error) {
      // SNS sends a notice again after a 5xx and never after a 4xx, so only a notice that is itself unusable gets a 400.
      if (!(error instanceof ProviderWebhookError)) throw error;
      return c.json(
        { error: { code: "validation_failed", message: t("notifications.api.email.webhook.failed") } },
        400,
      );
    }
  });

  app.post("/mobile-messaging/webhooks", async (c) => {
    const rawBody = await c.req.raw.text();
    let event: Awaited<ReturnType<typeof services.mobileMessageWebhookGateway.processMobileMessageWebhook>>;
    try {
      // This only reads and checks the notice itself, so whatever it throws is about the notice.
      event = await services.mobileMessageWebhookGateway.processMobileMessageWebhook({
        rawBody,
        url: publicRequestUrl(c.req.raw),
        contentType: c.req.header("Content-Type") ?? null,
        signatureHeader: c.req.header("X-Twilio-Signature") ?? null,
      });
    } catch {
      return c.json(
        { error: { code: "validation_failed", message: t("notifications.api.mobile.webhook.failed") } },
        400,
      );
    }

    if (!event) {
      return c.json({ status: "ignored" });
    }

    const result = await services.mobileMessages.recordProviderEvent(event);

    return c.json({
      status: result.recorded ? "recorded" : "duplicate",
      event_kind: event.eventKind,
      provider_message_id: event.providerMessageId,
    });
  });

  return app;
}
