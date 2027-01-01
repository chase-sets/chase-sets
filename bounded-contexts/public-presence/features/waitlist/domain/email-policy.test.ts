import { describe, expect, it } from "vitest";
import { PublicPresenceDomainError } from "./common";
import { decodeWaitlistEmailPolicyValue, waitlistEmailPolicy } from "./email-policy";

describe("waitlist email policy", () => {
  it("has no postal address until someone sets one", () => {
    expect(waitlistEmailPolicy.defaultValue).toEqual({ postalAddress: "" });
  });

  it("keeps the address on one line", () => {
    expect(decodeWaitlistEmailPolicyValue({ postalAddress: " 1 Example Street\r\n  Testville \t" })).toEqual({
      postalAddress: "1 Example Street Testville",
    });
    expect(decodeWaitlistEmailPolicyValue({ postalAddress: " \n" })).toEqual({ postalAddress: "" });
  });

  it.each([null, [], "1 Example Street", {}, { postalAddress: null }, { postalAddress: "a".repeat(301) }])(
    "refuses %j",
    (value) => {
      expect(() => decodeWaitlistEmailPolicyValue(value)).toThrow(PublicPresenceDomainError);
    },
  );
});
