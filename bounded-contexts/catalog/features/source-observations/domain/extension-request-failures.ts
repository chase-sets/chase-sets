// The closed set of reasons an operator-extension child job (set names or sealed
// products) can fail with. Each is a code, never provider or seller text, so it is
// safe to store, show to operators and log.
export const extensionRequestFailures = [
  "extension-unavailable",
  "provider-request-failed",
  "provider-response-unqualified",
  "extension-request-stale",
  "provider-collection-incomplete",
] as const;

export type ExtensionRequestFailure = (typeof extensionRequestFailures)[number];

export function isExtensionRequestFailure(value: string | null | undefined): value is ExtensionRequestFailure {
  return extensionRequestFailures.some((failure) => failure === value);
}
