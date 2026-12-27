import { parseTypedIdBoundary, TypedIdBoundaryDomainError } from "@chase-sets/http/typed-id";
import { t } from "@chase-sets/localization";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { Hono } from "hono";
import type { SettlementApiEnv } from "../../../api";
import { accountLedgerEntry } from "../read-model/queries";
import type { WalletFundingForeignRefundItem, WalletFundingRefundAttentionPort } from "./funding-refund-attention-port";
import { readPrepaidAttention } from "./prepaid-attention";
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

/** An operator's stated reason, bounded. Empty when the body gives none that can be kept. */
async function operatorReason(request: { json(): Promise<unknown> }): Promise<string> {
  const body = (await request.json().catch(() => ({}))) as { reason?: unknown } | null;
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  return reason.length <= 500 ? reason : "";
}

function foreignRefund(refund: WalletFundingForeignRefundItem) {
  return {
    processor_refund_reference: refund.processorRefundReference,
    amount: refund.amount,
    currency_code: refund.currencyCode,
    status: refund.status,
  };
}

/** Payments' refusals of an operator's request, as answers. Anything else is thrown on. */
function fundingRefundRefusal(error: unknown): Readonly<{ body: object; status: 400 | 404 | 409 }> {
  if (error instanceof TypedIdBoundaryDomainError) return { body: error.body, status: 400 };
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (code === "refund_not_found" || code === "refund_attention_not_found")
    return { body: { error: { code } }, status: 404 };
  if (code === "refund_recheck_reason_required" || code === "refund_attention_acknowledgement_invalid")
    return { body: { error: { code } }, status: 400 };
  // The refund is not one a recheck applies to, or something else moved it on while this ran.
  if (typeof code === "string" && code.startsWith("refund_")) return { body: { error: { code } }, status: 409 };
  throw error;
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
   * an operator instead of being applied, which keep failing, why, and when they are tried again,
   * and every operator action on a kept fact, newest first, also for facts since returned or
   * applied. `limit` sizes all four lists; `offset`, `held_offset`, `failing_offset` and
   * `actions_offset` page each one.
   * `wallet_funding_refund_attention` adds the Wallet Funding Refunds that wait for a person in
   * Payments, paged by `limit` and `offset`. It is null when that read is not there, and
   * `wallet_funding_refund_attention_status` says why: `unbound` on a host without Payments,
   * `unavailable` when the read failed. Settlement's own items are returned either way. Matters an
   * operator has acknowledged are left out unless `include_acknowledged=true` is asked for; the
   * counts are the same either way.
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
    const attention = await readPrepaidAttention(services, {
      ...page,
      heldOffset: Number(c.req.query("held_offset") ?? 0),
      failingOffset: Number(c.req.query("failing_offset") ?? 0),
      actionsOffset: Number(c.req.query("actions_offset") ?? 0),
    });
    let refunds: Awaited<ReturnType<WalletFundingRefundAttentionPort["listAttention"]>> | null = null;
    let refundsStatus: "ok" | "unbound" | "unavailable" = fundingRefunds ? "ok" : "unbound";
    if (fundingRefunds) {
      try {
        refunds = await fundingRefunds.listAttention({
          ...page,
          includeAcknowledged: c.req.query("include_acknowledged") === "true",
        });
      } catch {
        // Settlement's own items are still shown when the Payments read fails.
        refundsStatus = "unavailable";
      }
    }
    return c.json({
      ...attention,
      wallet_funding_refund_attention_status: refundsStatus,
      wallet_funding_refund_attention: refunds && {
        total: refunds.total,
        recorded_count: refunds.recordedTotal,
        acknowledged_count: refunds.acknowledgedTotal,
        count: refunds.items.length,
        items: refunds.items.map((item) => ({
          kind: item.kind,
          funding_id: item.fundingId,
          account_id: item.accountId,
          refund_id: item.refundId,
          reason: item.reason,
          processor_refund_reference: item.processorRefundReference,
          status: item.status,
          operation_status: item.operationStatus,
          at: item.at,
          attention_index: item.attentionIndex,
          acknowledgement: item.acknowledgement,
          foreign_refunds: item.foreignRefunds && item.foreignRefunds.map(foreignRefund),
          live_refund_total: item.liveRefundTotal,
        })),
      },
    });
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

  /**
   * Has a refused Wallet Funding Refund creation looked at again, now. Payments reads the processor
   * again and settles only on what it says, by the same rules as its scheduled pass; the operator
   * cannot choose the outcome or set a listed refund aside. Who asked and why is kept with the
   * refund whether or not it stays held, and the answer shows the payment's other refunds that keep
   * it held. Asked again for a refund that has moved on, it answers with where the refund stands.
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
    const reason = await operatorReason(c.req);
    if (!reason) return c.json({ error: { code: "validation_failed" } }, 400);
    try {
      const refund = await fundingRefunds.recheckRejectedRefund(
        {
          fundingId: parseTypedIdBoundary(c.req.param("fundingId"), "wfp", "fundingId"),
          refundId: parseTypedIdBoundary(c.req.param("refundId"), "wfr", "refundId"),
          reason,
          by: access.actor.userId,
        },
        context,
      );
      return c.json({
        refund_id: refund.refundId,
        status: refund.status,
        exception: refund.exception ?? null,
        processor_refund_reference: refund.processorRefundReference,
        foreign_refunds: (refund.otherRefunds?.foreignRefunds ?? []).map(foreignRefund),
        live_refund_total: refund.otherRefunds?.liveRefundTotal ?? null,
        recheck: refund.recheck ?? null,
      });
    } catch (error) {
      const refusal = fundingRefundRefusal(error);
      return c.json(refusal.body, refusal.status);
    }
  });

  /**
   * Records that an operator has taken on one recorded Wallet Funding Refund matter, named by its
   * funding and its `attention_index`. The matter stays on record and still holds what it held; it
   * is no longer counted as waiting. The first acknowledgement stands.
   */
  app.post("/wallet/prepaid/funding-refund-attention/:fundingId/:index/acknowledge", async (c) => {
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
    const reason = await operatorReason(c.req);
    const index = /^\d{1,6}$/.test(c.req.param("index")) ? Number(c.req.param("index")) : null;
    if (!reason || index === null) return c.json({ error: { code: "validation_failed" } }, 400);
    try {
      const acknowledged = await fundingRefunds.acknowledgeAttention(
        {
          fundingId: parseTypedIdBoundary(c.req.param("fundingId"), "wfp", "fundingId"),
          index,
          reason,
          by: access.actor.userId,
        },
        context,
      );
      return c.json({
        funding_id: acknowledged.fundingId,
        attention_index: acknowledged.index,
        reason: acknowledged.reason,
        acknowledgement: acknowledged.acknowledgement,
      });
    } catch (error) {
      const refusal = fundingRefundRefusal(error);
      return c.json(refusal.body, refusal.status);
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
