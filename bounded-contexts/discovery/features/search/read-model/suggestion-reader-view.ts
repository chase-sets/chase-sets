import type { PgQueryable } from "@chase-sets/event-core-postgres";

export const discoverySuggestionReaderViewExistsSql =
  "SELECT to_regclass('public.discovery_suggestion_items') IS NOT NULL AS installed";
export const lockDiscoverySuggestionReaderViewSql =
  "LOCK TABLE public.discovery_suggestion_items IN ACCESS EXCLUSIVE MODE";
export const discoverySuggestionReaderViewLockKey = "discovery-suggestion-reader-view-lifecycle";
export const lockDiscoverySuggestionReaderViewLifecycleSql =
  "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))";

// The read role receives SELECT on the view, not on either table generation.
// Item details are public only when active. The incumbent synonym resolver
// also uses bare set codes from non-active rows: preserve code membership
// without exposing any of those rows' identity, display or search fields.
export const discoverySuggestionReaderViewSql = `CREATE OR REPLACE VIEW public.discovery_suggestion_items
WITH (security_invoker = false, security_barrier = true) AS
SELECT catalog_item_id, title, subtitle, slug, category_names, set_code, status, search_text, search_text_simple
FROM public.discovery_search_items
WHERE status = 'active'
UNION ALL
SELECT NULL::text, NULL::text, NULL::text, NULL::text, NULL::jsonb, hidden.set_code, NULL::text, NULL::tsvector, NULL::tsvector
FROM public.discovery_search_items AS hidden
WHERE hidden.status <> 'active' AND hidden.set_code IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.discovery_search_items AS visible
    WHERE visible.status = 'active' AND visible.set_code = hidden.set_code
  )
GROUP BY hidden.set_code`;

export async function lockDiscoverySuggestionReaderViewLifecycle(db: PgQueryable): Promise<void> {
  await db.query(lockDiscoverySuggestionReaderViewLifecycleSql, [discoverySuggestionReaderViewLockKey]);
}

/** Run in the owner's transaction, before touching either generation. */
export async function installDiscoverySuggestionReaderView(db: PgQueryable): Promise<void> {
  await lockDiscoverySuggestionReaderViewLifecycle(db);
  await db.query(discoverySuggestionReaderViewSql);
}

/** Run inside the rebuild transaction before taking its final table locks. */
export async function lockDiscoverySuggestionReaderView(db: PgQueryable): Promise<boolean> {
  // Serialize even if the view is absent. Otherwise it can first appear in
  // another transaction after this check while still bound to the old table.
  await lockDiscoverySuggestionReaderViewLifecycle(db);
  const { rows } = await db.query<{ installed: boolean }>(discoverySuggestionReaderViewExistsSql);
  if (!rows[0]?.installed) return false;
  await db.query(lockDiscoverySuggestionReaderViewSql);
  return true;
}
