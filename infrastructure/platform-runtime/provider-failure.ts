import type { ProviderAdapterError } from "@chase-sets/http/provider-errors";

/** By fields only this error and its subclasses have, because the scripts that read mcp.ts cannot load the class. */
export const isProviderFailure = (error: unknown): error is ProviderAdapterError =>
  error instanceof Error && "definiteRefusal" in error && "category" in error;

/** What the log keeps of a provider's failure. Its own words can carry a secret or a buyer's details, so they stay out. */
export const loggableProviderFailure = ({ category, providerStatus, providerCode }: ProviderAdapterError) => ({
  category,
  providerStatus,
  providerCode,
});
