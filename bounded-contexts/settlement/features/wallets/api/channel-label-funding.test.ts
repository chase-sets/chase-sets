import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createChannelLabelFunding } from "./channel-label-funding";
import { createWalletRuntime } from "./runtime";
import { noPrepaidSpendWait } from "../tests/prepaid-spend-wait.test-data";

const seller = "acc_seller" as AccountId;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: seller as never },
};

async function setup(available?: string, now = () => new Date("2026-12-22T10:00:00.000Z")) {
  const { eventStore } = createInMemoryEventStore();
  const wallets = createWalletRuntime({
    eventStore,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: { query: async () => ({ rows: [] }) } as never,
    prepaidBalanceEnabled: () => true,
    prepaidSpendWait: noPrepaidSpendWait,
  });
  if (available)
    await wallets.postEntry(
      { accountId: seller, ledgerEntryId: "led_seed" as never, kind: "sale", direction: "credit", amount: available },
      context,
    );
  const funding = createChannelLabelFunding(wallets, now);
  return {
    wallets,
    funding,
    availableCents: async () => (await funding.source(seller)).availableCents,
    readAll: () => eventStore.readAll(),
  };
}

const purchase = (operationId: string, amountCents = 463, orderReferences = ["A-1"]) => ({
  context,
  sellerAccountId: seller,
  operationId,
  orderReferences,
  amountCents,
  currency: "USD",
});
const label = (postageAmountCents: number | null, providerMode: "test" | "production" = "production") => ({
  providerMode,
  postageAmountCents,
  postageCurrency: "USD",
});

