import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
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
