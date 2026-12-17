import { describe, expect, it } from "vitest";
import type { ChannelSyncRun } from "../../tcgplayer-csv/domain/contracts";
import { deriveSellerStagedStatus } from "./staged-status";

const run = (overrides: Partial<ChannelSyncRun> = {}): ChannelSyncRun =>
  ({
    runId: "run-1",
    revision: 1,
    sequence: 1,
    connectionId: "conn-1",
    providerKey: "tcgplayer",
    reservationId: "reservation-1",
    claimant: { claimantKind: "connector", claimantId: "connector-1" },
    leaseExpiresAt: "2026-01-01T00:00:00.000Z",
    manualClaimLeasePolicySnapshot: null,
    state: "awaiting-verification",
    basisKind: "connector-readback",
    basisSnapshotId: null,
    basisSnapshotGeneration: null,
    basisDigest: "digest",
    verificationSnapshotId: null,
    verificationSnapshotGeneration: null,
    uploadAttemptedAt: null,
    uploadFileName: null,
    importSummary: null,
    stagedReadback: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    membershipCompleteness: { kind: "complete", total: 2 },
    members: [],
    ...overrides,
  }) as ChannelSyncRun;

describe("deriveSellerStagedStatus", () => {
  it("shows a connector-readback run waiting in Staged", () => {
    expect(deriveSellerStagedStatus(run(), [])).toEqual({ kind: "staged", action: "review-staged" });
  });

  it("shows signed-out holds before other facts", () => {
    expect(
      deriveSellerStagedStatus(run(), [
        { reason: "signIn", heldListings: 3 },
        { reason: "changed", heldListings: 1 },
      ]),
    ).toEqual({
      kind: "held",
      reason: "signed-out",
      heldListings: 3,
      action: "sign-in",
    });
  });

  it("shows a changed basis hold", () => {
    expect(deriveSellerStagedStatus(null, [{ reason: "changed", heldListings: 2 }])).toEqual({
      kind: "held",
      reason: "basis-changed",
      heldListings: 2,
      action: "review-staged",
    });
  });

  it("shows the 512-listing overflow hold", () => {
    expect(deriveSellerStagedStatus(null, [{ reason: "overflow", heldListings: 513 }])).toEqual({
      kind: "held",
      reason: "too-many-listings",
      heldListings: 513,
      action: "review-listings",
    });
  });

  it("shows an unknown connector outcome without inventing a resend", () => {
    expect(deriveSellerStagedStatus(run({ state: "application-unknown" }), [])).toEqual({
      kind: "needs-review",
      reason: "unknown",
      heldListings: 0,
      action: "review-staged",
    });
  });

  it("does not label a manual run as seller Staged", () => {
    expect(
      deriveSellerStagedStatus(run({ claimant: { claimantKind: "manual", claimantId: "operator" } }), []),
    ).toBeNull();
  });

  it("does not label an applied connector run as waiting in Staged", () => {
    expect(deriveSellerStagedStatus(run({ state: "applied" }), [])).toBeNull();
  });

  it("does not turn an unrelated pending hold into a seller status", () => {
    expect(deriveSellerStagedStatus(null, [{ reason: "pending", heldListings: 1 }])).toBeNull();
  });

  it("does not treat an incomplete readback as the 512-row overflow hold", () => {
    expect(deriveSellerStagedStatus(null, [{ reason: "incomplete", heldListings: 512 }])).toBeNull();
  });

  it("does not treat an unknown manual outcome as a connector needs-review state", () => {
    expect(
      deriveSellerStagedStatus(
        run({ claimant: { claimantKind: "manual", claimantId: "operator" }, state: "application-unknown" }),
        [],
      ),
    ).toBeNull();
  });
});
