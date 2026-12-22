import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { grant } from "../../ebay-connection/tests/setup-fixtures";
import { readEbayOrders } from "../api/provider";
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
