export const PUBLIC_SITE_ORIGIN_ENV = "CHASE_SETS_PUBLIC_ORIGIN";

/** The public site's own default for the same setting. */
const DEFAULT_PUBLIC_SITE_ORIGIN = "https://chasesets.com";

/**
 * The public site waitlist emails link to. Each environment has its own, and an unsubscribe link works only on
 * the site of the environment that made its key.
 */
export function publicSiteOrigin(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env[PUBLIC_SITE_ORIGIN_ENV]?.trim().replace(/\/+$/, "");
  if (!configured) return DEFAULT_PUBLIC_SITE_ORIGIN;
  const url = URL.parse(configured);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.origin !== configured) {
    throw new Error(`${PUBLIC_SITE_ORIGIN_ENV} must be an origin, such as ${DEFAULT_PUBLIC_SITE_ORIGIN}.`);
  }
  return configured;
}
