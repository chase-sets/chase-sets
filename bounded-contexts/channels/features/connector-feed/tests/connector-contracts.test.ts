import { describe, expect, it } from "vitest";
import { decodeConnectorPairingDetail, decodeGeneratedPairingCode } from "../domain/codecs";
import { connectorGrantorActive } from "../domain/contracts";

describe("connector closed detail contract", () => {
  const valid = {
    state: "paired",
    pairingId: "pair_test",
    revision: 2,
    codeExpiresAt: "2026-09-14T12:10:00.000Z",
    lastSeenAt: null,
    grantorActive: true,
  };
  const unpaired = { state: "unpaired", pairingId: null, revision: null, codeExpiresAt: null, lastSeenAt: null };
  it("accepts complete state without manufacturing last-seen", () => {
    expect(decodeConnectorPairingDetail(valid)).toEqual(valid);
  });
  it("accepts a pairing whose grantor left the account, and no grantor when nothing is paired", () => {
    const orphaned = { ...valid, grantorActive: false };
    expect(decodeConnectorPairingDetail(orphaned)).toEqual(orphaned);
    expect(decodeConnectorPairingDetail({ ...unpaired, grantorActive: null })).toEqual({
      ...unpaired,
      grantorActive: null,
    });
    expect(decodeConnectorPairingDetail({ ...valid, state: "code", grantorActive: null }).grantorActive).toBeNull();
  });
  it("reads an older Channels that does not say as not known instead of refusing the page", () => {
    const { grantorActive: _unsaid, ...older } = valid;
    expect(decodeConnectorPairingDetail(older)).toEqual({ ...older, grantorActive: null });
    expect(decodeConnectorPairingDetail(unpaired)).toEqual({ ...unpaired, grantorActive: null });
  });
  it.each([
    {},
    { ...valid, revision: "2" },
    { ...valid, revision: 0 },
    { ...valid, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, state: "unknown" },
    { ...valid, codeExpiresAt: "2026-09-14" },
    { ...valid, lastSeenAt: "2026-09-14" },
    { ...valid, nested: { unexpected: true } },
    { ...valid, pairingId: null },
    { ...valid, lastSeenAt: undefined },
    { ...valid, grantorActive: null },
    { ...valid, grantorActive: "true" },
    { ...valid, state: "code", grantorActive: false },
    { ...unpaired, grantorActive: true },
    { ...unpaired, grantorActive: false },
  ])("refuses malformed state instead of rendering paired: %j", (value) => {
    expect(() => decodeConnectorPairingDetail(value)).toThrow();
  });
  it("reads a grantor's membership only from a live pairing", () => {
    expect(connectorGrantorActive({ inbound: "live", claimReportAllowed: true })).toBe(true);
    expect(connectorGrantorActive({ inbound: "live", claimReportAllowed: false })).toBe(false);
    for (const inbound of ["absent", "revoked"] as const)
      for (const claimReportAllowed of [true, false])
        expect(connectorGrantorActive({ inbound, claimReportAllowed })).toBeNull();
  });
});

describe("generated code closed contract", () => {
  const valid = { pairingId: "pair_test", revision: 1, code: "x".repeat(43), expiresAt: "2026-09-14T12:10:00Z" };
  it("accepts a bounded code and timezone instant", () => {
    expect(decodeGeneratedPairingCode(valid)).toEqual(valid);
  });
  it.each([
    {},
    { ...valid, pairingId: "" },
    { ...valid, pairingId: "x".repeat(129) },
    { ...valid, code: {} },
    { ...valid, revision: "1" },
    { ...valid, revision: 0 },
    { ...valid, expiresAt: "2026-09-14" },
    { ...valid, expiresAt: "2026-09-14T99:99:00Z" },
    { ...valid, nested: { secret: true } },
  ])("refuses %j", (value) => {
    expect(() => decodeGeneratedPairingCode(value)).toThrow();
  });
});
