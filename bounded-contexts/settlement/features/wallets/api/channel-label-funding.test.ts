import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createChannelLabelFunding } from "./channel-label-funding";
import { createWalletRuntime } from "./runtime";

const seller = "acc_seller" as AccountId;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: seller as never },
};

async function setup(available?: string) {
  const { eventStore } = createInMemoryEventStore();
  const wallets = createWalletRuntime({
    eventStore,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: { query: async () => ({ rows: [] }) } as never,
  });
  if (available)
    await wallets.postEntry(
      { accountId: seller, ledgerEntryId: "led_seed" as never, kind: "sale", direction: "credit", amount: available },
      context,
    );
  const funding = createChannelLabelFunding(wallets, () => new Date("2026-12-22T10:00:00.000Z"));
  return {
    wallets,
    funding,
    availableCents: async () => (await funding.source(seller)).availableCents,
    readAll: () => eventStore.readAll(),
  };
}

const purchase = (operationId: string, amountCents = 463, orderReferences = ["A-1"]) => ({
  sellerAccountId: seller,
  operationId,
  orderReferences,
  amountCents,
  currency: "USD",
});
const label = (postageAmountCents: number | null) => ({ postageAmountCents, postageCurrency: "USD" });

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
    await funding.settle(combined, label(450));
    await funding.settle(combined, label(450));
    // A purchase that was charged is never given back.
    await funding.release(combined);
    expect(await availableCents()).toBe(550);
    const debits = (await readAll()).filter((event) => (event.payload as { direction?: string }).direction === "debit");
    expect(debits.map((event) => event.payload)).toMatchObject([
      { kind: "platform-purchase", amount: "4.50", description: "Shipping label for order A-1, A-2" },
    ]);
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

  it("holds for a day", async () => {
    const { funding, wallets } = await setup("5.00");
    await funding.reserve(purchase("pop_1"));
    expect((await wallets.loadWalletState(seller)).spendHolds).toMatchObject([
      { amount: "4.63", paymentId: null, expiresAt: "2026-12-23T10:00:00.000Z" },
    ]);
  });
});
