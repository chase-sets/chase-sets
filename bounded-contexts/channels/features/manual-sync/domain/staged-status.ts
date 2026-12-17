import type { ChannelSyncRun } from "../../tcgplayer-csv/domain/contracts";

export type SellerStagedHold = Readonly<{
  reason: string;
  heldListings: number;
}>;

export type SellerStagedStatus =
  | Readonly<{ kind: "staged"; action: "review-staged" }>
  | Readonly<{
      kind: "held";
      reason: "signed-out" | "basis-changed" | "too-many-listings";
      heldListings: number;
      action: "sign-in" | "review-staged" | "review-listings";
    }>
  | Readonly<{ kind: "needs-review"; reason: "unknown"; heldListings: number; action: "review-staged" }>;

/** Derives the seller-facing Staged status only from durable run and hold facts. */
export function deriveSellerStagedStatus(
  run: ChannelSyncRun | null,
  holds: readonly SellerStagedHold[],
): SellerStagedStatus | null {
  const signIn = holds.find((hold) => hold.reason === "signIn" || hold.reason === "session");
  if (signIn) return { kind: "held", reason: "signed-out", heldListings: signIn.heldListings, action: "sign-in" };

  const changed = holds.find((hold) => hold.reason === "changed");
  if (changed)
    return { kind: "held", reason: "basis-changed", heldListings: changed.heldListings, action: "review-staged" };

  const overflow = holds.find((hold) => hold.reason === "overflow");
  if (overflow) {
    return {
      kind: "held",
      reason: "too-many-listings",
      heldListings: overflow.heldListings,
      action: "review-listings",
    };
  }

  if (run?.claimant.claimantKind === "connector" && run.state === "application-unknown") {
    return { kind: "needs-review", reason: "unknown", heldListings: run.members.length, action: "review-staged" };
  }

  if (
    run?.claimant.claimantKind === "connector" &&
    run.basisKind === "connector-readback" &&
    (run.state === "composed" || run.state === "claimed" || run.state === "awaiting-verification")
  ) {
    return { kind: "staged", action: "review-staged" };
  }

  return null;
}
