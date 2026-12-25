import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { applyKeptWalletFundingFactsAtStart } from "../integrations/wallet-funding-source/wallet-funding-source-projection";
import { createSettlementWalletWriter } from "./balance-credit-hold-port";

/**
 * Applies the Wallet Funding facts that were kept while Prepaid Balance was turned off. A worker
 * calls it once when it starts; it does nothing while the setting is still off. See
 * `applyKeptWalletFundingFacts` for the rules.
 */
export function applyKeptSettlementWalletFundingFacts(pool: PgTransactionalPool) {
  return applyKeptWalletFundingFactsAtStart(createSettlementWalletWriter(pool), pool);
}
