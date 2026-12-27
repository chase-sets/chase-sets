import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { SettlementApiEnv } from "../../../api";
import {
  pagePrepaidFundingCandidates,
  type SettlementPrepaidFundingCandidates,
  type WalletPrepaidFundingLots,
} from "./prepaid-funding-candidates";
import { createSettlementPrepaidBalanceSwitch } from "./prepaid-balance-switch";
import { createWalletRoutes } from "./route";
import type { WalletServices } from "./runtime";

const ZERO = "0.00";
type Lot = WalletPrepaidFundingLots["detail"]["lots"][number];
const lot = (fundingId: string, patch: Partial<Lot> = {}): Lot => ({
  fundingId,
  capturedAt: "2026-12-01T00:00:00.000Z",
  requestedAmount: "10.00",
  feeAmount: "0.61",
  grossAmount: "10.61",
  spentAmount: ZERO,
  refundedAmount: ZERO,
  clawedBackAmount: ZERO,
  remainingAmount: "10.00",
  heldAmount: ZERO,
  reservedForRefundAmount: ZERO,
  spendableAmount: "10.00",
  refundableAmount: "10.00",
  ...patch,
});
const empty = { remainingAmount: ZERO, spendableAmount: ZERO, refundableAmount: ZERO };
const wallet = (lots: readonly Lot[], revision = 7): WalletPrepaidFundingLots => ({
  revision,
  refundableTotalAmount: "8.00",
  detail: {
    accountId: "acc_seller",
    currencyCode: "usd",
    prepaidBalanceAmount: "10.00",
    lots,
    refundReservations: [],
    disputes: [],
    refundExceptions: [],
  },
});

function app(
  read: () => WalletPrepaidFundingLots,
  permissions: readonly string[] | null = ["payouts.view"],
  shown: () => boolean = () => true,
) {
  const getPrepaidFundingLots = vi.fn(async (_accountId: string) => read());
  const isPrepaidFundingShown = vi.fn(async (_accountId: string, _fundingId: string) => shown());
  const hono = new Hono<SettlementApiEnv>();
  hono.use("*", async (c, next) => {
    c.set(
      "actor",
      permissions && {
        sessionId: "ses_test",
        tenantId: "tnt_test",
        userId: "usr_test",
        accountId: "acc_seller",
        membershipId: "mem_test",
        roleKey: "owner",
        permissions,
      },
    );
    await next();
  });
  hono.route("/", createWalletRoutes({ getPrepaidFundingLots, isPrepaidFundingShown } as unknown as WalletServices));
  return { request: (path: string) => hono.request(path), getPrepaidFundingLots, isPrepaidFundingShown };
}
const path = "/wallet/prepaid-funding-candidates";

