import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { getApplicableProductSelectionOptions } from "@chase-sets/product-selection";
import type { DiscoveryDisplayBadge } from "../../../support/client-support/contracts";
import {
  buildSimpleSearchQuery,
  foldSearchDiacritics,
  normalizeSimpleSearchText,
  truncateDiscoverySearchQuery,
} from "../domain/normalization";
import type { QueryVocabulary } from "../domain/query-vocabulary-policy";
import { buildSearchSynonymQueries, type SearchSynonymQueries } from "../domain/search-synonyms";
import type { ProtectedSearchToken } from "../domain/protected-search-tokens";
import {
  buildSpellingCorrectionQueries,
  protectedSearchQuery,
  type SearchCorrectionBudget,
  type SearchCorrectionTerms,
} from "../domain/spelling-correction";
import type { SearchInterpretationVocabulary } from "../domain/search-interpretation";
import type { ProductApplicabilityClause, ProductSchema } from "../../../support/client-support/contracts";
import {
  buyerVisibleListingPredicateSql,
  buyerVisibleListingQuantitySql,
  buyerVisibleOfferPredicateSql,
} from "../../../support/market-support/listing-visibility";
import { cardVariantColumnSql } from "./card-variant";
import type { SearchFacetCache, SearchFacets } from "./search-facet-cache";
import { dimensionFacetValueOrderSql, facetGroupDecisionPriority, fieldFacetValueOrderSql } from "./facet-ordering";

const FACET_VALUE_LIMIT = 50;
const FACET_GROUP_LIMIT = 10;
const RELEVANCE_CURSOR_VERSION = 2;
const SELECTED_PRICE_CURSOR_VERSION = 2;
const EXPLICIT_SORTS = new Set(["title_asc", "title_desc", "newest", "price_asc", "price_desc"]);
function searchItemColumns(marketAlias: string = "") {
  return `catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, display_badges, description_i18n, description, blueprint_id, blueprint_name, status, category_names, category_slugs, tags, image_urls, product_asset_sets, image_fallback, ${marketAlias}lowest_price_amount::text AS lowest_price_amount, ${marketAlias}lowest_price_currency_code, ${marketAlias ? `${marketAlias}total_visible_quantity AS visible_quantity` : "visible_quantity"}, updated_at`;
}

// Exact identity normalization uses explicit code points so it never depends on the
// database's LC_CTYPE. Each range is a subset of what the oracle
// `normalizeSimpleSearchText(value).toLowerCase()` folds, so SQL equality may be
// stricter than the oracle but never looser: marks fold only after these Latin
// letters (Japanese dakuten/handakuten survive), only these punctuation, space, and
// control runs become one space, and lowercasing is ASCII-only. Both sides compare in
// NFD, which canonical equivalence makes as exact as recomposing to NFC, at less cost.
const LATIN_BASE_LETTERS = String.raw`A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF`;
const LATIN_COMBINING_MARKS = String.raw`\u0300-\u036F`;
const IDENTITY_SEPARATORS = String.raw`\u0001-\u002F\u003A-\u0040\u005B-\u0060\u007B-\u00A9\u00AB-\u00B1\u00B4\u00B6-\u00B8\u00BB\u00BF\u00D7\u00F7\u2000-\u206F\u3000-\u3004\u3008-\u3020\u3030\u303D-\u303F\u309B\u309C\u30A0\u30FB\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65`;

export type DiscoverySearchCursorState = "fresh" | "cursor" | "restarted";

export type DiscoverySearchParams = {
  search?: string;
  category?: string;
  categories?: readonly string[];
  tag?: string;
  blueprintId?: string;
  language?: string;
  status?: string;
  marketActivity?: DiscoveryMarketActivityFilter;
  priceMin?: string;
  priceMax?: string;
  priceCurrency?: string;
  inStock?: boolean;
  fieldFilters?: readonly DiscoveryFieldFilter[];
  referenceFilters?: readonly DiscoveryReferenceFilter[];
  dimensionFilters?: readonly DiscoveryDimensionFilter[];
  sort?: string;
  limit?: number;
  offset?: number;
  cursor?: string;
  includeTotal?: boolean;
  /** The request already carries a Search Interpretation (canonical URL marker); never interpret again. */
  interpreted?: boolean;
};

export type DiscoveryFieldFilter = Readonly<{ fieldId: string; value: string }>;
export type DiscoveryReferenceFilter = Readonly<{ typeKey: string; referenceId: string }>;
export type DiscoveryDimensionFilter = Readonly<{ dimensionId: string; optionId: string }>;
export type DiscoveryMarketActivityFilter = "listings" | "offers" | "any";
export type DiscoveryFacetKind = "field" | "reference" | "dimension";
export type DiscoveryFacetGroup = Readonly<{
  id: string;
  kind: DiscoveryFacetKind;
  label: string;
  values: readonly DiscoveryFacetValue[];
}>;
export type DiscoveryFacetValue = Readonly<{
  id: string;
  label: string;
  count: number;
  selected: boolean;
}>;
export type DiscoveryCategoryCount = Readonly<{ slug: string; count: number }>;
export type ListResult<T> = {
  items: T[];
  facets: DiscoveryFacetGroup[];
  category_counts: DiscoveryCategoryCount[];
  total: number | null;
  nextCursor: string | null;
};

export type DiscoverySemanticSearchItem = Readonly<{
  item: DiscoverySearchItemRow;
  similarity: number;
}>;

export type DiscoveryBulkCartPreviewLine = Readonly<{
  catalog_item_id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  /** The card's printing, as on a search item. */
  card_variant: string | null;
  image_url: string | null;
  image_srcset: string | null;
  image_loading_url: string | null;
  image_loading_alt: string | null;
  image_loading_srcset: string | null;
  product_id: string;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  quantity: number;
}>;

export type DiscoveryBulkCartPreviewSkippedItem = Readonly<{
  catalog_item_id: string;
  slug: string;
  title: string;
  card_variant: string | null;
  reason: "product-options-required" | "invalid-product-selection";
  message: string;
}>;

export type DiscoveryBulkCartPreview = Readonly<{
  totalMatches: number | null;
  eligibleCount: number;
  skippedCount: number;
  overLimit: boolean;
  limit: number;
  lines: DiscoveryBulkCartPreviewLine[];
  skippedItems: DiscoveryBulkCartPreviewSkippedItem[];
}>;

export type DiscoverySearchItemRow = Readonly<{
  catalog_item_id: string;
  slug: string;
  language_code: string;
  title_i18n: unknown;
  title: string;
  subtitle_i18n: unknown;
  subtitle: string | null;
  display_badges: readonly DiscoveryDisplayBadge[];
  card_variant: string | null;
  description_i18n: unknown;
  description: string;
  blueprint_id: string | null;
  blueprint_name: string | null;
  status: string;
  category_names: unknown;
  category_slugs: unknown;
  tags: unknown;
  image_urls: unknown;
  product_asset_sets: unknown;
  image_fallback: unknown;
  market_summary: Readonly<{
    lowest_price_amount: string | null;
    lowest_price_currency_code?: string | null;
    active_listing_count: number;
    total_visible_quantity: number;
  }> | null;
  updated_at: string;
  search_rank?: string | number | null;
  search_base_match?: boolean | null;
}>;

type BaseDiscoverySearchItemRow = Omit<DiscoverySearchItemRow, "market_summary">;
type SearchIndexItemRow = BaseDiscoverySearchItemRow & {
  lowest_price_amount: string | null;
  lowest_price_currency_code: string | null;
  visible_quantity: number | null;
  search_exact_tier?: number | null;
  search_title_identity?: string | null;
};

function listingSummarySql(condition: string) {
  return `WITH startable_listing AS (
       SELECT listing.catalog_catalog_item_id, listing.price_amount, listing.price_currency_code,
         ${buyerVisibleListingQuantitySql("listing")} AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account ON account.account_id = listing.account_id
       WHERE ${buyerVisibleListingPredicateSql("listing", "account")}
         ${condition}
     )
     SELECT catalog_catalog_item_id,
       CASE WHEN COUNT(DISTINCT price_currency_code) = 1
         THEN MIN(price_amount::numeric) ELSE NULL END AS lowest_price_amount,
       CASE WHEN COUNT(DISTINCT price_currency_code) = 1
         THEN MIN(price_currency_code) ELSE NULL END AS lowest_price_currency_code,
       COUNT(*)::integer AS active_listing_count,
       SUM(visible_quantity)::integer AS total_visible_quantity
     FROM startable_listing GROUP BY catalog_catalog_item_id`;
}

async function getMarketSummariesForItems(
  db: PgQueryable,
  itemIds: readonly string[],
  dimensionFilters: DiscoverySearchParams["dimensionFilters"],
) {
  if (itemIds.length === 0) {
    return new Map<string, DiscoverySearchItemRow["market_summary"]>();
  }

  const result = await db.query<{
    catalog_catalog_item_id: string;
    lowest_price_amount: string | null;
    lowest_price_currency_code: string | null;
    active_listing_count: number;
    total_visible_quantity: number;
  }>(
    listingSummarySql(`AND listing.catalog_catalog_item_id = ANY($1::text[])
      ${selectedOptionMatchSql("listing", groupDimensionFilters(dimensionFilters), 2)}`),
    [itemIds, ...selectedOptionMatchValues(groupDimensionFilters(dimensionFilters))],
  );

  return new Map(
    result.rows.map((row) => [
      row.catalog_catalog_item_id,
      {
        lowest_price_amount: row.lowest_price_amount,
        lowest_price_currency_code: row.lowest_price_currency_code,
        active_listing_count: row.active_listing_count,
        total_visible_quantity: row.total_visible_quantity,
      },
    ]),
  );
}

type SearchFilterBuildOptions = Readonly<{
  excludeFacet?: Readonly<{ kind: DiscoveryFacetKind | "category"; id: string }>;
  itemAlias?: string;
  firstParamIndex?: number;
  searchQueries?: SearchSynonymQueries;
  protectedQuery?: string;
}>;

type BuiltSearchFilter = Readonly<{
  from: string;
  marketAlias: string;
  conditions: string[];
  values: unknown[];
  where: string;
  nextParamIndex: number;
  englishSearchParamIndex: number | null;
  simpleSearchParamIndex: number | null;
  queryFunction: "plainto_tsquery" | "to_tsquery";
}>;

export function normalizeCategorySet(categories: DiscoverySearchParams["categories"]): string[] {
  return [...new Set((categories ?? []).map((category) => category.trim()).filter(Boolean))].sort();
}

function facetElementMatchSql(column: string, idKey: string, valueKey: string, firstParamIndex: number): string {
  return `EXISTS (
         SELECT 1
         FROM jsonb_array_elements(${column}) AS facet(value)
         WHERE facet.value->>'${idKey}' = $${firstParamIndex}
           AND facet.value->>'${valueKey}' = ANY($${firstParamIndex + 1}::text[])
       )`;
}

