import { describe, expect, it } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AccountId, LedgerEntryId, PaymentId } from "@chase-sets/primitives/typed-ids";
import { createWalletRuntime } from "../../api/runtime";
import { balanceCreditHoldId } from "../../domain/domain";
import { buildSettlementPaymentInputProjectionHandlers } from "./payment-source-projection";

const buyer = "acc_buyer" as AccountId;
const seller = "acc_seller" as AccountId;
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: buyer },
} as const;

function harness() {
  const db: PgQueryable = { query: async () => ({ rows: [] }) };
  const { eventStore } = createInMemoryEventStore();
  const wallets = createWalletRuntime({ eventStore, db, checkpointStore: {} as never });
  return { wallets, handlers: buildSettlementPaymentInputProjectionHandlers(db, wallets) };
}

function paymentEvent(type: string, data: Record<string, unknown>, streamVersion: number, paymentId = "pay_1") {
  return buildTransportEvent(type, data, {
    id: `evt_${paymentId}_${streamVersion}`,
    streamId: `payments.payment-${paymentId}`,
    streamVersion,
    globalPosition: String(streamVersion),
    tenantId: context.tenantId,
    audit: context.audit,
    trace: {},
    timing: { occurredAt: "2026-05-01T00:00:00.000Z", recordedAt: "2026-05-01T00:00:00.000Z" },
  });
}

function captured(balanceCreditAmount: string, paymentId = "pay_1") {
  return paymentEvent(
    "payments.payment-captured",
    {
      paymentId,
      buyerAccountId: buyer,
      balanceCreditAmount,
      currencyCode: "usd",
      processorStatus: "succeeded",
      capturedAt: "2026-05-04T00:00:00.000Z",
      sellerPayouts: [
        {
          orderId: "ord_1",
          sellerAccountId: seller,
          sellerItemNetAmount: "20.00",
          shippingAllowanceAmount: "3.00",
          sellerShippingPayoutAmount: "3.00",
          sellerPayoutAmount: "23.00",
        },
      ],
    },
    2,
    paymentId,
  );
}

function refunded(
  refundId: string | null,
  amount: string,
  balanceCreditRefundAmount: string | undefined,
  streamVersion: number,
  paymentId = "pay_1",
) {
  return paymentEvent(
    "payments.payment-refunded",
    {
      paymentId,
      refundId,
      orderIds: ["ord_1"],
      buyerAccountId: buyer,
      amount,
      ...(balanceCreditRefundAmount === undefined ? {} : { balanceCreditRefundAmount }),
      refundedAmount: amount,
      orderRefundAmounts: [],
      refundedOrderAmounts: [],
      orderRefundCaps: [],
      currencyCode: "usd",
      processorName: "stripe",
      processorPaymentReference: "pi_1",
      sellerPayouts: [],
      processorRefundReference: `re_${refundId}`,
      processorStatus: "succeeded",
      refundedAt: "2026-05-06T00:00:00.000Z",
    },
    streamVersion,
    paymentId,
  );
}

async function fund(wallets: ReturnType<typeof harness>["wallets"], amount: string) {
  await wallets.postEntry(
    {
      accountId: buyer,
      ledgerEntryId: "led_funds" as LedgerEntryId,
      kind: "adjustment",
      direction: "credit",
      amount,
      postedAt: "2026-05-01T00:00:00.000Z",
    },
    context,
  );
}

