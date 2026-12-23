import type { ShippingOption } from "@chase-sets/product-measures";
import type { ChannelOrderFulfillmentStatus } from "@chase-sets/event-core/public-event-payloads";
import { assertClosedRecord, assertOpaqueId, assertRfc3339Instant } from "../../connections/domain/validation";
import { canonicalJson } from "../../listing-composition/domain/canonical-json";
import { composeChannelOrderFulfillmentReference } from "./fulfillment-reference";

export const fulfillmentObservationKind = "channel-order-fulfillment-observation/v1";
export const acceptedReadyToShipReferenceLimit = 1000;
export const acceptedReadyToShipInputByteLimit = 262144;
export type AcceptedReadyToShipQuery = Readonly<{
  connectionId: string;
  orderReferences: readonly string[];
}>;

export function assertAcceptedReadyToShipQuery(value: unknown): asserts value is AcceptedReadyToShipQuery {
  try {
    assertClosedRecord(value, ["connectionId", "orderReferences"], "accepted Ready to Ship query");
    assertOpaqueId(value.connectionId, "connectionId");
    if (!Array.isArray(value.orderReferences) || value.orderReferences.length > acceptedReadyToShipReferenceLimit)
      invalid();
    const seen = new Set<string>();
    for (const reference of value.orderReferences) {
      text(reference, 128);
      if (seen.has(reference)) invalid();
      seen.add(reference);
    }
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > acceptedReadyToShipInputByteLimit) invalid();
  } catch {
    invalid();
  }
}

export type CapturedOrderValue = Readonly<{ surface: "list" | "detail"; value: string }>;
export type ChannelOrderShipTo = Readonly<{
  name: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  phone?: string;
}>;
export type ChannelOrderFulfillmentLine = Readonly<{
  productId: string;
  skuId: string;
  providerOrderLineIdentity: string;
  quantity: number;
  unitPriceAmount: string;
}>;
type Identity = Readonly<{
  version: 1;
  providerKey: "tcgplayer";
  externalOrderReference: string;
  providerOrderStatus: CapturedOrderValue;
}>;
export type ChannelOrderFulfillmentObservation = Identity &
  (
    | Readonly<{
        variant: "full";
        orderedAt: string;
        providerShippingType: CapturedOrderValue;
        /** Null when TCGplayer gives no address a label can be made for. */
        shipTo: ChannelOrderShipTo | null;
        lines: readonly ChannelOrderFulfillmentLine[];
        productAmount: string;
        shippingAmount: string;
        currency: Readonly<{ code: "USD"; provenance: "tcgplayer-constant" }>;
      }>
    | Readonly<{ variant: "status-only"; revision: string }>
  );
export class FulfillmentObservationRefusal extends Error {
  constructor(readonly code: "invalid-schema" | "unsupported-shipping-type" | "unsupported-order-status") {
    super(code);
  }
}

/** Stands for a status or shipping type of an order's detail that Chase Sets does not know. */
export const unrecognizedOrderValue = "Unrecognized";

export function translateOrderShippingType(input: CapturedOrderValue): ShippingOption {
  if (input.surface === "list" && input.value === "Standard") return "standard";
  if (input.surface === "list" && input.value === "Expedited") return "expedited";
  // A detail names the days too, such as "Standard (7-10 days)".
  if (input.surface === "detail") return input.value.startsWith("Expedited") ? "expedited" : "standard";
  throw new FulfillmentObservationRefusal("unsupported-shipping-type");
}
/**
 * Whether an order gets its label on TCGplayer: it ships abroad, has no usable address or uses a
 * service not known here. It is picked and packed here all the same.
 */
export function needsChannelLabel(
  order: Pick<Extract<ChannelOrderFulfillmentObservation, { variant: "full" }>, "providerShippingType" | "shipTo">,
): boolean {
  const { surface, value } = order.providerShippingType;
  return order.shipTo?.country !== "US" || (surface === "detail" && !/^(?:Standard|Expedited)\b/.test(value));
}
const shippedStatuses = ["Shipped - In Transit", "Shipped - Delivered", "Completed - Paid"];
/** The statuses of an order with nothing left to pack. */
export const finishedOrderStatuses: readonly string[] = ["Canceled", ...shippedStatuses];
export function translateOrderStatus(input: CapturedOrderValue): ChannelOrderFulfillmentStatus {
  if (input.value === "Canceled") return "cancelled";
  if (input.value === "Ready to Ship" || shippedStatuses.includes(input.value)) return "active";
  if (input.surface === "detail" && ["Processing", unrecognizedOrderValue].includes(input.value)) return "active";
  throw new FulfillmentObservationRefusal("unsupported-order-status");
}
/** Nothing is left to pack for this order. */
export function orderFinished({ value }: CapturedOrderValue): boolean {
  return finishedOrderStatuses.includes(value);
}

