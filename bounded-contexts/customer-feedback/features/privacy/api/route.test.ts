import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { ROLE_PERMISSIONS, resolveRolePermissions, type AuthenticatedApiEnv } from "@chase-sets/auth-context";
import {
  CsatInvitationDecisionError,
  type CsatInvitationDecisionErrorCode,
} from "../../csat/domain/invitation-decider";
import { privacyPermission } from "../domain/policy";
import { CustomerFeedbackRetentionRunError } from "./runtime";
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

describe("refused feedback privacy requests", () => {
  const response = "/privacy/responses/csatinv_01";
  const redaction = { scope: "all-sensitive", reason: "privacy-request", idempotencyKey: "r-1" };
  const decision = (code: CsatInvitationDecisionErrorCode) =>
    new CsatInvitationDecisionError(code, "internal words", { state: null, outcomeCode: null });

  function send(method: string, path: string, body: unknown, failure?: Error) {
    const work = vi.fn(async (..._args: unknown[]) => {
      if (failure) throw failure;
      return [];
    });
    const app = new Hono<AuthenticatedApiEnv>();
    app.onError((_error, c) => c.json({ error: { code: "central" } }, 500));
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_1",
        tenantId: "tnt_test",
        userId: "usr_1",
        accountId: "acc_1",
        membershipId: "mem_1",
        roleKey: "platform-admin",
        permissions: resolveRolePermissions("platform-admin"),
      });
      await next();
    });
    const runtime = { redact: work, placeHold: work, releaseHold: work, queryAudit: work, runRetentionBatch: work };
    app.route("/", buildCustomerFeedbackPrivacyApi(runtime as never));
    const answer = app.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { answer, work };
  }

  it.each([
    [`${response}/redactions`, redaction, decision("privacy-hold-active"), 409, "privacy_hold_active"],
    [`${response}/holds`, { reason: "legal-request" }, decision("privacy-hold-active"), 409, "privacy_hold_active"],
    [
      `${response}/holds/cfhold_2/release`,
      { reason: "request-closed" },
      decision("privacy-hold-mismatch"),
      409,
      "privacy_hold_mismatch",
    ],
    [
      `${response}/holds`,
      { reason: "legal-request", holdId: "cfhold_1" },
      decision("privacy-hold-released"),
      409,
      "privacy_hold_released",
    ],
    [`${response}/redactions`, redaction, decision("privacy-key-reused"), 409, "idempotency_key_reused"],
    [`${response}/redactions`, redaction, decision("invitation-not-found"), 404, "not_found"],
    [`${response}/redactions`, redaction, decision("invalid-privacy-command"), 400, "invalid_privacy_command"],
    [
      "/privacy/retention/runs",
      { mode: "execute" },
      new CustomerFeedbackRetentionRunError("retention_already_running", "internal words"),
      409,
      "retention_already_running",
    ],
    [
      "/privacy/retention/runs",
      { mode: "execute", runId: "cfrun_1" },
      new CustomerFeedbackRetentionRunError("retention_run_mismatch", "internal words"),
      409,
      "retention_run_mismatch",
    ],
  ])("says why %s refuses %j (%s)", async (path, body, failure, status, code) => {
    const answer = await send("POST", path, body, failure).answer;
    const words = (await answer.json()) as { error: { code: string; message: string } };
    expect([answer.status, words.error.code]).toEqual([status, code]);
    expect(words.error.message).toMatch(/^[A-Z].+\.$/);
    expect(words.error.message).not.toContain("internal words");
  });

  it.each([
    ["GET", "/privacy/audit?limit=abc", undefined, "invalid_limit"],
    ["GET", "/privacy/audit?limit=0", undefined, "invalid_limit"],
    ["GET", "/privacy/audit?limit=-1", undefined, "invalid_limit"],
    ["GET", "/privacy/audit?limit=1.5", undefined, "invalid_limit"],
    ["GET", "/privacy/audit?limit=", undefined, "invalid_limit"],
    ["POST", "/privacy/retention/runs", { mode: "preview", batchLimit: "many" }, "invalid_batch_limit"],
    ["POST", "/privacy/retention/runs", { mode: "preview", batchLimit: 0 }, "invalid_batch_limit"],
    ["POST", "/privacy/retention/runs", { mode: "preview", runId: 7 }, "invalid_run_id"],
    ["POST", `${response}/holds`, { reason: "legal-request", holdId: 7 }, "invalid_hold_id"],
    ["POST", `${response}/redactions`, "{", "invalid_request"],
    ["POST", `${response}/holds`, "null", "invalid_request"],
  ])("refuses %s %s with %j before anything runs", async (method, path, body, code) => {
    const { answer, work } = send(method, path, body);
    expect((await answer).status).toBe(400);
    expect(await (await answer).json()).toMatchObject({ error: { code } });
    expect(work).not.toHaveBeenCalled();
  });

  it("reads the audit with a usual limit and leaves an unknown failure to the central handler", async () => {
    for (const [query, limit] of [
      ["", 100],
      ["?limit=25", 25],
    ] as const) {
      const { answer, work } = send("GET", `/privacy/audit${query}`, undefined);
      expect((await answer).status).toBe(200);
      expect(work).toHaveBeenCalledWith(expect.objectContaining({ limit }));
    }
    const failed = await send("POST", `${response}/redactions`, redaction, new Error("database")).answer;
    expect([failed.status, await failed.json()]).toEqual([500, { error: { code: "central" } }]);
  });
});

describe("who may use the feedback privacy routes", () => {
  const response = "/privacy/responses/csatinv_01";
  type Work = "readSensitiveResponse" | "redact" | "placeHold" | "releaseHold" | "queryAudit" | "runRetentionBatch";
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
