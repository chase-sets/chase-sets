import type { RaiseHoldReason } from "../../tcgplayer-orders/read-model/raise-hold";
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

/** Listings TCGplayer never confirmed a change for. */
export type UnconfirmedHold = Readonly<{
  /** `checking` continues on its own. `unconfirmed` was sent too often without an answer. */
  reason: "checking" | "unconfirmed";
  listings: number;
  titles: readonly string[];
}>;

/** Holds only the seller can clear. They come before the ones Chase Sets works through by itself. */
export function needsSeller(reason: string): boolean {
  return sellerReasons.includes(reason);
}
const sellerReasons: readonly string[] = [
  "signIn",
  "session",
  "pending",
  "invalid",
  "absent",
  "duplicate",
  "unconfirmed",
  "sales-off",
  "sale-unrecorded",
] satisfies readonly (StagedHoldReason | UnconfirmedHold["reason"] | RaiseHoldReason)[];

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
  const scope = connectionWideStagedHolds.includes(reason)
    ? "All automatic TCGplayer inventory changes are paused."
    : onHold(heldListings);
  return { heldListings, summary: `${scope} ${explanation}`, nextAction };
}

/**
 * Listings whose last change TCGplayer didn't confirm. Chase Sets reads Live again and sends the change again only if
 * it isn't there, so there is nothing for the seller to do.
 * Issue: https://github.com/chase-sets/chase-sets/issues/13387
 */
export function stagedUnconfirmed(heldListings: number): StagedHold {
  return {
    heldListings,
    summary: `${onHold(heldListings)} TCGplayer didn't confirm Chase Sets' last change.`,
    nextAction: "We'll check your Live inventory and continue automatically.",
  };
}

/** The same listings, or, once the change was sent several times without an answer, which ones to look at. */
export function unconfirmedHold({ reason, listings, titles }: UnconfirmedHold): StagedHold {
  if (reason === "checking") return stagedUnconfirmed(listings);
  const more = listings - titles.length;
  const named = titles.length === 0 ? "" : ` ${[...titles, ...(more > 0 ? [`${more} more`] : [])].join(", ")}.`;
  return {
    heldListings: listings,
    summary: `${onHold(listings)} TCGplayer still hasn't confirmed Chase Sets' last change.${named}`,
    nextAction: `Check ${listings === 1 ? "this listing" : "these listings"} on TCGplayer. We'll keep trying once a day.`,
  };
}

/** Listings whose quantity can't go up on TCGplayer. Everything else about them still syncs. */
export function raiseHold(reason: RaiseHoldReason, heldListings: number): StagedHold {
  const listings = heldListings === 1 ? "1 listing" : `${heldListings} listings`;
  const [summary, nextAction] = {
    "sales-off": [
      `Turn on automatic sales so Chase Sets can raise the quantity of ${listings} on TCGplayer.`,
      "Lower quantities and price changes still go out.",
    ],
    "orders-unread": [
      `Chase Sets can't raise the quantity of ${listings} on TCGplayer until it can read your TCGplayer orders.`,
      "Keep the browser with the Chase Sets extension open, up to date and signed in to TCGplayer.",
    ],
    "sale-unrecorded": [
      `Chase Sets can't raise the quantity of ${listings} on TCGplayer until a sale made there is recorded.`,
      "Check your TCGplayer orders under automatic sales.",
    ],
  }[reason] as [string, string];
  return { heldListings, summary, nextAction };
}

function onHold(listings: number): string {
  return `${listings === 1 ? "1 listing" : `${listings} listings`} on hold.`;
}