export function assertFulfillmentObservation(value: unknown): asserts value is ChannelOrderFulfillmentObservation {
  try {
    assertClosedRecord(
      value,
      [
        "version",
        "variant",
        "providerKey",
        "externalOrderReference",
        "providerOrderStatus",
        "revision",
        "orderedAt",
        "providerShippingType",
        "shipTo",
        "lines",
        "productAmount",
        "shippingAmount",
        "currency",
      ],
      "observation",
    );
    const common = ["version", "variant", "providerKey", "externalOrderReference", "providerOrderStatus"];
    if (value.version !== 1 || value.providerKey !== "tcgplayer") invalid();
    text(value.externalOrderReference, 128);
    captured(value.providerOrderStatus);
    translateOrderStatus(value.providerOrderStatus);
    if (value.variant === "status-only") {
      assertClosedRecord(value, [...common, "revision"], "status observation");
      text(value.revision, 512);
      return;
    }
    assertClosedRecord(
      value,
      [
        ...common,
        "orderedAt",
        "providerShippingType",
        "shipTo",
        "lines",
        "productAmount",
        "shippingAmount",
        "currency",
      ],
      "full observation",
    );
    if (value.variant !== "full") invalid();
    assertRfc3339Instant(value.orderedAt);
    const [date, time] = value.orderedAt.split("T");
    const [year, month, day] = date!.split("-").map(Number);
    const days = new Date(Date.UTC(year!, month!, 0)).getUTCDate();
    if (month! < 1 || month! > 12 || day! < 1 || day! > days || Number(time!.slice(0, 2)) > 23) invalid();
    captured(value.providerShippingType);
    translateOrderShippingType(value.providerShippingType);
    assertClosedRecord(value.currency, ["code", "provenance"], "currency");
    if (value.currency.code !== "USD" || value.currency.provenance !== "tcgplayer-constant") invalid();
    amount(value.productAmount);
    amount(value.shippingAmount);
    if (value.shipTo !== null) assertShipTo(value.shipTo);
    if (!Array.isArray(value.lines) || value.lines.length < 1 || value.lines.length > 500) invalid();
    const identities = new Set<string>();
    for (const line of value.lines) {
      assertClosedRecord(
        line,
        ["productId", "skuId", "providerOrderLineIdentity", "quantity", "unitPriceAmount"],
        "line",
      );
      for (const key of ["productId", "skuId"])
        if (typeof line[key] !== "string" || !/^[1-9]\d{0,19}$/.test(line[key])) invalid();
      text(line.providerOrderLineIdentity, 1024);
      if (identities.has(line.providerOrderLineIdentity)) invalid();
      identities.add(line.providerOrderLineIdentity);
      if (!Number.isSafeInteger(line.quantity) || Number(line.quantity) < 1 || Number(line.quantity) > 1000000)
        invalid();
      amount(line.unitPriceAmount);
    }
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 262144) invalid();
  } catch (error) {
    if (error instanceof FulfillmentObservationRefusal) throw error;
    invalid();
  }
}
export function assertShipTo(value: unknown): asserts value is ChannelOrderShipTo {
  assertClosedRecord(value, ["name", "line1", "line2", "city", "state", "postalCode", "country", "phone"], "ship-to");
  for (const key of ["name", "line1", "city", "state", "postalCode", "country"]) text(value[key], 256);
  for (const key of ["line2", "phone"]) if (Object.hasOwn(value, key)) text(value[key], 256);
  if (!/^[A-Z]{2}$/.test(String(value.country))) invalid();
}
export async function fulfillmentObservationDigest(observation: ChannelOrderFulfillmentObservation) {
  const bytes = new TextEncoder().encode(canonicalJson(observation));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
export async function composeChannelOrderFulfillmentInbound(observation: ChannelOrderFulfillmentObservation) {
  assertFulfillmentObservation(observation);
  const record = structuredClone(observation);
  const digest = await fulfillmentObservationDigest(record);
  return {
    inboundKind: fulfillmentObservationKind as typeof fulfillmentObservationKind,
    externalReference: await composeChannelOrderFulfillmentReference(record.externalOrderReference, digest),
    payload: { version: 1 as const, records: [record] },
  };
}
function captured(value: unknown): asserts value is CapturedOrderValue {
  assertClosedRecord(value, ["surface", "value"], "captured value");
  if (value.surface !== "list" && value.surface !== "detail") invalid();
  text(value.value, 128);
}
function text(value: unknown, max: number): asserts value is string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    invalid();
}
function amount(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,9})\.\d{2}$/.test(value)) invalid();
}
function invalid(): never {
  throw new FulfillmentObservationRefusal("invalid-schema");
}
