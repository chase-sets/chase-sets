import type { ColorMode } from "@chase-sets/design-system";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";

export const USER_PREFERENCES_COLOR_MODE_COOKIE_NAME = "chase_sets_color_mode";

const USER_PREFERENCES_COLOR_MODE_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 400;

export function serializeUserPreferencesColorModeCookie(colorMode: ColorMode, request?: Request) {
  const parts = [
    `${USER_PREFERENCES_COLOR_MODE_COOKIE_NAME}=${encodeURIComponent(colorMode)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${USER_PREFERENCES_COLOR_MODE_COOKIE_MAX_AGE_SECONDS}`,
  ];

  if (request && resolvePublicRequestOrigin(request).startsWith("https://")) {
    parts.push("Secure");
  }

  return parts.join("; ");
}

export function appendUserPreferencesColorModeCookie(headers: Headers, colorMode: ColorMode, request?: Request) {
  headers.append("Set-Cookie", serializeUserPreferencesColorModeCookie(colorMode, request));
}
