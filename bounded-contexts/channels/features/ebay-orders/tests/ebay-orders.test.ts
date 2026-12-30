import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ChannelCredentialError } from "../../credentials/domain/contracts";
import { grant } from "../../ebay-connection/tests/setup-fixtures";
import { earningsPeriods } from "../../sale-earnings/api/runtime";
import { readChangedEbayOrders, readEbayOrders, readOpenEbayOrders } from "../api/provider";
import { createEbayOrderRuntime } from "../api/runtime";
import {
  afterEbayOrderWindow,
  ebayOrderReading,
  ebayOrderRetryMs,
  ebayOrderSaleKey,
  nextEbayOrderWindow,
  parseEbayOrderPage,
  planEbayOrderLine,
  type EbayOrderLine,
  type EbayOrderProgress,
  type EbaySaleLink,
  type StoredEbayOrderLine,
} from "../domain/orders";
import { readEbayOrderTotals } from "../domain/totals";
import { ebayOrderReadiness, parseEbayOpenOrders, parseEbayShipTo, type EbayLineSale } from "../domain/shipping";
import { ebayOrder } from "./ebay-order-fixtures";

const hash = (sku: string) => createHash("sha256").update(sku).digest("hex");
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const at = (value: string) => new Date(value);

describe("reading an eBay order page", () => {
  it("keeps what a sale needs and nothing about the buyer", () => {
    const page = parseEbayOrderPage({ total: 1, orders: [ebayOrder("11-1")] });
    expect(page).toEqual({
      total: 1,
      orderIds: ["11-1"],
      lines: [
        {
          orderId: "11-1",
          lineItemId: "11-1-line",
          listingId: "123",
          variation: hash("test"),
          quantity: 1,
          unitPriceAmount: "15.00",
          soldAt: "2026-12-20T10:00:00.000Z",
          cancelled: false,
          refunded: false,
        },
      ],
    });
    expect(JSON.stringify(page)).not.toMatch(/buyer|Synthetic|Austin/u);
  });
  it.each([
    [{ quantity: 3, lineItemCost: { value: "10.00", currency: "USD" } }, 3, "3.33"],
    [{ quantity: 3, lineItemCost: { value: "20.00", currency: "USD" } }, 3, "6.67"],
    [{ discountedLineItemCost: { value: "12.50", currency: "USD" } }, 1, "12.50"],
    [{ lineItemCost: { value: "15.00", currency: "GBP" } }, 1, null],
    [{ lineItemCost: undefined }, 1, null],
    [{ quantity: 0 }, null, null],
    [{ quantity: 2_147_483_648 }, null, null],
  ])("reads one unit's price from %j", (line, quantity, unitPriceAmount) => {
    expect(parseEbayOrderPage({ total: 1, orders: [ebayOrder("11-1", { line })] }).lines[0]).toMatchObject({
      quantity,
      unitPriceAmount,
    });
  });
  it("counts an order as cancelled only once eBay finished cancelling it", () => {
    const cancelled = (cancelState: string) =>
      parseEbayOrderPage({ total: 1, orders: [ebayOrder("11-1", { cancelStatus: { cancelState } })] }).lines[0]!
        .cancelled;
    expect(["NONE_REQUESTED", "IN_PROGRESS", "CANCELED"].map(cancelled)).toEqual([false, false, true]);
  });
  describe("a line refunded in full", () => {
    const usd = (value: string) => ({ value, currency: "USD" });
    // eBay gives a line's refund no status. It dates the refund once the buyer has it.
    const waiting = (value: string, name = "r-1") => ({ refundId: name, amount: usd(value) });
    const refund = (value: string, name = "r-1") => ({
      ...waiting(value, name),
      refundDate: "2026-12-21T10:00:00.000Z",
    });
    const refunded = (refunds: unknown, order: Record<string, unknown> = {}, line: Record<string, unknown> = {}) =>
      parseEbayOrderPage({ total: 1, orders: [ebayOrder("11-1", { ...order, line: { ...line, refunds } })] }).lines[0]!
        .refunded;
    const delivery = (value: string, discount?: string) => ({
      pricingSummary: { deliveryCost: usd(value), ...(discount ? { deliveryDiscount: usd(discount) } : {}) },
    });
    const listed = (refundStatus: string | undefined, name: Record<string, unknown> = { refundId: "r-1" }) => ({
      paymentSummary: { refunds: [{ ...name, amount: usd("15.00"), refundStatus }] },
    });

    it("is every line of an order eBay calls fully refunded, however it lists the refund", () => {
      expect(refunded([], { orderPaymentStatus: "FULLY_REFUNDED" })).toBe(true);
      expect(refunded(undefined, { orderPaymentStatus: "FULLY_REFUNDED" })).toBe(true);
    });
    it.each<[string, unknown, Record<string, unknown>?, Record<string, unknown>?]>([
      ["its price, with delivery kept", [refund("15.00")], delivery("4.50")],
      ["its price in two refunds", [refund("10.00"), refund("5.00", "r-2")]],
      ["what was paid after a discount", [refund("12.00")], {}, { discountedLineItemCost: usd("12.00") }],
      ["its price, beside another refund that failed", [refund("15.00")], listed("FAILED", { refundId: "r-2" })],
      ["its price, beside another refund that waits", [refund("15.00"), waiting("4.00", "r-2")]],
      ["a refund its order lists as done", [waiting("15.00")], listed("REFUNDED")],
      ["a refund that says itself that it is done", [{ ...waiting("15.00"), refundStatus: "REFUNDED" }]],
      ["a low price and its delivery", [refund("1.82")], delivery("1.32"), { lineItemCost: usd("0.50") }],
      [
        "more than delivery after its discount",
        [refund("1.00")],
        delivery("1.32", "-1.32"),
        { lineItemCost: usd("1.00") },
      ],
    ])("counts %s", (_name, refunds, order, line) => {
      expect(refunded(refunds, order, line)).toBe(true);
    });
    it.each<[string, unknown, Record<string, unknown>?, Record<string, unknown>?]>([
      ["nothing", []],
      ["part of its price", [refund("14.99")]],
      ["one of its three units", [refund("5.00")], {}, { quantity: 3 }],
      ["what may be only its delivery", [refund("1.32")], delivery("1.32"), { lineItemCost: usd("0.50") }],
      ["a refund its order lists as failed", [refund("15.00")], listed("FAILED")],
      ["a refund that may be the one that failed", [refund("15.00")], listed("FAILED", {})],
      ["a refund its order lists as waiting", [refund("15.00")], listed("PENDING")],
      ["a refund that may be the one waiting", [refund("15.00")], listed("PENDING", {})],
      ["a refund its order lists with a status nobody knows", [refund("15.00")], listed("HELD")],
      ["a refund its order lists without a status", [refund("15.00")], listed(undefined)],
      ["a refund that failed, in no other list", [{ ...refund("15.00"), refundStatus: "FAILED" }]],
      ["a refund that waits, in no other list", [{ ...refund("15.00"), refundStatus: "PENDING" }]],
      ["a refund with a status nobody knows", [{ ...refund("15.00"), refundStatus: "HELD" }]],
      ["a refund without a status or a date", [waiting("15.00")]],
      ["a refund with a date that cannot be read", [{ ...waiting("15.00"), refundDate: "soon" }]],
      ["its price only with a refund that waits", [refund("10.00"), waiting("5.00", "r-2")]],
      ["an amount that cannot be read", [{ ...refund("15.00"), amount: undefined }]],
      ["another currency", [{ ...refund("15.00"), amount: { value: "15.00", currency: "GBP" } }]],
      ["something that is not a list", refund("15.00")],
      [
        "a refund that names no line",
        [],
        { orderPaymentStatus: "PARTIALLY_REFUNDED", paymentSummary: { refunds: [refund("15.00")] } },
      ],
    ])("does not count %s", (_name, refunds, order, line) => {
      expect(refunded(refunds, order, line)).not.toBe(true);
    });
    const partly = { orderPaymentStatus: "PARTIALLY_REFUNDED" };
    it.each<[string, unknown, Record<string, unknown>?, Record<string, unknown>?]>([
      ["a refund that failed", [{ ...refund("15.00"), refundStatus: "FAILED" }], partly],
      ["a refund its order lists as failed", [refund("15.00")], { ...partly, ...listed("FAILED") }],
      ["a refund that waits", [waiting("15.00")], partly],
      ["no refund on a paid order", []],
      ["no refund on this line, beside one elsewhere", [], { ...partly, ...listed("REFUNDED") }],
      ["too little, whatever comes of the rest", [refund("5.00"), { ...refund("5.00", "r-2"), refundStatus: "HELD" }]],
    ])("says so when a line has %s", (_name, refunds, order, line) => {
      expect(refunded(refunds, order, line)).toBe(false);
    });
    it.each<[string, unknown, Record<string, unknown>?, Record<string, unknown>?]>([
      ["a list that is not one", refund("15.00")],
      ["an order's list that is not one", [refund("15.00")], { paymentSummary: { refunds: {} } }],
      ["a status nobody knows", [{ ...refund("15.00"), refundStatus: "HELD" }]],
      ["a refund that may be another that failed", [refund("15.00")], listed("FAILED", {})],
      ["an amount that cannot be read", [{ ...refund("15.00"), amount: undefined }]],
      ["a price that cannot be read", [refund("15.00")], {}, { lineItemCost: undefined }],
      ["a partly refunded order that lists no refund", [], partly],
      ["an order without its payment status", [], { orderPaymentStatus: undefined }],
    ])("does not decide from %s", (_name, refunds, order, line) => {
      expect(refunded(refunds, order, line)).toBeNull();
    });
  });
  it("accepts an empty answer without a list and a line without a SKU", () => {
    expect(parseEbayOrderPage({ total: 0 })).toEqual({ total: 0, orderIds: [], lines: [] });
    expect(
      parseEbayOrderPage({ total: 1, orders: [ebayOrder("11-1", { line: { sku: undefined } })] }).lines[0]!.variation,
    ).toBeNull();
  });
  it.each([
    null,
    [],
    {},
    { total: -1, orders: [] },
    { total: 1 },
    { total: 1, orders: [null] },
    { total: 1, orders: [{ ...ebayOrder("11-1"), orderId: 11 }] },
    { total: 1, orders: [{ ...ebayOrder("11-1"), creationDate: "soon" }] },
    { total: 1, orders: [{ ...ebayOrder("11-1"), lineItems: null }] },
    { total: 1, orders: [ebayOrder("11-1", { line: { lineItemId: "" } })] },
    { total: 1, orders: [ebayOrder("11-1", { line: { legacyItemId: undefined } })] },
  ])("refuses a page whose orders cannot be told apart: %j", (value) => {
    expect(() => parseEbayOrderPage(value)).toThrow("unreadable");
  });
});