function buildSearchFilter(params: DiscoverySearchParams, options: SearchFilterBuildOptions = {}): BuiltSearchFilter {
  const queryFunction = options.searchQueries?.expanded ? "to_tsquery" : "plainto_tsquery";
  const conditions: string[] = [];
  const values: unknown[] = [];
  let paramIndex = options.firstParamIndex ?? 1;
  const itemColumn = (name: string) => (options.itemAlias ? `${options.itemAlias}.${name}` : name);
  const dimensionFilterGroups = marketDimensionFilterGroups(
    groupDimensionFilters(params.dimensionFilters),
    options.excludeFacet,
  );
  const marketAlias =
    dimensionFilterGroups.size > 0 &&
    (params.priceMin !== undefined ||
      params.priceMax !== undefined ||
      params.inStock ||
      params.sort === "price_asc" ||
      params.sort === "price_desc")
      ? "selected_market."
      : "";
  const marketColumn = (name: string) =>
    marketAlias ? `${marketAlias}${name === "visible_quantity" ? "total_visible_quantity" : name}` : itemColumn(name);
  const normalizedCategories = normalizeCategorySet(params.categories);
  // Compares the stored elements of one filter group with the selected values.
  const pushFacetGroupElements = (
    column: string,
    idKey: string,
    valueKey: string,
    id: string,
    selected: readonly string[],
  ) => {
    conditions.push(facetElementMatchSql(itemColumn(column), idKey, valueKey, paramIndex));
    values.push(id, selected);
    paramIndex += 2;
  };
  // One condition per field or reference group, the same in every statement, so
  // each can use the token index on its column and the planner has the tokens'
  // statistics.
  const pushFacetGroupMatch = (
    column: string,
    idKey: string,
    valueKey: string,
    id: string,
    selected: readonly string[],
  ) => {
    const tokens = selected.map((value) => facetToken(id, value));
    if (tokens.includes(null)) {
      // The index holds no text this long, so compare the stored elements themselves.
      pushFacetGroupElements(column, idKey, valueKey, id, selected);
      return;
    }
    conditions.push(
      `discovery_search_facet_tokens(${itemColumn(column)}, '${idKey}', '${valueKey}') && $${paramIndex}::text[]`,
    );
    values.push(tokens);
    paramIndex++;
  };
  const hasPriceBounds = params.priceMin !== undefined || params.priceMax !== undefined;

  conditions.push(`${itemColumn("status")} = $${paramIndex}`);
  values.push(params.status ?? "active");
  paramIndex++;

  let englishSearchParamIndex: number | null = null;
  let simpleSearchParamIndex: number | null = null;

  if (params.search) {
    englishSearchParamIndex = paramIndex;
    values.push(options.searchQueries?.english ?? foldSearchDiacritics(params.search));
    paramIndex++;
    simpleSearchParamIndex = paramIndex;
    // Product-contents text is folded into the item's own tsvector at projection
    // time (weight D), so a container matched only by its contained items is
    // satisfiable purely through the two GIN-indexed @@ predicates. No correlated
    // EXISTS over discovery_search_product_contents — that disjunct defeated the
    // GIN bitmap scan and forced a per-row probe of every active item.
    conditions.push(
      `(${itemColumn("search_text")} @@ ${queryFunction}('english', $${englishSearchParamIndex}) OR ${itemColumn("search_text_simple")} @@ ${queryFunction}('simple', $${simpleSearchParamIndex}))`,
    );
    values.push(options.searchQueries?.simple ?? buildSimpleSearchQuery(params.search));
    paramIndex++;
  }

  if (normalizedCategories.length > 0 && options.excludeFacet?.kind !== "category") {
    conditions.push(
      `(${itemColumn("category_names")} ?| $${paramIndex}::text[] OR ${itemColumn("category_slugs")} ?| $${paramIndex}::text[])`,
    );
    values.push(normalizedCategories);
    paramIndex++;
  } else if (params.category && options.excludeFacet?.kind !== "category") {
    conditions.push(
      `(${itemColumn("category_names")} @> $${paramIndex}::jsonb OR ${itemColumn("category_slugs")} @> $${paramIndex}::jsonb)`,
    );
    values.push(JSON.stringify([params.category]));
    paramIndex++;
  }

  if (params.tag) {
    conditions.push(`${itemColumn("tags")} @> $${paramIndex}::jsonb`);
    values.push(JSON.stringify([params.tag]));
    paramIndex++;
  }

  if (params.blueprintId) {
    conditions.push(`${itemColumn("blueprint_id")} = $${paramIndex}`);
    values.push(params.blueprintId);
    paramIndex++;
  }

  if (params.language) {
    conditions.push(`${itemColumn("language_code")} = $${paramIndex}`);
    values.push(params.language);
    paramIndex++;
  }

  const priceCurrencyParamIndex = params.priceCurrency !== undefined && hasPriceBounds ? paramIndex++ : null;
  if (priceCurrencyParamIndex !== null) {
    values.push(params.priceCurrency);
  }

  if (params.priceMin !== undefined) {
    const amount = marketColumn("lowest_price_amount");
    conditions.push(
      priceCurrencyParamIndex === null
        ? `${amount} >= $${paramIndex}::numeric`
        : `(${marketColumn("lowest_price_currency_code")} IS DISTINCT FROM $${priceCurrencyParamIndex} OR ${amount} IS NULL OR ${amount} >= $${paramIndex}::numeric)`,
    );
    values.push(params.priceMin);
    paramIndex++;
  }

  if (params.priceMax !== undefined) {
    const amount = marketColumn("lowest_price_amount");
    conditions.push(
      priceCurrencyParamIndex === null
        ? `${amount} <= $${paramIndex}::numeric`
        : `(${marketColumn("lowest_price_currency_code")} IS DISTINCT FROM $${priceCurrencyParamIndex} OR ${amount} IS NULL OR ${amount} <= $${paramIndex}::numeric)`,
    );
    values.push(params.priceMax);
    paramIndex++;
  }

  if (params.inStock) {
    conditions.push(`${marketColumn("visible_quantity")} > 0`);
  }

  for (const [fieldId, selectedValues] of groupFieldFilters(params.fieldFilters).entries()) {
    if (options.excludeFacet?.kind === "field" && options.excludeFacet.id === fieldId) {
      continue;
    }

    pushFacetGroupMatch("field_filter_values", "fieldId", "value", fieldId, selectedValues);
  }

  for (const [typeKey, selectedReferenceIds] of groupReferenceFilters(params.referenceFilters).entries()) {
    if (options.excludeFacet?.kind === "reference" && options.excludeFacet.id === typeKey) {
      continue;
    }

    pushFacetGroupMatch("reference_filter_values", "typeKey", "referenceId", typeKey, selectedReferenceIds);
  }

  for (const [dimensionId, selectedOptionIds] of dimensionFilterGroups.entries()) {
    if (options.excludeFacet?.kind === "dimension" && options.excludeFacet.id === dimensionId) {
      continue;
    }

    // Whole games share their dimension values, so each distinct list is compared once and the
    // items are found by their list's key. The walk goes from one key to the next larger one in
    // the index, so it reads one row per list and not every item.
    conditions.push(
      `${itemColumn("dimension_list_key")} = ANY(ARRAY(
         WITH RECURSIVE list AS (
           (SELECT dimension_list_key, dimension_filter_values
            FROM discovery_search_items
            ORDER BY dimension_list_key
            LIMIT 1)
           UNION ALL
           SELECT following.dimension_list_key, following.dimension_filter_values
           FROM list
           CROSS JOIN LATERAL (
             SELECT dimension_list_key, dimension_filter_values
             FROM discovery_search_items
             WHERE dimension_list_key > list.dimension_list_key
             ORDER BY dimension_list_key
             LIMIT 1
           ) AS following
         )
         SELECT list.dimension_list_key
         FROM list
         WHERE ${facetElementMatchSql("list.dimension_filter_values", "dimensionId", "optionId", paramIndex)}
       ))`,
    );
    values.push(dimensionId, selectedOptionIds);
    paramIndex += 2;
  }

  if (params.marketActivity) {
    const marketActivity = buildMarketActivityFilter(
      params.marketActivity,
      itemColumn("catalog_item_id"),
      marketDimensionFilterGroups(dimensionFilterGroups, options.excludeFacet),
      paramIndex,
      marketAlias ? "selected_market.active_listing_count > 0" : undefined,
    );
    conditions.push(marketActivity.condition);
    values.push(...marketActivity.values);
    paramIndex += marketActivity.values.length;
  }

  let from = `discovery_search_items${options.itemAlias ? ` AS ${options.itemAlias}` : ""}`;
  if (marketAlias) {
    const summary = listingSummarySql(selectedOptionMatchSql("listing", dimensionFilterGroups, paramIndex));
    from += ` LEFT JOIN (${summary}) AS selected_market
      ON selected_market.catalog_catalog_item_id = ${options.itemAlias ?? "discovery_search_items"}.catalog_item_id`;
    const selectedValues = selectedOptionMatchValues(dimensionFilterGroups);
    values.push(...selectedValues);
    paramIndex += selectedValues.length;
  }

  if (options.protectedQuery) {
    conditions.push(`${itemColumn("search_text_simple")} @@ to_tsquery('simple', $${paramIndex})`);
    values.push(options.protectedQuery);
    paramIndex++;
  }
  return {
    from,
    marketAlias,
    conditions,
    values,
    where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    nextParamIndex: paramIndex,
    englishSearchParamIndex,
    simpleSearchParamIndex,
    queryFunction,
  };
}

export async function lookupServedSearchSetCodes(
  db: PgQueryable,
  candidates: readonly string[],
): Promise<ReadonlySet<string>> {
  if (candidates.length === 0) return new Set();
  const result = await db.query<{ set_code: string }>(
    `SELECT candidate.set_code FROM unnest($1::text[]) AS candidate(set_code)
     WHERE EXISTS (SELECT 1 FROM discovery_search_items AS item WHERE item.set_code = candidate.set_code)`,
    [candidates],
  );
  return new Set(result.rows.map((row) => row.set_code));
}

function marketDimensionFilterGroups(
  dimensionFilters: ReadonlyMap<string, readonly string[]>,
  excludeFacet: SearchFilterBuildOptions["excludeFacet"],
): ReadonlyMap<string, readonly string[]> {
  if (excludeFacet?.kind !== "dimension") {
    return dimensionFilters;
  }

  return new Map([...dimensionFilters.entries()].filter(([dimensionId]) => dimensionId !== excludeFacet.id));
}

function buildMarketActivityFilter(
  marketActivity: DiscoveryMarketActivityFilter,
  itemIdColumn: string,
  dimensionFilters: ReadonlyMap<string, readonly string[]>,
  firstParamIndex: number,
  matchingListings?: string,
): Readonly<{ condition: string; values: readonly string[] }> {
  const selectedOptionSqlForListings = selectedOptionMatchSql("listing", dimensionFilters, firstParamIndex);
  const selectedOptionSqlForOffers = selectedOptionMatchSql("offer", dimensionFilters, firstParamIndex);
  const values = selectedOptionMatchValues(dimensionFilters);
  const listingExists =
    matchingListings ??
    `EXISTS (
         SELECT 1
         FROM discovery_market_listings AS listing
         INNER JOIN discovery_market_accounts AS account
           ON account.account_id = listing.account_id
         WHERE listing.catalog_catalog_item_id = ${itemIdColumn}
           AND ${buyerVisibleListingPredicateSql("listing", "account")}
           ${selectedOptionSqlForListings}
       )`;
  const offerExists = `EXISTS (
         SELECT 1
         FROM discovery_offer_demand_matches AS offer
         INNER JOIN discovery_market_accounts AS account
           ON account.account_id = offer.buyer_account_id
         WHERE offer.catalog_catalog_item_id = ${itemIdColumn}
           AND ${buyerVisibleOfferPredicateSql("offer", "account")}
           ${selectedOptionSqlForOffers}
       )`;

  switch (marketActivity) {
    case "listings":
      return { condition: listingExists, values: matchingListings ? [] : values };
    case "offers":
      return { condition: offerExists, values };
    case "any":
    default:
      if (matchingListings) return { condition: `(${listingExists} OR ${offerExists})`, values };
      // One list of the items that have a listing or an offer. As two EXISTS joined by OR, PostgreSQL tests every
      // item and expects most to pass, and prices each count high enough to compile it anew on every call.
      return {
        condition: `${itemIdColumn} IN (
         SELECT listing.catalog_catalog_item_id
         FROM discovery_market_listings AS listing
         INNER JOIN discovery_market_accounts AS account
           ON account.account_id = listing.account_id
         WHERE ${buyerVisibleListingPredicateSql("listing", "account")}
           ${selectedOptionSqlForListings}
         UNION ALL
         SELECT offer.catalog_catalog_item_id
         FROM discovery_offer_demand_matches AS offer
         INNER JOIN discovery_market_accounts AS account
           ON account.account_id = offer.buyer_account_id
         WHERE ${buyerVisibleOfferPredicateSql("offer", "account")}
           ${selectedOptionSqlForOffers}
       )`,
        values,
      };
  }
}

