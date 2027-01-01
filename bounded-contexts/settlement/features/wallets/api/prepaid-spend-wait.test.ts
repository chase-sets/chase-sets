import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { AccountId, LedgerEntryId } from "@chase-sets/primitives/typed-ids";
import { createChannelLabelFunding } from "./channel-label-funding";
import { createPrepaidHoldingsReader, type PrepaidSpendWaitPort } from "./prepaid-spend-wait";
import { createWalletRuntime } from "./runtime";

const account = "acc_buyer" as AccountId;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: account as never },
};
const CAPTURED = "2026-12-28T10:00:00.000Z";
const HOUR = 60 * 60 * 1000;
const after = (ms: number, from = CAPTURED) => new Date(Date.parse(from) + ms).toISOString();

/** 72 hours after capture for every funding, as Payments answers for a new account. */
const newAccount: PrepaidSpendWaitPort = {
  spendableAt: async ({ fundings }) =>
    new Map(fundings.map(({ fundingId, capturedAt }) => [fundingId, after(72 * HOUR, capturedAt)])),
};

function setup(prepaidSpendWait: PrepaidSpendWaitPort | undefined = newAccount) {
  const { eventStore } = createInMemoryEventStore();
  const over = (port: PrepaidSpendWaitPort | undefined) =>
    createWalletRuntime({
      eventStore,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
      db: { query: async () => ({ rows: [] }) } as never,
      prepaidBalanceEnabled: () => true,
      prepaidSpendWait: port,
    });
  const wallets = over(prepaidSpendWait);
  return {
    wallets,
    over,
    fund: (fundingId: string, requestedAmount: string, capturedAt = CAPTURED) =>
      wallets.creditPrepaidFunding(
        {
          accountId: account,
          fundingId,
          requestedAmount,
          feeAmount: "0.00",
          grossAmount: requestedAmount,
          currencyCode: "usd",
          capturedAt,
        },
        context,
      ),
    earn: (amount: string) =>
      wallets.postEntry(
        { accountId: account, ledgerEntryId: "led_sale" as LedgerEntryId, kind: "sale", direction: "credit", amount },
        context,
      ),
    hold: async (holdId: string, amount: string, placedAt: string) =>
      (await wallets.placeSpendHold({ accountId: account, holdId, amount, placedAt }, context)).heldAmount,
    refund: (fundingId: string, amount: string) =>
      wallets.reservePrepaidRefund(
        { accountId: account, fundingId, refundId: "wfr_one", amount, currencyCode: "usd" },
        context,
      ),
  };
}