describe("what an eBay order came to", () => {
  const usd = (value: string) => ({ value, currency: "USD" });
  const price = (over: Record<string, unknown> = {}) => ({
    priceSubtotal: usd("20.00"),
    priceDiscount: usd("-2.00"),
    deliveryCost: usd("4.50"),
    total: usd("22.50"),
    ...over,
  });
  const totals = (over: Record<string, unknown> = {}) =>
    readEbayOrderTotals({ ...ebayOrder("11-1"), pricingSummary: price(), totalMarketplaceFee: usd("2.98"), ...over }, [
      { quantity: 2 },
      { quantity: 1 },
    ]);

  it("is items and delivery after discounts, with eBay's fee", () => {
    expect(totals()).toEqual({ gross: 2250, fees: 298, refund: 0, quantity: 3 });
  });
  it.each([
    ["a delivery discount", { deliveryDiscount: usd("-1.25"), total: usd("21.25") }, 2125],
    ["a delivery discount without its sign", { deliveryDiscount: usd("1.25"), total: usd("21.25") }, 2125],
    ["a price lowered after the sale", { adjustment: usd("-3.00"), total: usd("19.50") }, 1950],
    ["a price raised after the sale", { adjustment: usd("3.00"), total: usd("25.50") }, 2550],
    ["an adjustment eBay's total does not agree with", { adjustment: usd("3.00"), total: usd("19.50") }, null],
  ])("counts %s", (_name, over, gross) => {
    expect(totals({ pricingSummary: price(over) }).gross).toBe(gross);
  });
  it("leaves tax out whether or not eBay's total holds it", () => {
    const tax = usd("1.80");
    expect(totals({ pricingSummary: price({ tax, total: usd("24.30") }) }).gross).toBe(2250);
    expect(totals({ pricingSummary: price({ tax }) }).gross).toBe(2250);
  });
  it.each([
    ["no prices", { pricingSummary: undefined }],
    ["prices that do not add up", { pricingSummary: price({ total: usd("30.00") }) }],
    ["another currency", { pricingSummary: price({ priceSubtotal: { value: "20.00", currency: "GBP" } }) }],
    ["a payment that has not arrived", { orderPaymentStatus: "PENDING" }],
  ])("is unknown with %s", (_name, over) => {
    expect(totals(over)).toMatchObject({ gross: null, fees: 298, refund: 0 });
  });
  it("does not guess a fee eBay has not reported", () => {
    expect(totals({ totalMarketplaceFee: undefined }).fees).toBeNull();
    expect(totals({ totalMarketplaceFee: usd("0.00") }).fees).toBe(0);
  });
  it("does not count units when a line's quantity cannot be read", () => {
    expect(readEbayOrderTotals(ebayOrder("11-1"), [{ quantity: 2 }, { quantity: null }]).quantity).toBeNull();
  });

  const paid = (value: string, name: Record<string, unknown> = {}) => ({ amount: usd(value), ...name });
  const done = { refundStatus: "REFUNDED" };
  const failed = { refundStatus: "FAILED" };
  const one = { refundId: "r-1" };
  const two = { refundId: "r-2" };
  const refunded = (whole: unknown, ...lines: unknown[]) =>
    totals({ paymentSummary: { refunds: whole }, lineItems: lines.map((refunds) => ({ refunds })) });
  it.each<[string, number, unknown, ...unknown[]]>([
    ["listed only on the order", 500, [paid("5.00", done)], [], []],
    ["listed only on a line", 500, [], [paid("5.00")], []],
    ["listed on two lines", 800, [], [paid("5.00", one)], [paid("3.00", one)]],
    ["listed in both", 500, [paid("5.00", { ...one, ...done })], [paid("5.00", one)]],
    [
      "listed in both under eBay's reference",
      500,
      [paid("5.00", { refundReferenceId: "ref-1", ...done })],
      [paid("5.00", { refundReferenceId: "ref-1" })],
    ],
    ["split over the lines", 800, [paid("8.00", { ...one, ...done })], [paid("5.00", one)], [paid("3.00", one)]],
    ["that also returned delivery", 900, [paid("9.00", { ...one, ...done })], [paid("5.00", one)]],
    ["for the order beside another for a line", 700, [paid("5.00", { ...one, ...done })], [paid("2.00", two)]],
    ["written as a negative amount", 500, [paid("-5.00", done)]],
    ["that failed", 0, [paid("9.00", failed)], []],
    ["that failed and is repeated on its line", 0, [paid("9.00", { ...one, ...failed })], [paid("9.00", one)]],
    [
      "beside one that failed",
      200,
      [paid("9.00", { ...one, ...failed }), paid("2.00", { ...two, ...done })],
      [paid("9.00", one)],
      [paid("2.00", two)],
    ],
  ])("counts a refund once: %s", (_name, refund, whole, ...lines) => {
    expect(refunded(whole, ...lines)).toMatchObject({ gross: 2250, refund });
  });
  it.each<[string, unknown, ...unknown[]]>([
    ["in both lists without a name", [paid("5.00", done)], [paid("5.00")]],
    ["in both lists, named in only one", [paid("5.00", { ...one, ...done })], [paid("2.00")]],
    ["that failed, unnamed, beside one on a line", [paid("9.00", failed)], [paid("9.00", one)]],
    ["larger on its lines than on the order", [paid("5.00", { ...one, ...done })], [paid("6.00", one)]],
    ["without an amount", [done]],
    ["without an amount on its line", [], [one]],
    ["in another currency", [{ amount: { value: "5.00", currency: "GBP" }, ...done }]],
    ["in something that is not a list", { amount: usd("5.00") }],
  ])("does not guess a refund %s", (_name, whole, ...lines) => {
    expect(refunded(whole, ...lines)).toMatchObject({ gross: 2250, refund: null });
  });
  it.each(["FULLY_REFUNDED", "PARTIALLY_REFUNDED"])("does not call %s without a listed refund zero", (status) => {
    expect(totals({ orderPaymentStatus: status })).toMatchObject({ gross: 2250, refund: null });
  });
});