function buildMarketActivityFacetSource(
  marketActivity: DiscoveryMarketActivityFilter,
  dimensionFilters: ReadonlyMap<string, readonly string[]>,
  firstParamIndex: number,
): Readonly<{ sql: string; values: readonly string[] }> {
  const selectedOptionSqlForListings = selectedOptionMatchSql("listing", dimensionFilters, firstParamIndex);
  const selectedOptionSqlForOffers = selectedOptionMatchSql("offer", dimensionFilters, firstParamIndex);
  const values = selectedOptionMatchValues(dimensionFilters);
  const listingRows = `SELECT
         'listing:' || listing.listing_id AS activity_id,
         listing.catalog_catalog_item_id,
         listing.selected_options,
         listing.price_amount::numeric AS price_amount,
         listing.price_currency_code,
         ${buyerVisibleListingQuantitySql("listing")} AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE ${buyerVisibleListingPredicateSql("listing", "account")}
         ${selectedOptionSqlForListings}`;
  const offerRows = `SELECT
         'offer:' || offer.offer_id AS activity_id,
         offer.catalog_catalog_item_id,
         offer.selected_options,
         NULL::numeric AS price_amount,
         NULL::text AS price_currency_code,
         0::integer AS visible_quantity
       FROM discovery_offer_demand_matches AS offer
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = offer.buyer_account_id
       WHERE ${buyerVisibleOfferPredicateSql("offer", "account")}
         ${selectedOptionSqlForOffers}`;

  switch (marketActivity) {
    case "listings":
      return { sql: listingRows, values };
    case "offers":
      return { sql: offerRows, values };
    case "any":
    default:
      return { sql: `${listingRows}\n       UNION ALL\n       ${offerRows}`, values };
  }
}

function selectedOptionMatchSql(
  alias: string,
  dimensionFilters: ReadonlyMap<string, readonly string[]>,
  firstParamIndex: number,
): string {
  const dimensionClauses: string[] = [];
  let paramIndex = firstParamIndex;

  for (const optionIds of dimensionFilters.values()) {
    const optionClauses = optionIds.map(() => `${alias}.selected_options @> $${paramIndex++}::jsonb`);
    if (optionClauses.length > 0) {
      dimensionClauses.push(`(${optionClauses.join(" OR ")})`);
    }
  }

  return dimensionClauses.length > 0 ? `AND ${dimensionClauses.join(" AND ")}` : "";
}

function selectedOptionMatchValues(dimensionFilters: ReadonlyMap<string, readonly string[]>): string[] {
  return [...dimensionFilters.entries()].flatMap(([dimensionId, optionIds]) =>
    optionIds.map((optionId) => JSON.stringify([{ dimensionId, optionId }])),
  );
}

// The longest text, in characters, discovery_search_facet_tokens keeps. An index
// entry has a size limit, so longer texts are left out of the index.
const FACET_TOKEN_MAX_CHARACTERS = 512;

// The text discovery_search_facet_tokens holds for one stored element: the id's
// length in characters, a colon, the id, then the value. The length keeps two
// different pairs from sharing a text. A string iterates by code point, which is
// how PostgreSQL counts the characters. Null when the text is longer than the
// function keeps.
function facetToken(id: string, value: string): string | null {
  const token = `${Array.from(id).length}:${id}${value}`;
  return Array.from(token).length <= FACET_TOKEN_MAX_CHARACTERS ? token : null;
}

function groupFieldFilters(filters: readonly DiscoveryFieldFilter[] | undefined): Map<string, string[]> {
  const grouped = new Map<string, string[]>();

  for (const filter of filters ?? []) {
    const fieldId = filter.fieldId.trim();
    const value = normalizeFilterParamValue(filter.value);
    if (!fieldId || !value) {
      continue;
    }

    grouped.set(fieldId, uniqueValues([...(grouped.get(fieldId) ?? []), value]));
  }

  return grouped;
}

function groupReferenceFilters(filters: readonly DiscoveryReferenceFilter[] | undefined): Map<string, string[]> {
  const grouped = new Map<string, string[]>();

  for (const filter of filters ?? []) {
    const typeKey = filter.typeKey.trim();
    const referenceId = normalizeFilterParamValue(filter.referenceId);
    if (!typeKey || !referenceId) {
      continue;
    }

    grouped.set(typeKey, uniqueValues([...(grouped.get(typeKey) ?? []), referenceId]));
  }

  return grouped;
}

function groupDimensionFilters(filters: readonly DiscoveryDimensionFilter[] | undefined): Map<string, string[]> {
  const grouped = new Map<string, string[]>();

  for (const filter of filters ?? []) {
    const dimensionId = filter.dimensionId.trim();
    const optionId = filter.optionId.trim();
    if (!dimensionId || !optionId) {
      continue;
    }

    grouped.set(dimensionId, uniqueValues([...(grouped.get(dimensionId) ?? []), optionId]));
  }

  return grouped;
}

