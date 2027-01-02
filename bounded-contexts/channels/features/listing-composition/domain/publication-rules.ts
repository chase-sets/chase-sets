/** What a channel does with a card in a condition it has no name for; without the setting it is `state`. */
export const channelUnmatchedConditionChoices = ["state", "near-mint", "skip"] as const;
export type ChannelUnmatchedConditionChoice = (typeof channelUnmatchedConditionChoices)[number];

/** Whole cents a seller may set as the lowest price on a channel. */
export const MAX_MINIMUM_PRICE_AMOUNT_MINOR = 100_000_000;

export function isMinimumPriceAmountMinor(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= MAX_MINIMUM_PRICE_AMOUNT_MINOR;
}

export function isUnmatchedConditionChoice(value: unknown): value is ChannelUnmatchedConditionChoice {
  return channelUnmatchedConditionChoices.some((choice) => choice === value);
}