describe("channel label funding", () => {
  it("reads what the seller can spend now, and nothing for a wallet never opened", async () => {
    const { funding } = await setup();
    expect(await funding.source(seller)).toEqual({ kind: "wallet", availableCents: 0, currency: "USD" });
    expect(await funding.reserve(purchase("pop_1"))).toBe("insufficient");

    const funded = await setup("10.07");
    expect(await funded.availableCents()).toBe(1007);
    expect(await funded.funding.reserve(purchase("pop_1", 7))).toBe("held");
    expect(await funded.availableCents()).toBe(1000);
  });

  it("gives one label's balance to one of two purchases at once", async () => {
    const { funding, availableCents } = await setup("5.00");
    const held = await Promise.all([funding.reserve(purchase("pop_1")), funding.reserve(purchase("pop_2"))]);
    expect(held.sort()).toEqual(["held", "insufficient"]);
    expect(await availableCents()).toBe(37);
  });

  it("charges what the provider took, once, and says which orders it was for", async () => {
    const { funding, availableCents, readAll } = await setup("10.00");
    const combined = purchase("pop_1", 463, ["A-1", "A-2"]);
    await funding.reserve(combined);
    // The hold was still there to end, so there is nothing to tell anyone.
    expect(await funding.settle(combined, label(450))).toBeUndefined();
    expect(await funding.settle(combined, label(450))).toBeUndefined();
    // A purchase that was charged is never given back.
    await funding.release(combined);
    expect(await availableCents()).toBe(550);
    const debits = (await readAll()).filter((event) => (event.payload as { direction?: string }).direction === "debit");
    expect(debits.map((event) => event.payload)).toMatchObject([
      { kind: "platform-purchase", amount: "4.50", description: "Shipping label for order A-1, A-2" },
    ]);
    // The seller's own request is on every event, in its tenant.
    expect(
      new Set((await readAll()).map((event) => [event.tenantId, event.performedByUserId, event.forAccountId].join())),
    ).toEqual(new Set(["tnt_test,usr_test,acc_seller"]));
  });

  it("still charges a bought label when nothing was held for it", async () => {
    const { funding, readAll } = await setup();
    await funding.settle(purchase("pop_1"), label(463));
    expect((await readAll()).map((event) => event.payload)).toContainEqual(
      expect.objectContaining({ kind: "platform-purchase", direction: "debit", amount: "4.63" }),
    );
  });

  it("never charges a test label and returns what was held for it", async () => {
    const { funding, availableCents, readAll } = await setup("5.00");
    await funding.reserve(purchase("pop_1"));
    await funding.settle(purchase("pop_1"), label(463, "test"));
    expect(await availableCents()).toBe(500);
    expect(
      (await readAll()).filter((event) => (event.payload as { direction?: string }).direction === "debit"),
    ).toEqual([]);
  });

  it("returns the money when no label was bought, and never funds that purchase again", async () => {
    const { funding, availableCents } = await setup("5.00");
    await funding.reserve(purchase("pop_1"));
    expect(await funding.reserve(purchase("pop_1"))).toBe("held");
    await funding.release(purchase("pop_1"));
    await funding.release(purchase("pop_1"));
    expect(await availableCents()).toBe(500);
    expect(await funding.reserve(purchase("pop_1"))).toBe("unavailable");
    expect(await availableCents()).toBe(500);
  });

  it("holds the money again after a hold expired, only when the wallet still covers it, and charges once", async () => {
    const { funding, wallets, availableCents, readAll } = await setup("5.00");
    const expire = (holdId: string) =>
      wallets.releaseSpendHold({ accountId: seller, holdId, reason: "expired" }, context);
    await funding.reserve(purchase("pop_1"));
    await expire("hold_channel_label_pop_1");
    // Another purchase took the money first.
    await funding.reserve(purchase("pop_2"));
    expect(await funding.reserve(purchase("pop_1"))).toBe("insufficient");
    await funding.release(purchase("pop_2"));

    expect(await funding.reserve(purchase("pop_1"))).toBe("held");
    expect(await funding.reserve(purchase("pop_1"))).toBe("held");
    expect(await availableCents()).toBe(37);
    await expire("hold_channel_label_pop_1_1");
    expect(await funding.reserve(purchase("pop_1"))).toBe("held");
    expect((await wallets.loadWalletState(seller)).spendHolds.map((hold) => [hold.holdId, hold.status])).toEqual([
      ["hold_channel_label_pop_1", "released"],
      ["hold_channel_label_pop_2", "released"],
      ["hold_channel_label_pop_1_1", "released"],
      ["hold_channel_label_pop_1_2", "active"],
    ]);

    await funding.settle(purchase("pop_1"), label(463));
    await funding.settle(purchase("pop_1"), label(463));
    expect(await availableCents()).toBe(37);
    expect(await funding.reserve(purchase("pop_1"))).toBe("unavailable");
    expect((await wallets.loadWalletState(seller)).spendHolds.every((hold) => hold.status === "released")).toBe(true);
    expect(
      (await readAll()).filter((event) => (event.payload as { direction?: string }).direction === "debit"),
    ).toHaveLength(1);
  });

  it("replaces a hold about to expire, so the sweep never returns its money while the label is bought", async () => {
    let at = "2026-12-22T10:00:00.000Z";
    const { funding, wallets, availableCents } = await setup("5.00", () => new Date(at));
    await funding.reserve(purchase("pop_1"));
    at = "2026-12-23T08:59:00.000Z";
    expect(await funding.reserve(purchase("pop_1"))).toBe("held");
    expect((await wallets.loadWalletState(seller)).spendHolds).toHaveLength(1);

    // Expired, but not swept yet.
    at = "2026-12-23T10:00:01.000Z";
    expect(await funding.reserve(purchase("pop_1"))).toBe("held");
    expect((await wallets.loadWalletState(seller)).spendHolds).toMatchObject([
      { holdId: "hold_channel_label_pop_1", status: "released", releaseReason: "expired" },
      { holdId: "hold_channel_label_pop_1_1", status: "active", expiresAt: "2026-12-24T10:00:01.000Z" },
    ]);
    expect(await availableCents()).toBe(37);
  });

  it("returns the money from a hold placed again after the first expired", async () => {
    const { funding, wallets, availableCents } = await setup("5.00");
    await funding.reserve(purchase("pop_1"));
    await wallets.releaseSpendHold(
      { accountId: seller, holdId: "hold_channel_label_pop_1", reason: "expired" },
      context,
    );
    await funding.reserve(purchase("pop_1"));
    await funding.release(purchase("pop_1"));
    expect(await availableCents()).toBe(500);
    expect(await funding.reserve(purchase("pop_1"))).toBe("unavailable");
  });

  it("does not fund a label again once it was charged without a hold", async () => {
    const { funding, wallets, availableCents } = await setup("10.00");
    await funding.reserve(purchase("pop_1"));
    await wallets.releaseSpendHold(
      { accountId: seller, holdId: "hold_channel_label_pop_1", reason: "expired" },
      context,
    );
    await funding.settle(purchase("pop_1"), label(463));
    expect(await funding.reserve(purchase("pop_1"))).toBe("unavailable");
    expect(await availableCents()).toBe(537);
  });

  it("says a label was charged after its hold had ended, each time it is asked, and charges once even below zero", async () => {
    const { funding, wallets, readAll } = await setup("5.00");
    await funding.reserve(purchase("pop_1"));
    await wallets.releaseSpendHold(
      { accountId: seller, holdId: "hold_channel_label_pop_1", reason: "expired" },
      context,
    );
    // The money that came back was spent on something else before the label was charged.
    await funding.reserve(purchase("pop_2", 400));
    await funding.settle(purchase("pop_2", 400), label(400));

    expect(await funding.settle(purchase("pop_1"), label(463))).toBe("unheld");
    // A request that lost the first answer still learns it.
    expect(await funding.settle(purchase("pop_1"), label(463))).toBe("unheld");
    expect(await wallets.loadWalletState(seller)).toMatchObject({
      availableBalanceAmount: "-3.63",
      negativeBalanceStatus: "negative",
    });
    expect(
      (await readAll()).filter((event) => (event.payload as { direction?: string }).direction === "debit"),
    ).toHaveLength(2);
    // A test label is never charged, so it never says so either.
    expect(await funding.settle(purchase("pop_3"), label(463, "test"))).toBeUndefined();
  });

  it("returns exactly what a voided label was charged, once, and nothing for one never charged", async () => {
    const { funding, availableCents, readAll } = await setup("10.00");
    await funding.refund(purchase("pop_1"));
    expect(await availableCents()).toBe(1000);
    await funding.reserve(purchase("pop_1"));
    // Money still held for the label is not a charge to return.
    await funding.refund(purchase("pop_1"));
    expect(await availableCents()).toBe(537);
    await funding.settle(purchase("pop_1"), label(450));
    await Promise.all([funding.refund(purchase("pop_1")), funding.refund(purchase("pop_1"))]);
    await funding.refund(purchase("pop_1"));
    expect(await availableCents()).toBe(1000);
    expect(
      (await readAll())
        .map((event) => event.payload as { description?: string; amount?: string; direction?: string })
        .filter((entry) => entry.description?.startsWith("Refunded")),
    ).toMatchObject([{ direction: "credit", amount: "4.50", description: "Refunded shipping label for order A-1" }]);
    // The purchase is over: neither its hold nor its charge comes back.
    expect(await funding.reserve(purchase("pop_1"))).toBe("unavailable");
  });

  it("releases nothing for a purchase that never held money, even without a wallet", async () => {
    const { funding, readAll } = await setup();
    await funding.release(purchase("pop_1"));
    expect(await readAll()).toEqual([]);
  });

  it("holds for a day", async () => {
    const { funding, wallets } = await setup("5.00");
    await funding.reserve(purchase("pop_1"));
    expect((await wallets.loadWalletState(seller)).spendHolds).toMatchObject([
      { amount: "4.63", paymentId: null, expiresAt: "2026-12-23T10:00:00.000Z" },
    ]);
  });
});

