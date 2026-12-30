import { createHmac } from "node:crypto";
import { ProviderWebhookError } from "@chase-sets/http/provider-errors";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { createTwilioMessagingWebhookGateway } from "@chase-sets/twilio-messaging";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildNotificationsApi, buildNotificationsProviderWebhookApi, type NotificationsApiEnv } from "../../../api";
import type { NotificationsServices } from "./services";

function buildApp(services: NotificationsServices) {
  const app = new Hono<NotificationsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_1" as never,
      tenantId: "tnt_1" as never,
      userId: "usr_1" as never,
      accountId: "acc_1" as never,
      membershipId: "mem_1" as never,
      roleKey: "member",
      permissions: ["accounts.view"],
    });
    await next();
  });
  app.route("/api/notifications", buildNotificationsApi(services));
  return app;
}

describe("notifications api", () => {
  it("lists centralized feed items and marks them read", async () => {
    const services = {
      emailMessages: {
        recordProviderEvent: vi.fn(),
      },
      emailWebhookGateway: {
        processEmailWebhook: vi.fn(),
      },
      feed: {
        listWebNotifications: vi.fn(async () => [
          {
            notificationId: "1",
            deliveryId: "del_1",
            userId: null,
            accountId: "acc_1",
            messageType: "ordering.order.created",
            criticality: "commerce",
            title: "Order confirmed",
            body: "Your order is ready.",
            actionHref: "/account/purchases/ord_1",
            correlationId: "ord_1",
            sourceIdempotencyKey: "order:ord_1",
            readAt: null,
            createdAt: "2026-05-13T00:00:00.000Z",
          },
        ]),
        countUnreadWebNotifications: vi.fn(async () => 1),
        markWebNotificationRead: vi.fn(async () => undefined),
        markAllWebNotificationsRead: vi.fn(async () => undefined),
      },
      mobileMessages: {
        recordProviderEvent: vi.fn(),
      },
      mobileMessageWebhookGateway: {
        processMobileMessageWebhook: vi.fn(),
      },
      notificationOutbox: {},
      preferences: {
        listPreferences: vi.fn(async () => []),
        setPreference: vi.fn(),
      },
    } as unknown as NotificationsServices;
    const app = buildApp(services);

    const feed = await app.request("/api/notifications/center?includeRead=true");
    expect(feed.status).toBe(200);
    expect(await feed.json()).toMatchObject({
      count: 1,
      unread: 1,
      items: [{ deliveryId: "del_1", title: "Order confirmed" }],
    });

    const read = await app.request("/api/notifications/center/del_1/read", {
      method: "POST",
    });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      status: "read",
      feed: {
        count: 1,
        unread: 1,
        items: [{ deliveryId: "del_1", title: "Order confirmed" }],
      },
    });
    expect(services.feed.markWebNotificationRead).toHaveBeenCalledWith({
      accountId: "acc_1",
      deliveryId: "del_1",
    });
    expect(services.feed.listWebNotifications).toHaveBeenLastCalledWith({
      accountId: "acc_1",
      includeRead: true,
      limit: 25,
      offset: 0,
    });
  });

  it("returns the committed feed snapshot after marking all notifications read", async () => {
    const services = {
      emailMessages: {
        recordProviderEvent: vi.fn(),
      },
      emailWebhookGateway: {
        processEmailWebhook: vi.fn(),
      },
      feed: {
        listWebNotifications: vi.fn(async () => [
          {
            notificationId: "1",
            deliveryId: "del_1",
            userId: null,
            accountId: "acc_1",
            messageType: "ordering.order.created",
            criticality: "commerce",
            title: "Order confirmed",
            body: "Your order is ready.",
            actionHref: "/account/purchases/ord_1",
            correlationId: "ord_1",
            sourceIdempotencyKey: "order:ord_1",
            readAt: "2026-05-13T00:05:00.000Z",
            createdAt: "2026-05-13T00:00:00.000Z",
          },
        ]),
        countUnreadWebNotifications: vi.fn(async () => 0),
        markWebNotificationRead: vi.fn(),
        markAllWebNotificationsRead: vi.fn(async () => undefined),
      },
      mobileMessages: {
        recordProviderEvent: vi.fn(),
      },
      mobileMessageWebhookGateway: {
        processMobileMessageWebhook: vi.fn(),
      },
      notificationOutbox: {},
      preferences: {
        listPreferences: vi.fn(async () => []),
        setPreference: vi.fn(),
      },
    } as unknown as NotificationsServices;
    const app = buildApp(services);

    const read = await app.request("/api/notifications/center/read-all", {
      method: "POST",
    });

    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      status: "read",
      feed: {
        count: 1,
        unread: 0,
        items: [{ deliveryId: "del_1", readAt: "2026-05-13T00:05:00.000Z" }],
      },
    });
    expect(services.feed.markAllWebNotificationsRead).toHaveBeenCalledWith({
      accountId: "acc_1",
    });
  });

  it("persists notification preferences by account", async () => {
    const services = {
      emailMessages: {
        recordProviderEvent: vi.fn(),
      },
      emailWebhookGateway: {
        processEmailWebhook: vi.fn(),
      },
      feed: {
        listWebNotifications: vi.fn(),
        countUnreadWebNotifications: vi.fn(),
        markWebNotificationRead: vi.fn(),
        markAllWebNotificationsRead: vi.fn(),
      },
      mobileMessages: {
        recordProviderEvent: vi.fn(),
      },
      mobileMessageWebhookGateway: {
        processMobileMessageWebhook: vi.fn(),
      },
      notificationOutbox: {},
      preferences: {
        listPreferences: vi.fn(async () => [{ key: "product-alerts", enabled: true }]),
        setPreference: vi.fn(async (input) => ({
          key: input.key,
          enabled: input.enabled,
        })),
      },
    } as unknown as NotificationsServices;
    const app = buildApp(services);

    const preferences = await app.request("/api/notifications/preferences");
    expect(preferences.status).toBe(200);
    expect(await preferences.json()).toEqual({
      items: [{ key: "product-alerts", enabled: true }],
    });

    const saved = await app.request("/api/notifications/preferences/product-alerts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      item: { key: "product-alerts", enabled: false },
    });
    expect(services.preferences.setPreference).toHaveBeenCalledWith({
      accountId: "acc_1",
      key: "product-alerts",
      enabled: false,
    });

    for (const channel of ["sms", "rcs"]) {
      const refused = await app.request(`/api/notifications/preferences/${channel}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({
        error: { code: "invalid_preference", message: "Notification preference is not supported." },
      });
    }
    expect(services.preferences.setPreference).toHaveBeenCalledOnce();
  });

  it("records provider SMS/RCS webhooks without marketplace auth", async () => {
    const event = {
      providerEventId: "twilio:SM123:delivery-status:delivered",
      providerName: "twilio" as const,
      eventKind: "delivery-status" as const,
      providerMessageId: "SM123",
      deliveryId: "delivery_1",
      status: "delivered",
      occurredAt: "2026-05-15T12:00:00.000Z",
    };
    const services = {
      emailMessages: {
        recordProviderEvent: vi.fn(),
      },
      emailWebhookGateway: {
        processEmailWebhook: vi.fn(),
      },
      feed: {
        listWebNotifications: vi.fn(),
        countUnreadWebNotifications: vi.fn(),
        markWebNotificationRead: vi.fn(),
        markAllWebNotificationsRead: vi.fn(),
      },
      mobileMessages: {
        recordProviderEvent: vi.fn(async () => ({ recorded: true })),
      },
      mobileMessageWebhookGateway: {
        processMobileMessageWebhook: vi.fn(async () => event),
      },
      notificationOutbox: {},
      preferences: {
        listPreferences: vi.fn(async () => []),
        setPreference: vi.fn(),
      },
    } as unknown as NotificationsServices;
    const app = new Hono();
    app.route("/api/notifications/provider", buildNotificationsProviderWebhookApi(services));

    const response = await app.request(
      "https://api.chasesets.test/api/notifications/provider/mobile-messaging/webhooks?deliveryId=delivery_1",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Twilio-Signature": "sig_test",
        },
        body: "MessageSid=SM123&MessageStatus=delivered",
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "recorded",
      event_kind: "delivery-status",
      provider_message_id: "SM123",
    });
    expect(services.mobileMessageWebhookGateway.processMobileMessageWebhook).toHaveBeenCalledWith({
      rawBody: "MessageSid=SM123&MessageStatus=delivered",
      url: "https://api.chasesets.test/api/notifications/provider/mobile-messaging/webhooks?deliveryId=delivery_1",
      contentType: "application/x-www-form-urlencoded",
      signatureHeader: "sig_test",
    });
    expect(services.mobileMessages.recordProviderEvent).toHaveBeenCalledWith(event);
  });

  it("records provider email webhooks without marketplace auth", async () => {
    const event = {
      providerEventId: "amazon-ses:ses_message_1:bounce:2026-05-30T12:00:00.000Z",
      providerName: "amazon-ses" as const,
      eventKind: "bounce" as const,
      providerMessageId: "ses_message_1",
      recipients: ["bounce@simulator.amazonses.com"],
      occurredAt: "2026-05-30T12:00:00.000Z",
      receivedAt: "2026-05-30T12:00:01.000Z",
    };
    const services = {
      emailMessages: {
        recordProviderEvent: vi.fn(async () => ({ recorded: true })),
      },
      emailWebhookGateway: {
        processEmailWebhook: vi.fn(async () => event),
      },
      feed: {
        listWebNotifications: vi.fn(),
        countUnreadWebNotifications: vi.fn(),
        markWebNotificationRead: vi.fn(),
        markAllWebNotificationsRead: vi.fn(),
      },
      mobileMessages: {
        recordProviderEvent: vi.fn(),
      },
      mobileMessageWebhookGateway: {
        processMobileMessageWebhook: vi.fn(),
      },
      notificationOutbox: {},
      preferences: {
        listPreferences: vi.fn(async () => []),
        setPreference: vi.fn(),
      },
    } as unknown as NotificationsServices;
    const app = new Hono();
    app.route("/api/notifications/provider", buildNotificationsProviderWebhookApi(services));
    const rawBody = JSON.stringify({ eventType: "Bounce" });

    const response = await app.request("https://api.chasesets.test/api/notifications/provider/email/webhooks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawBody,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "recorded",
      event_kind: "bounce",
      provider_message_id: "ses_message_1",
    });
    expect(services.emailWebhookGateway.processEmailWebhook).toHaveBeenCalledWith({
      rawBody,
      contentType: "application/json",
    });
    expect(services.emailMessages.recordProviderEvent).toHaveBeenCalledWith(event);
  });
});

describe("what a request must say", () => {
  function feedAndPreferences() {
    const feed = { listWebNotifications: vi.fn(async () => []), countUnreadWebNotifications: vi.fn(async () => 0) };
    const preferences = {
      setPreference: vi.fn(async (input: { key: string; enabled: boolean }) => ({
        key: input.key,
        enabled: input.enabled,
      })),
    };
    return { feed, preferences, app: buildApp({ feed, preferences } as unknown as NotificationsServices) };
  }

  it.each(["limit=ten", "offset=ten", "limit=NaN", "offset=1e30"])("refuses a page asked for as %s", async (query) => {
    const { app, feed } = feedAndPreferences();
    const response = await app.request(`/api/notifications/center?${query}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "invalid_query", message: "The limit and the offset must be numbers." },
    });
    expect(feed.listWebNotifications).not.toHaveBeenCalled();
  });

  it("reads the page the notifications page asks for", async () => {
    const { app, feed } = feedAndPreferences();
    expect((await app.request("/api/notifications/center?limit=25&includeRead=true")).status).toBe(200);
    expect(feed.listWebNotifications).toHaveBeenCalledWith({
      accountId: "acc_1",
      includeRead: true,
      limit: 25,
      offset: 0,
    });
  });

  it.each(["", '{"enabled":tr', "enabled=true", "null", "[]", "{}", '{"enabled":"false"}', '{"enabled":null}'])(
    "changes no preference for the body %j",
    async (body) => {
      const { app, preferences } = feedAndPreferences();
      const response = await app.request("/api/notifications/preferences/web", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "invalid_request",
          message: "The request body does not say whether the preference is on.",
        },
      });
      expect(preferences.setPreference).not.toHaveBeenCalled();
    },
  );
});

