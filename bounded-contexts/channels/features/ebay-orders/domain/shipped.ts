import { ebayLineItemOf, EbayOrderReadError, record } from "./orders";

export const ebayCarriers = ["USPS", "UPS", "FedEx"] as const;
export type EbayCarrier = (typeof ebayCarriers)[number];

/** A package the seller shipped, as eBay hears about it for one order. */
export type EbayShipment = Readonly<{
  orderId: string;
  carrier: EbayCarrier;
  trackingNumber: string;
  shippedAt: Date;
  lines: readonly Readonly<{ lineItemId: string; quantity: number }>[];
}>;

/** What a package held of one order, as eBay names its lines. Empty when any of it cannot be named. */
export function ebayShippedLines(
  orderId: string,
  packed: readonly Readonly<{ lineId: string; packedQuantity: number }>[],
): EbayShipment["lines"] {
  const lines = packed
    .filter((line) => line.packedQuantity > 0)
    .map((line) => ({ lineItemId: ebayLineItemOf(orderId, line.lineId), quantity: line.packedQuantity }));
  return lines.every((line): line is EbayShipment["lines"][number] => line.lineItemId !== null) ? lines : [];
}

/** Why eBay will not take a shipment, however often it is sent as it is. */
export type EbayShipmentRefusal =
  | "not-connected"
  | "permission-needed"
  | "order-not-found"
  | "refused"
  /** eBay could not be reached for days. */
  | "unavailable";
export class EbayShipmentRefused extends Error {
  constructor(readonly reason: EbayShipmentRefusal) {
    super(reason);
    this.name = "EbayShipmentRefused";
  }
}

/** How long to keep trying while eBay cannot be reached, before its seller is told. */
export const ebayShipmentPatienceMs = 3 * 24 * 60 * 60_000;

/** eBay takes letters and digits only. */
const plain = (trackingNumber: string) => trackingNumber.replace(/[^a-z0-9]/giu, "").toUpperCase();

export const ebayShipmentBody = ({ carrier, trackingNumber, shippedAt, lines }: EbayShipment) => ({
  lineItems: lines,
  shippedDate: shippedAt.toISOString(),
  shippingCarrierCode: carrier,
  trackingNumber: plain(trackingNumber),
});

/** Whether eBay already lists this tracking number among an order's shipments. */
export function ebayListsShipment(value: unknown, trackingNumber: string): boolean {
  const { fulfillments = [] } = record(value);
  if (!Array.isArray(fulfillments)) throw new EbayOrderReadError("unreadable");
  return fulfillments.some((fulfillment) => {
    const { shipmentTrackingNumber } = record(fulfillment);
    return typeof shipmentTrackingNumber === "string" && plain(shipmentTrackingNumber) === plain(trackingNumber);
  });
}
