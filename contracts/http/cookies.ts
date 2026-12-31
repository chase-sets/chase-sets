export type CookieOptions = Readonly<{
  /** Its own scheme decides `Secure` when no `origin` is given. */
  request?: Request;
  /** The address browsers reach this site at (`resolvePublicRequestOrigin`). */
  origin?: string;
  maxAgeSeconds?: number;
}>;

/**
 * The one `Set-Cookie` value every first-party cookie uses: HttpOnly,
 * SameSite=Lax and site-wide, with `Secure` whenever browsers reach the site over HTTPS.
 */
export function serializeCookie(name: string, value: string, options: CookieOptions = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax"];

  if (typeof options.maxAgeSeconds === "number") {
    parts.push(`Max-Age=${options.maxAgeSeconds}`);
  }

  if ((options.origin ?? options.request?.url)?.startsWith("https:")) {
    parts.push("Secure");
  }

  return parts.join("; ");
}
