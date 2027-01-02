import type { ChannelPublicationBlockingReason } from "../../listing-composition/domain/contracts";

/**
 * What is wrong with a listing, for the seller who can fix it. The order decides which one a row shows when a
 * listing has several, and the order of the page.
 */
export const listingToFixReasons = [
  /** Nobody knows whether the last change arrived. It is looked up, never sent again from the page. */
  "result-unknown",
  /** It was to leave the channel, and nobody knows that it did. It could still sell there. */
  "not-removed",
  /** The last change never arrived: the channel refused it, or couldn't be reached. */
  "change-failed",
  "price",
  "price-or-quantity",
  /** The seller's pricing rules have no price to work from, so the listing is off sale everywhere. */
  "no-market-price",
  "text",
  /** A category, condition or other detail has no accepted value on the channel. */
  "details",
  "product-several",
  "product-unknown",
  /** The channel already holds a change that Chase Sets didn't make. */
  "other-change-waiting",
  "not-on-channel",
  "listed-twice",
] as const;
export type ListingToFixReason = (typeof listingToFixReasons)[number];

/** What each composition reason asks of the seller. `null` is not theirs to fix here. */
const byCompositionReason = {
  // Said once for the connection, not for each listing.
  "publication-settings-missing": null,
  "provider-composition-profile-unregistered": null,
  // Chase Sets is still catching up.
  "listing-facts-unavailable": null,
  "inventory-facts-unavailable": null,
  "provider-product-reference-unlinked": "product-unknown",
  "provider-product-reference-ambiguous": "product-several",
  "provider-catalog-item-reference-unlinked": "product-unknown",
  "provider-catalog-item-reference-ambiguous": "product-several",
  "connection-not-active": null,
  // A draft is counted once for all of them, and a pause or withdrawal is the seller's own choice.
  "listing-not-active": null,
  "seller-unavailable": null,
  "sold-out": null,
  "low-stock-withheld": null,
  "listing-excluded": null,
  "category-not-allowed": null,
  "provider-scope-not-current": null,
  "category-unmapped": "details",
  "category-ambiguous": "details",
  "condition-unmapped": "details",
  "condition-ambiguous": "details",
  "attribute-unmapped": "details",
  "missing-title": "text",
  "title-too-long": "text",
  "description-too-long": "text",
  "forbidden-content": "text",
  "missing-price": "price",
  "price-out-of-range": "price",
  "invalid-currency": "price",
  "quantity-out-of-range": "price-or-quantity",
  "category-key-out-of-bounds": "details",
  "condition-key-out-of-bounds": "details",
  "attribute-limit-exceeded": "details",
} as const satisfies Record<ChannelPublicationBlockingReason, ListingToFixReason | null>;

/** Each composition reason the seller can clear, with the reason the page shows for it. */
export const fixableCompositionReasons = Object.entries(byCompositionReason).flatMap(
  ([code, reason]): (readonly [ChannelPublicationBlockingReason, ListingToFixReason])[] =>
    reason ? [[code as ChannelPublicationBlockingReason, reason]] : [],
);

/** A listing held back for one of these is meant to stay off the channel, whatever else is wrong with it. */
export const heldOnPurpose: readonly ChannelPublicationBlockingReason[] = [
  "listing-not-active",
  "seller-unavailable",
  "sold-out",
  "low-stock-withheld",
  "listing-excluded",
  "category-not-allowed",
];

/** The holds of a waiting TCGplayer change that are about one listing and that only the seller can clear. */
export const fixableHolds = [
  ["staged-pending", "other-change-waiting"],
  ["staged-invalid", "price-or-quantity"],
  ["staged-absent", "not-on-channel"],
  ["staged-duplicate", "listed-twice"],
] as const satisfies readonly (readonly [string, ListingToFixReason])[];

export function isListingToFixReason(value: string): value is ListingToFixReason {
  return (listingToFixReasons as readonly string[]).includes(value);
}
