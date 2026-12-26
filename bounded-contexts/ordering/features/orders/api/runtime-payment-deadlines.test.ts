import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import {
  context,
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  shipFromAddress,
  shippingAddress,
  taxSnapshot,
} from "./runtime-test-harness";

type QueryCall = Readonly<{
  text: string;
  values?: readonly unknown[];
}>;

function createOrderCommand(orderId = "ord_deadline") {
  return {
    type: "CreateOrder",
    orderId,
    sourceType: "cart-checkout",
    sourceReferenceId: null,
    buyerAccountId: "acc_buyer",
    sellerAccountId: "acc_seller",
    shippingOption: "standard",
    itemSubtotalAmount: "20.00",
    shippingBaseAmount: "4.99",
    shippingDiscountAmount: "0.00",
    shippingChargeAmount: "4.99",
    shippingPlanSnapshot: {},
    salesTaxAmount: "0.00",
    taxSnapshot,
    totalAmount: "24.99",
    shippingDestinationSnapshot: shippingAddress,
    shippingOriginSnapshot: shipFromAddress,
    commercialTermsSnapshot: {
      marketplaceSalesFeeAmount: "1.00",
      sellerNetAmount: "19.00",
      termsScheduleId: "cts_default",
      termsAgreementId: null,
      termsResolvedAt: "2026-03-31T00:00:00.000Z",
    },
    lines: [
      {
        lineId: "oli_1",
        listingId: "lst_1",
        inventoryItemId: "inv_1",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        itemTitle: "Charizard",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        gradedCard: null,
        unitPriceAmount: "20.00",
        quantity: 1,
        lineTotalAmount: "20.00",
        marketplaceSalesFeeUnitAmount: "1.00",
        marketplaceSalesFeeTotalAmount: "1.00",
        sellerNetUnitAmount: "19.00",
        sellerNetTotalAmount: "19.00",
      },
    ],
    reservationRequests: [
      {
        reservationRequestId: "rsv_1",
        inventoryItemId: "inv_1",
        sellerAccountId: "acc_seller",
        quantity: 1,
      },
    ],
  } as const;
}

async function createPendingPaymentOrder(
  services: ReturnType<typeof createOrderingOrderRuntimeForTest>,
  orderId = "ord_deadline",
) {
  await services.commandHandler({
    streamId: `ordering.order-${orderId}`,
    command: createOrderCommand(orderId) as never,
    context,
  });
  await services.commandHandler({
    streamId: `ordering.order-${orderId}`,
    command: {
      type: "RecordReservationConfirmed",
      reservationRequestId: "rsv_1",
      holdId: "hld_1",
      confirmedAt: "2026-03-31T00:00:00.000Z",
    },
    context,
  });
}

