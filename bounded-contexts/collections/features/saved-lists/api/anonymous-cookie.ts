import { parseCookieHeader, isGuestOwnerId } from "@chase-sets/auth-context";
import { createId } from "@chase-sets/primitives/typed-ids";

export const COLLECTIONS_ANONYMOUS_SAVED_LIST_COOKIE_NAME = "chase_sets_anonymous_saved_lists";
const THIRTY_DAYS_SECONDS = 60 * 60 * 24 * 30;

export function readAnonymousSavedListOwnerId(request: Request) {
  const value = parseCookieHeader(request.headers.get("cookie")).get(COLLECTIONS_ANONYMOUS_SAVED_LIST_COOKIE_NAME);
  return isGuestOwnerId(value) ? value : null;
}

export function ensureAnonymousSavedListOwnerId(request: Request) {
  return readAnonymousSavedListOwnerId(request) ?? `anon_${createId("cmd")}`;
}

export function appendAnonymousSavedListCookie(headers: Headers, anonymousOwnerId: string, request?: Request) {
  const secure = request && new URL(request.url).protocol === "https:" ? "; Secure" : "";
  headers.append(
    "Set-Cookie",
    `${COLLECTIONS_ANONYMOUS_SAVED_LIST_COOKIE_NAME}=${encodeURIComponent(anonymousOwnerId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${THIRTY_DAYS_SECONDS}${secure}`,
  );
}
