import type { TaxQuoteResolver } from "./tax-quote";

export const productionTaxQuoteProviderMissingMessage =
  "TAX_PROVIDER_BACKED_QUOTES_REQUIRED=true but no production tax quote provider is configured. Compose a provider-backed TaxQuoteResolver before collecting sales tax, or set the flag false only if Tax readiness confirms no jurisdiction requires collection.";

/**
 * Ordering quotes zero tax when a host supplies no resolver. Every host that can create orders spreads this port, so
 * that once production requires provider-backed quotes, an order without one is refused instead of stored untaxed.
 */
export function createTaxQuoteHostPort(
  config: Readonly<{ deploymentEnvironment?: string | null; taxProviderBackedQuotesRequired?: boolean }>,
): Readonly<{ taxQuoteResolver?: TaxQuoteResolver }> {
  if (config.deploymentEnvironment !== "production" || !config.taxProviderBackedQuotesRequired) return {};
  return {
    taxQuoteResolver: {
      async quoteTax() {
        throw new Error(productionTaxQuoteProviderMissingMessage);
      },
    },
  };
}
