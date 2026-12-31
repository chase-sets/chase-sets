import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import type { SettlementApiEnv } from "../../../api";
import { SettlementDomainError } from "../../../support/runtime-support/common";
import type {
  ReleaseSupportHoldResult,
  SupportHoldOperatorReleaseServices,
} from "./support-hold-operator-release-runtime";

const refusals = {
  "not-found": () => ({
    status: 404 as const,
    code: "not_found",
    message: t("settlement.features.wallets.api.support.hold.not.found"),
  }),
  "own-sale": () => ({
    status: 403 as const,
    code: "authorization_forbidden",
    message: t("settlement.features.wallets.api.support.hold.own.sale"),
  }),
  "accounts-unread": () => ({
    status: 503 as const,
    code: "operator_accounts_unavailable",
    message: t("settlement.features.wallets.api.support.hold.accounts.unread"),
  }),
  stale: () => ({
    status: 409 as const,
    code: "hold_changed",
    message: t("settlement.features.wallets.api.support.hold.changed"),
  }),
  "not-held": () => ({
    status: 409 as const,
    code: "hold_ended",
    message: t("settlement.features.wallets.api.support.hold.ended"),
  }),
  "in-progress": () => ({
    status: 409 as const,
    code: "hold_in_progress",
    message: t("settlement.features.wallets.api.support.hold.in.progress"),
  }),
} as const satisfies Record<
  Extract<ReleaseSupportHoldResult, { outcome: "refused" }>["reason"],
  () => Readonly<{ status: 403 | 404 | 409 | 503; code: string; message: string }>
>;

/** What holds an account's sales, and the operator's audited release of one of those holds. */
export function createSupportHoldOperatorReleaseRoutes(services: SupportHoldOperatorReleaseServices) {
  const app = new Hono<SettlementApiEnv>();
  app.get("/accounts/:accountId/support-holds", async (c) => {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    // Operator grants only: a seller's payouts.view is self-scoped and names no fraud signal.
    if (
      !actor.permissions.includes("payout-review-holds.manage") &&
      !actor.permissions.includes("payouts.platform.view")
    ) {
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    }
    return c.json(await services.list(c.req.param("accountId")));
  });
  app.post("/accounts/:accountId/support-holds/:supportRequestId/release", async (c) => {
    const actor = c.get("actor");
    const context = c.get("context");
    if (!actor || !context) return c.json({ error: { code: "authentication_required" } }, 401);
    if (!actor.permissions.includes("payout-review-holds.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const body = (await c.req.json().catch(() => null)) as Readonly<Record<string, unknown>> | null;
    if (!Number.isSafeInteger(body?.holdVersion)) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: t("settlement.features.wallets.api.support.hold.version.required"),
          },
        },
        400,
      );
    }
    try {
      const result = await services.release(
        {
          accountId: c.req.param("accountId"),
          supportRequestId: c.req.param("supportRequestId"),
          holdVersion: body?.holdVersion as number,
          reason: body?.reason as string,
        },
        context,
      );
      if (result.outcome !== "refused") return c.json(result);
      const { status, code, message } = refusals[result.reason]();
      return c.json({ error: { code, message } }, status);
    } catch (error) {
      if (!(error instanceof SettlementDomainError)) throw error;
      return c.json({ error: { code: "validation_failed", message: error.message } }, 400);
    }
  });
  return app;
}