describe("what a read of an order line changes", () => {
  const link: EbaySaleLink = {
    listingId: "123",
    variation: hash("test"),
    countedFrom: "2026-12-20T08:00:00.000Z",
    salesFrom: "2026-12-20T09:00:00.000Z",
  };
  const line: EbayOrderLine = {
    orderId: "11-1",
    lineItemId: "11-1-line",
    listingId: "123",
    variation: hash("test"),
    quantity: 1,
    unitPriceAmount: "15.00",
    soldAt: "2026-12-20T10:00:00.000Z",
    cancelled: false,
    refunded: false,
  };
  const stored: StoredEbayOrderLine = {
    state: "pending",
    detail: null,
    variation: hash("test"),
    quantity: 1,
    unitPriceAmount: "15.00",
    cancelled: false,
    checked: false,
  };
  it("records a sale made after the matching check", () => {
    expect(planEbayOrderLine(line, [link], null)).toEqual(stored);
  });
  it("leaves out sales of other stock, sales already in the confirmed count, and cancelled orders", () => {
    expect(planEbayOrderLine({ ...line, listingId: "999" }, [link], null)).toBeNull();
    expect(planEbayOrderLine({ ...line, variation: hash("other") }, [link], null)).toBeNull();
    expect(planEbayOrderLine({ ...line, soldAt: "2026-12-20T07:59:59.000Z" }, [link], null)).toBeNull();
    expect(planEbayOrderLine({ ...line, cancelled: true }, [link], null)).toBeNull();
  });
  it("asks the seller when it cannot tell whether or what to record", () => {
    expect(planEbayOrderLine({ ...line, soldAt: "2026-12-20T08:30:00.000Z" }, [link], null)).toMatchObject({
      state: "in-check",
    });
    expect(planEbayOrderLine({ ...line, variation: null }, [link], null)).toMatchObject({
      state: "unmapped",
      detail: "sku-missing",
    });
    expect(planEbayOrderLine({ ...line, unitPriceAmount: null }, [link], null)).toMatchObject({
      state: "refused",
      detail: "amount-unreadable",
    });
  });
  it("records a sale once eBay names its SKU, and forgets one that sold other stock", () => {
    const unnamed: StoredEbayOrderLine = { ...stored, state: "unmapped", detail: "sku-missing", variation: null };
    expect(planEbayOrderLine({ ...line, variation: null }, [link], unnamed)).toBeNull();
    expect(planEbayOrderLine(line, [link], unnamed)).toEqual(stored);
    expect(planEbayOrderLine({ ...line, variation: hash("other") }, [link], unnamed)).toBe("drop");
    // eBay leaving the SKU out again does not undo that.
    // A different SKU sold other stock, so the sale must not reach the stock it was first placed on.
    expect(planEbayOrderLine({ ...line, variation: hash("other") }, [link], stored)).toBe("drop");
    expect(
      planEbayOrderLine({ ...line, variation: hash("other") }, [link, { ...link, variation: hash("other") }], stored),
    ).toMatchObject({ state: "pending", variation: hash("other") });
    expect(planEbayOrderLine({ ...line, variation: null }, [link], stored)).toBeNull();
    expect(planEbayOrderLine({ ...line, variation: null, quantity: 2 }, [link], stored)).toEqual({
      ...stored,
      quantity: 2,
    });
  });
  it("changes nothing when eBay repeats itself or the seller already answered", () => {
    for (const state of ["pending", "recording", "recorded", "unmapped", "refused", "in-check"] as const)
      expect(planEbayOrderLine(line, [link], { ...stored, state }), state).toBeNull();
    expect(
      planEbayOrderLine({ ...line, quantity: 2 }, [link], { ...stored, state: "refused", checked: true }),
    ).toBeNull();
  });
  it("forgets a cancelled line until its sale is on its way to Inventory, then asks the seller", () => {
    const cancelled = { ...line, cancelled: true };
    expect(planEbayOrderLine(cancelled, [link], stored)).toBe("drop");
    for (const state of ["recording", "recorded"] as const) {
      const answered = { ...stored, state, checked: true };
      expect(planEbayOrderLine(cancelled, [link], answered)).toEqual({ ...answered, cancelled: true, checked: false });
      expect(planEbayOrderLine(cancelled, [link], { ...answered, cancelled: true })).toBeNull();
    }
  });
  it("asks once about a recorded sale that is refunded or cancelled, in either order", () => {
    const recorded = { ...stored, state: "recorded" } as const;
    const back = { ...line, refunded: true };
    const asked = planEbayOrderLine(back, [link], { ...recorded, checked: true });
    expect(asked).toEqual({ ...recorded, detail: "refunded" });
    const answered = { ...recorded, detail: "refunded", checked: true } as const;
    for (const later of [back, { ...line, refunded: null }, { ...back, quantity: 2 }])
      expect(planEbayOrderLine(later, [link], answered)).toBeNull();
    // A cancellation is noted, and an answer already given stays.
    const both = { ...back, cancelled: true };
    expect(planEbayOrderLine(both, [link], answered)).toEqual({ ...answered, cancelled: true });
    expect(planEbayOrderLine(both, [link], recorded)).toEqual({ ...recorded, cancelled: true });
    const cancelled = { ...recorded, cancelled: true, checked: true };
    expect(planEbayOrderLine(back, [link], cancelled)).toBeNull();
  });
  it("asks about a refund instead of a count that changed, and keeps it for after the sale is recorded", () => {
    const back = { ...line, quantity: 2, refunded: true };
    const changed = { ...stored, state: "recorded", detail: "quantity-changed" } as const;
    expect(planEbayOrderLine(back, [link], changed)).toEqual({ ...changed, detail: "refunded" });
    const single = { ...line, refunded: true };
    const recording = { ...stored, state: "recording" } as const;
    expect(planEbayOrderLine(single, [link], recording)).toEqual({ ...recording, detail: "refunded" });
    expect(planEbayOrderLine(single, [link], { ...recording, detail: "refunded" })).toBeNull();
    // Whether it was sent is not known, so the sale still leaves stock first.
    const noted = { ...stored, detail: "refunded" } as const;
    for (const before of [null, stored]) expect(planEbayOrderLine(single, [link], before)).toEqual(noted);
    expect(planEbayOrderLine(single, [link], noted)).toBeNull();
    expect(planEbayOrderLine(line, [link], noted)).toEqual(stored);
    expect(planEbayOrderLine({ ...line, refunded: null }, [link], noted)).toBeNull();
    expect(planEbayOrderLine({ ...line, refunded: null, quantity: 2 }, [link], noted)).toEqual({
      ...noted,
      quantity: 2,
    });
  });
  it("takes back an unanswered question about a refund that did not go through, and asks again after an answer", () => {
    for (const state of ["recording", "recorded"] as const) {
      const sale = { ...stored, state };
      const asked = { ...sale, detail: "refunded" } as const;
      expect(planEbayOrderLine({ ...line, refunded: null }, [link], asked)).toBeNull();
      expect(planEbayOrderLine(line, [link], asked)).toEqual(sale);
      const changed = { ...sale, detail: "quantity-changed" };
      expect(planEbayOrderLine({ ...line, quantity: 2 }, [link], asked)).toEqual(changed);
      // The seller may have put the card back, or shipping has already given the order up.
      expect(planEbayOrderLine(line, [link], { ...asked, checked: true })).toEqual(changed);
      expect(planEbayOrderLine(line, [link], asked, true)).toEqual(changed);
      // Once it is cancelled as well, the sale is over whatever becomes of the refund.
      expect(planEbayOrderLine(line, [link], { ...asked, cancelled: true })).toBeNull();
      expect(planEbayOrderLine({ ...line, cancelled: true }, [link], asked)).toEqual({ ...asked, cancelled: true });
    }
    const again = { ...stored, state: "recorded", detail: "quantity-changed" } as const;
    for (const checked of [false, true]) expect(planEbayOrderLine(line, [link], { ...again, checked })).toBeNull();
  });
  it("asks once about an order shipping gave up for a refund this line never showed", () => {
    for (const state of ["recording", "recorded"] as const) {
      const sale = { ...stored, state };
      const changed = { ...sale, detail: "quantity-changed" } as const;
      expect(planEbayOrderLine(line, [link], sale, true)).toEqual(changed);
      for (const checked of [false, true])
        expect(planEbayOrderLine(line, [link], { ...changed, checked }, true)).toBeNull();
      // Nothing says that the refund failed, or something else already asks.
      expect(planEbayOrderLine({ ...line, refunded: null }, [link], sale, true)).toBeNull();
      expect(planEbayOrderLine({ ...line, refunded: true }, [link], sale, true)).toEqual({
        ...sale,
        detail: "refunded",
      });
      expect(planEbayOrderLine({ ...line, cancelled: true }, [link], sale, true)).toEqual({ ...sale, cancelled: true });
      expect(planEbayOrderLine(line, [link], { ...sale, cancelled: true }, true)).toBeNull();
    }
    expect(planEbayOrderLine(line, [link], stored, true)).toBeNull();
  });
  it("keeps the recorded amount and asks the seller when eBay later reports another", () => {
    const recorded = { ...stored, state: "recorded" } as const;
    const plan = planEbayOrderLine({ ...line, quantity: 2, unitPriceAmount: "14.00" }, [link], recorded);
    expect(plan).toEqual({ ...recorded, detail: "quantity-changed" });
  });
});

