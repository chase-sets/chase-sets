/** What is left unspent of one captured funding, as Settlement's Wallet holds it. */
export type PrepaidHolding = Readonly<{ fundingId: string; remainingAmount: string }>;

/**
 * Settlement's record of an account's added money, read from the Wallet stream. Every funding the
 * Wallet was credited with is listed, also one with nothing left, because a funding that is not
 * listed counts as money still on its way.
 */
export interface PrepaidHoldingsReader {
  read(accountId: string): Promise<readonly PrepaidHolding[]>;
}
