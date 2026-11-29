import type { DiscoverySearchSuggestion } from "../../../support/client-support/contracts";
import { clampDiscoverySearchSuggestionLimit } from "../domain/normalization";

const SUGGESTION_PATH = "/api/marketplace/items/suggest";

export function createDiscoverySuggestionReader(origin: string, send: (request: Request) => Promise<Response>) {
  const destination = URL.parse(origin);
  if (
    !destination ||
    destination.href !== `${destination.origin}/` ||
    !["http:", "https:"].includes(destination.protocol)
  ) {
    throw new Error("Invalid Discovery suggestion reader origin");
  }

  return async function readSuggestions(query: string, limit?: number): Promise<DiscoverySearchSuggestion[]> {
    const url = new URL(SUGGESTION_PATH, destination);
    const boundedLimit = clampDiscoverySearchSuggestionLimit(limit);
    url.searchParams.set("q", query);
    url.searchParams.set("limit", String(boundedLimit));

    try {
      const response = await send(
        new Request(url, { credentials: "omit", redirect: "error", headers: { accept: "application/json" } }),
      );
      const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (response.status !== 200 || mediaType !== "application/json") {
        throw new Error();
      }

      const document: unknown = await response.json();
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
  const { catalogItemId, title, subtitle, slug, category } = value;
  if (
    typeof catalogItemId !== "string" ||
    typeof title !== "string" ||
    (subtitle !== null && typeof subtitle !== "string") ||
    typeof slug !== "string" ||
    (category !== null && typeof category !== "string")
  ) {
    throw new Error();
  }
  return { catalogItemId, title, subtitle, slug, category };
}
