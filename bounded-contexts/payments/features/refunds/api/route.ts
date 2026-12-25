import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import type { AuthenticatedApiEnv, PermissionKey } from "@chase-sets/auth-context";
import { RESUME_REASON_MAX_LENGTH, type RefundServices } from "./runtime";

/**
 * Resuming a parked refund puts a retry of a refund effect back in motion, so it asks for the
 * operator capability that retries remedy effects. No account role holds it.
 */
export const RESUME_PARKED_REFUND_PERMISSION = "support.remedies.retry" satisfies PermissionKey;

/**
 * Operator actions on refunds. Resuming never sends a refund itself and never changes its amount:
 * it puts the recorded refund back in line once the payment processor confirms it does not already
 * hold it, and reports what it found otherwise. The request body carries the operator's `reason`,
 * which is kept with the record of what was decided.
 */
export function createRefundOperatorRoutes(services: Pick<RefundServices, "resumeParkedRefund">) {
  return new Hono<AuthenticatedApiEnv>().post("/refunds/:refundId/resume", async (c) => {
    const actor = c.get("actor");
    const context = c.get("context");
    if (!actor || !context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("payments.features.payments.api.route.authentication.required"),
          },
        },
        401,
      );
    }
    if (!actor.permissions.includes(RESUME_PARKED_REFUND_PERMISSION)) {
      return c.json(
        { error: { code: "authorization_forbidden", message: t("payments.features.payments.api.route.forbidden") } },
        403,
      );
    }

    const body = (await c.req.json().catch(() => null)) as { reason?: unknown } | null;
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > RESUME_REASON_MAX_LENGTH) {
      const message = reason
        ? `A reason to resume a refund is at most ${RESUME_REASON_MAX_LENGTH} characters.`
        : "A reason is required to resume a refund.";
      return c.json({ error: { code: "validation_failed", message } }, 400);
    }

    const result = await services.resumeParkedRefund({ refundId: c.req.param("refundId"), reason }, context);
    if (result.outcome === "refused") {
      return c.json(
        { error: { code: result.code, message: result.reason }, refundId: result.refundId },
        result.code === "refund_not_found" ? 404 : 409,
      );
    }
    return c.json(result, 200);
  });
}