function createDeadlineDb(
  candidateOrderIds: readonly string[],
  queryCalls: QueryCall[],
  paymentId: string | null = null,
  paymentIdOnRecheck: (orderId: string) => string | null | "no longer due" = () => paymentId,
  captureReceived: (orderId: string, recheck: boolean) => boolean = () => false,
) {
  const db = {
    query: vi.fn(async (text: string, values?: readonly unknown[]) => {
      queryCalls.push({ text, values });
      if (text.includes("page.order_id = $2")) {
        const orderId = String(values?.[1]);
        const current = paymentIdOnRecheck(orderId);
        return current === "no longer due"
          ? { rows: [], rowCount: 0 }
          : {
              rows: [
                {
                  order_id: orderId,
                  buyer_account_id: "acc_buyer",
                  payment_id: current,
                  payment_deadline_at: deadline.now,
                  capture_received: captureReceived(orderId, true),
                },
              ],
              rowCount: 1,
            };
      }
      if (text.includes("FROM ordering_order_pages AS page") && text.includes("payment_deadline_at")) {
        const [now, limit, afterDeadline, afterOrderId] = values as [string, number, string?, string?];
        const rows = candidateOrderIds
          .map((orderId) => ({
            order_id: orderId,
            buyer_account_id: "acc_buyer",
            payment_id: paymentId,
            payment_deadline_at: orderId === "ord_newer" ? "2026-03-31T01:01:00.000Z" : deadline.now,
            capture_received: captureReceived(orderId, false),
          }))
          .filter(
            (row) =>
              row.payment_deadline_at <= now &&
              (!afterDeadline ||
                row.payment_deadline_at > afterDeadline ||
                (row.payment_deadline_at === afterDeadline && row.order_id > (afterOrderId ?? ""))),
          )
          .slice(0, limit);
        return {
          rows,
          rowCount: rows.length,
        };
      }
      if (text.includes("SELECT source_type, source_reference_id, buyer_account_id")) {
        return {
          rows: [{ source_type: "cart-checkout", source_reference_id: null, buyer_account_id: "acc_buyer" }],
          rowCount: 1,
        };
      }
      if (text.includes("FROM ordering_order_line_pages")) {
        return { rows: [{ listing_id: "lst_1" }], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }),
    connect: async () => ({ query: db.query, release: () => {} }),
  };
  return db;
}

const shippingQuotePolicy = {
  quote: () => ({
    shippingOption: "standard" as const,
    baseAmount: "4.99",
    discountAmount: "0.00",
    chargeAmount: "4.99",
  }),
};

const deadline = { now: "2026-03-31T01:00:00.000Z", limit: 10 };
const unpaid = async () => "not-captured" as const;
const noneDeferred = {
  "payment-unverified": 0,
  "processor-unreachable": 0,
  "payment-open": 0,
  "capture-not-recorded": 0,
  "capture-not-received": 0,
  "capture-not-applied": 0,
  "cancel-failed": 0,
};

describe("ordering order runtime: payment deadlines", () => {
  it.each([
    ["card", "2026-03-31T01:00:00.000Z", "ordering-payment-deadline-card-v1"],
    ["bank-account", "2026-04-05T00:00:00.000Z", "ordering-payment-deadline-bank-account-v1"],
    ["platform-credit", "2026-03-31T00:15:00.000Z", "ordering-payment-deadline-platform-credit-v1"],
  ] as const)(
    "records %s payment deadlines from pending-payment inputs",
    async (paymentMethodCategory, deadline, token) => {
      const queryCalls: QueryCall[] = [];
      const db = {
        query: vi.fn(async (text: string, values?: readonly unknown[]) => {
          queryCalls.push({ text, values });
          if (text.includes("SELECT order_id, pending_payment_at")) {
            return {
              rows: [{ order_id: "ord_1", pending_payment_at: "2026-03-31T00:00:00.000Z" }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 1 };
        }),
      };
      const { eventStore } = createInMemoryEventStore();
      const services = createOrderingOrderRuntimeForTest({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        shippingQuotePolicy,
      });

      await expect(
        services.recordPaymentDeadlineStarted({
          paymentId: "pay_1",
          orderIds: ["ord_1"],
          paymentMethodCategory,
          paymentStartedAt: "2026-03-31T00:00:00.000Z",
        }),
      ).resolves.toBe(1);

      expect(queryCalls.at(-1)?.values).toEqual([
        "ord_1",
        "pay_1",
        paymentMethodCategory,
        deadline,
        token,
        "2026-03-31T00:00:00.000Z",
      ]);
    },
  );

  it("gives a payment retried after the order's own deadline time to finish", async () => {
    const queryCalls: QueryCall[] = [];
    const db = {
      query: vi.fn(async (text: string, values?: readonly unknown[]) => {
        queryCalls.push({ text, values });
        return text.includes("SELECT order_id, pending_payment_at")
          ? { rows: [{ order_id: "ord_1", pending_payment_at: "2026-03-31T00:00:00.000Z" }], rowCount: 1 }
          : { rows: [], rowCount: 1 };
      }),
    };
    const { eventStore } = createInMemoryEventStore();
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      shippingQuotePolicy,
    });

    await services.recordPaymentDeadlineStarted({
      paymentId: "pay_2",
      orderIds: ["ord_1"],
      paymentMethodCategory: "card",
      paymentStartedAt: "2026-03-31T01:01:00.000Z",
    });

    expect(queryCalls.at(-1)?.values).toEqual([
      "ord_1",
      "pay_2",
      "card",
      "2026-03-31T01:11:00.000Z",
      "ordering-payment-deadline-started-payment-v1",
      "2026-03-31T01:01:00.000Z",
    ]);
  });

  it("records terminal payment failure deadlines with the grace policy token", async () => {
    const queryCalls: QueryCall[] = [];
    const db = {
      query: vi.fn(async (text: string, values?: readonly unknown[]) => {
        queryCalls.push({ text, values });
        return { rows: [], rowCount: 2 };
      }),
    };
    const { eventStore } = createInMemoryEventStore();
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      shippingQuotePolicy,
    });

    await expect(
      services.recordTerminalPaymentFailureDeadline({
        paymentId: "pay_1",
        orderIds: ["ord_1", "ord_2"],
        failedAt: "2026-03-31T00:00:00.000Z",
        failureCode: "requires_payment_method",
      }),
    ).resolves.toBe(2);

    expect(queryCalls[0]?.values).toEqual([
      ["ord_1", "ord_2"],
      "pay_1",
      "2026-03-31T00:05:00.000Z",
      "ordering-payment-deadline-terminal-failure-grace-v1",
      "2026-03-31T00:00:00.000Z",
      "requires_payment_method",
    ]);
  });

  it("cancels breached pending-payment orders through the order command path", async () => {
    const queryCalls: QueryCall[] = [];
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_deadline"], queryCalls) as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);

    await expect(
      services.sweepBreachedPaymentDeadlines({ ...deadline, reconcilePayment: unpaid }, context),
    ).resolves.toMatchObject({ checked: 1, cancelled: 1, progressed: 0, deferred: 0, failed: 0 });

    expect(readAllEvents().find((event) => event.eventType === "ordering.order.cancelled")?.payload).toMatchObject({
      orderId: "ord_deadline",
      reason: "payment-deadline",
      buyerEmail: "jane@example.com",
      reservationRequests: [
        expect.objectContaining({
          reservationRequestId: "rsv_1",
          holdId: "hld_1",
          status: "confirmed",
        }),
      ],
    });
    expect(queryCalls[0]?.values).toEqual(["2026-03-31T01:00:00.000Z", 11, null, null]);
  });

  it("keeps an expired order whose processor charge succeeded without a webhook", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const reconcilePayment = vi.fn(async () => "captured" as const);
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_deadline"], []) as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);

    await expect(
      services.sweepBreachedPaymentDeadlines(
        { ...deadline, now: "2026-03-31T02:00:00.000Z", reconcilePayment },
        context,
      ),
    ).resolves.toMatchObject({
      checked: 1,
      cancelled: 0,
      progressed: 0,
      deferred: 1,
      deferredOrders: [{ orderId: "ord_deadline", reason: "capture-not-received" }],
      failed: 0,
    });

    expect(reconcilePayment).toHaveBeenCalledExactlyOnceWith(
      { orderId: "ord_deadline", buyerAccountId: "acc_buyer" },
      context,
    );
    expect(readAllEvents().some((event) => event.eventType === "ordering.order.cancelled")).toBe(false);
  });

  it.each([
    ["is no longer due", "no longer due", { progressed: 1, deferred: 0 }],
    ["has another payment", "pay_2", { progressed: 0, deferred: 1 }],
  ] as const)("keeps an order that %s once its payment has been checked", async (_, current, expected) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    let paymentChecked = false;
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_deadline"], [], "pay_1", () => (paymentChecked ? current : "pay_1")) as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);
    const reconcilePayment = vi.fn(async () => {
      paymentChecked = true;
      return "not-captured" as const;
    });

    await expect(
      services.sweepBreachedPaymentDeadlines({ ...deadline, reconcilePayment }, context),
    ).resolves.toMatchObject({ checked: 1, cancelled: 0, failed: 0, ...expected });
    expect(readAllEvents().some((event) => event.eventType === "ordering.order.cancelled")).toBe(false);
  });

  it("does not cancel on an inconclusive lookup and still processes the next candidate", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const reconcilePayment = vi.fn(unpaid).mockRejectedValueOnce(new Error("processor unavailable"));
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_deadline", "ord_unpaid"], [], "pay_1") as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);
    await createPendingPaymentOrder(services, "ord_unpaid");

    await expect(services.sweepBreachedPaymentDeadlines({ ...deadline, reconcilePayment }, context)).resolves.toEqual({
      checked: 2,
      notReached: 0,
      cancelled: 1,
      progressed: 0,
      deferred: 1,
      deferredByReason: { ...noneDeferred, "payment-unverified": 1 },
      deferredOrders: [{ orderId: "ord_deadline", reason: "payment-unverified" }],
      failed: 0,
    });
    expect(reconcilePayment).toHaveBeenNthCalledWith(
      1,
      { orderId: "ord_deadline", buyerAccountId: "acc_buyer", paymentId: "pay_1" },
      context,
    );
    expect(
      readAllEvents()
        .filter((event) => event.eventType === "ordering.order.cancelled")
        .map((event) => event.payload),
    ).toEqual([expect.objectContaining({ orderId: "ord_unpaid" })]);
  });

  it("keeps an order for as long as its payment cannot be verified and cancels it once it can", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    let processorAvailable = false;
    const reconcilePayment = vi.fn(async () => {
      if (!processorAvailable) throw new Error("processor unavailable");
      return "not-captured" as const;
    });
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_deadline"], []) as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);

    for (const now of ["2026-03-31T01:04:59.999Z", "2026-03-31T01:05:00.000Z", "2026-04-07T01:00:00.000Z"]) {
      await expect(
        services.sweepBreachedPaymentDeadlines({ ...deadline, now, reconcilePayment }, context),
      ).resolves.toMatchObject({
        checked: 1,
        deferred: 1,
        deferredOrders: [{ orderId: "ord_deadline", reason: "payment-unverified" }],
        cancelled: 0,
        failed: 0,
      });
    }
    expect(readAllEvents().some((event) => event.eventType === "ordering.order.cancelled")).toBe(false);

    processorAvailable = true;
    await expect(
      services.sweepBreachedPaymentDeadlines(
        { ...deadline, now: "2026-04-07T01:01:00.000Z", reconcilePayment },
        context,
      ),
    ).resolves.toMatchObject({ checked: 1, deferred: 0, cancelled: 1, failed: 0 });
    expect(readAllEvents().filter((event) => event.eventType === "ordering.order.cancelled")).toHaveLength(1);
  });

  it("keeps an order while the processor is still handling its payment", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_deadline"], []) as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);
    const reconcilePayment = vi.fn(async () => "payment-open" as const);

    await expect(
      services.sweepBreachedPaymentDeadlines(
        { ...deadline, now: "2026-04-07T01:00:00.000Z", reconcilePayment },
        context,
      ),
    ).resolves.toEqual({
      checked: 1,
      notReached: 0,
      cancelled: 0,
      progressed: 0,
      deferred: 1,
      deferredByReason: { ...noneDeferred, "payment-open": 1 },
      deferredOrders: [{ orderId: "ord_deadline", reason: "payment-open" }],
      failed: 0,
    });
    expect(readAllEvents().some((event) => event.eventType === "ordering.order.cancelled")).toBe(false);
  });

  it("asks again about a payment the processor is handling after 15 minutes, or once its deadline changes", async () => {
    const { eventStore } = createInMemoryEventStore();
    let paymentId = "pay_1";
    const db = createDeadlineDb(["ord_deadline"], []);
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: {
        query: async (text: string, values?: readonly unknown[]) => {
          const result = await db.query(text, values);
          return {
            ...result,
            rows: result.rows.map((row) => ("payment_id" in row ? { ...row, payment_id: paymentId } : row)),
          };
        },
      } as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);
    const reconcilePayment = vi.fn(async () => "payment-open" as const);
    const sweepAt = (time: string) =>
      expect(
        services.sweepBreachedPaymentDeadlines({ ...deadline, now: `2026-04-07T${time}Z`, reconcilePayment }, context),
      ).resolves.toMatchObject({
        checked: 1,
        cancelled: 0,
        deferredOrders: [{ orderId: "ord_deadline", reason: "payment-open" }],
      });

    await sweepAt("01:00:00.000");
    await sweepAt("01:01:00.000");
    await sweepAt("01:14:59.999");
    expect(reconcilePayment).toHaveBeenCalledTimes(1);
    await sweepAt("01:15:00.000");
    expect(reconcilePayment).toHaveBeenCalledTimes(2);
    paymentId = "pay_2";
    await sweepAt("01:16:00.000");
    expect(reconcilePayment).toHaveBeenCalledTimes(3);
  });

  it("ends a pass at its time budget and starts the next one after the last order it checked", async () => {
    const { eventStore } = createInMemoryEventStore();
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_a", "ord_b", "ord_c", "ord_d"], [], "pay_1") as never,
      shippingQuotePolicy,
    });
    const asked: string[] = [];
    const reconcilePayment = async ({ orderId }: { orderId: string }) => {
      asked.push(orderId);
      vi.advanceTimersByTime(15_000);
      throw new Error("no answer about this payment");
    };
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const sweep = () => services.sweepBreachedPaymentDeadlines({ ...deadline, reconcilePayment }, context);
      await expect(sweep()).resolves.toMatchObject({ checked: 2, notReached: 2, deferred: 2 });
      await expect(sweep()).resolves.toMatchObject({ checked: 2, notReached: 0, deferred: 2 });
      expect(asked).toEqual(["ord_a", "ord_b", "ord_c", "ord_d"]);
      await sweep();
      expect(asked.slice(4)).toEqual(["ord_a", "ord_b"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks about one payment per pass while the processor is unreachable, a different one each time", async () => {
    const { eventStore } = createInMemoryEventStore();
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_a", "ord_b", "ord_c"], [], "pay_1") as never,
      shippingQuotePolicy,
    });
    const asked: string[] = [];
    const sweep = () =>
      services.sweepBreachedPaymentDeadlines(
        {
          ...deadline,
          reconcilePayment: async ({ orderId }) => {
            asked.push(orderId);
            return "processor-unreachable";
          },
        },
        context,
      );

    await expect(sweep()).resolves.toMatchObject({
      checked: 3,
      cancelled: 0,
      failed: 0,
      deferredOrders: ["ord_a", "ord_b", "ord_c"].map((orderId) => ({ orderId, reason: "processor-unreachable" })),
    });
    await sweep();
    await sweep();
    await sweep();
    expect(asked).toEqual(["ord_a", "ord_b", "ord_c", "ord_a"]);
  });

  it("still cancels an order without a payment while the processor is unreachable", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const db = createDeadlineDb(["ord_deadline", "ord_unpaid"], []);
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: {
        ...db,
        query: async (text: string, values?: readonly unknown[]) => {
          const result = await db.query(text, values);
          return {
            ...result,
            rows: result.rows.map((row) =>
              "order_id" in row && row.order_id === "ord_deadline" ? { ...row, payment_id: "pay_1" } : row,
            ),
          };
        },
      } as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);
    await createPendingPaymentOrder(services, "ord_unpaid");

    await expect(
      services.sweepBreachedPaymentDeadlines(
        {
          ...deadline,
          reconcilePayment: async ({ paymentId }) => (paymentId ? "processor-unreachable" : "not-captured"),
        },
        context,
      ),
    ).resolves.toMatchObject({
      checked: 2,
      cancelled: 1,
      deferredOrders: [{ orderId: "ord_deadline", reason: "processor-unreachable" }],
    });
    expect(
      readAllEvents()
        .filter((event) => event.eventType === "ordering.order.cancelled")
        .map((event) => event.payload),
    ).toEqual([expect.objectContaining({ orderId: "ord_unpaid" })]);
  });

  it.each([
    ["before its payment is checked", false, 0],
    ["while its payment is checked", true, 1],
  ] as const)("keeps an order whose capture Ordering received %s", async (_, onlyOnRecheck, asked) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const reconcilePayment = vi.fn(unpaid);
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(
        ["ord_deadline"],
        [],
        "pay_1",
        undefined,
        (_id, recheck) => recheck || !onlyOnRecheck,
      ) as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);

    await expect(
      services.sweepBreachedPaymentDeadlines({ ...deadline, reconcilePayment }, context),
    ).resolves.toMatchObject({
      checked: 1,
      cancelled: 0,
      progressed: 0,
      deferredOrders: [{ orderId: "ord_deadline", reason: "capture-not-applied" }],
      failed: 0,
    });
    expect(reconcilePayment).toHaveBeenCalledTimes(asked);
    expect(readAllEvents().some((event) => event.eventType === "ordering.order.cancelled")).toBe(false);
  });

  it("reaches a newer overdue order past a full page of confirmed captures that cannot be recorded", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const stuckOrderIds = Array.from({ length: 105 }, (_, index) => `ord_stuck_${String(index).padStart(3, "0")}`);
    const reconcilePayment = vi.fn(async ({ orderId }: { orderId: string }) =>
      orderId === "ord_newer" ? ("not-captured" as const) : ("capture-not-recorded" as const),
    );
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb([...stuckOrderIds, "ord_newer"], []) as never,
      shippingQuotePolicy,
    });
    for (const orderId of [...stuckOrderIds, "ord_newer"]) await createPendingPaymentOrder(services, orderId);

    const sweep = { now: "2026-03-31T02:00:00.000Z", limit: 100, reconcilePayment };
    await expect(services.sweepBreachedPaymentDeadlines(sweep, context)).resolves.toEqual({
      checked: 100,
      notReached: 0,
      cancelled: 0,
      progressed: 0,
      deferred: 100,
      deferredByReason: { ...noneDeferred, "capture-not-recorded": 100 },
      deferredOrders: stuckOrderIds.slice(0, 100).map((orderId) => ({ orderId, reason: "capture-not-recorded" })),
      failed: 0,
    });
    await expect(services.sweepBreachedPaymentDeadlines(sweep, context)).resolves.toMatchObject({
      checked: 6,
      cancelled: 1,
      deferred: 5,
      failed: 0,
    });
    expect(reconcilePayment).toHaveBeenCalledTimes(106);
    expect(
      readAllEvents()
        .filter((event) => event.eventType === "ordering.order.cancelled")
        .map((event) => event.payload),
    ).toEqual([expect.objectContaining({ orderId: "ord_newer" })]);
    await expect(services.sweepBreachedPaymentDeadlines(sweep, context)).resolves.toMatchObject({
      checked: 100,
      deferred: 100,
    });
  });

  it("continues cancelling other overdue orders after a cancellation append fails", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const services = createOrderingOrderRuntimeForTest({
      eventStore: {
        ...eventStore,
        async appendToStream(input) {
          if (
            input.events.some(
              (event) => event.eventType === "ordering.order.cancelled" && event.payload.orderId === "ord_deadline",
            )
          ) {
            throw new Error("cancellation append unavailable");
          }
          return eventStore.appendToStream(input);
        },
      },
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_deadline", "ord_unpaid"], []) as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);
    await createPendingPaymentOrder(services, "ord_unpaid");

    await expect(
      services.sweepBreachedPaymentDeadlines({ ...deadline, reconcilePayment: unpaid }, context),
    ).resolves.toMatchObject({
      checked: 2,
      cancelled: 1,
      deferred: 1,
      deferredOrders: [{ orderId: "ord_deadline", reason: "cancel-failed" }],
      failed: 1,
    });
    expect(
      readAllEvents()
        .filter((event) => event.eventType === "ordering.order.cancelled")
        .map((event) => event.payload),
    ).toEqual([expect.objectContaining({ orderId: "ord_unpaid" })]);
  });

  it("treats capture winning the deadline race as progressed", async () => {
    const queryCalls: QueryCall[] = [];
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const services = createOrderingOrderRuntimeForTest({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createDeadlineDb(["ord_deadline"], queryCalls) as never,
      shippingQuotePolicy,
    });
    await createPendingPaymentOrder(services);
    await services.commandHandler({
      streamId: "ordering.order-ord_deadline",
      command: {
        type: "MarkReadyForFulfillment",
        readyForFulfillmentAt: "2026-03-31T00:59:59.000Z",
      },
      context,
    });

    await expect(
      services.sweepBreachedPaymentDeadlines({ ...deadline, reconcilePayment: unpaid }, context),
    ).resolves.toMatchObject({ checked: 1, cancelled: 0, progressed: 1, deferred: 0, failed: 0 });

    expect(readAllEvents().filter((event) => event.eventType === "ordering.order.cancelled")).toEqual([]);
  });
});
