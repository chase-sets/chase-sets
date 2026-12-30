import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { ROLE_PERMISSIONS, resolveRolePermissions, type AuthenticatedApiEnv } from "@chase-sets/auth-context";
import { privacyPermission } from "../domain/policy";
import { buildCustomerFeedbackPrivacyApi } from "./route";

function buildApp() {
  const redact = vi.fn(async (invitationId: string) => ({ invitationId, redactedScopes: ["response-content"] }));
  const app = new Hono<AuthenticatedApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_1",
      tenantId: "tnt_test",
      userId: "usr_operator",
      accountId: "acc_platform",
      membershipId: "mem_1",
      roleKey: "support",
      permissions: [privacyPermission("redact-feedback")],
    });
    await next();
  });
  app.route("/", buildCustomerFeedbackPrivacyApi({ redact } as never));
  const send = (idempotencyKey?: string) =>
    app.request("/privacy/responses/csatinv_01/redactions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "response-content", reason: "privacy-request", idempotencyKey }),
    });
  return { redact, send };
}

describe("feedback redaction keys", () => {
  it("redacts with a key up to 200 characters", async () => {
    const { redact, send } = buildApp();
    const idempotencyKey = "k".repeat(200);
    const response = await send(idempotencyKey);
    expect(response.status).toBe(200);
    expect(redact).toHaveBeenCalledWith("csatinv_01", expect.objectContaining({ idempotencyKey }), expect.anything());
  });

  it.each([undefined, "", "  "])("still asks for a reason and a key instead of %j", async (key) => {
    const { redact, send } = buildApp();
    const response = await send(key);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: "redaction_reason_and_idempotency_required" },
    });
    expect(redact).not.toHaveBeenCalled();
  });

  it.each([
    ["k".repeat(201), "The idempotency key must be 200 characters or fewer."],
    ["redact\u0000-1", "The idempotency key contains characters that cannot be used."],
  ])("refuses a key that cannot be kept", async (key, message) => {
    const { redact, send } = buildApp();
    const response = await send(key);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: { code: "invalid_idempotency_key", message } });
    expect(redact).not.toHaveBeenCalled();
  });
});

describe("who may use the feedback privacy routes", () => {
  const response = "/privacy/responses/csatinv_01";
  type Work =
    | "readSensitiveResponse"
    | "redact"
    | "placeHold"
    | "releaseHold"
    | "queryAudit"
    | "runRetentionBatch";
  type Route = [method: string, path: string, body: object | undefined, work: Work, status: number];
  const routes: Route[] = [
    ["GET", response, undefined, "readSensitiveResponse", 200],
    [
      "POST",
      `${response}/redactions`,
      { scope: "all-sensitive", reason: "privacy-request", idempotencyKey: "r-1" },
      "redact",
      200,
    ],
    ["POST", `${response}/holds`, { reason: "legal-request" }, "placeHold", 201],
    ["POST", `${response}/holds/cfhold_1/release`, { reason: "request-closed" }, "releaseHold", 200],
    ["GET", "/privacy/audit", undefined, "queryAudit", 200],
    ["POST", "/privacy/retention/runs", { mode: "preview" }, "runRetentionBatch", 200],
  ];

  async function call(permissions: readonly string[] | null, [method, path, body, name]: Route) {
    const runtime = {
      readSensitiveResponse: vi.fn(async () => ({ invitation_id: "csatinv_01" })),
      redact: vi.fn(async () => ({ invitationId: "csatinv_01", redactedScopes: ["all-sensitive"] })),
      placeHold: vi.fn(async () => ({ invitationId: "csatinv_01", privacyHold: {} })),
      releaseHold: vi.fn(async () => ({ invitationId: "csatinv_01", privacyHold: {} })),
      queryAudit: vi.fn(async () => []),
      runRetentionBatch: vi.fn(async () => ({ state: "completed" })),
    };
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      if (permissions)
        c.set("actor", {
          sessionId: "ses_1",
          tenantId: "tnt_test",
          userId: "usr_1",
          accountId: "acc_1",
          membershipId: "mem_1",
          roleKey: "any",
          permissions,
        });
      await next();
    });
    app.route("/", buildCustomerFeedbackPrivacyApi(runtime as never));
    const { status } = await app.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const calls = Object.values(runtime).reduce((sum, work) => sum + work.mock.calls.length, 0);
    return { status, own: runtime[name].mock.calls.length, calls };
  }

  it.each(routes)("lets a platform administrator use %s %s", async (...route) => {
    expect(await call(resolveRolePermissions("platform-admin"), route)).toEqual({ status: route[4], own: 1, calls: 1 });
  });

  it.each(routes)("refuses every other role, and a visitor, at %s %s", async (...route) => {
    for (const role of [...Object.keys(ROLE_PERMISSIONS), "support"].filter((key) => key !== "platform-admin"))
      expect({ role, ...(await call(resolveRolePermissions(role), route)) }).toEqual({
        role,
        status: 403,
        own: 0,
        calls: 0,
      });
    expect(await call(null, route)).toEqual({ status: 401, own: 0, calls: 0 });
  });

  it("asks for each capability on its own", async () => {
    const needs = [
      "view-comments",
      "redact-feedback",
      "manage-feedback-holds",
      "manage-feedback-holds",
      "audit-feedback-privacy",
      "redact-feedback",
    ] as const;
    for (const [index, route] of routes.entries()) {
      const need = privacyPermission(needs[index]!);
      expect((await call([need], route)).status).toBe(route[4]);
      const others = resolveRolePermissions("platform-admin").filter((key) => key !== need);
      expect((await call(others, route)).status).toBe(403);
    }
  });
});
