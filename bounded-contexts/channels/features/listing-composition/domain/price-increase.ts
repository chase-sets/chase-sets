export const MAX_PRICE_INCREASE_PERCENT = 100;

/** The channel's price for a Chase Sets price, rounded to the nearest cent; `null` is the same price. */
export function applyChannelPriceIncrease(amountMinor: number, percent: number | null): number {
  if (percent === null) return amountMinor;
  return Number((BigInt(amountMinor) * BigInt(100 + percent) + 50n) / 100n);
}
