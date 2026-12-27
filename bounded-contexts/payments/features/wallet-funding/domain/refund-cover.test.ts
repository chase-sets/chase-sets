import { describe, expect, it } from "vitest";
import { liveRefundTotal, refusedCreationCover, type WalletFundingListedRefund } from "./refund-operation";

const fundingId = "wfp_synthetic";
const own = (refundId: string, amount: string | null, status = "succeeded"): WalletFundingListedRefund => ({
  processorRefundReference: `re_${refundId}`,
  status,
  refundId,
  paymentId: fundingId,
  purpose: "wallet-funding",
  amount,
  currencyCode: "usd",
});
const foreign = (reference: string, amount: string | null, status = "succeeded", currencyCode: string | null = "usd") =>
  ({
    processorRefundReference: reference,
    status,
    refundId: null,
    paymentId: null,
    purpose: null,
    amount,
    currencyCode,
  }) satisfies WalletFundingListedRefund;
const cover = (listed: readonly WalletFundingListedRefund[], amount = "3.00", known: readonly string[] = ["wfr_own"]) =>
  refusedCreationCover({
    fundingId,
    requestedAmount: "10.00",
    currencyCode: "usd",
    amount,
    knownRefundIds: new Set(known),
    listed,
  });

describe("what a complete list says of a payment's other refunds beside a refused creation", () => {
  it("does not hold when the list is empty or holds only refunds that are not live", () => {
    expect(cover([])).toEqual({ held: false, foreignRefunds: [], liveRefundTotal: "0.00" });
    expect(cover([foreign("re_failed", "10.00", "failed"), foreign("re_cancelled", "10.00", "canceled")])).toEqual({
      held: false,
      foreignRefunds: [],
      liveRefundTotal: "0.00",
    });
  });

  it("does not hold beside this funding's own live refunds while the amount stays covered", () => {
    expect(cover([own("wfr_own", "7.00")])).toEqual({ held: false, foreignRefunds: [], liveRefundTotal: "7.00" });
    expect(cover([own("wfr_own", "4.00", "pending")], "6.00")).toMatchObject({ held: false, liveRefundTotal: "4.00" });
  });

  it("holds when this funding's own live refunds do not leave the amount covered", () => {
    expect(cover([own("wfr_own", "7.01")])).toEqual({ held: true, foreignRefunds: [], liveRefundTotal: "7.01" });
    expect(cover([own("wfr_own", "10.00")])).toMatchObject({ held: true, liveRefundTotal: "10.00" });
  });

  it("holds beside any live refund this funding did not make, whether or not it fits within the payment", () => {
    // A whole refund made elsewhere: the card has all of it back.
    expect(cover([foreign("re_whole", "10.00")])).toEqual({
      held: true,
      foreignRefunds: [
        { processorRefundReference: "re_whole", amount: "10.00", currencyCode: "usd", status: "succeeded" },
      ],
      liveRefundTotal: "10.00",
    });
    // A part refund made elsewhere fits beside this amount and still left the balance too high.
    expect(cover([foreign("re_part", "7.00")])).toMatchObject({ held: true, liveRefundTotal: "7.00" });
    expect(cover([foreign("re_small", "0.01", "pending")])).toMatchObject({
      held: true,
      foreignRefunds: [{ processorRefundReference: "re_small", amount: "0.01", status: "pending" }],
    });
    // A refund that carries this funding's marks but that the funding has no record of is not its own.
    expect(cover([own("wfr_never_requested", "1.00")])).toMatchObject({
      held: true,
      foreignRefunds: [{ processorRefundReference: "re_wfr_never_requested" }],
    });
    expect(cover([{ ...own("wfr_own", "1.00"), paymentId: "wfp_other" }])).toMatchObject({ held: true });
    expect(cover([{ ...own("wfr_own", "1.00"), purpose: "order" }])).toMatchObject({ held: true });
  });

  it("does not hold beside an outside refund that was taken off the balance, but counts it", () => {
    const beside = (amount: string, listed: readonly WalletFundingListedRefund[]) =>
      refusedCreationCover({
        fundingId,
        requestedAmount: "10.00",
        currencyCode: "usd",
        amount,
        knownRefundIds: new Set(),
        settledOutsideReferences: new Set(["re_settled"]),
        listed,
      });
    const settled = foreign("re_settled", "4.00");
    expect(beside("6.00", [settled])).toEqual({ held: false, foreignRefunds: [], liveRefundTotal: "4.00" });
    expect(beside("6.01", [settled])).toMatchObject({ held: true });
    expect(beside("1.00", [settled, foreign("re_new", "1.00")])).toMatchObject({
      held: true,
      foreignRefunds: [{ processorRefundReference: "re_new" }],
    });
  });

  it("holds when a live refund has no amount that can be read or is in another currency", () => {
    expect(cover([own("wfr_own", null)])).toEqual({ held: true, foreignRefunds: [], liveRefundTotal: null });
    expect(cover([{ ...own("wfr_own", "1.00"), currencyCode: "eur" }])).toMatchObject({
      held: true,
      liveRefundTotal: null,
    });
    expect(cover([{ ...own("wfr_own", "1.00"), amount: "1" }])).toMatchObject({ held: true, liveRefundTotal: null });
    const { amount: _amount, currencyCode: _currencyCode, ...bare } = own("wfr_own", "1.00");
    expect(cover([bare])).toMatchObject({ held: true, liveRefundTotal: null });
    expect(cover([foreign("re_other_currency", "1.00", "succeeded", "eur")])).toMatchObject({
      held: true,
      foreignRefunds: [{ amount: "1.00", currencyCode: "eur" }],
      liveRefundTotal: null,
    });
  });

  it("adds up only the live refunds", () => {
    expect(liveRefundTotal([own("a", "1.25"), own("b", "2.50", "pending"), own("c", "9.00", "failed")], "usd")).toBe(
      "3.75",
    );
    expect(liveRefundTotal([own("c", null, "failed")], "usd")).toBe("0.00");
  });
});
