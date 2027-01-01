import { describe, expect, it, vi } from "vitest";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgQueryResult } from "@chase-sets/event-core-postgres";
import { createWalletRuntime } from "../../api/runtime";
import { noPrepaidSpendWait } from "../../tests/prepaid-spend-wait.test-data";
import { buildSettlementPaymentInputProjectionHandlers } from "./payment-source-projection";

function createDb() {
  const queryMock = vi.fn<(text: string, values?: readonly unknown[]) => Promise<PgQueryResult<never>>>(async () => ({
    rows: [],
  }));
  const db: PgQueryable = {
    query: async <Row = Record<string, unknown>>(
      text: string,
      values?: readonly unknown[],
    ): Promise<PgQueryResult<Row>> => {
      return queryMock(text, values);
    },
  };

  return { db, queryMock };
}

function transportEvent(type: string, data: Record<string, unknown>, streamVersion = 1) {
  return buildTransportEvent(type, data, {
    id: `evt_${streamVersion}`,
    streamId: "payments.payment-pay_1",
    streamVersion,
    globalPosition: "1",
    tenantId: "tnt_test",
    audit: {
      performedByUserId: "usr_test",
      forAccountId: "acc_buyer",
    },
    trace: {},
    timing: {
      occurredAt: "2026-05-01T00:00:00.000Z",
      recordedAt: "2026-05-01T00:00:00.000Z",
    },
  });
}

