import { describe, expect, it } from "vitest";
import {
  mapRefundFailedToTransactionalEmail,
  mapRefundIssuedToTransactionalEmail,
} from "./transactional-email-intents";

describe("refund transactional email intents", () => {
  it("maps issued and failed refunds to buyer transactional emails", () => {
    const issued = mapRefundIssuedToTransactionalEmail({
      buyerEmail: "buyer@example.com",
      refundId: "rfd_123",
      paymentId: "pay_123",
      orderIds: ["ord_123"],
      amount: "12.00",
      currencyCode: "USD",
      correlationId: "trace_1",
    });
    const failed = mapRefundFailedToTransactionalEmail({
      buyerEmail: "buyer@example.com",
      refundId: "rfd_123",
      paymentId: "pay_123",
      orderIds: ["ord_123"],
      amount: "12.00",
      currencyCode: "USD",
      correlationId: "trace_1",
    });

    expect(issued).toMatchObject({
      messageType: "payments.refund-issued",
      criticality: "commerce",
      templateId: "refund_issued",
    });
    expect(failed).toMatchObject({
      messageType: "payments.refund-failed",
      templateId: "refund_failed",
    });
    expect(issued.templateData).toEqual({
      refundId: "rfd_123",
      paymentId: "pay_123",
      orderIds: "ord_123",
      amount: "12.00",
      currencyCode: "USD",
    });
  });

  it("names the card part and the wallet part of an issued refund that has a wallet part", () => {
    const input = {
      buyerEmail: "buyer@example.com",
      refundId: "rfd_123",
      paymentId: "pay_123",
      orderIds: ["ord_123"],
      amount: "50.00",
      currencyCode: "USD",
      correlationId: "trace_1",
    };

    expect(
      mapRefundIssuedToTransactionalEmail({ ...input, balanceCreditRefundAmount: "20.00" }).templateData,
    ).toMatchObject({ amount: "50.00", processorRefundAmount: "30.00", balanceCreditRefundAmount: "20.00" });
    for (const balanceCreditRefundAmount of [undefined, "0.00"]) {
      const { templateData } = mapRefundIssuedToTransactionalEmail({ ...input, balanceCreditRefundAmount });
      expect(templateData).not.toHaveProperty("processorRefundAmount");
      expect(templateData).not.toHaveProperty("balanceCreditRefundAmount");
    }
  });
});
