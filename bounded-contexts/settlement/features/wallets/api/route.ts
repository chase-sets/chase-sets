import { parseTypedIdBoundary, TypedIdBoundaryDomainError } from "@chase-sets/http/typed-id";
import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import type { SettlementApiEnv } from "../../../api";
import { accountLedgerEntry } from "../read-model/queries";
import { readPrepaidAttention } from "./prepaid-attention";
import type { WalletServices } from "./runtime";

function requireWalletAccess(
  c: {
    get(key: "actor"): SettlementApiEnv["Variables"]["actor"];
  },
  permission: "payouts.view" | "payouts.manage" | "payouts.reconcile",
) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("settlement.features.wallets.api.route.authentication.required"),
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
          error: { code: "authorization_forbidden", message: t("settlement.features.wallets.api.route.forbidden") },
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

/** An operator's stated reason, bounded. Empty when the body gives none that can be kept. */
async function operatorReason(request: { json(): Promise<unknown> }): Promise<string> {
  const body = (await request.json().catch(() => ({}))) as { reason?: unknown } | null;
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  return reason.length <= 500 ? reason : "";
}

/** A reconciling operator with the context an operator action is recorded under. */
function requireKeptFactOperator(c: {
  get(key: "actor"): SettlementApiEnv["Variables"]["actor"];
  get(key: "context"): SettlementApiEnv["Variables"]["context"];
}) {
  const access = requireWalletAccess(c, "payouts.reconcile");
  if (access.response) {
    return { context: null, response: access.response };
  }
  const context = c.get("context");
  if (!context) {
    return {
      context: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("settlement.features.wallets.api.route.authentication.context.missing"),
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      ),
    };
  }
  return { context, response: null };
}

function keptFactActionStatus(result: Readonly<{ outcome: string; reason?: string }>) {
  if (result.outcome !== "refused") return 200;
  return result.reason === "not-found" ? 404 : 409;
}

