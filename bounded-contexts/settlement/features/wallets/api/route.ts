import { parseTypedIdBoundary, TypedIdBoundaryDomainError } from "@chase-sets/http/typed-id";
import { t } from "@chase-sets/localization";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { Hono } from "hono";
import type { SettlementApiEnv } from "../../../api";
import {
  findPrepaidFundingCandidate,
  pagePrepaidFundingCandidates,
  PREPAID_FUNDING_CANDIDATES_PAGE_SIZE,
  type PrepaidFundingCandidatesRequest,
} from "./prepaid-funding-candidates";
import type { WalletServices } from "./runtime";

/** A cursor travels with the revision its first page answered; one without the other is refused. */
function prepaidFundingCandidatesRequest(
  query: Readonly<Record<string, string | undefined>>,
): PrepaidFundingCandidatesRequest | null {
  const whole = (value: string) => (/^\d{1,15}$/.test(value) ? Number(value) : null);
  const limit = whole(query.limit ?? String(PREPAID_FUNDING_CANDIDATES_PAGE_SIZE));
  if (!limit || limit > PREPAID_FUNDING_CANDIDATES_PAGE_SIZE) return null;
  if (query.after === undefined && query.revision === undefined) return { limit };
  const revision = whole(query.revision ?? "");
  return query.after && revision !== null ? { limit, after: { fundingId: query.after, revision } } : null;
}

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

  /** Every lot of added funds the caller's own wallet holds, page by page. See `pagePrepaidFundingCandidates`. */
  app.get("/wallet/prepaid-funding-candidates", async (c) => {
    const access = requireWalletAccess(c, "payouts.view");
    if (access.response) {
      return access.response;
    }
    const request = prepaidFundingCandidatesRequest(c.req.query());
    const result = request
      ? pagePrepaidFundingCandidates(await services.getPrepaidFundingLots(access.actor.accountId as AccountId), request)
      : ({ outcome: "unknown-cursor" } as const);
    if (result.outcome === "page") return c.json(result.page);
    return result.outcome === "changed"
      ? c.json(
          {
            error: {
              code: "prepaid_funding_candidates_changed",
              message: t("settlement.features.wallets.api.route.prepaid.funding.candidates.changed"),
            },
          },
          409,
        )
      : c.json(
          {
            error: {
              code: "prepaid_funding_candidates_invalid",
              message: t("settlement.features.wallets.api.route.prepaid.funding.candidates.invalid"),
            },
          },
          400,
        );
  });

  /**
   * One of the caller's own lots. Not found means the balance does not include that funding yet: the
   * wallet read, and what a purchase may spend, follow the wallet stream a moment later, so a lot is
   * found only once they have it.
   */
  app.get("/wallet/prepaid-funding-candidates/:fundingId", async (c) => {
    const access = requireWalletAccess(c, "payouts.view");
    if (access.response) {
      return access.response;
    }
    const accountId = access.actor.accountId as AccountId;
    const fundingId = c.req.param("fundingId");
    const lot = findPrepaidFundingCandidate(await services.getPrepaidFundingLots(accountId), fundingId);
    return lot && (await services.isPrepaidFundingShown(accountId, fundingId))
      ? c.json(lot)
      : c.json(
          {
            error: {
              code: "not_found",
              message: t("settlement.features.wallets.api.route.prepaid.funding.not.found"),
            },
          },
          404,
        );
  });

  /**
   * Operator view of Prepaid Balance work across accounts: refund reservations that have not ended,
   * paid refunds the wallet did not debit, lost disputes not yet taken back, how many Wallet
   * Funding facts are still kept from a time Prepaid Balance was off, which of them are held for
   * an operator instead of being applied, and which keep failing and when they are tried again.
   */
  app.get("/wallet/prepaid/attention", async (c) => {
    const access = requireWalletAccess(c, "payouts.reconcile");
    if (access.response) {
      return access.response;
    }
    const result = await services.listOpenPrepaidItems({
      limit: Number(c.req.query("limit") ?? 50),
      offset: Number(c.req.query("offset") ?? 0),
    });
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
    });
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