function uniqueValues(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function normalizeFilterParamValue(value: string): string {
  return value.trim().toLowerCase();
}

export async function searchDiscoveryItems(
  db: PgQueryable,
  params: DiscoverySearchParams,
  options: Readonly<{
    queryVocabulary: QueryVocabulary;
    loadFacets?: boolean;
    loadMarketSummaries?: boolean;
    searchQueries?: SearchSynonymQueries;
    protectedQuery?: string;
    facetCache?: SearchFacetCache;
  }>,
): Promise<ListResult<DiscoverySearchItemRow>> {
  const searchQueries =
    options.searchQueries ??
    (params.search
      ? await buildSearchSynonymQueries(
          truncateDiscoverySearchQuery(params.search),
          (codes) => lookupServedSearchSetCodes(db, codes),
          options.queryVocabulary,
        )
      : undefined);
  const baseFilter = buildSearchFilter(params, { searchQueries, protectedQuery: options.protectedQuery });
  const values = [...baseFilter.values];
  let paramIndex = baseFilter.nextParamIndex;
  const relevance = usesRelevanceOrdering(params);
  const relevanceCursor = relevance ? decodeRelevanceCursor(params.cursor) : null;
  const cursor = relevance ? null : decodeKeysetCursor(params.cursor, usesSelectedPriceOrdering(params));
  const priceColumn = `${baseFilter.marketAlias}lowest_price_amount`;
  // Metadata and paging follow the effective cursor: a rejected cursor restarts as a
  // fresh first page, so a supplied offset is discarded with it.
  const continuing = relevanceCursor !== null || cursor !== null;
  const restarting = Boolean(params.cursor) && !continuing;

  let candidateSql: string | null = null;
  let orderBy: string;
  let cursorCondition: string | null = null;
  switch (params.sort) {
    case "title_asc":
      orderBy = "title ASC, catalog_item_id ASC";
      if (cursor) {
        cursorCondition = `(title, catalog_item_id) > ($${paramIndex}, $${paramIndex + 1})`;
        values.push(cursor.title, cursor.id);
        paramIndex += 2;
      }
      break;
    case "title_desc":
      orderBy = "title DESC, catalog_item_id DESC";
      if (cursor) {
        cursorCondition = `(title, catalog_item_id) < ($${paramIndex}, $${paramIndex + 1})`;
        values.push(cursor.title, cursor.id);
        paramIndex += 2;
      }
      break;
    case "newest":
      orderBy = "updated_at DESC, catalog_item_id DESC";
      if (cursor) {
        cursorCondition = `(updated_at, catalog_item_id) < ($${paramIndex}::timestamptz, $${paramIndex + 1})`;
        values.push(cursor.updatedAt, cursor.id);
        paramIndex += 2;
      }
      break;
    case "price_asc":
      orderBy = `${priceColumn} ASC NULLS LAST, catalog_item_id ASC`;
      if (cursor) {
        if (cursor.lowestPriceAmount === null) {
          cursorCondition = `${priceColumn} IS NULL AND catalog_item_id > $${paramIndex}`;
          values.push(cursor.id);
          paramIndex++;
        } else {
          cursorCondition = `(${priceColumn} > $${paramIndex}::numeric OR (${priceColumn} = $${paramIndex}::numeric AND catalog_item_id > $${paramIndex + 1}) OR ${priceColumn} IS NULL)`;
          values.push(cursor.lowestPriceAmount, cursor.id);
          paramIndex += 2;
        }
      }
      break;
    case "price_desc":
      orderBy = `${priceColumn} DESC NULLS LAST, catalog_item_id DESC`;
      if (cursor) {
        if (cursor.lowestPriceAmount === null) {
          cursorCondition = `${priceColumn} IS NULL AND catalog_item_id < $${paramIndex}`;
          values.push(cursor.id);
          paramIndex++;
        } else {
          cursorCondition = `(${priceColumn} < $${paramIndex}::numeric OR (${priceColumn} = $${paramIndex}::numeric AND catalog_item_id < $${paramIndex + 1}) OR ${priceColumn} IS NULL)`;
          values.push(cursor.lowestPriceAmount, cursor.id);
          paramIndex += 2;
        }
      }
      break;
    case "relevance":
    default:
      if (relevance) {
        const englishQuery = `${baseFilter.queryFunction}('english', $${baseFilter.englishSearchParamIndex})`;
        const simpleQuery = `${baseFilter.queryFunction}('simple', $${baseFilter.simpleSearchParamIndex})`;
        const exactQueryParam = `$${paramIndex}`;
        values.push(exactIdentityQuery(params.search ?? ""));
        paramIndex++;
        // Contents text is folded into search_text at weight D, so ts_rank over the
        // item's own tsvectors already accounts for content matches (weight D ranks
        // them below title/subtitle/body). No correlated per-row rank subquery, and
        // the former 0.20 content dampener is dropped: weight D already orders
        // content-only matches below every base-text match, so the extra factor was
        // redundant double-dampening on top of the per-content-type weight.
        // OFFSET 0 keeps the inner derived table from being flattened, so rank, base
        // match, and the normalized title are computed once per qualifying row rather
        // than again in every keyset disjunct; the tier then compares precomputed text.
        candidateSql = `(
      SELECT *, ${exactIdentityTierSql(exactQueryParam)} AS search_exact_tier
      FROM (
        SELECT ${searchItemColumns(baseFilter.marketAlias)}, (ts_rank(search_text, ${englishQuery}) + ts_rank(search_text_simple, ${simpleQuery})) AS search_rank, (search_text @@ ${englishQuery} OR search_text_simple @@ ${simpleQuery}) AS search_base_match, ${exactIdentitySql("title")} AS search_title_identity
        FROM ${baseFilter.from} ${baseFilter.where}
        OFFSET 0
      ) AS normalized
    ) AS candidate`;
        orderBy = "search_exact_tier DESC, search_base_match DESC, search_rank DESC, title ASC, catalog_item_id ASC";
        if (relevanceCursor) {
          // ORDER BY mixes directions, so "after cursor" compares the descending prefix
          // and the ascending tiebreakers separately. One row-value comparison would
          // apply a single direction to every column and duplicate/drop rows on ties.
          const descending = "(search_exact_tier, search_base_match::integer, search_rank)";
          const descendingValues = `($${paramIndex}::integer, $${paramIndex + 1}::integer, $${paramIndex + 2}::real)`;
          cursorCondition =
            `(${descending} < ${descendingValues}` +
            ` OR (${descending} = ${descendingValues} AND (title, catalog_item_id) > ($${paramIndex + 3}, $${paramIndex + 4})))`;
          values.push(
            relevanceCursor.tier,
            relevanceCursor.baseMatch ? 1 : 0,
            relevanceCursor.rank,
            relevanceCursor.title,
            relevanceCursor.id,
          );
          paramIndex += 5;
        }
      } else {
        orderBy = "title ASC, catalog_item_id ASC";
        if (cursor) {
          cursorCondition = `(title, catalog_item_id) > ($${paramIndex}, $${paramIndex + 1})`;
          values.push(cursor.title, cursor.id);
          paramIndex += 2;
        }
      }
      break;
  }

  const limit = clampLimit(params.limit);
  const offset = restarting ? 0 : clampOffset(params.offset);
  const useLegacyOffset = offset > 0;
  const listValues = useLegacyOffset ? [...values, limit, offset] : [...values, limit + 1];
  const listLimitSql = useLegacyOffset
    ? `LIMIT $${values.length + 1} OFFSET $${values.length + 2}`
    : `LIMIT $${values.length + 1}`;
  const listConditions = [
    ...(candidateSql ? [] : baseFilter.conditions),
    ...(cursorCondition ? [cursorCondition] : []),
  ];
  const listWhere = listConditions.length > 0 ? `WHERE ${listConditions.join(" AND ")}` : "";

  // The count never sees the exact-query or keyset bindings: only the base WHERE.
  const countPromise =
    !continuing && (params.includeTotal || useLegacyOffset)
      ? db.query<{ count: string }>(
          `SELECT COUNT(*) AS count FROM ${baseFilter.from} ${baseFilter.where}`,
          baseFilter.values,
        )
      : Promise.resolve({ rows: [] });
  const listSql = `${candidateSql ? `SELECT *, ${cardVariantColumnSql("candidate.catalog_item_id")} FROM ${candidateSql}` : `SELECT ${searchItemColumns(baseFilter.marketAlias)}, ${cardVariantColumnSql("discovery_search_items.catalog_item_id")} FROM ${baseFilter.from}`}
    ${listWhere}
    ORDER BY ${orderBy}
    ${listLimitSql}`;

  const [countResult, listResult] = await Promise.all([
    countPromise,
    db.query<SearchIndexItemRow>(listSql, listValues),
  ]);
  const rows = useLegacyOffset ? listResult.rows : listResult.rows.slice(0, limit);
  const lastRow = rows.at(-1);
  const hasNextPage = !useLegacyOffset && listResult.rows.length > limit;

  const marketSummaries =
    options.loadMarketSummaries === false
      ? new Map<string, DiscoverySearchItemRow["market_summary"]>()
      : await getMarketSummariesForItems(
          db,
          rows.map((row) => row.catalog_item_id),
          params.dimensionFilters,
        );
  const loadFacets = options.loadFacets !== false && !continuing;
  const readFacets = async (): Promise<SearchFacets> => ({
    facets: await loadSearchFacets(db, params, searchQueries),
    category_counts: await loadSearchCategoryCounts(db, params, searchQueries),
  });
  const { facets, category_counts } = !loadFacets
    ? { facets: [], category_counts: [] }
    : options.facetCache
      ? await options.facetCache.read(searchFacetsKey(params, searchQueries), readFacets)
      : await readFacets();

  return {
    items: rows.map(
      ({
        lowest_price_amount: _lowestPriceAmount,
        lowest_price_currency_code: _lowestPriceCurrencyCode,
        visible_quantity: _visibleQuantity,
        search_exact_tier: _exactTier,
        search_title_identity: _titleIdentity,
        ...row
      }) => ({
        ...row,
        market_summary: marketSummaries.get(row.catalog_item_id) ?? null,
      }),
    ),
    facets,
    category_counts,
    total: countResult.rows[0]?.count ? Number.parseInt(countResult.rows[0].count, 10) : null,
    nextCursor:
      hasNextPage && lastRow ? encodeSearchCursor(lastRow, relevance, usesSelectedPriceOrdering(params)) : null,
  };
}

/** Everything the facet statements depend on: the request without its page, and the words it was read as. */
function searchFacetsKey(params: DiscoverySearchParams, searchQueries: SearchSynonymQueries | undefined): string {
  const { limit: _limit, offset: _offset, cursor: _cursor, includeTotal: _includeTotal, sort, ...scope } = params;
  return JSON.stringify([
    Object.entries(scope)
      .filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1)),
    sort === "price_asc" || sort === "price_desc",
    searchQueries ?? null,
  ]);
}

export async function lookupDiscoveryCorrectionTerms(db: PgQueryable, token: string): Promise<SearchCorrectionTerms> {
  const result = await db.query<SearchCorrectionTerms>(
    `SELECT EXISTS (SELECT 1 FROM discovery_search_item_identity_terms WHERE term = $1) AS literal,
       EXISTS (SELECT 1 FROM discovery_search_item_identity_terms WHERE term LIKE $2) AS prefix,
       ARRAY(SELECT term FROM (SELECT DISTINCT term FROM discovery_search_item_identity_terms WHERE term % $1) AS distinct_terms
         ORDER BY similarity(term, $1) DESC, term ASC LIMIT 20) AS candidates`,
    [token, `${token}%`],
  );
  return result.rows[0] ?? { literal: false, prefix: false, candidates: [] };
}

export async function searchDiscoveryCorrectedItems(
  db: PgQueryable,
  params: DiscoverySearchParams,
  tokens: readonly ProtectedSearchToken[],
  queryVocabulary: QueryVocabulary,
  budget?: SearchCorrectionBudget,
): Promise<ListResult<DiscoverySearchItemRow> | null> {
  const queries = await buildSpellingCorrectionQueries(
    tokens,
    (token) => lookupDiscoveryCorrectionTerms(db, token),
    queryVocabulary,
    budget,
  );
  if (!queries) return null;
  const page = await searchDiscoveryItems(
    db,
    { ...params, limit: Math.min(50, clampLimit(params.limit)), includeTotal: false },
    {
      queryVocabulary,
      loadFacets: false,
      searchQueries: queries,
      protectedQuery: protectedSearchQuery(tokens),
    },
  );
  return { ...page, nextCursor: null, total: page.items.length, facets: [], category_counts: [] };
}

const INTERPRETED_DIMENSIONS = catalogSeedIds.dimensions;

/**
 * Active Condition, Grading Company, and Grade options a search word may name: one bounded
 * read of the Catalog option mirror by stable dimension id.
 */
export async function loadDiscoverySearchInterpretationVocabulary(
  db: PgQueryable,
): Promise<SearchInterpretationVocabulary> {
  const result = await db.query<{
    dimension_id: string;
    option_id: string;
    code: string;
    label: string;
    numeric_value: string | null;
  }>(
    `SELECT dimension_id, option_id, code, label, numeric_value::text AS numeric_value
     FROM discovery_search_catalog_dimension_options
     WHERE dimension_id = ANY($1::text[]) AND status = 'active'
     ORDER BY dimension_id, display_order, option_id`,
    [
      [
        INTERPRETED_DIMENSIONS.condition.dimensionId,
        INTERPRETED_DIMENSIONS.gradingCompany.dimensionId,
        INTERPRETED_DIMENSIONS.grade.dimensionId,
      ],
    ],
  );
  return {
    gradingCompanyDimensionId: INTERPRETED_DIMENSIONS.gradingCompany.dimensionId,
    gradeDimensionId: INTERPRETED_DIMENSIONS.grade.dimensionId,
    options: result.rows.map((row) => ({
      dimensionId: row.dimension_id,
      optionId: row.option_id,
      code: row.code,
      label: row.label,
      numericValue: row.numeric_value === null ? null : Number(row.numeric_value),
    })),
  };
}

/**
 * Effective state of `params.cursor` for the ordering it would continue. A cursor that
 * ordering cannot decode (unversioned or malformed relevance cursors included) restarts
 * as a fresh request instead of defaulting into a partial keyset.
 */
export function discoverySearchCursorState(params: DiscoverySearchParams): DiscoverySearchCursorState {
  if (!params.cursor) {
    return "fresh";
  }

  const decoded = usesRelevanceOrdering(params)
    ? decodeRelevanceCursor(params.cursor)
    : decodeKeysetCursor(params.cursor, usesSelectedPriceOrdering(params));
  return decoded ? "cursor" : "restarted";
}

function usesRelevanceOrdering(params: DiscoverySearchParams): boolean {
  return Boolean(params.search) && !EXPLICIT_SORTS.has(params.sort ?? "");
}

function usesSelectedPriceOrdering(params: DiscoverySearchParams): boolean {
  return (
    (params.sort === "price_asc" || params.sort === "price_desc") &&
    groupDimensionFilters(params.dimensionFilters).size > 0
  );
}

/**
 * Tier 1 when the normalized query equals the normalized title (`search_title_identity`)
 * or `title subtitle` (a NULL subtitle leaves the title alone); otherwise, including an
 * empty normalized query, tier 0. One SQL expression normalizes the bound query and both
 * row forms. Normalizing `title subtitle` equals the normalized title, a space, and the
 * normalized subtitle, so it can match only when the normalized title is empty or a word
 * prefix of the query; only those rows pay for that second normalization.
 */
function exactIdentityTierSql(queryParam: string): string {
  const query = exactIdentitySql(queryParam);
  const titleSubtitle = exactIdentitySql("title || ' ' || subtitle");
  return `CASE ${query} WHEN '' THEN 0 WHEN search_title_identity THEN 1 WHEN CASE WHEN search_title_identity = '' OR starts_with(${query}, search_title_identity || ' ') THEN ${titleSubtitle} END THEN 1 ELSE 0 END`;
}

function exactIdentitySql(text: string): string {
  return `lower(btrim(regexp_replace(regexp_replace(normalize(${text}, NFD), '(?<=[${LATIN_BASE_LETTERS}])[${LATIN_COMBINING_MARKS}]+', '', 'g'), '[${IDENTITY_SEPARATORS}]+', ' ', 'g'), ' ') COLLATE "C")`;
}

/**
 * The SQL keeps symbols the oracle drops, so it would read a symbol-only query as a
 * non-empty identity. The oracle decides emptiness only; equality stays in SQL.
 */
function exactIdentityQuery(search: string): string {
  return normalizeSimpleSearchText(search) ? search : "";
}

