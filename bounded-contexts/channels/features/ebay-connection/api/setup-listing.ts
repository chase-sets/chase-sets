import {
  parseLocationItem,
  parsePolicyItem,
  policyTypes,
  type PolicyType,
  type SetupItem,
} from "../domain/setup-material";
import { readEbayProviderJson } from "./provider";

export type SetupList =
  | Readonly<{ status: "complete"; items: readonly SetupItem[] }>
  | Readonly<{ status: "incomplete"; items: readonly [] }>;
export type SetupLists = Readonly<Record<PolicyType | "locations", SetupList>>;
export type SetupRead = (url: string, accessToken: string, signal: AbortSignal) => Promise<unknown>;
const origin = "https://api.sandbox.ebay.com";
const locationPath = "/sell/inventory/v1/location";
export function selectedLocationUrl(key: string): string {
  if (key === "." || key === "..") throw new Error("incomplete");
  return `${origin}${locationPath}/${encodeURIComponent(key)}`;
}
export class EbaySelectedLocationAbsent extends Error {}
export class EbaySetupAuthenticationDenied extends Error {}

export async function readEbaySetupJson(
  url: string,
  accessToken: string,
  signal: AbortSignal,
  beforeSend?: () => void,
): Promise<unknown> {
  const init: RequestInit = {
    signal,
    redirect: "error",
    cache: "no-store",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "Accept-Language": "en-US",
      "Content-Language": "en-US",
    },
  };
  beforeSend?.();
  const response = await fetch(url, init);
  if (response.status === 401) throw new EbaySetupAuthenticationDenied();
  if (response.status === 404 && url.startsWith(`${origin}${locationPath}/`)) {
    const document = record(await readEbayProviderJson(response, 65536, true), ["errors"]);
    if (Array.isArray(document.errors) && document.errors.length === 1) {
      const item = record(document.errors[0], ["errorId", "domain", "category", "message", "parameters"]);
      if (item.errorId === 25805 && item.domain === "API_INVENTORY" && item.category === "REQUEST")
        throw new EbaySelectedLocationAbsent();
    }
    throw new Error("incomplete");
  }
  return readEbayProviderJson(response, 1048576);
}
function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new Error("incomplete");
  return value as Record<string, unknown>;
}
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("incomplete");
  return value;
}
function locationUrl(value: unknown, offset: number, limit: number) {
  if (typeof value !== "string") throw new Error("incomplete");
  const url = new URL(value);
  if (
    url.origin !== origin ||
    url.pathname !== locationPath ||
    url.username ||
    url.password ||
    url.hash ||
    [...url.searchParams.keys()].some((key) => !["offset", "limit"].includes(key)) ||
    url.searchParams.getAll("offset").length !== 1 ||
    url.searchParams.getAll("limit").length !== 1 ||
    url.searchParams.get("offset") !== String(offset) ||
    url.searchParams.get("limit") !== String(limit)
  )
    throw new Error("incomplete");
  return url.toString();
}

export async function readSetupLists(
  accessToken: string,
  read: SetupRead = readEbaySetupJson,
  signal: AbortSignal = AbortSignal.timeout(20000),
  locationPageLimit = 50,
): Promise<SetupLists> {
  const incomplete = { status: "incomplete", items: [] } as const;
  async function policy(type: PolicyType): Promise<SetupList> {
    try {
      const key = `${type}Policies`;
      const page = record(
        await read(`${origin}/sell/account/v1/${type}_policy?marketplace_id=EBAY_US`, accessToken, signal),
        [key, "total"],
      );
      if (!Array.isArray(page[key]) || page[key].length > 1000 || count(page.total) !== page[key].length)
        throw new Error();
      const items = page[key].map((item) => parsePolicyItem(type, item));
      if (new Set(items.map((item) => item[`${type}PolicyId`])).size !== items.length) throw new Error();
      return { status: "complete", items };
    } catch {
      return incomplete;
    }
  }
  async function locations(): Promise<SetupList> {
    try {
      const items: SetupItem[] = [];
      let url = `${origin}${locationPath}?offset=0&limit=100`;
      let total: number | undefined;
      const keys = new Set();
      for (let pages = 0; pages < locationPageLimit; pages++) {
        const page = record(await read(url, accessToken, signal), [
          "locations",
          "total",
          "href",
          "limit",
          "offset",
          "next",
          "prev",
        ]);
        const offset = page.offset === undefined ? 0 : count(page.offset);
        const limit = count(page.limit);
        if (
          !Array.isArray(page.locations) ||
          limit < 1 ||
          limit > 100 ||
          offset !== items.length ||
          page.locations.length > limit
        )
          throw new Error();
        locationUrl(url, offset, limit);
        if (page.href !== undefined) locationUrl(page.href, offset, limit);
        if (page.prev !== undefined) locationUrl(page.prev, Math.max(0, offset - limit), limit);
        const observedTotal = count(page.total);
        if (total !== undefined && total !== observedTotal) throw new Error();
        total = observedTotal;
        for (const value of page.locations) {
          const item = parseLocationItem(value);
          if (keys.has(item.merchantLocationKey)) throw new Error();
          keys.add(item.merchantLocationKey);
          items.push(item);
        }
        if (items.length > total) throw new Error();
        if (page.next === undefined) {
          if (items.length !== total) throw new Error();
          return { status: "complete", items };
        }
        if (page.locations.length !== limit || items.length >= total) throw new Error();
        url = locationUrl(page.next, offset + limit, limit);
      }
      return incomplete;
    } catch {
      return incomplete;
    }
  }
  // Sequential reads keep provider load bounded and share a single deadline.
  const policies = {} as Record<PolicyType, SetupList>;
  for (const type of policyTypes) policies[type] = await policy(type);
  return { ...policies, locations: await locations() };
}