describe("which orders are read next", () => {
  const now = at("2026-12-20T12:00:00Z");
  const progress: EbayOrderProgress = {
    countedFrom: at("2026-12-01T00:00:00Z"),
    readThrough: null,
    recheckThrough: null,
    recheckStartedAt: null,
  };
  it("starts where the first managed listing's sales count from and catches up without a gap", () => {
    let current = progress;
    let end = progress.countedFrom.getTime();
    for (let pass = 0; end < now.getTime(); pass++) {
      expect(pass).toBeLessThan(40);
      const window = nextEbayOrderWindow(current, now)!;
      expect(window.kind).toBe("new");
      expect(window.from.getTime()).toBeLessThanOrEqual(end);
      expect(window.to.getTime()).toBeGreaterThan(end);
      expect(window.to.getTime() - window.from.getTime()).toBeLessThanOrEqual(ebayOrderReading.windowMs);
      end = window.to.getTime();
      current = afterEbayOrderWindow(current, window, now);
    }
    expect(current.readThrough).toEqual(now);
  });
  it("reads the last day again every five minutes", () => {
    const current = { ...progress, readThrough: new Date(now.getTime() - 5 * minute), recheckStartedAt: now };
    expect(nextEbayOrderWindow(current, now)).toEqual({
      kind: "new",
      from: new Date(now.getTime() - 5 * minute - day),
      to: now,
    });
    expect(nextEbayOrderWindow(current, new Date(now.getTime() - 1))).toBeNull();
  });
  it("reads the last month again once a day, in steps", () => {
    let current: EbayOrderProgress = { ...progress, countedFrom: at("2026-10-01T00:00:00Z"), readThrough: now };
    let end = now.getTime() - ebayOrderReading.recheckBackMs;
    for (let window = nextEbayOrderWindow(current, now); window; window = nextEbayOrderWindow(current, now)) {
      expect(window.kind).toBe("recheck");
      expect(window.from.getTime()).toBe(end);
      end = window.to.getTime();
      current = afterEbayOrderWindow(current, window, now);
    }
    // The last day belongs to the ordinary read.
    expect(end).toBe(now.getTime() - day);
    expect(current).toMatchObject({ readThrough: now, recheckThrough: null, recheckStartedAt: now });
    const tomorrow = new Date(now.getTime() + day);
    expect(nextEbayOrderWindow({ ...current, readThrough: tomorrow }, tomorrow)?.kind).toBe("recheck");
  });
  it("waits longer after each failure, up to an hour", () => {
    expect([1, 2, 3, 7, 50].map((failures) => ebayOrderRetryMs(failures) / minute)).toEqual([1, 2, 4, 60, 60]);
  });
  it("finds late changes for as long as earnings show the sale, and never brings back one already cleared", () => {
    expect(ebayOrderReading.changedBackMs).toBeGreaterThanOrEqual(Math.max(...earningsPeriods) * day);
    expect(ebayOrderReading.changedBackMs).toBeLessThan(180 * day);
  });
});

