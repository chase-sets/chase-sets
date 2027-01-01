import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { SettlementApiEnv } from "../../../api";
import {
  createMountedWalletFundingRefundAttentionPort,
  type WalletFundingRefundAttentionPort,
} from "./funding-refund-attention-port";
import { createWalletRoutes } from "./route";
import type { WalletServices } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_operator" as never,
  },
};

function createApp(
  services: unknown,
  permissions: readonly string[] | null,
  fundingRefunds?: WalletFundingRefundAttentionPort,
) {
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
  app.route("/", createWalletRoutes(services as WalletServices, fundingRefunds));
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
    const getWalletSpendable = vi.fn(async () => ({ spendableAmount: "15.00", waiting: null }));
    const response = await createApp({ getWallet, getWalletSpendable }, ["payouts.view"]).request("/wallet");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ...wallet, spendable_balance_amount: "15.00" });
    expect(getWallet).toHaveBeenCalledWith("acc_operator");
    expect(getWalletSpendable).toHaveBeenCalledWith(wallet);
  });

  it("says that nothing waits, which an answer without the list does not say", async () => {
    const getWalletSpendable = vi.fn(async () => ({ spendableAmount: "15.00", waiting: [] }));
    const response = await createApp({ getWallet: async () => wallet, getWalletSpendable }, ["payouts.view"]).request(
      "/wallet",
    );
    await expect(response.json()).resolves.toEqual({
      ...wallet,
      spendable_balance_amount: "15.00",
      prepaid_waiting_amount: "0.00",
      prepaid_waiting: [],
    });
  });

  it("says what of the added money still waits, and until when", async () => {
    const getWalletSpendable = vi.fn(async () => ({
      spendableAmount: "5.00",
      waiting: [
        { fundingId: "wfp_one", amount: "7.50", spendableAt: "2027-01-03T10:00:00.000Z" },
        { fundingId: "wfp_two", amount: "2.50", spendableAt: null },
      ],
    }));
    const response = await createApp({ getWallet: async () => wallet, getWalletSpendable }, ["payouts.view"]).request(
      "/wallet",
    );

    await expect(response.json()).resolves.toEqual({
      ...wallet,
      spendable_balance_amount: "5.00",
      prepaid_waiting_amount: "10.00",
      prepaid_waiting: [
        { funding_id: "wfp_one", amount: "7.50", available_at: "2027-01-03T10:00:00.000Z" },
        { funding_id: "wfp_two", amount: "2.50", available_at: null },
      ],
    });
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
      wallet_funding_refund_attention_status: "unbound",
      wallet_funding_refund_attention: null,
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

  const noPrepaidItems = () =>
    vi.fn(async () => ({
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
  const fundingPort = (members: Partial<WalletFundingRefundAttentionPort>): WalletFundingRefundAttentionPort => ({
    listAttention: vi.fn(),
    recheckRejectedRefund: vi.fn(),
    settleOutsideRefunds: vi.fn(),
    acknowledgeAttention: vi.fn(),
    refundSettlementHold: vi.fn(),
    ...members,
  });

  it("adds the Wallet Funding Refunds that wait for a person, with their counts", async () => {
    const acknowledgement = { by: "usr_operator", reason: "Taken to the processor", at: "2026-12-03T03:00:00.000Z" };
    const listAttention = vi.fn(async () => ({
      total: 3,
      recordedTotal: 2,
      acknowledgedTotal: 1,
      items: [
        {
          kind: "recorded" as const,
          fundingId: "wfp_1",
          accountId: "acc_seller",
          refundId: "wfr_1",
          reason: "refund_terminal_outcome_conflict",
          processorRefundReference: "re_1",
          status: "succeeded",
          operationStatus: "failure-awaiting-credit",
          at: "2026-12-02T03:00:00.000Z",
          attentionIndex: 4,
          acknowledgement,
          foreignRefunds: null,
          liveRefundTotal: null,
        },
        {
          kind: "waiting" as const,
          fundingId: "wfp_2",
          accountId: "acc_seller",
          refundId: "wfr_2",
          reason: "create-rejected-unknown-live-refund",
          processorRefundReference: null,
          status: "unknown",
          operationStatus: "unknown",
          at: "2026-12-02T02:00:00.000Z",
          attentionIndex: null,
          acknowledgement: null,
          foreignRefunds: [
            { processorRefundReference: "re_other", amount: "10.00", currencyCode: "usd", status: "succeeded" },
          ],
          liveRefundTotal: "10.00",
        },
      ],
    }));
    const app = createApp(
      { listOpenPrepaidItems: noPrepaidItems(), prepaidBalanceEnabled: () => true },
      ["payouts.reconcile"],
      fundingPort({ listAttention }),
    );

    const response = await app.request("/wallet/prepaid/attention?limit=1&offset=2&include_acknowledged=true");

    expect(response.status).toBe(200);
    expect(listAttention).toHaveBeenCalledWith({ limit: 1, offset: 2, includeAcknowledged: true });
    await expect(response.json()).resolves.toMatchObject({
      total: 0,
      wallet_funding_refund_attention_status: "ok",
      wallet_funding_refund_attention: {
        total: 3,
        recorded_count: 2,
        acknowledged_count: 1,
        count: 2,
        items: [
          {
            kind: "recorded",
            funding_id: "wfp_1",
            account_id: "acc_seller",
            refund_id: "wfr_1",
            reason: "refund_terminal_outcome_conflict",
            processor_refund_reference: "re_1",
            status: "succeeded",
            operation_status: "failure-awaiting-credit",
            at: "2026-12-02T03:00:00.000Z",
            attention_index: 4,
            acknowledgement,
            foreign_refunds: null,
            live_refund_total: null,
          },
          {
            kind: "waiting",
            refund_id: "wfr_2",
            attention_index: null,
            acknowledgement: null,
            foreign_refunds: [
              { processor_refund_reference: "re_other", amount: "10.00", currency_code: "usd", status: "succeeded" },
            ],
            live_refund_total: "10.00",
          },
        ],
      },
    });
    // Acknowledged matters are asked for only on request.
    await app.request("/wallet/prepaid/attention");
    expect(listAttention).toHaveBeenLastCalledWith({ limit: 50, offset: 0, includeAcknowledged: false });
  });

  it("still shows Settlement's own items when the Payments read fails, and says so", async () => {
    const listAttention = vi.fn(async () => {
      throw new Error("Payments read failed");
    });
    const app = createApp(
      { listOpenPrepaidItems: noPrepaidItems(), prepaidBalanceEnabled: () => true },
      ["payouts.reconcile"],
      fundingPort({ listAttention }),
    );

    const response = await app.request("/wallet/prepaid/attention");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      prepaid_balance_enabled: true,
      items: [],
      total: 0,
      wallet_funding_refund_attention_status: "unavailable",
      wallet_funding_refund_attention: null,
    });
  });

  describe("looking again at a held refused Wallet Funding Refund", () => {
    const fundingId = "wfp_01JZ0000000000000000000001";
    const refundId = "wfr_01JZ0000000000000000000002";
    const path = `/wallet/prepaid/funding-refunds/${fundingId}/${refundId}/recheck`;
    const post = (body: unknown) => ({
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
    const port = (recheckRejectedRefund: WalletFundingRefundAttentionPort["recheckRejectedRefund"]) =>
      fundingPort({ recheckRejectedRefund });

    it("passes the operator and their reason on and answers what the refund now is and what holds it", async () => {
      const note = { by: "usr_test", reason: "Asked by the account", at: "2026-12-03T03:00:00.000Z" };
      const recheck = vi.fn(async () => ({
        refundId,
        status: "unknown",
        exception: "create-rejected-unknown-live-refund",
        processorRefundReference: null,
        otherRefunds: {
          foreignRefunds: [
            { processorRefundReference: "re_other", amount: "10.00", currencyCode: "usd", status: "succeeded" },
          ],
          liveRefundTotal: "10.00",
          evidenceId: "req_list",
          at: "2026-12-03T03:00:00.000Z",
        },
        recheck: note,
      }));
      const app = createApp({}, ["payouts.reconcile"], port(recheck));

      // A list of refunds to set aside is not taken: it is not part of the request any more.
      const response = await app.request(
        path,
        post({ reason: " Asked by the account ", acknowledged_refund_references: ["re_other"], by: "usr_other" }),
      );

      expect(response.status).toBe(200);
      expect(recheck).toHaveBeenCalledWith(
        { fundingId, refundId, reason: "Asked by the account", by: "usr_test" },
        context,
      );
      await expect(response.json()).resolves.toEqual({
        refund_id: refundId,
        status: "unknown",
        exception: "create-rejected-unknown-live-refund",
        processor_refund_reference: null,
        foreign_refunds: [
          { processor_refund_reference: "re_other", amount: "10.00", currency_code: "usd", status: "succeeded" },
        ],
        live_refund_total: "10.00",
        recheck: note,
      });
    });

    it("takes no outcome from the operator and needs a reason", async () => {
      const recheck = vi.fn();
      const app = createApp({}, ["payouts.reconcile"], port(recheck));

      expect((await app.request(path, post({ acknowledged_refund_references: ["re_other"] }))).status).toBe(400);
      expect((await app.request(path, post({ reason: "  " }))).status).toBe(400);
      expect((await app.request(path, post({ reason: "r".repeat(501) }))).status).toBe(400);
      expect(
        (await app.request("/wallet/prepaid/funding-refunds/usr_someone/wfr_x/recheck", post({ reason: "r" }))).status,
      ).toBe(400);
      expect(recheck).not.toHaveBeenCalled();
    });

    it("answers a refund that is not held this way, is not there or moved on meanwhile, without a server fault", async () => {
      const refusal = (code: string) =>
        vi.fn(async () => {
          throw Object.assign(new Error(code), { code });
        });
      const body = post({ reason: "r" });

      const held = createApp({}, ["payouts.reconcile"], port(refusal("refund_recheck_not_applicable")));
      const heldResponse = await held.request(path, body);
      expect(heldResponse.status).toBe(409);
      await expect(heldResponse.json()).resolves.toEqual({ error: { code: "refund_recheck_not_applicable" } });
      const moved = createApp({}, ["payouts.reconcile"], port(refusal("refund_rejection_required")));
      const movedResponse = await moved.request(path, body);
      expect(movedResponse.status).toBe(409);
      await expect(movedResponse.json()).resolves.toEqual({ error: { code: "refund_rejection_required" } });
      const missing = createApp({}, ["payouts.reconcile"], port(refusal("refund_not_found")));
      expect((await missing.request(path, body)).status).toBe(404);
      expect((await createApp({}, ["payouts.reconcile"]).request(path, body)).status).toBe(503);
      // A fault that is not a refusal is not turned into an answer.
      const broken = createApp({}, ["payouts.reconcile"], port(refusal("connection_lost")));
      expect((await broken.request(path, body)).status).toBe(500);
    });

    it("is kept from accounts that can only view or manage their own payouts", async () => {
      const recheck = vi.fn();
      const body = post({ reason: "r" });

      expect((await createApp({}, ["payouts.view", "payouts.manage"], port(recheck)).request(path, body)).status).toBe(
        403,
      );
      expect((await createApp({}, null, port(recheck)).request(path, body)).status).toBe(401);
      expect(recheck).not.toHaveBeenCalled();
    });
  });

  describe("settling the outside refunds that hold a refused Wallet Funding Refund", () => {
    const fundingId = "wfp_01JZ0000000000000000000001";
    const refundId = "wfr_01JZ0000000000000000000002";
    const path = `/wallet/prepaid/funding-refunds/${fundingId}/${refundId}/settle-outside-refund`;
    const post = (body: unknown) => ({
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
    const port = (settleOutsideRefunds: WalletFundingRefundAttentionPort["settleOutsideRefunds"]) =>
      fundingPort({ settleOutsideRefunds });
    const request = { reason: "Refunded in the dashboard", processor_refund_references: ["re_outside"] };

    it("passes on what the operator named and answers what was settled, by whom and why", async () => {
      const settle = vi.fn(async () => ({
        outcome: "settled" as const,
        refund: {
          refundId,
          status: "released",
          outsideSettlement: {
            refunds: [{ processorRefundReference: "re_outside", amount: "30.00" }],
            by: "usr_test",
            reason: "Refunded in the dashboard",
            requestedAt: "2026-12-03T03:00:00.000Z",
            settledAt: "2026-12-03T03:00:01.000Z",
          },
        },
      }));
      const app = createApp({}, ["payouts.reconcile"], port(settle));

      const response = await app.request(
        path,
        post({
          reason: " Refunded in the dashboard ",
          processor_refund_references: [" re_outside "],
          unrelated_adjustment_ids: ["adj_1"],
          by: "usr_other",
        }),
      );

      expect(response.status).toBe(200);
      expect(settle).toHaveBeenCalledWith(
        {
          fundingId,
          refundId,
          processorRefundReferences: ["re_outside"],
          unrelatedAdjustmentIds: ["adj_1"],
          reason: "Refunded in the dashboard",
          by: "usr_test",
        },
        context,
      );
      await expect(response.json()).resolves.toEqual({
        refund_id: refundId,
        status: "released",
        outside_refunds: [{ processor_refund_reference: "re_outside", amount: "30.00" }],
        by: "usr_test",
        reason: "Refunded in the dashboard",
        requested_at: "2026-12-03T03:00:00.000Z",
        settled_at: "2026-12-03T03:00:01.000Z",
      });
    });

    it("shows what came off when another request settled the refund with other refunds", async () => {
      const settle = vi.fn(async () => ({
        outcome: "settled-otherwise" as const,
        refund: {
          refundId,
          status: "released",
          outsideSettlement: {
            refunds: [{ processorRefundReference: "re_first", amount: "30.00" }],
            by: "usr_first",
            reason: "First",
            requestedAt: "2026-12-03T03:00:00.000Z",
            settledAt: "2026-12-03T03:00:01.000Z",
          },
        },
      }));
      const response = await createApp({}, ["payouts.reconcile"], port(settle)).request(path, post(request));
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "refund_outside_settlement_already_settled" },
        outside_refunds: [{ processor_refund_reference: "re_first", amount: "30.00" }],
        by: "usr_first",
      });
    });

    it("needs a reason and the refunds by name, each once", async () => {
      const settle = vi.fn();
      const app = createApp({}, ["payouts.reconcile"], port(settle));
      for (const body of [
        { ...request, reason: " " },
        { ...request, reason: "r".repeat(501) },
        { reason: "r" },
        { ...request, processor_refund_references: [] },
        { ...request, processor_refund_references: "re_outside" },
        { ...request, processor_refund_references: ["re_outside", "re_outside"] },
        { ...request, processor_refund_references: ["re_outside", ""] },
        { ...request, processor_refund_references: [1] },
        { ...request, processor_refund_references: Array.from({ length: 51 }, (_, index) => `re_${index}`) },
        { ...request, unrelated_adjustment_ids: "adj_1" },
        null,
        [],
      ]) {
        expect((await app.request(path, post(body))).status).toBe(400);
      }
      expect(
        (await app.request("/wallet/prepaid/funding-refunds/usr_x/wfr_x/settle-outside-refund", post(request))).status,
      ).toBe(400);
      expect(settle).not.toHaveBeenCalled();
    });

    it("answers a refusal with its reason and the debits that need a look", async () => {
      const settle = vi.fn(async () => ({
        outcome: "refused" as const,
        reason: "adjustment-review-required",
        adjustments: [
          { adjustmentId: "adj_1", ledgerEntryId: "led_1", amount: "5.00", postedAt: "2026-12-02T00:00:00.000Z" },
        ],
      }));
      const response = await createApp({}, ["payouts.reconcile"], port(settle)).request(path, post(request));
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: { code: "outside_refund_adjustment_review_required" },
        adjustments: [
          { adjustment_id: "adj_1", ledger_entry_id: "led_1", amount: "5.00", posted_at: "2026-12-02T00:00:00.000Z" },
        ],
      });
    });

    it.each([
      ["refund_not_found", 404],
      ["refund_outside_settlement_list_differs", 409],
      ["refund_outside_settlement_not_held", 409],
      ["refund_outside_settlement_list_unavailable", 503],
      ["refund_outside_settlement_unconfirmed", 503],
      ["connection_lost", 500],
    ])("answers %s with %i", async (code, status) => {
      const settle = vi.fn(async () => {
        throw Object.assign(new Error(code), { code });
      });
      const response = await createApp({}, ["payouts.reconcile"], port(settle)).request(path, post(request));
      expect(response.status).toBe(status);
      if (status !== 500) await expect(response.json()).resolves.toEqual({ error: { code } });
    });

    it("is kept from accounts, and says so on a host without Payments", async () => {
      const settle = vi.fn();
      const body = post(request);
      expect((await createApp({}, ["payouts.view", "payouts.manage"], port(settle)).request(path, body)).status).toBe(
        403,
      );
      expect((await createApp({}, null, port(settle)).request(path, body)).status).toBe(401);
      expect((await createApp({}, ["payouts.reconcile"]).request(path, body)).status).toBe(503);
      expect(settle).not.toHaveBeenCalled();
    });
  });

  describe("acknowledging a recorded Wallet Funding Refund matter", () => {
    const fundingId = "wfp_01JZ0000000000000000000001";
    const path = `/wallet/prepaid/funding-refund-attention/${fundingId}/2/acknowledge`;
    const post = (body: unknown) => ({
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });

    it("records who took the matter on and why, and answers the acknowledgement on record", async () => {
      const acknowledgement = { by: "usr_first", reason: "First note", at: "2026-12-03T03:00:00.000Z" };
      const acknowledgeAttention = vi.fn(async () => ({
        fundingId,
        index: 2,
        reason: "refund_terminal_outcome_conflict",
        acknowledgement,
      }));
      const app = createApp({}, ["payouts.reconcile"], fundingPort({ acknowledgeAttention }));

      const response = await app.request(path, post({ reason: " Taken to the processor ", by: "usr_other" }));

      expect(response.status).toBe(200);
      expect(acknowledgeAttention).toHaveBeenCalledWith(
        { fundingId, index: 2, reason: "Taken to the processor", by: "usr_test" },
        context,
      );
      await expect(response.json()).resolves.toEqual({
        funding_id: fundingId,
        attention_index: 2,
        reason: "refund_terminal_outcome_conflict",
        acknowledgement,
      });
    });

    it("needs a reason, a place in the list and a matter that is there", async () => {
      const acknowledgeAttention = vi.fn(async () => {
        throw Object.assign(new Error("refund_attention_not_found"), { code: "refund_attention_not_found" });
      });
      const app = createApp({}, ["payouts.reconcile"], fundingPort({ acknowledgeAttention }));

      expect((await app.request(path, post({}))).status).toBe(400);
      expect(
        (
          await app.request(
            `/wallet/prepaid/funding-refund-attention/${fundingId}/-1/acknowledge`,
            post({ reason: "r" }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await app.request(
            `/wallet/prepaid/funding-refund-attention/${fundingId}/1.5/acknowledge`,
            post({ reason: "r" }),
          )
        ).status,
      ).toBe(400);
      expect(acknowledgeAttention).not.toHaveBeenCalled();
      expect((await app.request(path, post({ reason: "r" }))).status).toBe(404);
      expect((await createApp({}, ["payouts.reconcile"]).request(path, post({ reason: "r" }))).status).toBe(503);
    });

    it("is kept from accounts that can only view or manage their own payouts", async () => {
      const acknowledgeAttention = vi.fn();
      const port = fundingPort({ acknowledgeAttention });
      const body = post({ reason: "r" });

      expect((await createApp({}, ["payouts.view", "payouts.manage"], port).request(path, body)).status).toBe(403);
      expect((await createApp({}, null, port).request(path, body)).status).toBe(401);
      expect(acknowledgeAttention).not.toHaveBeenCalled();
    });
  });

  it("binds the refund attention port to the Payments services mounted on the host", async () => {
    const page = { total: 0, recordedTotal: 0, acknowledgedTotal: 0, items: [] };
    const listRefundAttention = vi.fn(async () => page);
    const recheckRejectedRefund = vi.fn(async () => ({
      refundId: "wfr_1",
      status: "unknown",
      processorRefundReference: null,
    }));
    const acknowledgeRefundAttention = vi.fn(async () => ({
      fundingId: "wfp_1",
      index: 0,
      reason: "refund_terminal_outcome_conflict",
      acknowledgement: { by: "usr_test", reason: "r", at: "2026-12-03T03:00:00.000Z" },
    }));
    const refundSettlementHold = vi.fn(async () => "contradicted" as const);
    const settleOutsideRefunds = vi.fn(async () => ({ outcome: "refused", reason: "unavailable", adjustments: [] }));
    let services: unknown;
    const port = createMountedWalletFundingRefundAttentionPort(() => services);

    await expect(port.listAttention({})).rejects.toThrow("Payments services are not composed on this host.");
    // A Payments module without every member is not bound: an older one cannot answer the hold question.
    services = { walletFunding: { listRefundAttention, recheckRejectedRefund } };
    await expect(port.refundSettlementHold("wfp_1", "wfr_1")).rejects.toThrow(
      "Payments services are not composed on this host.",
    );
    services = {
      walletFunding: {
        listRefundAttention,
        recheckRejectedRefund,
        settleOutsideRefunds,
        acknowledgeRefundAttention,
        refundSettlementHold,
      },
    };
    await expect(port.listAttention({ limit: 5 })).resolves.toEqual(page);
    expect(listRefundAttention).toHaveBeenCalledWith({ limit: 5 });
    const input = { fundingId: "wfp_1", refundId: "wfr_1", reason: "r", by: "usr_test" };
    await port.recheckRejectedRefund(input, context);
    expect(recheckRejectedRefund).toHaveBeenCalledWith(input, context);
    const settle = { ...input, processorRefundReferences: ["re_1"], unrelatedAdjustmentIds: [] };
    await port.settleOutsideRefunds(settle, context);
    expect(settleOutsideRefunds).toHaveBeenCalledWith(settle, context);
    const acknowledge = { fundingId: "wfp_1", index: 0, reason: "r", by: "usr_test" };
    await port.acknowledgeAttention(acknowledge, context);
    expect(acknowledgeRefundAttention).toHaveBeenCalledWith(acknowledge, context);
    await expect(port.refundSettlementHold("wfp_1", "wfr_1")).resolves.toBe("contradicted");
    expect(refundSettlementHold).toHaveBeenCalledWith("wfp_1", "wfr_1");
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
