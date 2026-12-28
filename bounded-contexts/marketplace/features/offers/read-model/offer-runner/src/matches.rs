//! The realtime values the incumbent's `emitOfferPatch` reads back after a
//! write: the buyer's own offer, and one Match (or its removal) for every
//! seller who could fill it. The reads are `loadRealtimeOffer`,
//! `loadInterestedSellerAccountIds` and `listOfferMatchesForSellers`, whose
//! `offer.*` this port replaces with the public columns, the numeric price as
//! the text node-postgres returns; the values are `response-shape.ts`'s.
use crate::{PROJECTION, Stop};
use serde_json::{Map, Value, json};

pub const OFFER_SQL: &str = r#"SELECT offer.offer_id, offer.buyer_account_id, offer.catalog_catalog_item_id, offer.product_id, offer.item_title, offer.item_subtitle, offer.selected_options, offer.product_summary, offer.price_amount::text AS price_amount, offer.price_currency_code, offer.last_stream_version, offer.quantity_requested, offer.status, offer.accepted_seller_account_id, offer.accepted_listing_id, offer.accepted_inventory_item_id, offer.listing_evidence_policy_hash, offer.listing_evidence_snapshot_hash, offer.accepted_at, offer.created_at, offer.updated_at, COALESCE(availability.offers_status = 'unavailable', FALSE) AS offers_away
     FROM marketplace_offer_pages AS offer
     LEFT JOIN marketplace_seller_listing_availability_pages AS availability
       ON availability.account_id = offer.buyer_account_id
     WHERE offer.offer_id = $1"#;
/// One page of a buyer's submitted offers after the last one read.
/// `emitBuyerAccountOfferMatchPatches` walks these for the account and listing
/// projections.
pub const BUYER_OFFERS_SQL: &str = r#"SELECT offer_id
       FROM marketplace_offer_pages
       WHERE buyer_account_id = $1
         AND status = 'submitted'
         AND offer_id > $2
       ORDER BY offer_id ASC
       LIMIT 100"#;
/// The incumbent's page size, which [`BUYER_OFFERS_SQL`] also names.
pub const BUYER_OFFERS_PAGE: usize = 100;
/// Sellers with an active Listing or available inventory for the product.
pub const SELLERS_SQL: &str = r#"SELECT account_id
     FROM marketplace_listing_pages
     WHERE product_id = $1
       AND status = 'active'
     UNION
     SELECT inventory_item.account_id
     FROM marketplace_supply_items AS inventory_item
     WHERE inventory_item.product_id = $1
       AND inventory_item.total_quantity > (
         SELECT COALESCE(SUM(supply_hold.quantity), 0)
         FROM marketplace_supply_holds AS supply_hold
         WHERE supply_hold.item_id = inventory_item.item_id
           AND supply_hold.status = 'active'
       )"#;
