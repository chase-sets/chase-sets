import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import {
  OPERATOR_ACTION_ID_HEADER,
  OPERATOR_ACTION_SEEN_HEADER,
  readOperatorActionId,
  readSeenAction,
} from "../../../support/runtime-support/operator-action";
import { RiskAlertActionRejectedError, type RiskAlertAction, type RiskAlertActionRejectionCode } from "./contracts";
import type { RiskAlertServices } from "./runtime";

function requireActor(c: { get(key: "actor"): AuthenticatedApiEnv["Variables"]["actor"] }) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: { code: "authentication_required", message: t("experience.api.authentication.required") },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }
  if (!actor.permissions.includes("reported-content.view")) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: { code: "authorization_forbidden", message: t("experience.api.risk.alert.forbidden") },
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

function normalizeActionBody(body: unknown): { action: RiskAlertAction; note: string | null } {
  if (body === null || typeof body !== "object" || Array.isArray(body) || !("action" in body)) {
    throw new RiskAlertActionRejectedError("invalid-request");
  }
  const { action } = body;
  if (action !== "request-manual-payout-review" && action !== "acknowledge") {
    throw new RiskAlertActionRejectedError("invalid-request");
  }
  const note = "note" in body && typeof body.note === "string" ? body.note.trim() : "";
  return { action, note: note || null };
}

/** Why the operator's action was refused and what to do about it. */
function rejectionMessage(code: RiskAlertActionRejectionCode): string {
  switch (code) {
    case "invalid-request":
      return t("experience.api.risk.alert.action.rejected.invalidRequest");
    case "alert-not-found":
      return t("experience.api.risk.alert.action.rejected.alertNotFound");
    case "action-not-allowed":
      return t("experience.api.risk.alert.action.rejected.actionNotAllowed");
    case "note-too-long":
      return t("experience.api.risk.alert.action.rejected.noteTooLong");
    case "own-account":
      return t("experience.api.risk.alert.action.rejected.ownAccount");
    case "accounts-unread":
      return t("experience.api.risk.alert.action.rejected.accountsUnread");
    case "action-id-reused":
      return t("experience.api.risk.alert.action.rejected.actionIdReused");
    case "action-outdated":
      return t("experience.api.risk.alert.action.rejected.actionOutdated");
  }
}

/** Each refusal's error code and status. The page tells an outdated one with who took the latest action. */
function rejectionAnswer(code: RiskAlertActionRejectionCode) {
  switch (code) {
    case "alert-not-found":
      return { code: "not_found", status: 404 } as const;
    case "action-outdated":
      return { code: "action_outdated", status: 409 } as const;
    case "own-account":
      return { code: "authorization_forbidden", status: 403 } as const;
    case "accounts-unread":
      return { code: "operator_accounts_unavailable", status: 503 } as const;
    default:
      return { code: "validation_failed", status: 400 } as const;
  }
}

function isConcurrencyConflict(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "concurrency_conflict";
}

export function createRiskAlertRoutes(services: RiskAlertServices) {
  const app = new Hono<AuthenticatedApiEnv>();

  app.get("/", async (c) => {
    const access = requireActor(c);
    if (access.response) return access.response;
    const result = await services.listRiskAlertQueue({
      limit: Number(c.req.query("limit") ?? 50),
      offset: Number(c.req.query("offset") ?? 0),
      status: c.req.query("status"),
      alertKind: c.req.query("alertKind"),
    });
    return c.json({ items: result.items, total: result.total, count: result.items.length });
  });

  app.get("/metrics", async (c) => {
    const access = requireActor(c);
    if (access.response) return access.response;
    return c.json(await services.getRiskAlertQueueMetrics());
  });

  app.get("/:alertId", async (c) => {
    const access = requireActor(c);
    if (access.response) return access.response;
    const item = await services.getRiskAlertQueueItem(c.req.param("alertId"));
    if (!item) {
      return c.json({ error: { code: "not_found", message: rejectionMessage("alert-not-found") } }, 404);
    }
    return c.json(item);
  });

  app.post("/:alertId/actions", async (c) => {
    const access = requireActor(c);
    if (access.response) return access.response;
    try {
      const { action, note } = normalizeActionBody(await c.req.json<unknown>().catch(() => null));
      const actionId = readOperatorActionId(c.req.header(OPERATOR_ACTION_ID_HEADER), "raa");
      const seen = readSeenAction(c.req.header(OPERATOR_ACTION_SEEN_HEADER));
      if (actionId === null || seen === null) throw new RiskAlertActionRejectedError("invalid-request");
      if (
        action === "request-manual-payout-review" &&
        !access.actor.permissions.includes("payout-review-holds.manage")
      ) {
        return c.json(
          {
            error: { code: "authorization_forbidden", message: t("experience.api.risk.alert.payoutReview.forbidden") },
          },
          403,
        );
      }
      const context = c.get("context");
      if (!context) {
        return c.json(
          { error: { code: "authentication_required", message: t("experience.api.authentication.context.missing") } },
          401,
        );
      }
      const result = await services.recordRiskAlertAction(
        {
          actionId,
          seen,
          alertId: c.req.param("alertId"),
          action,
          note,
          operatorUserId: access.actor.userId,
          ...(action === "request-manual-payout-review" ? { actorPermissions: access.actor.permissions } : {}),
        },
        context,
      );
      return c.json({ id: result.actionId, recordedAt: result.recordedAt });
    } catch (error) {
      if (error instanceof RiskAlertActionRejectedError) {
        const { code, status } = rejectionAnswer(error.code);
        return c.json({ error: { code, reason: error.code, message: rejectionMessage(error.code) } }, status);
      }
      if (isConcurrencyConflict(error)) {
        return c.json(
          { error: { code: "conflict", message: t("experience.api.risk.alert.action.rejected.conflict") } },
          409,
        );
      }
      // Anything else may have left the payout hold placed, so it is not answered as a refusal.
      throw error;
    }
  });

  return app;
}
