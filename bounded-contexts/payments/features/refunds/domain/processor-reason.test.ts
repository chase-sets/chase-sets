import { describe, expect, it } from "vitest";
import { processorRefundReason } from "./processor-reason";

describe("the reason a refund carries to the payment processor", () => {
  it.each([
    "Support srq_synthetic: platform-coverage remedy refund released.",
    "Support srq_synthetic: return refund released after inspection window.",
    "Self-service purchase cancellation for order ord_synthetic.",
  ])("sends fixed wording as it is: %s", (reason) => {
    expect(processorRefundReason(reason)).toBe(reason);
  });

  it.each([
    ["Support srq_synthetic: The buyer wrote that the card arrived bent.", "Support srq_synthetic"],
    [`Support srq_synthetic: ${"A long written summary. ".repeat(200)}`, "Support srq_synthetic"],
    ["Support srq_synthetic: first line\nsecond line", "Support srq_synthetic"],
    ["Support srq_synthetic: ", "Support srq_synthetic"],
  ])("sends only the support request id for a support reason with written text", (reason, expected) => {
    expect(processorRefundReason(reason)).toBe(expected);
  });

  it.each([
    "Anything a person typed",
    "Support : no id",
    "Support srq synthetic: an id with a space",
    "Self-service purchase cancellation for order ord_synthetic. And more.",
    "x".repeat(4_000),
  ])("sends one fixed word for any other reason", (reason) => {
    expect(processorRefundReason(reason)).toBe("Refund");
  });

  it("never sends more than the processor accepts", () => {
    const longestId = "a".repeat(80);
    for (const reason of [
      `Support ${longestId}: return refund released after inspection window.`,
      `Support ${longestId}: ${"x".repeat(4_000)}`,
      `Self-service purchase cancellation for order ${longestId}.`,
    ]) {
      expect(processorRefundReason(reason).length).toBeLessThanOrEqual(500);
    }
  });
});