/**
 * Structured set-code + collector-number resolution: a precise btree point
 * lookup against the denormalized `set_code`/`card_number` columns,
 * composed with the caller's ordinary filters (category, language, blueprint,
 * facets, market activity) but never with `params.search` — the raw structured
 * query text ("SV04 123/182") is not indexed lexeme-for-lexeme, so ANDing it in
 * would spuriously suppress an exact natural-key match. Callers try this first
 * and fall back to `searchDiscoveryItems` when it returns no rows (see
 * read-model/hybrid-retrieval.ts).
 */
export async function searchDiscoveryItemsByNaturalKey(
  db: PgQueryable,
  naturalKey: Readonly<{ setCode: string; cardNumber: string }>,
  params: DiscoverySearchParams = {},
  options: Readonly<{ loadMarketSummaries?: boolean }> = {},
): Promise<ListResult<DiscoverySearchItemRow>> {
  const filter = buildSearchFilter({ ...params, search: undefined });
  const setCodeParamIndex = filter.nextParamIndex;
  const cardNumberParamIndex = setCodeParamIndex + 1;
  const conditions = [
    ...filter.conditions,
    `set_code = $${setCodeParamIndex}`,
    `card_number = $${cardNumberParamIndex}`,
  ];
  const values = [...filter.values, naturalKey.setCode, naturalKey.cardNumber];
  const limit = clampLimit(params.limit);
  const listValues = [...values, limit];

  const listSql = `SELECT catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, display_badges, description_i18n, description, blueprint_id, blueprint_name, status, category_names, category_slugs, tags, image_urls, product_asset_sets, image_fallback, updated_at, ${cardVariantColumnSql("discovery_search_items.catalog_item_id")}
    FROM ${filter.from}
    WHERE ${conditions.join(" AND ")}
    ORDER BY title ASC, catalog_item_id ASC
    LIMIT $${listValues.length}`;
  const listResult = await db.query<BaseDiscoverySearchItemRow>(listSql, listValues);
  const marketSummaries =
    options.loadMarketSummaries === false
      ? new Map<string, DiscoverySearchItemRow["market_summary"]>()
      : await getMarketSummariesForItems(
          db,
          listResult.rows.map((row) => row.catalog_item_id),
          params.dimensionFilters,
        );

  return {
    items: listResult.rows.map((row) => ({
      ...row,
      market_summary: marketSummaries.get(row.catalog_item_id) ?? null,
    })),
    facets: [],
    category_counts: categoryCountsForItems(listResult.rows),
    total: listResult.rows.length,
    nextCursor: null,
  };
}

function categoryCountsForItems(
  items: readonly Pick<DiscoverySearchItemRow, "category_slugs">[],
): DiscoveryCategoryCount[] {
  const counts = new Map<string, number>();

  for (const item of items) {
    if (!Array.isArray(item.category_slugs)) {
      continue;
    }

    for (const slug of item.category_slugs) {
      if (typeof slug === "string" && slug) {
        counts.set(slug, (counts.get(slug) ?? 0) + 1);
      }
    }
  }

  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([slug, count]) => ({ slug, count }));
}

async function loadSearchCategoryCounts(
  db: PgQueryable,
  params: DiscoverySearchParams,
  searchQueries: SearchSynonymQueries | undefined,
): Promise<DiscoveryCategoryCount[]> {
  const filter = buildSearchFilter(params, {
    excludeFacet: { kind: "category", id: params.category ?? "" },
    itemAlias: "item",
    searchQueries,
  });
  const result = await db.query<{ slug: string; count: string | number }>(
    // An item lists a category's slug once: the projection drops repeated category ids, and a slug
    // that is not blank belongs to one category. So a listed slug is an item, and nothing has to be
    // sorted to count it. Categories from before slugs existed all have the blank one, which an item
    // can therefore list twice; it names no category to choose and is not counted.
    `SELECT category_slug AS slug, COUNT(*)::integer AS count
     FROM ${filter.from}
     CROSS JOIN LATERAL jsonb_array_elements_text(item.category_slugs) AS category_slug
     ${filter.where}
     GROUP BY category_slug
     HAVING category_slug <> ''
     ORDER BY category_slug ASC`,
    filter.values,
  );

  return result.rows.map((row) => ({ slug: row.slug, count: Number(row.count) }));
}

export async function searchDiscoverySemanticItems(
  db: PgQueryable,
  params: DiscoverySearchParams,
  queryEmbedding: readonly number[],
  options: Readonly<{ limit?: number; minimumSimilarity?: number }> = {},
): Promise<DiscoverySemanticSearchItem[]> {
  if (queryEmbedding.length !== 1_024 || queryEmbedding.some((value) => !Number.isFinite(value))) {
    throw new Error("Discovery semantic query embedding must contain 1024 finite values.");
  }

  const filter = buildSearchFilter(
    { ...params, search: undefined, cursor: undefined, offset: undefined, includeTotal: false },
    { itemAlias: "item" },
  );
  const vectorParamIndex = filter.nextParamIndex;
  const minimumSimilarityParamIndex = vectorParamIndex + 1;
  const limitParamIndex = vectorParamIndex + 2;
  const distanceExpression = `item.search_embedding <#> $${vectorParamIndex}::halfvec(1024)`;
  const minimumSimilaritySql = `>= $${minimumSimilarityParamIndex}`;
  const conditions = [...filter.conditions, "item.search_embedding IS NOT NULL"];
  // The vector index knows no filter besides the status and gives 40 candidates. That is more than a search asks for,
  // though fewer than the largest limit, but a filter could leave too few of them, so a filtered search compares every
  // match: the index cannot give the order of the similarity, only that of the distance alone.
  const byIndex = filter.conditions.length === 1;
  if (!byIndex) conditions.push(`-(${distanceExpression}) ${minimumSimilaritySql}`);
  const values = [
    ...filter.values,
    halfVectorLiteral(queryEmbedding),
    options.minimumSimilarity ?? 0.52,
    Math.min(200, Math.max(1, Math.trunc(options.limit ?? 24))),
  ];
  const matchesSql = `SELECT item.catalog_item_id, item.slug, item.language_code, item.title_i18n, item.title,
            item.subtitle_i18n, item.subtitle, item.description_i18n, item.description,
            item.display_badges,
            item.blueprint_id, item.blueprint_name, item.status, item.category_names,
            item.category_slugs, item.tags, item.image_urls, item.product_asset_sets,
            item.image_fallback, item.updated_at, -(${distanceExpression}) AS semantic_similarity,
            ${cardVariantColumnSql("item.catalog_item_id")}
     FROM ${filter.from}
     WHERE ${conditions.join(" AND ")}`;
  const nearestSql = `SELECT * FROM (${matchesSql}
     ORDER BY ${distanceExpression} ASC
     LIMIT $${limitParamIndex}) AS nearest
     WHERE semantic_similarity ${minimumSimilaritySql}`;
  const result = await db.query<BaseDiscoverySearchItemRow & { semantic_similarity: string | number }>(
    `${byIndex ? nearestSql : matchesSql}
     ORDER BY semantic_similarity DESC, title ASC, catalog_item_id ASC
     LIMIT $${limitParamIndex}`,
    values,
  );
  const marketSummaries = await getMarketSummariesForItems(
    db,
    result.rows.map((row) => row.catalog_item_id),
    params.dimensionFilters,
  );

  return result.rows.map((row) => ({
    item: {
      ...row,
      market_summary: marketSummaries.get(row.catalog_item_id) ?? null,
    },
    similarity: Number(row.semantic_similarity),
  }));
}

type ProductSchemaRow = Readonly<{
  dimension_id: string;
  dimension_name: string;
  value_kind: "unordered" | "ordered" | "numeric";
  required: boolean;
  allowed_option_ids: unknown;
  applies_when: unknown;
  dimension_display_order: number;
  option_id: string | null;
  option_code: string | null;
  option_label: string | null;
  option_display_order: number | null;
  numeric_value: string | number | null;
  option_applies_when: unknown;
}>;

function jsonArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function assetVariantString(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const record = value as Record<string, unknown>;
  const text = record[key];
  return typeof text === "string" && text.trim().length > 0 ? text : null;
}

function assetVariantNumber(value: unknown, key: string): number | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const number = Number((value as Record<string, unknown>)[key]);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function productAssetRoleImage(
  item: Pick<DiscoverySearchItemRow, "image_urls" | "product_asset_sets">,
  role: "thumbnail" | "search-card" | "catalog-detail",
) {
  for (const assetSet of jsonArray<Record<string, unknown>>(item.product_asset_sets)) {
    const variants = jsonArray<unknown>(assetSet.variants)
      .filter((variant) => assetVariantString(variant, "role") === role)
      .sort((left, right) => (assetVariantNumber(left, "width") ?? 0) - (assetVariantNumber(right, "width") ?? 0));
    const oneX = variants.find((variant) => assetVariantNumber(variant, "density") === 1) ?? variants[0] ?? null;

    if (oneX) {
      const src = assetVariantString(oneX, "publicUrl");
      if (src) {
        const srcSet = variants
          .map((variant) => {
            const publicUrl = assetVariantString(variant, "publicUrl");
            const width = assetVariantNumber(variant, "width");
            return publicUrl && width ? `${publicUrl} ${width}w` : null;
          })
          .filter((entry): entry is string => entry !== null)
          .join(", ");

        return {
          src,
          srcSet: srcSet || null,
        };
      }
    }
  }

  return {
    src: stringArray(item.image_urls)[0] ?? null,
    srcSet: null,
  };
}

async function loadProductSchemasForBlueprints(
  db: PgQueryable,
  blueprintIds: readonly string[],
): Promise<Map<string, ProductSchema>> {
  const uniqueBlueprintIds = [...new Set(blueprintIds.filter(Boolean))];
  if (uniqueBlueprintIds.length === 0) {
    return new Map();
  }

  const result = await db.query<ProductSchemaRow & { blueprint_id: string }>(
    `SELECT
       rule.blueprint_id,
       rule.dimension_id,
       dimension.name AS dimension_name,
       dimension.value_kind,
       rule.required,
       rule.allowed_option_ids,
       rule.applies_when,
       rule.display_order AS dimension_display_order,
       option.option_id,
       option.code AS option_code,
       option.label AS option_label,
       option.display_order AS option_display_order,
       option.numeric_value,
       option.applies_when AS option_applies_when
     FROM discovery_search_catalog_blueprint_dimensions AS rule
     INNER JOIN discovery_search_catalog_dimensions AS dimension
       ON dimension.dimension_id = rule.dimension_id
     LEFT JOIN LATERAL jsonb_array_elements_text(rule.allowed_option_ids) WITH ORDINALITY AS allowed(option_id, allowed_order)
       ON true
     LEFT JOIN discovery_search_catalog_dimension_options AS option
       ON option.option_id = allowed.option_id
      AND option.dimension_id = rule.dimension_id
      AND option.status = 'active'
     WHERE rule.blueprint_id = ANY($1::text[])
     ORDER BY rule.blueprint_id ASC, rule.display_order ASC, allowed.allowed_order ASC, option.display_order ASC, option.label ASC`,
    [uniqueBlueprintIds],
  );

  const byBlueprint = new Map<string, ProductSchemaRow[]>();
  for (const row of result.rows) {
    byBlueprint.set(row.blueprint_id, [...(byBlueprint.get(row.blueprint_id) ?? []), row]);
  }

  const schemas = new Map<string, ProductSchema>();
  for (const [blueprintId, rows] of byBlueprint.entries()) {
    const byDimension = new Map<string, ProductSchema["dimensions"][number]>();
    for (const row of rows) {
      const existing = byDimension.get(row.dimension_id);
      const optionAppliesWhen = jsonArray<ProductApplicabilityClause>(row.option_applies_when);
      const allowedOptions =
        row.option_id && row.option_label
          ? [
              {
                optionId: row.option_id,
                code: row.option_code ?? row.option_id,
                label: row.option_label,
                displayOrder: row.option_display_order ?? 0,
                numericValue: row.numeric_value === null ? null : Number(row.numeric_value),
                ...(optionAppliesWhen.length > 0 ? { appliesWhen: optionAppliesWhen } : {}),
              },
            ]
          : [];
      byDimension.set(row.dimension_id, {
        dimensionId: row.dimension_id,
        dimensionName: row.dimension_name,
        valueKind: row.value_kind,
        required: row.required,
        appliesWhen: jsonArray<ProductApplicabilityClause>(row.applies_when),
        allowedOptions: [...(existing?.allowedOptions ?? []), ...allowedOptions],
      });
    }

    const dimensions = [...byDimension.values()];
    schemas.set(blueprintId, {
      canonicalDimensionOrder: dimensions.map((dimension) => ({
        dimensionId: dimension.dimensionId,
        dimensionName: dimension.dimensionName,
      })),
      dimensions,
    });
  }

  return schemas;
}

