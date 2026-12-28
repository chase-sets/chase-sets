use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const BY_REFERENCE: &str = r#"WITH candidate_listing AS (
       SELECT
         listing.*,
         item.slug AS catalog_item_slug,
         account.seller_slug,
         account.seller_display_name,
         account.status AS seller_account_status,
         account.seller_listing_availability_status,
         account.seller_listing_availability_reason_category,
         account.seller_listing_available_again_on::text AS seller_listing_available_again_on,
         account.seller_available_again_at::text AS seller_available_again_at,
         COALESCE(account.seller_at_capacity, false) AS seller_at_capacity,
         account.average_rating_as_seller::text AS seller_average_rating,
         COALESCE(account.rating_count_as_seller, 0)::integer AS seller_review_count,
         COALESCE(account.badges, '[]'::jsonb) AS seller_badges,
         account.founder_number AS seller_founder_number,
         google_feed.payload AS google_shopping_structured_data_payload,
       LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) AS visible_quantity
       FROM (
         -- One indexed lookup per kind of reference. An OR across them, two of
         -- which come from the redirect row, reads every listing. A retired slug
         -- has at most one redirect row, so each subquery is a single value.
         SELECT * FROM discovery_market_listings WHERE listing_id = $1
         UNION ALL
         SELECT * FROM discovery_market_listings WHERE listing_slug = $1 AND listing_slug <> ''
         UNION ALL
         SELECT * FROM discovery_market_listings
         WHERE listing_id = (
           SELECT entity_id FROM discovery_slug_redirects WHERE entity_kind = 'listing' AND slug = $1
         )
         UNION ALL
         SELECT * FROM discovery_market_listings
         WHERE listing_slug <> '' AND listing_slug = (
           SELECT target_slug FROM discovery_slug_redirects WHERE entity_kind = 'listing' AND slug = $1
         )
       ) AS listing
       LEFT JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       LEFT JOIN discovery_item_detail_pages AS item
         ON item.catalog_item_id = listing.catalog_catalog_item_id
       LEFT JOIN discovery_google_shopping_feed_rows AS google_feed
         ON google_feed.listing_id = listing.listing_id
        AND google_feed.eligibility_status = 'eligible'
        AND google_feed.tombstone_status = 'live'
        AND google_feed.payload IS NOT NULL
        AND google_feed.payload <> '{}'::jsonb
     )
     -- Structurally real gates this direct-URL lookup (status/measure-
     -- snapshot/quantity), deliberately NOT seller_listing_availability_status
     -- or at-capacity: a direct listing URL renders visible-but-unbuyable
     -- away/at-capacity messaging instead of a bare "not found" (m127
     -- #4883). Search/browse stays gated on availability via the unchanged
     -- buyerVisibleListingPredicateSql choke point elsewhere.
     SELECT *,
       (SELECT CASE WHEN printed.blueprint_id IN ('bpr_seed_pokemon_card_single', 'bpr_seed_magic_card_print', 'bpr_seed_one_piece_card_print', 'bpr_seed_lorcana_card_print', 'bpr_seed_yugioh_card_print') THEN nullif(btrim(jsonb_path_query_first(printed.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') END FROM discovery_search_items AS printed WHERE printed.catalog_item_id = candidate_listing.catalog_catalog_item_id) AS card_variant
     FROM candidate_listing
     WHERE status = 'active'
       AND seller_account_status = 'active'
       AND product_measure_snapshot IS NOT NULL
       AND visible_quantity > 0
     ORDER BY
       (listing_slug = $1) DESC,
       (listing_id = $1) DESC
     LIMIT 1"#;

/// Like Hono's path parameter, this reference is already percent-decoded.
pub fn listing_detail_query(reference: &str) -> (&'static str, [&str; 1]) {
    (BY_REFERENCE, [reference])
}

// The SQL needs private columns for visibility. Only these fields reach the public response.
#[derive(Deserialize, Serialize)]
pub struct PublicListing {
    listing_id: String,
    listing_slug: String,
    product_slug: String,
    account_id: String,
    seller_slug: Option<String>,
    seller_display_name: Option<String>,
    seller_listing_availability_status: String,
    seller_listing_availability_reason_category: Option<String>,
    seller_listing_available_again_on: Option<String>,
    seller_available_again_at: Option<String>,
    seller_at_capacity: bool,
    seller_average_rating: Option<String>,
    seller_review_count: i32,
    seller_badges: Value,
    seller_founder_number: Option<i32>,
    google_shopping_structured_data_payload: Value,
    catalog_catalog_item_id: String,
    catalog_item_slug: Option<String>,
    product_id: String,
    item_title: Option<String>,
    item_subtitle: Option<String>,
    card_variant: Option<String>,
    selected_options: Value,
    product_summary: Option<String>,
    graded_card: Value,
    ship_from_code: Option<String>,
    price_amount: String,
    price_currency_code: Option<String>,
    listing_stream_version: i32,
    shipping_allowance_percentage_bps: i32,
    max_units_per_order: Option<i32>,
    max_units_per_day: Option<i32>,
    max_units_per_customer_account: Option<i32>,
    status: String,
    visible_quantity: i32,
    created_at: String,
    updated_at: String,
}

fn feed_object(value: Value) -> serde_json::Result<Value> {
    let parsed = match value {
        Value::String(s) if !s.is_empty() => serde_json::from_str(&s)?,
        other => other,
    };
    Ok(if parsed.is_object() {
        parsed
    } else {
        Value::Null
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailResponse {
    status: u16,
    content_type: &'static str,
    body: Value,
}

impl DetailResponse {
    pub fn into_parts(self) -> (u16, Value) {
        (self.status, self.body)
    }
}

pub fn listing_detail_response(row: Option<PublicListing>) -> serde_json::Result<DetailResponse> {
    let (status, body) = if let Some(mut listing) = row {
        if !listing.selected_options.is_array() {
            listing.selected_options = json!([]);
        }
        if let Value::Array(badges) = &mut listing.seller_badges {
            badges.retain(Value::is_string);
        } else {
            listing.seller_badges = json!([]);
        }
        listing.google_shopping_structured_data_payload =
            feed_object(listing.google_shopping_structured_data_payload)?;
        (200, serde_json::to_value(listing)?)
    } else {
        (
            404,
            json!({"error":{"code":"not_found","message":"Listing not found."}}),
        )
    };
    Ok(DetailResponse {
        status,
        content_type: "application/json",
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_the_decoded_reference_verbatim() {
        assert_eq!(listing_detail_query(" a/+ ").1, [" a/+ "]);
    }

    #[test]
    fn stored_feed_strings_follow_object_value() {
        assert_eq!(feed_object(json!("{\"a\":1}")).unwrap(), json!({"a":1}));
        for value in [json!(""), json!("[]"), json!(1), json!(null)] {
            assert_eq!(feed_object(value).unwrap(), Value::Null);
        }
        assert!(feed_object(json!("not json")).is_err());
    }

    #[test]
    fn misses_keep_the_literal_json_error() {
        let reply = listing_detail_response(None).unwrap();
        assert_eq!(reply.status, 404);
        assert_eq!(reply.content_type, "application/json");
        assert_eq!(
            reply.body,
            json!({"error":{"code":"not_found","message":"Listing not found."}})
        );
    }
}
