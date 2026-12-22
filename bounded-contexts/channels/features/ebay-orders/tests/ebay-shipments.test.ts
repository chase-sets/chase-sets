import { describe, expect, it, vi } from "vitest";
import { grant } from "../../ebay-connection/tests/setup-fixtures";
import { tellEbayShipped } from "../api/provider";
import { ebayOrderSaleKey } from "../domain/orders";
import { ebayShippedLines, type EbayShipment } from "../domain/shipped";

const shipment: EbayShipment = {
  orderId: "11-12345-67890",
  carrier: "USPS",
  trackingNumber: "9400 1112-0255",
  shippedAt: new Date("2026-12-22T15:00:00Z"),
  lines: [{ lineItemId: "line-1", quantity: 2 }],
};
const url = "https://api.sandbox.ebay.com/sell/fulfillment/v1/order/11-12345-67890/shipping_fulfillment";
const tell = (transport: typeof fetch) =>
  tellEbayShipped(transport, grant("synthetic-token"), shipment, AbortSignal.timeout(5000));
/** eBay lists `known` tracking numbers, then answers a new one with `taken`. */
const ebay = (known: unknown[], taken = () => new Response(null, { status: 201 })) =>
  vi.fn<typeof fetch>(async (_url, init) =>
    init?.method === "POST"
      ? taken()
      : Response.json({ total: known.length, fulfillments: known.map((n) => ({ shipmentTrackingNumber: n })) }),
  );

describe("marking an order shipped on eBay", () => {
  it("names the lines a package held, and none when one of them is not from this order", () => {
    const line = (orderId: string, lineItemId: string, packedQuantity: number) => ({
      lineId: ebayOrderSaleKey("sandbox", "binding", { orderId, lineItemId }).orderLineIdentity,
      packedQuantity,
    });
    const held = [line("order", "a", 2), line("order", "b", 0), line("order", "c", 1)];
    expect(ebayShippedLines("order", held)).toEqual([
      { lineItemId: "a", quantity: 2 },
      { lineItemId: "c", quantity: 1 },
    ]);
    for (const other of [
      line("other", "d", 1),
      { lineId: "line-1", packedQuantity: 1 },
      { lineId: "7", packedQuantity: 1 },
    ])
      expect(ebayShippedLines("order", [...held, other])).toEqual([]);
  });
  it("sends the carrier, the plain tracking number, the day it left and what is inside", async () => {
    const transport = ebay(["1Z999"]);
    await tell(transport);
    expect(transport.mock.calls.map(([to, init]) => [String(to), init?.method ?? "GET"])).toEqual([
      [url, "GET"],
      [url, "POST"],
    ]);
    const [, init] = transport.mock.calls[1]!;
    expect(JSON.parse(String(init!.body))).toEqual({
      lineItems: [{ lineItemId: "line-1", quantity: 2 }],
      shippedDate: "2026-12-22T15:00:00.000Z",
      shippingCarrierCode: "USPS",
      trackingNumber: "940011120255",
    });
    const headers = new Headers(init!.headers);
    expect(headers.get("authorization")).toBe("Bearer synthetic-token");
    expect(headers.get("content-type")).toBe("application/json");
    expect(init!.redirect).toBe("error");
  });
  it("sends nothing when eBay already lists it, because an earlier answer was lost", async () => {
    const transport = ebay(["940011120255"]);
    await tell(transport);
    expect(transport).toHaveBeenCalledOnce();
  });
  it.each([
    [400, "refused"],
    [403, "permission-needed"],
    [404, "order-not-found"],
  ])("does not ask again after a %i answer", async (status, reason) => {
    const refusal = () => new Response("private detail", { status });
    await expect(tell(ebay([], refusal))).rejects.toMatchObject({ name: "EbayShipmentRefused", reason });
    await expect(tell(async () => refusal())).rejects.toMatchObject({ name: "EbayShipmentRefused", reason });
  });
  it.each([401, 408, 409, 429, 500, 503])("asks again later after a %i answer", async (status) => {
    const failure = () => new Response("private detail", { status });
    await expect(tell(ebay([], failure))).rejects.toMatchObject({ problem: "unavailable" });
    await expect(tell(async () => failure())).rejects.toMatchObject({ problem: "unavailable" });
  });
  it("asks again later when an answer is lost, and never sends over a list it cannot read", async () => {
    const lost = ebay([], () => {
      throw new TypeError("private detail");
    });
    await expect(tell(lost)).rejects.toMatchObject({ problem: "unavailable", message: "unavailable" });
    for (const list of ["<html>", '{"fulfillments":7}']) {
      const transport = vi.fn<typeof fetch>(async () => new Response(list));
      await expect(tell(transport)).rejects.toMatchObject({ problem: "unreadable" });
      expect(transport).toHaveBeenCalledOnce();
    }
  });
});
