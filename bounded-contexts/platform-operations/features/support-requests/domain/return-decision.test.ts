import { describe, expect, it } from "vitest";
import type { SupportOrderRefundBasis } from "./order-refund";
import { maximumReturnRefundAmount } from "./return-decision";

const basis = (refundedAmount: string): SupportOrderRefundBasis => ({
  lineIds: ["line_a"],
  itemSubtotalAmount: "48.00",
  salesTaxAmount: "5.20",
  taxableAmount: "52.00",
  paidAmount: "58.70",
  refundedAmount,
});

describe("the most a return can refund", () => {
  it.each([
    ["the amount the case was resolved with", "48.00", basis("0.00"), 0, "48.00"],
    ["what is left on the order", "48.00", basis("20.00"), 0, "38.70"],
    ["either of them without the buyer's label", "48.00", basis("20.00"), 525, "33.45"],
    ["never less than nothing", "48.00", basis("58.00"), 525, "0.00"],
    ["nothing when more was refunded than paid", "48.00", basis("60.00"), 0, "0.00"],
    ["the resolution's amount for an order too old to say more", "48.00", null, 525, "42.75"],
    ["what is left for a resolution that names no amount", null, basis("0.00"), 0, "58.70"],
    ["not known when neither says", null, null, 0, null],
  ] as const)("is %s", (_label, resolved, order, labelCents, most) => {
    expect(maximumReturnRefundAmount(resolved, order, labelCents)).toBe(most);
  });
});
