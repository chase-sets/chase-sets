import { describe, expect, it } from "vitest";
import {
  decideSupportRequest,
  evolveSupportRequest,
  initialSupportRequestState,
  type ResolveSupportRequestCommand,
  type SupportRequestEvent,
} from "./domain";
import { fullSupportRefundAmount, type SupportOrderRefundBasis } from "./order-refund";

const cards = [
  { lineId: "line_a", amount: "40.00", currencyCode: "usd" },
  { lineId: "line_b", amount: "8.00", currencyCode: "usd" },
];
/** Items 48.00, shipping 4.00, tax 5.20 on both, and 1.50 of the checkout fee. */
const basis: SupportOrderRefundBasis = {
  lineIds: ["line_a", "line_b"],
  itemSubtotalAmount: "48.00",
  salesTaxAmount: "5.20",
  taxableAmount: "52.00",
  paidAmount: "58.70",
  refundedAmount: "0.00",
};
const at = "2026-05-09T12:00:00.000Z";
const fold = (events: readonly SupportRequestEvent[]) =>
  events.reduce(evolveSupportRequest, initialSupportRequestState);

function opened(lines = cards) {
  return decideSupportRequest(initialSupportRequestState, {
    type: "OpenSupportRequest",
    supportRequestId: "sup_1" as never,
    orderId: "ord_1" as never,
    orderTotalAmount: "57.20",
    buyerAccountId: "acc_buyer" as never,
    sellerAccountId: "acc_seller" as never,
    flowType: "product-damaged",
    openedByAccountId: "acc_buyer" as never,
    openedByRole: "buyer",
    openedAt: at,
    affectedLineItems: lines,
  });
}

function decision(given: Partial<ResolveSupportRequestCommand> = {}): ResolveSupportRequestCommand {
  return {
    type: "ResolveSupportRequest",
    resolutionType: "full-refund",
    summary: "The card arrived bent.",
    responsibility: "seller",
    evidenceBasis: { type: "operator-finding", reference: "support-test.operator-adjudication.v1" },
    responsibilityReasonCode: "product-damaged.seller-inadequate-packaging",
    resolvedByAccountId: "acc_support" as never,
    resolvedByRole: "support",
    resolvedAt: "2026-05-09T14:00:00.000Z",
    refundBasis: basis,
    ...given,
  };
}

const amountOf = (events: readonly SupportRequestEvent[]) =>
  (events[0]?.data as { resolution: { refundAmount: string } }).resolution.refundAmount;

describe("what a full refund of an order comes to", () => {
  it.each([
    ["the whole order, by naming every item", "wrong-product-received", cards, {}, "58.70"],
    ["the whole order, when no items were recorded", "product-not-received", [], {}, "58.70"],
    ["one item with its own tax", "product-not-as-described", [cards[1]!], {}, "8.80"],
    ["everything sent back after a change of mind", "return-request", cards, {}, "52.80"],
    ["a change of mind when no items were recorded", "return-request", [], {}, "52.80"],
    ["what is left after an earlier refund", "product-damaged", cards, { refundedAmount: "10.00" }, "48.70"],
    [
      "one item when less than it is left",
      "product-not-as-described",
      [cards[1]!],
      { refundedAmount: "55.00" },
      "3.70",
    ],
    ["an order refunded in full already", "product-not-received", cards, { refundedAmount: "60.00" }, "0.00"],
    ["one item of an untaxed order", "product-not-as-described", [cards[1]!], untaxed(), "8.00"],
  ] as const)("gives back %s", (_case, flowType, lines, change, expected) => {
    expect(fullSupportRefundAmount({ ...basis, ...change }, flowType as never, lines)).toBe(expected);
  });

  function untaxed() {
    return { salesTaxAmount: "0.00", taxableAmount: "0.00" };
  }
});

