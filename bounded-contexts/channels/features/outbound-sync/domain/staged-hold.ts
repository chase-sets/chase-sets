import { connectionWideStagedHolds, type StagedHoldReason } from "./contracts";

const holds = {
  unavailable: ["Chase Sets couldn't check TCGplayer inventory.", "We'll retry automatically."],
  signIn: [
    "TCGplayer needs you to sign in.",
    "Sign in to TCGplayer. Automatic retries can take up to 6 hours while the connector is running.",
  ],
  overflow: [
    "Your TCGplayer inventory is over the automatic sync limit of 100,000 listings or a 16 MiB inventory export.",
    "Inventories above this limit stay unchanged rather than being partially applied. No action is needed.",
  ],
  incomplete: [
    "Chase Sets couldn't verify all TCGplayer listings.",
    "No partial inventory will be used. We'll retry automatically.",
  ],
  batch: ["There are too many changes to send together safely.", "We'll retry automatically."],
  unlinked: [
    "Chase Sets can't create new listings on TCGplayer yet.",
    "We'll check again for a matching listing. Other listings can sync.",
  ],
  absent: ["Chase Sets couldn't match a listing on TCGplayer.", "Check your listings on TCGplayer."],
  pending: [
    "These listings already have changes waiting in TCGplayer Staged that Chase Sets didn't make.",
    "Review pending changes on TCGplayer. Chase Sets won't overwrite them.",
  ],
  invalid: ["A listing has an invalid price or quantity.", "Check your listing price and quantity."],
  changed: ["The connected seller or listing details changed.", "We'll check again automatically."],
  duplicate: ["Two Chase Sets listings are linked to the same TCGplayer item.", "Review your listings in Chase Sets."],
  session: ["Your TCGplayer connector lost its connection to Chase Sets.", "Reconnect the TCGplayer connector."],
  lease: ["There wasn't enough time to check inventory safely.", "We'll retry automatically."],
  liveSnapshot: [
    "Chase Sets needs a recent read of your TCGplayer Live inventory before changing these listings.",
    "We'll read it again automatically while the connector is running.",
  ],
} as const satisfies Record<StagedHoldReason, readonly [string, string]>;
export type StagedHold = Readonly<{
  heldListings: number;
  summary: string;
  nextAction: string;
  reconnectId?: string;
  reviewListings?: true;
}>;

// The browser follows this link; the server never requests it. The repo verifies the seller
// portal host, but no Staged deep-link is established, so unknown results use its root.
export const tcgplayerSellerPortalUrl = "https://store.tcgplayer.com/";

export function mapStagedHold(
  input: Readonly<{ reason: StagedHoldReason; listings: number; reconnectId?: string | null }>,
) {
  return {
    ...stagedHold(input.reason, input.listings),
    ...(input.reconnectId ? { reconnectId: input.reconnectId } : {}),
    ...(input.reason === "duplicate" || input.reason === "invalid" ? { reviewListings: true as const } : {}),
  };
}

export function stagedHold(reason: StagedHoldReason, heldListings: number): StagedHold {
  const [explanation, nextAction] = holds[reason];
  const count = heldListings === 1 ? "1 listing" : `${heldListings} listings`;
  const scope = connectionWideStagedHolds.includes(reason)
    ? "All automatic TCGplayer inventory changes are paused."
    : `${count} on hold.`;
  return { heldListings, summary: `${scope} ${explanation}`, nextAction };
}

/**
 * The seller exception for a Staged change that one reconciliation read could not confirm. Nothing is
 * resent automatically, so the one recovery action is the seller's own check of their Staged inventory.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12624
 */
export function stagedUnconfirmed(heldListings: number): StagedHold {
  const count = heldListings === 1 ? "1 listing" : `${heldListings} listings`;
  return {
    heldListings,
    summary: `${count} on hold. Chase Sets couldn't confirm whether its last change reached your TCGplayer Staged inventory, so it won't resend it.`,
    nextAction: "Check these listings in your TCGplayer Staged inventory.",
  };
}
