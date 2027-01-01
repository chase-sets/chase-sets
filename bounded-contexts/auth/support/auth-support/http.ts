import { AUTH_GUEST_CHECKOUT_COOKIE_NAME, parseCookieHeader } from "@chase-sets/auth-context";
import { serializeCookie } from "@chase-sets/http/cookies";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import {
  AUTH_ACCOUNT_SELECTION_COOKIE_NAME,
  AUTH_REGISTRATION_CONSENT_COOKIE_NAME,
  AUTH_SESSION_COOKIE_NAME,
} from "../request-support/cookies";

const DOCUMENT_REDIRECT_HEADER = "X-Remix-Reload-Document";

export function readCookie(request: Request, name: string) {
  return parseCookieHeader(request.headers.get("cookie")).get(name) ?? null;
}

/** The answer to the terms the registration page kept for this way of signing up; none when there is no readable one. */
export function readRegistrationConsentCookie(request: Request, provider: string, state: string): unknown {
  const kept = readCookie(request, AUTH_REGISTRATION_CONSENT_COOKIE_NAME);
  if (!kept) return null;
  try {
    const answer = JSON.parse(kept) as Readonly<{ for?: unknown; attempt?: unknown; submission?: unknown }> | null;
    return state && answer?.for === provider && answer.attempt === state ? (answer.submission ?? null) : null;
  } catch {
    return null;
  }
}

export function createRedirectResponse(location: string, headers?: HeadersInit) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Location", location);
  responseHeaders.set(DOCUMENT_REDIRECT_HEADER, "true");
  return new Response(null, { status: 302, headers: responseHeaders });
}

function appendCookie(
  headers: Headers,
  name: string,
  value: string,
  { request, maxAgeSeconds }: Readonly<{ request?: Request; maxAgeSeconds: number }>,
) {
  headers.append(
    "Set-Cookie",
    serializeCookie(name, value, { origin: request && resolvePublicRequestOrigin(request), maxAgeSeconds }),
  );
}

/**
 * Cookie Max-Age is derived from the server-issued `expiresAt` rather than a
 * locally imported TTL constant, so the browser-facing cookie always tracks
 * whatever lifetime platform-api actually resolved (env-configurable)
 * instead of drifting from a second hardcoded copy.
 */
function maxAgeSecondsFromExpiry(expiresAt: string, now = Date.now()) {
  return Math.max(Math.ceil((Date.parse(expiresAt) - now) / 1000), 0);
}

export function appendSessionCookie(headers: Headers, sessionToken: string, expiresAt: string, request?: Request) {
  appendCookie(headers, AUTH_SESSION_COOKIE_NAME, sessionToken, {
    request,
    maxAgeSeconds: maxAgeSecondsFromExpiry(expiresAt),
  });
}

/** The Corten apps clear this cookie on sign-out; the privacy policy's evidence cites this one. */
export function clearSessionCookie(headers: Headers, request?: Request) {
  appendCookie(headers, AUTH_SESSION_COOKIE_NAME, "", {
    request,
    maxAgeSeconds: 0,
  });
}

export function appendAccountSelectionCookie(
  headers: Headers,
  selectionToken: string,
  expiresAt: string,
  request?: Request,
) {
  appendCookie(headers, AUTH_ACCOUNT_SELECTION_COOKIE_NAME, selectionToken, {
    request,
    maxAgeSeconds: maxAgeSecondsFromExpiry(expiresAt),
  });
}

export function clearAccountSelectionCookie(headers: Headers, request?: Request) {
  appendCookie(headers, AUTH_ACCOUNT_SELECTION_COOKIE_NAME, "", {
    request,
    maxAgeSeconds: 0,
  });
}

/** The answer was used or refused; the registration page asks again when it is needed. */
export function clearRegistrationConsentCookie(headers: Headers, request: Request) {
  if (readCookie(request, AUTH_REGISTRATION_CONSENT_COOKIE_NAME) === null) return;
  appendCookie(headers, AUTH_REGISTRATION_CONSENT_COOKIE_NAME, "", {
    request,
    maxAgeSeconds: 0,
  });
}

/** The Corten marketplace clears this cookie on a claim or sign-out; the privacy policy's evidence cites this one. */
export function clearGuestCheckoutCookie(headers: Headers, request?: Request) {
  appendCookie(headers, AUTH_GUEST_CHECKOUT_COOKIE_NAME, "", {
    request,
    maxAgeSeconds: 0,
  });
}

export function readAuthSessionToken(request: Request) {
  const cookieToken = readCookie(request, AUTH_SESSION_COOKIE_NAME);
  if (cookieToken) {
    return cookieToken;
  }

  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }

  return authorization.slice("Bearer ".length).trim() || null;
}
