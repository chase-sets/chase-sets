import type { PgQueryable, PgQueryResult } from "@chase-sets/event-core-postgres";
import { buildDiscoverySearchIdentityTerms } from "../../features/search/read-model/projection";

type IdentityTermVerificationRow = {
  catalog_item_id: string;
  title: string;
  subtitle: string | null;
  status: string;
  resolved_aliases: unknown;
  terms: string[];
};

/** Every item has exactly the terms of its title, subtitle and aliases, and no other item has any. */
export async function verifyDiscoverySearchIdentityTerms(db: PgQueryable) {
  let after: string | null = null;
  let items = 0;
  let terms = 0;
  for (;;) {
    const page: PgQueryResult<IdentityTermVerificationRow> = await db.query<IdentityTermVerificationRow>(
      `SELECT item.catalog_item_id, item.title, item.subtitle, item.status, source.resolved_aliases,
         ARRAY(SELECT term FROM discovery_search_item_identity_terms AS vocabulary
           WHERE vocabulary.catalog_item_id = item.catalog_item_id ORDER BY term) AS terms
       FROM discovery_search_items AS item
       LEFT JOIN discovery_search_catalog_items AS source USING (catalog_item_id)
       WHERE ($1::text IS NULL OR item.catalog_item_id > $1) ORDER BY item.catalog_item_id LIMIT 500`,
      [after],
    );
    for (const item of page.rows) {
      const expected = item.status === "active" ? buildDiscoverySearchIdentityTerms(item) : [];
      const actual = [...item.terms].sort();
      if (JSON.stringify(expected) !== JSON.stringify(actual)) {
        throw new Error(`Identity-term set equality failed for '${item.catalog_item_id}'.`);
      }
      items += 1;
      terms += actual.length;
    }
    if (page.rows.length < 500) break;
    after = page.rows[page.rows.length - 1].catalog_item_id;
  }
  const invalid = await db.query(
    `SELECT term.catalog_item_id FROM discovery_search_item_identity_terms AS term
     LEFT JOIN discovery_search_items AS item USING (catalog_item_id)
     LEFT JOIN discovery_search_catalog_items AS source USING (catalog_item_id)
     WHERE item.catalog_item_id IS NULL OR source.catalog_item_id IS NULL
       OR item.status <> 'active' OR source.status IN ('archived', 'retired') LIMIT 1`,
  );
  if (invalid.rows.length) throw new Error("Identity terms contain orphaned or inactive items.");
  return { items, terms, setEquality: true as const };
}
