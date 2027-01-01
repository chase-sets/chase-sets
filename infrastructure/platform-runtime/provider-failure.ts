import type { ProviderAdapterError } from "@chase-sets/http/provider-errors";
import { stringifyAgentAnswer } from "./agent-answers";

/** By fields only this error and its subclasses have, because the scripts that read mcp.ts cannot load the class. */
export const isProviderFailure = (error: unknown): error is ProviderAdapterError =>
  error instanceof Error && "definiteRefusal" in error && "category" in error;

/** A provider's own words can name its ids, so they are for the log only, and there without a client secret. */
export function loggableProviderFailure({
  name,
  category,
  providerStatus,
  providerCode,
  message,
}: ProviderAdapterError): unknown {
  return JSON.parse(stringifyAgentAnswer({ name, category, providerStatus, providerCode, message }));
}