describe("channel label funding from added funds", () => {
  async function fundedSetup(added: string, earned?: string) {
    const made = await setup(earned);
    await made.wallets.creditPrepaidFunding(
      {
        accountId: seller,
        fundingId: "wfp_1",
        requestedAmount: added,
        feeAmount: "0.59",
        grossAmount: "10.59",
        currencyCode: "usd",
        capturedAt: "2026-12-22T09:00:00.000Z",
      },
      context,
    );
    const balances = async () => {
      const state = await made.wallets.loadWalletState(seller);
      return { added: state.prepaidBalanceAmount, earned: state.availableBalanceAmount };
    };
    return { ...made, balances };
  }

  it("lets a seller with no sales buy a label with money they added", async () => {
    const { funding, availableCents, balances } = await fundedSetup("10.00");
    expect(await funding.source(seller)).toEqual({ kind: "wallet", availableCents: 1000, currency: "USD" });
    expect(await funding.reserve(purchase("pop_1"))).toBe("held");
    expect(await availableCents()).toBe(537);
    await funding.settle(purchase("pop_1"), label(450));
    await funding.settle(purchase("pop_1"), label(450));
    expect(await balances()).toEqual({ added: "5.50", earned: "0.00" });
    expect(await availableCents()).toBe(550);
  });

  it("uses added funds before earnings, and earnings only for the rest", async () => {
    const { funding, wallets, balances, readAll } = await fundedSetup("3.00", "10.00");
    await funding.reserve(purchase("pop_1"));
    expect((await wallets.loadWalletState(seller)).spendHolds[0]).toMatchObject({
      amount: "4.63",
      prepaidPortions: [{ fundingId: "wfp_1", amount: "3.00" }],
    });
    await funding.settle(purchase("pop_1"), label(463));
    expect(await balances()).toEqual({ added: "0.00", earned: "8.37" });
    const debits = (await readAll()).filter((event) => (event.payload as { direction?: string }).direction === "debit");
    expect(debits.map((event) => event.payload)).toMatchObject([
      { kind: "platform-purchase", amount: "4.63", prepaidPortions: [{ fundingId: "wfp_1", amount: "3.00" }] },
    ]);
  });

  it("gives one label's added funds to one of two purchases at once", async () => {
    const { funding, availableCents } = await fundedSetup("5.00");
    const held = await Promise.all([funding.reserve(purchase("pop_1")), funding.reserve(purchase("pop_2"))]);
    expect(held.sort()).toEqual(["held", "insufficient"]);
    expect(await availableCents()).toBe(37);
  });

  it("returns a failed purchase's added funds to the same lot", async () => {
    const { funding, wallets, balances } = await fundedSetup("5.00");
    await funding.reserve(purchase("pop_1"));
    await funding.release(purchase("pop_1"));
    expect(await balances()).toEqual({ added: "5.00", earned: "0.00" });
    expect((await wallets.getPrepaidBalance(seller)).lots[0]).toMatchObject({
      heldAmount: "0.00",
      spendableAmount: "5.00",
    });
  });

  it("returns a voided label's added funds to added funds, never to earnings, once", async () => {
    const { funding, wallets, balances } = await fundedSetup("3.00", "10.00");
    await funding.reserve(purchase("pop_1"));
    await funding.settle(purchase("pop_1"), label(463));
    await Promise.all([funding.refund(purchase("pop_1")), funding.refund(purchase("pop_1"))]);
    await funding.refund(purchase("pop_1"));
    expect(await balances()).toEqual({ added: "3.00", earned: "10.00" });
    expect((await wallets.getPrepaidBalance(seller)).lots[0]).toMatchObject({
      spentAmount: "0.00",
      remainingAmount: "3.00",
    });
  });

  it("does not let a label use added funds that are set aside for a refund to the card", async () => {
    const { funding, wallets, availableCents } = await fundedSetup("5.00");
    await wallets.reservePrepaidRefund(
      { accountId: seller, fundingId: "wfp_1", refundId: "wfr_1", amount: "1.00", currencyCode: "usd" },
      context,
    );
    expect(await availableCents()).toBe(400);
    expect(await funding.reserve(purchase("pop_1"))).toBe("insufficient");
    expect(await funding.reserve(purchase("pop_2", 400))).toBe("held");
  });
});
