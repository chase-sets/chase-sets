import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { readCommandKey } from "@chase-sets/primitives/command-key";
import type { AccountId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import { createId } from "@chase-sets/primitives/typed-ids";
import { Hono } from "hono";
import { CsatInvitationDecisionError } from "../../csat/domain/invitation-decider";
import { CustomerFeedbackRetentionRunError, type createCustomerFeedbackPrivacyRuntime } from "./runtime";
import {
  customerFeedbackRedactionScopes,
  normalizePrivacyReason,
  privacyPermission,
  type CustomerFeedbackPrivacyCapability,
  type CustomerFeedbackRedactionScope,
} from "../domain/policy";

type PrivacyRuntime = ReturnType<typeof createCustomerFeedbackPrivacyRuntime>;
type CustomerFeedbackPrivacyApiEnv = AuthenticatedApiEnv;

export function buildCustomerFeedbackPrivacyApi(runtime: PrivacyRuntime) {
  const app = new Hono<CustomerFeedbackPrivacyApiEnv>();

  app.get("/privacy/responses/:invitationId", async (c) => {
    const actor = requireCapability(c, "view-comments");
    if (actor instanceof Response) return actor;
    const response = await runtime.readSensitiveResponse(
      c.req.param("invitationId"),
      actor.userId,
      new Date().toISOString(),
    );
    return response
      ? c.json({ response }, 200, { "Cache-Control": "no-store" })
      : c.json({ error: { code: "not_found" } }, 404);
  });

  app.post("/privacy/responses/:invitationId/redactions", async (c) => {
    const actor = requireCapability(c, "redact-feedback");
    if (actor instanceof Response) return actor;
    const body = await readBody(c);
    if (body instanceof Response) return body;
    if (!customerFeedbackRedactionScopes.includes(body.scope as CustomerFeedbackRedactionScope)) {
      return c.json({ error: { code: "invalid_redaction_scope" } }, 400);
    }
    const reason = privacyReason(body.reason);
    if (!reason || typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim()) {
      return c.json({ error: { code: "redaction_reason_and_idempotency_required" } }, 400);
    }
    const { key: idempotencyKey, error: keyError } = readCommandKey(body.idempotencyKey);
    if (keyError !== null) {
      return c.json({ error: { code: "invalid_idempotency_key", message: keyError } }, 400);
    }
    const invitation = await runtime.redact(
      c.req.param("invitationId"),
      {
        scope: body.scope as CustomerFeedbackRedactionScope,
        reason,
        actorId: actor.userId,
        idempotencyKey,
        redactedAt: new Date().toISOString(),
      },
      eventContext(actor),
    );
    return c.json({ invitationId: invitation.invitationId, redactedScopes: invitation.redactedScopes });
  });

  app.post("/privacy/responses/:invitationId/holds", async (c) => {
    const actor = requireCapability(c, "manage-feedback-holds");
    if (actor instanceof Response) return actor;
    const body = await readBody(c);
    if (body instanceof Response) return body;
    const reason = privacyReason(body.reason);
    if (!reason) return c.json({ error: { code: "hold_reason_code_required" } }, 400);
    const requestedHoldId = typeof body.holdId === "string" ? body.holdId.trim() : (body.holdId ?? "");
    if (requestedHoldId !== "" && !isId(requestedHoldId)) {
      return refused("invalid_hold_id", "That hold ID isn't valid. Leave it out to get a new one.");
    }
    const holdId = requestedHoldId || createId("cfhold");
    const invitation = await runtime.placeHold(
      c.req.param("invitationId"),
      { holdId, reason, actorId: actor.userId, placedAt: new Date().toISOString() },
      eventContext(actor),
    );
    return c.json({ invitationId: invitation.invitationId, hold: invitation.privacyHold }, 201);
  });

  app.post("/privacy/responses/:invitationId/holds/:holdId/release", async (c) => {
    const actor = requireCapability(c, "manage-feedback-holds");
    if (actor instanceof Response) return actor;
    const body = await readBody(c);
    if (body instanceof Response) return body;
    const reason = privacyReason(body.reason);
    if (!reason) return c.json({ error: { code: "hold_release_reason_code_required" } }, 400);
    const invitation = await runtime.releaseHold(
      c.req.param("invitationId"),
      {
        holdId: c.req.param("holdId"),
        reason,
        actorId: actor.userId,
        releasedAt: new Date().toISOString(),
      },
      eventContext(actor),
    );
    return c.json({ invitationId: invitation.invitationId, hold: invitation.privacyHold });
  });

  app.get("/privacy/audit", async (c) => {
    const actor = requireCapability(c, "audit-feedback-privacy");
    if (actor instanceof Response) return actor;
    const limit = c.req.query("limit");
    if (limit !== undefined && !/^0*[1-9]\d{0,8}$/.test(limit)) {
      return refused("invalid_limit", "The limit must be a whole number from 1 to 500.");
    }
    const items = await runtime.queryAudit({
      invitationId: c.req.query("invitationId"),
      action: c.req.query("action"),
      limit: Number(limit ?? 100),
    });
    return c.json({ items }, 200, { "Cache-Control": "no-store" });
  });

  app.post("/privacy/retention/runs", async (c) => {
    const actor = requireCapability(c, "redact-feedback");
    if (actor instanceof Response) return actor;
    const body = await readBody(c);
    if (body instanceof Response) return body;
    if (body.mode !== "preview" && body.mode !== "execute") {
      return c.json({ error: { code: "retention_mode_required" } }, 400);
    }
    const { batchLimit, runId } = body;
    if (batchLimit != null && !(typeof batchLimit === "number" && Number.isSafeInteger(batchLimit) && batchLimit > 0)) {
      return refused("invalid_batch_limit", "The batch limit must be a whole number from 1 to 500.");
    }
    if (runId != null && !isId(runId)) {
      return refused("invalid_run_id", "That run ID isn't valid. Leave it out to start a new run.");
    }
    const result = await runtime.runRetentionBatch(
      { runId: runId ?? undefined, mode: body.mode, batchLimit: batchLimit ?? undefined },
      eventContext(actor),
    );
    return c.json(result, result.state === "completed" ? 200 : 202);
  });

  return app.onError((error) => {
    if (error instanceof CustomerFeedbackRetentionRunError) return refused(error.code, retentionWords[error.code], 409);
    if (error instanceof CsatInvitationDecisionError) {
      switch (error.code) {
        case "invitation-not-found":
          return refused("not_found", "We can't find that response.", 404);
        case "privacy-hold-active":
          return refused("privacy_hold_active", "This response has an active hold. Release it first.", 409);
        case "privacy-hold-mismatch":
          return refused("privacy_hold_mismatch", "That isn't the hold on this response. Check it and try again.", 409);
        case "privacy-hold-released":
          return refused(
            "privacy_hold_released",
            "That hold was already released. Use a new hold ID to hold this response again.",
            409,
          );
        case "privacy-key-reused":
          return refused(
            "idempotency_key_reused",
            "That key was used to redact another part of this response. Use a new key.",
            409,
          );
        case "invalid-privacy-command":
          return refused("invalid_privacy_command", "We can't use this request. Check it and try again.");
      }
    }
    throw error;
  });
}

const retentionWords = {
  retention_already_running: "A retention run is already going. Try again when it has finished.",
  retention_run_mismatch: "That run was started in another mode or under an older policy. Start a new run.",
} as const;

function refused(code: string, message: string, status: 400 | 404 | 409 = 400): Response {
  return Response.json({ error: { code, message } }, { status });
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

async function readBody(c: {
  req: { json(): Promise<unknown> };
}): Promise<Readonly<Record<string, unknown>> | Response> {
  const body = await c.req.json().catch(() => null);
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : refused("invalid_request", "We couldn't read this request, so nothing was changed. Check it and try again.");
}

function requireCapability(
  c: { get(key: "actor"): CustomerFeedbackPrivacyApiEnv["Variables"]["actor"] },
  capability: CustomerFeedbackPrivacyCapability,
) {
  const actor = c.get("actor");
  if (!actor) return new Response(JSON.stringify({ error: { code: "authentication_required" } }), { status: 401 });
  if (!actor.permissions.includes(privacyPermission(capability))) {
    return new Response(JSON.stringify({ error: { code: "authorization_forbidden" } }), { status: 403 });
  }
  return actor;
}

function eventContext(actor: NonNullable<CustomerFeedbackPrivacyApiEnv["Variables"]["actor"]>): EventStoreContext {
  return {
    tenantId: actor.tenantId as TenantId,
    audit: {
      performedByUserId: actor.userId as UserId,
      forAccountId: actor.accountId as AccountId,
    },
  };
}

function privacyReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return normalizePrivacyReason(value);
  } catch {
    return null;
  }
}