function selectedOptionMap(filters: readonly DiscoveryDimensionFilter[] | undefined) {
  const grouped = groupDimensionFilters(filters);
  const selected = new Map<string, string>();
  for (const [dimensionId, optionIds] of grouped.entries()) {
    if (optionIds.length === 1) {
      selected.set(dimensionId, optionIds[0]);
    }
  }
  return selected;
}

function isSchemaDimensionActive(
  dimension: ProductSchema["dimensions"][number],
  selections: ReadonlyMap<string, string>,
) {
  return dimension.appliesWhen.every((clause) => {
    const selectedOptionId = selections.get(clause.dimensionId);
    return selectedOptionId !== undefined && clause.optionIds.includes(selectedOptionId);
  });
}

function resolvePreviewLine(
  item: DiscoverySearchItemRow,
  schema: ProductSchema | null,
  selections: ReadonlyMap<string, string>,
): DiscoveryBulkCartPreviewLine | DiscoveryBulkCartPreviewSkippedItem {
  const thumbnailImage = productAssetRoleImage(item, "thumbnail");

  if (!schema || schema.dimensions.length === 0) {
    return {
      catalog_item_id: item.catalog_item_id,
      slug: item.slug,
      title: item.title,
      subtitle: item.subtitle,
      card_variant: item.card_variant,
      image_url: thumbnailImage.src,
      image_srcset: thumbnailImage.srcSet,
      image_loading_url: null,
      image_loading_alt: null,
      image_loading_srcset: null,
      product_id: `${item.catalog_item_id}::`,
      selected_options: [],
      product_summary: null,
      quantity: 1,
    };
  }

  const doesNotMatch = (dimension: ProductSchema["dimensions"][number]): DiscoveryBulkCartPreviewSkippedItem => ({
    catalog_item_id: item.catalog_item_id,
    slug: item.slug,
    title: item.title,
    card_variant: item.card_variant,
    reason: "invalid-product-selection",
    message: `${dimension.dimensionName} does not match this item.`,
  });
  const selectedOptions: { dimensionId: string; optionId: string }[] = [];
  const productSummaryParts: string[] = [];
  for (const order of schema.canonicalDimensionOrder) {
    const dimension = schema.dimensions.find((entry) => entry.dimensionId === order.dimensionId);
    if (!dimension || !isSchemaDimensionActive(dimension, selections)) {
      continue;
    }

    const selectedOptionId = selections.get(dimension.dimensionId);
    if (!selectedOptionId) {
      if (dimension.required) {
        return {
          catalog_item_id: item.catalog_item_id,
          slug: item.slug,
          title: item.title,
          card_variant: item.card_variant,
          reason: "product-options-required",
          message: `${dimension.dimensionName} is required before this item can be added.`,
        };
      }
      continue;
    }

    const option = dimension.allowedOptions.find((candidate) => candidate.optionId === selectedOptionId);
    if (!option) {
      return doesNotMatch(dimension);
    }

    selectedOptions.push({ dimensionId: dimension.dimensionId, optionId: option.optionId });
    productSummaryParts.push(`${dimension.dimensionName}: ${option.label || option.code}`);
  }

  const selectedRecord = Object.fromEntries(selectedOptions.map((entry) => [entry.dimensionId, entry.optionId]));
  const inapplicable = schema.dimensions.find((dimension) => {
    const optionId = selectedRecord[dimension.dimensionId];
    return (
      optionId !== undefined &&
      !getApplicableProductSelectionOptions(dimension, selectedRecord).some((option) => option.optionId === optionId)
    );
  });
  if (inapplicable) {
    return doesNotMatch(inapplicable);
  }

  return {
    catalog_item_id: item.catalog_item_id,
    slug: item.slug,
    title: item.title,
    subtitle: item.subtitle,
    card_variant: item.card_variant,
    image_url: thumbnailImage.src,
    image_srcset: thumbnailImage.srcSet,
    image_loading_url: null,
    image_loading_alt: null,
    image_loading_srcset: null,
    product_id: `${item.catalog_item_id}::${schema.canonicalDimensionOrder
      .map((entry) => `${entry.dimensionId}:${selectedRecord[entry.dimensionId] ?? "-"}`)
      .join("|")}`,
    selected_options: selectedOptions,
    product_summary: productSummaryParts.length > 0 ? productSummaryParts.join(", ") : null,
    quantity: 1,
  };
}

export async function previewBulkAddSearchResults(
  db: PgQueryable,
  params: DiscoverySearchParams,
  queryVocabulary: QueryVocabulary,
  limit = 250,
): Promise<DiscoveryBulkCartPreview> {
  const result = await searchDiscoveryItems(
    db,
    {
      ...params,
      limit: limit + 1,
      offset: 0,
      cursor: undefined,
      includeTotal: true,
    },
    { queryVocabulary, loadFacets: false },
  );
  const items = result.items.slice(0, limit);
  const schemas = await loadProductSchemasForBlueprints(
    db,
    items.map((item) => item.blueprint_id).filter((id): id is string => Boolean(id)),
  );
  const selections = selectedOptionMap(params.dimensionFilters);
  const lines: DiscoveryBulkCartPreviewLine[] = [];
  const skippedItems: DiscoveryBulkCartPreviewSkippedItem[] = [];

  for (const item of items) {
    const resolved = resolvePreviewLine(
      item,
      item.blueprint_id ? (schemas.get(item.blueprint_id) ?? null) : null,
      selections,
    );
    if ("product_id" in resolved) {
      lines.push(resolved);
    } else {
      skippedItems.push(resolved);
    }
  }

  return {
    totalMatches: result.total,
    eligibleCount: lines.length,
    skippedCount: skippedItems.length,
    overLimit: (result.total ?? result.items.length) > limit,
    limit,
    lines,
    skippedItems,
  };
}

type FacetSummaryRow = Readonly<{
  kind: DiscoveryFacetKind;
  id: string;
  label: string;
  coverage: string | number;
  distinct_count: string | number;
  top_values: readonly Readonly<{ id: string; label: string; count: number }>[];
}>;

async function loadSearchFacets(
  db: PgQueryable,
  params: DiscoverySearchParams,
  searchQueries: SearchSynonymQueries | undefined,
): Promise<DiscoveryFacetGroup[]> {
  const filter = buildSearchFilter(params, { itemAlias: "item", searchQueries });
  const dimensionFilter = buildSearchFilter(
    {
      ...params,
      dimensionFilters: undefined,
      priceMin: undefined,
      priceMax: undefined,
      inStock: false,
      marketActivity: undefined,
    },
    { itemAlias: "item", firstParamIndex: filter.nextParamIndex, searchQueries },
  );
  const selectedFields = groupFieldFilters(params.fieldFilters);
  const selectedReferences = groupReferenceFilters(params.referenceFilters);
  const selectedDimensions = groupDimensionFilters(params.dimensionFilters);
  const summarySql = `
    SELECT *
    FROM (
      ${facetSummarySql("field", filter)}
      UNION ALL
      ${facetSummarySql("reference", filter)}
      UNION ALL
      ${facetSummarySql("dimension", dimensionFilter)}
    ) AS summaries
    WHERE id IS NOT NULL
      AND label IS NOT NULL
      AND distinct_count > 0
    ORDER BY coverage DESC, distinct_count DESC, label ASC, id ASC`;
  const summaryResult = await db.query<FacetSummaryRow>(summarySql, [...filter.values, ...dimensionFilter.values]);
  const topSummaries = summaryResult.rows
    .filter((row) => Number(row.coverage) > 0)
    .filter((row) => Number(row.distinct_count) > 0)
    .sort(compareFacetSummaries);
  const chosen = new Map<string, FacetSummaryRow>();
  // The summary counts a group's values under the group's own selection, and leaves every
  // option, price, stock and activity filter out of its dimensions. Where that is not what
  // the group shows, its values are read on their own.
  const summaryDimensionsMatch =
    selectedDimensions.size === 0 &&
    !params.marketActivity &&
    !params.inStock &&
    params.priceMin === undefined &&
    params.priceMax === undefined;

  for (const summary of topSummaries) {
    if (
      (summary.kind === "field" && selectedFields.has(summary.id)) ||
      (summary.kind === "reference" && selectedReferences.has(summary.id)) ||
      (summary.kind === "dimension" && selectedDimensions.has(summary.id))
    ) {
      chosen.set(facetKey(summary.kind, summary.id), summary);
    }
  }

  for (const summary of topSummaries) {
    if (chosen.size >= FACET_GROUP_LIMIT) {
      break;
    }
    chosen.set(facetKey(summary.kind, summary.id), summary);
  }

  const groups = (
    await Promise.all(
      [...chosen.values()].map(async (summary): Promise<DiscoveryFacetGroup | null> => {
        const selected = (
          summary.kind === "field"
            ? selectedFields
            : summary.kind === "reference"
              ? selectedReferences
              : selectedDimensions
        ).get(summary.id);
        const values =
          summary.kind === "dimension"
            ? summaryDimensionsMatch
              ? summaryFacetValues(summary)
              : await loadDimensionFacetValues(db, params, summary.id, selected ?? [], searchQueries)
            : !selected
              ? summaryFacetValues(summary)
              : summary.kind === "field"
                ? await loadFieldFacetValues(db, params, summary.id, selected, searchQueries)
                : await loadReferenceFacetValues(db, params, summary.id, selected, searchQueries);

        return values.length > 0
          ? {
              id: summary.id,
              kind: summary.kind,
              label: summary.label,
              values,
            }
          : null;
      }),
    )
  ).filter((group): group is DiscoveryFacetGroup => group !== null);

  return groups.sort((left, right) => {
    const leftSummary = chosen.get(facetKey(left.kind, left.id));
    const rightSummary = chosen.get(facetKey(right.kind, right.id));
    return compareFacetSummaries(leftSummary, rightSummary);
  });
}

function summaryFacetValues(summary: FacetSummaryRow): DiscoveryFacetValue[] {
  return summary.top_values.map(({ id, label, count }) => ({ id, label, count: Number(count), selected: false }));
}

