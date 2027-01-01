const active = "FROM discovery_search_items WHERE status = 'active'";

/**
 * Finds a row while an active item waits for its embedding, which is what the enrichment job selects: an item without
 * one, or with one of another model than $1. It is asked up to once a second, and each of its parts reads one end of a
 * partial index. The lowest and the highest model, and not a search for another one, because PostgreSQL could expect to
 * find one of those early and then read the whole table.
 */
export const searchEmbeddingWaitingSql =
  "SELECT 1 WHERE " +
  [
    `EXISTS (SELECT 1 ${active} AND embedding_updated_at IS NULL)`,
    `EXISTS (SELECT 1 ${active} AND embedding_model IS NULL)`,
    `(SELECT min(embedding_model) ${active}) < $1`,
    `(SELECT max(embedding_model) ${active}) > $1`,
  ].join(" OR ");