describe("added money that is still waiting", () => {
  it("cannot be held for a purchase until the wait is over, to the millisecond", async () => {
    const w = setup();
    await w.fund("wfp_one", "50.00");
    expect(await w.hold("hold_early", "10.00", after(72 * HOUR - 1))).toBe("0.00");
    expect(await w.hold("hold_due", "10.00", after(72 * HOUR))).toBe("10.00");
  });

  it("leaves older added money and earnings to spend, and nothing of itself", async () => {
    const w = setup();
    await w.fund("wfp_old", "20.00", after(-100 * HOUR));
    await w.fund("wfp_new", "50.00");
    await w.earn("5.00");
    expect(await w.hold("hold_one", "60.00", after(HOUR))).toBe("25.00");
    expect((await w.wallets.loadWalletState(account)).spendHolds[0]).toMatchObject({
      prepaidPortions: [{ fundingId: "wfp_old", amount: "20.00" }],
    });
  });

  it("pays for no channel label before its time, and is not offered for one", async () => {
    const w = setup();
    await w.fund("wfp_one", "50.00");
    const purchase = {
      context,
      sellerAccountId: account,
      operationId: "op",
      orderReferences: ["A-1"],
      amountCents: 500,
    };
    const early = createChannelLabelFunding(w.wallets, () => new Date(after(HOUR)));
    expect((await early.source(account)).availableCents).toBe(0);
    expect(await early.reserve({ ...purchase, currency: "USD" })).toBe("insufficient");
    const due = createChannelLabelFunding(w.wallets, () => new Date(after(72 * HOUR)));
    expect((await due.source(account)).availableCents).toBe(5000);
    expect(await due.reserve({ ...purchase, currency: "USD" })).toBe("held");
  });

  it("belongs to the account: it can go back to the card and counts as held", async () => {
    const w = setup();
    await w.fund("wfp_one", "50.00");
    expect(await w.refund("wfp_one", "20.00")).toMatchObject({ outcome: "reserved" });
    expect(await createPrepaidHoldingsReader(w.wallets).read(account)).toEqual([
      { fundingId: "wfp_one", remainingAmount: "50.00" },
    ]);
    // What is on its way to the card is not waiting to be spent.
    expect(await w.wallets.getSpendableBalance(account, after(HOUR))).toEqual({
      currencyCode: "usd",
      spendableAmount: "0.00",
      waiting: [{ fundingId: "wfp_one", amount: "30.00", spendableAt: after(72 * HOUR) }],
    });
  });

  it("is taken back by a lost dispute like any other added money", async () => {
    const w = setup();
    await w.fund("wfp_one", "50.00");
    await w.wallets.recordPrepaidDisputeLost(
      {
        accountId: account,
        fundingId: "wfp_one",
        disputeId: "dp_one",
        disputeAmount: "50.00",
        disputeFeeAmount: "15.00",
        currencyCode: "usd",
        recordedAt: after(HOUR),
      },
      context,
    );
    const state = await w.wallets.loadWalletState(account);
    expect(state.prepaidBalanceAmount).toBe("0.00");
    expect(state.availableBalanceAmount).toBe("-15.00");
    expect((await w.wallets.getSpendableBalance(account, after(HOUR))).waiting).toEqual([]);
  });

  it("stays spendable where a hold set it aside before the rule existed", async () => {
    const w = setup();
    await w.fund("wfp_one", "50.00");
    const unruled = w.over({
      spendableAt: async ({ fundings }) => new Map(fundings.map((f) => [f.fundingId, f.capturedAt])),
    });
    await unruled.reserveSpendHold(
      { accountId: account, holdId: "hold_before", amount: "30.00", currencyCode: "usd", placedAt: after(HOUR) },
      context,
    );
    // The same hold asked for again under the rule is the hold it already is.
    expect(await w.hold("hold_before", "30.00", after(2 * HOUR))).toBe("30.00");
    await w.wallets.chargeSpendHold(
      {
        accountId: account,
        holdId: "hold_before",
        ledgerEntryId: "led_charge" as LedgerEntryId,
        amount: "30.00",
        currencyCode: "usd",
        reason: "channel-label-purchased",
        description: "Shipping label",
        chargedAt: after(2 * HOUR),
      },
      context,
    );
    const state = await w.wallets.loadWalletState(account);
    expect(state.availableBalanceAmount).toBe("0.00");
    expect(state.prepaidBalanceAmount).toBe("20.00");
    expect((await w.wallets.getSpendableBalance(account, after(2 * HOUR))).waiting).toMatchObject([
      { amount: "20.00" },
    ]);
  });

  it("covers a purchase that has already happened before the account owes for it", async () => {
    const w = setup();
    await w.fund("wfp_one", "50.00");
    await w.wallets.postEntry(
      {
        accountId: account,
        ledgerEntryId: "led_postage" as LedgerEntryId,
        kind: "platform-purchase",
        direction: "debit",
        amount: "4.00",
        allowNegativeBalance: true,
        spendFromPrepaid: true,
        postedAt: after(HOUR),
      },
      context,
    );
    const state = await w.wallets.loadWalletState(account);
    expect(state.availableBalanceAmount).toBe("0.00");
    expect(state.prepaidBalanceAmount).toBe("46.00");
  });

  it("waits when it is credited while a purchase is being decided", async () => {
    const w = setup();
    await w.fund("wfp_old", "10.00", after(-100 * HOUR));
    const racing = w.over({
      spendableAt: async (request) => {
        await w.fund("wfp_new", "50.00");
        return newAccount.spendableAt(request);
      },
    });
    const { heldAmount } = await racing.placeSpendHold(
      { accountId: account, holdId: "hold_race", amount: "40.00", placedAt: after(200 * HOUR) },
      context,
    );
    expect(heldAmount).toBe("10.00");
  });

  it("cannot be spent at all where nobody can say when it may be", async () => {
    const w = setup();
    await w.fund("wfp_one", "50.00");
    const unbound = w.over(undefined);
    expect(await unbound.getSpendableBalance(account, after(1000 * HOUR))).toMatchObject({
      spendableAmount: "0.00",
      waiting: [{ amount: "50.00", spendableAt: null }],
    });
    const { heldAmount } = await unbound.placeSpendHold(
      { accountId: account, holdId: "hold_unbound", amount: "1.00", placedAt: after(1000 * HOUR) },
      context,
    );
    expect(heldAmount).toBe("0.00");
  });

  it("asks nobody for a wallet without added money", async () => {
    const spendableAt = vi.fn();
    const w = setup({ spendableAt });
    await w.earn("5.00");
    expect(await w.hold("hold_one", "3.00", after(HOUR))).toBe("3.00");
    expect(await w.wallets.getSpendableBalance(account, after(HOUR))).toEqual({
      currencyCode: "usd",
      spendableAmount: "2.00",
      waiting: [],
    });
    expect(spendableAt).not.toHaveBeenCalled();
  });
});
