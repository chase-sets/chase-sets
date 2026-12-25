import { describe, expect, it, vi } from "vitest";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import {
  decidePayment,
  evolvePayment,
  initialPaymentState,
  type PaymentCommand,
  type PaymentEvent,
} from "../../payments/domain/domain";
import { createRefundRuntime, refundAggregate } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_buyer" as never },
};
const paymentStream = "payments.payment-pay_1";

/** A captured payment of `amount` of which `balance` came from wallet balance, and a refund runtime over it. */
async function harness(amount: string, balance: string, processorPaymentReference: string) {
  const { eventStore, readAllEvents } = createInMemoryEventStore();
  const payments = createAggregateCommandHandler({
    eventStore,
    codec: createPassthroughDomainEventCodec<PaymentEvent>(),
    initialState: () => initialPaymentState,
    evolve: evolvePayment,
    decide: decidePayment,
  });
  const send = (command: PaymentCommand) => payments.commandHandler({ streamId: paymentStream, command, context });
  await send({
    type: "CreatePayment",
    paymentId: "pay_1" as never,
    buyerAccountId: "acc_buyer" as never,
    orderIds: ["ord_1" as never],
    amount,
    balanceCreditAmount: balance,
    processorAmount: (Number(amount) - Number(balance)).toFixed(2),
    marketplaceSalesFeeAmount: "0.00",
    marketplaceCheckoutFeeAmount: "0.00",
    sellerNetAmount: amount,
    sellerPayouts: [
      {
        orderId: "ord_1" as never,
        sellerAccountId: "acc_seller" as never,
        sellerItemNetAmount: amount,
        shippingAllowanceAmount: "0.00",
        sellerShippingPayoutAmount: "0.00",
        sellerPayoutAmount: amount,
      },
    ],
    currencyCode: "usd",
    processorName: "stripe",
    processorPaymentKind: "payment-intent",
    processorPaymentReference,
    processorClientSecret: null,
    processorStatus: "requires_payment_method",
    createdAt: "2026-06-01T00:00:00.000Z",
  });
  await send({ type: "RecordPaymentCapture", processorStatus: "succeeded", capturedAt: "2026-06-01T00:01:00.000Z" });
  const createRefund = vi.fn(async () => ({
    processorName: "stripe",
    processorRefundReference: "re_1",
    processorStatus: "pending",
  }));
  const db = {
    // The payment page as its projection would hold it.
    query: vi.fn(async () => {
      const { state } = await payments.repository.load(paymentStream);
      return {
        rows: [
          {
            payment_id: "pay_1",
            order_ids: ["ord_1"],
            amount: state.amount,
            refunded_amount: state.refundedAmount,
            currency_code: "usd",
            processor_name: "stripe",
            processor_payment_reference: processorPaymentReference,
            status: state.status,
          },
        ],
      };
    }),
  };
  const services = createRefundRuntime({
    eventStore,
    checkpointStore: {} as never,
    db: db as never,
    processorGateway: { createRefund } as never,
    runPaymentTransaction: (work) => work({ db: db as never, eventStore, lock: async () => {} }),
  });
  const issue = (refundId: string, refundAmount: string, capToRemainingRefundable = false) =>
    services.issueRefund(
      {
        refundId: refundId as never,
        paymentId: "pay_1" as never,
        orderIds: ["ord_1"],
        amount: refundAmount,
        reason: "Order cancelled",
        capToRemainingRefundable,
      },
      context,
    );
  /** Records a refund request that names a wallet part, as a later release records it. */
  const requestWithWalletPart = async (refundId: string, refundAmount: string, walletPartAmount: string) =>
    eventStore.appendToStream({
      streamId: paymentStream,
      expectedVersion: (await payments.repository.load(paymentStream)).version,
      events: [
        {
          eventType: "payments.payment-refund-requested",
          payload: {
            paymentId: "pay_1",
            refundId,
            orderIds: ["ord_1"],
            amount: refundAmount,
            balanceCreditRefundAmount: walletPartAmount,
            requestedAt: "2026-06-02T00:00:00.000Z",
          },
        },
      ],
      context,
    } as never);
  return {
    eventStore,
    send,
    issue,
    requestWithWalletPart,
    createRefund,
    state: async () => (await payments.repository.load(paymentStream)).state,
    version: async () => (await payments.repository.load(paymentStream)).version,
    refund: async (refundId: string) =>
      (await refundAggregate(eventStore).repository.load(`payments.refund-${refundId}`)).state,
    facts: () =>
      readAllEvents()
        .filter((event) => event.eventType === "payments.payment-refunded")
        .map((event) => event.payload),
  };
}

