import { describe, expect, it } from "vitest";
import { connectorGrantorActive } from "../domain/contracts";

describe("connector pairing grantor", () => {
  it("reads a grantor's membership only from a live pairing", () => {
    expect(connectorGrantorActive({ inbound: "live", claimReportAllowed: true })).toBe(true);
    expect(connectorGrantorActive({ inbound: "live", claimReportAllowed: false })).toBe(false);
    for (const inbound of ["absent", "revoked"] as const)
      for (const claimReportAllowed of [true, false])
        expect(connectorGrantorActive({ inbound, claimReportAllowed })).toBeNull();
  });
});