describe("the key Inventory knows an eBay sale by", () => {
  it("stays the same across reconnects and differs per seller, environment and line", () => {
    const line = { orderId: "11-1", lineItemId: "22" };
    const key = JSON.stringify(ebayOrderSaleKey("production", "binding-a", line));
    expect(JSON.stringify(ebayOrderSaleKey("production", "binding-a", { ...line }))).toBe(key);
    for (const other of [
      ebayOrderSaleKey("sandbox", "binding-a", line),
      ebayOrderSaleKey("production", "binding-b", line),
      ebayOrderSaleKey("production", "binding-a", { ...line, orderId: "11-2" }),
      ebayOrderSaleKey("production", "binding-a", { ...line, lineItemId: "23" }),
    ])
      expect(JSON.stringify(other)).not.toBe(key);
  });
});

describe("orders eBay still waits for", () => {
  const open = (changes: Parameters<typeof ebayOrder>[1] = {}) =>
    parseEbayOpenOrders({ total: 1, orders: [ebayOrder("11-1", changes)] }).orders[0]!;
  const shipping = (step: Record<string, unknown>, instruction: Record<string, unknown> = {}) => ({
    fulfillmentStartInstructions: [
      {
        fulfillmentInstructionsType: "SHIP_TO",
        shippingStep: { shipTo: { contactAddress: { countryCode: "US" } }, ...step },
        ...instruction,
      },
    ],
  });

  it("keeps what shipping needs and nothing about the buyer", () => {
    const order = open({
      pricingSummary: {
        deliveryCost: { value: "5.00", currency: "USD" },
        deliveryDiscount: { value: "-1.25", currency: "USD" },
      },
    });
    expect(order).toMatchObject({
      orderId: "11-1",
      orderedAt: "2026-12-20T10:00:00.000Z",
      status: "active",
      standing: "ready",
      shippingOption: "standard",
      label: "tracked",
      shippingAmount: "3.75",
      lines: [{ lineItemId: "11-1-line", quantity: 1 }],
    });
    expect(JSON.stringify(order)).not.toMatch(/buyer|Synthetic|Austin|y\.test|555/u);
  });
  it.each([
    ["cancelled", { cancelStatus: { cancelState: "CANCELED" } }, "cancelled", "ready"],
    ["refunded", { orderPaymentStatus: "FULLY_REFUNDED" }, "refunded", "waiting"],
    ["asked to cancel", { cancelStatus: { cancelState: "IN_PROGRESS" } }, "active", "cancel-requested"],
    ["not paid yet", { orderPaymentStatus: "PENDING" }, "active", "waiting"],
    ["partly refunded", { orderPaymentStatus: "PARTIALLY_REFUNDED" }, "active", "ready"],
    ["partly shipped", { orderFulfillmentStatus: "IN_PROGRESS" }, "active", "on-ebay"],
    ["for pickup", shipping({}, { fulfillmentInstructionsType: "PREPARE_FOR_PICKUP" }), "active", "on-ebay"],
    ["without instructions", { fulfillmentStartInstructions: undefined }, "active", "on-ebay"],
    [
      "to two places",
      { fulfillmentStartInstructions: Array(2).fill(shipping({}).fulfillmentStartInstructions[0]) },
      "active",
      "on-ebay",
    ],
  ])("tells an order %s apart", (_name, changes, status, standing) => {
    expect(open(changes)).toMatchObject({ status, standing });
  });
  it.each([
    ["USPSParcel", "standard", "tracked"],
    ["USPSPriority", "expedited", "tracked"],
    ["UPS3rdDay", "expedited", "tracked"],
    ["US_eBayStandardEnvelope", "standard", "channel"],
    ["USPSExpressMail", "expedited", "channel"],
    ["UPSNextDay", "standard", "channel"],
    [undefined, "standard", "tracked"],
  ])("reads the service %s as %s with a %s label", (shippingServiceCode, shippingOption, label) => {
    expect(open(shipping({ shippingServiceCode }))).toMatchObject({ shippingOption, label });
  });
  it("leaves the label to eBay for its own programs and for other countries", () => {
    expect(open(shipping({}, { ebaySupportedFulfillment: true })).label).toBe("channel");
    expect(open({ program: { authenticityVerification: { status: "PENDING" } } }).label).toBe("channel");
    expect(open(shipping({ shipTo: { contactAddress: { countryCode: "CA" } } })).label).toBe("channel");
    expect(open(shipping({ shipTo: undefined })).label).toBe("channel");
  });

  const sale: EbayLineSale = {
    lineItemId: "11-1-line",
    state: "recorded",
    detail: null,
    quantity: 1,
    cancelled: false,
    checked: false,
    committed: true,
  };
  it.each([
    ["its sale is recorded", {}, "ready"],
    ["its sale is still being recorded", { state: "recording", committed: false }, "waiting"],
    ["the seller asked to record it", { state: "in-check", checked: false }, "check-sale"],
    ["its sale could not be placed", { state: "unmapped", committed: false }, "check-sale"],
    ["the seller dealt with it", { state: "refused", committed: false, checked: true }, "on-ebay"],
    ["the seller answered before it was recorded", { state: "pending", committed: false, checked: true }, "on-ebay"],
    ["eBay changed its quantity", { quantity: 2 }, "check-sale"],
    ["its refund still needs the seller", { detail: "refunded" }, "check-sale"],
    ["the seller answered its refund", { detail: "refunded", checked: true }, "on-ebay"],
    ["its sale was kept before places were", { committed: false }, "on-ebay"],
  ] as const)("is prepared here only when every sale agrees: %s", (_name, changes, readiness) => {
    expect(ebayOrderReadiness(open(), [{ ...sale, ...changes }])).toBe(readiness);
  });
  it("is not packed with a card that was refunded in full, before its sale is read again", () => {
    const refund = { refundId: "r-1", amount: { value: "15.00", currency: "USD" } };
    const readiness = (refunds: unknown[]) =>
      ebayOrderReadiness(open({ orderPaymentStatus: "PARTIALLY_REFUNDED", line: { refunds } }), [sale]);
    expect(readiness([{ ...refund, refundDate: "2026-12-21T10:00:00.000Z" }])).toBe("check-sale");
    expect(readiness([refund])).toBe("ready");
  });
  it("leaves an order to eBay when it holds something not sold from here", () => {
    const extra = { ...open().lines[0]!, lineItemId: "elsewhere" };
    const mixed = { ...open(), lines: [...open().lines, extra] };
    expect(ebayOrderReadiness(mixed, [sale])).toBe("on-ebay");
    expect(ebayOrderReadiness(open({ cancelStatus: { cancelState: "CANCELED" } }), [sale])).toBe("closed");
    expect(ebayOrderReadiness(open({ cancelStatus: { cancelState: "IN_PROGRESS" } }), [sale])).toBe("cancel-requested");
  });
});