/// `offer-runner-sql.test.ts` compares this with the text the incumbent sends.
pub const MATCHES_SQL: &str = r#"WITH seller_accounts AS (
       SELECT DISTINCT unnest($2::text[]) AS seller_account_id
     )
     SELECT
       seller_account.seller_account_id,
       
  offer.offer_id, offer.buyer_account_id, offer.catalog_catalog_item_id, offer.product_id, offer.item_title, offer.item_subtitle, offer.selected_options, offer.product_summary, offer.price_amount::text AS price_amount, offer.price_currency_code, offer.last_stream_version, offer.quantity_requested, offer.status, offer.accepted_seller_account_id, offer.accepted_listing_id, offer.accepted_inventory_item_id, offer.listing_evidence_policy_hash, offer.listing_evidence_snapshot_hash, offer.accepted_at, offer.created_at, offer.updated_at,
  buyer.display_name AS buyer_display_name,
  buyer.average_rating_as_buyer::text AS buyer_average_rating,
  COALESCE(buyer.rating_count_as_buyer, 0)::integer AS buyer_review_count,
  matched_listing.listing_id,
  matched_listing.listing_price_amount::text AS listing_price_amount,
  matched_listing.listing_price_currency_code,
  matched_listing.listing_stream_version,
  matched_listing.listing_quantity_cap,
  matched_listing.listing_visible_quantity,
  matched_listing.listing_visible_quantity AS seller_available_quantity,
  (matched_listing.listing_price_amount - offer.price_amount)::numeric(12,2)::text AS offer_price_gap_amount,
  CASE
    WHEN matched_listing.listing_price_amount > 0
      THEN LEAST(ROUND((offer.price_amount / matched_listing.listing_price_amount) * 10000), 2147483647)::integer
    ELSE 0
  END AS offer_to_listing_price_bps,
  COALESCE(availability.status, 'available') AS seller_listing_availability_status,
  CASE
    WHEN membership.offer_id IS NULL THEN NULL
    WHEN policy.state->>'status' IS DISTINCT FROM 'active' THEN 'unavailable'
    WHEN policy.last_stream_version IS DISTINCT FROM policy_stream.current_version THEN 'refresh_required'
    WHEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(policy.state->'authority'->'offers') selected
                     WHERE selected->>'offerId' = offer.offer_id) THEN 'unavailable'
    WHEN evaluation.evidence->>'policyRevision' = policy.state->>'revision'
         AND evaluation.status = 'held' THEN 'held'
    WHEN evaluation.evidence->>'policyRevision' = policy.state->>'revision'
         AND evaluation.status = 'applied' AND evaluation.reason = 'market-price-target'
         AND evaluation.last_stream_version = offer.last_stream_version
         AND (evaluation.evidence->'marketPrice'->>'freshUntil')::timestamptz > now() THEN NULL
    WHEN consent_target.result->>'status' = 'held' THEN 'held'
    WHEN consent_target.result->>'status' = 'target'
         AND consent_target.result->>'unitItemAmount' = offer.price_amount::numeric(12,2)::text
         AND (consent_target.result->'evidence'->'marketPrice'->>'freshUntil')::timestamptz > now()
         AND (evaluation.offer_id IS NULL OR evaluation.evidence->>'policyRevision' IS DISTINCT FROM policy.state->>'revision') THEN NULL
    ELSE 'refresh_required'
  END AS managed_status,
       
  CASE WHEN matched_listing.listing_id IS NOT NULL THEN 'listing' ELSE 'inventory' END AS fill_source,
  matched_inventory.inventory_item_id,
  matched_inventory.inventory_available_quantity
     FROM seller_accounts AS seller_account
     INNER JOIN marketplace_offer_pages AS offer
       ON offer.offer_id = $1
     
  LEFT JOIN LATERAL (
    SELECT
      listing.listing_id,
      listing.price_amount AS listing_price_amount,
      listing.price_currency_code AS listing_price_currency_code,
      listing.listing_stream_version,
      listing.quantity_cap AS listing_quantity_cap,
      LEAST(
        listing.quantity_cap,
        GREATEST(
          item.total_quantity - COALESCE(active_holds.held_quantity, 0),
          0
        )
      )::integer AS listing_visible_quantity
    FROM marketplace_listing_pages AS listing
    INNER JOIN marketplace_supply_items AS item
      ON item.item_id = listing.inventory_item_id
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(supply_hold.quantity), 0)::integer AS held_quantity
      FROM marketplace_supply_holds AS supply_hold
      WHERE supply_hold.item_id = item.item_id
        AND supply_hold.status = 'active'
    ) AS active_holds ON TRUE
    WHERE listing.account_id = seller_account.seller_account_id
      AND listing.status = 'active'
      AND listing.product_id = offer.product_id
      AND listing.price_currency_code IS NOT NULL
      AND offer.price_currency_code IS NOT NULL
      AND listing.price_currency_code = offer.price_currency_code
      AND listing.listing_stream_version > 0
      AND offer.last_stream_version > 0
    ORDER BY
      CASE
        WHEN listing.price_amount > 0 THEN offer.price_amount / listing.price_amount
        ELSE 0
      END DESC,
      listing.price_amount ASC,
      listing.updated_at DESC,
      listing.listing_id ASC
    LIMIT 1
  ) AS matched_listing ON TRUE
  LEFT JOIN LATERAL (
    SELECT
      inventory_item.item_id AS inventory_item_id,
      (inventory_item.total_quantity - COALESCE(inventory_holds.held_quantity, 0))::integer
        AS inventory_available_quantity
    FROM marketplace_supply_items AS inventory_item
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(supply_hold.quantity), 0)::integer AS held_quantity
      FROM marketplace_supply_holds AS supply_hold
      WHERE supply_hold.item_id = inventory_item.item_id
        AND supply_hold.status = 'active'
    ) AS inventory_holds ON TRUE
    WHERE matched_listing.listing_id IS NULL
      AND inventory_item.account_id = seller_account.seller_account_id
      AND inventory_item.product_id = offer.product_id
      AND inventory_item.total_quantity - COALESCE(inventory_holds.held_quantity, 0) > 0
    ORDER BY inventory_available_quantity DESC, inventory_item.item_id ASC
    LIMIT 1
  ) AS matched_inventory ON TRUE
     
    LEFT JOIN LATERAL (
      SELECT offer_id, policy_id FROM marketplace_buyer_offer_policy_memberships WHERE offer_id = offer.offer_id
      UNION
      SELECT offer.offer_id, binding.payload->>'policyId' FROM event_store_events AS binding
      WHERE binding.stream_id = 'marketplace.offer-' || offer.offer_id
        AND binding.event_type = 'marketplace.offer.buyer-policy-bound'
      LIMIT 1
    ) AS membership ON TRUE
    LEFT JOIN marketplace_buyer_offer_policy_pages AS policy ON policy.policy_id = membership.policy_id
    LEFT JOIN event_store_streams AS policy_stream ON policy_stream.stream_id = 'marketplace.offer-policy-' || membership.policy_id
    LEFT JOIN marketplace_managed_offer_audit AS evaluation ON evaluation.offer_id = offer.offer_id
    LEFT JOIN LATERAL (
      SELECT selected.value->'result' AS result
      FROM event_store_events AS consent
      CROSS JOIN LATERAL jsonb_array_elements(consent.payload->'outcomes') AS selected(value)
      WHERE consent.stream_id = 'marketplace.offer-policy-' || membership.policy_id
        AND consent.event_type = 'marketplace.offer-policy.authorized'
        AND consent.payload->>'revision' = policy.state->>'revision'
        AND selected.value->>'offerId' = offer.offer_id
      ORDER BY consent.stream_version DESC LIMIT 1
    ) AS consent_target ON TRUE
    LEFT JOIN marketplace_offer_seller_declines AS seller_offer_decline
      ON seller_offer_decline.seller_account_id = seller_account.seller_account_id
     AND seller_offer_decline.offer_id = offer.offer_id
     LEFT JOIN marketplace_account_pages AS buyer
       ON buyer.account_id = offer.buyer_account_id
     LEFT JOIN marketplace_seller_listing_availability_pages AS availability
       ON availability.account_id = seller_account.seller_account_id
     WHERE offer.status = 'submitted'
    AND offer.price_currency_code IS NOT NULL
    AND offer.last_stream_version > 0
    AND buyer.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM marketplace_seller_listing_availability_pages AS buyer_availability
      WHERE buyer_availability.account_id = offer.buyer_account_id
        AND buyer_availability.offers_status = 'unavailable'
    )
    AND offer.buyer_account_id <> seller_account.seller_account_id
    AND (matched_listing.listing_id IS NOT NULL OR matched_inventory.inventory_item_id IS NOT NULL)
       AND seller_offer_decline.offer_id IS NULL"#;

