import { createDiscoverySuggestionReader } from "@chase-sets/discovery/server";
import { fetchWithOriginOnlyTrace } from "@chase-sets/observability";
import type { PlatformApiConfig } from "./config";

export function createPlatformDiscoverySuggestionReader(origin: string, timeoutMs: number) {
  return createDiscoverySuggestionReader(origin, fetchWithOriginOnlyTrace, timeoutMs);
}

export function buildDiscoverySuggestionHostPorts({
  discoverySuggestionReaderOrigin,
}: Pick<PlatformApiConfig, "discoverySuggestionReaderOrigin">) {
  return discoverySuggestionReaderOrigin
    ? { suggestionReader: createPlatformDiscoverySuggestionReader(discoverySuggestionReaderOrigin, 5_000) }
    : {};
}
