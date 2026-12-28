import type {
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentStatus,
} from "@chase-sets/event-core/public-event-payloads";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { ShippingOption } from "@chase-sets/product-measures";
import {
  parseEbayOrders,
  record,
  type EbayOrderLine,
  type EbayOrderLineDetail,
  type EbayOrderLineState,
} from "./orders";

/**
 * Where an eBay order stands for the seller.
 * `ready`: pick and pack it. `waiting`: nothing to do yet. `cancel-requested`: answer the buyer on
 * eBay. `check-sale`: its sale still needs the seller. `on-ebay`: Chase Sets cannot prepare all of
 * it, so it is finished on eBay. `closed`: shipped, cancelled or refunded.
 */
export type EbayOrderReadiness = "ready" | "waiting" | "cancel-requested" | "check-sale" | "on-ebay" | "closed";

/** An order eBay lists as not fully shipped, without anything about the buyer. */
export type EbayOpenOrder = Readonly<{
  orderId: string;
  orderedAt: string;
  status: ChannelOrderFulfillmentStatus;
  /** What eBay alone says about it. */
  standing: Exclude<EbayOrderReadiness, "check-sale" | "closed">;
  shippingOption: ShippingOption;
  /** `channel` when the postage the buyer was promised is only sold by eBay. */
  label: "tracked" | "channel";
  lines: readonly EbayOrderLine[];
  shippingAmount: string;
}>;

const part = (value: unknown): Record<string, unknown> => (value === undefined || value === null ? {} : record(value));

function usdCents(value: unknown): bigint {
  const { currency, value: amount } = part(value);
  return (currency === "USD" && typeof amount === "string" && tryMoneyToCents(amount.replace(/^-/u, ""))) || 0n;
}

function statusOf(order: Record<string, unknown>): ChannelOrderFulfillmentStatus {
  if (part(order.cancelStatus).cancelState === "CANCELED") return "cancelled";
  return order.orderPaymentStatus === "FULLY_REFUNDED" ? "refunded" : "active";
}

function standingOf(order: Record<string, unknown>, instructions: readonly unknown[]): EbayOpenOrder["standing"] {
  if (part(order.cancelStatus).cancelState === "IN_PROGRESS") return "cancel-requested";
  if (order.orderPaymentStatus !== "PAID" && order.orderPaymentStatus !== "PARTIALLY_REFUNDED") return "waiting";
  // Pickup, digital delivery, several destinations, or a shipment the seller already began there.
  return order.orderFulfillmentStatus === "NOT_STARTED" &&
    instructions.length === 1 &&
    part(instructions[0]).fulfillmentInstructionsType === "SHIP_TO"
    ? "ready"
    : "on-ebay";
}

/** eBay names a shipping service by a code such as `USPSPriority` or `US_eBayStandardEnvelope`. */
function serviceOf(code: string): Readonly<{ shippingOption: ShippingOption; onlyOnEbay: boolean }> {
  return {
    shippingOption: /priority|express|expedited|(?:2|2nd|3|3rd)day/iu.test(code) ? "expedited" : "standard",
    onlyOnEbay: /standardenvelope|overnight|nextday|expressmail|mailexpress/iu.test(code),
  };
}

export const parseEbayOpenOrders = (value: unknown) =>
  parseEbayOrders(value, (order, lines, orderId, orderedAt): EbayOpenOrder => {
    const instructions = Array.isArray(order.fulfillmentStartInstructions) ? order.fulfillmentStartInstructions : [];
    const instruction = part(instructions[0]);
    const step = part(instruction.shippingStep);
    const service = serviceOf(typeof step.shippingServiceCode === "string" ? step.shippingServiceCode : "");
    // eBay's own programs send the package through eBay first and need the label eBay makes for it.
    const program = instruction.ebaySupportedFulfillment === true || Object.values(part(order.program)).some(Boolean);
    const abroad = part(part(step.shipTo).contactAddress).countryCode !== "US";
    const { deliveryCost, deliveryDiscount } = part(order.pricingSummary);
    const shipping = usdCents(deliveryCost) - usdCents(deliveryDiscount);
    return {
      orderId,
      orderedAt,
      status: statusOf(order),
      standing: standingOf(order, instructions),
      shippingOption: service.shippingOption,
      label: program || abroad || service.onlyOnEbay ? "channel" : "tracked",
      lines,
      shippingAmount: centsToMoneyAmount(shipping > 0n ? shipping : 0n),
    };
  });

export type EbayShipTo = NonNullable<ChannelOrderFulfillmentAcceptedPayload["shipTo"]>;

const words = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Where each order ships, without phone or email. Null unless eBay waits for all of it, to one full address. */
export const parseEbayShipTo = (value: unknown) =>
  parseEbayOrders(value, (order, _lines, orderId): Readonly<{ orderId: string; shipTo: EbayShipTo | null }> => {
    const instructions = Array.isArray(order.fulfillmentStartInstructions) ? order.fulfillmentStartInstructions : [];
    if (statusOf(order) !== "active" || standingOf(order, instructions) !== "ready") return { orderId, shipTo: null };
    const contact = part(part(part(instructions[0]).shippingStep).shipTo);
    const address = part(contact.contactAddress);
    const line2 = words(address.addressLine2);
    const shipTo = {
      name: words(contact.fullName) || words(contact.companyName),
      line1: words(address.addressLine1),
      ...(line2 ? { line2 } : {}),
      city: words(address.city),
      state: words(address.stateOrProvince),
      postalCode: words(address.postalCode),
      country: words(address.countryCode),
    };
    return { orderId, shipTo: Object.values(shipTo).every(Boolean) ? shipTo : null };
  });

/** What Chase Sets knows about one line of the order: the sale it recorded, or tried to. */
export type EbayLineSale = Readonly<{
  lineItemId: string;
  state: EbayOrderLineState;
  detail: EbayOrderLineDetail | null;
  quantity: number | null;
  cancelled: boolean;
  checked: boolean;
  /** Inventory kept the sale, so its stock and place are known. */
  committed: boolean;
}>;

function lineReadiness(line: EbayOrderLine, sale: EbayLineSale | undefined): EbayOrderReadiness {
  if (!sale) return "on-ebay";
  if (sale.state === "pending" || sale.state === "recording") return sale.checked ? "on-ebay" : "waiting";
  const agrees =
    sale.state === "recorded" && !sale.cancelled && !sale.detail && !line.refunded && sale.quantity === line.quantity;
  if (agrees && sale.committed) return "ready";
  // The seller dealt with this line themselves, so Chase Sets has nothing to pick for it.
  return agrees || sale.checked ? "on-ebay" : "check-sale";
}

export function ebayOrderReadiness(order: EbayOpenOrder, sales: readonly EbayLineSale[]): EbayOrderReadiness {
  if (order.status !== "active") return "closed";
  if (order.standing !== "ready") return order.standing;
  const found = order.lines.map((line) =>
    lineReadiness(
      line,
      sales.find((sale) => sale.lineItemId === line.lineItemId),
    ),
  );
  return (["on-ebay", "check-sale", "waiting"] as const).find((state) => found.includes(state)) ?? "ready";
}
