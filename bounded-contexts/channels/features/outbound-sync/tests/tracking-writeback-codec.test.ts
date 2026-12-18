import { describe, expect, it } from "vitest";
import {
  assertClaimedTrackingWriteBackOutcome,
  assertTrackingWriteBackPayload,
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
});
