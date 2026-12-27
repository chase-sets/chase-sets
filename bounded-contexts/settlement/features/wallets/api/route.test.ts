import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { SettlementApiEnv } from "../../../api";
import { createWalletRoutes } from "./route";
import type { WalletServices } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_operator" as never,
  },
};

function createApp(services: unknown, permissions: readonly string[] | null) {
  const app = new Hono<SettlementApiEnv>();
  app.use("*", async (c, next) => {
    c.set(
      "actor",
      permissions
        ? {
            sessionId: "ses_test",
            tenantId: "tnt_test",
            userId: "usr_test",
            accountId: "acc_operator",
            membershipId: "mem_test",
            roleKey: "operator",
            permissions,
          }
        : null,
    );
    c.set("context", permissions ? context : null);
    await next();
  });
  app.route("/", createWalletRoutes(services as WalletServices));
  return app;
}

describe("settlement account-facing Wallet Adjustment detail route", () => {
  it("denies platform payout readers collection evaluation without invoking the service", async () => {
    const evaluateNegativeBalanceCollections = vi.fn();
    const response = await createApp({ evaluateNegativeBalanceCollections }, ["payouts.platform.view"]).request(
      "/wallet/negative-balances/evaluate-collections",
      { method: "POST", body: "{}" },
    );
    expect(response.status).toBe(403);
    expect(evaluateNegativeBalanceCollections).not.toHaveBeenCalled();
  });
  it("returns the negative-balance collection evaluation's service-owned count snapshot", async () => {
    const evaluateNegativeBalanceCollections = vi.fn(async () => ({ escalated: 3, skipped: 2 }));
    const app = createApp({ evaluateNegativeBalanceCollections }, ["payouts.reconcile"]);

    const response = await app.request("/wallet/negative-balances/evaluate-collections", {
      method: "POST",
      body: JSON.stringify({ limit: 5 }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(evaluateNegativeBalanceCollections).toHaveBeenCalledWith({ limit: 5 }, context);
    await expect(response.json()).resolves.toEqual({ escalated: 3, skipped: 2 });
  });

  it("shows an account its entries without an operator's explanation or the payout provider's words", async () => {
    const items = [
      { ledger_entry_id: "led_sale", kind: "sale", direction: "credit", payout_id: null, description: "Order sale" },
      {
        ledger_entry_id: "led_fix",
        kind: "adjustment",
        direction: "credit",
        payout_id: null,
        description: "Operator words",
      },
      {
        ledger_entry_id: "led_back",
        kind: "payout-reversal",
        direction: "credit",
        payout_id: "pyo_1",
        description: "Provider words for acct_123.",
      },
      { ledger_entry_id: "led_out", kind: "payout", direction: "debit", payout_id: "pyo_1", description: "Payout" },
    ];
    const app = createApp({ listWalletEntries: vi.fn(async () => ({ items, total: 4 })) }, ["payouts.view"]);

    const body = await (await app.request("/wallet/entries")).json();

    expect(body.items.map((item: { description: string | null }) => item.description)).toEqual([
      "Order sale",
      null,
      null,
      "Payout",
    ]);
    expect(body).toMatchObject({ total: 4, count: 4 });
  });

  it("returns the redacted adjustment when it belongs to the caller's own account", async () => {
    const getWalletAdjustmentForAccount = vi.fn(async () => ({
      status: "posted" as const,
      display_reference: "WAD-A1B2C3D4",
      direction: "credit" as const,
      amount: "40.00",
      currency_code: "usd",
      reason_code: "goodwill-cash-credit",
      requested_at: "2026-07-10T00:00:00.000Z",
      posted_at: "2026-07-10T02:00:00.000Z",
      available_balance_before: "10.00",
      available_balance_after: "50.00",
      reversed_at: null,
      reversal_of_display_reference: null,
      reversed_by_display_reference: null,
    }));
    const app = createApp({ getWalletAdjustmentForAccount }, ["payouts.view"]);

    const response = await app.request("/wallet/adjustments/WAD-A1B2C3D4");

    expect(response.status).toBe(200);
    expect(getWalletAdjustmentForAccount).toHaveBeenCalledWith({
      reference: "WAD-A1B2C3D4",
      accountId: "acc_operator",
    });
    const body = await response.json();
    expect(body.display_reference).toBe("WAD-A1B2C3D4");
    expect(body).not.toHaveProperty("adjustment_id");
    expect(body).not.toHaveProperty("explanation");
    expect(body).not.toHaveProperty("evidence_references");
    expect(body).not.toHaveProperty("posted_ledger_entry_id");
  });

  it("returns 404 rather than distinguishing another account's adjustment from a nonexistent one", async () => {
    const getWalletAdjustmentForAccount = vi.fn(async () => null);
    const app = createApp({ getWalletAdjustmentForAccount }, ["payouts.view"]);

    const response = await app.request("/wallet/adjustments/WAD-NOT-MINE");

    expect(response.status).toBe(404);
  });

  it("requires authentication", async () => {
    const getWalletAdjustmentForAccount = vi.fn();
    const app = createApp({ getWalletAdjustmentForAccount }, null);

    const response = await app.request("/wallet/adjustments/WAD-A1B2C3D4");

    expect(response.status).toBe(401);
    expect(getWalletAdjustmentForAccount).not.toHaveBeenCalled();
  });
});

describe("settlement wallet reads for Prepaid Balance", () => {
  const wallet = {
    account_id: "acc_operator",
    currency_code: "usd",
    pending_balance_amount: "0.00",
    available_balance_amount: "5.00",
    prepaid_balance_amount: "10.00",
  };

  it("adds the one amount a purchase can use to the account's own wallet", async () => {
    const getWallet = vi.fn(async () => wallet);
    const getSpendableBalanceAmount = vi.fn(async () => "15.00");
    const response = await createApp({ getWallet, getSpendableBalanceAmount }, ["payouts.view"]).request("/wallet");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ...wallet, spendable_balance_amount: "15.00" });
    expect(getWallet).toHaveBeenCalledWith("acc_operator");
    expect(getSpendableBalanceAmount).toHaveBeenCalledWith(wallet);
  });

  it("lists open refund and dispute work, and kept funding facts, for a reconciling operator", async () => {
    const item = {
      account_id: "acc_seller",
      item_kind: "refund-exception",
      item_id: "prr_wfp_1_wfr_1:fact_3:reservation-missing",
      funding_id: "wfp_1",
      refund_id: "wfr_1",
      amount: "10.00",
      fee_amount: null,
      status: "open",
      reason: "reservation-missing",
      opened_at: "2026-12-02T02:00:00.000Z",
      closed_at: null,
      updated_at: "2026-12-02T02:00:00.000Z",
    };
    const heldFact = {
      event_id: "evt_held_1",
      event_type: "payments.wallet-funding-captured",
      account_id: "acc_seller",
      funding_id: "wfp_9",
      held_reason: "refund-without-reservation",
      kept_at: "2026-12-02T03:00:00.000Z",
    };
    const failingFact = {
      event_id: "evt_failing_1",
      event_type: "payments.wallet-funding-captured",
      account_id: "acc_other",
      funding_id: "wfp_8",
      attempt_count: 3,
      next_attempt_at: "2026-12-02T03:08:00.000Z",
      last_failure_reason: "Funding wfp_8 is already held for another amount.",
      applying_until: null,
      kept_at: "2026-12-02T03:00:00.000Z",
    };
    const action = {
      action_id: "7",
      action: "returned",
      event_id: "evt_set_aside_1",
      event_type: "payments.wallet-funding-captured",
      account_id: "acc_third",
      funding_id: "wfp_7",
      fact_count: 2,
      by: "usr_operator",
      reason: "Payments corrected the amount, so it can be applied.",
      at: "2026-12-02T04:00:00.000Z",
    };
    const listOpenPrepaidItems = vi.fn(async () => ({
      items: [item],
      total: 4,
      kept_funding_fact_count: 2,
      held_funding_fact_count: 1,
      held_funding_facts: [heldFact],
      failing_funding_fact_count: 1,
      failing_funding_facts: [failingFact],
      kept_funding_fact_action_count: 3,
      kept_funding_fact_actions: [action],
    }));
    const app = createApp({ listOpenPrepaidItems, prepaidBalanceEnabled: () => false }, ["payouts.reconcile"]);

    const response = await app.request("/wallet/prepaid/attention?limit=1&offset=3");

    expect(response.status).toBe(200);
    expect(listOpenPrepaidItems).toHaveBeenCalledWith({
      limit: 1,
      offset: 3,
      heldOffset: 0,
      failingOffset: 0,
      actionsOffset: 0,
    });
    await expect(response.json()).resolves.toEqual({
      prepaid_balance_enabled: false,
      kept_funding_fact_count: 2,
      held_funding_fact_count: 1,
      held_funding_facts: [heldFact],
      failing_funding_fact_count: 1,
      failing_funding_facts: [failingFact],
      kept_funding_fact_action_count: 3,
      kept_funding_fact_actions: [action],
      items: [item],
      total: 4,
      count: 1,
    });
  });

  it("pages the held and failing facts and the operator actions with the same limit and their own offsets", async () => {
    const listOpenPrepaidItems = vi.fn(async () => ({
      items: [],
      total: 0,
      kept_funding_fact_count: 0,
      held_funding_fact_count: 0,
      held_funding_facts: [],
      failing_funding_fact_count: 0,
      failing_funding_facts: [],
      kept_funding_fact_action_count: 0,
      kept_funding_fact_actions: [],
    }));
    const app = createApp({ listOpenPrepaidItems, prepaidBalanceEnabled: () => true }, ["payouts.reconcile"]);

    await app.request("/wallet/prepaid/attention?limit=20&held_offset=40&failing_offset=60&actions_offset=80");

    expect(listOpenPrepaidItems).toHaveBeenCalledWith({
      limit: 20,
      offset: 0,
      heldOffset: 40,
      failingOffset: 60,
      actionsOffset: 80,
    });
  });

  it("sets aside the kept fact an account is stuck on, for the operator who asked", async () => {
    const setAsideKeptFundingFact = vi.fn(async () => ({
      outcome: "set-aside" as const,
      event_id: "evt_failing_1",
      account_id: "acc_other",
      funding_id: "wfp_8",
    }));
    const app = createApp({ setAsideKeptFundingFact }, ["payouts.reconcile"]);

    const response = await app.request("/wallet/prepaid/kept-facts/evt_failing_1/set-aside", {
      method: "POST",
      body: JSON.stringify({ reason: "  Payments holds this funding for another amount.  " }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(setAsideKeptFundingFact).toHaveBeenCalledWith(
      "evt_failing_1",
      { reason: "Payments holds this funding for another amount." },
      context,
    );
    await expect(response.json()).resolves.toEqual({
      outcome: "set-aside",
      event_id: "evt_failing_1",
      account_id: "acc_other",
      funding_id: "wfp_8",
    });
  });

  it("returns a set-aside funding's kept facts to be applied again", async () => {
    const returnKeptFundingFacts = vi.fn(async () => ({ outcome: "returned" as const, returned_fact_count: 2 }));
    const app = createApp({ returnKeptFundingFacts }, ["payouts.reconcile"]);

    const response = await app.request("/wallet/prepaid/kept-facts/evt_failing_1/return", {
      method: "POST",
      body: JSON.stringify({ reason: "The amount was corrected." }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(returnKeptFundingFacts).toHaveBeenCalledWith(
      "evt_failing_1",
      { reason: "The amount was corrected." },
      context,
    );
    await expect(response.json()).resolves.toEqual({ outcome: "returned", returned_fact_count: 2 });
  });

  it.each([
    ["set-aside", "setAsideKeptFundingFact"],
    ["return", "returnKeptFundingFacts"],
  ])(
    "answers 409 when the fact is not in a state to %s, 404 when no such fact is kept, and keeps it from accounts that cannot reconcile",
    async (action, name) => {
      const service = vi.fn(
        async (): Promise<Record<string, string>> => ({ outcome: "refused", reason: "already-held" }),
      );
      const path = `/wallet/prepaid/kept-facts/evt_1/${action}`;
      const request = {
        method: "POST",
        body: JSON.stringify({ reason: "Asked by the account." }),
        headers: { "Content-Type": "application/json" },
      };

      const refused = await createApp({ [name]: service }, ["payouts.reconcile"]).request(path, request);
      expect(refused.status).toBe(409);
      await expect(refused.json()).resolves.toEqual({ outcome: "refused", reason: "already-held" });

      service.mockResolvedValueOnce({
        outcome: "refused",
        reason: "being-applied",
        retry_at: "2026-12-02T03:02:00.000Z",
      });
      const applying = await createApp({ [name]: service }, ["payouts.reconcile"]).request(path, request);
      expect(applying.status).toBe(409);
      await expect(applying.json()).resolves.toEqual({
        outcome: "refused",
        reason: "being-applied",
        retry_at: "2026-12-02T03:02:00.000Z",
      });

      service.mockResolvedValueOnce({ outcome: "refused", reason: "not-found" });
      const unknown = await createApp({ [name]: service }, ["payouts.reconcile"]).request(path, request);
      expect(unknown.status).toBe(404);
      await expect(unknown.json()).resolves.toEqual({ outcome: "refused", reason: "not-found" });

      service.mockClear();
      const forbidden = await createApp({ [name]: service }, ["payouts.view", "payouts.manage"]).request(path, request);
      expect(forbidden.status).toBe(403);
      expect((await createApp({ [name]: service }, null).request(path, request)).status).toBe(401);
      expect(service).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["set-aside", "setAsideKeptFundingFact"],
    ["return", "returnKeptFundingFacts"],
  ])("refuses to %s without a reason that can be kept, before anything is changed", async (action, name) => {
    const service = vi.fn();
    const app = createApp({ [name]: service }, ["payouts.reconcile"]);
    const path = `/wallet/prepaid/kept-facts/evt_1/${action}`;
    const json = { "Content-Type": "application/json" };

    for (const body of [
      undefined,
      "not json",
      JSON.stringify({}),
      JSON.stringify({ reason: "   " }),
      JSON.stringify({ reason: 7 }),
      JSON.stringify({ reason: "x".repeat(501) }),
    ]) {
      const response = await app.request(path, { method: "POST", body, headers: json });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: { code: "validation_failed" } });
    }
    expect(service).not.toHaveBeenCalled();

    service.mockResolvedValueOnce({ outcome: "refused", reason: "not-found" });
    await app.request(path, { method: "POST", body: JSON.stringify({ reason: "x".repeat(500) }), headers: json });
    expect(service).toHaveBeenCalledWith("evt_1", { reason: "x".repeat(500) }, context);
  });

  it("reads one account's Prepaid Balance for a reconciling operator", async () => {
    const detail = { accountId: "acc_seller", currencyCode: "usd", prepaidBalanceAmount: "10.00", lots: [] };
    const getPrepaidBalance = vi.fn(async () => detail);
    const app = createApp({ getPrepaidBalance }, ["payouts.reconcile"]);

    const response = await app.request("/wallet/prepaid/accounts/acc_seller");

    expect(response.status).toBe(200);
    expect(getPrepaidBalance).toHaveBeenCalledWith("acc_seller");
    await expect(response.json()).resolves.toEqual(detail);
  });

  it("refuses an account id that is not one before reading anything", async () => {
    const getPrepaidBalance = vi.fn();
    const app = createApp({ getPrepaidBalance }, ["payouts.reconcile"]);

    const response = await app.request("/wallet/prepaid/accounts/usr_someone");

    expect(response.status).toBe(400);
    expect(getPrepaidBalance).not.toHaveBeenCalled();
  });

  it.each(["/wallet/prepaid/attention", "/wallet/prepaid/accounts/acc_seller"])(
    "keeps %s from an account that can only view its own payouts",
    async (path) => {
      const listOpenPrepaidItems = vi.fn();
      const getPrepaidBalance = vi.fn();
      const services = { listOpenPrepaidItems, getPrepaidBalance, prepaidBalanceEnabled: () => true };

      expect((await createApp(services, ["payouts.view", "payouts.manage"]).request(path)).status).toBe(403);
      expect((await createApp(services, null).request(path)).status).toBe(401);
      expect(listOpenPrepaidItems).not.toHaveBeenCalled();
      expect(getPrepaidBalance).not.toHaveBeenCalled();
    },
  );
});
