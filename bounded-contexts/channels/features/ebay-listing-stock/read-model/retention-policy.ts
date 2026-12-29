import type { BcRetentionExemption } from "@chase-sets/bounded-context-module";

const removal =
  "The channels.ebay-listing-stock job removes it once its connection has ended, and what became of a listing 90 days after it was confirmed.";
export const ebayListingStockRetention: readonly BcRetentionExemption[] = [
  { tableName: "channels_ebay_stock_runs", owner: "channels", reason: removal },
  { tableName: "channels_ebay_listing_stock", owner: "channels", reason: removal },
];
