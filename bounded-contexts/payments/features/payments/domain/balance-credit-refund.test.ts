import { describe, expect, it } from "vitest";
import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import { decidePayment, evolvePayment, initialPaymentState, type PaymentCommand, type PaymentState } from "./domain";

function act(state: PaymentState, command: PaymentCommand) {
  const events = decidePayment(state, command);
  return { events, state: events.reduce(evolvePayment, state) };
}

/** A captured payment of `amount`, of which `balanceCreditAmount` came from wallet balance. */
function capturedPayment(amount: string, balanceCreditAmount: string) {
  const created = act(initialPaymentState, {
    type: "CreatePayment",
    paymentId: "pay_mixed" as never,
    buyerAccountId: "acc_buyer" as never,
    orderIds: ["ord_1" as never],
    amount,
    balanceCreditAmount,
    processorAmount: centsToMoneyAmount(moneyToCents(amount) - moneyToCents(balanceCreditAmount)),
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
    processorPaymentReference: "pi_mixed",
    processorClientSecret: null,
    processorStatus: "requires_payment_method",
    createdAt: "2026-04-01T00:00:00.000Z",
  }).state;
  return act(created, {
    type: "RecordPaymentCapture",
    processorStatus: "succeeded",
    capturedAt: "2026-04-01T00:01:00.000Z",
  }).state;
}

function request(state: PaymentState, refundId: string, amount: string) {
  return act(state, {
    type: "RequestPaymentRefund",
    refundId: refundId as never,
    orderIds: ["ord_1" as never],
    amount,
    requestedAt: "2026-04-02T00:00:00.000Z",
  });
}

/**
 * A request whose recorded fact names a wallet part, as a later release records it. This release
 * reads the part and never plans one itself.
 */
function requestWithWalletPart(state: PaymentState, refundId: string, amount: string, walletPartAmount: string) {
  const [requested] = request(state, refundId, amount).events;
  return evolvePayment(state, {
    ...requested!,
    data: { ...requested!.data, balanceCreditRefundAmount: walletPartAmount },
  } as never);
}

/** Records a requested refund the way its completion does: the whole amount, with its wallet part. */
function record(state: PaymentState, refundId: string) {
  const requested = state.refundRequests.find((entry) => entry.refundId === refundId)!;
  return act(state, {
    type: "RecordPaymentRefund",
    refundId: refundId as never,
    orderIds: ["ord_1" as never],
    processorStatus: "succeeded",
    processorRefundReference: `re_${refundId}`,
    amount: requested.amount,
    balanceCreditRefundAmount: requested.balanceCreditRefundAmount,
    refundedAt: "2026-04-03T00:00:00.000Z",
  });
}

function walletPart(state: PaymentState, refundId: string) {
  return state.refundRequests.find((entry) => entry.refundId === refundId)?.balanceCreditRefundAmount;
}

