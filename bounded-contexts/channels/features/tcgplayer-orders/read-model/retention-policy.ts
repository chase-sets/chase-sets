import type { BcRetentionExemption } from "@chase-sets/bounded-context-module";

export const tcgplayerLineCardRetention: readonly BcRetentionExemption[] = [
  {
    tableName: "channel_tcgplayer_photo_listings",
    owner: "channels",
    reason:
      "An order can arrive long after its listing ended, and only this row says which card that listing sold. The row names no buyer.",
  },
  {
    tableName: "channel_order_line_cards",
    owner: "channels",
    reason:
      "Which card an order line was. It stays as long as the recorded order, which is read again when TCGplayer changes it, and Inventory may still hold stock for it. The row names no buyer.",
  },
];
