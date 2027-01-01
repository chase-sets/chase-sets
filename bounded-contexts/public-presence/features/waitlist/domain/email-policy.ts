import { definePolicy, type PolicyDefinition } from "@chase-sets/platform-policy/define-policy";
import type { JsonValue } from "@chase-sets/primitives/json";
import { PublicPresenceDomainError } from "./common";

const POSTAL_ADDRESS_MAX_LENGTH = 300;

export type WaitlistEmailPolicyValue = Readonly<{
  /** Our postal address, in one line. Empty until someone sets it, and no commercial waitlist email is queued or sent without it. */
  postalAddress: string;
}>;

export function decodeWaitlistEmailPolicyValue(raw: JsonValue): WaitlistEmailPolicyValue {
  const postalAddress =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).postalAddress : undefined;
  if (typeof postalAddress !== "string") {
    throw new PublicPresenceDomainError("Waitlist email policy must have a postalAddress text.");
  }
  const line = postalAddress.replace(/\s+/g, " ").trim();
  if (line.length > POSTAL_ADDRESS_MAX_LENGTH) {
    throw new PublicPresenceDomainError(`Postal address must be at most ${POSTAL_ADDRESS_MAX_LENGTH} characters.`);
  }
  return { postalAddress: line };
}

export const waitlistEmailPolicy: PolicyDefinition<WaitlistEmailPolicyValue> = definePolicy({
  policyKey: "public-presence.waitlist-emails",
  contextName: "public-presence",
  schemaSummary: "{ postalAddress } (one line; empty means no news or invitation email goes to the waitlist)",
  defaultValue: { postalAddress: "" },
  decodeValue: decodeWaitlistEmailPolicyValue,
});
