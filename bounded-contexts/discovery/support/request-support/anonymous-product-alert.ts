import { parseCookieHeader, isGuestOwnerId } from "@chase-sets/auth-context";
import { serializeCookie } from "@chase-sets/http/cookies";
import { createId } from "@chase-sets/primitives/typed-ids";

export const DISCOVERY_ANONYMOUS_PRODUCT_ALERT_COOKIE_NAME = "chase_sets_anonymous_product_alerts";
const THIRTY_DAYS_SECONDS = 60 * 60 * 24 * 30;

export function readAnonymousProductAlertOwnerId(request: Request) {
  const value =
    parseCookieHeader(request.headers.get("cookie")).get(DISCOVERY_ANONYMOUS_PRODUCT_ALERT_COOKIE_NAME) ?? null;
  return isGuestOwnerId(value) ? value : null;
}

export function ensureAnonymousProductAlertOwnerId(request: Request) {
  return readAnonymousProductAlertOwnerId(request) ?? `anon_${createId("cmd")}`;
}

export function appendAnonymousProductAlertCookie(headers: Headers, anonymousOwnerId: string, request?: Request) {
  headers.append(
    "Set-Cookie",
    serializeCookie(DISCOVERY_ANONYMOUS_PRODUCT_ALERT_COOKIE_NAME, anonymousOwnerId, {
      maxAgeSeconds: THIRTY_DAYS_SECONDS,
      request,
    }),
  );
}
