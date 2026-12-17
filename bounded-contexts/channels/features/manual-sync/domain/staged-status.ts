import type { ChannelSyncRun } from "../../tcgplayer-csv/domain/contracts";

export type SellerStagedHold = Readonly<{
  reason: string;
  heldListings: number;
  summary: string;
  nextAction: string;
  reconnectId?: string;
  reviewListings?: true;
}>;

export type SellerStagedStatus =
  | Readonly<{ kind: "staged-applied"; action: "none"; holds: readonly SellerStagedHold[]; recoveryUrl: string | null }>
  | Readonly<{ kind: "moving-live"; action: "none"; holds: readonly SellerStagedHold[]; recoveryUrl: string | null }>
  | Readonly<{
      kind: "held";
      action: "none" | "reconnect" | "sign-in" | "review-listings";
      holds: readonly SellerStagedHold[];
      recoveryUrl: string | null;
    }>
  | Readonly<{
      kind: "needs-review";
      action: "review-staged";
      heldListings: number;
      holds: readonly SellerStagedHold[];
      recoveryUrl: string | null;
    }>;

/** Derives the seller-facing status only from durable run and hold facts. */
export function deriveSellerStagedStatus(
  run: ChannelSyncRun | null,
  holds: readonly SellerStagedHold[],
  recoveryUrl: string,
): SellerStagedStatus | null {
  const primary = holds.find((hold) => actionableReasons.has(hold.reason));
  if (primary) {
    const action = primaryAction(primary);
    return { kind: "held", action, holds, recoveryUrl: action === "sign-in" ? recoveryUrl : null };
  }

  const automatic = holds[0];
  if (run?.claimant.claimantKind === "connector" && run.state === "application-unknown") {
    return {
      kind: "needs-review",
      action: "review-staged",
      heldListings: run.members.filter((member) => member.memberKind === "composed").length,
      holds,
      recoveryUrl,
    };
  }
  if (automatic) return { kind: "held", action: primaryAction(automatic), holds, recoveryUrl: null };

  if (run?.claimant.claimantKind !== "connector") return null;
  if (run.state === "staged-applied") return { kind: "staged-applied", action: "none", holds, recoveryUrl: null };
  if (run.state === "awaiting-live-verification")
    return { kind: "moving-live", action: "none", holds, recoveryUrl: null };
  return null;
}

const actionableReasons = new Set(["signIn", "session", "pending", "invalid", "absent", "duplicate"]);

function primaryAction(hold: SellerStagedHold): "none" | "reconnect" | "sign-in" | "review-listings" {
  if (hold.reconnectId) return "reconnect";
  if (hold.reason === "signIn") return "sign-in";
  if (hold.reviewListings) return "review-listings";
  return "none";
}
