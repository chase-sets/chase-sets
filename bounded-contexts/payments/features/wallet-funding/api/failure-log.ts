import { ProviderAdapterError } from "@chase-sets/http/provider-errors";

/** Logs a failure by what identifies it. A provider's message can carry secrets, so no message is logged. */
export function logWalletFundingFailure(what: string, error: unknown, fundingId?: string) {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  console.warn(`[payments] ${what}`, {
    ...(fundingId ? { fundingId } : {}),
    error: error instanceof Error ? error.name : typeof error,
    ...(typeof code === "string" && /^[A-Za-z0-9_]{1,48}$/.test(code) ? { code } : {}),
    ...(error instanceof ProviderAdapterError
      ? { category: error.category, providerStatus: error.providerStatus ?? null }
      : {}),
  });
}
