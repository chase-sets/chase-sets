import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AccountId, PaymentId } from "@chase-sets/primitives/typed-ids";
import { createSettlementCheckoutBalanceCreditResolver } from "./balance-credit-hold-port";
import { balanceCreditHoldId, createSettlementBalanceCreditResolver } from "./balance-credit-resolver";
import { createWalletRuntime } from "./runtime";

function fakeDb(availableBalanceAmount: string, activeHoldAmount = "0.00") {
  return {
    query: vi.fn(async (sql: string) => {
      if (typeof sql === "string" && sql.includes("FROM settlement_wallet_spend_holds")) {
        return { rows: [{ amount: activeHoldAmount }] };
      }
      return {
        rows: [
          {
            account_id: "acc_1",
            currency_code: "usd",
            pending_balance_amount: "0.00",
            available_balance_amount: availableBalanceAmount,
            total_credited_amount: availableBalanceAmount,
            total_debited_amount: "0.00",
            negative_balance_status: "in-good-standing",
            negative_balance_started_at: null,
            collections_escalated_at: null,
            opened_at: "2026-01-01T00:00:00.000Z",
            updated_at: "2026-01-01T00:00:00.000Z",
          },
        ],
      };
    }),
  } as unknown as PgQueryable;
}

function fakeDbWithAvailableBalance(availableBalanceAmount: string) {
  return fakeDb(availableBalanceAmount);
}

const acceptedTerms = {
  resolveTermsAcceptanceStatus: vi.fn(async () => ({ accepted: true, requiredVersion: "v2" })),
};

