import { describe, expect, it } from "vitest";
import {
  balanceCreditHoldId,
  balanceCreditLedgerEntryId,
  debitAdjustmentEntriesSince,
  decideWallet,
  evolveWallet,
  initialWalletState,
  outsidePrepaidRefundId,
  planOutsidePrepaidRefunds,
  walletSpendableBalanceAmount,
  type SettleOutsidePrepaidRefundsCommand,
  type WalletCommand,
  type WalletEvent,
  type WalletState,
} from "./domain";
import {
  evaluatePrepaidRefundFailureCredit,
  evaluatePrepaidRefundReservation,
  prepaidLotRemainingAmount,
  prepaidRefundableAmount,
  prepaidLotUnreservedAmount,
  prepaidSpendableAmount,
} from "./prepaid";

const AT = "2026-12-01T00:00:00.000Z";
const at = (minute: number) => new Date(Date.parse(AT) + minute * 60_000).toISOString();

function run(state: WalletState, command: WalletCommand): { state: WalletState; events: WalletEvent[] } {
  const events = decideWallet(state, command);
  return { state: events.reduce(evolveWallet, state), events: [...events] };
}

const apply = (state: WalletState, ...commands: WalletCommand[]) =>
  commands.reduce((next, command) => run(next, command).state, state);

const open: WalletCommand = { type: "OpenWallet", accountId: "acc_seller" as never, currencyCode: "usd", openedAt: AT };

const fund = (fundingId: string, requestedAmount: string, minute = 1): WalletCommand => ({
  type: "CreditPrepaidFunding",
  fundingId,
  requestedAmount,
  feeAmount: "0.89",
  grossAmount: (Number(requestedAmount) + 0.89).toFixed(2),
  currencyCode: "usd",
  capturedAt: at(minute),
});

const earn = (amount: string, id = "led_earned"): WalletCommand => ({
  type: "PostLedgerEntry",
  ledgerEntryId: id as never,
  kind: "sale",
  direction: "credit",
  amount,
  currencyCode: "usd",
  fundsStatus: "available",
  postedAt: at(2),
});

const hold = (holdId: string, amount: string, extra: { paymentId?: string; fullAmountOnly?: boolean } = {}) =>
  ({ type: "PlaceSpendHold", holdId, amount, currencyCode: "usd", placedAt: at(3), ...extra }) as WalletCommand;

const release = (holdId: string): WalletCommand => ({
  type: "ReleaseSpendHold",
  holdId,
  reason: "payment-cancelled",
  releasedAt: at(4),
});

const spend = (ledgerEntryId: string, amount: string, spendHoldId: string, allowNegativeBalance = false) =>
  ({
    type: "PostLedgerEntry",
    ledgerEntryId,
    kind: "platform-purchase",
    direction: "debit",
    amount,
    currencyCode: "usd",
    fundsStatus: "available",
    postedAt: at(5),
    spendHoldId,
    allowNegativeBalance,
  }) as WalletCommand;

const charge = (holdId: string, ledgerEntryId: string, amount: string) =>
  ({
    type: "ChargeSpendHold",
    holdId,
    ledgerEntryId,
    amount,
    currencyCode: "usd",
    reason: "channel-label-purchased",
    description: "Shipping label",
    chargedAt: at(5),
  }) as WalletCommand;

const labelRefund = (ledgerEntryId: string, amount: string, refundOfLedgerEntryId: string) =>
  ({
    type: "PostLedgerEntry",
    ledgerEntryId,
    kind: "platform-purchase",
    direction: "credit",
    amount,
    currencyCode: "usd",
    fundsStatus: "available",
    postedAt: at(6),
    refundOfLedgerEntryId,
  }) as WalletCommand;

const reserve = (fundingId: string, refundId: string, amount: string, currencyCode = "usd") =>
  ({ type: "ReservePrepaidRefund", fundingId, refundId, amount, currencyCode, reservedAt: at(6) }) as WalletCommand;

const identity = (fundingId: string, refundId: string, amount: string, currencyCode = "usd") => ({
  fundingId,
  refundId,
  amount,
  currencyCode,
});

const commit = (fundingId: string, refundId: string, amount: string, factId = "fact_1") => ({
  type: "CommitPrepaidRefund" as const,
  reservationId: `prr_${fundingId}_${refundId}`,
  fundingId,
  refundId,
  amount,
  currencyCode: "usd" as const,
  factId,
  committedAt: at(7),
});

const releaseRefund = (fundingId: string, refundId: string, amount: string) => ({
  type: "ReleasePrepaidRefund" as const,
  reservationId: `prr_${fundingId}_${refundId}`,
  fundingId,
  refundId,
  amount,
  processorStatus: "failed" as const,
  evidenceId: "evt_processor_1",
  releasedAt: at(7),
});

const lostDispute = (disputeId: string, fundingId: string, amount: string, fee = "15.00"): WalletCommand => ({
  type: "RecordPrepaidDisputeLost",
  disputeId,
  fundingId,
  disputeAmount: amount,
  disputeFeeAmount: fee,
  currencyCode: "usd",
  recordedAt: at(8),
});

const lot = (state: WalletState, fundingId: string) =>
  state.prepaidLots.find((entry) => entry.fundingId === fundingId)!;
const types = (events: readonly WalletEvent[]) => events.map((event) => event.type);
const cents = (amount: string) => Math.round(Number(amount) * 100);

/** No lot is ever overdrawn, and the wallet's Prepaid Balance is exactly what its lots still hold. */
function expectPrepaidIsSound(state: WalletState) {
  let total = 0;
  for (const entry of state.prepaidLots) {
    const remaining = cents(prepaidLotRemainingAmount(entry));
    expect(remaining).toBeGreaterThanOrEqual(0);
    total += remaining;
  }
  expect(cents(state.prepaidBalanceAmount)).toBe(total);
}

describe("Prepaid Balance: funding", () => {
  it("credits the requested amount as one lot and leaves every other balance alone", () => {
    const funded = apply(initialWalletState, open, fund("wfp_1", "25.00"));

    expect(funded.prepaidBalanceAmount).toBe("25.00");
    expect(funded.prepaidLots).toEqual([
      {
        fundingId: "wfp_1",
        requestedAmount: "25.00",
        feeAmount: "0.89",
        grossAmount: "25.89",
        spentAmount: "0.00",
        refundedAmount: "0.00",
        clawedBackAmount: "0.00",
        capturedAt: at(1),
      },
    ]);
    // The card fee is never credited, and added funds are never earnings.
    expect(funded.availableBalanceAmount).toBe("0.00");
    expect(funded.pendingBalanceAmount).toBe("0.00");
    expect(funded.totalCreditedAmount).toBe("0.00");
    expect(funded.negativeBalanceStatus).toBe("in-good-standing");
    expect(funded.entries).toEqual([]);
  });

  it("credits a funding once however often its capture is delivered", () => {
    const funded = apply(initialWalletState, open, fund("wfp_1", "25.00"));
    expect(decideWallet(funded, fund("wfp_1", "25.00", 9))).toEqual([]);
    expect(() => decideWallet(funded, fund("wfp_1", "30.00"))).toThrow("operator review required");
  });

  it("refuses a funding in another currency or for an unopened wallet", () => {
    expect(() => decideWallet(initialWalletState, fund("wfp_1", "25.00"))).toThrow("Wallet must be opened first.");
    const opened = apply(initialWalletState, open);
    expect(() => decideWallet(opened, { ...fund("wfp_1", "25.00"), currencyCode: "eur" } as never)).toThrow(
      "Only USD settlement is supported.",
    );
  });
});

describe("Prepaid Balance: wallets without added funds are unchanged", () => {
  const legacyEvents = [
    { type: "settlement.wallet.opened", data: { accountId: "acc_seller", currencyCode: "usd", openedAt: AT } },
    {
      type: "settlement.wallet.ledger-entry-posted",
      data: {
        accountId: "acc_seller",
        ledgerEntryId: "led_1",
        kind: "sale",
        direction: "credit",
        amount: "40.00",
        currencyCode: "usd",
        fundsStatus: "available",
        orderId: null,
        paymentId: null,
        payoutId: null,
        description: null,
        postedAt: at(1),
      },
    },
    {
      type: "settlement.wallet.spend-hold-placed",
      data: {
        accountId: "acc_seller",
        holdId: "hold_1",
        paymentId: null,
        amount: "10.00",
        currencyCode: "usd",
        placedAt: at(2),
        expiresAt: null,
      },
    },
    {
      type: "settlement.wallet.ledger-entry-posted",
      data: {
        accountId: "acc_seller",
        ledgerEntryId: "led_2",
        kind: "payout",
        direction: "debit",
        amount: "12.34",
        currencyCode: "usd",
        fundsStatus: "available",
        orderId: null,
        paymentId: null,
        payoutId: "pyo_1",
        description: null,
        postedAt: at(3),
      },
    },
  ] as unknown as WalletEvent[];

  it("replays events written before Prepaid Balance to the same figures and shapes", () => {
    const state = legacyEvents.reduce(evolveWallet, initialWalletState);

    expect(state.availableBalanceAmount).toBe("27.66");
    expect(state.heldBalanceAmount).toBe("10.00");
    expect(state.totalCreditedAmount).toBe("40.00");
    expect(state.totalDebitedAmount).toBe("12.34");
    expect(walletSpendableBalanceAmount(state)).toBe("17.66");
    expect(state.prepaidBalanceAmount).toBe("0.00");
    expect(state.prepaidLots).toEqual([]);
    // Old holds and entries gain no new fields.
    expect(Object.keys(state.spendHolds[0]!)).not.toContain("prepaidPortions");
    expect(Object.keys(state.spendHolds[0]!)).not.toContain("availableAmount");
    expect(Object.keys(state.entries[0]!)).not.toContain("prepaidPortions");
    expect(Object.keys(state.entries[0]!)).not.toContain("refundOfLedgerEntryId");

    const released = evolveWallet(state, {
      type: "settlement.wallet.spend-hold-released",
      data: {
        accountId: "acc_seller",
        holdId: "hold_1",
        paymentId: null,
        amount: "10.00",
        reason: "expired",
        releasedAt: at(4),
      },
    } as never);
    expect(released.heldBalanceAmount).toBe("0.00");
  });

  it("decides the same events for a wallet with no added funds", () => {
    const wallet = apply(initialWalletState, open, earn("40.00"));
    const placed = run(wallet, hold("hold_1", "10.00", { paymentId: "pay_1" }));
    expect(placed.events).toEqual([
      {
        type: "settlement.wallet.spend-hold-placed",
        data: {
          accountId: "acc_seller",
          holdId: "hold_1",
          paymentId: "pay_1",
          amount: "10.00",
          currencyCode: "usd",
          placedAt: at(3),
          expiresAt: null,
        },
      },
    ]);
    const debited = run(placed.state, spend("led_spend", "10.00", "hold_1"));
    expect(debited.events).toHaveLength(1);
    expect(Object.keys(debited.events[0]!.data)).not.toContain("prepaidPortions");
    expect(Object.keys(debited.events[0]!.data)).not.toContain("spendHoldId");
    expect(debited.state.availableBalanceAmount).toBe("30.00");

    const refunded = run(debited.state, labelRefund("led_refund", "10.00", "led_spend"));
    expect(Object.keys(refunded.events[0]!.data)).not.toContain("refundOfLedgerEntryId");
    expect(refunded.state.availableBalanceAmount).toBe("40.00");
  });
});

