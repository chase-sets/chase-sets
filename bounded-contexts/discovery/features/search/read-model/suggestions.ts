import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { DiscoverySearchSuggestion } from "../../../support/client-support/contracts";
import { clampDiscoverySearchSuggestionLimit, truncateDiscoverySearchSuggestionQuery } from "../domain/normalization";
import type { QueryVocabulary } from "../domain/query-vocabulary-policy";
import { buildSearchSynonymQueries } from "../domain/search-synonyms";
import { cardVariantColumnSql } from "./card-variant";
import { lookupServedSearchSetCodes } from "./queries";

type DiscoverySearchSuggestionRow = Readonly<{
  catalog_item_id: string;
  title: string;
  subtitle: string | null;
  slug: string;
  category: string | null;
  card_variant: string | null;
}>;

export async function suggestDiscoveryItems(
  db: PgQueryable,
  query: string,
  queryVocabulary: QueryVocabulary,
  requestedLimit?: number,
): Promise<DiscoverySearchSuggestion[]> {
  const queries = await buildSearchSynonymQueries(
    truncateDiscoverySearchSuggestionQuery(query),
    (codes) => lookupServedSearchSetCodes(db, codes),
    queryVocabulary,
    true,
  );
  if (!queries.simple) {
    return [];
  }

  const limit = clampDiscoverySearchSuggestionLimit(requestedLimit);
  const result = await db.query<DiscoverySearchSuggestionRow>(
    `SELECT catalog_item_id, title, subtitle, slug,
            CASE WHEN jsonb_array_length(category_names) > 0 THEN category_names ->> 0 ELSE NULL END AS category,
            ${cardVariantColumnSql("discovery_search_items.catalog_item_id")}
       FROM discovery_search_items
      WHERE status = $1
        AND (search_text @@ to_tsquery('english', $2) OR search_text_simple @@ to_tsquery('simple', $3))
      ORDER BY (ts_rank(search_text, to_tsquery('english', $2)) + ts_rank(search_text_simple, to_tsquery('simple', $3))) DESC,
               title ASC,
               catalog_item_id ASC
      LIMIT $4`,
    ["active", queries.english, queries.simple, limit],
  );

  return result.rows.map((row) => ({
    catalogItemId: row.catalog_item_id,
    title: row.title,
    subtitle: row.subtitle,
    slug: row.slug,
    category: row.category,
    cardVariant: row.card_variant,
  }));
}
