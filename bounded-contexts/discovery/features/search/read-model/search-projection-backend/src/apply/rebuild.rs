//! Generation population and swap. The group owns the transaction and must
//! reset subscription progress on that same transaction before committing.
//! Never complete a generation here: replay and blocked streams are caller state.
use super::{Applied, Error, Pass, Transaction, cascade::Item};
use serde_json::json;

const CREATE: &[&str] = &[
    "DROP TABLE IF EXISTS discovery_search_items_rebuild",
    "CREATE TABLE discovery_search_items_rebuild (LIKE discovery_search_items INCLUDING ALL)",
    "DROP TABLE IF EXISTS discovery_search_item_identity_terms_rebuild",
    "CREATE TABLE discovery_search_item_identity_terms_rebuild (LIKE discovery_search_item_identity_terms INCLUDING ALL)",
];

const MARKET: &str = "UPDATE discovery_search_items_rebuild AS item
     SET (lowest_price_amount, lowest_price_currency_code, visible_quantity) = (
       SELECT
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_amount::numeric) ELSE NULL END AS lowest_price_amount,
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_currency_code) ELSE NULL END AS lowest_price_currency_code,
         SUM(LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ))::integer AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = item.catalog_item_id
         AND listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0
     )";

const PRESERVE: &str = "UPDATE discovery_search_items_rebuild AS shadow
     SET search_embedding = active.search_embedding,
         embedding_model = active.embedding_model,
         embedding_updated_at = active.embedding_updated_at
     FROM discovery_search_items AS active
     WHERE shadow.catalog_item_id = active.catalog_item_id
       AND shadow.embedded_text_hash IS NOT DISTINCT FROM active.embedded_text_hash
       AND active.search_embedding IS NOT NULL
       AND active.embedding_model IS NOT NULL
       AND active.embedding_updated_at IS NOT NULL";

const SWAP: &[&str] = &[
    "ALTER TABLE discovery_search_items RENAME TO discovery_search_items_previous",
    "ALTER TABLE discovery_search_items_rebuild RENAME TO discovery_search_items",
    "ALTER TABLE discovery_search_items_previous RENAME TO discovery_search_items_rebuild",
    "ALTER TABLE discovery_search_item_identity_terms RENAME TO discovery_search_item_identity_terms_previous",
    "ALTER TABLE discovery_search_item_identity_terms_rebuild RENAME TO discovery_search_item_identity_terms",
    "ALTER TABLE discovery_search_item_identity_terms_previous RENAME TO discovery_search_item_identity_terms_rebuild",
];

const LIFECYCLE: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))";
const INSTALLED: &str = "SELECT
  to_regclass('public.discovery_suggestion_items') IS NOT NULL AS suggestions,
  to_regclass('public.discovery_similar_items_reader') IS NOT NULL AS similar";
const LOCK_SUGGESTIONS: &str =
    "LOCK TABLE public.discovery_suggestion_items IN ACCESS EXCLUSIVE MODE";
const LOCK_TABLES: &str = "LOCK TABLE discovery_search_items, discovery_search_item_identity_terms IN ACCESS EXCLUSIVE MODE";

