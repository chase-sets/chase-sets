import { describe, expect, it } from "vitest";
import {
  decideWallet,
  evolveWallet,
  initialWalletState,
  walletSpendableBalanceAmount,
  type WalletState,
} from "./domain";

function applyCommands(commands: readonly Parameters<typeof decideWallet>[1][]) {
  return commands.reduce(
    (state, command) => decideWallet(state, command).reduce(evolveWallet, state),
    initialWalletState,
  );
}

describe("seller capture credit legacy evidence", () => {
  const command = {
    type: "CreditSellerCapture" as const,
    kind: "sale" as const,
    amount: "20.00",
    currencyCode: "usd" as const,
    paymentId: "pay_1" as never,
    orderId: "ord_1" as never,
    postedAt: "2026-05-01T00:00:00.000Z",
  };
  const opened = applyCommands([
    { type: "OpenWallet", accountId: "acc_seller" as never, currencyCode: "usd", openedAt: command.postedAt },
  ]);
  const complete = decideWallet(opened, command).reduce(evolveWallet, opened);
  it.each([
    ["wrong stored currency", { ...complete, entries: [{ ...complete.entries[0]!, currencyCode: "eur" as never }] }],
    ["duplicate base identity", { ...complete, entries: [...complete.entries, ...complete.entries] }],
    [
      "released base cannot stand in for an offset",
      {
        ...complete,
        entries: [
          { ...complete.entries[0]!, amount: "15.00", fundsStatus: "available", availableAt: command.postedAt },
          { ...complete.entries[0]!, ledgerEntryId: "led_sale_pay_1_ord_1_pending" as never, amount: "5.00" },
        ],
      },
    ],
  ] satisfies readonly [string, WalletState][])("refuses %s", (_name, state) => {
    expect(() => decideWallet(state, command)).toThrow("operator review required");
  });
});

/** Wallet opened with `available` of balance credit ready to spend. */
function walletWithAvailableCredit(availableAmount: string) {
  return applyCommands([
    { type: "OpenWallet", accountId: "acc_buyer" as never, currencyCode: "usd", openedAt: "2026-04-02T00:00:00.000Z" },
    {
      type: "PostLedgerEntry",
      ledgerEntryId: "led_credit" as never,
      kind: "adjustment",
      direction: "credit",
      amount: availableAmount,
      currencyCode: "usd",
      fundsStatus: "available",
      postedAt: "2026-04-02T00:01:00.000Z",
    },
  ]);
}