describe("Prepaid Balance: a payment refund that returns wallet balance", () => {
  const paymentId = "pay_1" as never;
  const holdId = balanceCreditHoldId(paymentId);
  // 10.00 added by card and 5.00 of earnings paid for one 15.00 payment.
  const paid = apply(
    initialWalletState,
    open,
    fund("wfp_1", "10.00"),
    earn("5.00"),
    hold(holdId, "15.00", { paymentId }),
    {
      ...spend(balanceCreditLedgerEntryId(paymentId), "15.00", holdId),
      paymentId,
    } as WalletCommand,
  );
  const refund = (refundId: string, amount: string): WalletCommand => ({
    type: "RefundBalanceCredit",
    paymentId,
    refundId: refundId as never,
    amount,
    currencyCode: "usd",
    refundedAt: at(6),
  });

  it("returns the whole amount to where it came from", () => {
    expect([paid.prepaidBalanceAmount, paid.availableBalanceAmount]).toEqual(["0.00", "0.00"]);

    const refunded = run(paid, refund("rfd_1", "15.00"));

    expect(refunded.events).toHaveLength(1);
    expect(refunded.events[0]!.data).toMatchObject({
      direction: "credit",
      amount: "15.00",
      prepaidPortions: [{ fundingId: "wfp_1", amount: "10.00" }],
      refundOfLedgerEntryId: balanceCreditLedgerEntryId(paymentId),
    });
    expect([refunded.state.prepaidBalanceAmount, refunded.state.availableBalanceAmount]).toEqual(["10.00", "5.00"]);
    expect(run(refunded.state, refund("rfd_1", "15.00")).events).toEqual([]);
  });

  it("returns partial refunds to Prepaid Balance first and never more than the payment took from it", () => {
    const first = apply(paid, refund("rfd_1", "7.00"));
    expect([first.prepaidBalanceAmount, first.availableBalanceAmount]).toEqual(["7.00", "0.00"]);

    const second = apply(first, refund("rfd_2", "8.00"));
    expect([second.prepaidBalanceAmount, second.availableBalanceAmount]).toEqual(["10.00", "5.00"]);

    expect(() => decideWallet(second, refund("rfd_3", "0.01"))).toThrow(/more wallet balance than the payment applied/);
  });
});

describe("Prepaid Balance: spend order", () => {
  const wallet = apply(initialWalletState, open, fund("wfp_1", "10.00", 1), fund("wfp_2", "20.00", 2), earn("50.00"));

  it("counts added funds and available balance as spendable, and only available balance as payable", () => {
    expect(prepaidSpendableAmount(wallet)).toBe("30.00");
    expect(walletSpendableBalanceAmount(wallet)).toBe("80.00");
    expect(wallet.availableBalanceAmount).toBe("50.00");
  });

  it("holds the oldest lot first, then the next, then available balance", () => {
    const placed = run(wallet, hold("hold_1", "35.00"));
    expect(placed.events[0]).toMatchObject({
      type: "settlement.wallet.spend-hold-placed",
      data: {
        amount: "35.00",
        prepaidPortions: [
          { fundingId: "wfp_1", amount: "10.00" },
          { fundingId: "wfp_2", amount: "20.00" },
        ],
      },
    });
    // Only the available part of a hold lowers what can be paid out.
    expect(placed.state.heldBalanceAmount).toBe("5.00");
    expect(placed.state.availableBalanceAmount).toBe("50.00");
    expect(placed.state.prepaidBalanceAmount).toBe("30.00");
    expect(walletSpendableBalanceAmount(placed.state)).toBe("45.00");

    const second = run(placed.state, hold("hold_2", "100.00"));
    expect(second.events[0]).toMatchObject({ data: { amount: "45.00" } });
    expect(Object.keys(second.events[0]!.data)).not.toContain("prepaidPortions");
    expect(walletSpendableBalanceAmount(second.state)).toBe("0.00");
  });

  it("gives a released hold's money back once", () => {
    const placed = apply(wallet, hold("hold_1", "35.00"));
    const released = run(placed, release("hold_1"));
    expect(released.state.heldBalanceAmount).toBe("0.00");
    expect(walletSpendableBalanceAmount(released.state)).toBe("80.00");
    expect(prepaidLotUnreservedAmount(released.state, lot(released.state, "wfp_1"))).toBe("10.00");
    expect(decideWallet(released.state, release("hold_1"))).toEqual([]);
    expectPrepaidIsSound(released.state);
  });

  it("debits exactly what the payment's hold reserved, added funds first", () => {
    const placed = apply(wallet, hold("hold_1", "35.00"));
    const debited = run(placed, spend("led_spend", "35.00", "hold_1"));

    expect(debited.events[0]).toMatchObject({
      type: "settlement.wallet.ledger-entry-posted",
      data: {
        amount: "35.00",
        spendHoldId: "hold_1",
        prepaidPortions: [
          { fundingId: "wfp_1", amount: "10.00" },
          { fundingId: "wfp_2", amount: "20.00" },
        ],
      },
    });
    expect(debited.state.prepaidBalanceAmount).toBe("0.00");
    expect(debited.state.availableBalanceAmount).toBe("45.00");
    expect(debited.state.totalDebitedAmount).toBe("5.00");
    expect(lot(debited.state, "wfp_1").spentAmount).toBe("10.00");
    expect(lot(debited.state, "wfp_2").spentAmount).toBe("20.00");
    // The hold no longer sets aside money that has been spent.
    expect(prepaidLotUnreservedAmount(debited.state, lot(debited.state, "wfp_2"))).toBe("0.00");

    const settled = apply(debited.state, release("hold_1"));
    expect(settled.heldBalanceAmount).toBe("0.00");
    expect(walletSpendableBalanceAmount(settled)).toBe("45.00");
    expectPrepaidIsSound(settled);
  });

  it("debits a smaller capture from the hold's oldest lot and frees the rest on release", () => {
    const placed = apply(wallet, hold("hold_1", "35.00"));
    const debited = apply(placed, spend("led_spend", "12.00", "hold_1"), release("hold_1"));
    expect(lot(debited, "wfp_1").spentAmount).toBe("10.00");
    expect(lot(debited, "wfp_2").spentAmount).toBe("2.00");
    expect(debited.availableBalanceAmount).toBe("50.00");
    expect(walletSpendableBalanceAmount(debited)).toBe("68.00");
  });

  it("uses unreserved added funds first when the hold has already ended", () => {
    const expired = apply(wallet, hold("hold_1", "35.00"), release("hold_1"));
    const debited = run(expired, spend("led_spend", "35.00", "hold_1"));
    expect(debited.events[0]!.data).toMatchObject({
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "10.00" },
        { fundingId: "wfp_2", amount: "20.00" },
      ],
    });
    expect(Object.keys(debited.events[0]!.data)).not.toContain("spendHoldId");
    expect(debited.state.availableBalanceAmount).toBe("45.00");
  });

  it("never takes another purchase's reserved added funds", () => {
    const placed = apply(wallet, hold("hold_1", "30.00"));
    // hold_2 was never placed, so its debit may use only what hold_1 did not reserve.
    const debited = run(placed, spend("led_other", "20.00", "hold_2"));
    expect(Object.keys(debited.events[0]!.data)).not.toContain("prepaidPortions");
    expect(debited.state.availableBalanceAmount).toBe("30.00");
    expect(debited.state.prepaidBalanceAmount).toBe("30.00");
  });

  it("takes a capture larger than its hold from unreserved added funds before available balance", () => {
    // hold_1 reserves 10.00 of lot 1 and 5.00 of lot 2; lot 2 still has 15.00 that nothing reserved.
    const placed = apply(wallet, hold("hold_1", "15.00"));
    const debited = run(placed, spend("led_spend", "22.00", "hold_1"));
    expect(debited.events[0]!.data).toMatchObject({
      spendHoldId: "hold_1",
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "10.00" },
        { fundingId: "wfp_2", amount: "12.00" },
      ],
    });
    expect(debited.state.availableBalanceAmount).toBe("50.00");
    expect(debited.state.prepaidBalanceAmount).toBe("8.00");
    const settled = apply(debited.state, release("hold_1"));
    expect(walletSpendableBalanceAmount(settled)).toBe("58.00");
    expectPrepaidIsSound(settled);
  });

  it("limits what a larger capture adds from added funds to the excess over its hold", () => {
    // The hold reserves 5.00 of added funds and 5.00 of available balance. Funds added afterwards
    // pay only for the 2.00 the capture exceeds the hold by; the hold's available part stays a debit
    // of available balance.
    const placed = apply(
      apply(initialWalletState, open, fund("wfp_1", "5.00"), earn("20.00")),
      hold("hold_1", "10.00"),
      fund("wfp_2", "10.00", 4),
    );
    const debited = run(placed, spend("led_spend", "12.00", "hold_1"));
    expect(debited.events[0]!.data).toMatchObject({
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "5.00" },
        { fundingId: "wfp_2", amount: "2.00" },
      ],
    });
    expect(debited.state.availableBalanceAmount).toBe("15.00");
    expect(debited.state.prepaidBalanceAmount).toBe("8.00");
    expectPrepaidIsSound(apply(debited.state, release("hold_1")));
  });

  it("spends added funds first for a wallet spend that has no hold, and only when it is marked as one", () => {
    const postage = (ledgerEntryId: string, spendFromPrepaid: boolean) =>
      ({
        type: "PostLedgerEntry",
        ledgerEntryId,
        kind: "platform-purchase",
        direction: "debit",
        amount: "35.00",
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: at(5),
        allowNegativeBalance: true,
        ...(spendFromPrepaid ? { spendFromPrepaid: true } : {}),
      }) as WalletCommand;
    const marked = run(wallet, postage("led_label", true));
    expect(marked.events[0]!.data).toMatchObject({
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "10.00" },
        { fundingId: "wfp_2", amount: "20.00" },
      ],
    });
    expect(Object.keys(marked.events[0]!.data)).not.toContain("spendHoldId");
    expect(marked.state.prepaidBalanceAmount).toBe("0.00");
    expect(marked.state.availableBalanceAmount).toBe("45.00");

    // It never takes what a hold or a refund has set aside.
    const reserved = apply(wallet, hold("hold_1", "10.00"), reserve("wfp_2", "wfr_1", "15.00"));
    expect(run(reserved, postage("led_label", true)).events[0]!.data).toMatchObject({
      prepaidPortions: [{ fundingId: "wfp_2", amount: "5.00" }],
    });

    const unmarked = run(wallet, postage("led_other", false));
    expect(Object.keys(unmarked.events[0]!.data)).not.toContain("prepaidPortions");
    expect(unmarked.state.prepaidBalanceAmount).toBe("30.00");
    expect(unmarked.state.availableBalanceAmount).toBe("15.00");
  });

  it("never pays added funds out: a debit that is not a wallet spend uses available balance only", () => {
    const payout = (amount: string) =>
      ({
        type: "PostLedgerEntry",
        ledgerEntryId: "led_payout",
        kind: "payout",
        direction: "debit",
        amount,
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: at(5),
      }) as WalletCommand;
    expect(() => decideWallet(wallet, payout("50.01"))).toThrow("Available balance is too low");
    const paid = run(wallet, payout("50.00"));
    expect(Object.keys(paid.events[0]!.data)).not.toContain("prepaidPortions");
    expect(paid.state.availableBalanceAmount).toBe("0.00");
    expect(paid.state.prepaidBalanceAmount).toBe("30.00");
  });

  it("lets money owed come off what added funds can buy", () => {
    const owing = apply(initialWalletState, open, fund("wfp_1", "20.00"), {
      type: "PostLedgerEntry",
      ledgerEntryId: "led_debt" as never,
      kind: "refund",
      direction: "debit",
      amount: "5.00",
      currencyCode: "usd",
      fundsStatus: "available",
      postedAt: at(2),
      allowNegativeBalance: true,
    });
    expect(owing.availableBalanceAmount).toBe("-5.00");
    expect(walletSpendableBalanceAmount(owing)).toBe("15.00");
    const placed = run(owing, hold("hold_1", "20.00"));
    expect(placed.events[0]!.data).toMatchObject({
      amount: "15.00",
      prepaidPortions: [{ fundingId: "wfp_1", amount: "15.00" }],
    });
    expect(placed.state.heldBalanceAmount).toBe("0.00");
  });

  it("holds the whole label price or nothing", () => {
    const small = apply(initialWalletState, open, fund("wfp_1", "3.00"), earn("1.00"));
    expect(decideWallet(small, hold("hold_label", "4.63", { fullAmountOnly: true }))).toEqual([]);
    const placed = run(small, hold("hold_label", "4.00", { fullAmountOnly: true }));
    expect(placed.events[0]!.data).toMatchObject({
      amount: "4.00",
      prepaidPortions: [{ fundingId: "wfp_1", amount: "3.00" }],
    });
    expect(placed.state.heldBalanceAmount).toBe("1.00");
  });
});