describe("a provider notice that cannot be recorded", () => {
  const privateText = "connect ECONNREFUSED database.internal:5432";
  const email = {
    path: "email",
    gateway: "emailWebhookGateway",
    process: "processEmailWebhook",
    store: "emailMessages",
  };
  const mobile = {
    path: "mobile-messaging",
    gateway: "mobileMessageWebhookGateway",
    process: "processMobileMessageWebhook",
    store: "mobileMessages",
  };

  async function send(
    provider: typeof email,
    processWebhook: () => Promise<unknown>,
    recordProviderEvent: () => Promise<unknown> = async () => ({ recorded: true }),
  ) {
    const app = new Hono();
    app.onError(errorHandler);
    app.route(
      "/provider",
      buildNotificationsProviderWebhookApi({
        [provider.gateway]: { [provider.process]: processWebhook },
        [provider.store]: { recordProviderEvent },
      } as unknown as NotificationsServices),
    );
    const response = await app.request(`/provider/${provider.path}/webhooks`, { method: "POST", body: "{}" });
    return { status: response.status, body: await response.text() };
  }

  afterEach(() => vi.restoreAllMocks());

  it.each([email, mobile])("asks for the $path notice again when it could not be stored", async (provider) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answer = await send(
      provider,
      async () => ({ eventKind: "bounce", providerMessageId: "message_1" }),
      async () => {
        throw new Error(privateText);
      },
    );
    expect(answer.status).toBe(500);
    expect(answer.body).not.toContain("ECONNREFUSED");
  });

  it("asks for the email notice again when it could not be checked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const answer = await send(email, async () => {
      throw new Error(privateText);
    });
    expect(answer.status).toBe(500);
    expect(answer.body).not.toContain("ECONNREFUSED");
  });

  it.each([
    { ...email, message: "Email webhook failed." },
    { ...mobile, message: "Mobile message webhook failed." },
  ])("refuses an unusable $path notice in fixed words", async ({ message, ...provider }) => {
    const answer = await send(provider, async () => {
      throw new ProviderWebhookError("schema-mismatch", privateText, null, null, false);
    });
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toEqual({ error: { code: "validation_failed", message } });
  });
});
describe("the address a mobile message callback was signed for", () => {
  const path = "/api/notifications/provider/mobile-messaging/webhooks?deliveryId=delivery_1";
  const authToken = "fixture-token";
  const fields = { MessageSid: "SM123", MessageStatus: "delivered" };

  afterEach(() => vi.unstubAllEnvs());

  async function send(
    trust: boolean,
    signedFor: string,
    headers: Record<string, string>,
    requested = "http://api.chasesets.example",
  ) {
    vi.stubEnv("CHASE_SETS_TRUST_FORWARDED_HEADERS", String(trust));
    const recordProviderEvent = vi.fn(async () => ({ recorded: true }));
    const app = new Hono();
    app.route(
      "/api/notifications/provider",
      buildNotificationsProviderWebhookApi({
        mobileMessageWebhookGateway: createTwilioMessagingWebhookGateway({ authToken }),
        mobileMessages: { recordProviderEvent },
      } as unknown as NotificationsServices),
    );
    const signed = `${signedFor}${path}MessageSid${fields.MessageSid}MessageStatus${fields.MessageStatus}`;
    const response = await app.request(`${requested}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": createHmac("sha1", authToken).update(signed).digest("base64"),
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    });
    return { status: response.status, recorded: recordProviderEvent.mock.calls.length };
  }

  it("accepts a callback signed for the public https address when the proxy ended TLS", async () => {
    const headers = { Host: "api.chasesets.example", "X-Forwarded-Proto": "https" };
    expect(await send(true, "https://api.chasesets.example", headers)).toEqual({ status: 200, recorded: 1 });
    expect(await send(false, "https://api.chasesets.example", headers)).toEqual({ status: 200, recorded: 1 });
  });

  it("takes the public host from the proxy only when it is trusted", async () => {
    const headers = {
      Host: "api.internal.example",
      "X-Forwarded-Host": "api.chasesets.example",
      "X-Forwarded-Proto": "https",
    };
    const requested = "http://api.internal.example";
    expect(await send(true, "https://api.chasesets.example", headers, requested)).toEqual({ status: 200, recorded: 1 });
    expect(await send(false, "https://api.chasesets.example", headers, requested)).toEqual({
      status: 400,
      recorded: 0,
    });
  });

  it("refuses a callback signed for another address", async () => {
    const headers = { Host: "api.chasesets.example", "X-Forwarded-Proto": "https" };
    expect(await send(true, "https://elsewhere.example", headers)).toEqual({ status: 400, recorded: 0 });
    expect(await send(true, "http://api.chasesets.example", headers)).toEqual({ status: 400, recorded: 0 });
  });

  it("keeps plain http for a local address", async () => {
    expect(await send(false, "http://localhost:8787", {}, "http://localhost:8787")).toEqual({
      status: 200,
      recorded: 1,
    });
  });
});
