import { createDiscoverySuggestionReader } from "@chase-sets/discovery/server";
import { fetchWithOriginOnlyTrace } from "@chase-sets/observability";

export function createPlatformDiscoverySuggestionReader(origin: string, timeoutMs: number) {
  return createDiscoverySuggestionReader(origin, fetchWithOriginOnlyTrace, timeoutMs);
}
