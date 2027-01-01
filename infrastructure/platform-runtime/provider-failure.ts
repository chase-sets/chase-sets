import type { ProviderAdapterError } from "@chase-sets/http/provider-errors";

/** By fields only this error and its subclasses have, because the scripts that read mcp.ts cannot load the class. */
export const isProviderFailure = (error: unknown): error is ProviderAdapterError =>
  error instanceof Error && "definiteRefusal" in error && "category" in error;

/**
 * Whether the provider may have carried out what it was asked, although it reported no success. Only an answer that
 * refuses the request rules that out, or a setting of ours that kept it from being sent.
 */
export function isProviderOutcomeUnknown(error: ProviderAdapterError): boolean {
  const { category, definiteRefusal, providerCode, providerStatus } = error;
  if (definiteRefusal) return false;
  if (providerCode === "idempotency_conflict") return true;
  if (providerStatus === undefined) return category === "provider_unavailable" || category === "unknown";
  return providerStatus < 400 || providerStatus === 408 || providerStatus === 409 || providerStatus >= 500;
}

/** A provider's code is one short word. Anything else could be text or a secret put in its place. */
const loggableCode = (code: string | undefined) =>
  code === undefined || (/^[\w.-]{1,64}$/u.test(code) && !/_secret_/iu.test(code)) ? code : "[unreadable]";

/** What the log keeps of a provider's failure. Its own words can carry a secret or a buyer's details, so they stay out. */
export const loggableProviderFailure = ({ category, providerStatus, providerCode }: ProviderAdapterError) => ({
  category,
  providerStatus,
  providerCode: loggableCode(providerCode),
});