export function createWalletRoutes(services: WalletServices) {
  const app = new Hono<SettlementApiEnv>();

  app.get("/wallet", async (c) => {
    const access = requireWalletAccess(c, "payouts.view");
    if (access.response) {
      return access.response;
    }

    const wallet = await services.getWallet(access.actor.accountId);
    // One figure a page can offer for a purchase, so it never adds balances up itself.
    return c.json({ ...wallet, spendable_balance_amount: await services.getSpendableBalanceAmount(wallet) });
  });

  /**
   * Operator view of Prepaid Balance work across accounts: refund reservations that have not ended,
   * paid refunds the wallet did not debit, lost disputes not yet taken back, how many Wallet
   * Funding facts are still kept from a time Prepaid Balance was off, which of them are held for
   * an operator instead of being applied, which keep failing, why, and when they are tried again,
   * and every operator action on a kept fact, newest first, also for facts since returned or
   * applied. `limit` sizes all four lists; `offset`, `held_offset`, `failing_offset` and
   * `actions_offset` page each one.
   */
  app.get("/wallet/prepaid/attention", async (c) => {
    const access = requireWalletAccess(c, "payouts.reconcile");
    if (access.response) {
      return access.response;
    }
    return c.json(
      await readPrepaidAttention(services, {
        limit: Number(c.req.query("limit") ?? 50),
        offset: Number(c.req.query("offset") ?? 0),
        heldOffset: Number(c.req.query("held_offset") ?? 0),
        failingOffset: Number(c.req.query("failing_offset") ?? 0),
        actionsOffset: Number(c.req.query("actions_offset") ?? 0),
      }),
    );
  });

  /**
   * Operator actions on a kept Wallet Funding fact. `set-aside` holds the fact an account is stuck
   * on so the account's other fundings are applied; `return` puts a set-aside funding's facts back
   * to be applied again. Neither moves money. Both need a `reason` in the body, which is recorded
   * with the operator and the time and kept after the fact is gone; 400 without one. 404 means no
   * kept fact has that event id, and 409 that the fact is not in a state the action fits, with the
   * reason in the answer.
   */
  app.post("/wallet/prepaid/kept-facts/:eventId/set-aside", async (c) => {
    const access = requireKeptFactOperator(c);
    if (access.response) {
      return access.response;
    }
    const reason = await operatorReason(c.req);
    if (!reason) return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await services.setAsideKeptFundingFact(c.req.param("eventId"), { reason }, access.context);
    return c.json(result, keptFactActionStatus(result));
  });

  app.post("/wallet/prepaid/kept-facts/:eventId/return", async (c) => {
    const access = requireKeptFactOperator(c);
    if (access.response) {
      return access.response;
    }
    const reason = await operatorReason(c.req);
    if (!reason) return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await services.returnKeptFundingFacts(c.req.param("eventId"), { reason }, access.context);
    return c.json(result, keptFactActionStatus(result));
  });

  /** Operator view of one account's Prepaid Balance, read from its wallet stream. */
  app.get("/wallet/prepaid/accounts/:accountId", async (c) => {
    const access = requireWalletAccess(c, "payouts.reconcile");
    if (access.response) {
      return access.response;
    }
    try {
      return c.json(
        await services.getPrepaidBalance(parseTypedIdBoundary(c.req.param("accountId"), "acc", "accountId")),
      );
    } catch (error) {
      if (error instanceof TypedIdBoundaryDomainError) return c.json(error.body, 400);
      throw error;
    }
  });

  app.get("/wallet/entries", async (c) => {
    const access = requireWalletAccess(c, "payouts.view");
    if (access.response) {
      return access.response;
    }

    const limit = Number(c.req.query("limit") ?? 50);
    const offset = Number(c.req.query("offset") ?? 0);
    const result = await services.listWalletEntries({
      accountId: access.actor.accountId,
      limit,
      offset,
    });

    return c.json({
      items: result.items.map(accountLedgerEntry),
      total: result.total,
      count: result.items.length,
    });
  });

  /**
   * Account-facing Wallet Adjustment detail: the account holder's own
   * `payouts.view` self-scope, never the platform-admin `wallet-adjustments.view`
   * permission. `getWalletAdjustmentForAccount` returns null for any
   * adjustment that does not belong to the caller's own account, so an
   * adjustment on someone else's wallet is indistinguishable from "does not
   * exist" -- account holders never learn whether a reference belongs to
   * another account.
   */
  app.get("/wallet/adjustments/:reference", async (c) => {
    const access = requireWalletAccess(c, "payouts.view");
    if (access.response) {
      return access.response;
    }

    const reference = c.req.param("reference");
    const adjustment = await services.getWalletAdjustmentForAccount({
      reference,
      accountId: access.actor.accountId,
    });
    if (!adjustment) {
      return new Response(
        JSON.stringify({
          error: {
            code: "not_found",
            message: t("settlement.features.wallets.api.route.wallet.adjustment.not.found"),
          },
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      );
    }

    return c.json(adjustment);
  });

  app.post("/wallet/negative-balances/evaluate-collections", async (c) => {
    const access = requireWalletAccess(c, "payouts.reconcile");
    if (access.response) {
      return access.response;
    }
    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("settlement.features.wallets.api.route.authentication.context.missing"),
          },
        },
        401,
      );
    }

    const body = await c.req.json().catch(() => ({}));
    const params = {
      ...(body.limit === undefined ? {} : { limit: Number(body.limit) }),
      ...(typeof body.collectionsThresholdAmount === "string"
        ? { collectionsThresholdAmount: body.collectionsThresholdAmount }
        : {}),
      ...(body.collectionsGracePeriodDays === undefined
        ? {}
        : { collectionsGracePeriodDays: Number(body.collectionsGracePeriodDays) }),
    };
    try {
      return c.json(await services.evaluateNegativeBalanceCollections(params, context));
    } catch (error) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message:
              error instanceof Error ? error.message : t("settlement.features.wallets.api.route.adjustment.failed"),
          },
        },
        400,
      );
    }
  });

  return app;
}
