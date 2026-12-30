import { randomBytes, timingSafeEqual } from "node:crypto";
import type { WaitlistAddressReservedPayload } from "@chase-sets/event-core";
import { normalizeEmail } from "./common";
import { sha256Hex, type SecureRandomBytes } from "./public-referral-code";

/**
 * One address has one Waitlist Signup. The first event of the stream its digest
 * names says which, and is appended together with the signup, so two requests at
 * once cannot make two. Signups recorded before these streams existed have none.
 */
export const WAITLIST_ADDRESS_RESERVED = "public-presence.waitlist-address.reserved";

const SIGNUP_ID_BYTES = 16;
const ANSWERS_KEY_BYTES = 24;

export type WaitlistAddressReservation = WaitlistAddressReservedPayload;

export function waitlistAddressStreamId(email: string): string {
  return `public-presence.waitlist-address-${sha256Hex(normalizeEmail(email))}`;
}

/** An id that says nothing about its signup, in the letters every reader of these ids accepts. */
export function generateWaitlistSignupId(random: SecureRandomBytes = randomBytes): string {
  const value = BigInt(`0x${Buffer.from(random(SIGNUP_ID_BYTES)).toString("hex")}`);
  return `wls_${value.toString(36).padStart(25, "0")}`;
}

/** What the browser that joined shows to change its answers. Only its digest is stored. */
export function generateWaitlistAnswersKey(random: SecureRandomBytes = randomBytes): string {
  return Buffer.from(random(ANSWERS_KEY_BYTES)).toString("base64url");
}

export function holdsAnswersKey(
  reservation: WaitlistAddressReservation | null,
  signupId: string,
  answersKey: string | null,
): boolean {
  return (
    reservation !== null &&
    answersKey !== null &&
    reservation.signupId === signupId &&
    timingSafeEqual(Buffer.from(sha256Hex(answersKey)), Buffer.from(reservation.answersKeyDigest))
  );
}