describe("Prepaid Balance: channel label charge and refund", () => {
  const wallet = apply(initialWalletState, open, fund("wfp_1", "3.00"), earn("10.00"));

  it("charges a label from its hold: added funds first, the rest from available balance", () => {
    const held = apply(wallet, hold("hold_label", "4.63", { fullAmountOnly: true }));
    const charged = run(held, charge("hold_label", "led_label", "4.50"));

    expect(types(charged.events)).toEqual([
      "settlement.wallet.spend-hold-released",
      "settlement.wallet.ledger-entry-posted",
    ]);
    expect(charged.events[1]!.data).toMatchObject({
      kind: "platform-purchase",
      amount: "4.50",
      prepaidPortions: [{ fundingId: "wfp_1", amount: "3.00" }],
    });
    expect(charged.state.prepaidBalanceAmount).toBe("0.00");
    expect(charged.state.availableBalanceAmount).toBe("8.50");
    expect(charged.state.heldBalanceAmount).toBe("0.00");
    expect(decideWallet(charged.state, charge("hold_label", "led_label", "4.50"))).toEqual([]);
    expectPrepaidIsSound(charged.state);
  });

  it("still charges a bought label whose hold expired, from added funds before debt", () => {
    const expired = apply(
      apply(initialWalletState, open, fund("wfp_1", "3.00")),
      hold("hold_label", "3.00", { fullAmountOnly: true }),
      release("hold_label"),
    );
    const charged = run(expired, charge("hold_label", "led_label", "4.50"));
    expect(charged.state.prepaidBalanceAmount).toBe("0.00");
    expect(charged.state.availableBalanceAmount).toBe("-1.50");
    expect(types(charged.events)).toContain("settlement.wallet.negative-balance-entered");
  });

  it("returns a refunded label's added funds to the same lot, never to earnings", () => {
    const charged = apply(
      wallet,
      hold("hold_label", "4.50", { fullAmountOnly: true }),
      charge("hold_label", "led_label", "4.50"),
    );
    const refunded = run(charged, labelRefund("led_label_refund", "4.50", "led_label"));

    expect(refunded.events[0]!.data).toMatchObject({
      prepaidPortions: [{ fundingId: "wfp_1", amount: "3.00" }],
      refundOfLedgerEntryId: "led_label",
    });
    expect(refunded.state.prepaidBalanceAmount).toBe("3.00");
    expect(refunded.state.availableBalanceAmount).toBe("10.00");
    expect(lot(refunded.state, "wfp_1").spentAmount).toBe("0.00");

    // A second credit for the same spend has no added funds left to give back.
    const again = run(refunded.state, labelRefund("led_label_refund_2", "1.00", "led_label"));
    expect(Object.keys(again.events[0]!.data)).not.toContain("prepaidPortions");
    expect(again.state.prepaidBalanceAmount).toBe("3.00");
    expect(again.state.availableBalanceAmount).toBe("11.00");
    expectPrepaidIsSound(again.state);
  });

  it("returns a spend to added funds first across partial refunds, and no more than it took", () => {
    const charged = apply(
      wallet,
      hold("hold_label", "4.50", { fullAmountOnly: true }),
      charge("hold_label", "led_label", "4.50"),
    );
    const refunded = apply(
      charged,
      labelRefund("led_r1", "2.00", "led_label"),
      labelRefund("led_r2", "2.00", "led_label"),
    );
    // 3.00 came from added funds: 2.00 then 1.00 go back there, and only 1.00 becomes available.
    expect(refunded.prepaidBalanceAmount).toBe("3.00");
    expect(refunded.availableBalanceAmount).toBe("9.50");
  });
});