describe("createSettlementBalanceCreditResolver", () => {
  const input = {
    buyerAccountId: "acc_1" as AccountId,
    buyerUserId: "usr_1",
    currencyCode: "usd",
    requestedAmount: "20.00",
    orderTotalAmount: "50.00",
  };

  it("never asks for account-wide acceptance without a paying person", async () => {
    const terms = { resolveTermsAcceptanceStatus: vi.fn(async () => ({ accepted: true, requiredVersion: "v2" })) };
    const resolver = createSettlementBalanceCreditResolver(fakeDb("40.00"), { termsAcceptanceResolver: terms });
    expect(await resolver.resolveBalanceCredit({ ...input, buyerUserId: undefined })).toMatchObject({
      appliedAmount: "0.00",
      blockedReason: "wallet-terms-not-accepted",
    });
    expect(terms.resolveTermsAcceptanceStatus).not.toHaveBeenCalled();
  });
  it("fails closed when no terms acceptance resolver is wired at all", async () => {
    const resolver = createSettlementBalanceCreditResolver(fakeDbWithAvailableBalance("30.00"));

    const result = await resolver.resolveBalanceCredit(input);

    expect(result.appliedAmount).toBe("0.00");
    expect(result.remainingExternalAmount).toBe("50.00");
    expect(result.blockedReason).toBe("wallet-terms-not-accepted");
  });

  it("fails closed when the wired resolver reports Terms not accepted", async () => {
    const termsAcceptanceResolver = {
      resolveTermsAcceptanceStatus: vi.fn(async () => ({ accepted: false, requiredVersion: "v2" })),
    };
    const resolver = createSettlementBalanceCreditResolver(fakeDbWithAvailableBalance("30.00"), {
      termsAcceptanceResolver,
    });

    const result = await resolver.resolveBalanceCredit(input);

    expect(result.appliedAmount).toBe("0.00");
    expect(result.blockedReason).toBe("wallet-terms-not-accepted");
    expect(termsAcceptanceResolver.resolveTermsAcceptanceStatus).toHaveBeenCalledWith({
      userId: "usr_1",
      accountId: "acc_1",
    });
  });

  it("applies wallet balance through the checkout binding once the injected resolver reports Terms accepted", async () => {
    const termsAcceptanceResolver = {
      resolveTermsAcceptanceStatus: vi.fn(async () => ({ accepted: true, requiredVersion: "v2" })),
    };
    const connect = vi.fn(async () => {
      throw new Error("unexpected wallet write while resolving credit");
    });
    const resolver = createSettlementCheckoutBalanceCreditResolver(
      { ...fakeDbWithAvailableBalance("30.00"), connect },
      termsAcceptanceResolver,
      undefined,
    );

    const result = await resolver.resolveBalanceCredit(input);

    expect(result.appliedAmount).toBe("20.00");
    expect(result.remainingExternalAmount).toBe("30.00");
    expect(result.blockedReason).toBeNull();
    expect(termsAcceptanceResolver.resolveTermsAcceptanceStatus).toHaveBeenCalledWith({
      userId: "usr_1",
      accountId: input.buyerAccountId,
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it("never checks Terms acceptance when no balance would apply anyway", async () => {
    const termsAcceptanceResolver = {
      resolveTermsAcceptanceStatus: vi.fn(async () => ({ accepted: false, requiredVersion: "v2" })),
    };
    const resolver = createSettlementBalanceCreditResolver(fakeDbWithAvailableBalance("0.00"), {
      termsAcceptanceResolver,
    });

    const result = await resolver.resolveBalanceCredit(input);

    expect(result.appliedAmount).toBe("0.00");
    expect(result.blockedReason).toBeNull();
    expect(termsAcceptanceResolver.resolveTermsAcceptanceStatus).not.toHaveBeenCalled();
  });

  it("subtracts active spend holds from spendable availability", async () => {
    // $30 available but $20 already reserved by an in-flight checkout: only $10
    // remains spendable, so the resolved credit is capped to $10.
    const resolver = createSettlementBalanceCreditResolver(fakeDb("30.00", "20.00"), {
      termsAcceptanceResolver: acceptedTerms,
    });

    const result = await resolver.resolveBalanceCredit(input);

    expect(result.appliedAmount).toBe("10.00");
    expect(result.remainingExternalAmount).toBe("40.00");
    expect(result.blockedReason).toBeNull();
  });

  it("applies zero once holds have reserved the whole balance", async () => {
    const resolver = createSettlementBalanceCreditResolver(fakeDb("30.00", "30.00"), {
      termsAcceptanceResolver: acceptedTerms,
    });

    const result = await resolver.resolveBalanceCredit(input);

    expect(result.appliedAmount).toBe("0.00");
    expect(result.remainingExternalAmount).toBe("50.00");
  });

  it("applies nothing for an account whose available balance is below zero", async () => {
    const resolver = createSettlementBalanceCreditResolver(fakeDbWithAvailableBalance("-5.00"), {
      termsAcceptanceResolver: acceptedTerms,
    });

    await expect(resolver.resolveBalanceCredit(input)).resolves.toEqual({
      requestedAmount: "20.00",
      appliedAmount: "0.00",
      remainingExternalAmount: "50.00",
      blockedReason: null,
    });
  });

  describe("placeSpendHold", () => {
    const context = { tenantId: "tnt_test", audit: { performedByUserId: "usr_test", forAccountId: "acc_1" } } as never;
    const holdInput = {
      paymentId: "pay_1" as PaymentId,
      buyerAccountId: "acc_1" as AccountId,
      buyerUserId: "usr_1",
      currencyCode: "usd",
      requestedAmount: "20.00",
    };
    const retireSpendHold = vi.fn(async () => "retired" as const);
    const setSpendHoldExpiry = vi.fn(async () => {});

    it("delegates to the wallet port with the payment-derived hold id and returns the held amount", async () => {
      const placeSpendHold = vi.fn(async () => ({ accountId: "acc_1" as AccountId, holdId: "x", heldAmount: "20.00" }));
      const releaseSpendHold = vi.fn(async () => ({ accountId: "acc_1" as AccountId, holdId: "x", released: true }));
      const resolver = createSettlementBalanceCreditResolver(fakeDb("30.00"), {
        walletSpendHolds: { placeSpendHold, releaseSpendHold, retireSpendHold, setSpendHoldExpiry },
      });

      const result = await resolver.placeSpendHold(holdInput, context);

      expect(result.heldAmount).toBe("20.00");
      expect(placeSpendHold).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: "acc_1",
          holdId: balanceCreditHoldId("pay_1"),
          paymentId: "pay_1",
          amount: "20.00",
          currencyCode: "usd",
        }),
        context,
      );
      const placed = (
        placeSpendHold.mock.calls as unknown as [{ placedAt: string; expiresAt: string | null }][]
      )[0]![0];
      expect(placed.expiresAt).toBe(new Date(Date.parse(placed.placedAt) + 259_200_000).toISOString());
    });

    it("places a hold with no expiry when the Payment suspends expiry", async () => {
      const placeSpendHold = vi.fn(async () => ({ accountId: "acc_1" as AccountId, holdId: "x", heldAmount: "20.00" }));
      const releaseSpendHold = vi.fn(async () => ({ accountId: "acc_1" as AccountId, holdId: "x", released: true }));
      const resolver = createSettlementBalanceCreditResolver(fakeDb("30.00"), {
        walletSpendHolds: { placeSpendHold, releaseSpendHold, retireSpendHold, setSpendHoldExpiry },
      });

      await resolver.placeSpendHold({ ...holdInput, expiresAt: null }, context);

      expect(placeSpendHold).toHaveBeenCalledWith(expect.objectContaining({ expiresAt: null }), context);
    });

    it("returns the capped held amount when the port reserves less than requested", async () => {
      const placeSpendHold = vi.fn(async () => ({ accountId: "acc_1" as AccountId, holdId: "x", heldAmount: "5.00" }));
      const releaseSpendHold = vi.fn(async () => ({ accountId: "acc_1" as AccountId, holdId: "x", released: true }));
      const resolver = createSettlementBalanceCreditResolver(fakeDb("30.00"), {
        walletSpendHolds: { placeSpendHold, releaseSpendHold, retireSpendHold, setSpendHoldExpiry },
      });

      const result = await resolver.placeSpendHold(holdInput, context);

      expect(result.heldAmount).toBe("5.00");
    });

    it("is a no-op returning the requested amount when no wallet write port is wired", async () => {
      const resolver = createSettlementBalanceCreditResolver(fakeDb("30.00"));

      const result = await resolver.placeSpendHold(holdInput, context);

      expect(result.heldAmount).toBe("20.00");
    });
  });
});

describe("createSettlementBalanceCreditResolver with Prepaid Balance", () => {
  const input = {
    buyerAccountId: "acc_1" as AccountId,
    buyerUserId: "usr_1",
    currencyCode: "usd",
    requestedAmount: "20.00",
    orderTotalAmount: "50.00",
  };

  /** The wallet read model: balances as projected, and what active holds reserve in all and from available. */
  function prepaidDb(row: { prepaid: string; available: string; heldTotal?: string; heldAvailable?: string }) {
    return {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM settlement_wallet_spend_holds")) {
          const amount = sql.includes("prepaid_amount") ? (row.heldAvailable ?? "0.00") : (row.heldTotal ?? "0.00");
          return { rows: [{ amount }] };
        }
        return {
          rows: [
            {
              account_id: "acc_1",
              currency_code: "usd",
              pending_balance_amount: "0.00",
              available_balance_amount: row.available,
              prepaid_balance_amount: row.prepaid,
              total_credited_amount: row.available,
              total_debited_amount: "0.00",
              negative_balance_status: "in-good-standing",
              negative_balance_started_at: null,
              collections_escalated_at: null,
              opened_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      }),
    } as unknown as PgQueryable;
  }

  it("quotes added funds together with available balance", async () => {
    const resolver = createSettlementBalanceCreditResolver(prepaidDb({ prepaid: "15.00", available: "2.00" }), {
      termsAcceptanceResolver: acceptedTerms,
    });

    const result = await resolver.resolveBalanceCredit(input);

    expect(result.appliedAmount).toBe("17.00");
    expect(result.remainingExternalAmount).toBe("33.00");
    expect(result.blockedReason).toBeNull();
  });

  it("subtracts everything active holds reserve, from added funds and available balance alike", async () => {
    const resolver = createSettlementBalanceCreditResolver(
      prepaidDb({ prepaid: "15.00", available: "2.00", heldTotal: "16.00", heldAvailable: "1.00" }),
      { termsAcceptanceResolver: acceptedTerms },
    );

    expect((await resolver.resolveBalanceCredit(input)).appliedAmount).toBe("1.00");
  });

  it("quotes a wallet that holds added funds from the wallet's own state when it is wired", async () => {
    const { eventStore } = createInMemoryEventStore();
    const wallets = createWalletRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: { query: async () => ({ rows: [] }) } as never,
      prepaidBalanceEnabled: () => true,
      prepaidSpendWait: {
        spendableAt: async ({ fundings }) =>
          new Map(
            fundings.map((lot) => [
              lot.fundingId,
              lot.fundingId === "wfp_2" ? "9999-01-01T00:00:00.000Z" : lot.capturedAt,
            ]),
          ),
      },
    });
    const context = { tenantId: "tnt_test", audit: { performedByUserId: "usr_test", forAccountId: "acc_1" } } as never;
    await wallets.creditPrepaidFunding(
      {
        accountId: input.buyerAccountId,
        fundingId: "wfp_1",
        requestedAmount: "15.00",
        feeAmount: "0.74",
        grossAmount: "15.74",
        currencyCode: "usd",
        capturedAt: "2026-12-01T00:00:00.000Z",
      },
      context,
    );
    // A second $20 still waits before it can be spent, so it is not quoted.
    await wallets.creditPrepaidFunding(
      {
        accountId: input.buyerAccountId,
        fundingId: "wfp_2",
        requestedAmount: "20.00",
        feeAmount: "0.88",
        grossAmount: "20.88",
        currencyCode: "usd",
        capturedAt: "2026-12-02T00:00:00.000Z",
      },
      context,
    );
    // $10 of the $15 is set aside for a refund to the card. The read model's balance does not say so.
    await wallets.reservePrepaidRefund(
      { accountId: input.buyerAccountId, fundingId: "wfp_1", refundId: "wfr_1", amount: "10.00", currencyCode: "usd" },
      context,
    );
    const resolver = createSettlementBalanceCreditResolver(prepaidDb({ prepaid: "35.00", available: "0.00" }), {
      termsAcceptanceResolver: acceptedTerms,
      getSpendableBalance: wallets.getSpendableBalance,
    });

    const result = await resolver.resolveBalanceCredit(input);

    expect(result.appliedAmount).toBe("5.00");
    expect(result.remainingExternalAmount).toBe("45.00");
  });

  it("asks the wallet nothing for a purchase that uses none of it", async () => {
    const db = { query: vi.fn(async () => Promise.reject(new Error("wallet unavailable"))) } as unknown as PgQueryable;
    const getSpendableBalance = vi.fn(async () => Promise.reject(new Error("policy unavailable")));
    const resolver = createSettlementBalanceCreditResolver(db, {
      termsAcceptanceResolver: acceptedTerms,
      getSpendableBalance,
    });
    expect(await resolver.resolveBalanceCredit({ ...input, requestedAmount: "0.00" })).toEqual({
      requestedAmount: "0.00",
      appliedAmount: "0.00",
      remainingExternalAmount: "50.00",
      blockedReason: null,
    });
    expect(getSpendableBalance).not.toHaveBeenCalled();
  });

  it("keeps quoting a wallet without added funds from the read model", async () => {
    const getSpendableBalance = vi.fn();
    const resolver = createSettlementBalanceCreditResolver(prepaidDb({ prepaid: "0.00", available: "30.00" }), {
      termsAcceptanceResolver: acceptedTerms,
      getSpendableBalance,
    });

    expect((await resolver.resolveBalanceCredit(input)).appliedAmount).toBe("20.00");
    expect(getSpendableBalance).not.toHaveBeenCalled();
  });
});
