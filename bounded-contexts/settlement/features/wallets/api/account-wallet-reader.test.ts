import { describe, expect, it, vi } from "vitest";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { AccountId, LedgerEntryId } from "@chase-sets/primitives/typed-ids";
import { createAccountWalletReader } from "./account-wallet-reader";
import { createWalletRuntime } from "./runtime";
import { noPrepaidSpendWait } from "../tests/prepaid-spend-wait.test-data";

const SELLER = "acc_seller" as AccountId;
const AT = "2026-12-01T00:00:00.000Z";
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: SELLER as never },
};
const EMPTY = {
  currencyCode: "usd",
  available: "0.00",
  pending: "0.00",
  prepaid: "0.00",
  unfinished: false,
  payoutUnderWay: false,
};

function setup() {
  const wallets = createWalletRuntime({
    eventStore: createInMemoryEventStore().eventStore,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: { query: async () => ({ rows: [] }) } as never,
    prepaidBalanceEnabled: () => true,
    prepaidSpendWait: noPrepaidSpendWait,
  });
  const waitingFundingFacts = vi.fn(async (_accountId: string) => false);
  const unfinishedPayouts = vi.fn(async (payoutIds: readonly string[]) => ({
    underWay: payoutIds.length > 0,
    failed: false,
  }));
  const post = (id: string, amount: string, options: object = {}) =>
    wallets.postEntry(
      {
        accountId: SELLER,
        ledgerEntryId: id as LedgerEntryId,
        kind: "sale",
        direction: "credit",
        amount,
        fundsStatus: "available",
        postedAt: AT,
        ...options,
      },
      context,
    );
  const fund = () =>
    wallets.creditPrepaidFunding(
      {
        accountId: SELLER,
        fundingId: "wfp_1",
        requestedAmount: "25.00",
        feeAmount: "0.89",
        grossAmount: "25.89",
        currencyCode: "usd",
        capturedAt: AT,
      },
      context,
    );
  const reader = createAccountWalletReader(wallets, waitingFundingFacts, unfinishedPayouts);
  return { wallets, post, fund, waitingFundingFacts, unfinishedPayouts, reader };
}

describe("what an account's wallet holds", () => {
  it("is nothing for a wallet never opened or emptied", async () => {
    const { reader, post } = setup();
    expect(await reader.read(SELLER)).toEqual(EMPTY);
    await post("led_1", "10.00");
    await post("led_2", "10.00", { kind: "payout", direction: "debit" });
    expect(await reader.read(SELLER)).toEqual(EMPTY);
  });

  it("tells sales money, money not available yet and money added by card apart", async () => {
    const { reader, post, fund } = setup();
    await post("led_1", "12.50");
    await post("led_2", "3.00", { fundsStatus: "pending" });
    await fund();
    expect(await reader.read(SELLER)).toEqual({
      currencyCode: "usd",
      available: "12.50",
      pending: "3.00",
      prepaid: "25.00",
      unfinished: false,
      payoutUnderWay: false,
    });
  });

  it("shows money the account owes below zero", async () => {
    const { reader, post } = setup();
    await post("led_1", "4.00", { kind: "adjustment", direction: "debit", allowNegativeBalance: true });
    expect(await reader.read(SELLER)).toEqual({ ...EMPTY, available: "-4.00" });
  });

  it("is unfinished while a purchase or a refund to the card has money set aside", async () => {
    const purchase = setup();
    await purchase.fund();
    await purchase.wallets.placeSpendHold({ accountId: SELLER, holdId: "hold_1", amount: "5.00" }, context);
    expect(await purchase.reader.read(SELLER)).toEqual({ ...EMPTY, prepaid: "25.00", unfinished: true });
    await purchase.wallets.releaseSpendHold(
      { accountId: SELLER, holdId: "hold_1", reason: "expired", releasedAt: AT },
      context,
    );
    expect(await purchase.reader.read(SELLER)).toEqual({ ...EMPTY, prepaid: "25.00" });

    const refund = setup();
    await refund.fund();
    await refund.wallets.reservePrepaidRefund(
      {
        accountId: SELLER,
        fundingId: "wfp_1",
        refundId: "wfr_1",
        amount: "25.00",
        currencyCode: "usd",
        reservedAt: AT,
      },
      context,
    );
    expect(await refund.reader.read(SELLER)).toEqual({ ...EMPTY, prepaid: "25.00", unfinished: true });
  });

  it("is unfinished while a report about added money waits to be recorded", async () => {
    const { reader, waitingFundingFacts } = setup();
    waitingFundingFacts.mockResolvedValue(true);
    expect(await reader.read(SELLER)).toEqual({ ...EMPTY, unfinished: true });
    expect(waitingFundingFacts).toHaveBeenCalledWith(SELLER);
  });

  it("sees added money that is recorded while the wallet is being read", async () => {
    const { reader, wallets, fund, waitingFundingFacts } = setup();
    let waiting = true;
    // A worker records the waiting report and then removes it, after the first of the two reads was made.
    const recordWaiting = async () => {
      if (!waiting) return;
      await fund();
      waiting = false;
    };
    const load = wallets.loadWalletState;
    vi.spyOn(wallets, "loadWalletState").mockImplementation(async (accountId) => {
      const state = await load(accountId);
      await recordWaiting();
      return state;
    });
    waitingFundingFacts.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return waiting;
    });
    const read = await reader.read(SELLER);
    expect(read.unfinished || read.prepaid !== "0.00").toBe(true);
  });

  it("says a payout is under way until its money has arrived or is back in the balance", async () => {
    const { reader, post, unfinishedPayouts } = setup();
    const ofPayout = { kind: "payout", payoutId: "pyo_1" };
    await post("led_1", "10.00");
    await post("led_2", "9.75", { ...ofPayout, direction: "debit" });
    await post("led_3", "0.25", { ...ofPayout, kind: "fee", direction: "debit" });
    expect(await reader.read(SELLER)).toEqual({ ...EMPTY, payoutUnderWay: true });
    expect(unfinishedPayouts).toHaveBeenLastCalledWith(["pyo_1"]);

    unfinishedPayouts.mockResolvedValueOnce({ underWay: false, failed: false });
    expect(await reader.read(SELLER)).toEqual(EMPTY);
    unfinishedPayouts.mockResolvedValueOnce({ underWay: false, failed: true });
    expect(await reader.read(SELLER)).toEqual({ ...EMPTY, unfinished: true });

    await post("led_4", "9.75", { ...ofPayout, direction: "credit" });
    await post("led_5", "0.25", { ...ofPayout, kind: "fee", direction: "credit" });
    expect(await reader.read(SELLER)).toEqual({ ...EMPTY, available: "10.00" });
    expect(unfinishedPayouts).toHaveBeenLastCalledWith([]);
  });
});