describe("Prepaid Balance: refund reservations", () => {
  const wallet = apply(initialWalletState, open, fund("wfp_1", "10.00", 1), fund("wfp_2", "20.00", 2), earn("50.00"));

  it("sets the exact amount aside in the named lot without moving money", () => {
    const reserved = run(wallet, reserve("wfp_2", "wfr_1", "12.00"));
    expect(reserved.events).toEqual([
      {
        type: "settlement.wallet.prepaid-refund-reserved.v1",
        data: {
          accountId: "acc_seller",
          reservationId: "prr_wfp_2_wfr_1",
          fundingId: "wfp_2",
          refundId: "wfr_1",
          amount: "12.00",
          currencyCode: "usd",
          reservedAt: at(6),
        },
      },
    ]);
    // A reservation is not a debit: the balance and the liability are unchanged.
    expect(reserved.state.prepaidBalanceAmount).toBe("30.00");
    expect(lot(reserved.state, "wfp_2").refundedAmount).toBe("0.00");
    expect(prepaidLotUnreservedAmount(reserved.state, lot(reserved.state, "wfp_2"))).toBe("8.00");
    expect(walletSpendableBalanceAmount(reserved.state)).toBe("68.00");
  });

  it("answers a repeat with the same reservation and refuses a changed one", () => {
    const reserved = apply(wallet, reserve("wfp_2", "wfr_1", "12.00"));
    expect(decideWallet(reserved, reserve("wfp_2", "wfr_1", "12.00"))).toEqual([]);
    expect(evaluatePrepaidRefundReservation(reserved, identity("wfp_2", "wfr_1", "12.00"))).toMatchObject({
      outcome: "existing",
      reservation: { reservationId: "prr_wfp_2_wfr_1", status: "active" },
    });

    expect(decideWallet(reserved, reserve("wfp_2", "wfr_1", "5.00"))).toEqual([]);
    expect(evaluatePrepaidRefundReservation(reserved, identity("wfp_2", "wfr_1", "5.00"))).toEqual({
      outcome: "refused",
      reason: "identity-conflict",
    });
  });

  it.each([
    ["more than the lot has left", ["wfp_1", "wfr_1", "10.01", "usd"], "insufficient-unspent"],
    ["a funding that was never credited", ["wfp_9", "wfr_1", "1.00", "usd"], "unavailable"],
    ["another currency", ["wfp_1", "wfr_1", "1.00", "eur"], "unavailable"],
  ] as const)("refuses %s and changes nothing", (_name, [fundingId, refundId, amount, currencyCode], reason) => {
    expect(decideWallet(wallet, reserve(fundingId, refundId, amount, currencyCode))).toEqual([]);
    expect(evaluatePrepaidRefundReservation(wallet, identity(fundingId, refundId, amount, currencyCode))).toEqual({
      outcome: "refused",
      reason,
    });
  });

  it("refuses a wallet that was never opened", () => {
    expect(decideWallet(initialWalletState, reserve("wfp_1", "wfr_1", "1.00"))).toEqual([]);
    expect(evaluatePrepaidRefundReservation(initialWalletState, identity("wfp_1", "wfr_1", "1.00"))).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
  });

  it("never refunds from another lot or from available balance", () => {
    // The wallet holds 30.00 of added funds and 50.00 of earnings, but lot 1 holds only 10.00.
    expect(decideWallet(wallet, reserve("wfp_1", "wfr_1", "10.01"))).toEqual([]);
    expect(run(wallet, reserve("wfp_1", "wfr_1", "10.00")).events).toHaveLength(1);
  });

  it("cannot give a spend hold and a refund the same money, whichever comes first", () => {
    const refundFirst = apply(wallet, reserve("wfp_1", "wfr_1", "10.00"));
    const held = run(refundFirst, hold("hold_1", "25.00"));
    expect(held.events[0]!.data).toMatchObject({ prepaidPortions: [{ fundingId: "wfp_2", amount: "20.00" }] });
    expect(held.state.heldBalanceAmount).toBe("5.00");

    const holdFirst = apply(wallet, hold("hold_1", "25.00"));
    expect(decideWallet(holdFirst, reserve("wfp_1", "wfr_1", "0.01"))).toEqual([]);
    expect(decideWallet(holdFirst, reserve("wfp_2", "wfr_2", "5.01"))).toEqual([]);
    expect(run(holdFirst, reserve("wfp_2", "wfr_2", "5.00")).events).toHaveLength(1);
  });

  it("cannot give two refunds the same money", () => {
    const first = apply(wallet, reserve("wfp_1", "wfr_1", "6.00"));
    expect(decideWallet(first, reserve("wfp_1", "wfr_2", "4.01"))).toEqual([]);
    expect(run(first, reserve("wfp_1", "wfr_2", "4.00")).events).toHaveLength(1);
  });

  it("does not let a spend that outlived its hold use money reserved for a refund", () => {
    const state = apply(
      apply(initialWalletState, open, fund("wfp_1", "10.00")),
      hold("hold_1", "10.00"),
      release("hold_1"),
      reserve("wfp_1", "wfr_1", "10.00"),
    );
    const debited = run(state, spend("led_late", "10.00", "hold_1", true));
    expect(Object.keys(debited.events[0]!.data)).not.toContain("prepaidPortions");
    expect(debited.state.prepaidBalanceAmount).toBe("10.00");
    expect(debited.state.availableBalanceAmount).toBe("-10.00");
  });
});

describe("Prepaid Balance: refund while money is owed", () => {
  const owe = (amount: string, id = "led_owed"): WalletCommand => ({
    type: "PostLedgerEntry",
    ledgerEntryId: id as never,
    kind: "fee",
    direction: "debit",
    amount,
    currencyCode: "usd",
    fundsStatus: "available",
    postedAt: at(2),
    allowNegativeBalance: true,
  });

  it("keeps back the part of added funds that covers a negative available balance", () => {
    const owing = apply(initialWalletState, open, fund("wfp_1", "25.00"), owe("10.00"));
    expect(owing.availableBalanceAmount).toBe("-10.00");
    // Spending and refunding see the same 15.00.
    expect(walletSpendableBalanceAmount(owing)).toBe("15.00");
    expect(prepaidRefundableAmount(owing)).toBe("15.00");
    expect(decideWallet(owing, reserve("wfp_1", "wfr_1", "15.01"))).toEqual([]);
    expect(evaluatePrepaidRefundReservation(owing, identity("wfp_1", "wfr_1", "15.01"))).toEqual({
      outcome: "refused",
      reason: "insufficient-unspent",
    });

    const reserved = run(owing, reserve("wfp_1", "wfr_1", "15.00"));
    expect(reserved.events).toHaveLength(1);
    // What is left only covers the debt, so no further refund and no purchase can use it.
    expect(decideWallet(reserved.state, reserve("wfp_1", "wfr_2", "0.01"))).toEqual([]);
    expect(walletSpendableBalanceAmount(reserved.state)).toBe("0.00");
  });

  it("nets the debt once across every lot", () => {
    const owing = apply(initialWalletState, open, fund("wfp_1", "10.00"), fund("wfp_2", "10.00", 2), owe("15.00"));
    expect(prepaidRefundableAmount(owing)).toBe("5.00");
    expect(decideWallet(owing, reserve("wfp_1", "wfr_1", "5.01"))).toEqual([]);
    const reserved = apply(owing, reserve("wfp_1", "wfr_1", "5.00"));
    expect(decideWallet(reserved, reserve("wfp_2", "wfr_2", "0.01"))).toEqual([]);
  });

  it("refunds nothing while the debt is larger than the added funds, including in collections", () => {
    const owing = apply(initialWalletState, open, fund("wfp_1", "25.00"), owe("40.00"), {
      type: "EvaluateNegativeBalanceCollections",
      collectionsThresholdAmount: "25.00",
      collectionsGracePeriodDays: 0,
      evaluatedAt: at(9),
    });
    expect(owing.negativeBalanceStatus).toBe("collections");
    expect(prepaidRefundableAmount(owing)).toBe("0.00");
    expect(decideWallet(owing, reserve("wfp_1", "wfr_1", "0.01"))).toEqual([]);
  });

  it("refunds the whole lot again once the debt is paid, and keeps a refund reserved before the debt", () => {
    const owing = apply(initialWalletState, open, fund("wfp_1", "25.00"), owe("10.00"));
    const cleared = apply(owing, earn("10.00"));
    expect(run(cleared, reserve("wfp_1", "wfr_1", "25.00")).events).toHaveLength(1);

    // A refund reserved while nothing was owed still commits after a debt appears.
    const early = apply(
      initialWalletState,
      open,
      fund("wfp_1", "25.00"),
      reserve("wfp_1", "wfr_1", "25.00"),
      owe("10.00"),
    );
    const committed = run(early, commit("wfp_1", "wfr_1", "25.00"));
    expect(types(committed.events)).toEqual(["settlement.wallet.prepaid-refund-committed.v1"]);
    expect(committed.state.prepaidBalanceAmount).toBe("0.00");
  });
});

describe("Prepaid Balance: refund commit and release", () => {
  const wallet = apply(initialWalletState, open, fund("wfp_1", "10.00"), earn("50.00"));
  const reserved = apply(wallet, reserve("wfp_1", "wfr_1", "6.00"));

  it("turns a paid refund into the one debit of its reservation", () => {
    const committed = run(reserved, commit("wfp_1", "wfr_1", "6.00"));
    expect(committed.events).toEqual([
      {
        type: "settlement.wallet.prepaid-refund-committed.v1",
        data: {
          accountId: "acc_seller",
          reservationId: "prr_wfp_1_wfr_1",
          fundingId: "wfp_1",
          refundId: "wfr_1",
          ledgerEntryId: "led_wallet_funding_refund_wfp_1_wfr_1",
          amount: "6.00",
          currencyCode: "usd",
          factId: "fact_1",
          committedAt: at(7),
        },
      },
    ]);
    expect(committed.state.prepaidBalanceAmount).toBe("4.00");
    expect(lot(committed.state, "wfp_1").refundedAmount).toBe("6.00");
    expect(committed.state.prepaidRefundReservations[0]).toMatchObject({ status: "committed", settledAt: at(7) });
    expect(committed.state.availableBalanceAmount).toBe("50.00");
    expect(prepaidLotUnreservedAmount(committed.state, lot(committed.state, "wfp_1"))).toBe("4.00");

    // The integration's fact and the authority's commit, in either order and any number of times.
    expect(decideWallet(committed.state, commit("wfp_1", "wfr_1", "6.00"))).toEqual([]);
    expect(decideWallet(committed.state, commit("wfp_1", "wfr_1", "6.00", "fact_other"))).toEqual([]);
    expectPrepaidIsSound(committed.state);
  });

  it.each([
    ["no reservation", wallet, commit("wfp_1", "wfr_1", "6.00"), "reservation-missing"],
    ["another amount", reserved, commit("wfp_1", "wfr_1", "7.00"), "reservation-mismatch"],
    [
      "another currency",
      reserved,
      { ...commit("wfp_1", "wfr_1", "6.00"), currencyCode: "eur" },
      "reservation-mismatch",
    ],
    [
      "another funding",
      reserved,
      { ...commit("wfp_2", "wfr_1", "6.00"), reservationId: "prr_wfp_1_wfr_1" },
      "reservation-mismatch",
    ],
    [
      "a released reservation",
      apply(reserved, releaseRefund("wfp_1", "wfr_1", "6.00")),
      commit("wfp_1", "wfr_1", "6.00"),
      "reservation-released",
    ],
  ])("records a paid refund with %s as an exception and debits nothing", (_name, state, command, reason) => {
    const recorded = run(state, command as WalletCommand);
    expect(recorded.events).toHaveLength(1);
    expect(recorded.events[0]).toMatchObject({
      type: "settlement.wallet.prepaid-refund-exception-recorded.v1",
      data: { reason, factId: "fact_1", refundId: "wfr_1" },
    });
    expect(recorded.state.prepaidBalanceAmount).toBe("10.00");
    expect(lot(recorded.state, "wfp_1").refundedAmount).toBe("0.00");
    expect(recorded.state.prepaidRefundExceptions).toHaveLength(1);
    // The same fact is kept once.
    expect(decideWallet(recorded.state, command as WalletCommand)).toEqual([]);
  });

  it("frees a reservation only on the processor's word that the refund did not happen", () => {
    expect(() =>
      decideWallet(reserved, { ...releaseRefund("wfp_1", "wfr_1", "6.00"), processorStatus: "pending" } as never),
    ).toThrow("failed or was cancelled");
    expect(() => decideWallet(reserved, { ...releaseRefund("wfp_1", "wfr_1", "6.00"), evidenceId: " " })).toThrow(
      "evidence",
    );
    expect(() => decideWallet(reserved, releaseRefund("wfp_1", "wfr_1", "5.00"))).toThrow("does not match");
    expect(() => decideWallet(wallet, releaseRefund("wfp_1", "wfr_1", "6.00"))).toThrow("does not match");

    const released = run(reserved, releaseRefund("wfp_1", "wfr_1", "6.00"));
    expect(types(released.events)).toEqual(["settlement.wallet.prepaid-refund-released.v1"]);
    expect(released.state.prepaidBalanceAmount).toBe("10.00");
    expect(prepaidLotUnreservedAmount(released.state, lot(released.state, "wfp_1"))).toBe("10.00");
    expect(decideWallet(released.state, releaseRefund("wfp_1", "wfr_1", "6.00"))).toEqual([]);
  });

  it("never undoes a paid refund and never brings an ended reservation back", () => {
    const committed = apply(reserved, commit("wfp_1", "wfr_1", "6.00"));
    expect(() => decideWallet(committed, releaseRefund("wfp_1", "wfr_1", "6.00"))).toThrow(
      "A paid refund cannot be released.",
    );
    // Asking again for a refund that was paid answers with the same reservation and sets nothing new aside.
    expect(decideWallet(committed, reserve("wfp_1", "wfr_1", "6.00"))).toEqual([]);
    expect(evaluatePrepaidRefundReservation(committed, identity("wfp_1", "wfr_1", "6.00"))).toMatchObject({
      outcome: "existing",
      reservation: { status: "committed" },
    });

    const released = apply(reserved, releaseRefund("wfp_1", "wfr_1", "6.00"));
    expect(decideWallet(released, reserve("wfp_1", "wfr_1", "6.00"))).toEqual([]);
    expect(evaluatePrepaidRefundReservation(released, identity("wfp_1", "wfr_1", "6.00"))).toEqual({
      outcome: "refused",
      reason: "identity-conflict",
    });
  });

  it("keeps a refund with no outcome set aside when spend holds expire around it", () => {
    // Holds end by time. A refund reservation ends only by commit or by the processor's evidence.
    const later = apply(reserved, hold("hold_1", "4.00"), { ...release("hold_1"), reason: "expired" } as WalletCommand);
    expect(later.prepaidRefundReservations[0]).toMatchObject({ status: "active", settledAt: null });
    expect(prepaidLotUnreservedAmount(later, lot(later, "wfp_1"))).toBe("4.00");
  });
});