describe("settlement payment source projection", () => {
  it("does not reallocate a captured credit after zero balance becomes negative", async () => {
    const { db } = createDb();
    const { eventStore } = createInMemoryEventStore();
    const wallets = createWalletRuntime({ eventStore, db, checkpointStore: {} as never });
    const handlers = buildSettlementPaymentInputProjectionHandlers(db, wallets);
    const event = transportEvent("payments.payment-captured", {
      paymentId: "pay_1",
      buyerAccountId: "acc_buyer",
      currencyCode: "usd",
      capturedAt: "2026-05-01T00:00:00.000Z",
      processorStatus: "succeeded",
      sellerPayouts: [
        {
          orderId: "ord_1",
          sellerAccountId: "acc_seller",
          sellerItemNetAmount: "20.00",
          shippingAllowanceAmount: "3.00",
          sellerShippingPayoutAmount: "3.00",
          sellerPayoutAmount: "23.00",
        },
      ],
    });
    await handlers["payments.payment-captured"]!(event);
    await wallets.postEntry(
      {
        accountId: "acc_seller" as never,
        ledgerEntryId: "led_debit" as never,
        kind: "refund",
        direction: "debit",
        amount: "15.00",
        allowNegativeBalance: true,
      },
      { tenantId: event.tenantId, audit: event.audit },
    );
    // The old implementation reads this changed projection and chooses new _pending identities.
    vi.spyOn(wallets, "getWallet").mockResolvedValue({ available_balance_amount: "-15.00" } as never);
    await handlers["payments.payment-captured"]!(event);
    expect(wallets.getWallet).not.toHaveBeenCalled();
    const state = await wallets.loadWalletState("acc_seller" as never);
    expect(state.totalCreditedAmount).toBe("23.00");
    expect(state.entries.filter((entry) => entry.direction === "credit").map((entry) => entry.ledgerEntryId)).toEqual([
      "led_sale_pay_1_ord_1",
      "led_shipping_allowance_pay_1_ord_1",
    ]);
  });

  it("records one replay-idempotent protection reserve contribution per captured order", async () => {
    const { db, queryMock } = createDb();
    queryMock.mockImplementation(async (sql) => ({
      rows: sql.includes("INSERT INTO settlement_protection_reserve_facts")
        ? [{ fact_id: "protection_contribution_pay_1_ord_1" } as never]
        : [],
    }));
    const handlers = buildSettlementPaymentInputProjectionHandlers(db);

    await handlers["payments.payment-captured"]!(
      transportEvent("payments.payment-captured", {
        paymentId: "pay_1",
        buyerAccountId: "acc_buyer",
        processorStatus: "succeeded",
        capturedAt: "2026-05-01T00:00:00.000Z",
        sellerPayouts: [
          {
            orderId: "ord_1",
            sellerAccountId: "acc_seller",
            sellerItemNetAmount: "47.50",
            shippingAllowanceAmount: "2.00",
            sellerShippingPayoutAmount: "2.50",
            sellerPayoutAmount: "49.50",
            protectionAmount: "0.50",
            protectionAllowanceAmount: "0.50",
            protectionOverageAmount: "0.00",
          },
        ],
      }),
    );

    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO settlement_protection_reserve_facts"), [
      "protection_contribution_pay_1_ord_1",
      "ord_1",
      "pay_1",
      1,
      "0.50",
      "0.50",
      "0.00",
      "2026-05-01T00:00:00.000Z",
    ]);
  });

  it("reverses the original protection funding split exactly on a full-order refund", async () => {
    const db = {
      query: vi.fn(async (sql: string) =>
        sql.includes("SELECT amount::text AS amount")
          ? { rows: [{ amount: "52.50", seller_payouts: [] }] }
          : { rows: [] },
      ),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never);

    await handlers["payments.payment-refunded"]!(
      transportEvent("payments.payment-refunded", {
        paymentId: "pay_1",
        amount: "52.50",
        refundedAmount: "52.50",
        currencyCode: "usd",
        processorStatus: "refunded",
        refundedAt: "2026-05-01T01:00:00.000Z",
        orderRefundAmounts: [{ orderId: "ord_1", amount: "52.50" }],
        refundedOrderAmounts: [{ orderId: "ord_1", amount: "52.50" }],
        orderRefundCaps: [{ orderId: "ord_1", amount: "52.50" }],
        sellerPayouts: [
          {
            orderId: "ord_1",
            sellerAccountId: "acc_seller",
            sellerItemNetAmount: "47.50",
            shippingAllowanceAmount: "2.00",
            sellerShippingPayoutAmount: "2.50",
            sellerPayoutAmount: "49.60",
            protectionAmount: "0.50",
            protectionAllowanceAmount: "0.40",
            protectionOverageAmount: "0.10",
          },
        ],
      }),
    );

    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO settlement_protection_reserve_facts"), [
      "protection_reversal_pay_1_ord_1_1",
      "ord_1",
      "pay_1",
      1,
      "0.50",
      "0.40",
      "0.10",
      "2026-05-01T01:00:00.000Z",
    ]);
  });

  it("records trust-signal eligibility only for fee-bearing external payment orders", async () => {
    const { db, queryMock } = createDb();
    const handlers = buildSettlementPaymentInputProjectionHandlers(db);

    await handlers["payments.payment-created"]!(
      transportEvent("payments.payment-created", {
        paymentId: "pay_card",
        buyerAccountId: "acc_buyer",
        orderIds: ["ord_fee_bearing"],
        sellerPayouts: [
          {
            orderId: "ord_fee_bearing",
            sellerAccountId: "acc_seller",
            sellerItemNetAmount: "19.00",
            shippingAllowanceAmount: "1.00",
            sellerShippingPayoutAmount: "1.00",
            sellerPayoutAmount: "20.00",
          },
        ],
        amount: "21.00",
        balanceCreditAmount: "0.00",
        processorAmount: "21.00",
        marketplaceSalesFeeAmount: "1.00",
        currencyCode: "usd",
        processorName: "stripe",
        processorPaymentReference: "pi_1",
        processorStatus: "requires_capture",
        createdAt: "2026-05-01T00:00:00.000Z",
      }),
    );
    await handlers["payments.payment-created"]!(
      transportEvent("payments.payment-created", {
        paymentId: "pay_balance",
        buyerAccountId: "acc_buyer",
        orderIds: ["ord_balance"],
        sellerPayouts: [
          {
            orderId: "ord_balance",
            sellerAccountId: "acc_seller",
            sellerItemNetAmount: "19.00",
            shippingAllowanceAmount: "1.00",
            sellerShippingPayoutAmount: "1.00",
            sellerPayoutAmount: "20.00",
          },
        ],
        amount: "20.00",
        balanceCreditAmount: "20.00",
        processorAmount: "0.00",
        marketplaceSalesFeeAmount: "1.00",
        currencyCode: "usd",
        processorName: "stripe",
        processorPaymentReference: "balance-credit",
        processorStatus: "captured",
        createdAt: "2026-05-01T00:00:00.000Z",
      }),
    );
    await handlers["payments.payment-created"]!(
      transportEvent("payments.payment-created", {
        paymentId: "pay_fee_locked",
        buyerAccountId: "acc_buyer",
        orderIds: ["ord_fee_locked"],
        sellerPayouts: [
          {
            orderId: "ord_fee_locked",
            sellerAccountId: "acc_seller",
            sellerItemNetAmount: "20.00",
            shippingAllowanceAmount: "0.00",
            sellerShippingPayoutAmount: "0.00",
            sellerPayoutAmount: "20.00",
          },
        ],
        amount: "20.00",
        balanceCreditAmount: "0.00",
        processorAmount: "20.00",
        marketplaceSalesFeeAmount: "0.00",
        currencyCode: "usd",
        processorName: "stripe",
        processorPaymentReference: "pi_2",
        processorStatus: "requires_capture",
        createdAt: "2026-05-01T00:00:00.000Z",
      }),
    );

    const trustSourceCalls = queryMock.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT INTO settlement_order_trust_signal_sources"),
    );
    expect(trustSourceCalls.map(([, values]) => values)).toEqual([
      ["ord_fee_bearing", "acc_seller", true, "2026-05-01T00:00:00.000Z"],
      ["ord_balance", "acc_seller", false, "2026-05-01T00:00:00.000Z"],
      ["ord_fee_locked", "acc_seller", false, "2026-05-01T00:00:00.000Z"],
    ]);
  });

  it("does not credit seller wallets when a payment is only authorized", async () => {
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const wallets = {
      postEntry: vi.fn(async () => ({ accountId: "acc_seller", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await handlers["payments.payment-authorized"]!(
      transportEvent("payments.payment-authorized", {
        paymentId: "pay_1",
        processorStatus: "unpaid",
        authorizedAt: "2026-05-01T00:00:00.000Z",
      }),
    );

    expect(wallets.postEntry).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("UPDATE settlement_payment_sources"), [
      "pay_1",
      "unpaid",
      "2026-05-01T00:00:00.000Z",
      1,
    ]);
  });

  it("credits item proceeds and shipping allowance separately when a payment captures", async () => {
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const { eventStore } = createInMemoryEventStore();
    const wallets = createWalletRuntime({ eventStore, db, checkpointStore: {} as never });
    const handlers = buildSettlementPaymentInputProjectionHandlers(db, wallets);

    await handlers["payments.payment-captured"]!(
      transportEvent("payments.payment-captured", {
        paymentId: "pay_1",
        buyerAccountId: "acc_buyer",
        balanceCreditAmount: "0.00",
        currencyCode: "usd",
        processorStatus: "succeeded",
        capturedAt: "2026-05-01T00:00:00.000Z",
        sellerPayouts: [
          {
            orderId: "ord_1",
            sellerAccountId: "acc_seller",
            sellerItemNetAmount: "19.00",
            shippingAllowanceAmount: "1.00",
            sellerShippingPayoutAmount: "1.00",
            sellerPayoutAmount: "20.00",
          },
        ],
      }),
    );

    const state = await wallets.loadWalletState("acc_seller" as never);
    expect(state.totalCreditedAmount).toBe("20.00");
    expect(state.entries).toMatchObject([
      {
        ledgerEntryId: "led_sale_pay_1_ord_1",
        kind: "sale",
        direction: "credit",
        amount: "19.00",
        fundsStatus: "pending",
        currencyCode: "usd",
        orderId: "ord_1",
        paymentId: "pay_1",
      },
      {
        ledgerEntryId: "led_shipping_allowance_pay_1_ord_1",
        kind: "rebate",
        direction: "credit",
        amount: "1.00",
        fundsStatus: "pending",
        currencyCode: "usd",
        orderId: "ord_1",
        paymentId: "pay_1",
      },
    ]);
  });

  it("audits capped fee lines and credits the byte-exact multi-quantity seller net", async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    const { eventStore } = createInMemoryEventStore();
    const wallets = createWalletRuntime({ eventStore, db, checkpointStore: {} as never });
    const handlers = buildSettlementPaymentInputProjectionHandlers(db, wallets);
    const feeLines = (
      [
        ["line_10", "10.00", 1, "0.50", "0.50"],
        ["line_400", "400.00", 1, "20.00", "20.00"],
        ["line_600", "600.00", 1, "25.00", "25.00"],
        ["line_1000", "1000.00", 3, "25.00", "75.00"],
      ] as const
    ).map(([lineId, unitPriceAmount, quantity, unitFee, totalFee]) => ({
      lineId,
      unitPriceAmount,
      quantity,
      marketplaceSalesFeePercentageBps: 500,
      marketplaceSalesFeeFixedAmount: "0.00",
      marketplaceSalesFeeCapAmount: "25.00",
      marketplaceSalesFeeUnitAmount: unitFee,
      marketplaceSalesFeeTotalAmount: totalFee,
    }));

    await handlers["payments.payment-captured"]!(
      transportEvent("payments.payment-captured", {
        paymentId: "pay_cap_examples",
        buyerAccountId: "acc_buyer",
        balanceCreditAmount: "0.00",
        currencyCode: "usd",
        processorStatus: "succeeded",
        capturedAt: "2026-07-12T00:00:00.000Z",
        sellerPayouts: [
          {
            orderId: "ord_cap_examples",
            sellerAccountId: "acc_seller",
            marketplaceSalesFeeAmount: "120.50",
            marketplaceSalesFeeLines: feeLines,
            sellerItemNetAmount: "3889.50",
            shippingAllowanceAmount: "0.00",
            sellerShippingPayoutAmount: "0.00",
            sellerPayoutAmount: "3889.50",
          },
        ],
      }),
    );

    const state = await wallets.loadWalletState("acc_seller" as never);
    expect(state.totalCreditedAmount).toBe("3889.50");
    expect(state.entries).toMatchObject([
      {
        ledgerEntryId: "led_sale_pay_cap_examples_ord_cap_examples",
        amount: "3889.50",
      },
    ]);
  });

  it("rejects settlement economics that do not apply the snapshotted per-item cap", async () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    const wallets = { postEntry: vi.fn(async () => ({ accountId: "acc_seller", version: 1 })) };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await expect(
      handlers["payments.payment-captured"]!(
        transportEvent("payments.payment-captured", {
          paymentId: "pay_uncapped",
          buyerAccountId: "acc_buyer",
          balanceCreditAmount: "0.00",
          currencyCode: "usd",
          processorStatus: "succeeded",
          capturedAt: "2026-07-12T00:00:00.000Z",
          sellerPayouts: [
            {
              orderId: "ord_uncapped",
              sellerAccountId: "acc_seller",
              marketplaceSalesFeeAmount: "30.00",
              marketplaceSalesFeeLines: [
                {
                  lineId: "line_600",
                  unitPriceAmount: "600.00",
                  quantity: 1,
                  marketplaceSalesFeePercentageBps: 500,
                  marketplaceSalesFeeFixedAmount: "0.00",
                  marketplaceSalesFeeCapAmount: "25.00",
                  marketplaceSalesFeeUnitAmount: "30.00",
                  marketplaceSalesFeeTotalAmount: "30.00",
                },
              ],
              sellerItemNetAmount: "570.00",
              shippingAllowanceAmount: "0.00",
              sellerShippingPayoutAmount: "0.00",
              sellerPayoutAmount: "570.00",
            },
          ],
        }),
      ),
    ).rejects.toThrow("Marketplace sales fee breakdown does not reproduce the snapshotted fee.");
    expect(wallets.postEntry).not.toHaveBeenCalled();
  });

  it("credits the platform revenue account for the authenticity check fee (m109 #4275) on capture", async () => {
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const wallets = {
      postEntry: vi.fn(async () => ({ accountId: "acc_platform_authenticity_fee_revenue", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await handlers["payments.payment-captured"]!(
      transportEvent("payments.payment-captured", {
        paymentId: "pay_authenticity_1",
        buyerAccountId: "acc_buyer",
        balanceCreditAmount: "0.00",
        currencyCode: "usd",
        processorStatus: "succeeded",
        capturedAt: "2026-05-01T00:00:00.000Z",
        authenticityFeeAmount: "11.00",
        sellerPayouts: [],
      }),
    );

    expect(wallets.postEntry).toHaveBeenCalledTimes(1);
    expect(wallets.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_platform_authenticity_fee_revenue",
        ledgerEntryId: "led_authenticity_fee_pay_authenticity_1",
        kind: "authenticity-fee",
        direction: "credit",
        amount: "11.00",
        currencyCode: "usd",
        fundsStatus: "available",
        paymentId: "pay_authenticity_1",
      }),
      expect.objectContaining({
        tenantId: "tnt_test",
      }),
    );
  });

  it("does not post an authenticity check fee ledger entry when the buyer did not opt in", async () => {
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const wallets = {
      postEntry: vi.fn(async () => ({ accountId: "acc_platform_authenticity_fee_revenue", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await handlers["payments.payment-captured"]!(
      transportEvent("payments.payment-captured", {
        paymentId: "pay_no_authenticity",
        buyerAccountId: "acc_buyer",
        balanceCreditAmount: "0.00",
        currencyCode: "usd",
        processorStatus: "succeeded",
        capturedAt: "2026-05-01T00:00:00.000Z",
        sellerPayouts: [],
      }),
    );

    expect(wallets.postEntry).not.toHaveBeenCalled();
  });

  it("applies new sale credits to a negative balance before leaving excess funds pending", async () => {
    const db = {
      query: vi.fn(async () => ({ rows: [] })),
    };
    const { eventStore } = createInMemoryEventStore();
    const wallets = createWalletRuntime({ eventStore, db, checkpointStore: {} as never });
    const event = transportEvent("payments.payment-captured", {});
    await wallets.postEntry(
      {
        accountId: "acc_seller" as never,
        ledgerEntryId: "led_debit" as never,
        kind: "refund",
        direction: "debit",
        amount: "15.00",
        allowNegativeBalance: true,
      },
      { tenantId: event.tenantId, audit: event.audit },
    );
    const handlers = buildSettlementPaymentInputProjectionHandlers(db, wallets);

    await handlers["payments.payment-captured"]!(
      transportEvent("payments.payment-captured", {
        paymentId: "pay_1",
        buyerAccountId: "acc_buyer",
        balanceCreditAmount: "0.00",
        currencyCode: "usd",
        processorStatus: "succeeded",
        capturedAt: "2026-05-01T00:00:00.000Z",
        sellerPayouts: [
          {
            orderId: "ord_1",
            sellerAccountId: "acc_seller",
            sellerItemNetAmount: "20.00",
            shippingAllowanceAmount: "3.00",
            sellerShippingPayoutAmount: "3.00",
            sellerPayoutAmount: "23.00",
          },
        ],
      }),
    );

    const state = await wallets.loadWalletState("acc_seller" as never);
    expect(state.totalCreditedAmount).toBe("23.00");
    expect(state.availableBalanceAmount).toBe("0.00");
    expect(state.pendingBalanceAmount).toBe("8.00");
    expect(state.entries.filter((entry) => entry.direction === "credit")).toMatchObject([
      {
        ledgerEntryId: "led_sale_pay_1_ord_1_pending",
        amount: "5.00",
        fundsStatus: "pending",
      },
      {
        ledgerEntryId: "led_sale_pay_1_ord_1",
        amount: "15.00",
        fundsStatus: "available",
        description: "Negative balance offset from item sale proceeds for order ord_1",
      },
      {
        ledgerEntryId: "led_shipping_allowance_pay_1_ord_1",
        amount: "3.00",
        fundsStatus: "pending",
      },
    ]);
  });

  it("posts idempotent seller refund debits when a payment refund webhook is projected", async () => {
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT amount::text AS amount")) {
          return {
            rows: [
              {
                amount: "20.00",
                seller_payouts: [
                  {
                    orderId: "ord_1",
                    sellerAccountId: "acc_seller",
                    sellerItemNetAmount: "15.00",
                    shippingAllowanceAmount: "1.00",
                    sellerShippingPayoutAmount: "1.00",
                    sellerPayoutAmount: "16.00",
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const wallets = {
      postEntry: vi.fn(async () => ({ accountId: "acc_seller", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await handlers["payments.payment-refunded"]!(
      transportEvent("payments.payment-refunded", {
        paymentId: "pay_1",
        amount: "10.00",
        currencyCode: "usd",
        processorStatus: "succeeded",
        refundedAt: "2026-05-01T00:10:00.000Z",
      }),
    );

    expect(wallets.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_seller",
        ledgerEntryId: "led_refund_pay_1_ord_1_1",
        kind: "refund",
        direction: "debit",
        amount: "8.00",
        fundsStatus: "available",
        orderId: "ord_1",
        paymentId: "pay_1",
        // Refund-after-payout records a receivable instead of poisoning the stream.
        allowNegativeBalance: true,
      }),
      expect.objectContaining({
        tenantId: "tnt_test",
      }),
    );
  });

  it("debits only the refunded order's seller on a multi-seller payment", async () => {
    // Two sellers share one payment. A seller-funded refund attributed to ord_1
    // alone must never touch ord_2's seller, and the debit must equal that
    // seller's exposure for the refunded fraction exactly.
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT amount::text AS amount")) {
          return {
            rows: [
              {
                amount: "40.00",
                seller_payouts: [
                  {
                    orderId: "ord_1",
                    sellerAccountId: "acc_seller_1",
                    sellerItemNetAmount: "16.00",
                    shippingAllowanceAmount: "0.00",
                    sellerShippingPayoutAmount: "0.00",
                    sellerPayoutAmount: "16.00",
                  },
                  {
                    orderId: "ord_2",
                    sellerAccountId: "acc_seller_2",
                    sellerItemNetAmount: "18.00",
                    shippingAllowanceAmount: "0.00",
                    sellerShippingPayoutAmount: "0.00",
                    sellerPayoutAmount: "18.00",
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const wallets = {
      postEntry: vi.fn(async () => ({ accountId: "acc_seller_1", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await handlers["payments.payment-refunded"]!(
      transportEvent("payments.payment-refunded", {
        paymentId: "pay_1",
        amount: "10.00",
        currencyCode: "usd",
        processorStatus: "succeeded",
        orderRefundAmounts: [{ orderId: "ord_1", amount: "10.00" }],
        refundedOrderAmounts: [{ orderId: "ord_1", amount: "10.00" }],
        orderRefundCaps: [
          { orderId: "ord_1", amount: "20.00" },
          { orderId: "ord_2", amount: "20.00" },
        ],
        refundedAt: "2026-05-01T00:10:00.000Z",
      }),
    );

    // exposure $16 * (refund $10 / cap $20) = $8 to seller_1; seller_2 untouched.
    expect(wallets.postEntry).toHaveBeenCalledTimes(1);
    expect(wallets.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_seller_1",
        ledgerEntryId: "led_refund_pay_1_ord_1_1",
        amount: "8.00",
        allowNegativeBalance: true,
      }),
      expect.anything(),
    );
    expect(wallets.postEntry).not.toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "acc_seller_2" }),
      expect.anything(),
    );
  });

  it("posts each successive partial refund's incremental debit exactly once", async () => {
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT amount::text AS amount")) {
          return {
            rows: [
              {
                amount: "20.00",
                seller_payouts: [
                  {
                    orderId: "ord_1",
                    sellerAccountId: "acc_seller",
                    sellerItemNetAmount: "16.00",
                    shippingAllowanceAmount: "0.00",
                    sellerShippingPayoutAmount: "0.00",
                    sellerPayoutAmount: "16.00",
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const wallets = {
      postEntry: vi.fn(async () => ({ accountId: "acc_seller", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    // First partial refund: $5 of a $20 order -> exposure $16 * 5/20 = $4.
    await handlers["payments.payment-refunded"]!(
      transportEvent(
        "payments.payment-refunded",
        {
          paymentId: "pay_1",
          amount: "5.00",
          currencyCode: "usd",
          processorStatus: "succeeded",
          orderRefundAmounts: [{ orderId: "ord_1", amount: "5.00" }],
          refundedOrderAmounts: [{ orderId: "ord_1", amount: "5.00" }],
          orderRefundCaps: [{ orderId: "ord_1", amount: "20.00" }],
          refundedAt: "2026-05-01T00:10:00.000Z",
        },
        1,
      ),
    );

    // Second partial refund: cumulative $15 -> $16 * 15/20 - $16 * 5/20 = $8.
    await handlers["payments.payment-refunded"]!(
      transportEvent(
        "payments.payment-refunded",
        {
          paymentId: "pay_1",
          amount: "10.00",
          currencyCode: "usd",
          processorStatus: "succeeded",
          orderRefundAmounts: [{ orderId: "ord_1", amount: "10.00" }],
          refundedOrderAmounts: [{ orderId: "ord_1", amount: "15.00" }],
          orderRefundCaps: [{ orderId: "ord_1", amount: "20.00" }],
          refundedAt: "2026-05-01T00:20:00.000Z",
        },
        2,
      ),
    );

    const postedEntries = wallets.postEntry.mock.calls.map(
      (call) => (call as unknown as readonly [{ ledgerEntryId: string; amount: string }])[0],
    );
    const refundDebits = postedEntries.filter((entry) => entry.ledgerEntryId.startsWith("led_refund_"));
    expect(refundDebits).toEqual([
      expect.objectContaining({ ledgerEntryId: "led_refund_pay_1_ord_1_1", amount: "4.00" }),
      expect.objectContaining({ ledgerEntryId: "led_refund_pay_1_ord_1_2", amount: "8.00" }),
    ]);
  });

  it("prorates refund debit pennies by largest remainder when the event lacks per-order attribution", async () => {
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT amount::text AS amount")) {
          return {
            rows: [
              {
                amount: "0.03",
                seller_payouts: [
                  {
                    orderId: "ord_1",
                    sellerAccountId: "acc_seller_1",
                    sellerItemNetAmount: "0.01",
                    shippingAllowanceAmount: "0.00",
                    sellerShippingPayoutAmount: "0.00",
                    sellerPayoutAmount: "0.01",
                  },
                  {
                    orderId: "ord_2",
                    sellerAccountId: "acc_seller_2",
                    sellerItemNetAmount: "0.01",
                    shippingAllowanceAmount: "0.00",
                    sellerShippingPayoutAmount: "0.00",
                    sellerPayoutAmount: "0.01",
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const wallets = {
      postEntry: vi.fn(async () => ({ accountId: "acc_seller", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await handlers["payments.payment-refunded"]!(
      transportEvent("payments.payment-refunded", {
        paymentId: "pay_1",
        amount: "0.01",
        currencyCode: "usd",
        processorStatus: "succeeded",
        refundedAt: "2026-05-01T00:10:00.000Z",
      }),
    );

    expect(wallets.postEntry).toHaveBeenCalledTimes(1);
    expect(wallets.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_seller_1",
        ledgerEntryId: "led_refund_pay_1_ord_1_1",
        amount: "0.01",
        allowNegativeBalance: true,
      }),
      expect.objectContaining({
        tenantId: "tnt_test",
      }),
    );
  });

  it("posts chargeback clawbacks and releases won disputes against seller payout exposure", async () => {
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT amount::text AS amount")) {
          return {
            rows: [
              {
                amount: "20.00",
                seller_payouts: [
                  {
                    orderId: "ord_1",
                    sellerAccountId: "acc_seller",
                    sellerItemNetAmount: "15.00",
                    shippingAllowanceAmount: "1.00",
                    sellerShippingPayoutAmount: "1.00",
                    sellerPayoutAmount: "16.00",
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const wallets = {
      loadWalletState: vi.fn(async () => ({ entries: [] })),
      postEntry: vi.fn(async () => ({ accountId: "acc_seller", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await handlers["payments.payment-disputed"]!(
      transportEvent("payments.payment-disputed", {
        paymentId: "pay_1",
        providerDisputeId: "dp_123",
        amount: "10.00",
        currencyCode: "usd",
        processorStatus: "won",
        disputeStatus: "charge.dispute.closed",
        disputeMessage: "won",
        disputeLifecycleState: "won",
        disputedAt: "2026-05-01T00:15:00.000Z",
      }),
    );

    expect(wallets.postEntry).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        accountId: "acc_seller",
        ledgerEntryId: "led_chargeback_dp_123_ord_1",
        kind: "adjustment",
        direction: "debit",
        amount: "8.00",
        fundsStatus: "available",
        orderId: "ord_1",
        paymentId: "pay_1",
        allowNegativeBalance: true,
      }),
      expect.objectContaining({
        tenantId: "tnt_test",
      }),
    );
    expect(wallets.postEntry).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        accountId: "acc_seller",
        ledgerEntryId: "led_chargeback_release_dp_123_ord_1",
        kind: "adjustment",
        direction: "credit",
        amount: "8.00",
        fundsStatus: "available",
        orderId: "ord_1",
        paymentId: "pay_1",
      }),
      expect.objectContaining({
        tenantId: "tnt_test",
      }),
    );
  });

  it("keeps lost chargebacks as clawbacks without release credits", async () => {
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT amount::text AS amount")) {
          return {
            rows: [
              {
                amount: "20.00",
                seller_payouts: [
                  {
                    orderId: "ord_1",
                    sellerAccountId: "acc_seller",
                    sellerItemNetAmount: "15.00",
                    shippingAllowanceAmount: "1.00",
                    sellerShippingPayoutAmount: "1.00",
                    sellerPayoutAmount: "16.00",
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const wallets = {
      postEntry: vi.fn(async () => ({ accountId: "acc_seller", version: 1 })),
    };
    const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

    await handlers["payments.payment-disputed"]!(
      transportEvent("payments.payment-disputed", {
        paymentId: "pay_1",
        providerDisputeId: "dp_123",
        amount: "10.00",
        currencyCode: "usd",
        processorStatus: "lost",
        disputeStatus: "charge.dispute.closed",
        disputeMessage: "lost",
        disputeLifecycleState: "lost",
        disputedAt: "2026-05-01T00:15:00.000Z",
      }),
    );

    expect(wallets.postEntry).toHaveBeenCalledTimes(1);
    expect(wallets.postEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        ledgerEntryId: "led_chargeback_dp_123_ord_1",
        direction: "debit",
        amount: "8.00",
        allowNegativeBalance: true,
      }),
      expect.objectContaining({ tenantId: "tnt_test" }),
    );
  });

  describe("buyer-spend hold lifecycle", () => {
    function walletsWithSpies() {
      return {
        postEntry: vi.fn(async () => ({ accountId: "acc_buyer", version: 1 })),
        releaseSpendHold: vi.fn(async () => ({ accountId: "acc_buyer", holdId: "x", released: true })),
      };
    }

    it("posts the balance-credit debit and converts the hold at capture", async () => {
      const { db } = createDb();
      const wallets = walletsWithSpies();
      const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

      await handlers["payments.payment-captured"]!(
        transportEvent("payments.payment-captured", {
          paymentId: "pay_1",
          buyerAccountId: "acc_buyer",
          balanceCreditAmount: "50.00",
          currencyCode: "usd",
          processorStatus: "succeeded",
          capturedAt: "2026-05-01T00:00:00.000Z",
          sellerPayouts: [],
        }),
      );

      expect(wallets.postEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          ledgerEntryId: "led_balance_credit_pay_1",
          direction: "debit",
          amount: "50.00",
        }),
        expect.objectContaining({ tenantId: "tnt_test" }),
      );
      expect(wallets.releaseSpendHold).toHaveBeenCalledWith(
        expect.objectContaining({ holdId: "hold_balance_credit_pay_1", reason: "payment-captured" }),
        expect.objectContaining({ tenantId: "tnt_test" }),
      );
    });

    it("debits what the payment's hold reserved at capture: added funds first, once", async () => {
      const { db } = createDb();
      const { eventStore } = createInMemoryEventStore();
      const wallets = createWalletRuntime({
        eventStore,
        db,
        checkpointStore: {} as never,
        prepaidBalanceEnabled: () => true,
        prepaidSpendWait: noPrepaidSpendWait,
      });
      const handlers = buildSettlementPaymentInputProjectionHandlers(db, wallets);
      const buyer = "acc_buyer" as never;
      const context = { tenantId: "tnt_test" as never, audit: { performedByUserId: "usr_test" as never } as never };
      await wallets.creditPrepaidFunding(
        {
          accountId: buyer,
          fundingId: "wfp_1",
          requestedAmount: "30.00",
          feeAmount: "1.17",
          grossAmount: "31.17",
          currencyCode: "usd",
          capturedAt: "2026-04-30T00:00:00.000Z",
        },
        context,
      );
      await wallets.postEntry(
        {
          accountId: buyer,
          ledgerEntryId: "led_earned" as never,
          kind: "sale",
          direction: "credit",
          amount: "40.00",
          fundsStatus: "available",
        },
        context,
      );
      await wallets.placeSpendHold(
        { accountId: buyer, holdId: "hold_balance_credit_pay_1", paymentId: "pay_1" as never, amount: "50.00" },
        context,
      );
      const captured = transportEvent("payments.payment-captured", {
        paymentId: "pay_1",
        buyerAccountId: "acc_buyer",
        balanceCreditAmount: "50.00",
        currencyCode: "usd",
        processorStatus: "succeeded",
        capturedAt: "2026-05-01T00:00:00.000Z",
        sellerPayouts: [],
      });

      await handlers["payments.payment-captured"]!(captured);
      await handlers["payments.payment-captured"]!(captured);

      const state = await wallets.loadWalletState(buyer);
      expect(state.prepaidBalanceAmount).toBe("0.00");
      expect(state.availableBalanceAmount).toBe("20.00");
      expect(state.heldBalanceAmount).toBe("0.00");
      expect(state.spendHolds).toMatchObject([{ holdId: "hold_balance_credit_pay_1", status: "released" }]);
      expect(state.entries.filter((entry) => entry.direction === "debit")).toMatchObject([
        {
          ledgerEntryId: "led_balance_credit_pay_1",
          amount: "50.00",
          prepaidPortions: [{ fundingId: "wfp_1", amount: "30.00" }],
        },
      ]);
    });

    it("releases the hold when a payment fails", async () => {
      const { db } = createDb();
      const wallets = walletsWithSpies();
      const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

      await handlers["payments.payment-failed"]!(
        transportEvent("payments.payment-failed", {
          paymentId: "pay_1",
          buyerAccountId: "acc_buyer",
          balanceCreditAmount: "50.00",
          currencyCode: "usd",
          processorStatus: "failed",
          failureCode: "card_declined",
          failureMessage: "declined",
          failedAt: "2026-05-01T00:00:00.000Z",
        }),
      );

      expect(wallets.releaseSpendHold).toHaveBeenCalledWith(
        expect.objectContaining({ holdId: "hold_balance_credit_pay_1", reason: "payment-failed" }),
        expect.objectContaining({ tenantId: "tnt_test" }),
      );
    });

    it("recovers the buyer and reserved credit from the source row to release the hold on cancellation", async () => {
      const { db, queryMock } = createDb();
      queryMock.mockImplementation(async (sql: string) => {
        if (String(sql).includes("SELECT buyer_account_id, balance_credit_amount")) {
          return { rows: [{ buyer_account_id: "acc_buyer", balance_credit_amount: "50.00" }] } as never;
        }
        return { rows: [] } as never;
      });
      const wallets = walletsWithSpies();
      const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

      await handlers["payments.payment-cancelled"]!(
        transportEvent("payments.payment-cancelled", {
          paymentId: "pay_1",
          cancelledAt: "2026-05-01T00:00:00.000Z",
        }),
      );

      expect(wallets.releaseSpendHold).toHaveBeenCalledWith(
        expect.objectContaining({ holdId: "hold_balance_credit_pay_1", reason: "payment-cancelled" }),
        expect.objectContaining({ tenantId: "tnt_test" }),
      );
    });

    it("does not touch holds for a payment that applied no wallet credit", async () => {
      const { db } = createDb();
      const wallets = walletsWithSpies();
      const handlers = buildSettlementPaymentInputProjectionHandlers(db as never, wallets as never);

      await handlers["payments.payment-captured"]!(
        transportEvent("payments.payment-captured", {
          paymentId: "pay_1",
          buyerAccountId: "acc_buyer",
          balanceCreditAmount: "0.00",
          currencyCode: "usd",
          processorStatus: "succeeded",
          capturedAt: "2026-05-01T00:00:00.000Z",
          sellerPayouts: [],
        }),
      );

      expect(wallets.releaseSpendHold).not.toHaveBeenCalled();
    });
  });
});
