export const channelOrderAttentionReasons = [
  "channel-order-unmapped",
  "channel-order-sale-absent",
  "tcgplayer-order-unmapped",
  "tcgplayer-order-identity-ambiguous",
  "tcgplayer-order-recording-refused",
  "tcgplayer-order-cancelled",
  "tcgplayer-order-in-snapshot-interval",
  "tcgplayer-order-card-unclear",
  "backdated-sale",
  "ebay-order-recording-refused",
  "ebay-order-cancelled",
  "ebay-order-refunded",
  "ebay-order-in-check-interval",
] as const;
export type ChannelOrderAttentionReason = (typeof channelOrderAttentionReasons)[number];
export type ChannelOrderAttention = Readonly<{
  externalOrderReference: string;
  reason: ChannelOrderAttentionReason;
  generation: number;
  openedAt: string;
  affectedLineCount: number;
}>;
export type ChannelOrderAttentionPage = Readonly<{
  items: readonly ChannelOrderAttention[];
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
}>;