describe("Prepaid Balance: lost card disputes", () => {
  const wallet = apply(initialWalletState, open, fund("wfp_1", "10.00", 1), fund("wfp_2", "20.00", 2));

  it("takes a lost dispute back from its lot, then other added funds, then available balance, plus the fee", () => {
    const lost = run(apply(wallet, earn("4.00")), lostDispute("dp_1", "wfp_1", "10.89"));

    expect(types(lost.events)).toEqual([
      "settlement.wallet.prepaid-dispute-lost-recorded.v1",
      "settlement.wallet.prepaid-clawed-back.v1",
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.negative-balance-entered",
    ]);
    expect(lost.events[1]!.data).toMatchObject({
      disputeId: "dp_1",
      ledgerEntryId: "led_wallet_funding_clawback_dp_1",
      disputeAmount: "10.89",
      disputeFeeAmount: "15.00",
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "10.00" },
        { fundingId: "wfp_2", amount: "0.89" },
      ],
      availableAmount: "0.00",
    });
    expect(lost.events[2]!.data).toMatchObject({
      ledgerEntryId: "led_wallet_funding_dispute_fee_dp_1",
      kind: "fee",
      direction: "debit",
      amount: "15.00",
    });
    expect(lost.state.prepaidBalanceAmount).toBe("19.11");
    expect(lot(lost.state, "wfp_1").clawedBackAmount).toBe("10.00");
    expect(lot(lost.state, "wfp_2").clawedBackAmount).toBe("0.89");
    expect(lost.state.availableBalanceAmount).toBe("-11.00");
    expect(lost.state.negativeBalanceStatus).toBe("negative");
    expect(lost.state.prepaidDisputes[0]).toMatchObject({ status: "applied" });
    expectPrepaidIsSound(lost.state);

    // The same dispute delivered again takes nothing more.
    expect(decideWallet(lost.state, lostDispute("dp_1", "wfp_1", "10.89"))).toEqual([]);
    expect(() => decideWallet(lost.state, lostDispute("dp_1", "wfp_1", "9.00"))).toThrow("operator review required");
  });

  it("puts what added funds cannot cover against available balance, below zero when it must", () => {
    const spent = apply(
      apply(initialWalletState, open, fund("wfp_1", "10.00")),
      hold("hold_1", "10.00"),
      spend("led_spend", "10.00", "hold_1"),
      release("hold_1"),
    );
    const lost = run(spent, lostDispute("dp_1", "wfp_1", "10.89", "0.00"));

    expect(types(lost.events)).toEqual([
      "settlement.wallet.prepaid-dispute-lost-recorded.v1",
      "settlement.wallet.prepaid-clawed-back.v1",
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.negative-balance-entered",
    ]);
    expect(lost.events[1]!.data).toMatchObject({ prepaidPortions: [], availableAmount: "10.89" });
    expect(lost.events[2]!.data).toMatchObject({
      ledgerEntryId: "led_wallet_funding_clawback_dp_1_available",
      kind: "wallet-funding-clawback",
      amount: "10.89",
    });
    // No fee entry for a dispute the processor charged nothing for.
    expect(lost.state.entries.some((entry) => entry.kind === "fee")).toBe(false);
    expect(lost.state.prepaidBalanceAmount).toBe("0.00");
    expect(lost.state.availableBalanceAmount).toBe("-10.89");
    expectPrepaidIsSound(lost.state);
  });

  it("closes the lot to new spending and refunds while money reserved earlier still depends on it", () => {
    const held = apply(wallet, hold("hold_1", "4.00"));
    const lost = run(held, lostDispute("dp_1", "wfp_1", "10.89"));

    // Recorded, not yet taken back: the hold was there first.
    expect(types(lost.events)).toEqual(["settlement.wallet.prepaid-dispute-lost-recorded.v1"]);
    expect(lost.state.prepaidDisputes[0]).toMatchObject({ status: "pending" });
    expect(lost.state.prepaidBalanceAmount).toBe("30.00");

    // The 6.00 left in the disputed lot can be neither spent nor refunded.
    expect(prepaidSpendableAmount(lost.state)).toBe("20.00");
    const next = run(lost.state, hold("hold_2", "30.00"));
    expect(next.events[0]!.data).toMatchObject({
      amount: "20.00",
      prepaidPortions: [{ fundingId: "wfp_2", amount: "20.00" }],
    });
    expect(decideWallet(lost.state, reserve("wfp_1", "wfr_1", "1.00"))).toEqual([]);
    expect(evaluatePrepaidRefundReservation(lost.state, identity("wfp_1", "wfr_1", "1.00"))).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
  });

  it("lets the earlier purchase keep its money, then takes the dispute from what is left", () => {
    const pending = apply(wallet, hold("hold_1", "4.00"), lostDispute("dp_1", "wfp_1", "10.89"));
    const captured = run(pending, spend("led_spend", "4.00", "hold_1"));

    // The capture used the 4.00 its hold reserved in the disputed lot, which ends the hold's claim
    // on that lot, so the dispute is taken back in the same decision.
    expect(types(captured.events)).toEqual([
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.prepaid-clawed-back.v1",
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.negative-balance-entered",
    ]);
    expect(captured.events[0]!.data).toMatchObject({ prepaidPortions: [{ fundingId: "wfp_1", amount: "4.00" }] });
    expect(captured.events[1]!.data).toMatchObject({
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "6.00" },
        { fundingId: "wfp_2", amount: "4.89" },
      ],
      availableAmount: "0.00",
    });
    expect(lot(captured.state, "wfp_1")).toMatchObject({ spentAmount: "4.00", clawedBackAmount: "6.00" });
    expect(captured.state.prepaidBalanceAmount).toBe("15.11");
    expect(captured.state.availableBalanceAmount).toBe("-15.00");
    expectPrepaidIsSound(captured.state);
  });

  it("lets a label bought before the dispute keep its money too", () => {
    const pending = apply(
      wallet,
      hold("hold_label", "4.00", { fullAmountOnly: true }),
      lostDispute("dp_1", "wfp_1", "10.00", "0.00"),
    );
    const charged = run(pending, charge("hold_label", "led_label", "4.00"));
    expect(types(charged.events)).toEqual([
      "settlement.wallet.spend-hold-released",
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.prepaid-clawed-back.v1",
    ]);
    expect(charged.events[1]!.data).toMatchObject({ prepaidPortions: [{ fundingId: "wfp_1", amount: "4.00" }] });
    expect(charged.events[2]!.data).toMatchObject({
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "6.00" },
        { fundingId: "wfp_2", amount: "4.00" },
      ],
    });
    expectPrepaidIsSound(charged.state);
  });

  it("takes the dispute from the whole lot when the earlier hold is given up", () => {
    const pending = apply(wallet, hold("hold_1", "4.00"), lostDispute("dp_1", "wfp_1", "10.00", "0.00"));
    const released = run(pending, release("hold_1"));
    expect(types(released.events)).toEqual([
      "settlement.wallet.spend-hold-released",
      "settlement.wallet.prepaid-clawed-back.v1",
    ]);
    expect(lot(released.state, "wfp_1").clawedBackAmount).toBe("10.00");
    expect(released.state.prepaidBalanceAmount).toBe("20.00");
    expect(released.state.availableBalanceAmount).toBe("0.00");
  });

  it("waits for a refund reserved earlier, whichever way that refund ends", () => {
    const pending = apply(wallet, reserve("wfp_1", "wfr_1", "6.00"), lostDispute("dp_1", "wfp_1", "10.00", "15.00"));
    expect(pending.prepaidDisputes[0]).toMatchObject({ status: "pending" });
    expect(pending.prepaidBalanceAmount).toBe("30.00");

    // The refund was paid: both real losses stand. 6.00 went to the card, and the whole dispute is
    // taken back from what is left of the lot, then other added funds.
    const paid = run(pending, commit("wfp_1", "wfr_1", "6.00"));
    expect(types(paid.events)).toEqual([
      "settlement.wallet.prepaid-refund-committed.v1",
      "settlement.wallet.prepaid-clawed-back.v1",
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.negative-balance-entered",
    ]);
    expect(paid.events[1]!.data).toMatchObject({
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "4.00" },
        { fundingId: "wfp_2", amount: "6.00" },
      ],
    });
    expect(lot(paid.state, "wfp_1")).toMatchObject({ refundedAmount: "6.00", clawedBackAmount: "4.00" });
    expect(paid.state.prepaidBalanceAmount).toBe("14.00");
    expect(paid.state.availableBalanceAmount).toBe("-15.00");
    expectPrepaidIsSound(paid.state);

    // The refund did not happen: its money goes back to the lot and the dispute takes it.
    const failed = run(pending, releaseRefund("wfp_1", "wfr_1", "6.00"));
    expect(types(failed.events).slice(0, 2)).toEqual([
      "settlement.wallet.prepaid-refund-released.v1",
      "settlement.wallet.prepaid-clawed-back.v1",
    ]);
    expect(lot(failed.state, "wfp_1")).toMatchObject({ refundedAmount: "0.00", clawedBackAmount: "10.00" });
    expect(failed.state.prepaidBalanceAmount).toBe("20.00");
    expectPrepaidIsSound(failed.state);
  });

  it("takes a dispute that follows a paid refund from what the refund left", () => {
    const refunded = apply(wallet, reserve("wfp_1", "wfr_1", "6.00"), commit("wfp_1", "wfr_1", "6.00"));
    const lost = run(refunded, lostDispute("dp_1", "wfp_1", "10.00", "0.00"));
    expect(lost.events[1]!.data).toMatchObject({
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "4.00" },
        { fundingId: "wfp_2", amount: "6.00" },
      ],
    });
    expect(lost.state.prepaidBalanceAmount).toBe("14.00");
    expectPrepaidIsSound(lost.state);
  });

  it("does not take another lot's reserved money for a dispute", () => {
    const state = apply(wallet, reserve("wfp_2", "wfr_2", "15.00"), hold("hold_1", "10.00"));
    // hold_1 reserved all of lot 1; lot 2 has 15.00 reserved for a refund and 5.00 free.
    const pending = apply(state, lostDispute("dp_1", "wfp_1", "25.00", "0.00"));
    const lost = run(pending, release("hold_1"));
    expect(lost.events[1]!.data).toMatchObject({
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "10.00" },
        { fundingId: "wfp_2", amount: "5.00" },
      ],
      availableAmount: "10.00",
    });
    expect(lost.state.availableBalanceAmount).toBe("-10.00");
    // The refund reserved earlier can still be paid in full.
    const paid = run(lost.state, commit("wfp_2", "wfr_2", "15.00"));
    expect(types(paid.events)).toEqual(["settlement.wallet.prepaid-refund-committed.v1"]);
    expect(paid.state.prepaidBalanceAmount).toBe("0.00");
    expectPrepaidIsSound(paid.state);
  });

  it("keeps a dispute for a funding not credited yet and applies it when the funding arrives", () => {
    const early = run(apply(initialWalletState, open), lostDispute("dp_1", "wfp_1", "10.89", "15.00"));
    expect(types(early.events)).toEqual(["settlement.wallet.prepaid-dispute-lost-recorded.v1"]);
    expect(early.state.availableBalanceAmount).toBe("0.00");

    const funded = run(early.state, fund("wfp_1", "10.00"));
    expect(types(funded.events)).toEqual([
      "settlement.wallet.prepaid-funded.v1",
      "settlement.wallet.prepaid-clawed-back.v1",
      "settlement.wallet.ledger-entry-posted",
      "settlement.wallet.negative-balance-entered",
      "settlement.wallet.ledger-entry-posted",
    ]);
    expect(funded.state.prepaidBalanceAmount).toBe("0.00");
    expect(funded.state.availableBalanceAmount).toBe("-15.89");
    expect(funded.state.prepaidDisputes[0]).toMatchObject({ status: "applied" });
  });

  it("never refunds a lot to the card once a dispute on it was lost", () => {
    const lost = apply(wallet, lostDispute("dp_1", "wfp_1", "4.00", "0.00"));
    expect(lot(lost, "wfp_1").clawedBackAmount).toBe("4.00");
    // 6.00 is left and can be spent, but the card payment behind it was reversed.
    expect(prepaidSpendableAmount(lost)).toBe("26.00");
    expect(decideWallet(lost, reserve("wfp_1", "wfr_1", "1.00"))).toEqual([]);
  });

  it("takes two disputes back once each", () => {
    const lost = apply(
      wallet,
      lostDispute("dp_1", "wfp_1", "10.00", "15.00"),
      lostDispute("dp_2", "wfp_2", "20.00", "15.00"),
      lostDispute("dp_1", "wfp_1", "10.00", "15.00"),
    );
    expect(lost.prepaidBalanceAmount).toBe("0.00");
    expect(lost.availableBalanceAmount).toBe("-30.00");
    expect(lost.entries.filter((entry) => entry.kind === "fee")).toHaveLength(2);
    expectPrepaidIsSound(lost);
  });
});

