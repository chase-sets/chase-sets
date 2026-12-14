import type { StagedHoldReason } from "./contracts";

const holds = {
  unavailable: ["Chase Sets couldn't check TCGplayer inventory.", "We'll retry automatically."],
  signIn: ["TCGplayer needs you to sign in.", "Sign in to TCGplayer to resume syncing."],
  overflow: [
    "There are too many inventory details to check safely (512 listings or 1 MiB maximum).",
    "We'll check again automatically in a day or more.",
  ],
  incomplete: ["Chase Sets couldn't verify all TCGplayer listings.", "We'll retry automatically."],
  batch: ["There are too many changes to send together safely.", "We'll retry automatically."],
  unlinked: [
    "A listing isn't linked to TCGplayer yet.",
    "We'll check the link again automatically. Other listings can sync.",
  ],
  absent: ["Chase Sets couldn't match a listing on TCGplayer.", "Check your listings on TCGplayer."],
  pending: ["TCGplayer has pending quantity changes.", "Review pending changes on TCGplayer."],
  invalid: ["A listing has an invalid price or quantity.", "Check your listing price and quantity."],
  changed: ["The connected seller or listing details changed.", "We'll check again automatically."],
  duplicate: ["Two Chase Sets listings are linked to the same TCGplayer item.", "Review your listings in Chase Sets."],
  session: ["Your Chase Sets session expired.", "Sign in to Chase Sets to reconnect."],
  lease: ["There wasn't enough time to check inventory safely.", "We'll retry automatically."],
} as const satisfies Record<StagedHoldReason, readonly [string, string]>;
export type StagedHold = Readonly<{
  heldListings: number;
  summary: string;
  nextAction: string;
}>;

export function stagedHold(reason: StagedHoldReason, heldListings: number): StagedHold {
  const [explanation, nextAction] = holds[reason];
  const count = heldListings === 1 ? "1 listing" : `${heldListings} listings`;
  return { heldListings, summary: `${count} on hold. ${explanation}`, nextAction };
}
