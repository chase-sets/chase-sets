import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildWalletProjectionHandlers } from "./projection";

/** A projection database that records every statement. `known` ledger entries answer as already inserted. */
function createDb(known: readonly string[] = []) {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    const inserts = sql.includes("INSERT INTO settlement_ledger_entry_pages");
    const rowCount = inserts && known.includes(String(values[0])) ? 0 : 1;
    return { rows: rowCount ? [{ ledger_entry_id: values[0] }] : [], rowCount };
  });
  return { db: { query } as unknown as PgQueryable, calls };
}

const event = (type: string, data: Record<string, unknown>) => ({ id: "evt_1", type, data }) as never;
const apply = (db: PgQueryable, type: string, data: Record<string, unknown>) =>
  buildWalletProjectionHandlers(db)[type]!(event(type, data), {} as never);

const walletUpdate = (calls: ReturnType<typeof createDb>["calls"]) =>
  calls.find((call) => call.sql.startsWith("UPDATE settlement_wallet_pages"));
const entryInsert = (calls: ReturnType<typeof createDb>["calls"]) =>
  calls.find((call) => call.sql.startsWith("INSERT INTO settlement_ledger_entry_pages"));

const posted = {
  accountId: "acc_seller",
  ledgerEntryId: "led_spend",
  kind: "platform-purchase",
  direction: "debit",
  amount: "12.00",
  currencyCode: "usd",
  fundsStatus: "available",
  orderId: null,
  paymentId: null,
  payoutId: null,
  description: "Shipping label for order A-1",
  postedAt: "2026-12-01T00:00:00.000Z",
};