describe("Prepaid Balance: replay", () => {
  it("rebuilds lots, reservations and unresolved dispute work from the stream alone", () => {
    let state = initialWalletState;
    const stream: WalletEvent[] = [];
    for (const command of [
      open,
      fund("wfp_1", "10.00", 1),
      fund("wfp_2", "20.00", 2),
      earn("50.00"),
      hold("hold_1", "12.00"),
      reserve("wfp_2", "wfr_1", "5.00"),
      lostDispute("dp_1", "wfp_2", "20.89"),
      spend("led_spend", "12.00", "hold_1"),
    ]) {
      const step = run(state, command);
      stream.push(...step.events);
      state = step.state;
    }

    const replayed = stream.reduce(evolveWallet, initialWalletState);
    expect(replayed).toEqual(state);
    expect(replayed.prepaidDisputes[0]).toMatchObject({ status: "pending" });
    expect(replayed.prepaidRefundReservations[0]).toMatchObject({ status: "active" });

    // The first money command after a restart finishes the work the stream still owes.
    const resumed = run(replayed, commit("wfp_2", "wfr_1", "5.00"));
    expect(types(resumed.events)).toContain("settlement.wallet.prepaid-clawed-back.v1");
    expect(resumed.state.prepaidDisputes[0]).toMatchObject({ status: "applied" });
    expectPrepaidIsSound(resumed.state);
  });
});

describe("Prepaid Balance: refund that the processor refused to make", () => {
  const wallet = apply(initialWalletState, open, fund("wfp_1", "10.00"));
  const reserved = apply(wallet, reserve("wfp_1", "wfr_1", "6.00"));
  const refused = {
    type: "ReleasePrepaidRefund" as const,
    reservationId: "prr_wfp_1_wfr_1",
    fundingId: "wfp_1",
    refundId: "wfr_1",
    amount: "6.00",
    evidence: "create-rejected" as const,
    providerRequestId: "req_refused",
    rejectionCode: "charge_disputed",
    absenceEvidenceId: "req_listed",
    releasedAt: at(7),
  };

  it("frees the reservation once, on the refusal and the complete list together", () => {
    const released = run(reserved, refused);
    expect(released.events).toEqual([
      {
        type: "settlement.wallet.prepaid-refund-released.v1",
        data: {
          accountId: "acc_seller",
          reservationId: "prr_wfp_1_wfr_1",
          fundingId: "wfp_1",
          refundId: "wfr_1",
          amount: "6.00",
          evidence: "create-rejected",
          providerRequestId: "req_refused",
          rejectionCode: "charge_disputed",
          absenceEvidenceId: "req_listed",
          releasedAt: at(7),
        },
      },
    ]);
    expect(released.state.prepaidBalanceAmount).toBe("10.00");
    expect(prepaidLotUnreservedAmount(released.state, lot(released.state, "wfp_1"))).toBe("10.00");
    expect(released.state.prepaidRefundReservations[0]).toMatchObject({ status: "released" });
    expect(decideWallet(released.state, refused)).toEqual([]);
    expect(decideWallet(released.state, releaseRefund("wfp_1", "wfr_1", "6.00"))).toEqual([]);
    expectPrepaidIsSound(released.state);
  });

  it.each(["providerRequestId", "rejectionCode", "absenceEvidenceId"] as const)("frees nothing without %s", (field) => {
    expect(() => decideWallet(reserved, { ...refused, [field]: " " })).toThrow("evidence");
  });

  it("never frees a refund that was paid, and keeps the old release shape as it was", () => {
    const committed = apply(reserved, commit("wfp_1", "wfr_1", "6.00"));
    expect(() => decideWallet(committed, refused)).toThrow("A paid refund cannot be released.");
    expect(() => decideWallet(reserved, { ...refused, amount: "5.00" })).toThrow("does not match");
    expect(run(reserved, releaseRefund("wfp_1", "wfr_1", "6.00")).events[0]!.data).toEqual({
      accountId: "acc_seller",
      reservationId: "prr_wfp_1_wfr_1",
      fundingId: "wfp_1",
      refundId: "wfr_1",
      amount: "6.00",
      processorStatus: "failed",
      evidenceId: "evt_processor_1",
      releasedAt: at(7),
    });
  });
});