describe("settlement wallet domain", () => {
  it("opens a wallet, posts a pending credit, and releases it to available balance", () => {
    const openedState = decideWallet(initialWalletState, {
      type: "OpenWallet",
      accountId: "acc_seller" as never,
      currencyCode: "usd",
      openedAt: "2026-04-02T00:00:00.000Z",
    }).reduce(evolveWallet, initialWalletState);

    const pendingState = decideWallet(openedState, {
      type: "PostLedgerEntry",
      ledgerEntryId: "led_1" as never,
      kind: "sale",
      direction: "credit",
      amount: "18.50",
      currencyCode: "usd",
      fundsStatus: "pending",
      paymentId: "pay_1" as never,
      postedAt: "2026-04-02T00:01:00.000Z",
    }).reduce(evolveWallet, openedState);

    const availableState = decideWallet(pendingState, {
      type: "MarkLedgerEntryAvailable",
      ledgerEntryId: "led_1" as never,
      availableAt: "2026-04-03T00:00:00.000Z",
    }).reduce(evolveWallet, pendingState);

    expect(availableState.pendingBalanceAmount).toBe("0.00");
    expect(availableState.availableBalanceAmount).toBe("18.50");
    expect(availableState.entries[0]?.fundsStatus).toBe("available");
  });

  it("supports available debits for payouts", () => {
    const creditedState = [
      {
        type: "OpenWallet" as const,
        accountId: "acc_seller" as never,
        currencyCode: "usd" as const,
        openedAt: "2026-04-02T00:00:00.000Z",
      },
      {
        type: "PostLedgerEntry" as const,
        ledgerEntryId: "led_credit" as never,
        kind: "sale" as const,
        direction: "credit" as const,
        amount: "25.00",
        currencyCode: "usd" as const,
        fundsStatus: "available" as const,
        postedAt: "2026-04-02T00:01:00.000Z",
      },
    ].reduce((state, command) => decideWallet(state, command).reduce(evolveWallet, state), initialWalletState);

    const debitedState = decideWallet(creditedState, {
      type: "PostLedgerEntry",
      ledgerEntryId: "led_payout" as never,
      kind: "payout",
      direction: "debit",
      amount: "10.00",
      currencyCode: "usd",
      fundsStatus: "available",
      payoutId: "pyo_1" as never,
      postedAt: "2026-04-02T00:02:00.000Z",
    }).reduce(evolveWallet, creditedState);

    expect(debitedState.availableBalanceAmount).toBe("15.00");
    expect(debitedState.totalDebitedAmount).toBe("10.00");
  });

  it("rejects available debits that exceed the available balance", () => {
    const creditedState = [
      {
        type: "OpenWallet" as const,
        accountId: "acc_seller" as never,
        currencyCode: "usd" as const,
        openedAt: "2026-04-02T00:00:00.000Z",
      },
      {
        type: "PostLedgerEntry" as const,
        ledgerEntryId: "led_credit" as never,
        kind: "sale" as const,
        direction: "credit" as const,
        amount: "10.00",
        currencyCode: "usd" as const,
        fundsStatus: "available" as const,
        postedAt: "2026-04-02T00:01:00.000Z",
      },
    ].reduce((state, command) => decideWallet(state, command).reduce(evolveWallet, state), initialWalletState);

    expect(() =>
      decideWallet(creditedState, {
        type: "PostLedgerEntry",
        ledgerEntryId: "led_payout" as never,
        kind: "payout",
        direction: "debit",
        amount: "12.00",
        currencyCode: "usd",
        fundsStatus: "available",
        payoutId: "pyo_1" as never,
        postedAt: "2026-04-02T00:02:00.000Z",
      }),
    ).toThrow("Available balance is too low for this ledger entry.");
  });

  it("allows explicit chargeback recovery debits to create a negative balance", () => {
    const openedState = decideWallet(initialWalletState, {
      type: "OpenWallet",
      accountId: "acc_seller" as never,
      currencyCode: "usd",
      openedAt: "2026-04-02T00:00:00.000Z",
    }).reduce(evolveWallet, initialWalletState);

    const debitedState = decideWallet(openedState, {
      type: "PostLedgerEntry",
      ledgerEntryId: "led_chargeback_dp_123_ord_1" as never,
      kind: "adjustment",
      direction: "debit",
      amount: "12.00",
      currencyCode: "usd",
      fundsStatus: "available",
      paymentId: "pay_1" as never,
      postedAt: "2026-04-02T00:02:00.000Z",
      allowNegativeBalance: true,
    }).reduce(evolveWallet, openedState);

    expect(debitedState.availableBalanceAmount).toBe("-12.00");
    expect(debitedState.totalDebitedAmount).toBe("12.00");
    expect(debitedState.negativeBalanceStatus).toBe("negative");
    expect(debitedState.negativeBalanceStartedAt).toBe("2026-04-02T00:02:00.000Z");
  });

  it("emits lifecycle events for negative transition, collections, and recovery", () => {
    const negativeState = applyCommands([
      {
        type: "OpenWallet",
        accountId: "acc_seller" as never,
        currencyCode: "usd",
        openedAt: "2026-04-02T00:00:00.000Z",
      },
      {
        type: "PostLedgerEntry",
        ledgerEntryId: "led_chargeback" as never,
        kind: "adjustment",
        direction: "debit",
        amount: "125.00",
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: "2026-04-02T00:02:00.000Z",
        allowNegativeBalance: true,
      },
    ]);

    const collectionsEvents = decideWallet(negativeState, {
      type: "EvaluateNegativeBalanceCollections",
      collectionsThresholdAmount: "100.00",
      collectionsGracePeriodDays: 14,
      evaluatedAt: "2026-04-16T00:02:00.000Z",
    });
    const collectionsState = collectionsEvents.reduce(evolveWallet, negativeState);

    expect(collectionsEvents).toEqual([
      {
        type: "settlement.wallet.negative-balance-collections-opened",
        data: {
          accountId: "acc_seller",
          balanceAmount: "-125.00",
          negativeSince: "2026-04-02T00:02:00.000Z",
          thresholdAmount: "100.00",
          gracePeriodDays: 14,
          openedAt: "2026-04-16T00:02:00.000Z",
        },
      },
    ]);
    expect(collectionsState.negativeBalanceStatus).toBe("collections");

    const recoveryEvents = decideWallet(collectionsState, {
      type: "PostLedgerEntry",
      ledgerEntryId: "led_repayment" as never,
      kind: "adjustment",
      direction: "credit",
      amount: "125.00",
      currencyCode: "usd",
      fundsStatus: "available",
      postedAt: "2026-04-16T00:05:00.000Z",
    });
    const recoveredState = recoveryEvents.reduce(evolveWallet, collectionsState);

    expect(recoveryEvents.map((event) => event.type)).toEqual([
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.negative-balance-recovered",
    ]);
    expect(recoveredState.availableBalanceAmount).toBe("0.00");
    expect(recoveredState.negativeBalanceStatus).toBe("in-good-standing");
    expect(recoveredState.negativeBalanceStartedAt).toBeNull();
    expect(recoveredState.collectionsEscalatedAt).toBeNull();
  });

  it("does not escalate collections before the configured threshold and grace period", () => {
    const negativeState = applyCommands([
      {
        type: "OpenWallet",
        accountId: "acc_seller" as never,
        currencyCode: "usd",
        openedAt: "2026-04-02T00:00:00.000Z",
      },
      {
        type: "PostLedgerEntry",
        ledgerEntryId: "led_chargeback" as never,
        kind: "adjustment",
        direction: "debit",
        amount: "99.99",
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: "2026-04-02T00:02:00.000Z",
        allowNegativeBalance: true,
      },
    ]);

    expect(
      decideWallet(negativeState, {
        type: "EvaluateNegativeBalanceCollections",
        collectionsThresholdAmount: "100.00",
        collectionsGracePeriodDays: 14,
        evaluatedAt: "2026-04-30T00:02:00.000Z",
      }),
    ).toEqual([]);

    const deeperNegativeState = decideWallet(negativeState, {
      type: "PostLedgerEntry",
      ledgerEntryId: "led_chargeback_2" as never,
      kind: "adjustment",
      direction: "debit",
      amount: "0.01",
      currencyCode: "usd",
      fundsStatus: "available",
      postedAt: "2026-04-03T00:02:00.000Z",
      allowNegativeBalance: true,
    }).reduce(evolveWallet, negativeState);

    expect(
      decideWallet(deeperNegativeState, {
        type: "EvaluateNegativeBalanceCollections",
        collectionsThresholdAmount: "100.00",
        collectionsGracePeriodDays: 14,
        evaluatedAt: "2026-04-15T00:02:00.000Z",
      }),
    ).toEqual([]);
  });

  it("rejects duplicate ledger entry ids", () => {
    const state = [
      {
        type: "OpenWallet" as const,
        accountId: "acc_seller" as never,
        currencyCode: "usd" as const,
        openedAt: "2026-04-02T00:00:00.000Z",
      },
      {
        type: "PostLedgerEntry" as const,
        ledgerEntryId: "led_1" as never,
        kind: "sale" as const,
        direction: "credit" as const,
        amount: "10.00",
        currencyCode: "usd" as const,
        fundsStatus: "available" as const,
        postedAt: "2026-04-02T00:01:00.000Z",
      },
    ].reduce(
      (currentState, command) => decideWallet(currentState, command).reduce(evolveWallet, currentState),
      initialWalletState,
    );

    expect(() =>
      decideWallet(state, {
        type: "PostLedgerEntry",
        ledgerEntryId: "led_1" as never,
        kind: "adjustment",
        direction: "credit",
        amount: "1.00",
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: "2026-04-02T00:02:00.000Z",
      }),
    ).toThrow("Ledger entry has already been posted.");
  });

  describe("buyer-spend holds", () => {
    const place = {
      type: "PlaceSpendHold",
      holdId: "hold_balance_credit_pay_1",
      paymentId: "pay_1" as never,
      amount: "20.00",
      currencyCode: "usd",
      placedAt: "2026-04-02T00:02:00.000Z",
      expiresAt: null,
    } as const;
    const retire = {
      type: "RetireSpendHold",
      accountId: "acc_buyer" as never,
      holdId: place.holdId,
      paymentId: place.paymentId,
      reason: "payment-cancelled",
      retiredAt: "2026-04-02T00:03:00.000Z",
    } as const;
    const setExpiry = { type: "SetSpendHoldExpiry", holdId: place.holdId, setAt: retire.retiredAt } as const;

    it.each([false, true])("fences the same hold id on replay (placement first: %s)", (placementFirst) => {
      const opened = walletWithAvailableCredit("50.00");
      const placement = placementFirst ? decideWallet(opened, place) : [];
      const cleanup = decideWallet(placement.reduce(evolveWallet, opened), retire);
      expect(cleanup.map((event) => event.type)).toEqual([
        placementFirst ? "settlement.wallet.spend-hold-released" : "settlement.wallet.spend-hold-retired.v1",
      ]);
      const replayed = [...placement, ...cleanup].reduce(evolveWallet, opened);
      expect(replayed.heldBalanceAmount).toBe("0.00");
      expect(replayed.spendHolds).toMatchObject([{ holdId: place.holdId, status: "released" }]);
      expect(decideWallet(replayed, place)).toEqual([]);
      expect(decideWallet(replayed, retire)).toEqual([]);
      expect(decideWallet(replayed, setExpiry)).toEqual([]);
      expect(
        decideWallet(replayed, { ...place, holdId: "hold_balance_credit_pay_2", paymentId: "pay_2" as never }),
      ).toMatchObject([{ type: "settlement.wallet.spend-hold-placed", data: { amount: "20.00" } }]);
    });

    it("refuses to retire a different Payment's id or an unopened wallet", () => {
      const opened = walletWithAvailableCredit("50.00");
      expect(() => decideWallet(opened, { ...retire, holdId: "hold_balance_credit_pay_2" })).toThrow(
        "Spend hold id must belong to the Payment.",
      );
      expect(() => decideWallet(initialWalletState, retire)).toThrow("Wallet must be opened first.");
    });

    it("leaves a legacy zero placement and ordinary unknown release eventless", () => {
      const opened = walletWithAvailableCredit("50.00");
      expect(decideWallet(opened, { ...place, amount: "0.00" })).toEqual([]);
      expect(
        decideWallet(opened, {
          type: "ReleaseSpendHold",
          holdId: place.holdId,
          reason: "payment-cancelled",
          releasedAt: retire.retiredAt,
        }),
      ).toEqual([]);
      expect(decideWallet(opened, place)).toHaveLength(1);
    });

    it("sets expiry once from placement, never on a captured hold", () => {
      const opened = walletWithAvailableCredit("50.00");
      const held = decideWallet(opened, place).reduce(evolveWallet, opened);
      const expiry = decideWallet(held, setExpiry);
      expect(expiry).toMatchObject([
        { type: "settlement.wallet.spend-hold-expiry-set.v1", data: { expiresAt: "2026-04-05T00:02:00.000Z" } },
      ]);
      const expires = expiry.reduce(evolveWallet, held);
      expect(expires.spendHolds[0]?.expiresAt).toBe("2026-04-05T00:02:00.000Z");
      expect(decideWallet(expires, setExpiry)).toEqual([]);
      const captured = decideWallet(held, {
        type: "ReleaseSpendHold",
        holdId: place.holdId,
        reason: "payment-captured",
        releasedAt: retire.retiredAt,
      }).reduce(evolveWallet, held);
      expect(decideWallet(captured, setExpiry)).toEqual([]);
      expect(decideWallet(captured, retire)).toEqual([]);
    });

    it("reserves against available balance and reduces spendable without moving money", () => {
      const held = decideWallet(walletWithAvailableCredit("50.00"), {
        type: "PlaceSpendHold",
        holdId: "hold_balance_credit_pay_1",
        paymentId: "pay_1" as never,
        amount: "50.00",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:02:00.000Z",
      }).reduce(evolveWallet, walletWithAvailableCredit("50.00"));

      expect(held.availableBalanceAmount).toBe("50.00");
      expect(held.heldBalanceAmount).toBe("50.00");
      expect(walletSpendableBalanceAmount(held)).toBe("0.00");
      expect(held.spendHolds[0]?.status).toBe("active");
    });

    it("caps a second hold to the balance still unheld (concurrent double-spend guard)", () => {
      const afterFirstHold = applyCommands([
        {
          type: "OpenWallet",
          accountId: "acc_buyer" as never,
          currencyCode: "usd",
          openedAt: "2026-04-02T00:00:00.000Z",
        },
        {
          type: "PostLedgerEntry",
          ledgerEntryId: "led_credit" as never,
          kind: "adjustment",
          direction: "credit",
          amount: "50.00",
          currencyCode: "usd",
          fundsStatus: "available",
          postedAt: "2026-04-02T00:01:00.000Z",
        },
        {
          type: "PlaceSpendHold",
          holdId: "hold_balance_credit_pay_1",
          paymentId: "pay_1" as never,
          amount: "50.00",
          currencyCode: "usd",
          placedAt: "2026-04-02T00:02:00.000Z",
        },
      ]);

      const secondHoldEvents = decideWallet(afterFirstHold, {
        type: "PlaceSpendHold",
        holdId: "hold_balance_credit_pay_2",
        paymentId: "pay_2" as never,
        amount: "50.00",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:03:00.000Z",
      });

      // Nothing left to reserve: the second checkout is capped to zero, so the
      // same $50 is never held twice.
      expect(secondHoldEvents).toHaveLength(0);
    });

    it("caps a partially-overlapping hold to the remaining unheld balance", () => {
      const afterThirtyHeld = decideWallet(walletWithAvailableCredit("50.00"), {
        type: "PlaceSpendHold",
        holdId: "hold_balance_credit_pay_1",
        amount: "30.00",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:02:00.000Z",
      }).reduce(evolveWallet, walletWithAvailableCredit("50.00"));

      const [placed] = decideWallet(afterThirtyHeld, {
        type: "PlaceSpendHold",
        holdId: "hold_balance_credit_pay_2",
        amount: "50.00",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:03:00.000Z",
      });

      expect(placed?.type).toBe("settlement.wallet.spend-hold-placed");
      expect(placed?.type === "settlement.wallet.spend-hold-placed" ? placed.data.amount : null).toBe("20.00");
    });

    it("is idempotent for a repeated hold id", () => {
      const afterHold = decideWallet(walletWithAvailableCredit("50.00"), {
        type: "PlaceSpendHold",
        holdId: "hold_balance_credit_pay_1",
        amount: "50.00",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:02:00.000Z",
      }).reduce(evolveWallet, walletWithAvailableCredit("50.00"));

      const replay = decideWallet(afterHold, {
        type: "PlaceSpendHold",
        holdId: "hold_balance_credit_pay_1",
        amount: "50.00",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:02:30.000Z",
      });

      expect(replay).toHaveLength(0);
    });

    it("restores spendable balance when a hold is released, and is idempotent", () => {
      const afterHold = decideWallet(walletWithAvailableCredit("50.00"), {
        type: "PlaceSpendHold",
        holdId: "hold_balance_credit_pay_1",
        amount: "50.00",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:02:00.000Z",
      }).reduce(evolveWallet, walletWithAvailableCredit("50.00"));

      const released = decideWallet(afterHold, {
        type: "ReleaseSpendHold",
        holdId: "hold_balance_credit_pay_1",
        reason: "payment-failed",
        releasedAt: "2026-04-02T00:05:00.000Z",
      }).reduce(evolveWallet, afterHold);

      expect(released.heldBalanceAmount).toBe("0.00");
      expect(released.availableBalanceAmount).toBe("50.00");
      expect(walletSpendableBalanceAmount(released)).toBe("50.00");
      expect(released.spendHolds[0]?.status).toBe("released");

      // Redelivered release (e.g. capture retried after failure) is a no-op.
      const replay = decideWallet(released, {
        type: "ReleaseSpendHold",
        holdId: "hold_balance_credit_pay_1",
        reason: "payment-failed",
        releasedAt: "2026-04-02T00:06:00.000Z",
      });
      expect(replay).toHaveLength(0);
    });

    describe("for a purchase the wallet alone pays for", () => {
      const reserve = {
        type: "PlaceSpendHold",
        holdId: "hold_channel_label_pop_1",
        amount: "4.63",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:02:00.000Z",
        expiresAt: "2026-04-03T00:02:00.000Z",
        fullAmountOnly: true,
      } as const;
      const charge = {
        type: "ChargeSpendHold",
        holdId: reserve.holdId,
        ledgerEntryId: "led_channel_label_pop_1" as never,
        amount: "4.50",
        currencyCode: "usd",
        reason: "channel-label-purchased",
        description: "Shipping label for order A-1",
        chargedAt: "2026-04-02T00:02:05.000Z",
      } as const;

      it("holds the whole amount or nothing, while checkout still takes what is left", () => {
        const short = walletWithAvailableCredit("4.62");
        expect(decideWallet(short, reserve)).toEqual([]);
        expect(decideWallet(short, { ...reserve, fullAmountOnly: false })).toMatchObject([
          { data: { amount: "4.62" } },
        ]);
        expect(decideWallet(walletWithAvailableCredit("4.63"), reserve)).toMatchObject([
          { type: "settlement.wallet.spend-hold-placed", data: { amount: "4.63", paymentId: null } },
        ]);
      });

      it("repeats for the same amount and refuses another", () => {
        const opened = walletWithAvailableCredit("50.00");
        const held = decideWallet(opened, reserve).reduce(evolveWallet, opened);
        expect(decideWallet(held, reserve)).toEqual([]);
        expect(() => decideWallet(held, { ...reserve, amount: "4.64" })).toThrow(
          "A full-amount spend hold cannot be repeated for a different amount.",
        );
      });

      it("ends the hold and posts the debit in one decision, once", () => {
        const opened = walletWithAvailableCredit("50.00");
        const held = decideWallet(opened, reserve).reduce(evolveWallet, opened);
        const events = decideWallet(held, charge);
        expect(events).toMatchObject([
          {
            type: "settlement.wallet.spend-hold-released",
            data: { holdId: reserve.holdId, amount: "4.63", reason: "channel-label-purchased" },
          },
          {
            type: "settlement.wallet.ledger-entry-posted",
            data: {
              kind: "platform-purchase",
              direction: "debit",
              amount: "4.50",
              orderId: null,
              description: "Shipping label for order A-1",
            },
          },
        ]);
        const charged = events.reduce(evolveWallet, held);
        expect(charged).toMatchObject({ availableBalanceAmount: "45.50", heldBalanceAmount: "0.00" });
        expect(decideWallet(charged, charge)).toEqual([]);
        expect(() => decideWallet(charged, { ...charge, amount: "4.51" })).toThrow(
          "Ledger entry has already been posted for a different charge.",
        );
      });

      it("still charges a bought label once after its hold expired, below zero if it must", () => {
        const opened = walletWithAvailableCredit("4.63");
        const held = decideWallet(opened, reserve).reduce(evolveWallet, opened);
        const spent = (
          [
            { type: "ReleaseSpendHold", holdId: reserve.holdId, reason: "expired", releasedAt: reserve.expiresAt },
            { ...reserve, holdId: "hold_channel_label_pop_2", amount: "4.00" },
            { ...charge, holdId: "hold_channel_label_pop_2", ledgerEntryId: "led_2" as never, amount: "4.00" },
          ] as const
        ).reduce((state, command) => decideWallet(state, command).reduce(evolveWallet, state), held);
        const events = decideWallet(spent, charge);
        expect(events.map((event) => event.type)).toEqual([
          "settlement.wallet.ledger-entry-posted",
          "settlement.wallet.negative-balance-entered",
        ]);
        const charged = events.reduce(evolveWallet, spent);
        expect(charged).toMatchObject({ availableBalanceAmount: "-3.87", negativeBalanceStatus: "negative" });
        expect(decideWallet(charged, charge)).toEqual([]);
      });
    });

    it("does not reserve against a negative (receivable) available balance", () => {
      const overdrawn = applyCommands([
        {
          type: "OpenWallet",
          accountId: "acc_buyer" as never,
          currencyCode: "usd",
          openedAt: "2026-04-02T00:00:00.000Z",
        },
        {
          type: "PostLedgerEntry",
          ledgerEntryId: "led_receivable" as never,
          kind: "refund",
          direction: "debit",
          amount: "10.00",
          currencyCode: "usd",
          fundsStatus: "available",
          allowNegativeBalance: true,
          postedAt: "2026-04-02T00:01:00.000Z",
        },
      ]);

      const events = decideWallet(overdrawn, {
        type: "PlaceSpendHold",
        holdId: "hold_balance_credit_pay_1",
        amount: "5.00",
        currencyCode: "usd",
        placedAt: "2026-04-02T00:02:00.000Z",
      });

      expect(events).toHaveLength(0);
    });
  });
});
