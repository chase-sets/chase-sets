import type { Side } from "./databases";

export type Told = Readonly<{ status?: number; body?: unknown; after?: number }>;
type Item = Readonly<Record<string, unknown>>;
const policyTypes = ["fulfillment", "payment", "return"] as const;
export type PolicyType = (typeof policyTypes)[number];

const terms = {
  returnsAccepted: true,
  returnPeriod: { value: 30, unit: "DAY" },
  refundMethod: "MONEY_BACK",
  returnShippingCostPayer: "BUYER",
};
const own: Readonly<Record<PolicyType, Item>> = {
  fulfillment: {
    handlingTime: { value: 1, unit: "DAY" },
    globalShipping: false,
    shippingOptions: [
      {
        optionType: "DOMESTIC",
        costType: "FLAT_RATE",
        shippingServices: [
          { sortOrder: 1, shippingServiceCode: "USPSFirstClass", shippingCost: { value: "1.50", currency: "USD" } },
        ],
      },
    ],
  },
  payment: { immediatePay: true, paymentMethods: [] },
  return: { ...terms, internationalOverride: terms },
};
/** One of a seller's business policies, as eBay lists it. */
export const policy = (type: PolicyType, n: number | string, more: Item = {}): Item => ({
  [`${type}PolicyId`]: `${type}-${n}`,
  name: `parity-policy ${type} ${n} \u00e9 \ud83d\ude00`,
  description: "first line\n\tsecond \u2028 line",
  marketplaceId: "EBAY_US",
  categoryTypes: [{ name: "ALL_EXCLUDING_MOTORS_VEHICLES", default: true }],
  ...own[type],
  "a member nobody here knows": { b: [1, null, { a: 0.5 }], a: 1e21 },
  ...more,
});
/** One of their locations. */
export const location = (key: string, more: Item = {}): Item => ({
  merchantLocationKey: key,
  name: `parity-policy place ${key}`,
  merchantLocationStatus: "ENABLED",
  locationTypes: ["WAREHOUSE"],
  location: { address: { postalCode: "78701", country: "US" }, geoCoordinates: { latitude: 30.25, longitude: -97.75 } },
  operatingHours: [{ dayOfWeekEnum: "MONDAY", intervals: [{ open: "09:00:00", close: "17:00:00" }] }],
  ...more,
});
export const policiesOf = (type: PolicyType, items: readonly Item[] = [policy(type, 1), policy(type, 2)]) => ({
  href: "https://api.sandbox.ebay.com/more",
  total: items.length,
  [`${type}Policies`]: items,
});
/** What a page says of these, of which it has those from `offset` on. */
export const pageOf = (items: readonly Item[], offset: number) => ({
  href: "https://api.sandbox.ebay.com/more",
  limit: 100,
  offset,
  total: items.length,
  locations: items.slice(offset, offset + 100),
  ...(offset + 100 < items.length && { next: "https://somewhere.example/more" }),
});

/** What eBay has of a seller and does for them, for each side by itself. */
export type Shelf = Readonly<{
  policies?: Readonly<Partial<Record<PolicyType, Told>>>;
  locations?: readonly Item[];
  /** What is answered in place of a page of locations. */
  page?: (offset: number) => Told | undefined;
  /** What a location comes to that is asked for. Without `keeps` it is there afterwards. */
  makes?: Told & Readonly<{ keeps?: false; as?: string }>;
  /** What happens before eBay answers somebody who asks for a location. */
  during?: (side: Side, path: string) => Promise<unknown>;
}>;
const usual = ["warehouse-1", "warehouse-3", "warehouse-4"].map((key) => location(key));

let shelf: Shelf = {};
let there: Record<Side, readonly Item[]> = { typescript: usual, native: usual };
let asked: Record<Side, string[]> = { typescript: [], native: [] };

/** Has both sides find this at eBay from now on, or what is usual. */
export function stock(next: Shelf = {}) {
  shelf = next;
  const { locations = usual } = next;
  there = { typescript: locations, native: locations };
  asked = { typescript: [], native: [] };
}
/** What each side has asked for since. */
export const askedOf = (side: Side): readonly string[] => asked[side];

const listed = /^\/sell\/account\/v1\/(fulfillment|payment|return)_policy\?marketplace_id=EBAY_US$/u;
const paged = /^\/sell\/inventory\/v1\/location\?offset=(\d+)&limit=100$/u;
const placed = /^\/sell\/inventory\/v1\/location\/(cs-[0-9a-f]{32})(\/enable)?$/u;

/** What eBay answers a seller's request, or nothing for what is none. `headers` is what is to be compared of them. */
export async function shelved(
  side: Side,
  method: string,
  path: string,
  headers: string,
  body: string,
): Promise<Told | undefined> {
  if (!path.startsWith("/sell/")) return undefined;
  asked[side].push([method, path, headers, body].join(" "));
  const type = listed.exec(path)?.[1] as PolicyType | undefined;
  if (type && method === "GET") {
    const text = JSON.stringify(policiesOf(type));
    // The same number, written in another way.
    return shelf.policies?.[type] ?? { body: text.replace('"sortOrder":1,', '"sortOrder":1.0e0,') };
  }
  const offset = paged.exec(path)?.[1];
  if (offset !== undefined && method === "GET")
    return shelf.page?.(Number(offset)) ?? { body: pageOf(there[side], Number(offset)) };
  const [, key, enables] = placed.exec(path) ?? [];
  if (!key || method !== "POST") return { status: 404, body: {} };
  await shelf.during?.(side, path);
  const { keeps = true, as = "ENABLED", ...told } = shelf.makes ?? {};
  const { status = 204 } = told;
  if (keeps && status < 300) {
    const made = enables ? there[side].find((one) => one.merchantLocationKey === key)! : (JSON.parse(body) as Item);
    const others = there[side].filter((one) => one.merchantLocationKey !== key);
    there = { ...there, [side]: [...others, { ...made, merchantLocationKey: key, merchantLocationStatus: as }] };
  }
  return { ...told, status };
}