describe("Prepaid Balance: refund that failed after it was paid", () => {
  const wallet = apply(initialWalletState, open, fund("wfp_1", "10.00"), fund("wfp_2", "5.00", 2), earn("50.00"));
  const reserved = apply(wallet, reserve("wfp_1", "wfr_1", "6.00"));
  const paid = (reference: string | null = "re_1") => ({
    ...commit("wfp_1", "wfr_1", "6.00"),
    ...(reference ? { processorRefundReference: reference } : {}),
  });
  const failed = (patch: Record<string, unknown> = {}) =>
    ({
      type: "CreditPrepaidRefundFailure",
      reservationId: "prr_wfp_1_wfr_1",
      fundingId: "wfp_1",
      refundId: "wfr_1",
      amount: "6.00",
      currencyCode: "usd",
      processorRefundReference: "re_1",
      failureReason: "expired_or_canceled_card",
      failureBalanceTransactionReference: "txn_1",
      factId: "fact_failed_1",
      creditedAt: at(9),
      ...patch,
    }) as WalletCommand;
  const committed = apply(reserved, paid());

  it("keeps the processor's refund with the commit, and commits the same without one", () => {
    expect(run(reserved, paid()).events[0]!.data).toMatchObject({ processorRefundReference: "re_1" });
    expect(committed.prepaidRefundReservations[0]).toMatchObject({
      status: "committed",
      processorRefundReference: "re_1",
    });
    expect(run(reserved, paid(null)).events[0]!.data).not.toHaveProperty("processorRefundReference");
  });

  it("returns the refund's money to its own lot exactly once", () => {
    const credited = run(committed, failed());
    expect(credited.events).toEqual([
      {
        type: "settlement.wallet.prepaid-refund-failure-credited.v1",
        data: {
          accountId: "acc_seller",
          reservationId: "prr_wfp_1_wfr_1",
          fundingId: "wfp_1",
          refundId: "wfr_1",
          ledgerEntryId: "led_wallet_funding_refund_failure_wfp_1_wfr_1",
          amount: "6.00",
          currencyCode: "usd",
          processorRefundReference: "re_1",
          failureReason: "expired_or_canceled_card",
          failureBalanceTransactionReference: "txn_1",
          factId: "fact_failed_1",
          creditedAt: at(9),
        },
      },
    ]);
    expect(credited.state.prepaidBalanceAmount).toBe("15.00");
    expect(lot(credited.state, "wfp_1")).toMatchObject({ refundedAmount: "0.00", requestedAmount: "10.00" });
    expect(lot(credited.state, "wfp_2").refundedAmount).toBe("0.00");
    expect(credited.state.availableBalanceAmount).toBe("50.00");
    expect(credited.state.prepaidRefundReservations[0]).toMatchObject({ status: "credited", settledAt: at(9) });
    expect(prepaidLotUnreservedAmount(credited.state, lot(credited.state, "wfp_1"))).toBe("10.00");
    expectPrepaidIsSound(credited.state);

    // The authority's call and the integration's fact, in either order and any number of times.
    expect(decideWallet(credited.state, failed())).toEqual([]);
    expect(decideWallet(credited.state, failed({ factId: "fact_other", creditedAt: at(30) }))).toEqual([]);
    // Neither a late commit nor a release can follow the credit.
    expect(decideWallet(credited.state, paid())).toEqual([]);
    expect(() => decideWallet(credited.state, releaseRefund("wfp_1", "wfr_1", "6.00"))).toThrow(
      "A paid refund cannot be released.",
    );
    // The refund is over. Sending the money to the card again needs a new refund.
    expect(evaluatePrepaidRefundReservation(credited.state, identity("wfp_1", "wfr_1", "6.00"))).toEqual({
      outcome: "refused",
      reason: "identity-conflict",
    });
    expect(run(credited.state, reserve("wfp_1", "wfr_2", "10.00")).events).toHaveLength(1);
  });

  it("returns the money beside spend holds and another refund of the same lot", () => {
    const busy = apply(committed, hold("hold_1", "2.00"), reserve("wfp_1", "wfr_2", "1.00"), {
      ...commit("wfp_1", "wfr_2", "1.00", "fact_2"),
      processorRefundReference: "re_2",
    } as WalletCommand);
    const credited = apply(busy, failed());
    expect(lot(credited, "wfp_1").refundedAmount).toBe("1.00");
    expect(credited.prepaidBalanceAmount).toBe("14.00");
    expect(prepaidLotUnreservedAmount(credited, lot(credited, "wfp_1"))).toBe("7.00");
    expect(credited.prepaidRefundReservations.map((reservation) => reservation.status)).toEqual([
      "credited",
      "committed",
    ]);
    expectPrepaidIsSound(credited);
  });

  it.each([
    ["no reservation", wallet, failed(), "failure-reservation-missing"],
    ["a reservation that was never committed", reserved, failed(), "failure-reservation-not-committed"],
    [
      "a released reservation",
      apply(reserved, releaseRefund("wfp_1", "wfr_1", "6.00")),
      failed(),
      "failure-reservation-not-committed",
    ],
    ["another amount", committed, failed({ amount: "7.00" }), "failure-reservation-mismatch"],
    ["another currency", committed, failed({ currencyCode: "eur" }), "failure-reservation-mismatch"],
    ["another funding", committed, failed({ fundingId: "wfp_2" }), "failure-reservation-mismatch"],
    ["another refund", committed, failed({ refundId: "wfr_9" }), "failure-reservation-mismatch"],
    [
      "another processor refund",
      committed,
      failed({ processorRefundReference: "re_other" }),
      "failure-reservation-mismatch",
    ],
    ["a commit that named no processor refund", apply(reserved, paid(null)), failed(), "failure-reservation-mismatch"],
  ])("records a failure for %s as an exception and credits nothing", (_name, state, command, reason) => {
    const before = state.prepaidBalanceAmount;
    const recorded = run(state, command);
    expect(recorded.events).toHaveLength(1);
    expect(recorded.events[0]).toMatchObject({
      type: "settlement.wallet.prepaid-refund-exception-recorded.v1",
      data: { reason, factId: "fact_failed_1" },
    });
    expect(recorded.state.prepaidBalanceAmount).toBe(before);
    expect(recorded.state.prepaidRefundReservations).toEqual(state.prepaidRefundReservations);
    // The same report is kept once.
    expect(decideWallet(recorded.state, command)).toEqual([]);
    expect(
      evaluatePrepaidRefundFailureCredit(recorded.state, {
        reservationId: "prr_wfp_1_wfr_1",
        fundingId: "wfp_1",
        refundId: "wfr_1",
        amount: "6.00",
        currencyCode: "usd",
        processorRefundReference: "re_1",
      }).outcome,
    ).not.toBe("credited");
  });

  it("credits a report that was first held back once its commit has arrived", () => {
    const early = apply(reserved, failed());
    expect(early.prepaidRefundExceptions).toHaveLength(1);
    const credited = apply(early, paid(), failed());
    expect(credited.prepaidRefundReservations[0]).toMatchObject({ status: "credited" });
    expect(credited.prepaidBalanceAmount).toBe("15.00");
  });

  it("leaves a lost dispute's taking as it was and returns only the refund's own money", () => {
    // Refund 6.00 paid, then the card payment is lost in full, then the refund fails.
    const disputed = apply(committed, lostDispute("dp_1", "wfp_1", "10.89"));
    const before = cents(disputed.prepaidBalanceAmount) + cents(disputed.availableBalanceAmount);
    const credited = apply(disputed, failed());
    expect(cents(credited.prepaidBalanceAmount) + cents(credited.availableBalanceAmount)).toBe(before + 600);
    expect(lot(credited, "wfp_1").refundedAmount).toBe("0.00");
    expectPrepaidIsSound(credited);
    // A disputed lot still never goes back to the card.
    expect(evaluatePrepaidRefundReservation(credited, identity("wfp_1", "wfr_3", "1.00"))).toEqual({
      outcome: "refused",
      reason: "unavailable",
    });
  });

  it("replays events written before this change to the same state", () => {
    const old = [
      ...decideWallet(reserved, commit("wfp_1", "wfr_1", "6.00")),
      ...decideWallet(apply(reserved), releaseRefund("wfp_1", "wfr_1", "6.00")),
    ];
    expect(old[0]!.data).not.toHaveProperty("processorRefundReference");
    expect(old[1]!.data).not.toHaveProperty("evidence");
    expect(evolveWallet(reserved, old[0]!).prepaidRefundReservations[0]).toEqual({
      reservationId: "prr_wfp_1_wfr_1",
      fundingId: "wfp_1",
      refundId: "wfr_1",
      amount: "6.00",
      status: "committed",
      reservedAt: at(6),
      settledAt: at(7),
    });
    expect(evolveWallet(reserved, old[1]!).prepaidRefundReservations[0]).toMatchObject({ status: "released" });
  });
});

