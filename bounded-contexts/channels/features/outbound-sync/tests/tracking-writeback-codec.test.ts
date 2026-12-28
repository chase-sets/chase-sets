import { describe, expect, it } from "vitest";
import {
  assertClaimedTrackingWriteBackOutcome,
  assertClaimedWriteBackOutcome,
  assertTrackingWriteBackPayload,
  assertShipWithoutTrackingPayload,
  type TrackingWriteBackPayload,
} from "../domain/tracking-writeback-codec";

const payload = (): TrackingWriteBackPayload => ({
  kind: "tracking-writeback",
  version: 1,
  connectionId: "conn_1",
  packageId: "pkg_1",
  recordId: "record_1",
  externalOrderReference: "order_1",
  providerKey: "tcgplayer",
  carrier: "USPS",
  trackingIdentifier: "9400111899223856928493",
  labelReference: "lbl_1",
  attemptKey: "dispatch_1:record_1",
  publicUrl: null,
  shippedMessage: null,
});

describe("tracking write-back codec", () => {
  it("accepts only the supported parcel carriers and disabled message fields", () => {
    expect(() => assertTrackingWriteBackPayload(payload())).not.toThrow();
    expect(() => assertTrackingWriteBackPayload({ ...payload(), carrier: "IMb" })).toThrow();
    expect(() => assertTrackingWriteBackPayload({ ...payload(), publicUrl: "https://evil.example/track" })).toThrow();
    expect(() =>
      assertTrackingWriteBackPayload({ ...payload(), publicUrl: "https://track.easypost.com/track/v1/trk_1" }),
    ).not.toThrow();
  });

  it("accepts a plain shipped message only when it carries the exact public URL", () => {
    const url = "https://track.easypost.com/track/v1/trk_1";
    expect(() =>
      assertTrackingWriteBackPayload({ ...payload(), publicUrl: url, shippedMessage: `Track: ${url}` }),
    ).not.toThrow();
    expect(() =>
      assertTrackingWriteBackPayload({ ...payload(), publicUrl: url, shippedMessage: "Track your order" }),
    ).toThrow();
    expect(() =>
      assertTrackingWriteBackPayload({ ...payload(), publicUrl: null, shippedMessage: "Track: https://x" }),
    ).toThrow();
  });

  it("preserves tracking success while reporting an unavailable message URL", () => {
    expect(() =>
      assertClaimedTrackingWriteBackOutcome({
        operationKind: "tcgplayer-tracking-writeback",
        operationId: "ctw_1",
        attemptId: "attempt_1",
        claimGeneration: 1,
        recordId: "record_1",
        payloadDigest: "a".repeat(64),
        outcome: { kind: "applied", message: "tracking-url-unavailable" },
      }),
    ).not.toThrow();
  });

  it("accepts ship-without-tracking without carrier or identifier fields", () => {
    expect(() =>
      assertShipWithoutTrackingPayload({
        kind: "ship-without-tracking",
        version: 1,
        connectionId: "conn_1",
        packageId: "pkg_1",
        recordId: "record_1",
        externalOrderReference: "order_1",
        providerKey: "tcgplayer",
        labelReference: "lbl_1",
        attemptKey: "dispatch_1:record_1",
        shippedMessage: null,
      }),
    ).not.toThrow();
  });

  it("accepts a letter with a message only in its second version and with the exact public URL", () => {
    const publicUrl = "https://track.easypost.com/track/v1/trk_1";
    const letter = {
      kind: "ship-without-tracking",
      version: 2,
      connectionId: "conn_1",
      packageId: "pkg_1",
      recordId: "record_1",
      externalOrderReference: "order_1",
      providerKey: "tcgplayer",
      labelReference: "lbl_1",
      attemptKey: "dispatch_1:record_1",
      publicUrl,
      shippedMessage: `Track: ${publicUrl}`,
    };
    for (const accepted of [
      letter,
      { ...letter, shippedMessage: null },
      { ...letter, publicUrl: null, shippedMessage: null },
    ])
      expect(() => assertShipWithoutTrackingPayload(accepted)).not.toThrow();
    const { publicUrl: _url, ...withoutUrl } = letter;
    for (const refused of [
      { ...letter, version: 1 },
      { ...letter, version: 3 },
      { ...withoutUrl, version: 1 },
      withoutUrl,
      { ...letter, publicUrl: null },
      { ...letter, publicUrl: "https://evil.example/track" },
      { ...letter, shippedMessage: "Your letter is on its way" },
      { ...letter, shippedMessage: `<b>${publicUrl}</b>` },
      { ...letter, carrier: "USPS" },
      { ...letter, trackingIdentifier: "0070001234" },
    ])
      expect(() => assertShipWithoutTrackingPayload(refused)).toThrow();
  });

  it("accepts not-attempted for both write-back kinds and rejects cross-kind or unknown reasons", () => {
    const report = (operationKind: string, outcome: Record<string, unknown>) => ({
      operationKind,
      operationId: "ctw_1",
      attemptId: "attempt_1",
      claimGeneration: 1,
      recordId: "record_1",
      payloadDigest: "a".repeat(64),
      outcome,
    });
    for (const kind of ["tcgplayer-tracking-writeback", "tcgplayer-ship-without-tracking"]) {
      for (const reason of ["session-unavailable", "detail-unavailable", "not-ready"])
        expect(() => assertClaimedWriteBackOutcome(report(kind, { kind: "not-attempted", reason }))).not.toThrow();
      expect(() =>
        assertClaimedWriteBackOutcome(report(kind, { kind: "not-attempted", reason: "interrupted" })),
      ).toThrow();
      expect(() =>
        assertClaimedWriteBackOutcome(report(kind, { kind: "not-attempted", reason: "not-ready", extra: true })),
      ).toThrow();
    }
    expect(() =>
      assertClaimedTrackingWriteBackOutcome(
        report("tcgplayer-ship-without-tracking", { kind: "not-attempted", reason: "not-ready" }),
      ),
    ).toThrow();
    expect(() =>
      assertClaimedWriteBackOutcome(report("tcgplayer-live-export", { kind: "applied", message: "sent" })),
    ).toThrow();
  });
});
