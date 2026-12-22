import { createHash } from "node:crypto";

export type Material = null | boolean | number | string | Material[] | { [key: string]: Material };
export type SetupItem = { [key: string]: Material };
export const policyTypes = ["fulfillment", "payment", "return"] as const;
export type PolicyType = (typeof policyTypes)[number];

export class EbaySetupError extends Error {
  constructor(
    public readonly code:
      | "incomplete"
      | "inventory-changing"
      | "check-timeout"
      | "invalid-selection"
      // Creating the seller's eBay location: the seller did not allow it, eBay cannot use
      // the address, or eBay does not show the location yet.
      | "location-permission"
      | "location-address"
      | "location-unconfirmed"
      | "generation-conflict"
      | "credential-not-current"
      | "read-only"
      | "move-unconfirmed"
      | "adoption-uncertain"
      // The listing census answered in a shape Chase Sets does not read.
      | "legacy-unreadable"
      // The check's reserved listing census calls ran out.
      | "census-deferred",
  ) {
    super(code);
  }
}

type Parser = (value: unknown) => Material;
const invalid = (): never => {
  throw new EbaySetupError("incomplete");
};
const text: Parser = (value) =>
  typeof value === "string" && value.length <= 4096 && !/[\u0000-\u001f]/u.test(value) ? value : invalid();
// Words a seller typed, which may span lines.
const prose: Parser = (value) =>
  typeof value === "string" && value.length <= 4096 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)
    ? value
    : invalid();
const boolean: Parser = (value) => (typeof value === "boolean" ? value : invalid());
const number: Parser = (value) => (typeof value === "number" && Number.isFinite(value) ? value : invalid());
const array =
  (parse: Parser): Parser =>
  (value) =>
    Array.isArray(value) && value.length <= 1000 ? value.map(parse) : invalid();
// eBay describes some accounts with fields Chase Sets does not use. They stay part of the
// material, so a change to one is still a change, but they never hide the seller's setup.
const other =
  (depth: number): Parser =>
  (value) => {
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") return number(value);
    if (typeof value === "string") return prose(value);
    if (depth === 0) return invalid();
    if (Array.isArray(value)) return array(other(depth - 1))(value);
    return Object.fromEntries(Object.entries(value as object).map(([key, item]) => [key, other(depth - 1)(item)]));
  };
const unread = other(8);
function object(fields: Record<string, Parser>, required: readonly string[] = []): (value: unknown) => SetupItem {
  return (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
    if (required.some((key) => !Object.hasOwn(value, key))) return invalid();
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, (Object.hasOwn(fields, key) ? fields[key]! : unread)(item)]),
    );
  };
}
const duration = object({ value: number, unit: text }, ["value", "unit"]);
const money = object({ value: text, currency: text }, ["value", "currency"]);
const category = object({ name: text, default: boolean }, ["name"]);
const returnTerms = {
  returnsAccepted: boolean,
  returnPeriod: duration,
  refundMethod: text,
  returnMethod: text,
  returnShippingCostPayer: text,
};
const policyFields: Record<PolicyType, Record<string, Parser>> = {
  fulfillment: {
    fulfillmentPolicyId: text,
    handlingTime: duration,
    globalShipping: boolean,
    pickupDropOff: boolean,
    freightShipping: boolean,
    shippingOptions: array(
      object({
        optionType: text,
        costType: text,
        shippingDiscountProfileId: text,
        shippingPromotionOffered: boolean,
        shippingServices: array(
          object({
            sortOrder: number,
            shippingCarrierCode: text,
            shippingServiceCode: text,
            shippingCost: money,
            additionalShippingCost: money,
            freeShipping: boolean,
            buyerResponsibleForShipping: boolean,
            buyerResponsibleForPickup: boolean,
          }),
        ),
      }),
    ),
  },
  payment: {
    paymentPolicyId: text,
    immediatePay: boolean,
    paymentMethods: array(
      object({
        paymentMethodType: text,
        recipientAccountReference: object({ referenceId: text, referenceType: text }),
      }),
    ),
  },
  return: { returnPolicyId: text, ...returnTerms, internationalOverride: object(returnTerms) },
};

// Every field of an item is material; the ones Chase Sets reads are also checked.
export function parsePolicyItem(type: PolicyType, value: unknown): SetupItem {
  const result = object(
    { name: text, description: prose, marketplaceId: text, categoryTypes: array(category), ...policyFields[type] },
    ["name", "marketplaceId", `${type}PolicyId`],
  )(value);
  if (result.marketplaceId !== "EBAY_US" || !result.name || !result[`${type}PolicyId`]) return invalid();
  return result;
}
const address = object({
  addressLine1: text,
  addressLine2: text,
  city: text,
  stateOrProvince: text,
  postalCode: text,
  country: text,
});
const interval = object({ open: text, close: text }, ["open", "close"]);
export function parseLocationItem(value: unknown): SetupItem {
  const result = object(
    {
      merchantLocationKey: text,
      name: text,
      merchantLocationStatus: text,
      locationTypes: array(text),
      location: object({ address, geoCoordinates: object({ latitude: number, longitude: number }), locationId: text }),
      locationInstructions: prose,
      locationWebUrl: text,
      phone: text,
      operatingHours: array(object({ dayOfWeekEnum: text, intervals: array(interval) })),
      specialHours: array(object({ date: text, intervals: array(interval) })),
    },
    ["merchantLocationKey", "location", "merchantLocationStatus", "locationTypes"],
  )(value);
  if (!result.merchantLocationKey) return invalid();
  return result;
}

export function canonicalSetupJson(value: Material): string {
  if (Array.isArray(value)) return `[${value.map(canonicalSetupJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalSetupJson(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export function materialFingerprint(item: SetupItem): string {
  return `v1:${createHash("sha256").update(canonicalSetupJson(item), "utf8").digest("hex")}`;
}
