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
      kept_at: "2026-12-02T03:00:00.000Z",
    };
    const listOpenPrepaidItems = vi.fn(async () => ({
      items: [item],
      total: 4,
      kept_funding_fact_count: 2,
      held_funding_fact_count: 1,
      held_funding_facts: [heldFact],
      failing_funding_fact_count: 1,
      failing_funding_facts: [failingFact],
    }));
    const app = createApp({ listOpenPrepaidItems, prepaidBalanceEnabled: () => false }, ["payouts.reconcile"]);

    const response = await app.request("/wallet/prepaid/attention?limit=1&offset=3");

    expect(response.status).toBe(200);
    expect(listOpenPrepaidItems).toHaveBeenCalledWith({ limit: 1, offset: 3 });
    await expect(response.json()).resolves.toEqual({
      prepaid_balance_enabled: false,
      kept_funding_fact_count: 2,
      held_funding_fact_count: 1,
      held_funding_facts: [heldFact],
      failing_funding_fact_count: 1,
      failing_funding_facts: [failingFact],
      items: [item],
      total: 4,
      count: 1,
      wallet_funding_refund_attention_status: "unbound",
      wallet_funding_refund_attention: null,
    });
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
    }));
  const fundingPort = (members: Partial<WalletFundingRefundAttentionPort>): WalletFundingRefundAttentionPort => ({
    listAttention: vi.fn(),
    recheckRejectedRefund: vi.fn(),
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
    let services: unknown;
    const port = createMountedWalletFundingRefundAttentionPort(() => services);

    await expect(port.listAttention({})).rejects.toThrow("Payments services are not composed on this host.");
    // A Payments module without every member is not bound: an older one cannot answer the hold question.
    services = { walletFunding: { listRefundAttention, recheckRejectedRefund } };
    await expect(port.refundSettlementHold("wfp_1", "wfr_1")).rejects.toThrow(
      "Payments services are not composed on this host.",
    );
    services = {
      walletFunding: { listRefundAttention, recheckRejectedRefund, acknowledgeRefundAttention, refundSettlementHold },
    };
    await expect(port.listAttention({ limit: 5 })).resolves.toEqual(page);
    expect(listRefundAttention).toHaveBeenCalledWith({ limit: 5 });
    const input = { fundingId: "wfp_1", refundId: "wfr_1", reason: "r", by: "usr_test" };
    await port.recheckRejectedRefund(input, context);
    expect(recheckRejectedRefund).toHaveBeenCalledWith(input, context);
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