/// `publicOfferFields`: every member a buyer, seller or subscriber may see.
pub const PUBLIC_FIELDS: [&str; 41] = [
    "offer_id",
    "buyer_account_id",
    "catalog_catalog_item_id",
    "product_id",
    "item_title",
    "item_subtitle",
    "selected_options",
    "product_summary",
    "price_amount",
    "price_currency_code",
    "last_stream_version",
    "quantity_requested",
    "status",
    "accepted_seller_account_id",
    "accepted_listing_id",
    "accepted_inventory_item_id",
    "listing_evidence_policy_hash",
    "listing_evidence_snapshot_hash",
    "accepted_seller_average_rating",
    "accepted_seller_review_count",
    "accepted_at",
    "created_at",
    "updated_at",
    "fill_source",
    "inventory_item_id",
    "inventory_available_quantity",
    "listing_id",
    "listing_price_amount",
    "listing_price_currency_code",
    "listing_stream_version",
    "listing_quantity_cap",
    "listing_visible_quantity",
    "offer_price_gap_amount",
    "offer_to_listing_price_bps",
    "buyer_display_name",
    "buyer_average_rating",
    "buyer_review_count",
    "seller_available_quantity",
    "seller_listing_availability_status",
    "can_fulfill",
    "managed_status",
];

/// The members `mapOfferMatchRow` drops from an inventory Match, which has no
/// Listing.
pub const LISTING_ONLY: [&str; 13] = [
    "listing_id",
    "listing_price_amount",
    "listing_price_currency_code",
    "listing_stream_version",
    "listing_quantity_cap",
    "listing_visible_quantity",
    "offer_price_gap_amount",
    "offer_to_listing_price_bps",
    "seller_available_quantity",
    "seller_listing_availability_status",
    "accepted_listing_id",
    "listing_evidence_policy_hash",
    "listing_evidence_snapshot_hash",
];
/// The members `mapListingOfferMatchRow` drops from a Listing Match.
pub const INVENTORY_ONLY: [&str; 2] = ["inventory_item_id", "inventory_available_quantity"];

const MANAGED_STATUSES: [&str; 3] = ["unavailable", "held", "refresh_required"];

