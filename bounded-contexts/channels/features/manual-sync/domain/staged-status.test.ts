import { describe, expect, it } from "vitest";
import type { ChannelSyncRun } from "../../tcgplayer-csv/domain/contracts";
import { deriveSellerStagedStatus, type SellerStagedHold } from "./staged-status";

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

const hold = (overrides: Partial<SellerStagedHold> = {}): SellerStagedHold => ({
  reason: "changed",
  heldListings: 2,
  summary: "2 listings on hold. The connected seller or listing details changed.",
  nextAction: "We'll check again automatically.",
  ...overrides,
});

describe("deriveSellerStagedStatus", () => {
  it("shows a proven connector Staged result", () => {
    expect(deriveSellerStagedStatus(run({ state: "staged-applied" }), [])).toMatchObject({
      kind: "staged-applied",
      action: "none",
    });
  });

  it("shows a proven Staged result moving to Live", () => {
    expect(deriveSellerStagedStatus(run({ state: "awaiting-live-verification" }), [])).toMatchObject({
      kind: "moving-live",
      action: "none",
    });
  });

  it("shows a connector session hold as reconnect", () => {
    expect(
      deriveSellerStagedStatus(null, [
        hold({ reason: "session", reconnectId: "connection-1", nextAction: "Reconnect the TCGplayer connector." }),
      ]),
    ).toMatchObject({ kind: "held", action: "reconnect", holds: [{ reason: "session", reconnectId: "connection-1" }] });
  });

  it("shows signed-out, changed and overflow with the source hold action", () => {
    expect(
      deriveSellerStagedStatus(null, [hold({ reason: "signIn", nextAction: "Sign in to TCGplayer." })]),
    ).toMatchObject({
      kind: "held",
      action: "sign-in",
    });
    expect(deriveSellerStagedStatus(null, [hold({ reason: "changed" })])).toMatchObject({
      kind: "held",
      action: "none",
    });
    expect(
      deriveSellerStagedStatus(null, [hold({ reason: "overflow", nextAction: "No action is needed." })]),
    ).toMatchObject({
      kind: "held",
      action: "none",
    });
  });

  it("keeps the first hold as the headline and all later holds for details", () => {
    const holds = [
      hold({ reason: "pending", heldListings: 3, nextAction: "Review pending changes on TCGplayer." }),
      hold({
        reason: "invalid",
        heldListings: 1,
        reviewListings: true,
        nextAction: "Check your listing price and quantity.",
      }),
    ];
    expect(deriveSellerStagedStatus(null, holds)).toMatchObject({ kind: "held", action: "none", holds });
  });

  it("shows an unknown connector outcome without inventing a resend", () => {
    const members = [{ memberKind: "composed" }, { memberKind: "already-satisfied" }];
    expect(deriveSellerStagedStatus(run({ state: "application-unknown", members } as never), [])).toMatchObject({
      kind: "needs-review",
      action: "review-staged",
      heldListings: 1,
    });
  });

  it("lets needs-review outrank automatic holds", () => {
    expect(
      deriveSellerStagedStatus(run({ state: "application-unknown" }), [hold({ reason: "changed" })]),
    ).toMatchObject({
      kind: "needs-review",
      action: "review-staged",
    });
  });

  it("keeps an actionable sign-in hold ahead of needs-review", () => {
    expect(deriveSellerStagedStatus(run({ state: "application-unknown" }), [hold({ reason: "signIn" })])).toMatchObject(
      { kind: "held", action: "sign-in" },
    );
  });

  it("does not label in-progress or manual runs as seller Staged", () => {
    expect(deriveSellerStagedStatus(run(), [])).toBeNull();
    expect(deriveSellerStagedStatus(run({ state: "applied" }), [])).toBeNull();
    expect(
      deriveSellerStagedStatus(
        run({ claimant: { claimantKind: "manual", claimantId: "operator" }, state: "application-unknown" }),
        [],
      ),
    ).toBeNull();
  });
});