describe("refunds of a payment that used wallet balance", () => {
  it("asks the processor for the whole refund when the request names no wallet part, as before", async () => {
    const { issue, createRefund, state, facts } = await harness("50.00", "20.00", "pi_1");

    await expect(issue("rfd_1", "40.00")).resolves.toMatchObject({ outcome: "requested", amount: "40.00" });

    expect(createRefund).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ refundId: "rfd_1", amount: "40.00" }),
    );
    expect((await state()).refundRequests).toEqual([
      { refundId: "rfd_1", orderIds: ["ord_1"], amount: "40.00", balanceCreditRefundAmount: "0.00" },
    ]);
    expect(facts()).toEqual([]);
  });

  it("asks the processor only for the rest of a request that names a wallet part, on every submission", async () => {
    const { issue, requestWithWalletPart, createRefund, state, facts } = await harness("50.00", "20.00", "pi_1");
    await requestWithWalletPart("rfd_1", "40.00", "10.00");

    await expect(issue("rfd_1", "40.00")).resolves.toMatchObject({ outcome: "requested", amount: "40.00" });

    expect(createRefund).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ refundId: "rfd_1", amount: "30.00" }),
    );
    expect((await state()).refundRequests).toEqual([
      { refundId: "rfd_1", orderIds: ["ord_1"], amount: "40.00", balanceCreditRefundAmount: "10.00" },
    ]);
    // Nothing is refunded until the processor confirms its part.
    expect(facts()).toEqual([]);

    await issue("rfd_1", "40.00");
    expect(createRefund).toHaveBeenLastCalledWith(expect.objectContaining({ refundId: "rfd_1", amount: "30.00" }));
  });

  it("stops a refund as failed, without the processor, when another refund took what it planned to use", async () => {
    const { issue, send, requestWithWalletPart, createRefund, refund, facts, eventStore } = await harness(
      "50.00",
      "20.00",
      "pi_1",
    );
    await requestWithWalletPart("rfd_1", "40.00", "10.00");
    // A refund made at the processor itself takes 10.00 of the 30.00 this request planned to use.
    await send({
      type: "RecordPaymentRefund",
      refundId: null,
      orderIds: ["ord_1" as never],
      processorStatus: "succeeded",
      processorRefundReference: "re_direct",
      amount: "10.00",
      refundedAt: "2026-06-02T00:00:00.000Z",
    });

    const outcome = await issue("rfd_1", "40.00");
    await expect(issue("rfd_1", "40.00")).resolves.toMatchObject({ outcome: "gateway-failed" });

    expect(outcome).toMatchObject({ outcome: "gateway-failed", refundId: "rfd_1", amount: "40.00" });
    expect(createRefund).not.toHaveBeenCalled();
    expect(await refund("rfd_1")).toMatchObject({ status: "failed", failureCode: "refund-plan-stale" });
    const refundStream = await eventStore.readStream({ streamId: "payments.refund-rfd_1" });
    expect(refundStream.map((event) => event.eventType)).toEqual([
      "payments.refund-requested",
      "payments.refund-failed",
    ]);
    expect(facts()).toHaveLength(1);
  });

  it("leaves a request recorded without a wallet part as it was: sent whole, and failed again if refused", async () => {
    const { issue, eventStore, createRefund, state, version, refund, facts } = await harness(
      "12.00",
      "12.00",
      "balance-credit:pay_1",
    );
    const requested = {
      refundId: "rfd_old",
      paymentId: "pay_1",
      orderIds: ["ord_1"],
      amount: "12.00",
      requestedAt: "2026-06-02T00:00:00.000Z",
    };
    await eventStore.appendToStream({
      streamId: paymentStream,
      expectedVersion: await version(),
      events: [{ eventType: "payments.payment-refund-requested", payload: requested }],
      context,
    } as never);
    const refunds = refundAggregate(eventStore).commandHandler;
    await refunds({
      streamId: "payments.refund-rfd_old",
      command: {
        type: "RequestRefund",
        ...requested,
        refundId: "rfd_old" as never,
        paymentId: "pay_1" as never,
        orderIds: ["ord_1" as never],
        currencyCode: "usd",
        reason: "Order cancelled",
        processorName: "stripe",
        causation: null,
      },
      context,
    });
    await refunds({
      streamId: "payments.refund-rfd_old",
      command: {
        type: "RecordRefundFailure",
        processorStatus: "failed",
        failureCode: null,
        failureMessage: "No such payment_intent",
        failedAt: "2026-06-02T00:00:01.000Z",
      },
      context,
    });
    createRefund.mockRejectedValueOnce(Object.assign(new Error("No such payment_intent"), { statusCode: 404 }));

    await expect(issue("rfd_old", "12.00")).resolves.toMatchObject({ outcome: "gateway-failed", amount: "12.00" });

    expect(createRefund).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ refundId: "rfd_old", amount: "12.00" }),
    );
    expect(await refund("rfd_old")).toMatchObject({ status: "failed" });
    expect(await state()).toMatchObject({ refundedAmount: "0.00", balanceCreditRefundedAmount: "0.00" });
    expect(facts()).toEqual([]);
  });
});
