import type { BcRetentionExemption } from "@chase-sets/bounded-context-module";

export const ebayCardOriginRetention: readonly BcRetentionExemption[] = [
  {
    tableName: "channels_ebay_card_origins",
    owner: "channels",
    reason:
      "A card can be put on sale long after it was added, so the row stays with the account. The channels.ebay-card-origins job removes it once the account is closed, and the eBay listing's number once the seller's eBay account is forgotten.",
  },
];
