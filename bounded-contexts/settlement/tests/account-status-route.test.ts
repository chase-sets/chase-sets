import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { buildSettlementApi, type SettlementApiEnv } from "../api";
import type { SettlementServices } from "../support/runtime-support/services";

/** A wallet without added funds: a purchase can use its available balance, as before. */
const getWalletSpendable = async (wallet: { available_balance_amount: string }) => ({
  spendableAmount: wallet.available_balance_amount,
  waiting: null,
});

describe("account status route", () => {
  it.each([
    { amount: "0.00", payable: false },
    { amount: "-5.00", payable: false },
    { amount: "0.01", payable: true },
  ])("gates payout availability on exact signed balance comparison: $amount", async ({ amount, payable }) => {
    const getWallet = vi.fn(async () => ({
      currency_code: "usd",
      pending_balance_amount: "0.00",
      available_balance_amount: amount,
    }));
    const getPayoutReadiness = vi.fn(async () => ({
      status: "ready",
      missing_requirements: [],
      advisory_requirements: [],
      onboarding_status: "complete",
      transfer_capability_status: "active",
      payout_capability_status: "active",
      payout_destination_status: "ready",
      updated_at: new Date().toISOString(),
    }));
    const services = {
      wallets: { getWallet, getWalletSpendable },
      payoutReadiness: { getPayoutReadiness },
    } as unknown as SettlementServices;
    const app = new Hono<SettlementApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "session-1",
        tenantId: "tenant-1",
        userId: "user-1",
        accountId: "acct-1",
        membershipId: "membership-1",
        roleKey: "account-owner",
        permissions: ["payouts.view", "payouts.request"],
      });
      await next();
    });
    app.route("/", buildSettlementApi(services));

    const response = await app.request("/account-status");
    expect(response.status).toBe(200);
    const result = await response.json();
    const restrictions = payable ? [] : ["no-available-wallet-balance"];
    expect(result.wallet.can_use_balance_credit).toBe(payable);
    expect(result.payouts.can_request).toBe(payable);
    expect(result.restrictions).toEqual(restrictions);
    expect(result.payouts.unavailable_reasons).toEqual(restrictions);
    expect(result.payouts.unavailable_reason_details.map((reason: { code: string }) => reason.code)).toEqual(
      restrictions,
    );
    expect(result.next_actions).toEqual(payable ? ["request-payout"] : []);
    expect(getWallet).toHaveBeenCalledWith("acct-1");
    expect(getPayoutReadiness).toHaveBeenCalledWith("acct-1");
  });

  it.each([
    { name: "added funds only", prepaid: "25.00", available: "0.00", spendable: "25.00", payable: false },
    { name: "added funds and money owed", prepaid: "5.00", available: "-5.00", spendable: "0.00", payable: false },
    { name: "added funds above money owed", prepaid: "5.01", available: "-5.00", spendable: "0.01", payable: false },
    {
      name: "added funds all held for a checkout",
      prepaid: "25.00",
      available: "0.00",
      spendable: "0.00",
      payable: false,
    },
    { name: "added funds and earnings", prepaid: "25.00", available: "0.01", spendable: "25.01", payable: true },
    { name: "no prepaid column yet", prepaid: undefined, available: "0.01", spendable: "0.01", payable: true },
  ])(
    "shows added funds beside available balance and never as payable: $name",
    async ({ prepaid, available, spendable, payable }) => {
      const services = {
        wallets: {
          getWallet: vi.fn(async () => ({
            currency_code: "usd",
            pending_balance_amount: "0.00",
            available_balance_amount: available,
            ...(prepaid === undefined ? {} : { prepaid_balance_amount: prepaid }),
          })),
          // What a purchase can use is the wallet's own answer; the route never adds balances up.
          getWalletSpendable: vi.fn(async () => ({ spendableAmount: spendable, waiting: [] })),
        },
        payoutReadiness: {
          getPayoutReadiness: vi.fn(async () => ({
            status: "ready",
            missing_requirements: [],
            advisory_requirements: [],
            onboarding_status: "complete",
            transfer_capability_status: "active",
            payout_capability_status: "active",
            payout_destination_status: "ready",
            updated_at: new Date().toISOString(),
          })),
        },
      } as unknown as SettlementServices;
      const app = new Hono<SettlementApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "session-1",
          tenantId: "tenant-1",
          userId: "user-1",
          accountId: "acct-1",
          membershipId: "membership-1",
          roleKey: "account-owner",
          permissions: ["payouts.view", "payouts.request"],
        });
        await next();
      });
      app.route("/", buildSettlementApi(services));

      const result = await (await app.request("/account-status")).json();
      expect(result.wallet.prepaid_balance_amount).toBe(prepaid ?? "0.00");
      expect(result.wallet.available_balance_amount).toBe(available);
      expect(result.wallet.spendable_balance_amount).toBe(spendable);
      expect(result.wallet.can_use_balance_credit).toBe(spendable !== "0.00");
      // Added funds never make a payout requestable.
      expect(result.payouts.can_request).toBe(payable);
      expect(result.payouts.unavailable_reasons).toEqual(payable ? [] : ["no-available-wallet-balance"]);
    },
  );

  it("uses the account-status 24-hour freshness rule without changing page predicates", async () => {
    const app = new Hono<SettlementApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "session-1",
        tenantId: "tenant-1",
        userId: "user-1",
        accountId: "acct-1",
        membershipId: "membership-1",
        roleKey: "account-owner",
        permissions: ["payouts.view", "payouts.request"],
      });
      await next();
    });
    app.route(
      "/",
      buildSettlementApi({
        wallets: {
          getWallet: vi.fn(async () => ({
            currency_code: "usd",
            pending_balance_amount: "0.00",
            available_balance_amount: "1.00",
          })),
          getWalletSpendable,
        },
        payoutReadiness: {
          getPayoutReadiness: vi.fn(async () => ({
            status: "ready",
            provider_reference: "provider",
            missing_requirements: [],
            advisory_requirements: [],
            updated_at: "2026-01-01T00:00:00.000Z",
          })),
        },
      } as unknown as SettlementServices),
    );

    const result = await (await app.request("/account-status")).json();
    expect(result.payouts.unavailable_reasons).toContain("payout-setup-refresh-required");
    expect(result.payouts.can_request).toBe(false);
  });

  it("does not add refresh-required to a not-ready account with stale readiness", async () => {
    const app = new Hono<SettlementApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "session-1",
        tenantId: "tenant-1",
        userId: "user-1",
        accountId: "acct-1",
        membershipId: "membership-1",
        roleKey: "account-owner",
        permissions: ["payouts.view", "payouts.request"],
      });
      await next();
    });
    app.route(
      "/",
      buildSettlementApi({
        wallets: {
          getWallet: vi.fn(async () => ({
            currency_code: "usd",
            pending_balance_amount: "0.00",
            available_balance_amount: "1.00",
          })),
          getWalletSpendable,
        },
        payoutReadiness: {
          getPayoutReadiness: vi.fn(async () => ({
            status: "pending",
            provider_reference: null,
            missing_requirements: ["bank_account"],
            advisory_requirements: [],
            updated_at: "2026-01-01T00:00:00.000Z",
          })),
        },
      } as unknown as SettlementServices),
    );

    const result = await (await app.request("/account-status")).json();
    expect(result.payouts.unavailable_reasons).toEqual(["payout-setup-incomplete", "provider-requirements-open"]);
    expect(result.payouts.unavailable_reasons).not.toContain("payout-setup-refresh-required");
  });

  it("does not advertise request-payout to a read-only actor", async () => {
    const app = new Hono<SettlementApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "session-1",
        tenantId: "tenant-1",
        userId: "user-1",
        accountId: "acct-1",
        membershipId: "membership-1",
        roleKey: "account-owner",
        permissions: ["payouts.view"],
      });
      await next();
    });
    app.route(
      "/",
      buildSettlementApi({
        wallets: {
          getWallet: vi.fn(async () => ({
            currency_code: "usd",
            pending_balance_amount: "0.00",
            available_balance_amount: "1.00",
          })),
          getWalletSpendable,
        },
        payoutReadiness: {
          getPayoutReadiness: vi.fn(async () => ({
            status: "ready",
            provider_reference: "provider",
            missing_requirements: [],
            advisory_requirements: [],
            updated_at: new Date().toISOString(),
          })),
        },
      } as unknown as SettlementServices),
    );

    const result = await (await app.request("/account-status")).json();
    expect(result.payouts.can_request).toBe(false);
    expect(result.next_actions).not.toContain("request-payout");
  });
});