const FIELD_FACET_SORT_COLUMNS = `
          MAX(facet.value->>'sortKind') AS sort_kind,
          MAX(facet.value->>'sortValue') AS sort_value,
          MAX(NULLIF(facet.value->>'sortValue', '')::numeric) FILTER (WHERE facet.value->>'sortKind' = 'number-desc') AS sort_number`;
const FIELD_FACET_ORDER = fieldFacetValueOrderSql({
  sortKind: "sort_kind",
  sortValue: "sort_value",
  sortNumber: "sort_number",
  count: "count",
  label: "label",
  id: "value",
});
const FACET_SUMMARIES = {
  field: {
    // An item's fields are nearly always its own, so grouping equal lists would only cost time.
    items: (filter: BuiltSearchFilter) =>
      `SELECT item.field_filter_values AS elements, 1 AS items FROM ${filter.from} ${filter.where}`,
    group: "fieldId",
    value: "value",
    label: "valueLabel",
    elements: " WHERE COALESCE(element->>'valueType', '') <> 'reference'",
    // An item holds a field that is not a reference once, so each element counted here is an item.
    // The search projection is the only writer of the list and cannot write it otherwise: Catalog
    // keeps one value per field, the projection's copy of the item replaces a field's entry when it
    // is set, and an entry becomes at most one element. Marking first elements item by item took
    // most of the time of counting a large catalog.
    repeats: false,
    sortColumns: FIELD_FACET_SORT_COLUMNS,
    order: FIELD_FACET_ORDER,
  },
  reference: {
    // Whole sets share their references, so equal lists are unpacked once and count for every item.
    items: (filter: BuiltSearchFilter) =>
      `SELECT item.reference_filter_values AS elements, COUNT(*) AS items FROM ${filter.from} ${filter.where} GROUP BY item.reference_filter_values`,
    group: "typeKey",
    value: "referenceId",
    label: "referenceLabel",
    elements: "",
    // An item may hold several records of one type.
    repeats: true,
    sortColumns: FIELD_FACET_SORT_COLUMNS,
    order: FIELD_FACET_ORDER,
  },
  dimension: {
    items: itemsByDimensionList,
    group: "dimensionId",
    value: "optionId",
    label: "optionLabel",
    elements: "",
    // An item holds every option of its dimensions.
    repeats: true,
    sortColumns: `
          MAX(facet.value->>'valueKind') AS value_kind,
          MIN(NULLIF(facet.value->>'displayOrder', '')::integer) AS display_order,
          MAX(NULLIF(facet.value->>'numericValue', '')::numeric) AS numeric_value`,
    order: dimensionFacetValueOrderSql({
      valueKind: "value_kind",
      numericValue: "numeric_value",
      displayOrder: "display_order",
      count: "count",
      label: "label",
      id: "value",
    }),
  },
} as const;

// The distinct dimension lists of the items, each with its number of items. Grouping by the
// list's key leaves the lists themselves packed.
function itemsByDimensionList(filter: BuiltSearchFilter): string {
  return `SELECT sample.dimension_filter_values AS elements, counted.items
       FROM (
         SELECT MIN(item.catalog_item_id) AS catalog_item_id, COUNT(*) AS items
         FROM ${filter.from}
         ${filter.where}
         GROUP BY item.dimension_list_key
       ) AS counted
       INNER JOIN discovery_search_items AS sample ON sample.catalog_item_id = counted.catalog_item_id`;
}

// Every group of one kind with its first values, in one pass over the items. Where an item may
// repeat a group, its first element of a group, or of a value, stands for the item:
// COUNT(DISTINCT ...) would sort every element of every item and spill to disk on a large catalog.
function facetSummarySql(kind: DiscoveryFacetKind, filter: BuiltSearchFilter): string {
  const { items, group, value, label, elements, sortColumns, order, repeats } = FACET_SUMMARIES[kind];
  const firstOfGroup = repeats ? " FILTER (WHERE facet.first_of_group)" : "";
  const firstOfValue = repeats ? " FILTER (WHERE facet.first_of_value)" : "";
  const firsts = repeats
    ? `,
              ROW_NUMBER() OVER (PARTITION BY element->>'${group}') = 1 AS first_of_group,
              ROW_NUMBER() OVER (PARTITION BY element->>'${group}', element->>'${value}') = 1 AS first_of_value`
    : "";
  return `SELECT
        '${kind}'::text AS kind,
        id,
        MAX(group_label) AS label,
        SUM(group_items)::integer AS coverage,
        COUNT(value)::integer AS distinct_count,
        jsonb_agg(jsonb_build_object('id', value, 'label', label, 'count', count) ORDER BY facet_rank) FILTER (WHERE facet_rank <= ${FACET_VALUE_LIMIT}) AS top_values
      FROM (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY ${order}) AS facet_rank
        FROM (
          SELECT
          facet.value->>'${group}' AS id,
          facet.value->>'${value}' AS value,
          MAX(facet.value->>'label') AS group_label,
          SUM(listed.items)${firstOfGroup} AS group_items,
          MAX(facet.value->>'${label}') AS label,
          COALESCE(SUM(listed.items)${firstOfValue}, 0)::integer AS count,${sortColumns}
          FROM (${items(filter)}) AS listed
          CROSS JOIN LATERAL (
            SELECT element AS value${firsts}
            FROM jsonb_array_elements(listed.elements) AS unpacked(element)${elements}
          ) AS facet
          GROUP BY facet.value->>'${group}', facet.value->>'${value}'
        ) AS facet_values
      ) AS ranked
      GROUP BY id`;
}

function compareFacetSummaries(left: FacetSummaryRow | undefined, right: FacetSummaryRow | undefined): number {
  if (!left && !right) {
    return 0;
  }
  if (!left) {
    return 1;
  }
  if (!right) {
    return -1;
  }

  return (
    facetGroupDecisionPriority(right) - facetGroupDecisionPriority(left) ||
    Number(right.coverage) - Number(left.coverage) ||
    Number(right.distinct_count) - Number(left.distinct_count) ||
    left.label.localeCompare(right.label) ||
    left.id.localeCompare(right.id)
  );
}

async function loadReferenceFacetValues(
  db: PgQueryable,
  params: DiscoverySearchParams,
  typeKey: string,
  selectedReferenceIds: readonly string[],
  searchQueries: SearchSynonymQueries | undefined,
): Promise<DiscoveryFacetValue[]> {
  const filter = buildSearchFilter(params, {
    excludeFacet: { kind: "reference", id: typeKey },
    itemAlias: "item",
    searchQueries,
  });
  const orderBy = fieldFacetValueOrderSql({
    sortKind: "sort_kind",
    sortValue: "sort_value",
    sortNumber: "sort_number",
    count: "count",
    label: "label",
    id: "reference_id",
  });
  const result = await db.query<{
    reference_id: string;
    label: string;
    count: number;
  }>(
    `WITH facet_values AS (
       SELECT
         facet.value->>'referenceId' AS reference_id,
         MAX(facet.value->>'referenceLabel') AS label,
         COUNT(*) FILTER (WHERE facet.counts_item)::integer AS count,
         MAX(facet.value->>'sortKind') AS sort_kind,
         MAX(facet.value->>'sortValue') AS sort_value,
         MAX(NULLIF(facet.value->>'sortValue', '')::numeric) FILTER (WHERE facet.value->>'sortKind' = 'number-desc') AS sort_number,
         BOOL_OR(facet.value->>'referenceId' = ANY($${filter.nextParamIndex + 1}::text[])) AS selected
       FROM ${filter.from}
       CROSS JOIN LATERAL (
         SELECT element AS value, ROW_NUMBER() OVER (PARTITION BY element->>'referenceId') = 1 AS counts_item
         FROM jsonb_array_elements(item.reference_filter_values) AS elements(element)
         WHERE element->>'typeKey' = $${filter.nextParamIndex}
       ) AS facet
       ${filter.where}
       GROUP BY facet.value->>'referenceId'
     ),
     ranked AS (
       SELECT *, ROW_NUMBER() OVER (ORDER BY selected DESC, ${orderBy}) AS facet_rank
       FROM facet_values
     )
     SELECT reference_id, label, count
     FROM ranked
     WHERE selected OR facet_rank <= ${FACET_VALUE_LIMIT}
     ORDER BY selected DESC, ${orderBy}`,
    [...filter.values, typeKey, selectedReferenceIds],
  );

  return result.rows.map((row) => ({
    id: row.reference_id,
    label: row.label,
    count: Number(row.count),
    selected: selectedReferenceIds.includes(row.reference_id),
  }));
}

// Only read for a field the summary offered, which is never a reference. An item holds such a
// field once (see FACET_SUMMARIES.field), so every element of the field counts its item.
async function loadFieldFacetValues(
  db: PgQueryable,
  params: DiscoverySearchParams,
  fieldId: string,
  selectedValues: readonly string[],
  searchQueries: SearchSynonymQueries | undefined,
): Promise<DiscoveryFacetValue[]> {
  const filter = buildSearchFilter(params, {
    excludeFacet: { kind: "field", id: fieldId },
    itemAlias: "item",
    searchQueries,
  });
  const orderBy = fieldFacetValueOrderSql({
    sortKind: "sort_kind",
    sortValue: "sort_value",
    sortNumber: "sort_number",
    count: "count",
    label: "label",
    id: "value",
  });
  const result = await db.query<{
    value: string;
    label: string;
    count: number;
  }>(
    `WITH facet_values AS (
       SELECT
         facet.value->>'value' AS value,
         MAX(facet.value->>'valueLabel') AS label,
         COUNT(*)::integer AS count,
         MAX(facet.value->>'sortKind') AS sort_kind,
         MAX(facet.value->>'sortValue') AS sort_value,
         MAX(NULLIF(facet.value->>'sortValue', '')::numeric) FILTER (WHERE facet.value->>'sortKind' = 'number-desc') AS sort_number,
         BOOL_OR(facet.value->>'value' = ANY($${filter.nextParamIndex + 1}::text[])) AS selected
       FROM ${filter.from}
       CROSS JOIN LATERAL (
         SELECT element AS value
         FROM jsonb_array_elements(item.field_filter_values) AS elements(element)
         WHERE element->>'fieldId' = $${filter.nextParamIndex}
       ) AS facet
       ${filter.where}
       GROUP BY facet.value->>'value'
     ),
     ranked AS (
       SELECT *, ROW_NUMBER() OVER (ORDER BY selected DESC, ${orderBy}) AS facet_rank
       FROM facet_values
     )
     SELECT value, label, count
     FROM ranked
     WHERE selected OR facet_rank <= ${FACET_VALUE_LIMIT}
     ORDER BY selected DESC, ${orderBy}`,
    [...filter.values, fieldId, selectedValues],
  );

  return result.rows.map((row) => ({
    id: row.value,
    label: row.label,
    count: Number(row.count),
    selected: selectedValues.includes(row.value),
  }));
}

