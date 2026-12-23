import { needsSeller, type StagedHold } from "../../outbound-sync/domain/staged-hold";
import type { ChannelSyncRun } from "../../tcgplayer-csv/domain/contracts";

export type SellerStagedHold = StagedHold & Readonly<{ reason: string }>;

type HeldAction = "none" | "reconnect" | "sign-in" | "review-listings" | "review-staged";

export type SellerStagedStatus =
  | Readonly<{ kind: "staged-applied"; action: "none"; holds: readonly SellerStagedHold[]; recoveryUrl: string | null }>
  | Readonly<{ kind: "moving-live"; action: "none"; holds: readonly SellerStagedHold[]; recoveryUrl: string | null }>
  | Readonly<{
      kind: "held";
      action: HeldAction;
      holds: readonly SellerStagedHold[];
      recoveryUrl: string | null;
    }>;

/** Derives the seller-facing status only from durable run and hold facts. */
export function deriveSellerStagedStatus(
  run: ChannelSyncRun | null,
  holds: readonly SellerStagedHold[],
  recoveryUrl: string,
): SellerStagedStatus | null {
  const primary = holds.find((hold) => needsSeller(hold.reason)) ?? holds[0];
  if (primary) {
    const action = primaryAction(primary);
    const onTcgplayer = action === "sign-in" || action === "review-staged";
    return { kind: "held", action, holds, recoveryUrl: onTcgplayer ? recoveryUrl : null };
  }

  if (run?.claimant.claimantKind !== "connector") return null;
  if (run.state === "staged-applied") return { kind: "staged-applied", action: "none", holds, recoveryUrl: null };
  if (run.state === "awaiting-live-verification")
    return { kind: "moving-live", action: "none", holds, recoveryUrl: null };
  return null;
}

function primaryAction(hold: SellerStagedHold): HeldAction {
  if (hold.reconnectId) return "reconnect";
  if (hold.reason === "signIn") return "sign-in";
  if (hold.reviewListings) return "review-listings";
  if (hold.reason === "unconfirmed") return "review-staged";
  return "none";
}