describe("refunds of a payment that used wallet balance", () => {
  it("requests a refund without a wallet part, as before", () => {
    const requested = request(capturedPayment("50.00", "20.00"), "rfd_1", "45.00");
    expect(requested.events[0]!.data).not.toHaveProperty("balanceCreditRefundAmount");
    expect(walletPart(requested.state, "rfd_1")).toBe("0.00");
    const recorded = record(requested.state, "rfd_1");
    expect(recorded.events[0]!.data).not.toHaveProperty("balanceCreditRefundAmount");
    expect(recorded.state.balanceCreditRefundedAmount).toBe("0.00");
  });

  it("reads the wallet part a request names and records it when the refund completes", () => {
    let state = requestWithWalletPart(capturedPayment("50.00", "20.00"), "rfd_1", "25.00", "5.00");
    expect(walletPart(state, "rfd_1")).toBe("5.00");
    const recorded = record(state, "rfd_1");
    expect(recorded.events[0]!.data).toMatchObject({
      amount: "25.00",
      refundedAmount: "25.00",
      balanceCreditRefundAmount: "5.00",
    });
    state = recorded.state;
    expect(state.balanceCreditRefundedAmount).toBe("5.00");

    state = record(requestWithWalletPart(state, "rfd_2", "25.00", "15.00"), "rfd_2").state;
    expect(state.status).toBe("refunded");
    expect(state.refundedAmount).toBe("50.00");
    expect(state.balanceCreditRefundedAmount).toBe("20.00");
  });

  it("keeps each request's own wallet part whatever order the refunds complete in", () => {
    const first = request(capturedPayment("50.00", "20.00"), "rfd_1", "20.00").state;
    const second = requestWithWalletPart(first, "rfd_2", "20.00", "10.00");
    const recorded = record(record(second, "rfd_2").state, "rfd_1").state;
    expect(recorded.refundedAmount).toBe("40.00");
    expect(recorded.balanceCreditRefundedAmount).toBe("10.00");
  });

  it("gives a request recorded without a wallet part none on replay", () => {
    const replayed = evolvePayment(capturedPayment("50.00", "20.00"), {
      type: "payments.payment-refund-requested",
      data: {
        paymentId: "pay_mixed" as never,
        refundId: "rfd_old" as never,
        orderIds: ["ord_1" as never],
        amount: "45.00",
        requestedAt: "2026-04-02T00:00:00.000Z",
      },
    });
    expect(walletPart(replayed, "rfd_old")).toBe("0.00");
  });

  it("treats a refund recorded without a wallet part as returned by the processor", () => {
    const state = capturedPayment("50.00", "20.00");
    const refunded = record(request(state, "rfd_1", "30.00").state, "rfd_1").state;
    expect(refunded.balanceCreditRefundedAmount).toBe("0.00");
    expect(refunded.refundedAmount).toBe("30.00");
  });

  it("records a repeated completion once", () => {
    const requested = requestWithWalletPart(capturedPayment("50.00", "20.00"), "rfd_1", "50.00", "20.00");
    const recorded = record(requested, "rfd_1");
    expect(recorded.events).toHaveLength(1);
    expect(
      decidePayment(recorded.state, {
        type: "RecordPaymentRefund",
        refundId: "rfd_1" as never,
        orderIds: ["ord_1" as never],
        processorStatus: "succeeded",
        processorRefundReference: "re_rfd_1",
        amount: "50.00",
        balanceCreditRefundAmount: "20.00",
        refundedAt: "2026-04-03T00:00:00.000Z",
      }),
    ).toEqual([]);
  });

  it("refuses a wallet part larger than the refund or than the wallet balance still refundable", () => {
    const refund = (state: PaymentState, amount: string, balanceCreditRefundAmount: string) =>
      decidePayment(state, {
        type: "RecordPaymentRefund",
        refundId: "rfd_1" as never,
        orderIds: ["ord_1" as never],
        processorStatus: "succeeded",
        processorRefundReference: "re_rfd_1",
        amount,
        balanceCreditRefundAmount,
        refundedAt: "2026-04-03T00:00:00.000Z",
      });
    const captured = capturedPayment("50.00", "20.00");
    expect(() => refund(requestWithWalletPart(captured, "rfd_1", "10.00", "10.01"), "10.00", "10.01")).toThrow(
      "Wallet balance refund cannot exceed the refund amount.",
    );
    expect(() => refund(requestWithWalletPart(captured, "rfd_1", "25.00", "20.01"), "25.00", "20.01")).toThrow(
      "Wallet balance refund cannot exceed the wallet balance applied to the payment.",
    );
    expect(refund(requestWithWalletPart(captured, "rfd_1", "25.00", "20.00"), "25.00", "20.00")).toHaveLength(1);
  });

  it("refuses a wallet part the refund request did not name", () => {
    const captured = capturedPayment("50.00", "20.00");
    const complete = (state: PaymentState, refundId: string | null, balanceCreditRefundAmount: string) =>
      decidePayment(state, {
        type: "RecordPaymentRefund",
        refundId: refundId as never,
        orderIds: ["ord_1" as never],
        processorStatus: "succeeded",
        processorRefundReference: "re_other",
        amount: "25.00",
        balanceCreditRefundAmount,
        refundedAt: "2026-04-03T00:00:00.000Z",
      });
    const message = "Wallet balance refund does not match the refund request.";
    // A refund with no request, a request with no wallet part, and a part other than the one named.
    expect(() => complete(captured, null, "5.00")).toThrow(message);
    expect(() => complete(request(captured, "rfd_1", "25.00").state, "rfd_1", "5.00")).toThrow(message);
    expect(() => complete(requestWithWalletPart(captured, "rfd_1", "25.00", "5.00"), "rfd_1", "4.00")).toThrow(message);
    // The processor returning the whole amount of a request that named a wallet part stays recordable.
    expect(complete(requestWithWalletPart(captured, "rfd_1", "25.00", "5.00"), "rfd_1", "0.00")).toHaveLength(1);
  });

  it("keeps a payment without wallet balance exactly as before", () => {
    const requested = request(capturedPayment("50.00", "0.00"), "rfd_1", "50.00");
    expect(requested.events[0]!.data).not.toHaveProperty("balanceCreditRefundAmount");
    const recorded = record(requested.state, "rfd_1");
    expect(recorded.events[0]!.data).not.toHaveProperty("balanceCreditRefundAmount");
    expect(recorded.state.balanceCreditRefundedAmount).toBe("0.00");
  });

  it("conserves money over any sequence of refunds whose requests name wallet parts", () => {
    let seed = 20260403;
    const next = (bound: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % bound;
    };
    for (let run = 0; run < 300; run += 1) {
      const amountCents = BigInt(1 + next(20000));
      const walletCents = BigInt(next(Number(amountCents) + 1));
      let state = capturedPayment(centsToMoneyAmount(amountCents), centsToMoneyAmount(walletCents));
      let processorRefunded = 0n;
      let walletRefunded = 0n;
      let walletPlanned = 0n;
      let processorPlanned = 0n;
      let refunds = 0;
      const open: string[] = [];
      while (moneyToCents(state.refundedAmount) < amountCents && refunds < 40) {
        const reserved = state.refundRequests.reduce((sum, entry) => sum + moneyToCents(entry.amount), 0n);
        const left = amountCents - moneyToCents(state.refundedAmount) - reserved;
        if (left > 0n && (open.length === 0 || next(3) > 0)) {
          refunds += 1;
          const refundId = `rfd_${run}_${refunds}`;
          const cents = next(4) === 0 ? left : BigInt(1 + next(Number(left)));
          // The part a later release names: what the processor has left goes first, the rest is wallet.
          const processorLeft = amountCents - walletCents - processorRefunded - processorPlanned;
          const wallet = cents > processorLeft ? cents - processorLeft : 0n;
          walletPlanned += wallet;
          processorPlanned += cents - wallet;
          state = requestWithWalletPart(state, refundId, centsToMoneyAmount(cents), centsToMoneyAmount(wallet));
          open.push(refundId);
          continue;
        }
        const [refundId] = open.splice(next(open.length), 1);
        const requested = state.refundRequests.find((entry) => entry.refundId === refundId)!;
        const wallet = moneyToCents(requested.balanceCreditRefundAmount);
        walletRefunded += wallet;
        walletPlanned -= wallet;
        processorRefunded += moneyToCents(requested.amount) - wallet;
        processorPlanned -= moneyToCents(requested.amount) - wallet;
        state = record(state, refundId!).state;
        expect(moneyToCents(state.refundedAmount)).toBe(processorRefunded + walletRefunded);
        expect(moneyToCents(state.balanceCreditRefundedAmount)).toBe(walletRefunded);
        expect(walletRefunded <= walletCents).toBe(true);
        expect(processorRefunded <= amountCents - walletCents).toBe(true);
      }
      if (moneyToCents(state.refundedAmount) === amountCents) {
        expect(walletRefunded).toBe(walletCents);
        expect(processorRefunded).toBe(amountCents - walletCents);
      }
    }
  });
});
