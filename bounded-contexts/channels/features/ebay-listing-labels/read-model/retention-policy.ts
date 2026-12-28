import type { BcRetentionExemption } from "@chase-sets/bounded-context-module";

const removal =
  "The channels.ebay-listing-labels job removes it once its connection has ended, and what became of a label 90 days after it was last asked for.";
export const ebayListingLabelRetention: readonly BcRetentionExemption[] = [
  { tableName: "channels_ebay_label_runs", owner: "channels", reason: removal },
  { tableName: "channels_ebay_listing_labels", owner: "channels", reason: removal },
];
