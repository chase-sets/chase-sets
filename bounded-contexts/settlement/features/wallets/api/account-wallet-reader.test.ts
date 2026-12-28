import { describe, expect, it, vi } from "vitest";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { AccountId, LedgerEntryId } from "@chase-sets/primitives/typed-ids";
import { createAccountWalletReader } from "./account-wallet-reader";
import { createWalletRuntime } from "./runtime";

const SELLER = "acc_seller" as AccountId;
const AT = "2026-12-01T00:00:00.000Z";
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: SELLER as never },
};
const EMPTY = { currencyCode: "usd", available: "0.00", pending: "0.00", prepaid: "0.00", unfinished: false };

function setup() {
  const wallets = createWalletRuntime({
    eventStore: createInMemoryEventStore().eventStore,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: { query: async () => ({ rows: [] }) } as never,
    prepaidBalanceEnabled: () => true,
  });
  const waitingFundingFacts = vi.fn(async (_accountId: string) => false);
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
  return { wallets, post, fund, waitingFundingFacts, reader: createAccountWalletReader(wallets, waitingFundingFacts) };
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
});
