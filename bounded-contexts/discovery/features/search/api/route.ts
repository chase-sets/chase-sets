import { Hono } from "hono";
import { t } from "@chase-sets/localization";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { DiscoveryItemSearchServices } from "./runtime";
import type { DiscoveryMarketActivityFilter } from "../read-model/queries";
import { truncateDiscoverySearchQuery, truncateDiscoverySearchSuggestionQuery } from "../domain/normalization";

const MAX_CARD_VARIANT_ITEMS = 250;

export function discoveryItemSearchRoutes(services: DiscoveryItemSearchServices) {
  const app = new Hono<AuthenticatedApiEnv>();

  app.get("/suggest", async (c) => {
    const query = truncateDiscoverySearchSuggestionQuery(preferredQueryValue(c.req.url, "q") ?? "");
    if (!query.trim()) {
      return c.json({ items: [], count: 0 });
    }

    const requestedLimit = Number.parseInt(preferredQueryValue(c.req.url, "limit") ?? "", 10);
    const items = await services.suggestItems(query, Number.isFinite(requestedLimit) ? requestedLimit : undefined, {
      signal: c.req.raw.signal,
    });

    return c.json({ items, count: items.length });
  });

  app.get("/bulk-cart-preview", async (c) => {
    const params = searchParamsFromRequest(c.req.url, c.req.query.bind(c.req));
    const result = await services.previewBulkAdd(params);

    return c.json(result);
  });

  app.get("/card-variants", async (c) => {
    const ids = (preferredQueryValue(c.req.url, "catalogItemIds") ?? "").split(",").map((id) => id.trim());
    const catalogItemIds = [...new Set(ids.filter(Boolean))];
    if (catalogItemIds.length === 0 || catalogItemIds.length > MAX_CARD_VARIANT_ITEMS) {
      const message = t("discovery.features.search.api.route.card.variants.count");
      return c.json({ error: { code: "validation_failed", message } }, 400);
    }

    const items = await services.listCardVariants(catalogItemIds);
    c.header("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    return c.json({ items });
  });

  app.get("/", async (c) => {
    const params = searchParamsFromRequest(c.req.url, c.req.query.bind(c.req));

    const result = await services.searchItems(params, {
      signal: c.req.raw.signal,
      correlationId: c.var.context?.trace?.traceId,
    });

    const actor = c.var.actor;
    const context = c.var.context;
    if (actor && !actor.agentGrant && context) {
      try {
        await services.publishSearchOutcome?.({
          accountId: actor.accountId,
          sessionId: actor.sessionId,
          context,
        });
      } catch {
        // Lifecycle publication must not turn a successful
        // search response into a failed request.
      }
    }

    return c.json({
      items: result.items,
      facets: result.facets,
      category_counts: result.category_counts,
      total: result.total,
      count: result.items.length,
      nextCursor: result.nextCursor,
      retrievalMode: result.retrievalMode,
      lexicalCount: result.lexicalCount,
      queryHash: result.queryHash,
      resultSetKey: result.resultSetKey,
      ...(result.cursorState === "restarted" ? { cursorRestarted: true as const } : {}),
      ...(result.interpretation ? { interpretation: result.interpretation } : {}),
    });
  });

  return app;
}

function preferredQueryValue(requestUrl: string, name: string): string | undefined {
  const rawQuery = new URL(requestUrl).search.slice(1);
  const pairs = rawQuery ? rawQuery.split("&") : [];
  const decoded: { key: string; value: string }[] = [];
  for (const pair of pairs) {
    const separator = pair.indexOf("=");
    const rawKey = separator < 0 ? pair : pair.slice(0, separator);
    const rawValue = separator < 0 ? "" : pair.slice(separator + 1);
    const value = decodeQueryComponent(rawValue);
    if (rawKey === name) return value;
    decoded.push({ key: decodeQueryComponent(rawKey), value });
  }
  return decoded.find((entry) => entry.key === name)?.value;
}

function decodeQueryComponent(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return value;
  }
}

function searchParamsFromRequest(requestUrl: string, query: (name: string) => string | undefined) {
  const url = new URL(requestUrl);
  const search = query("search");
  const category = query("category");
  const tag = query("tag");
  const blueprintId = query("blueprintId");
  const language = query("language");
  const marketActivity = normalizeMarketActivity(query("marketActivity"));
  const priceMin = normalizePriceAmount(query("priceMin"));
  const priceMax = normalizePriceAmount(query("priceMax"));
  const inStock = query("inStock") === "true";
  const sort = query("sort");
  const limit = query("limit");
  const offset = query("offset");
  const cursor = query("cursor");
  const includeTotal = query("includeTotal");

  return {
    search: search ? truncateDiscoverySearchQuery(search) : undefined,
    category: category || undefined,
    tag: tag || undefined,
    blueprintId: blueprintId || undefined,
    language: language || undefined,
    marketActivity,
    priceMin,
    priceMax,
    inStock,
    sort: sort || undefined,
    status: "active",
    limit: limit ? Number.parseInt(limit, 10) : undefined,
    offset: offset ? Number.parseInt(offset, 10) : undefined,
    cursor: cursor || undefined,
    includeTotal: includeTotal === "true",
    interpreted: url.searchParams.has("interpreted") || undefined,
    fieldFilters: readFieldFilters(url.searchParams),
    referenceFilters: readReferenceFilters(url.searchParams),
    dimensionFilters: readDimensionFilters(url.searchParams),
  };
}

function normalizeMarketActivity(value: string | undefined): DiscoveryMarketActivityFilter | undefined {
  return value === "listings" || value === "offers" || value === "any" ? value : undefined;
}

function normalizePriceAmount(value: string | undefined): string | undefined {
  const amount = value?.trim();
  if (!amount || !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(amount)) {
    return undefined;
  }

  return amount;
}

function readFieldFilters(searchParams: URLSearchParams) {
  return [...searchParams.entries()]
    .filter(([key]) => key.startsWith("field."))
    .map(([key, value]) => ({
      fieldId: key.slice("field.".length),
      value,
    }))
    .filter((filter) => filter.fieldId.length > 0 && filter.value.length > 0);
}

function readReferenceFilters(searchParams: URLSearchParams) {
  return [...searchParams.entries()]
    .filter(([key]) => key.startsWith("reference."))
    .map(([key, value]) => ({
      typeKey: key.slice("reference.".length),
      referenceId: value,
    }))
    .filter((filter) => filter.typeKey.length > 0 && filter.referenceId.length > 0);
}

function readDimensionFilters(searchParams: URLSearchParams) {
  return [...searchParams.entries()]
    .filter(([key]) => key.startsWith("dimension."))
    .map(([key, value]) => ({
      dimensionId: key.slice("dimension.".length),
      optionId: value,
    }))
    .filter((filter) => filter.dimensionId.length > 0 && filter.optionId.length > 0);
}