/// `omitPrivateOfferResponseFields`: the public members, each selected option
/// as its two ids. An array element that is null throws there; one that is
/// not an object has neither id.
pub fn public_offer(row: &Map<String, Value>) -> Result<Map<String, Value>, Stop> {
    let mut out: Map<String, Value> = PUBLIC_FIELDS
        .iter()
        .filter_map(|field| row.get(*field).map(|v| ((*field).to_owned(), v.clone())))
        .collect();
    if let Some(Value::Array(options)) = out.get_mut("selected_options") {
        for option in options.iter_mut() {
            let ids: Map<String, Value> = match option {
                Value::Null => return Err(Stop::Throw),
                Value::Object(option) => ["dimensionId", "optionId"]
                    .iter()
                    .filter_map(|id| option.get(*id).map(|v| ((*id).to_owned(), v.clone())))
                    .collect(),
                _ => Map::new(),
            };
            *option = Value::Object(ids);
        }
    }
    if let Some(status) = out.get("managed_status").filter(|status| !status.is_null()) {
        if !status
            .as_str()
            .is_some_and(|status| MANAGED_STATUSES.contains(&status))
        {
            out.insert("managed_status".into(), json!("unavailable"));
        }
        out.insert("can_fulfill".into(), json!(false));
    }
    Ok(out)
}

/// `Array.isArray(row.selected_options) ? row.selected_options : []`.
fn with_options(mut row: Map<String, Value>) -> Map<String, Value> {
    if !row.get("selected_options").is_some_and(Value::is_array) {
        row.insert("selected_options".into(), json!([]));
    }
    row
}

/// `submittedOfferResponse` of a loaded offer: the public members and the
/// buyer's own standing.
pub fn submitted_offer(row: Map<String, Value>) -> Result<Map<String, Value>, Stop> {
    let row = with_options(row);
    let mut out = public_offer(&row)?;
    if let Some(away @ Value::Bool(_)) = row.get("offers_away") {
        out.insert("offers_away".into(), away.clone());
    }
    Ok(out)
}

/// The public members of `mapOfferMatchRow` for one row of [`MATCHES_SQL`].
/// The SQL already defaults the seller's availability and yields NULL for an
/// unmanaged offer.
pub fn offer_match(row: Map<String, Value>) -> Result<Map<String, Value>, Stop> {
    let mut row = with_options(row);
    let inventory = row.get("fill_source") == Some(&json!("inventory"));
    let dropped: &[&str] = if inventory {
        &LISTING_ONLY
    } else {
        &INVENTORY_ONLY
    };
    let quantity = |name| row.get(name).and_then(Value::as_i64);
    let can_fulfill = !inventory
        && row.get("managed_status").is_none_or(Value::is_null)
        && row.get("seller_listing_availability_status") == Some(&json!("available"))
        && row.get("status") == Some(&json!("submitted"))
        && match (
            quantity("seller_available_quantity"),
            quantity("quantity_requested"),
        ) {
            (Some(available), Some(requested)) => available >= requested,
            _ => false,
        };
    for name in dropped {
        row.remove(*name);
    }
    row.insert("can_fulfill".into(), json!(can_fulfill));
    public_offer(&row)
}

/// `marketplaceRealtimeTopics.accountOffers`.
pub fn offers_topic(account: &str) -> String {
    format!("account:{account}:offers")
}

/// `marketplaceRealtimeTopics.accountOfferMatches`.
pub fn matches_topic(account: &str) -> String {
    format!("account:{account}:offer-matches")
}

fn patch(topic: &str, change: Value) -> Value {
    json!({
        "kind": "projection.patch",
        "context": "marketplace",
        "projection": PROJECTION,
        "topics": [topic],
        "changes": [change],
    })
}

/// `createMarketplaceSubmittedOfferPatch` over [`submitted_offer`]'s value.
pub fn submitted_patch(topic: &str, offer_id: &str, offer: Map<String, Value>) -> Value {
    patch(
        topic,
        json!({"op": "upsert", "entity": "marketplace.offer", "id": offer_id, "value": offer}),
    )
}

/// `createMarketplaceOfferMatchPatch`: the seller's Match, or its removal when
/// the offer no longer matches them.
pub fn match_patch(topic: &str, offer_id: &str, found: Option<Map<String, Value>>) -> Value {
    patch(
        topic,
        match found {
            Some(value) => {
                json!({"op": "upsert", "entity": "marketplace.offerMatch", "id": offer_id, "value": value})
            }
            None => json!({"op": "remove", "entity": "marketplace.offerMatch", "id": offer_id}),
        },
    )
}
