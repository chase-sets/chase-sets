import type { DiscoverySearchSuggestion } from "../../../support/client-support/contracts";
import { clampDiscoverySearchSuggestionLimit } from "../domain/normalization";

const SUGGESTION_PATH = "/api/marketplace/items/suggest";
const MARKETPLACE_CALLER_TIMEOUT_MS = 10_000;

export function createDiscoverySuggestionReader(
  origin: string,
  send: (request: Request) => Promise<Response>,
  timeoutMs: number,
) {
  const destination = URL.parse(origin);
  if (
    !destination ||
    destination.href !== `${destination.origin}/` ||
    !["http:", "https:"].includes(destination.protocol)
  ) {
    throw new Error("Invalid Discovery suggestion reader origin");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs >= MARKETPLACE_CALLER_TIMEOUT_MS) {
    throw new Error("Invalid Discovery suggestion reader timeout");
  }

  return async function readSuggestions(
    query: string,
    limit?: number,
    options?: Readonly<{ signal: AbortSignal }>,
  ): Promise<DiscoverySearchSuggestion[]> {
    const url = new URL(SUGGESTION_PATH, destination);
    const boundedLimit = clampDiscoverySearchSuggestionLimit(limit);
    url.searchParams.set("q", query);
    url.searchParams.set("limit", String(boundedLimit));

    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options ? AbortSignal.any([options.signal, deadline]) : deadline;
    try {
      signal.throwIfAborted();
      const response = await send(
        new Request(url, { credentials: "omit", redirect: "error", headers: { accept: "application/json" }, signal }),
      );
      const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (response.status !== 200 || mediaType !== "application/json") {
        throw new Error();
      }

      const document: unknown = await response.json();
      signal.throwIfAborted();
      if (
        !isRecord(document) ||
        !Array.isArray(document.items) ||
        document.items.length !== document.count ||
        document.items.length > boundedLimit
      ) {
        throw new Error();
      }
      return document.items.map(readSuggestion);
    } catch {
      throw new Error("Discovery suggestion reader returned no usable response");
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSuggestion(value: unknown): DiscoverySearchSuggestion {
  if (!isRecord(value)) {
    throw new Error();
  }
  // A reader released before this field existed leaves it out.
  const { catalogItemId, title, subtitle, slug, category, cardVariant = null } = value;
  if (
    typeof catalogItemId !== "string" ||
    typeof title !== "string" ||
    (subtitle !== null && typeof subtitle !== "string") ||
    typeof slug !== "string" ||
    (category !== null && typeof category !== "string") ||
    (cardVariant !== null && typeof cardVariant !== "string")
  ) {
    throw new Error();
  }
  return { catalogItemId, title, subtitle, slug, category, cardVariant };
}