describe("Prepaid Balance: refunds made outside Payments", () => {
  const settle = (
    changes: Partial<SettleOutsidePrepaidRefundsCommand> = {},
    held: Partial<SettleOutsidePrepaidRefundsCommand["held"]> = {},
  ): SettleOutsidePrepaidRefundsCommand => ({
    type: "SettleOutsidePrepaidRefunds",
    fundingId: "wfp_1",
    currencyCode: "usd",
    held: {
      reservationId: "prr_wfp_1_wfr_1",
      refundId: "wfr_1",
      amount: "80.00",
      providerRequestId: "req_refused",
      rejectionCode: "charge_already_refunded",
      absenceEvidenceId: "req_listed",
      ...held,
    },
    outsideRefunds: [{ processorRefundReference: "re_outside", amount: "30.00" }],
    reviewedAdjustmentEntryIds: [],
    settledAt: at(9),
    ...changes,
  });
  const debit = (id: string, extra: object = {}): WalletCommand =>
    ({
      type: "PostLedgerEntry",
      ledgerEntryId: id,
      kind: "adjustment",
      direction: "debit",
      amount: "5.00",
      currencyCode: "usd",
      fundsStatus: "available",
      postedAt: at(8),
      allowNegativeBalance: true,
      ...extra,
    }) as WalletCommand;
  const held = () => apply(initialWalletState, open, fund("wfp_1", "100.00"), reserve("wfp_1", "wfr_1", "80.00"));
  const refusal = (state: WalletState, command: SettleOutsidePrepaidRefundsCommand) => {
    // A refusal writes nothing at all.
    expect(run(state, command).events).toEqual([]);
    const plan = planOutsidePrepaidRefunds(state, command);
    return plan.outcome === "refused" ? plan.reason : plan.outcome;
  };

  it("takes the outside refund off its lot and gives the held refund's money back, together", () => {
    const { state, events } = run(held(), settle());

    expect(types(events)).toEqual([
      "settlement.wallet.prepaid-refund-released.v1",
      "settlement.wallet.prepaid-refund-reserved.v1",
      "settlement.wallet.prepaid-refund-committed.v1",
    ]);
    // 100.00 added, 30.00 already back on the card: 70.00 can be spent or refunded, none paid out.
    expect(state.prepaidBalanceAmount).toBe("70.00");
    expect(walletSpendableBalanceAmount(state)).toBe("70.00");
    expect(prepaidRefundableAmount(state)).toBe("70.00");
    expect(state.availableBalanceAmount).toBe("0.00");
    expect(lot(state, "wfp_1")).toMatchObject({ refundedAmount: "30.00" });
    expect(state.prepaidRefundReservations).toEqual([
      expect.objectContaining({ refundId: "wfr_1", status: "released" }),
      expect.objectContaining({
        refundId: outsidePrepaidRefundId("wfr_1", "re_outside"),
        status: "committed",
        amount: "30.00",
        processorRefundReference: "re_outside",
      }),
    ]);
    expectPrepaidIsSound(state);
    expect(evaluatePrepaidRefundReservation(state, identity("wfp_1", "wfr_2", "70.01"))).toMatchObject({
      outcome: "refused",
    });
    expect(evaluatePrepaidRefundReservation(state, identity("wfp_1", "wfr_2", "70.00"))).toMatchObject({
      outcome: "grant",
    });
  });

  it("changes nothing when it is asked for again, also after more has happened to the lot", () => {
    const settled = apply(held(), settle());
    const refunds = settle().outsideRefunds;
    expect(planOutsidePrepaidRefunds(settled, settle())).toEqual({ outcome: "settled", refunds });
    expect(run(settled, settle()).events).toEqual([]);
    const later = apply(settled, reserve("wfp_1", "wfr_2", "70.00"), commit("wfp_1", "wfr_2", "70.00", "fact_2"));
    expect(run(later, settle({ settledAt: at(20) })).events).toEqual([]);
    expect(planOutsidePrepaidRefunds(later, settle({ settledAt: at(20) }))).toEqual({ outcome: "settled", refunds });
  });

  it("answers an overlapping request with the refunds that came off, and takes no others off", () => {
    const settled = apply(held(), settle());
    const other = { processorRefundReference: "re_b", amount: "5.00" };
    for (const outsideRefunds of [[other], [...settle().outsideRefunds, other]]) {
      const command = settle({ outsideRefunds });
      expect(planOutsidePrepaidRefunds(settled, command)).toEqual({
        outcome: "settled",
        refunds: settle().outsideRefunds,
      });
      expect(run(settled, command).events).toEqual([]);
    }
  });

  it("keeps the processor's reference out of the ids an account sees", () => {
    const state = apply(held(), settle());
    for (const { refundId, reservationId } of state.prepaidRefundReservations) {
      expect(refundId + reservationId).not.toContain("re_outside");
    }
    expect(JSON.stringify(state.entries)).not.toContain("re_outside");
  });

  it("settles several outside refunds at once and beside another refund that is still set aside", () => {
    const state = apply(
      initialWalletState,
      open,
      fund("wfp_1", "100.00"),
      reserve("wfp_1", "wfr_1", "50.00"),
      reserve("wfp_1", "wfr_other", "20.00"),
      settle(
        {
          outsideRefunds: [
            { processorRefundReference: "re_a", amount: "30.00" },
            { processorRefundReference: "re_b", amount: "50.00" },
          ],
        },
        { amount: "50.00" },
      ),
    );
    expect(state.prepaidBalanceAmount).toBe("20.00");
    expect(walletSpendableBalanceAmount(state)).toBe("0.00");
    expect(state.prepaidRefundReservations.map((entry) => [entry.refundId, entry.status])).toEqual([
      ["wfr_1", "released"],
      ["wfr_other", "active"],
      [outsidePrepaidRefundId("wfr_1", "re_a"), "committed"],
      [outsidePrepaidRefundId("wfr_1", "re_b"), "committed"],
    ]);
    expectPrepaidIsSound(state);
  });

  it("refuses all of it when the lot cannot cover every outside refund", () => {
    const short = settle({
      outsideRefunds: [
        { processorRefundReference: "re_a", amount: "60.00" },
        { processorRefundReference: "re_b", amount: "40.01" },
      ],
    });
    expect(refusal(held(), short)).toBe("insufficient-unspent");
    // Spent added funds are gone: the outside refund cannot be taken from other money.
    const spent = apply(
      initialWalletState,
      open,
      earn("500.00"),
      fund("wfp_1", "100.00"),
      hold("hold_1", "75.00"),
      spend("led_spent", "75.00", "hold_1"),
      reserve("wfp_1", "wfr_1", "20.00"),
    );
    expect(refusal(spent, settle({}, { amount: "20.00" }))).toBe("insufficient-unspent");
  });

  it("refuses a reservation that is not the one held, or is held no longer", () => {
    expect(refusal(held(), settle({}, { amount: "79.00" }))).toBe("identity-conflict");
    expect(refusal(held(), settle({}, { reservationId: "prr_wfp_1_wfr_9", refundId: "wfr_9" }))).toBe(
      "identity-conflict",
    );
    expect(refusal(held(), settle({ fundingId: "wfp_2" }))).toBe("identity-conflict");
    expect(refusal(apply(held(), releaseRefund("wfp_1", "wfr_1", "80.00")), settle())).toBe("reservation-not-held");
    expect(refusal(apply(held(), commit("wfp_1", "wfr_1", "80.00")), settle())).toBe("reservation-not-held");
    // A second held refund cannot take the same outside refund off the lot again, alone or with another.
    const twice = apply(
      initialWalletState,
      open,
      fund("wfp_1", "100.00"),
      reserve("wfp_1", "wfr_1", "40.00"),
      reserve("wfp_1", "wfr_2", "10.00"),
      settle({}, { amount: "40.00" }),
    );
    const second = { reservationId: "prr_wfp_1_wfr_2", refundId: "wfr_2", amount: "10.00" };
    expect(refusal(twice, settle({}, second))).toBe("identity-conflict");
    const other = { processorRefundReference: "re_b", amount: "5.00" };
    expect(refusal(twice, settle({ outsideRefunds: [other, ...settle().outsideRefunds] }, second))).toBe(
      "identity-conflict",
    );
    // One the lot has not paid for yet ends the second, and each held refund keeps to its own.
    const both = apply(twice, settle({ outsideRefunds: [other] }, second));
    expect(planOutsidePrepaidRefunds(both, settle({ outsideRefunds: [other] }, second))).toEqual({
      outcome: "settled",
      refunds: [other],
    });
    expect(planOutsidePrepaidRefunds(both, settle({}, { amount: "40.00" }))).toEqual({
      outcome: "settled",
      refunds: settle().outsideRefunds,
    });
    expect(both.prepaidBalanceAmount).toBe("65.00");
  });

  it("refuses a lot with a lost dispute", () => {
    expect(refusal(apply(held(), lostDispute("dp_1", "wfp_1", "100.89")), settle())).toBe("unavailable");
  });

  it("refuses while a debit an operator posted since the funding has not been looked at", () => {
    const debited = apply(held(), debit("led_operator"));
    expect(refusal(debited, settle())).toBe("adjustment-review-required");
    const reviewed = settle({ reviewedAdjustmentEntryIds: ["led_operator"] });
    expect(types(run(debited, reviewed).events)).toHaveLength(3);
    // One posted after the look is not among them.
    expect(refusal(apply(debited, debit("led_later")), reviewed)).toBe("adjustment-review-required");
  });

  it("does not take a chargeback, a credit or a debit from before the funding for such a debit", () => {
    const state = apply(
      initialWalletState,
      open,
      debit("led_before", { postedAt: at(0) }),
      earn("50.00"),
      fund("wfp_1", "100.00"),
      reserve("wfp_1", "wfr_1", "80.00"),
      debit("led_chargeback_1", { orderId: "ord_1", paymentId: "pay_1" }),
      debit("led_credit", { direction: "credit" }),
    );
    expect(debitAdjustmentEntriesSince(state, at(1))).toEqual([]);
    expect(planOutsidePrepaidRefunds(state, settle())).toMatchObject({ outcome: "apply" });
  });

  it("asks for each outside refund by name, once, with an amount", () => {
    const outside =
      (...outsideRefunds: SettleOutsidePrepaidRefundsCommand["outsideRefunds"]) =>
      () =>
        decideWallet(held(), settle({ outsideRefunds }));
    expect(outside()).toThrow("Settling outside refunds must name each of them once.");
    expect(
      outside(
        { processorRefundReference: "re_a", amount: "1.00" },
        { processorRefundReference: " re_a ", amount: "1.00" },
      ),
    ).toThrow("Settling outside refunds must name each of them once.");
    expect(outside({ processorRefundReference: " ", amount: "1.00" })).toThrow();
  });

  it("rebuilds the same state from the events it wrote", () => {
    const commands = [open, fund("wfp_1", "100.00"), reserve("wfp_1", "wfr_1", "80.00"), settle()];
    let state = initialWalletState;
    const stream: WalletEvent[] = [];
    for (const command of commands) {
      const next = run(state, command);
      state = next.state;
      stream.push(...next.events);
    }
    expect((JSON.parse(JSON.stringify(stream)) as WalletEvent[]).reduce(evolveWallet, initialWalletState)).toEqual(
      state,
    );
  });
});
