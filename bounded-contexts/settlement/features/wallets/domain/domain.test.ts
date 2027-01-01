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

describe("a refund debit for a sale that is still pending", () => {
  const at = "2026-04-05T00:00:00.000Z";
  type Command = Parameters<typeof decideWallet>[1];
  type Entry = Extract<Command, { type: "PostLedgerEntry" }>;
  const entry = (id: string, kind: Entry["kind"], amount: string, more: Partial<Entry> = {}): Entry => ({
    type: "PostLedgerEntry",
    ledgerEntryId: id as never,
    kind,
    direction: kind === "refund" ? "debit" : "credit",
    amount,
    currencyCode: "usd",
    fundsStatus: kind === "refund" ? "available" : "pending",
    orderId: "ord_1" as never,
    paymentId: "pay_1" as never,
    postedAt: at,
    allowNegativeBalance: true,
    ...more,
  });
  const other = { orderId: null, paymentId: null, fundsStatus: "available" } as const;
  const open: Command = {
    type: "OpenWallet",
    accountId: "acc_seller" as never,
    currencyCode: "usd",
    openedAt: "2026-04-01T00:00:00.000Z",
  };
  const sale = [entry("led_sale", "sale", "27.72"), entry("led_shipping", "rebate", "0.32")];
  const summary = (state: ReturnType<typeof applyCommands>) => ({
    pending: state.pendingBalanceAmount,
    available: state.availableBalanceAmount,
    standing: state.negativeBalanceStatus,
    since: state.negativeBalanceStartedAt,
  });
  const good = { standing: "in-good-standing", since: null };

  it("is paid from that sale in one write when the refund is full", () => {
    const sold = applyCommands([open, ...sale]);
    const events = decideWallet(sold, entry("led_refund", "refund", "28.04"));
    expect(events.map(({ type, data }) => [type, "ledgerEntryId" in data ? data.ledgerEntryId : null])).toEqual([
      ["settlement.wallet.ledger-entry-available-recorded", "led_sale"],
      ["settlement.wallet.ledger-entry-available-recorded", "led_shipping"],
      ["settlement.wallet.ledger-entry-posted", "led_refund"],
    ]);
    const refunded = events.reduce(evolveWallet, sold);
    expect(summary(refunded)).toEqual({ pending: "0.00", available: "0.00", ...good });

    // The release job may still have the credits on its list, and the refund may be delivered again.
    expect(
      decideWallet(refunded, { type: "MarkLedgerEntryAvailable", ledgerEntryId: "led_sale" as never, availableAt: at }),
    ).toEqual([]);
    expect(() => decideWallet(refunded, entry("led_refund", "refund", "28.04"))).toThrow(
      "Ledger entry has already been posted.",
    );
  });

  it("frees nothing for a refund that was already posted", () => {
    // As an earlier release left it: the debit is there and the sale is still pending.
    const sold = applyCommands([open, entry("led_refund", "refund", "28.04"), ...sale]);
    expect(summary(sold)).toMatchObject({ pending: "28.04", available: "-28.04" });
    expect(() => decideWallet(sold, entry("led_refund", "refund", "28.04"))).toThrow(
      "Ledger entry has already been posted.",
    );
  });

  it("frees the sale with the refund that completes it, and nothing before", () => {
    // As an earlier release left it: the first part came out of available balance.
    const partly = applyCommands([open, entry("led_part", "refund", "9.04"), ...sale]);
    expect(summary(partly)).toMatchObject({ pending: "28.04", available: "-9.04", standing: "negative" });
    const events = decideWallet(partly, entry("led_rest", "refund", "19.00"));
    expect(events.map(({ type }) => type.replace("settlement.wallet.", ""))).toEqual([
      "ledger-entry-available-recorded",
      "ledger-entry-available-recorded",
      "ledger-entry-posted",
      "negative-balance-recovered",
    ]);
    expect(summary(events.reduce(evolveWallet, partly))).toEqual({ pending: "0.00", available: "0.00", ...good });
  });

  it("counts a part of the sale that was available from the start", () => {
    const sold = applyCommands([
      open,
      entry("led_sale", "sale", "10.00", { fundsStatus: "available" }),
      entry("led_sale_pending", "sale", "18.04"),
      entry("led_refund", "refund", "28.04"),
    ]);
    expect(summary(sold)).toEqual({ pending: "0.00", available: "0.00", ...good });
  });

  it.each([
    ["another order", { orderId: "ord_2" as never }],
    ["another payment", { paymentId: "pay_2" as never }],
    ["no order", { orderId: null }],
    ["a dispute", { kind: "adjustment" as const }],
  ])("leaves the sale pending for a debit of %s", (_name, more) => {
    const state = applyCommands([open, ...sale, entry("led_debit", "refund", "28.04", more)]);
    expect(summary(state)).toMatchObject({ pending: "28.04", available: "-28.04" });
  });

  it.each(["negative", "collections"])("does not touch the standing of a wallet that stays in debt: %s", (standing) => {
    const owing = applyCommands([
      open,
      entry("led_debt", "refund", "200.00", { orderId: "ord_old" as never, postedAt: "2026-04-02T00:00:00.000Z" }),
      ...sale,
      ...(standing === "collections"
        ? [
            {
              type: "EvaluateNegativeBalanceCollections",
              collectionsThresholdAmount: "100.00",
              collectionsGracePeriodDays: 14,
              evaluatedAt: "2026-04-20T00:00:00.000Z",
            } as const,
          ]
        : []),
    ]);
    const before = summary(owing);
    expect(before).toMatchObject({ available: "-200.00", standing, since: "2026-04-02T00:00:00.000Z" });

    // Larger than the debt while it is freed, so that the balance in between would be above zero.
    const large = [entry("led_big", "sale", "500.00", { orderId: "ord_big" as never })].reduce(
      (state, command) => decideWallet(state, command).reduce(evolveWallet, state),
      owing,
    );
    const events = decideWallet(large, entry("led_big_refund", "refund", "500.00", { orderId: "ord_big" as never }));
    expect(events.map(({ type }) => type.replace("settlement.wallet.", ""))).toEqual([
      "ledger-entry-available-recorded",
      "ledger-entry-posted",
    ]);
    const after = events.reduce(evolveWallet, large);
    expect(summary(after)).toEqual(before);
    expect(after.collectionsEscalatedAt).toBe(owing.collectionsEscalatedAt);
  });

  it("leaves a payout of other money that is under way alone, whether it arrives or comes back", () => {
    const paying = applyCommands([
      open,
      entry("led_other", "sale", "50.00", other),
      entry("led_payout", "payout", "50.00", { ...other, direction: "debit", payoutId: "pyo_1" as never }),
      ...sale,
    ]);
    const refunded = decideWallet(paying, entry("led_refund", "refund", "28.04")).reduce(evolveWallet, paying);
    expect(summary(refunded)).toEqual({ pending: "0.00", available: "0.00", ...good });
    const returned = entry("led_payout_back", "payout-reversal", "50.00", { ...other, payoutId: "pyo_1" as never });
    expect(summary(decideWallet(refunded, returned).reduce(evolveWallet, refunded))).toEqual({
      pending: "0.00",
      available: "50.00",
      ...good,
    });
  });

  it("still leaves a debt when the sale was already paid out", () => {
    const paidOut = applyCommands([
      open,
      entry("led_sale", "sale", "28.04", { fundsStatus: "available" }),
      entry("led_payout", "payout", "28.04", { ...other, direction: "debit", payoutId: "pyo_1" as never }),
      entry("led_refund", "refund", "28.04"),
    ]);
    expect(summary(paidOut)).toMatchObject({ pending: "0.00", available: "-28.04", standing: "negative" });
  });

  describe("posted as pending, against the sale's own pending money", () => {
    const pending = { fundsStatus: "pending" } as const;
    const release = (id: string): Command => ({
      type: "MarkLedgerEntryAvailable",
      ledgerEntryId: id as never,
      availableAt: at,
    });
    /** Each event without its prefix, with the entry it names and the direction a release carries. */
    const told = (events: ReturnType<typeof decideWallet>) =>
      events.map(({ type, data }) =>
        [
          type.replace("settlement.wallet.", ""),
          "ledgerEntryId" in data ? data.ledgerEntryId : "",
          "direction" in data ? data.direction : "",
        ].join(" "),
      );
    const freed = "ledger-entry-available-recorded";

    it("clears with the sale in one write", () => {
      const sold = applyCommands([
        open,
        entry("led_own", "sale", "0.32", other),
        entry("led_sale", "sale", "10.04"),
        entry("led_refund", "refund", "3.00", pending),
      ]);
      expect(summary(sold)).toEqual({ pending: "7.04", available: "0.32", ...good });
      const events = decideWallet(sold, release("led_sale"));
      expect(events).toEqual([
        {
          type: "settlement.wallet.ledger-entry-available-recorded",
          data: { accountId: "acc_seller", ledgerEntryId: "led_sale", amount: "10.04", availableAt: at },
        },
        {
          type: "settlement.wallet.ledger-entry-available-recorded",
          data: {
            accountId: "acc_seller",
            ledgerEntryId: "led_refund",
            amount: "3.00",
            availableAt: at,
            direction: "debit",
          },
        },
      ]);
      const cleared = events.reduce(evolveWallet, sold);
      expect(summary(cleared)).toEqual({ pending: "0.00", available: "7.36", ...good });
      expect(cleared.entries.map((posted) => [posted.fundsStatus, posted.availableAt])).toEqual([
        ["available", null],
        ["available", at],
        ["available", at],
      ]);
      expect([cleared.totalCreditedAmount, cleared.totalDebitedAmount]).toEqual(["10.36", "3.00"]);
      expect(decideWallet(cleared, release("led_sale"))).toEqual([]);
      expect(decideWallet(cleared, release("led_refund"))).toEqual([]);
    });

    it.each(["led_sale", "led_shipping"])("clears every credit of the order, whichever is due: %s", (due) => {
      const sold = applyCommands([
        open,
        entry("led_shipping", "rebate", "1.04"),
        entry("led_first", "refund", "4.50", pending),
        entry("led_sale", "sale", "9.00"),
        entry("led_second", "refund", "5.00", pending),
      ]);
      const events = decideWallet(sold, release(due));
      expect(told(events)).toEqual([
        `${freed} led_shipping `,
        `${freed} led_sale `,
        `${freed} led_first debit`,
        `${freed} led_second debit`,
      ]);
      expect(summary(events.reduce(evolveWallet, sold))).toEqual({ pending: "0.00", available: "0.54", ...good });
    });

    it.each([
      ["stays in debt", "5.00", "-0.96", []],
      ["pays its debt", "4.04", "0.00", ["negative-balance-recovered  "]],
    ])("judges the wallet by what is left after the refund: it %s", (_case, debt, available, standing) => {
      const owing = applyCommands([
        open,
        entry("led_debt", "refund", debt, { orderId: "ord_old" as never }),
        entry("led_sale", "sale", "10.04"),
        entry("led_refund", "refund", "6.00", pending),
      ]);
      const events = decideWallet(owing, release("led_sale"));
      expect(told(events)).toEqual([`${freed} led_sale `, `${freed} led_refund debit`, ...standing]);
      expect(events.reduce(evolveWallet, owing).availableBalanceAmount).toBe(available);
    });

    it("says so when the refunds are larger than what clears", () => {
      const sold = applyCommands([
        open,
        entry("led_sale", "sale", "2.00"),
        entry("led_refund", "refund", "3.00", pending),
      ]);
      const events = decideWallet(sold, release("led_sale"));
      expect(events.at(-1)).toEqual({
        type: "settlement.wallet.negative-balance-entered",
        data: { accountId: "acc_seller", balanceAmount: "-1.00", enteredAt: at },
      });
    });

    it.each<[string, Partial<Entry>]>([
      ["another order", { orderId: "ord_2" as never }],
      ["another payment", { paymentId: "pay_2" as never }],
      ["no order", { orderId: null }],
      ["a dispute", { kind: "adjustment" }],
    ])("leaves a pending debit of %s where it is", (_name, more) => {
      const sold = applyCommands([open, ...sale, entry("led_debit", "refund", "3.00", { ...pending, ...more })]);
      const events = decideWallet(sold, release("led_sale"));
      expect(told(events)).toEqual([`${freed} led_sale `]);
      expect(summary(events.reduce(evolveWallet, sold))).toMatchObject({ pending: "-2.68", available: "27.72" });
    });

    it("cannot be released by itself", () => {
      const sold = applyCommands([open, ...sale, entry("led_refund", "refund", "3.00", pending)]);
      expect(() => decideWallet(sold, release("led_refund"))).toThrow(
        "Only pending credit entries can become available.",
      );
    });

    it("clears before the refund that completes it is paid", () => {
      const partly = applyCommands([open, ...sale, entry("led_part", "refund", "9.04", pending)]);
      expect(summary(partly)).toEqual({ pending: "19.00", available: "0.00", ...good });
      const events = decideWallet(partly, entry("led_rest", "refund", "19.00"));
      expect(told(events)).toEqual([
        `${freed} led_sale `,
        `${freed} led_shipping `,
        `${freed} led_part debit`,
        "ledger-entry-posted led_rest debit",
      ]);
      expect(summary(events.reduce(evolveWallet, partly))).toEqual({ pending: "0.00", available: "0.00", ...good });
    });

    it.each([undefined, "debit"] as const)("stops at a clearance that records a negative amount: %s", (direction) => {
      const sold = applyCommands([open, ...sale]);
      const damaged = {
        type: "settlement.wallet.ledger-entry-available-recorded",
        data: {
          accountId: "acc_seller" as never,
          ledgerEntryId: "led_sale" as never,
          amount: "-3.00",
          availableAt: at,
          ...(direction ? { direction } : {}),
        },
      } as const;
      expect(() => evolveWallet(sold, damaged)).toThrow();
    });
  });

  describe("when it refunds only part of the sale", () => {
    const own = entry("led_own", "sale", "0.32", other);
    const release = (id: string): Command => ({
      type: "MarkLedgerEntryAvailable",
      ledgerEntryId: id as never,
      availableAt: at,
    });
    const posted = (events: ReturnType<typeof decideWallet>) =>
      events.map(({ type, data }) =>
        "fundsStatus" in data
          ? `${data.ledgerEntryId} ${data.direction} ${data.amount} ${data.fundsStatus}`
          : type.replace("settlement.wallet.", ""),
      );
    /** Posts each refund in turn and says what it recorded and what the wallet then has, pending and available. */
    const refunding = (state: WalletState, ...refunds: readonly Entry[]) =>
      refunds.reduce<{ state: WalletState; told: (string | string[])[] }>(
        ({ state, told }, refund) => {
          const events = decideWallet(state, refund);
          const next = events.reduce(evolveWallet, state);
          const { pendingBalanceAmount, availableBalanceAmount } = next;
          return { state: next, told: [...told, posted(events), `${pendingBalanceAmount} ${availableBalanceAmount}`] };
        },
        { state, told: [] },
      );

    it("comes out of the sale's pending money, and the rest clears with the sale", () => {
      const sold = applyCommands([open, own, entry("led_sale", "sale", "10.04")]);
      const { state, told } = refunding(sold, entry("led_refund", "refund", "3.00"));
      expect(told).toEqual([["led_refund debit 3.00 pending"], "7.04 0.32"]);
      expect(summary(state)).toMatchObject(good);
      expect(() => decideWallet(state, entry("led_refund", "refund", "3.00"))).toThrow(
        "Ledger entry has already been posted.",
      );
      const cleared = decideWallet(state, release("led_sale")).reduce(evolveWallet, state);
      expect(summary(cleared)).toEqual({ pending: "0.00", available: "7.36", ...good });
    });

    it("takes each further part from what is left, until the refunds add up to the sale", () => {
      const sold = applyCommands([open, own, entry("led_sale", "sale", "10.04")]);
      const { state, told } = refunding(
        sold,
        entry("led_a", "refund", "3.00"),
        entry("led_b", "refund", "4.00"),
        entry("led_c", "refund", "3.04"),
      );
      expect(told).toEqual([
        ["led_a debit 3.00 pending"],
        "7.04 0.32",
        ["led_b debit 4.00 pending"],
        "3.04 0.32",
        [...Array<string>(3).fill("ledger-entry-available-recorded"), "led_c debit 3.04 available"],
        "0.00 0.32",
      ]);
      expect(summary(state)).toMatchObject(good);
    });

    it("counts the sale and its shipping together", () => {
      const sold = applyCommands([
        open,
        own,
        entry("led_sale", "sale", "9.00"),
        entry("led_shipping", "rebate", "1.04"),
      ]);
      const { state, told } = refunding(sold, entry("led_refund", "refund", "9.50"));
      expect(told).toEqual([["led_refund debit 9.50 pending"], "0.54 0.32"]);
      const events = decideWallet(state, release("led_shipping"));
      expect(events.map(({ type }) => type)).toEqual(
        Array(3).fill("settlement.wallet.ledger-entry-available-recorded"),
      );
      expect(summary(events.reduce(evolveWallet, state))).toEqual({ pending: "0.00", available: "0.86", ...good });
    });

    it("takes from available balance only what the sale's pending money does not cover", () => {
      const sold = applyCommands([
        open,
        entry("led_sale", "sale", "9.00", { fundsStatus: "available" }),
        entry("led_shipping", "rebate", "1.04"),
      ]);
      const { state, told } = refunding(sold, entry("led_refund", "refund", "3.00"));
      expect(told).toEqual([["led_refund_pending debit 1.04 pending", "led_refund debit 1.96 available"], "0.00 7.04"]);
      expect(state.totalDebitedAmount).toBe("3.00");
      expect(() => decideWallet(state, entry("led_refund", "refund", "3.00"))).toThrow(
        "Ledger entry has already been posted.",
      );
      const cleared = decideWallet(state, release("led_shipping")).reduce(evolveWallet, state);
      expect(summary(cleared)).toEqual({ pending: "0.00", available: "7.04", ...good });
      // Without an allowance the whole refund is refused, and its pending part is not posted either.
      const spent = applyCommands([
        open,
        entry("led_sale", "sale", "9.00", { fundsStatus: "available" }),
        entry("led_shipping", "rebate", "1.04"),
        entry("led_payout", "payout", "9.00", { ...other, direction: "debit", payoutId: "pyo_1" as never }),
      ]);
      expect(() => decideWallet(spent, entry("led_refund", "refund", "3.00", { allowNegativeBalance: false }))).toThrow(
        "Available balance is too low for this ledger entry.",
      );
      expect(posted(decideWallet(spent, entry("led_refund", "refund", "3.00")))).toEqual([
        "led_refund_pending debit 1.04 pending",
        "led_refund debit 1.96 available",
        "negative-balance-entered",
      ]);
    });

    it.each<[string, Partial<Entry>]>([
      ["another order of the payment", { orderId: "ord_2" as never }],
      ["another payment", { paymentId: "pay_2" as never }],
      ["no order", { orderId: null }],
      ["a dispute", { kind: "adjustment" }],
    ])("leaves the sale's pending money alone for a debit of %s", (_name, more) => {
      const sold = applyCommands([open, ...sale]);
      const { told } = refunding(sold, entry("led_debit", "refund", "3.00", more));
      expect(told).toEqual([["led_debit debit 3.00 available", "negative-balance-entered"], "28.04 -3.00"]);
    });

    it("neither ends nor renews a debt the wallet already has", () => {
      const owing = applyCommands([
        open,
        entry("led_debt", "refund", "5.00", { orderId: "ord_old" as never, postedAt: "2026-04-02T00:00:00.000Z" }),
        ...sale,
      ]);
      const before = summary(owing);
      const { state, told } = refunding(owing, entry("led_refund", "refund", "3.00"));
      expect(told).toEqual([["led_refund debit 3.00 pending"], "25.04 -5.00"]);
      expect(summary(state)).toEqual({ ...before, pending: "25.04" });
    });

    it("does not take again what an earlier release already took from available balance", () => {
      // As that release left it: 3.00 is gone from available balance and the whole sale is pending.
      const sold = applyCommands([open, entry("led_refund", "refund", "3.00"), ...sale]);
      expect(() => decideWallet(sold, entry("led_refund", "refund", "3.00"))).toThrow(
        "Ledger entry has already been posted.",
      );
      const { state, told } = refunding(sold, entry("led_next", "refund", "4.00"));
      expect(told).toEqual([["led_next debit 4.00 pending"], "24.04 -3.00"]);
      const cleared = decideWallet(state, release("led_sale")).reduce(evolveWallet, state);
      expect(summary(cleared)).toMatchObject({ pending: "0.00", available: "21.04" });
    });

    it("adds up when a dispute for the rest is lost before the order clears", () => {
      const sold = applyCommands([open, own, entry("led_sale", "sale", "10.04")]);
      const dispute = entry("led_dispute", "adjustment", "7.04", { direction: "debit", fundsStatus: "available" });
      const { state, told } = refunding(sold, entry("led_refund", "refund", "3.00"), dispute);
      expect(told.filter((line) => typeof line === "string")).toEqual(["7.04 0.32", "7.04 -6.72"]);
      const cleared = decideWallet(state, release("led_sale")).reduce(evolveWallet, state);
      expect(summary(cleared)).toMatchObject({ pending: "0.00", available: "0.32", standing: "in-good-standing" });
    });
  });
});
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
    ).toThrow("Available balance is too low for this payout.");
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

    describe("earnings a hold reserved", () => {
      type Entry = Extract<Parameters<typeof decideWallet>[1], { type: "PostLedgerEntry" }>;
      const opened = walletWithAvailableCredit("50.00");
      const held = decideWallet(opened, place).reduce(evolveWallet, opened);
      const debit = (kind: Entry["kind"], amount: string, more: Partial<Entry> = {}): Entry => ({
        type: "PostLedgerEntry",
        ledgerEntryId: `led_${kind}` as never,
        kind,
        direction: "debit",
        amount,
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: "2026-04-02T00:03:00.000Z",
        ...more,
      });
      const payoutId = "pyo_1" as never;

      it.each(["payout", "fee"] as const)("are not taken by a payout's %s debit", (kind) => {
        expect(() => decideWallet(held, debit(kind, "30.01", { payoutId }))).toThrow(
          "Wallet balance is reserved for an in-flight checkout and is not yet payable.",
        );
        expect(() => decideWallet(held, debit(kind, "50.01", { payoutId }))).toThrow(
          "Available balance is too low for this payout.",
        );
        const paid = decideWallet(held, debit(kind, "30.00", { payoutId })).reduce(evolveWallet, held);
        expect(paid).toMatchObject({ availableBalanceAmount: "20.00", heldBalanceAmount: "20.00" });
      });

      it("are not taken by the fee once the payout itself took the rest", () => {
        const paid = decideWallet(held, debit("payout", "30.00", { payoutId })).reduce(evolveWallet, held);
        expect(() => decideWallet(paid, debit("fee", "0.01", { payoutId }))).toThrow("is not yet payable");
      });

      it("can be paid out when the hold has ended", () => {
        const released = decideWallet(held, retire).reduce(evolveWallet, held);
        expect(decideWallet(released, debit("payout", "50.00", { payoutId }))).toHaveLength(1);
      });

      it.each([
        ["a refund", debit("refund", "60.00", { allowNegativeBalance: true })],
        ["a lost dispute", debit("adjustment", "60.00", { allowNegativeBalance: true })],
        ["an approved correction", debit("adjustment", "60.00", { allowNegativeBalance: true })],
        ["postage", debit("platform-purchase", "60.00", { allowNegativeBalance: true })],
        ["a correction within the balance", debit("adjustment", "40.00")],
        ["a fee that is not a payout's", debit("fee", "40.00")],
      ])("can still be taken by %s", (_name, command) => {
        expect(decideWallet(held, command)[0]).toMatchObject({ type: "settlement.wallet.ledger-entry-posted" });
      });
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