describe("applied wallet balance at capture", () => {
  it("records a late capture and credits the seller after the hold lapsed and the balance was spent", async () => {
    const { wallets, handlers } = harness();
    await fund(wallets, "50.00");
    await wallets.placeSpendHold(
      {
        accountId: buyer,
        holdId: balanceCreditHoldId("pay_1"),
        paymentId: "pay_1" as PaymentId,
        amount: "50.00",
        placedAt: "2026-05-01T00:00:00.000Z",
        expiresAt: "2026-05-04T00:00:00.000Z",
      },
      context,
    );
    await wallets.releaseSpendHold(
      {
        accountId: buyer,
        holdId: balanceCreditHoldId("pay_1"),
        reason: "expired",
        releasedAt: "2026-05-04T00:00:00.000Z",
      },
      context,
    );
    await wallets.postEntry(
      {
        accountId: buyer,
        ledgerEntryId: "led_spent_elsewhere" as LedgerEntryId,
        kind: "platform-purchase",
        direction: "debit",
        amount: "50.00",
        postedAt: "2026-05-04T00:00:00.000Z",
      },
      context,
    );

    await handlers["payments.payment-captured"]!(captured("50.00"));
    // A redelivery posts nothing more.
    await handlers["payments.payment-captured"]!(captured("50.00"));

    const buyerWallet = await wallets.loadWalletState(buyer);
    expect(buyerWallet.availableBalanceAmount).toBe("-50.00");
    expect(buyerWallet.negativeBalanceStatus).toBe("negative");
    expect(buyerWallet.entries.filter((entry) => entry.ledgerEntryId === "led_balance_credit_pay_1")).toEqual([
      expect.objectContaining({ kind: "platform-purchase", direction: "debit", amount: "50.00", paymentId: "pay_1" }),
    ]);
    const sellerWallet = await wallets.loadWalletState(seller);
    expect(sellerWallet.totalCreditedAmount).toBe("23.00");
  });

  it("debits the held balance without going negative when the hold is still in place", async () => {
    const { wallets, handlers } = harness();
    await fund(wallets, "50.00");
    await wallets.placeSpendHold(
      { accountId: buyer, holdId: balanceCreditHoldId("pay_1"), paymentId: "pay_1" as PaymentId, amount: "50.00" },
      context,
    );

    await handlers["payments.payment-captured"]!(captured("50.00"));

    const buyerWallet = await wallets.loadWalletState(buyer);
    expect(buyerWallet.availableBalanceAmount).toBe("0.00");
    expect(buyerWallet.heldBalanceAmount).toBe("0.00");
    expect(buyerWallet.negativeBalanceStatus).toBe("in-good-standing");
  });
});

