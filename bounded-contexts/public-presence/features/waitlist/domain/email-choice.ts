import { normalizeEmail } from "./common";
import { sha256Hex } from "./public-referral-code";

/**
 * Whether an address wants news and invitations from the waitlist. These events have a stream of their own:
 * a release that does not know them still reads every signup, and no projection follows them.
 */
export const WAITLIST_EMAILS_STOPPED = "public-presence.waitlist-emails.stopped";
export const WAITLIST_EMAILS_RESUMED = "public-presence.waitlist-emails.resumed";

/** The key of an unsubscribe link: two random UUIDs without their dashes. */
const LINK_KEY_PATTERN = /^[0-9a-f]{64}$/;

export function isWaitlistEmailLinkKey(value: string): boolean {
  return LINK_KEY_PATTERN.test(value);
}

export function waitlistEmailsStreamId(email: string): string {
  return `public-presence.waitlist-emails-${sha256Hex(normalizeEmail(email))}`;
}