describe("deciding a refund with what the order's buyer paid", () => {
  it("records everything paid for a problem with the whole order", () => {
    expect(amountOf(decideSupportRequest(fold(opened()), decision()))).toBe("58.70");
    expect(amountOf(decideSupportRequest(fold(opened()), decision({ refundAmount: "58.70" })))).toBe("58.70");
  });

  it("records the affected item and its tax for a problem with part of the order", () => {
    expect(amountOf(decideSupportRequest(fold(opened([cards[1]!])), decision()))).toBe("8.80");
    expect(amountOf(decideSupportRequest(fold(opened()), decision({ affectedLineIds: ["line_b"] })))).toBe("8.80");
  });

  it.each([
    ["with the amounts paid", basis, "58.70"],
    ["without them", null, "48.00"],
  ])("refuses a full refund of less than the full amount, %s", (_case, refundBasis, full) => {
    const decide = () => decideSupportRequest(fold(opened()), decision({ refundAmount: "10.00", refundBasis }));
    expect(decide).toThrow(`A full refund is ${full}. To refund less, choose a partial refund.`);
  });

  it("lets a partial refund go up to the full refund and no further", () => {
    const partial = (refundAmount: string) =>
      decideSupportRequest(fold(opened()), decision({ resolutionType: "partial-refund", refundAmount }));
    expect(amountOf(partial("10.00"))).toBe("10.00");
    expect(amountOf(partial("58.70"))).toBe("58.70");
    expect(() => partial("58.71")).toThrow("This refund cannot be more than 58.70.");
  });

  it("holds an offer to the same limit, and states the refund of an accepted return", () => {
    const offer = (responseType: "offer-partial-refund" | "accept-return", refundAmount: string | null) =>
      decideSupportRequest(fold(opened()), {
        type: "RecordSupportResponse",
        responseId: "rsp_1",
        offerId: "sof_1",
        submittedByAccountId: "acc_seller" as never,
        submittedByRole: "seller",
        responseType,
        offerResolutionType: responseType === "accept-return" ? "return-for-refund" : "partial-refund",
        refundAmount,
        summary: "Offer.",
        submittedAt: "2026-05-09T13:00:00.000Z",
        refundBasis: basis,
      })[0];
    expect(offer("accept-return", null)).toMatchObject({ data: { offer: { refundAmount: "58.70" } } });
    expect(offer("offer-partial-refund", "50.00")).toMatchObject({ data: { offer: { refundAmount: "50.00" } } });
    expect(() => offer("offer-partial-refund", "58.71")).toThrow("This refund cannot be more than 58.70.");
  });

  it("refuses a refund when nothing is left to refund", () => {
    const refundBasis = { ...basis, refundedAmount: "58.70" };
    expect(() => decideSupportRequest(fold(opened()), decision({ refundBasis }))).toThrow(
      "Nothing is left to refund on this order.",
    );
  });

  it("keeps a stored decision as it is when the same decision arrives again after its refund", () => {
    const events = [...opened(), ...decideSupportRequest(fold(opened()), decision())];
    const refundBasis = { ...basis, refundedAmount: "58.70" };
    expect(decideSupportRequest(fold(events), decision({ refundBasis }))).toEqual([]);
    expect(decideSupportRequest(fold(events), decision({ refundBasis, refundAmount: "58.70" }))).toEqual([]);
    expect(() => decideSupportRequest(fold(events), decision({ refundBasis, refundAmount: "48.00" }))).toThrow(
      "Support request already has a different resolution.",
    );
  });

  it("still reads a case stored as a full refund of less", () => {
    const [resolved] = decideSupportRequest(
      fold(opened()),
      decision({ resolutionType: "partial-refund", refundAmount: "10.00" }),
    );
    const stored = structuredClone(resolved) as { data: { resolution: { resolutionType: string } } };
    stored.data.resolution.resolutionType = "full-refund";
    expect(fold([...opened(), stored as never]).resolution).toMatchObject({
      resolutionType: "full-refund",
      refundAmount: "10.00",
    });
  });
});
