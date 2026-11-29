import { createDiscoverySuggestionReader } from "@chase-sets/discovery/server";
import { fetchWithoutTraceBaggage } from "@chase-sets/observability";

export function createPlatformDiscoverySuggestionReader(origin: string, timeoutMs: number) {
  return createDiscoverySuggestionReader(origin, fetchWithoutTraceBaggage, timeoutMs);
}
