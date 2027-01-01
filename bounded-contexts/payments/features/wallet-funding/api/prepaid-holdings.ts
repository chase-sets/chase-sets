import { PaymentsDomainError } from "../../../support/runtime-support/common";
import { logWalletFundingFailure } from "./failure-log";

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

/** The longest a request waits to learn what an account holds. */
const BALANCE_DEADLINE_MS = 5_000;

export const balanceUnavailable = () =>
  new PaymentsDomainError("funding_balance_unavailable", "funding_balance_unavailable");

/** Looks at what an account holds. A look that fails or takes too long is logged and refuses the request. */
export async function lookAtBalance<T>(look: () => Promise<T>, fundingId?: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error("no answer in time"), { code: "balance_read_timeout" })),
      BALANCE_DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([look(), late]);
  } catch (error) {
    if (error instanceof PaymentsDomainError) throw error;
    logWalletFundingFailure("what an account holds could not be read, so it cannot add funds now", error, fundingId);
    throw balanceUnavailable();
  } finally {
    clearTimeout(timer);
  }
}
