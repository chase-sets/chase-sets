import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { cardVariantValueSql } from "./card-variant";
import { lockDiscoverySuggestionReaderViewLifecycle } from "./suggestion-reader-view";

export const similarItemsReaderViewSql = `CREATE OR REPLACE VIEW public.discovery_similar_items_reader
WITH (security_invoker = false, security_barrier = true) AS
SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback,
       category_slugs, category_names, search_embedding,
       ${cardVariantValueSql("discovery_search_items")} AS card_variant
FROM public.discovery_search_items
WHERE status = 'active'`;

/** Install only in the Discovery owner's transaction, against the current search generation. */
export async function installSimilarItemsReaderView(db: PgQueryable): Promise<void> {
  await lockDiscoverySuggestionReaderViewLifecycle(db);
  await db.query(similarItemsReaderViewSql);
}
