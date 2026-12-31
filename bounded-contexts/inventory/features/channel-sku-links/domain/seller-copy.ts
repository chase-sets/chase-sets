import type { ChannelSkuExclusion, ChannelSkuQuestion } from "./resolution";

/**
 * Why a channel SKU is not stocked right now. The review API carries only these codes and each
 * screen renders its own localized words; never an internal state or id.
 */
export type ChannelSkuHeldReason =
  | ChannelSkuQuestion
  | ChannelSkuExclusion
  | "ignored"
  | "matching"
  | "not-read"
  | "linked-elsewhere";

/**
 * Plain-language reasons for surfaces that show server text rather than a localized review item
 * (an import row's review message). Every reason has a sentence; none names an internal state.
 */
const heldReasons: Readonly<Record<ChannelSkuHeldReason, string>> = {
  "confirm-raw-listings":
    "Confirm whether your TCGplayer listings are raw cards in your TCGplayer listing review to stock them.",
  "choose-form": "Confirm whether this is a raw card or a graded slab in your TCGplayer listing review to stock it.",
  "choose-condition": "Confirm this item's condition in your TCGplayer listing review to stock it.",
  "choose-printing": "Confirm which printing this is in your TCGplayer listing review to stock it.",
  "choose-language": "Confirm this item's language in your TCGplayer listing review to stock it.",
  "choose-details": "Confirm this item's details in your TCGplayer listing review to stock it.",
  "not-in-catalog": "This item isn't in the Chase Sets catalog yet, so it isn't stocked.",
  "language-not-in-catalog": "This language isn't in the Chase Sets catalog yet, so it isn't stocked.",
  "printing-not-in-catalog": "This printing isn't in the Chase Sets catalog yet, so it isn't stocked.",
  "condition-not-in-catalog": "This condition isn't in the Chase Sets catalog for this item, so it isn't stocked.",
  "catalog-reference-conflict":
    "TCGplayer's details for this listing don't match the Chase Sets catalog, so it isn't stocked.",
  "not-found-on-channel": "TCGplayer no longer lists this item, so it isn't stocked.",
  ignored: "You chose to ignore this item, so it isn't stocked.",
  matching: "We're still matching this TCGplayer listing to the catalog. Check the import again in a few minutes.",
  "not-read": "We couldn't get this listing's details from TCGplayer yet, so it isn't stocked. We keep trying.",
  // Only an import row reaches this reason; the listing review never lists matched SKUs.
  "linked-elsewhere":
    "This TCGplayer listing is matched to a different product. Correct this import row's product to stock it.",
};

/**
 * A SKU asked about this often without an answer that names it is shown as held, not as still
 * matching. The waits between that many tries add up to about two hours. It is asked about again as
 * before, and leaves the held list by itself once its details are read.
 */
export const channelSkuTriesBeforeHeld = 8;

/** Whether a SKU still waits for its TCGplayer details after that many tries. */
export function isUnreadChannelSku(link: Readonly<{ state: string; facts: unknown; attempts: number }>): boolean {
  return link.state === "matching" && link.facts === null && link.attempts >= channelSkuTriesBeforeHeld;
}

const knownReasons = new Set<string>(Object.keys(heldReasons));

/** Reads a stored reason; anything unrecognized is held with the given fallback, never shown raw. */
export function channelSkuHeldReason(value: string | null, fallback: ChannelSkuHeldReason): ChannelSkuHeldReason {
  return value !== null && knownReasons.has(value) ? (value as ChannelSkuHeldReason) : fallback;
}

export function channelSkuHeldMessage(reason: ChannelSkuHeldReason): string {
  return heldReasons[reason];
}
