import { parseTypedIdBoundary, TypedIdBoundaryDomainError } from "@chase-sets/http/typed-id";
import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import type { SettlementApiEnv } from "../../../api";
import type { WalletFundingRefundAttentionPort } from "./funding-refund-attention-port";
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

export function createWalletRoutes(services: WalletServices, fundingRefunds?: WalletFundingRefundAttentionPort) {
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
   * an operator instead of being applied, and which keep failing and when they are tried again.
   * `wallet_funding_refund_attention` adds the Wallet Funding Refunds that wait for a person in
   * Payments; it is null on a host where Payments is not bound.
   */
  app.get("/wallet/prepaid/attention", async (c) => {
    const access = requireWalletAccess(c, "payouts.reconcile");
    if (access.response) {
      return access.response;
    }
    const page = {
      limit: Number(c.req.query("limit") ?? 50),
      offset: Number(c.req.query("offset") ?? 0),
    };
    const result = await services.listOpenPrepaidItems(page);
    const refunds = fundingRefunds ? await fundingRefunds.listAttention(page) : null;
    return c.json({
      prepaid_balance_enabled: services.prepaidBalanceEnabled(),
      kept_funding_fact_count: result.kept_funding_fact_count,
      held_funding_fact_count: result.held_funding_fact_count,
      held_funding_facts: result.held_funding_facts,
      failing_funding_fact_count: result.failing_funding_fact_count,
      failing_funding_facts: result.failing_funding_facts,
      items: result.items,
      total: result.total,
      count: result.items.length,
      wallet_funding_refund_attention: refunds && {
        total: refunds.total,
        recorded_count: refunds.recordedTotal,
        count: refunds.items.length,
        items: refunds.items.map((item) => ({
          kind: item.kind,
          funding_id: item.fundingId,
          account_id: item.accountId,
          refund_id: item.refundId,
          reason: item.reason,
          processor_refund_reference: item.processorRefundReference,
          status: item.status,
          at: item.at,
        })),
      },
    });
  });

  /**
   * Has a refused Wallet Funding Refund creation looked at again when it is held because its payment
   * has refunds the funding did not make. The operator names those refunds and says why they are
   * not this refund. Payments then reads the processor again and settles only on what it says; the
   * operator cannot choose the outcome. The reason and the named refunds are kept with the refund.
   */
  app.post("/wallet/prepaid/funding-refunds/:fundingId/:refundId/recheck", async (c) => {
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
    if (!fundingRefunds) return c.json({ error: { code: "wallet_funding_refunds_unavailable" } }, 503);
    const body = await c.req.json().catch(() => ({}));
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const references: unknown = body.acknowledged_refund_references ?? [];
    if (
      !reason ||
      !Array.isArray(references) ||
      references.length > 50 ||
      !references.every((reference) => typeof reference === "string" && reference.trim())
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    try {
      const refund = await fundingRefunds.recheckRejectedRefund(
        {
          fundingId: parseTypedIdBoundary(c.req.param("fundingId"), "wfp", "fundingId"),
          refundId: parseTypedIdBoundary(c.req.param("refundId"), "wfr", "refundId"),
          reason,
          acknowledgedRefundReferences: references as readonly string[],
        },
        context,
      );
      return c.json({
        refund_id: refund.refundId,
        status: refund.status,
        exception: refund.exception ?? null,
        processor_refund_reference: refund.processorRefundReference,
      });
    } catch (error) {
      if (error instanceof TypedIdBoundaryDomainError) return c.json(error.body, 400);
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      if (code === "refund_not_found") return c.json({ error: { code } }, 404);
      if (code === "refund_recheck_not_applicable" || code === "refund_acknowledgement_reason_required")
        return c.json({ error: { code } }, 409);
      throw error;
    }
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
      items: result.items,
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
