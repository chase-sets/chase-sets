import { t } from "@chase-sets/localization";
import { isCommitOutcomeUnknown } from "@chase-sets/platform-runtime/commit-outcome";
import { Hono } from "hono";
import type { CommercialTermsApiEnv } from "../../../api";
import {
  normalizeEffectiveWindow,
  normalizeLabel,
  normalizeMoneyAmount,
  normalizePercentageBps,
  normalizeCommercialTermsStatus,
} from "../../../support/runtime-support/common";
import type { AgreementServices } from "./runtime";

function requireAccess(
  c: { get(key: "actor"): CommercialTermsApiEnv["Variables"]["actor"] },
  permission: "commercial-terms.view" | "commercial-terms.agreements.manage",
) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("commercialTerms.features.agreements.api.route.authentication.required"),
          },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  if (!actor.permissions.includes(permission)) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authorization_forbidden",
            message: t("commercialTerms.features.agreements.api.route.forbidden"),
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

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : t("commercialTerms.features.agreements.api.route.request.failed");
}

/**
 * An agreement may leave its Shipping Allowance out and follow the schedule.
 * An absent or null field states none; anything else must be valid basis
 * points. Only a number or non-blank text is read as one, so a blank string
 * or another JSON value is rejected instead of being coerced to 0 or 1.
 */
function statedShippingAllowance(raw: unknown) {
  if (raw === undefined || raw === null) {
    return {};
  }
  const isNumberOrText = typeof raw === "number" || (typeof raw === "string" && raw.trim().length > 0);
  return {
    shippingAllowancePercentageBps: normalizePercentageBps(
      isNumberOrText ? Number(raw) : Number.NaN,
      "Shipping allowance percentage",
    ),
  };
}

function agreementCommandBody(body: Record<string, unknown>) {
  const effectiveWindow = normalizeEffectiveWindow(
    typeof body.effectiveFrom === "string" ? body.effectiveFrom : "",
    typeof body.effectiveUntil === "string" && body.effectiveUntil.trim().length > 0 ? body.effectiveUntil : null,
    { from: "Effective from", until: "Effective until" },
  );
  return {
    label: normalizeLabel(String(body.label ?? ""), "Label"),
    marketplaceSalesFeePercentageBps: normalizePercentageBps(
      Number(body.marketplaceSalesFeePercentageBps),
      "Marketplace sales fee percentage",
    ),
    marketplaceSalesFeeFixedAmount: normalizeMoneyAmount(String(body.marketplaceSalesFeeFixedAmount ?? ""), {
      fieldName: "Marketplace sales fee fixed amount",
      allowZero: true,
    }),
    ...statedShippingAllowance(body.shippingAllowancePercentageBps),
    status: normalizeCommercialTermsStatus(String(body.status ?? "")),
    ...effectiveWindow,
  };
}

export function createAgreementRoutes(services: AgreementServices) {
  const app = new Hono<CommercialTermsApiEnv>();

  app.get("/", async (c) => {
    const access = requireAccess(c, "commercial-terms.view");
    if (access.response) {
      return access.response;
    }

    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const result = await services.listAccountAgreements({ accountId: access.actor.accountId, limit, offset });

    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
    });
  });

  app.get("/account-options", async (c) => {
    const access = requireAccess(c, "commercial-terms.view");
    if (access.response) {
      return access.response;
    }
    return c.json({ items: await services.listAccountOptions() });
  });

  app.get("/:id", async (c) => {
    const access = requireAccess(c, "commercial-terms.view");
    if (access.response) {
      return access.response;
    }

    const agreement = await services.getAgreement(c.req.param("id"));
    if (!agreement) {
      return c.json(
        {
          error: { code: "not_found", message: t("commercialTerms.features.agreements.api.route.agreement.not.found") },
        },
        404,
      );
    }

    return c.json(agreement);
  });

  app.post("/", async (c) => {
    const access = requireAccess(c, "commercial-terms.agreements.manage");
    if (access.response) {
      return access.response;
    }
    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("commercialTerms.features.agreements.api.route.authentication.context.missing"),
          },
        },
        401,
      );
    }

    const body = await c.req.json();

    try {
      const result = await services.createAgreement(
        {
          ...agreementCommandBody(body),
          accountId: String(body.accountId ?? ""),
          createdByUserId: access.actor.userId,
        },
        context,
      );

      return c.json({ id: result.agreementId, version: result.version }, 201);
    } catch (error) {
      if (isCommitOutcomeUnknown(error)) throw error;
      return c.json({ error: { code: "validation_failed", message: errorMessage(error) } }, 400);
    }
  });

  app.put("/:id", async (c) => {
    const access = requireAccess(c, "commercial-terms.agreements.manage");
    if (access.response) {
      return access.response;
    }
    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("commercialTerms.features.agreements.api.route.authentication.context.missing"),
          },
        },
        401,
      );
    }

    const body = await c.req.json();

    try {
      const result = await services.reviseAgreement(
        c.req.param("id"),
        {
          ...agreementCommandBody(body),
          revisedByUserId: access.actor.userId,
        },
        context,
      );
      return c.json({ id: result.agreementId, version: result.version });
    } catch (error) {
      if (isCommitOutcomeUnknown(error)) throw error;
      return c.json({ error: { code: "validation_failed", message: errorMessage(error) } }, 400);
    }
  });

  return app;
}