describe("where an eBay order ships", () => {
  const read = (order: ReturnType<typeof ebayOrder>) => parseEbayShipTo({ total: 1, orders: [order] }).orders[0]!;
  const to = (contact: Record<string, unknown>, address: Record<string, unknown> = {}) => ({
    fulfillmentStartInstructions: [
      {
        fulfillmentInstructionsType: "SHIP_TO",
        shippingStep: {
          shipTo: {
            fullName: "Synthetic Buyer",
            contactAddress: {
              addressLine1: "1 Test St",
              city: "Austin",
              stateOrProvince: "TX",
              postalCode: "78701",
              countryCode: "US",
              ...address,
            },
            ...contact,
          },
        },
      },
    ],
  });

  it("gives the address without the buyer's phone, email or user name", () => {
    const { shipTo } = read(ebayOrder("11-1", to({}, { addressLine2: " Apt 2 " })));
    expect(shipTo).toEqual({
      name: "Synthetic Buyer",
      line1: "1 Test St",
      line2: "Apt 2",
      city: "Austin",
      state: "TX",
      postalCode: "78701",
      country: "US",
    });
    expect(JSON.stringify(read(ebayOrder("11-1")))).not.toMatch(/555|y\.test|synthetic-buyer/u);
    expect(read(ebayOrder("11-1", to({ fullName: "", companyName: "Synthetic Cards" }))).shipTo?.name).toBe(
      "Synthetic Cards",
    );
  });
  it.each([
    ["shipped", { orderFulfillmentStatus: "FULFILLED" }],
    ["partly shipped", { orderFulfillmentStatus: "IN_PROGRESS" }],
    ["cancelled", { cancelStatus: { cancelState: "CANCELED" } }],
    ["being cancelled", { cancelStatus: { cancelState: "IN_PROGRESS" } }],
    ["refunded", { orderPaymentStatus: "FULLY_REFUNDED" }],
    ["without a name", to({ fullName: undefined })],
    ["without a street", to({}, { addressLine1: " " })],
    ["without a postal code", to({}, { postalCode: undefined })],
  ])("gives none for an order %s", (_name, changes) => {
    expect(read(ebayOrder("11-1", changes))).toEqual({ orderId: "11-1", shipTo: null });
  });

  const services = (transport: typeof fetch, refused?: Error) =>
    createEbayOrderRuntime({
      db: {} as never,
      eventStore: {} as never,
      channelSaleRecorder: vi.fn(),
      channelSaleCanceller: vi.fn(),
      transport,
      ebayConnection: {
        environment: "sandbox",
        withSellerSetupCredential: vi.fn(async (target: { connectionId: string }, use) => {
          if (refused) throw refused;
          return use({} as never, { environment: "sandbox" } as never, { accessToken: target.connectionId } as never);
        }) as never,
      },
    });
  const asked = (orderIds: string[], connectionId = "con_1") =>
    orderIds.map((externalOrderReference) => ({ connectionId, externalOrderReference }));

  it("asks for fifty orders at a time on each connection and answers in the order asked", async () => {
    const transport = vi.fn<typeof fetch>(async (input) => {
      const ids = new URL(String(input)).searchParams.get("orderIds")!.split(",");
      return Response.json({
        total: ids.length,
        orders: ids.reverse().map((id) => ebayOrder(id, to({ fullName: id }))),
      });
    });
    const orders = [...asked(Array.from({ length: 51 }, (_, index) => `o-${index}`)), ...asked(["other"], "con_2")];
    const found = await services(transport).shippingAddresses("acc_1", orders);
    expect(found.map((shipTo) => shipTo?.name)).toEqual(orders.map((order) => order.externalOrderReference));
    const requests = transport.mock.calls.map(([url, init]) => [
      new URL(String(url)).searchParams.get("orderIds")!.split(",").length,
      new Headers(init!.headers).get("authorization"),
    ]);
    expect(requests).toEqual([
      [50, "Bearer con_1"],
      [1, "Bearer con_1"],
      [1, "Bearer con_2"],
    ]);
  });
  it("gives none for an order eBay leaves out, and refuses when eBay cannot answer", async () => {
    const answers = async () => Response.json({ total: 1, orders: [ebayOrder("11-1", to({}))] });
    expect(await services(answers).shippingAddresses("acc_1", asked(["11-2", "11-1"]))).toEqual([
      null,
      expect.objectContaining({ line1: "1 Test St" }),
    ]);
    await expect(
      services(async () => new Response(null, { status: 500 })).shippingAddresses("acc_1", asked(["11-1"])),
    ).rejects.toMatchObject({ problem: "unavailable" });
  });
  it("leaves a damaged credential to connection health, and reports one that a missing key could explain", async () => {
    const ask = (code: "damaged" | "unavailable") =>
      services(vi.fn(), new ChannelCredentialError(code)).shippingAddresses("acc_1", asked(["11-1"]));
    await expect(ask("damaged")).rejects.toMatchObject({ problem: "unavailable" });
    await expect(ask("unavailable")).rejects.toMatchObject({ name: "ChannelCredentialError", code: "unavailable" });
  });
  it("asks eBay for everything not fully shipped", async () => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ total: 1, orders: [ebayOrder("11-1")] }));
    expect(await readOpenEbayOrders(transport, grant("synthetic-token"), AbortSignal.timeout(5000))).toHaveLength(1);
    expect(new URL(String(transport.mock.calls[0]![0])).searchParams.get("filter")).toBe(
      "orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}",
    );
  });
});

