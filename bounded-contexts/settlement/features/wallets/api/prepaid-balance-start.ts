import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  applyKeptWalletFundingFactsAtStart,
  walletFundingRefundHoldOption,
} from "../integrations/wallet-funding-source/wallet-funding-source-projection";
import { createSettlementWalletWriter } from "./balance-credit-hold-port";
import type { WalletFundingRefundAttentionPort } from "./funding-refund-attention-port";

/**
 * Applies the Wallet Funding facts that were kept while Prepaid Balance was turned off. A worker
 * calls it once when it starts, without waiting for it; it does nothing while the setting is still
 * off. `onFailure` is told each account whose facts could not be applied, and why. See
 * `applyKeptWalletFundingFacts` for the rules. Without `fundingRefunds` a kept refund failure
 * waits and credits nothing.
 */
export function applyKeptSettlementWalletFundingFacts(
  pool: PgTransactionalPool,
  fundingRefunds?: Pick<WalletFundingRefundAttentionPort, "refundSettlementHold">,
  onFailure?: (accountId: string, error: unknown) => void,
) {
  return applyKeptWalletFundingFactsAtStart(createSettlementWalletWriter(pool), pool, {
    ...walletFundingRefundHoldOption(fundingRefunds),
    ...(onFailure ? { onFailure } : {}),
  });
}