describe("wallet balance returned by a refund", () => {
  async function capturedWith(balanceCreditAmount: string, funded = balanceCreditAmount) {
    const built = harness();
    await fund(built.wallets, funded);
    await built.handlers["payments.payment-captured"]!(captured(balanceCreditAmount));
    return built;
  }
  const refundEntries = (state: Awaited<ReturnType<ReturnType<typeof harness>["wallets"]["loadWalletState"]>>) =>
    state.entries.filter((entry) => entry.ledgerEntryId.startsWith("led_balance_credit_refund_"));

  it("returns the wallet part of a refund to the buyer once, however often the fact is delivered", async () => {
    const { wallets, handlers } = await capturedWith("20.00");
    expect((await wallets.loadWalletState(buyer)).availableBalanceAmount).toBe("0.00");

    const fact = refunded("rfd_1", "50.00", "20.00", 3);
    await handlers["payments.payment-refunded"]!(fact);
    await handlers["payments.payment-refunded"]!(fact);

    const state = await wallets.loadWalletState(buyer);
    expect(state.availableBalanceAmount).toBe("20.00");
    expect(refundEntries(state)).toEqual([
      expect.objectContaining({
        ledgerEntryId: "led_balance_credit_refund_pay_1_rfd_1",
        kind: "platform-purchase",
        direction: "credit",
        amount: "20.00",
        fundsStatus: "available",
        paymentId: "pay_1",
      }),
    ]);
  });

  it("adds up partial refunds and stops one that would return more than the payment applied", async () => {
    const { wallets, handlers } = await capturedWith("20.00");

    await handlers["payments.payment-refunded"]!(refunded("rfd_1", "5.00", "5.00", 3));
    await handlers["payments.payment-refunded"]!(refunded("rfd_2", "15.00", "15.00", 4));
    await expect(handlers["payments.payment-refunded"]!(refunded("rfd_3", "0.01", "0.01", 5))).rejects.toThrow(
      "Refunds return more wallet balance than the payment applied; operator review required.",
    );

    const state = await wallets.loadWalletState(buyer);
    expect(state.availableBalanceAmount).toBe("20.00");
    expect(refundEntries(state).map((entry) => entry.amount)).toEqual(["5.00", "15.00"]);
  });

  it("posts nothing for a refund the processor returned in full, or a fact from before the split existed", async () => {
    const { wallets, handlers } = await capturedWith("20.00");

    await handlers["payments.payment-refunded"]!(refunded("rfd_1", "30.00", undefined, 3));
    await handlers["payments.payment-refunded"]!(refunded(null, "5.00", "0.00", 4));

    expect(refundEntries(await wallets.loadWalletState(buyer))).toEqual([]);
  });

  it("stops for review when the same refund arrives with another amount or names no refund", async () => {
    const { wallets, handlers } = await capturedWith("20.00");
    await handlers["payments.payment-refunded"]!(refunded("rfd_1", "5.00", "5.00", 3));

    await expect(handlers["payments.payment-refunded"]!(refunded("rfd_1", "6.00", "6.00", 4))).rejects.toThrow(
      "Ledger entry has already been posted for a different refund.",
    );
    await expect(handlers["payments.payment-refunded"]!(refunded(null, "5.00", "5.00", 5))).rejects.toThrow(
      "A refund to wallet balance must name its refund; operator review required.",
    );
    expect((await wallets.loadWalletState(buyer)).availableBalanceAmount).toBe("5.00");
  });

  it("stops instead of skipping the return when the wallet is not there", async () => {
    const handlers = buildSettlementPaymentInputProjectionHandlers({ query: async () => ({ rows: [] }) });
    await expect(handlers["payments.payment-refunded"]!(refunded("rfd_1", "5.00", "5.00", 3))).rejects.toThrow(
      "A refund to wallet balance needs the wallet; operator review required.",
    );
  });

  it("stops for review when the payment never applied wallet balance", async () => {
    const { handlers } = await capturedWith("0.00", "10.00");
    await expect(handlers["payments.payment-refunded"]!(refunded("rfd_1", "5.00", "5.00", 3))).rejects.toThrow(
      "Refund returns wallet balance the payment never applied; operator review required.",
    );
  });

  it("clears a negative balance left by a late capture when that payment is refunded", async () => {
    const { wallets, handlers } = harness();
    await fund(wallets, "50.00");
    await wallets.postEntry(
      {
        accountId: buyer,
        ledgerEntryId: "led_spent_elsewhere" as LedgerEntryId,
        kind: "platform-purchase",
        direction: "debit",
        amount: "50.00",
        postedAt: "2026-05-04T00:00:00.000Z",
      },
      context,
    );
    await handlers["payments.payment-captured"]!(captured("50.00"));
    expect((await wallets.loadWalletState(buyer)).negativeBalanceStatus).toBe("negative");

    await handlers["payments.payment-refunded"]!(refunded("rfd_1", "50.00", "50.00", 3));

    const state = await wallets.loadWalletState(buyer);
    expect(state.availableBalanceAmount).toBe("0.00");
    expect(state.negativeBalanceStatus).toBe("in-good-standing");
  });

  it("keeps each payment's returned balance within what that payment applied", async () => {
    const { wallets, handlers } = harness();
    await fund(wallets, "30.00");
    await handlers["payments.payment-captured"]!(captured("10.00", "pay_1"));
    await handlers["payments.payment-captured"]!(captured("20.00", "pay_12"));

    await handlers["payments.payment-refunded"]!(refunded("rfd_a", "20.00", "20.00", 3, "pay_12"));
    await handlers["payments.payment-refunded"]!(refunded("rfd_b", "10.00", "10.00", 3, "pay_1"));
    await expect(handlers["payments.payment-refunded"]!(refunded("rfd_c", "1.00", "1.00", 4, "pay_1"))).rejects.toThrow(
      "Refunds return more wallet balance than the payment applied; operator review required.",
    );

    expect((await wallets.loadWalletState(buyer)).availableBalanceAmount).toBe("30.00");
  });

  it("conserves the buyer's money over any order and repetition of refund facts", async () => {
    let seed = 20260506;
    const next = (bound: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % bound;
    };
    const money = (cents: number) => (cents / 100).toFixed(2);
    for (let run = 0; run < 40; run += 1) {
      const { wallets, handlers } = harness();
      const funded = 1 + next(5000);
      const applied = 1 + next(funded);
      await fund(wallets, money(funded));
      await handlers["payments.payment-captured"]!(captured(money(applied)));

      const facts: ReturnType<typeof refunded>[] = [];
      let returned = 0;
      for (let index = 0; returned < applied && index < 6; index += 1) {
        const part = index === 5 || next(3) === 0 ? applied - returned : 1 + next(applied - returned);
        returned += part;
        // The processor returned some more on top of the wallet part.
        facts.push(refunded(`rfd_${index}`, money(part + next(300)), money(part), 3 + index));
      }
      // Deliver every fact, then deliver a random half of them again.
      const deliveries = [...facts, ...facts.filter(() => next(2) === 0)];
      for (const fact of deliveries) {
        await handlers["payments.payment-refunded"]!(fact);
      }
      await expect(
        handlers["payments.payment-refunded"]!(
          refunded("rfd_over", money(applied - returned + 1), money(applied - returned + 1), 20),
        ),
      ).rejects.toThrow();

      const state = await wallets.loadWalletState(buyer);
      expect(state.availableBalanceAmount).toBe(money(funded - applied + returned));
      expect(refundEntries(state)).toHaveLength(facts.length);
    }
  });
});