describe("wallet read model: Prepaid Balance", () => {
  it("projects a funding as its own row and raises only the prepaid balance", async () => {
    const { db, calls } = createDb();
    await apply(db, "settlement.wallet.prepaid-funded.v1", {
      accountId: "acc_seller",
      fundingId: "wfp_1",
      ledgerEntryId: "led_wallet_funding_wfp_1",
      requestedAmount: "25.00",
      feeAmount: "0.89",
      grossAmount: "25.89",
      currencyCode: "usd",
      capturedAt: "2026-12-01T00:00:00.000Z",
    });

    expect(calls).toHaveLength(2);
    expect(entryInsert(calls)!.sql).toContain("'prepaid'");
    expect(entryInsert(calls)!.values).toEqual([
      "led_wallet_funding_wfp_1",
      "acc_seller",
      "wallet-funding",
      "credit",
      "25.00",
      "usd",
      "Funds added by card",
      "2026-12-01T00:00:00.000Z",
    ]);
    const update = walletUpdate(calls)!;
    expect(update.sql).toContain("prepaid_balance_amount = prepaid_balance_amount + $2::numeric");
    expect(update.sql).not.toMatch(/available_balance_amount|pending_balance_amount|total_credited_amount/);
    expect(update.values).toEqual(["acc_seller", "25.00", "2026-12-01T00:00:00.000Z"]);
  });

  it("changes the balance once when a funding is projected again", async () => {
    const { db, calls } = createDb(["led_wallet_funding_wfp_1"]);
    await apply(db, "settlement.wallet.prepaid-funded.v1", {
      accountId: "acc_seller",
      fundingId: "wfp_1",
      ledgerEntryId: "led_wallet_funding_wfp_1",
      requestedAmount: "25.00",
      feeAmount: "0.89",
      grossAmount: "25.89",
      currencyCode: "usd",
      capturedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(walletUpdate(calls)).toBeUndefined();
  });

  it("projects a refund to the card as a prepaid debit", async () => {
    const { db, calls } = createDb();
    await apply(db, "settlement.wallet.prepaid-refund-committed.v1", {
      accountId: "acc_seller",
      reservationId: "prr_wfp_1_wfr_1",
      fundingId: "wfp_1",
      refundId: "wfr_1",
      ledgerEntryId: "led_wallet_funding_refund_wfp_1_wfr_1",
      amount: "10.00",
      currencyCode: "usd",
      factId: "fact_1",
      committedAt: "2026-12-02T00:00:00.000Z",
    });
    expect(entryInsert(calls)!.values.slice(2, 5)).toEqual(["wallet-funding-refund", "debit", "10.00"]);
    expect(walletUpdate(calls)!.values).toEqual(["acc_seller", "-10.00", "2026-12-02T00:00:00.000Z"]);
  });

  it("projects a refund that failed after it was paid as a prepaid credit, once, and leaves its reservation row", async () => {
    const credited = {
      accountId: "acc_seller",
      reservationId: "prr_wfp_1_wfr_1",
      fundingId: "wfp_1",
      refundId: "wfr_1",
      ledgerEntryId: "led_wallet_funding_refund_failure_wfp_1_wfr_1",
      amount: "10.00",
      currencyCode: "usd",
      processorRefundReference: "re_1",
      failureReason: "expired_or_canceled_card",
      failureBalanceTransactionReference: "txn_1",
      factId: "fact_failed_1",
      creditedAt: "2026-12-04T00:00:00.000Z",
    };
    const { db, calls } = createDb();
    await apply(db, "settlement.wallet.prepaid-refund-failure-credited.v1", credited);
    expect(entryInsert(calls)!.values.slice(0, 5)).toEqual([
      "led_wallet_funding_refund_failure_wfp_1_wfr_1",
      "acc_seller",
      "wallet-funding-refund-failure",
      "credit",
      "10.00",
    ]);
    expect(walletUpdate(calls)!.values).toEqual(["acc_seller", "10.00", "2026-12-04T00:00:00.000Z"]);
    expect(calls.some((call) => call.sql.includes("settlement_wallet_prepaid_items"))).toBe(false);

    const again = createDb(["led_wallet_funding_refund_failure_wfp_1_wfr_1"]);
    await apply(again.db, "settlement.wallet.prepaid-refund-failure-credited.v1", credited);
    expect(walletUpdate(again.calls)).toBeUndefined();
  });

  it("projects only the prepaid part of a lost dispute here, and nothing when it took none", async () => {
    const clawedBack = {
      accountId: "acc_seller",
      disputeId: "dp_1",
      fundingId: "wfp_1",
      ledgerEntryId: "led_wallet_funding_clawback_dp_1",
      disputeAmount: "25.89",
      disputeFeeAmount: "15.00",
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "20.00" },
        { fundingId: "wfp_2", amount: "5.00" },
      ],
      availableAmount: "0.89",
      currencyCode: "usd",
      appliedAt: "2026-12-03T00:00:00.000Z",
    };
    const { db, calls } = createDb();
    await apply(db, "settlement.wallet.prepaid-clawed-back.v1", clawedBack);
    expect(entryInsert(calls)!.values.slice(2, 5)).toEqual(["wallet-funding-clawback", "debit", "25.00"]);
    expect(walletUpdate(calls)!.values).toEqual(["acc_seller", "-25.00", "2026-12-03T00:00:00.000Z"]);

    const none = createDb();
    await apply(none.db, "settlement.wallet.prepaid-clawed-back.v1", {
      ...clawedBack,
      prepaidPortions: [],
      availableAmount: "25.89",
    });
    // Only the dispute's own row changes; no ledger row and no balance.
    expect(none.calls).toHaveLength(1);
    expect(none.calls[0]!.sql).toMatch(/^UPDATE settlement_wallet_prepaid_items/);
  });

  it("splits a spend between the prepaid balance and available balance", async () => {
    const { db, calls } = createDb();
    await apply(db, "settlement.wallet.ledger-entry-posted", {
      ...posted,
      prepaidPortions: [{ fundingId: "wfp_1", amount: "10.00" }],
    });

    // The row keeps the whole amount and says how much of it was prepaid.
    expect(entryInsert(calls)!.values[4]).toBe("12.00");
    expect(entryInsert(calls)!.values[12]).toBe("10.00");
    // pending, available, credited, debited, time, prepaid
    expect(walletUpdate(calls)!.values).toEqual([
      "acc_seller",
      "0.00",
      "-2.00",
      "0.00",
      "2.00",
      "2026-12-01T00:00:00.000Z",
      "-10.00",
    ]);
  });

  it("returns a refunded spend's prepaid part to the prepaid balance, not to earnings", async () => {
    const { db, calls } = createDb();
    await apply(db, "settlement.wallet.ledger-entry-posted", {
      ...posted,
      ledgerEntryId: "led_spend_refund",
      direction: "credit",
      prepaidPortions: [{ fundingId: "wfp_1", amount: "10.00" }],
    });
    expect(walletUpdate(calls)!.values).toEqual([
      "acc_seller",
      "0.00",
      "2.00",
      "2.00",
      "0.00",
      "2026-12-01T00:00:00.000Z",
      "10.00",
    ]);
  });

  it("projects an entry without prepaid money exactly as before", async () => {
    const { db, calls } = createDb();
    await apply(db, "settlement.wallet.ledger-entry-posted", posted);
    expect(entryInsert(calls)!.values[12]).toBe("0.00");
    expect(walletUpdate(calls)!.values).toEqual([
      "acc_seller",
      "0.00",
      "-12.00",
      "0.00",
      "12.00",
      "2026-12-01T00:00:00.000Z",
      "0.00",
    ]);
  });

  it("records how much of a spend hold is reserved from the prepaid balance", async () => {
    const hold = {
      holdId: "hold_1",
      accountId: "acc_seller",
      paymentId: null,
      amount: "12.00",
      currencyCode: "usd",
      placedAt: "2026-12-01T00:00:00.000Z",
      expiresAt: null,
    };
    const withPrepaid = createDb();
    await apply(withPrepaid.db, "settlement.wallet.spend-hold-placed", {
      ...hold,
      prepaidPortions: [{ fundingId: "wfp_1", amount: "10.00" }],
    });
    expect(withPrepaid.calls[0]!.values[7]).toBe("10.00");

    const without = createDb();
    await apply(without.db, "settlement.wallet.spend-hold-placed", hold);
    expect(without.calls[0]!.values[7]).toBe("0.00");
  });

  describe("rows an operator reads", () => {
    const itemCalls = (calls: ReturnType<typeof createDb>["calls"]) =>
      calls.filter((call) => call.sql.includes("settlement_wallet_prepaid_items"));
    const reservation = {
      accountId: "acc_seller",
      reservationId: "prr_wfp_1_wfr_1",
      fundingId: "wfp_1",
      refundId: "wfr_1",
      amount: "10.00",
      currencyCode: "usd",
    };

    it("opens a row for a refund reservation and moves no money", async () => {
      const { db, calls } = createDb();
      await apply(db, "settlement.wallet.prepaid-refund-reserved.v1", {
        ...reservation,
        reservedAt: "2026-12-02T00:00:00.000Z",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.sql).toMatch(/^INSERT INTO settlement_wallet_prepaid_items/);
      // A replayed event finds the row and leaves it.
      expect(calls[0]!.sql).toContain("ON CONFLICT (account_id, item_kind, item_id) DO NOTHING");
      expect(calls[0]!.values).toEqual([
        "acc_seller",
        "refund-reservation",
        "prr_wfp_1_wfr_1",
        "wfp_1",
        "wfr_1",
        "10.00",
        null,
        "active",
        null,
        "2026-12-02T00:00:00.000Z",
      ]);
    });

    it("ends the reservation's row when the refund is released", async () => {
      const { db, calls } = createDb();
      await apply(db, "settlement.wallet.prepaid-refund-released.v1", {
        ...reservation,
        factId: "fact_2",
        releasedAt: "2026-12-02T01:00:00.000Z",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.sql).toMatch(/^UPDATE settlement_wallet_prepaid_items/);
      // Only a row that is still open ends, so a replay changes nothing.
      expect(calls[0]!.sql).toContain("status IN ('active', 'pending')");
      expect(calls[0]!.values).toEqual([
        "acc_seller",
        "refund-reservation",
        "prr_wfp_1_wfr_1",
        "released",
        "2026-12-02T01:00:00.000Z",
      ]);
    });

    it("ends the reservation's row when the refund is committed", async () => {
      const { db, calls } = createDb();
      await apply(db, "settlement.wallet.prepaid-refund-committed.v1", {
        ...reservation,
        ledgerEntryId: "led_wallet_funding_refund_wfp_1_wfr_1",
        factId: "fact_1",
        committedAt: "2026-12-02T00:00:00.000Z",
      });
      expect(itemCalls(calls)).toHaveLength(1);
      expect(itemCalls(calls)[0]!.values).toEqual([
        "acc_seller",
        "refund-reservation",
        "prr_wfp_1_wfr_1",
        "committed",
        "2026-12-02T00:00:00.000Z",
      ]);
    });

    it("opens one row per refund the card processor paid without a wallet debit", async () => {
      const { db, calls } = createDb();
      await apply(db, "settlement.wallet.prepaid-refund-exception-recorded.v1", {
        ...reservation,
        factId: "fact_3",
        reason: "reservation-missing",
        recordedAt: "2026-12-02T02:00:00.000Z",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.values).toEqual([
        "acc_seller",
        "refund-exception",
        "prr_wfp_1_wfr_1:fact_3:reservation-missing",
        "wfp_1",
        "wfr_1",
        "10.00",
        null,
        "open",
        "reservation-missing",
        "2026-12-02T02:00:00.000Z",
      ]);
    });

    it("opens a row for a lost dispute that waits, and ends it when the money is taken back", async () => {
      const { db, calls } = createDb();
      await apply(db, "settlement.wallet.prepaid-dispute-lost-recorded.v1", {
        accountId: "acc_seller",
        disputeId: "dp_1",
        fundingId: "wfp_1",
        disputeAmount: "25.89",
        disputeFeeAmount: "15.00",
        currencyCode: "usd",
        recordedAt: "2026-12-03T00:00:00.000Z",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.values).toEqual([
        "acc_seller",
        "dispute",
        "dp_1",
        "wfp_1",
        null,
        "25.89",
        "15.00",
        "pending",
        null,
        "2026-12-03T00:00:00.000Z",
      ]);

      const applied = createDb();
      await apply(applied.db, "settlement.wallet.prepaid-clawed-back.v1", {
        accountId: "acc_seller",
        disputeId: "dp_1",
        fundingId: "wfp_1",
        ledgerEntryId: "led_wallet_funding_clawback_dp_1",
        disputeAmount: "25.89",
        disputeFeeAmount: "15.00",
        prepaidPortions: [{ fundingId: "wfp_1", amount: "25.00" }],
        availableAmount: "0.89",
        currencyCode: "usd",
        appliedAt: "2026-12-03T00:05:00.000Z",
      });
      expect(itemCalls(applied.calls)[0]!.values).toEqual([
        "acc_seller",
        "dispute",
        "dp_1",
        "applied",
        "2026-12-03T00:05:00.000Z",
      ]);
    });
  });
});
