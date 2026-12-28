/**
 * A **Synthetic Waitlist Signup** is one Chase Sets made itself to prove a release works. Every
 * release check signs up for real, with a tagged address of the `ops` mailbox
 * (`scripts/platform-smoke-email.mjs`), so the address alone says whose signup it is, including for
 * the ones recorded before this rule existed. Only Chase Sets receives mail at these addresses.
 *
 * `scripts/platform-smoke-args.test.mjs` fails when a release check's address stops matching.
 */
export const SYNTHETIC_WAITLIST_EMAIL_PREFIX = "ops+";
export const SYNTHETIC_WAITLIST_EMAIL_DOMAINS = ["chasesets.com", "chasesets.test"] as const;

export function isSyntheticWaitlistEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return (
    normalized.startsWith(SYNTHETIC_WAITLIST_EMAIL_PREFIX) &&
    SYNTHETIC_WAITLIST_EMAIL_DOMAINS.some((domain) => normalized.endsWith(`@${domain}`))
  );
}
