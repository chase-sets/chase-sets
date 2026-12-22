import { createHash, randomBytes } from "node:crypto";
import type { ChannelOAuthTokenSet } from "../../credentials/domain/contracts";

export class EbayConnectionError extends Error {
  constructor(
    public readonly code:
      | "unavailable"
      | "invalid-request"
      | "invalid-state"
      | "invalid-provider-response"
      | "provider-unavailable"
      | "seller-conflict"
      | "stale-authorization",
  ) {
    super(code);
    this.name = "EbayConnectionError";
  }
}
export const createOAuthState = () => randomBytes(32).toString("base64url");
export function hashOAuthState(state: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state) || Buffer.from(state, "base64url").toString("base64url") !== state)
    throw new EbayConnectionError("invalid-state");
  return createHash("sha256").update(state).digest("hex");
}
// Publication also reads the seller's whole active listing census, including
// listings made in Seller Hub or older tools, so Chase Sets never lists a second
// copy of stock that is already live. It reads the seller's orders so an eBay sale
// takes its stock out everywhere, and marks an order shipped with its tracking number.
// A grant without `listingCensus` keeps unlinked stock held, and one without `orders`
// reads no sales, until the seller reconnects.
export function scopesForCapabilities(publication: boolean): readonly string[] {
  return [
    "commerce.identity.readonly",
    "sell.account.readonly",
    "sell.inventory.readonly",
    ...(publication ? ["sell.inventory", "sell.listing.read", "sell.fulfillment"] : []),
  ].map((scope) => `https://api.ebay.com/oauth/api_scope/${scope}`);
}
export const capabilitiesForConsent = (publication: boolean) => [
  "connection",
  "sellerSetup",
  ...(publication ? ["inventoryPublication", "listingCensus", "orders"] : []),
];

export function closed(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  )
    throw new EbayConnectionError("invalid-provider-response");
}
function text(value: unknown, maximum: number): asserts value is string {
  if (
    typeof value !== "string" ||
    !value.length ||
    Buffer.byteLength(value) > maximum ||
    /[\u0000-\u001f\uD800-\uDFFF]/u.test(value)
  )
    throw new EbayConnectionError("invalid-provider-response");
}
// eBay describes the seller in more detail than Chase Sets needs, and in more detail for some
// accounts than others. Only the stable user ID is read; the rest is dropped here, never kept.
export function parseIdentity(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "userId"))
    throw new EbayConnectionError("invalid-provider-response");
  const userId: unknown = Reflect.get(value, "userId");
  text(userId, 1024);
  return userId;
}
export function parseTokenResponse(value: unknown, issuedAt: string): ChannelOAuthTokenSet {
  closed(value, ["access_token", "expires_in", "refresh_token", "refresh_token_expires_in", "token_type"]);
  text(value.access_token, 16384);
  text(value.refresh_token, 16384);
  if (value.token_type !== "User Access Token") throw new EbayConnectionError("invalid-provider-response");
  const expiry = (seconds: unknown) => tokenExpiry(seconds, issuedAt);
  return {
    format: "ChannelOAuthTokenSet/v1",
    accessToken: value.access_token,
    refresh: { kind: "present", token: value.refresh_token, expiresAt: expiry(value.refresh_token_expires_in) },
    accessExpiresAt: expiry(value.expires_in),
    issuedAt,
  };
}
function tokenExpiry(seconds: unknown, issuedAt: string): string {
  if (
    typeof seconds !== "number" ||
    !Number.isSafeInteger(seconds) ||
    seconds < 1 ||
    seconds > 315360000 ||
    !Number.isFinite(Date.parse(issuedAt)) ||
    Date.parse(issuedAt) < 0 ||
    Date.parse(issuedAt) + seconds * 1000 > 253402300799999
  )
    throw new EbayConnectionError("invalid-provider-response");
  return new Date(Date.parse(issuedAt) + seconds * 1000).toISOString();
}

export function parseRefreshResponse(
  value: unknown,
  issuedAt: string,
  retained: ChannelOAuthTokenSet,
): ChannelOAuthTokenSet {
  const replacement = !!value && typeof value === "object" && Object.hasOwn(value, "refresh_token");
  closed(value, [
    "access_token",
    "expires_in",
    "token_type",
    ...(replacement ? ["refresh_token", "refresh_token_expires_in"] : []),
  ]);
  text(value.access_token, 16384);
  if (value.token_type !== "User Access Token") throw new EbayConnectionError("invalid-provider-response");
  if (replacement) text(value.refresh_token, 16384);
  return {
    format: "ChannelOAuthTokenSet/v1",
    accessToken: value.access_token,
    refresh: replacement
      ? {
          kind: "present",
          token: value.refresh_token as string,
          expiresAt: tokenExpiry(value.refresh_token_expires_in, issuedAt),
        }
      : retained.refresh,
    accessExpiresAt: tokenExpiry(value.expires_in, issuedAt),
    issuedAt,
  };
}
