import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import { createId, parseStrictTypedUlid, parseTypedId } from "@chase-sets/primitives/typed-ids";
import { PaymentsDomainError } from "../../../support/runtime-support/common";

import { accountFundingListView, accountFundingView, accountRefundRequestView } from "./account-view";
import { logWalletFundingFailure } from "./failure-log";
import type { WalletFundingServices } from "./runtime";

const paymentsTermsRequired =
  "An account owner must agree to the Payments Terms at /account/consents before adding money.";

function strictId<Prefix extends string>(value: unknown, prefix: Prefix) {
  if (typeof value !== "string") return null;
  try {
    return parseStrictTypedUlid(value, prefix);
  } catch {
    return null;
  }
}

async function jsonObject(c: Context<AuthenticatedApiEnv>): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * A refusal, by its code, or a failure that says nothing about what was started: only a 4xx answer may
 * be read as a refusal. It is answered here because the shared handler turns some failures into a 409.
 */
function failure(c: Context<AuthenticatedApiEnv>, error: unknown, code: string) {
  if (error instanceof PaymentsDomainError && error.code === "funding_payments_terms_required")
    return c.json({ error: { code: error.code, message: paymentsTermsRequired } }, 400);
  if (error instanceof PaymentsDomainError) return c.json({ error: { code: error.code } }, 400);
  logWalletFundingFailure("a wallet funding request failed", error);
  return c.json({ error: { code } }, 500);
}

export function createWalletFundingRoutes(services: WalletFundingServices) {
  const app = new Hono<AuthenticatedApiEnv>();
  const requireAccess = createMiddleware<AuthenticatedApiEnv>(async (c, next) => {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    if (!actor.permissions.includes(c.req.method === "GET" ? "orders.view" : "orders.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    // A person starts, checks and refunds a card payment. An agent may only read.
    if (c.req.method !== "GET" && actor.agentGrant) return c.json({ error: { code: "funding_agent_forbidden" } }, 403);
    return next();
  });
  app.use("/wallet-fundings", requireAccess);
  app.use("/wallet-fundings/*", requireAccess);
  app.get("/wallet-fundings", async (c) => {
    const items = await services.list(parseTypedId(c.get("actor")!.accountId, "acc"));
    return c.json({ items: items.map(({ funding_id, state }) => accountFundingListView(funding_id, state)) });
  });
  app.get("/wallet-fundings/availability", async (c) => {
    const availability = await services.availability(parseTypedId(c.get("actor")!.accountId, "acc"));
    return c.json(
      !availability.available && availability.reason === "funding_payments_terms_required"
        ? { ...availability, message: paymentsTermsRequired }
        : availability,
    );
  });
  app.get("/wallet-fundings/:fundingId", async (c) => {
    const fundingId = strictId(c.req.param("fundingId"), "wfp");
    const state = fundingId && (await services.get(parseTypedId(c.get("actor")!.accountId, "acc"), fundingId));
    if (!fundingId || !state) return c.json({ error: { code: "funding_not_found" } }, 404);
    return c.json(accountFundingListView(fundingId, state));
  });
  app.post("/wallet-fundings", async (c) => {
    const context = c.get("context");
    if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
    try {
      const body = await jsonObject(c);
      const fundingId =
        typeof body?.fundingId === "string"
          ? strictId(body.fundingId, "wfp")
          : body?.quoteFingerprint
            ? null
            : createId("wfp");
      if (
        !body ||
        !fundingId ||
        typeof body.requestedAmount !== "string" ||
        typeof body.currencyCode !== "string" ||
        typeof body.paymentMethodCategory !== "string"
      )
        return c.json({ error: { code: "funding_input_invalid" } }, 400);
      const result = await services.create(
        {
          fundingId,
          accountId: parseTypedId(c.get("actor")!.accountId, "acc"),
          requestedAmount: body.requestedAmount,
          currencyCode: body.currencyCode,
          paymentMethodCategory: body.paymentMethodCategory,
          quoteFingerprint: typeof body.quoteFingerprint === "string" ? body.quoteFingerprint : undefined,
          savedInstrumentId: typeof body.savedInstrumentId === "string" ? body.savedInstrumentId : null,
        },
        context,
      );
      // The funding is returned as its account view, never as the stored state.
      return c.json(
        {
          fundingId,
          outcome: result.outcome,
          ...("quote" in result ? { quote: result.quote } : {}),
          ...("funding" in result && result.funding ? { funding: accountFundingView(result.funding) } : {}),
          ...("processorClientSecret" in result ? { processorClientSecret: result.processorClientSecret } : {}),
        },
        result.outcome === "fee_quote_stale" ? 409 : result.outcome === "quoted" ? 200 : 201,
      );
    } catch (error) {
      return failure(c, error, "funding_request_failed");
    }
  });
  app.post("/wallet-fundings/:fundingId/check", async (c) => {
    const context = c.get("context");
    if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
    const fundingId = strictId(c.req.param("fundingId"), "wfp");
    const checked =
      fundingId && (await services.check(parseTypedId(c.get("actor")!.accountId, "acc"), fundingId, context));
    if (!fundingId || !checked) return c.json({ error: { code: "funding_not_found" } }, 404);
    c.header("Cache-Control", "no-store");
    return c.json({
      ...accountFundingListView(fundingId, checked.funding),
      paymentState: checked.paymentState,
      confirmation: checked.confirmation,
    });
  });
  app.post("/wallet-fundings/:fundingId/refunds", async (c) => {
    const context = c.get("context");
    if (!context) return c.json({ error: { code: "authentication_required" } }, 401);
    try {
      const body = await jsonObject(c);
      const fundingId = strictId(c.req.param("fundingId"), "wfp");
      const refundId = strictId(body?.refundId, "wfr");
      if (!fundingId || !refundId || typeof body?.amount !== "string")
        return c.json({ error: { code: "refund_input_invalid" } }, 400);
      const result = await services.refund(
        { fundingId, accountId: parseTypedId(c.get("actor")!.accountId, "acc"), refundId, amount: body.amount },
        context,
      );
      // Only the account view: the processor's answers and what operators recorded are not returned.
      return c.json({ refund: accountRefundRequestView(result) }, result.status === "refused" ? 409 : 202);
    } catch (error) {
      return failure(c, error, "refund_request_failed");
    }
  });
  return app;
}
