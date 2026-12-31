import type { BcRetentionExemption } from "@chase-sets/bounded-context-module";

export const ebayListingPhotoRetention: readonly BcRetentionExemption[] = [
  {
    tableName: "channels_ebay_listing_photos",
    owner: "channels",
    reason:
      "The channels.ebay-listing-photos job removes a row once its connection has ended or its card is no longer kept, and 90 days after the photos were asked for.",
  },
];
