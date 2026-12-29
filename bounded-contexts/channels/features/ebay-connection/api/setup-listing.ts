import { ebayHosts, type EbayGrant } from "../domain/configuration";
import {
  parseLocationItem,
  parsePolicyItem,
  policyTypes,
  type PolicyType,
  type SetupItem,
} from "../domain/setup-material";
import { EbayConnectionError } from "../domain/oauth";
import { readEbayProviderJson } from "./provider";
import { EbayAnswerRefused, errorNumbers } from "./provider-answers";

export type SetupList =
  | Readonly<{ status: "complete"; items: readonly SetupItem[] }>
  | Readonly<{ status: "incomplete"; items: readonly [] }>;
export type SetupLists = Readonly<Record<PolicyType | "locations", SetupList>>;
export type SetupRead = (url: string, accessToken: string, signal: AbortSignal) => Promise<unknown>;
const locationPath = "/sell/inventory/v1/location";
const locationPageSize = 100;
export function selectedLocationUrl(environment: EbayGrant["environment"], key: string): string {
  if (key === "." || key === "..") throw new Error("incomplete");
  return `${ebayHosts(environment).api}${locationPath}/${encodeURIComponent(key)}`;
}
/** One chosen policy by its ID, which tells a deleted policy from a list that left it out. */
export function selectedPolicyUrl(environment: EbayGrant["environment"], type: PolicyType, id: string): string {
  if (id === "." || id === "..") throw new Error("incomplete");
  return `${ebayHosts(environment).api}/sell/account/v1/${type}_policy/${encodeURIComponent(id)}`;
}
const policyItemPath = new RegExp(`^/sell/account/v1/(?:${policyTypes.join("|")})_policy/.`, "u");
/** eBay said in its own words that the one policy or location asked for does not exist. */
export class EbaySelectedItemAbsent extends Error {}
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
  const { pathname } = new URL(url);
  // eBay documents its "not found" error for a policy under status 400, and names 404 without an error.
  const onePolicy = policyItemPath.test(pathname) && (response.status === 400 || response.status === 404);
  if (onePolicy || (response.status === 404 && pathname.startsWith(`${locationPath}/`))) {
    const document = record(await readEbayProviderJson(response, 65536, true));
    if (Array.isArray(document.errors) && document.errors.length === 1) {
      const item = record(document.errors[0]);
      if (item.errorId === 25805 && item.domain === "API_INVENTORY" && item.category === "REQUEST")
        throw new EbaySelectedItemAbsent();
      if (onePolicy && item.errorId === 20404 && item.domain === "API_ACCOUNT" && item.category === "REQUEST")
        throw new EbaySelectedItemAbsent();
    }
    throw new Error("incomplete");
  }
  if (!response.ok) {
    const answer = await readEbayProviderJson(response, 65536, true).catch(() => null);
    throw new EbayAnswerRefused("provider-unavailable", response.status, errorNumbers(answer));
  }
  return readEbayProviderJson(response, 1048576);
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("incomplete");
  return value as Record<string, unknown>;
}
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("incomplete");
  return value;
}
// eBay leaves an empty list out of its answer instead of sending [].
function rows(page: Record<string, unknown>, key: string): unknown[] {
  const value = page[key] === undefined && page.total === 0 ? [] : page[key];
  if (!Array.isArray(value)) throw new Error("incomplete");
  return value;
}
// For a seller without locations eBay sends only {"locations":[]}, with no count. Any field beyond
// the page's own address could mean something else, so it is not taken as none.
function statesNone(page: Record<string, unknown>): boolean {
  return (
    Array.isArray(page.locations) &&
    page.locations.length === 0 &&
    Object.keys(page).every((key) => ["locations", "href", "limit", "offset"].includes(key)) &&
    (page.limit === undefined || page.limit === locationPageSize) &&
    (page.offset === undefined || page.offset === 0)
  );
}
// Names the fields of eBay's answer but never their values, which describe the seller.
function warnUnread(list: PolicyType | "locations", reason: string, page?: Record<string, unknown>) {
  const fields = page && Object.keys(page).sort().slice(0, 20);
  console.warn("[channels] an eBay setup list could not be read", {
    list,
    reason,
    ...(fields ? { fields: fields.map((field) => field.slice(0, 40)) } : {}),
  });
}
function unreadReason(error: unknown, page: Record<string, unknown> | undefined): string {
  if (page) return "unexpected-answer";
  if (error instanceof EbaySetupAuthenticationDenied) return "authentication-denied";
  return error instanceof EbayConnectionError ? error.code : "request-failed";
}

export async function readSetupLists(
  { environment, accessToken }: EbayGrant,
  read: SetupRead = readEbaySetupJson,
  signal: AbortSignal = AbortSignal.timeout(20000),
  locationPageLimit = 50,
): Promise<SetupLists> {
  const incomplete = { status: "incomplete", items: [] } as const;
  const { api } = ebayHosts(environment);
  async function policy(type: PolicyType): Promise<SetupList> {
    let page: Record<string, unknown> | undefined;
    try {
      page = record(await read(`${api}/sell/account/v1/${type}_policy?marketplace_id=EBAY_US`, accessToken, signal));
      const values = rows(page, `${type}Policies`);
      if (values.length > 1000 || count(page.total) !== values.length) throw new Error();
      const items = values.map((item) => parsePolicyItem(type, item));
      if (new Set(items.map((item) => item[`${type}PolicyId`])).size !== items.length) throw new Error();
      return { status: "complete", items };
    } catch (error) {
      warnUnread(type, unreadReason(error, page), page);
      return incomplete;
    }
  }
  async function locations(): Promise<SetupList> {
    let page: Record<string, unknown> | undefined;
    try {
      const items: SetupItem[] = [];
      let total: number | undefined;
      const keys = new Set();
      for (let pages = 0; pages < locationPageLimit; pages++) {
        const offset = items.length;
        page = undefined;
        // Only addresses built here are requested, never a link eBay supplies.
        page = record(
          await read(`${api}${locationPath}?offset=${offset}&limit=${locationPageSize}`, accessToken, signal),
        );
        if (offset === 0 && statesNone(page)) return { status: "complete", items: [] };
        const values = rows(page, "locations");
        if (
          (page.offset === undefined ? 0 : count(page.offset)) !== offset ||
          (page.limit !== undefined && page.limit !== locationPageSize) ||
          values.length > locationPageSize
        )
          throw new Error();
        const observedTotal = count(page.total);
        if (total !== undefined && total !== observedTotal) throw new Error();
        total = observedTotal;
        for (const value of values) {
          const item = parseLocationItem(value);
          if (keys.has(item.merchantLocationKey)) throw new Error();
          keys.add(item.merchantLocationKey);
          items.push(item);
        }
        // The count and eBay's own "next" link must agree on whether this is the last page.
        if (items.length > total || (items.length === total) !== (page.next === undefined)) throw new Error();
        if (items.length === total) return { status: "complete", items };
        if (values.length !== locationPageSize) throw new Error();
      }
      warnUnread("locations", "too-many-pages");
      return incomplete;
    } catch (error) {
      warnUnread("locations", unreadReason(error, page), page);
      return incomplete;
    }
  }
  // Sequential reads keep provider load bounded and share a single deadline.
  const policies = {} as Record<PolicyType, SetupList>;
  for (const type of policyTypes) policies[type] = await policy(type);
  return { ...policies, locations: await locations() };
}