async function loadDimensionFacetValues(
  db: PgQueryable,
  params: DiscoverySearchParams,
  dimensionId: string,
  selectedOptionIds: readonly string[],
  searchQueries: SearchSynonymQueries | undefined,
): Promise<DiscoveryFacetValue[]> {
  const constrained = Boolean(
    params.marketActivity || params.inStock || params.priceMin !== undefined || params.priceMax !== undefined,
  );
  const filter = buildSearchFilter(
    constrained
      ? {
          ...params,
          priceMin: undefined,
          priceMax: undefined,
          inStock: false,
          marketActivity: undefined,
          sort: undefined,
        }
      : params,
    { excludeFacet: { kind: "dimension", id: dimensionId }, itemAlias: "item", searchQueries },
  );
  const activityDimensionFilters = marketDimensionFilterGroups(groupDimensionFilters(params.dimensionFilters), {
    kind: "dimension",
    id: dimensionId,
  });
  const orderBy = dimensionFacetValueOrderSql({
    valueKind: "value_kind",
    numericValue: "numeric_value",
    displayOrder: "display_order",
    count: "count",
    label: "label",
    id: "option_id",
  });

  if (constrained) {
    const activitySource = buildMarketActivityFacetSource("any", activityDimensionFilters, filter.nextParamIndex + 2);
    const values: unknown[] = [...filter.values, dimensionId, selectedOptionIds, ...activitySource.values];
    const qualifications: string[] = [];
    if (params.inStock) qualifications.push("market.visible_quantity > 0");
    const priceCurrencyParamIndex =
      params.priceCurrency !== undefined && (params.priceMin !== undefined || params.priceMax !== undefined)
        ? values.length + 1
        : null;
    if (priceCurrencyParamIndex !== null) values.push(params.priceCurrency);
    for (const [price, comparison] of [
      [params.priceMin, ">="],
      [params.priceMax, "<="],
    ] as const) {
      if (price !== undefined) {
        values.push(price);
        const amount = "market.lowest_price_amount";
        qualifications.push(
          priceCurrencyParamIndex === null
            ? `${amount} ${comparison} $${values.length}::numeric`
            : `(market.lowest_price_currency_code IS DISTINCT FROM $${priceCurrencyParamIndex} OR ${amount} IS NULL OR ${amount} ${comparison} $${values.length}::numeric)`,
        );
      }
    }
    if (params.marketActivity === "listings") qualifications.push("market.listing_count > 0");
    if (params.marketActivity === "offers") qualifications.push("market.offer_count > 0");
    if (params.marketActivity === "any") qualifications.push("market.listing_count + market.offer_count > 0");
    const units =
      params.marketActivity === "listings"
        ? "market.listing_count"
        : params.marketActivity === "offers"
          ? "market.offer_count"
          : params.marketActivity === "any"
            ? "market.listing_count + market.offer_count"
            : "1";
    const lowestPriceCurrencyColumn =
      priceCurrencyParamIndex === null
        ? ""
        : "\n         CASE WHEN COUNT(DISTINCT price_currency_code) = 1 THEN MIN(price_currency_code) ELSE NULL END AS lowest_price_currency_code,";
    // The options come from the distinct dimension lists, and an item's own list is read only
    // for an item that has activity: neither unpacks the list of every item.
    const result = await db.query<{
      option_id: string;
      label: string;
      count: number;
    }>(
      `WITH facet_values AS (
       SELECT
         facet.value->>'optionId' AS option_id,
         MAX(facet.value->>'optionLabel') AS label,
         MAX(facet.value->>'valueKind') AS value_kind,
         MIN(NULLIF(facet.value->>'displayOrder', '')::integer) AS display_order,
         MAX(NULLIF(facet.value->>'numericValue', '')::numeric) AS numeric_value,
         BOOL_OR(facet.value->>'optionId' = ANY($${filter.nextParamIndex + 1}::text[])) AS selected
       FROM (${itemsByDimensionList(filter)}) AS listed
       CROSS JOIN LATERAL jsonb_array_elements(listed.elements) AS facet(value)
       WHERE facet.value->>'dimensionId' = $${filter.nextParamIndex}
       GROUP BY facet.value->>'optionId'
     ),
     market_activity AS (
       ${activitySource.sql}
     ),
     option_activity AS MATERIALIZED (
       SELECT
         activity.catalog_catalog_item_id,
         selected_option.value->>'optionId' AS option_id,
         activity.activity_id, activity.price_amount, activity.price_currency_code, activity.visible_quantity
       FROM market_activity AS activity
       CROSS JOIN LATERAL jsonb_array_elements(activity.selected_options) AS selected_option(value)
       WHERE selected_option.value->>'dimensionId' = $${filter.nextParamIndex}
         AND EXISTS (
           SELECT 1
           FROM ${filter.from}
           CROSS JOIN LATERAL jsonb_array_elements(item.dimension_filter_values) AS option(value)
           ${filter.where}
             AND item.catalog_item_id = activity.catalog_catalog_item_id
             AND option.value->>'dimensionId' = $${filter.nextParamIndex}
             AND option.value->>'optionId' = selected_option.value->>'optionId'
         )
     ), option_market AS (
       SELECT catalog_catalog_item_id, option_id,
         COUNT(DISTINCT activity_id) FILTER (WHERE price_amount IS NOT NULL)::integer AS listing_count,
         COUNT(DISTINCT activity_id) FILTER (WHERE price_amount IS NULL)::integer AS offer_count,
         CASE WHEN COUNT(DISTINCT price_currency_code) = 1 THEN MIN(price_amount) ELSE NULL END AS lowest_price_amount,${lowestPriceCurrencyColumn}
         SUM(visible_quantity) AS visible_quantity
       FROM option_activity GROUP BY catalog_catalog_item_id, option_id
     ), market_counts AS (
       SELECT market.option_id, SUM(${units})::integer AS count
       FROM option_market AS market
       WHERE ${qualifications.join(" AND ") || "TRUE"}
       GROUP BY market.option_id
     ),
     counted AS (
       SELECT
         facet_values.option_id,
         facet_values.label,
         COALESCE(market_counts.count, 0)::integer AS count,
         facet_values.value_kind,
         facet_values.display_order,
         facet_values.numeric_value,
         facet_values.selected
       FROM facet_values
       LEFT JOIN market_counts
         ON market_counts.option_id = facet_values.option_id
     ),
     ranked AS (
       SELECT
         counted.*,
         ROW_NUMBER() OVER (ORDER BY counted.selected DESC, ${orderBy}) AS facet_rank
       FROM counted
     )
     SELECT option_id, label, count
     FROM ranked
     WHERE selected OR (count > 0 AND facet_rank <= ${FACET_VALUE_LIMIT})
     ORDER BY selected DESC, ${orderBy}`,
      values,
    );

    return result.rows.map((row) => ({
      id: row.option_id,
      label: row.label,
      count: Number(row.count),
      selected: selectedOptionIds.includes(row.option_id),
    }));
  }

  const result = await db.query<{
    option_id: string;
    label: string;
    count: number;
  }>(
    `WITH facet_values AS (
       SELECT
         facet.value->>'optionId' AS option_id,
         MAX(facet.value->>'optionLabel') AS label,
         COALESCE(SUM(listed.items) FILTER (WHERE facet.counts_item), 0)::integer AS count,
         MAX(facet.value->>'valueKind') AS value_kind,
         MIN(NULLIF(facet.value->>'displayOrder', '')::integer) AS display_order,
         MAX(NULLIF(facet.value->>'numericValue', '')::numeric) AS numeric_value,
         BOOL_OR(facet.value->>'optionId' = ANY($${filter.nextParamIndex + 1}::text[])) AS selected
       FROM (${itemsByDimensionList(filter)}) AS listed
       CROSS JOIN LATERAL (
         SELECT element AS value, ROW_NUMBER() OVER (PARTITION BY element->>'optionId') = 1 AS counts_item
         FROM jsonb_array_elements(listed.elements) AS elements(element)
         WHERE element->>'dimensionId' = $${filter.nextParamIndex}
       ) AS facet
       GROUP BY facet.value->>'optionId'
     ),
     ranked AS (
       SELECT *, ROW_NUMBER() OVER (ORDER BY selected DESC, ${orderBy}) AS facet_rank
       FROM facet_values
     )
     SELECT option_id, label, count
     FROM ranked
     WHERE selected OR facet_rank <= ${FACET_VALUE_LIMIT}
     ORDER BY selected DESC, ${orderBy}`,
    [...filter.values, dimensionId, selectedOptionIds],
  );

  return result.rows.map((row) => ({
    id: row.option_id,
    label: row.label,
    count: Number(row.count),
    selected: selectedOptionIds.includes(row.option_id),
  }));
}

function facetKey(kind: DiscoveryFacetKind, id: string): string {
  return `${kind}:${id}`;
}

function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit ?? Number.NaN)) {
    return 50;
  }

  return Math.min(200, Math.max(1, Math.trunc(limit as number)));
}

function clampOffset(offset: number | undefined): number {
  if (!Number.isFinite(offset ?? Number.NaN)) {
    return 0;
  }

  return Math.min(1_000, Math.max(0, Math.trunc(offset as number)));
}

function encodeSearchCursor(row: SearchIndexItemRow, relevance: boolean, selectedPrice: boolean): string {
  const rank = Number(row.search_rank ?? 0);
  const baseMatch = Boolean(row.search_base_match);
  const value = relevance
    ? {
        v: RELEVANCE_CURSOR_VERSION,
        id: row.catalog_item_id,
        title: row.title,
        updatedAt: row.updated_at,
        rank,
        baseMatch,
        tier: Number(row.search_exact_tier ?? 0),
        lowestPriceAmount: row.lowest_price_amount,
      }
    : {
        ...(selectedPrice ? { pv: SELECTED_PRICE_CURSOR_VERSION } : {}),
        id: row.catalog_item_id,
        title: row.title,
        updatedAt: row.updated_at,
        rank,
        baseMatch,
        lowestPriceAmount: row.lowest_price_amount,
      };

  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** Relevance continues only from a complete v2 tuple; nothing defaults into it. */
function decodeRelevanceCursor(cursor: string | undefined) {
  const value = parseCursorObject(cursor);
  if (
    value?.v !== RELEVANCE_CURSOR_VERSION ||
    (value.tier !== 0 && value.tier !== 1) ||
    typeof value.baseMatch !== "boolean" ||
    typeof value.rank !== "number" ||
    !Number.isFinite(value.rank) ||
    typeof value.title !== "string" ||
    typeof value.id !== "string" ||
    value.id.length === 0
  ) {
    return null;
  }

  return { tier: value.tier, baseMatch: value.baseMatch, rank: value.rank, title: value.title, id: value.id };
}

/** Unfiltered explicit sorts keep their legacy format; selected prices require pv=2. */
function decodeKeysetCursor(cursor: string | undefined, selectedPrice = false) {
  const value = parseCursorObject(cursor);
  if (!value) {
    return null;
  }
  if (
    selectedPrice &&
    (value.pv !== SELECTED_PRICE_CURSOR_VERSION ||
      typeof value.id !== "string" ||
      !value.id ||
      !(
        value.lowestPriceAmount === null ||
        (typeof value.lowestPriceAmount === "string" && /^\d+(?:\.\d+)?$/.test(value.lowestPriceAmount))
      ))
  ) {
    return null;
  }

  return {
    id: String(value.id ?? ""),
    title: String(value.title ?? ""),
    updatedAt: String(value.updatedAt ?? ""),
    lowestPriceAmount:
      typeof value.lowestPriceAmount === "string" && value.lowestPriceAmount.length > 0
        ? value.lowestPriceAmount
        : null,
  };
}

function parseCursorObject(cursor: string | undefined): Readonly<Record<string, unknown>> | null {
  if (!cursor) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : null;
  } catch {
    return null;
  }
}

function halfVectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}