const SIMILAR: &str = r#"CREATE OR REPLACE VIEW public.discovery_similar_items_reader
WITH (security_invoker = false, security_barrier = true) AS
SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback,
       category_slugs, category_names, search_embedding,
       CASE WHEN discovery_search_items.blueprint_id IN ('bpr_seed_pokemon_card_single', 'bpr_seed_magic_card_print', 'bpr_seed_one_piece_card_print', 'bpr_seed_lorcana_card_print', 'bpr_seed_yugioh_card_print') THEN nullif(btrim(jsonb_path_query_first(discovery_search_items.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') END AS card_variant
FROM public.discovery_search_items
WHERE status = 'active'"#;

const SUGGESTIONS: &str = r#"CREATE OR REPLACE VIEW public.discovery_suggestion_items
WITH (security_invoker = false, security_barrier = true) AS
SELECT catalog_item_id, title, subtitle, slug, category_names, set_code, status, search_text, search_text_simple,
       CASE WHEN discovery_search_items.blueprint_id IN ('bpr_seed_pokemon_card_single', 'bpr_seed_magic_card_print', 'bpr_seed_one_piece_card_print', 'bpr_seed_lorcana_card_print', 'bpr_seed_yugioh_card_print') THEN nullif(btrim(jsonb_path_query_first(discovery_search_items.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') END AS card_variant
FROM public.discovery_search_items
WHERE status = 'active'
UNION ALL
SELECT NULL::text, NULL::text, NULL::text, NULL::text, NULL::jsonb, hidden.set_code, NULL::text, NULL::tsvector, NULL::tsvector, NULL::text
FROM public.discovery_search_items AS hidden
WHERE hidden.status <> 'active' AND hidden.set_code IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.discovery_search_items AS visible
    WHERE visible.status = 'active' AND visible.set_code = hidden.set_code
  )
GROUP BY hidden.set_code"#;

named_row! {
    pub struct Presence {
        pub suggestions: bool,
        pub similar: bool,
    }
}

/// Keep installed reader identities bound to the serving table across the swap.
pub fn rebuild<T: Transaction>(tx: &mut T, aliases: bool) -> Applied<T> {
    let mut pass = Pass { tx, aliases };
    for sql in CREATE {
        pass.query(sql, &[])?;
    }

    let items = pass.query("SELECT catalog_item_id AS catalog_item_id FROM discovery_search_catalog_items ORDER BY catalog_item_id ASC", &[])?;
    for row in items.rows {
        let item: Item = serde_json::from_value(row).map_err(|_| Error::InvalidRow)?;
        pass.rebuild_item(&item.catalog_item_id)?;
    }
    pass.query(MARKET, &[])?;

    // Probe in a fresh snapshot after any concurrent installer has committed.
    pass.query(
        LIFECYCLE,
        &[json!("discovery-suggestion-reader-view-lifecycle")],
    )?;
    let mut rows = pass.query(INSTALLED, &[])?.rows;
    if rows.len() != 1 {
        return Err(Error::InvalidRow);
    }
    let presence: Presence =
        serde_json::from_value(rows.remove(0)).map_err(|_| Error::InvalidRow)?;
    // LOCK TABLE on suggestions also locks the base table. Take the similar
    // view lock first by replacing its definition against the current table.
    if presence.similar {
        pass.query(SIMILAR, &[])?;
    }
    if presence.suggestions {
        pass.query(LOCK_SUGGESTIONS, &[])?;
    }
    pass.query(LOCK_TABLES, &[])?;
    pass.query(PRESERVE, &[])?;
    pass.query(MARKET, &[])?;
    for sql in SWAP {
        pass.query(sql, &[])?;
    }
    if presence.suggestions {
        pass.query(SUGGESTIONS, &[])?;
    }
    if presence.similar {
        pass.query(SIMILAR, &[])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apply::{Cursor, Reply};

    #[derive(Default)]
    struct Probe {
        presence: Vec<serde_json::Value>,
        seen: Vec<&'static str>,
    }

    impl Transaction for Probe {
        type Error = ();
        fn query(&mut self, sql: &'static str, _: &[serde_json::Value]) -> Result<Reply, ()> {
            self.seen.push(sql);
            let rows = if sql == INSTALLED {
                std::mem::take(&mut self.presence)
            } else {
                vec![]
            };
            Ok(Reply { rows, count: 0 })
        }
        fn load_cursor(&mut self) -> Result<Cursor, ()> {
            panic!()
        }
        fn save_cursor(&mut self, _: Cursor, _: usize) -> Result<(), ()> {
            panic!()
        }
        fn now(&mut self) -> Result<String, ()> {
            panic!()
        }
    }

    #[test]
    fn require_one_named_boolean_for_each_reader_before_locking() {
        for presence in [
            vec![],
            vec![json!([false, false])],
            vec![json!({"suggestions":true})],
            vec![json!({"similar":true})],
            vec![json!({"suggestions":null,"similar":false})],
            vec![json!({"suggestions":false,"similar":null})],
            vec![json!({"suggestions":"false","similar":false})],
            vec![json!({"suggestions":false,"similar":0})],
            vec![json!({"suggestions":false,"similar":false}); 2],
        ] {
            let mut tx = Probe {
                presence,
                ..Probe::default()
            };
            assert_eq!(rebuild(&mut tx, false), Err(Error::InvalidRow));
            assert!(tx.seen.ends_with(&[LIFECYCLE, INSTALLED]));
        }
    }

    #[test]
    fn lock_and_rebind_only_installed_readers_in_incumbent_order() {
        for (suggestions, similar) in [(false, false), (true, false), (false, true), (true, true)] {
            let mut tx = Probe {
                presence: vec![json!({"suggestions": suggestions, "similar": similar})],
                ..Probe::default()
            };
            rebuild(&mut tx, false).unwrap();
            let mut expected = vec![LIFECYCLE, INSTALLED];
            if similar {
                expected.push(SIMILAR);
            }
            if suggestions {
                expected.push(LOCK_SUGGESTIONS);
            }
            expected.extend([LOCK_TABLES, PRESERVE, MARKET]);
            expected.extend_from_slice(SWAP);
            if suggestions {
                expected.push(SUGGESTIONS);
            }
            if similar {
                expected.push(SIMILAR);
            }
            let first_market = tx.seen.iter().position(|&s| s == MARKET).unwrap();
            assert_eq!(tx.seen[first_market + 1..], expected);
        }
    }
}
