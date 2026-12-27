import type { WalletServices } from "./runtime";

export type PrepaidAttentionPage = Readonly<{
  limit?: number;
  offset?: number;
  heldOffset?: number;
  failingOffset?: number;
  actionsOffset?: number;
}>;

/**
 * What an operator reads about Prepaid Balance work across accounts, in the one shape the API route
 * and the MCP tool both answer with: open refund and dispute items, kept Wallet Funding facts that
 * are held or keep failing, and what operators did to kept facts.
 */
export async function readPrepaidAttention(
  services: Pick<WalletServices, "listOpenPrepaidItems" | "prepaidBalanceEnabled">,
  page: PrepaidAttentionPage,
) {
  const result = await services.listOpenPrepaidItems(page);
  return {
    prepaid_balance_enabled: services.prepaidBalanceEnabled(),
    kept_funding_fact_count: result.kept_funding_fact_count,
    held_funding_fact_count: result.held_funding_fact_count,
    held_funding_facts: result.held_funding_facts,
    failing_funding_fact_count: result.failing_funding_fact_count,
    failing_funding_facts: result.failing_funding_facts,
    kept_funding_fact_action_count: result.kept_funding_fact_action_count,
    kept_funding_fact_actions: result.kept_funding_fact_actions,
    items: result.items,
    total: result.total,
    count: result.items.length,
  };
}