describe("the read of an account's funded lots", () => {
  it("reaches every lot past one page, in funding ID order, with spent and refunded lots kept", async () => {
    const ids = Array.from({ length: 230 }, (_, index) => `wfp_${String(index).padStart(4, "0")}`);
    const lots = [...ids]
      .reverse()
      .map((id, index) => lot(id, index % 3 === 0 ? { ...empty, spentAmount: "10.00" } : {}));
    const { request, getPrepaidFundingLots } = app(() => wallet(lots));
    const seen: string[] = [];
    let next = path;
    for (let pages = 0; pages < 10; pages++) {
      const response = await request(next);
      expect(response.status).toBe(200);
      const page = (await response.json()) as SettlementPrepaidFundingCandidates;
      expect(page).toMatchObject({ revision: 7, total_lot_count: 230, refundable_total_amount: "8.00" });
      expect(page.items.length).toBeLessThanOrEqual(100);
      seen.push(...page.items.map((item) => item.funding_id));
      if (!page.next_cursor) break;
      next = `${path}?after=${page.next_cursor}&revision=${page.revision}`;
    }
    expect(seen).toEqual(ids);
    expect(getPrepaidFundingLots).toHaveBeenCalledTimes(3);
    expect(getPrepaidFundingLots).toHaveBeenCalledWith("acc_seller");
  });

  it("shows what each refund of a lot did and whether the lot can still be refunded", () => {
    const base = wallet([lot("wfp_1", { ...empty, refundedAmount: "10.00" }), lot("wfp_2")]);
    const reservation = {
      reservationId: "prr_wfp_1_wfr_1",
      fundingId: "wfp_1",
      refundId: "wfr_1",
      amount: "10.00",
      status: "committed" as const,
      reservedAt: "2026-12-02T00:00:00.000Z",
      settledAt: "2026-12-02T00:01:00.000Z",
    };
    const result = pagePrepaidFundingCandidates(
      { ...base, detail: { ...base.detail, refundReservations: [reservation] } },
      { limit: 100 },
    );
    expect(result).toMatchObject({
      outcome: "page",
      page: {
        next_cursor: null,
        items: [
          { funding_id: "wfp_1", refundable: false, refunds: [{ refund_id: "wfr_1", status: "committed" }] },
          { funding_id: "wfp_2", refundable: true, refundable_amount: "10.00", refunds: [] },
        ],
      },
    });
  });

  it("answers a conflict when the wallet changed between pages", async () => {
    let revision = 7;
    const { request } = app(() => wallet([lot("wfp_1"), lot("wfp_2")], revision));
    expect(await (await request(`${path}?limit=1`)).json()).toMatchObject({ next_cursor: "wfp_1" });
    revision = 8;
    const response = await request(`${path}?limit=1&after=wfp_1&revision=7`);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "prepaid_funding_candidates_changed" } });
  });

  it.each([
    ["another account's cursor", "after=wfp_other&revision=7"],
    ["a cursor without its revision", "after=wfp_1"],
    ["a revision without a cursor", "revision=7"],
    ["a revision that is not a version", "after=wfp_1&revision=x"],
    ["a page of nothing", "limit=0"],
    ["more than a page", "limit=101"],
  ])("refuses %s", async (_name, query) => {
    const response = await app(() => wallet([lot("wfp_1"), lot("wfp_2")])).request(`${path}?${query}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "prepaid_funding_candidates_invalid" } });
  });

  it("reads an account without lots as a complete empty list", async () => {
    const response = await app(() => wallet([], 0)).request(path);
    expect(await response.json()).toEqual({
      revision: 0,
      total_lot_count: 0,
      refundable_total_amount: "8.00",
      items: [],
      next_cursor: null,
    });
  });

  it("answers for one funding only once the wallet holds it and the balance shows it", async () => {
    let lots: Lot[] = [];
    let shown = false;
    const { request, isPrepaidFundingShown } = app(
      () => wallet(lots),
      undefined,
      () => shown,
    );
    expect((await request(`${path}/wfp_1`)).status).toBe(404);
    lots = [lot("wfp_1")];
    expect((await request(`${path}/wfp_1`)).status).toBe(404);
    shown = true;
    const response = await request(`${path}/wfp_1`);
    expect(isPrepaidFundingShown).toHaveBeenLastCalledWith("acc_seller", "wfp_1");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ funding_id: "wfp_1", requested_amount: "10.00" });
  });

  it.each([path, `${path}/wfp_1`])("keeps %s to people who may see the account's money", async (url) => {
    const other = app(() => wallet([lot("wfp_1")]), ["orders.view"]);
    expect((await other.request(url)).status).toBe(403);
    const anonymous = app(() => wallet([lot("wfp_1")]), null);
    expect((await anonymous.request(url)).status).toBe(401);
    expect(other.getPrepaidFundingLots).not.toHaveBeenCalled();
    expect(anonymous.getPrepaidFundingLots).not.toHaveBeenCalled();
  });
});

describe("Settlement's answer to Payments about holding added funds", () => {
  it("is yes only while the one setting is exactly true", () => {
    expect(createSettlementPrepaidBalanceSwitch({}).acceptsFunding()).toBe(false);
    expect(createSettlementPrepaidBalanceSwitch({ SETTLEMENT_PREPAID_BALANCE_ENABLED: "1" }).acceptsFunding()).toBe(
      false,
    );
    expect(createSettlementPrepaidBalanceSwitch({ SETTLEMENT_PREPAID_BALANCE_ENABLED: "true" }).acceptsFunding()).toBe(
      true,
    );
  });
});