describe("reading a window from eBay", () => {
  const window = { from: at("2026-12-19T00:00:00Z"), to: at("2026-12-20T00:00:00Z") };
  const read = (transport: typeof fetch, signal = AbortSignal.timeout(5000)) =>
    readEbayOrders(transport, grant("synthetic-token"), window, signal);
  const pages = (...bodies: unknown[]) => {
    const queue = [...bodies];
    return vi.fn<typeof fetch>(async () => Response.json(queue.shift()));
  };
  const orders = (count: number, from = 0) =>
    Array.from({ length: count }, (_, index) => ebayOrder(`o-${from + index}`));

  it("asks for the orders created in it with the seller's token and follows every page", async () => {
    const transport = pages({ total: 201, orders: orders(200) }, { total: 201, orders: orders(1, 200) });
    expect(await read(transport)).toHaveLength(201);
    const requests = transport.mock.calls.map(([url, init]) => ({ url: new URL(String(url)), init: init! }));
    expect(requests.map(({ url }) => url.origin + url.pathname)).toEqual(
      Array(2).fill("https://api.sandbox.ebay.com/sell/fulfillment/v1/order"),
    );
    expect(requests.map(({ url }) => Object.fromEntries(url.searchParams))).toEqual(
      ["0", "200"].map((offset) => ({
        filter: "creationdate:[2026-12-19T00:00:00.000Z..2026-12-20T00:00:00.000Z]",
        limit: "200",
        offset,
      })),
    );
    for (const { init } of requests) {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic-token");
      expect(init.redirect).toBe("error");
      expect(init.method ?? "GET").toBe("GET");
    }
  });
  it("does not trust a list that shrinks, comes back short, repeats an order or is too long", async () => {
    // One order moved to the first page while it was read, and pushed another out of both.
    const moved = pages({ total: 201, orders: orders(200) }, { total: 201, orders: orders(1, 199) });
    await expect(read(moved)).rejects.toMatchObject({ problem: "unavailable" });
    await expect(read(pages({ total: 201, orders: orders(200) }, { total: 200, orders: [] }))).rejects.toMatchObject({
      problem: "unavailable",
    });
    await expect(read(pages({ total: 2, orders: orders(1) }))).rejects.toMatchObject({ problem: "unavailable" });
    await expect(read(pages({ total: 10001, orders: orders(200) }))).rejects.toMatchObject({
      problem: "too-many-orders",
    });
  });
  it("finds older orders eBay changed in it, and leaves out those sold too long ago", async () => {
    const soldAt = (orderId: string, creationDate: string) => ebayOrder(orderId, { creationDate });
    const transport = pages({
      total: 2,
      orders: [soldAt("recent", "2026-11-05T00:00:00.000Z"), soldAt("old", "2026-11-04T23:59:59.999Z")],
    });
    const found = await readChangedEbayOrders(
      transport,
      grant("synthetic-token"),
      window,
      at("2026-11-05T00:00:00Z"),
      AbortSignal.timeout(5000),
    );
    expect(found.map((order) => order.orderId)).toEqual(["recent"]);
    expect(new URL(String(transport.mock.calls[0]![0])).searchParams.get("filter")).toBe(
      "lastmodifieddate:[2026-12-19T00:00:00.000Z..2026-12-20T00:00:00.000Z]",
    );
  });
  it.each([
    [401, "access-denied"],
    [403, "access-denied"],
    [429, "unavailable"],
    [500, "unavailable"],
  ])("tells a %i answer apart as %s", async (status, problem) => {
    await expect(read(async () => new Response("private detail", { status }))).rejects.toMatchObject({
      problem,
      message: problem,
    });
  });
  it("reports a lost connection as unavailable and nonsense as unreadable", async () => {
    await expect(
      read(async () => {
        throw new TypeError("private detail");
      }),
    ).rejects.toMatchObject({ problem: "unavailable", message: "unavailable" });
    await expect(read(async () => new Response("<html>"))).rejects.toMatchObject({ problem: "unreadable" });
  });
});
