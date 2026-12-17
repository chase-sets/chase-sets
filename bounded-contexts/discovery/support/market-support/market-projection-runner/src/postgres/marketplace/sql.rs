//! The incumbent's Marketplace statements, verbatim or as its row helpers
//! (`upsertRow`, `updateRow`, `transitionStatus`) generate them.
/// The incumbent selects the `jsonb` value; read here as its text and parsed
/// as node-postgres parses it.
pub const PRODUCT_MEASURES: &str = "SELECT measure_snapshot::text AS measure_snapshot
     FROM discovery_market_product_measures
     WHERE catalog_item_id = $1
       AND product_id = $2";

pub const CURRENT_SLUGS: &str = "SELECT listing_slug, product_slug
         FROM discovery_market_listings
         WHERE listing_id = $1";

/// `upsertRow` over `MARKET_LISTING_CREATED_COLUMNS` with the `selected_options`
/// `jsonb` cast (the two object columns bind uncast JSON text or NULL), updating `MARKET_LISTING_CREATED_UPDATE_COLUMNS`, guarded by
/// `listing_stream_version`.
pub const LISTING_CREATED: &str = "INSERT INTO discovery_market_listings (listing_id, listing_slug, product_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title, item_subtitle, selected_options, product_summary, product_measure_snapshot, graded_card, storage_location_name, ship_from_code, price_amount, price_currency_code, listing_stream_version, shipping_allowance_percentage_bps, quantity_cap, max_units_per_order, max_units_per_day, max_units_per_customer_account, supply_total_quantity, active_held_quantity, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28) ON CONFLICT (listing_id) DO UPDATE SET listing_slug = EXCLUDED.listing_slug, product_slug = EXCLUDED.product_slug, account_id = EXCLUDED.account_id, inventory_item_id = EXCLUDED.inventory_item_id, catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id, product_id = EXCLUDED.product_id, item_title = EXCLUDED.item_title, item_subtitle = EXCLUDED.item_subtitle, selected_options = EXCLUDED.selected_options, product_summary = EXCLUDED.product_summary, product_measure_snapshot = EXCLUDED.product_measure_snapshot, graded_card = EXCLUDED.graded_card, storage_location_name = EXCLUDED.storage_location_name, ship_from_code = EXCLUDED.ship_from_code, price_amount = EXCLUDED.price_amount, price_currency_code = EXCLUDED.price_currency_code, listing_stream_version = EXCLUDED.listing_stream_version, shipping_allowance_percentage_bps = EXCLUDED.shipping_allowance_percentage_bps, quantity_cap = EXCLUDED.quantity_cap, max_units_per_order = EXCLUDED.max_units_per_order, max_units_per_day = EXCLUDED.max_units_per_day, max_units_per_customer_account = EXCLUDED.max_units_per_customer_account, supply_total_quantity = EXCLUDED.supply_total_quantity, active_held_quantity = EXCLUDED.active_held_quantity, updated_at = EXCLUDED.updated_at WHERE discovery_market_listings.listing_stream_version < EXCLUDED.listing_stream_version";

pub const LISTING_SUPPLY: &str = "UPDATE discovery_market_listings AS listing
     SET supply_total_quantity = supply.total_quantity,
         active_held_quantity = COALESCE(holds.held_quantity, 0)
     FROM discovery_market_supply_items AS supply
     LEFT JOIN (
       SELECT item_id, SUM(quantity)::integer AS held_quantity
       FROM discovery_market_supply_holds
       WHERE status = 'active'
       GROUP BY item_id
     ) AS holds
       ON holds.item_id = supply.item_id
     WHERE supply.item_id = $1
       AND listing.inventory_item_id = supply.item_id
     RETURNING listing.listing_id";

pub const PRICE_UPDATED: &str = "UPDATE discovery_market_listings
         SET price_amount = $2,
             price_currency_code = $3,
             listing_stream_version = $4,
             shipping_allowance_percentage_bps = COALESCE($5, shipping_allowance_percentage_bps),
             updated_at = $6
         WHERE listing_id = $1
           AND listing_stream_version < $4";

pub const QUANTITY_CAP_UPDATED: &str = "UPDATE discovery_market_listings
         SET quantity_cap = $2,
             shipping_allowance_percentage_bps = COALESCE($3, shipping_allowance_percentage_bps),
             max_units_per_order = CASE WHEN $4 THEN $5 ELSE max_units_per_order END,
             max_units_per_day = CASE WHEN $4 THEN $6 ELSE max_units_per_day END,
             max_units_per_customer_account = CASE WHEN $4 THEN $7 ELSE max_units_per_customer_account END,
             updated_at = $8
         WHERE listing_id = $1";

/// `updateRow` over the three limits and `updated_at`, keyed by listing.
pub const PURCHASE_LIMITS_UPDATED: &str = "UPDATE discovery_market_listings SET max_units_per_order = $1, max_units_per_day = $2, max_units_per_customer_account = $3, updated_at = $4 WHERE listing_id = $5";

pub const CERTIFICATION_NUMBER_SET: &str = "UPDATE discovery_market_listings
         SET graded_card = jsonb_set(graded_card, '{certificationNumber}', to_jsonb($2::text)),
             updated_at = $3
         WHERE listing_id = $1";

/// `transitionStatus` on a listing.
pub const LISTING_STATUS: &str =
    "UPDATE discovery_market_listings SET status = $1, updated_at = $2 WHERE listing_id = $3";

/// `upsertRow` over `MARKET_ACCOUNT_AVAILABILITY_COLUMNS`, every column but
/// the key updated.
pub const AVAILABILITY: &str = "INSERT INTO discovery_market_accounts (account_id, seller_listing_availability_status, seller_listing_availability_reason_category, seller_listing_available_again_on, seller_available_again_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (account_id) DO UPDATE SET seller_listing_availability_status = EXCLUDED.seller_listing_availability_status, seller_listing_availability_reason_category = EXCLUDED.seller_listing_availability_reason_category, seller_listing_available_again_on = EXCLUDED.seller_listing_available_again_on, seller_available_again_at = EXCLUDED.seller_available_again_at, updated_at = EXCLUDED.updated_at";

/// `upsertRow` over `OFFER_DEMAND_MATCH_CREATED_COLUMNS` with the options
/// cast, updating `OFFER_DEMAND_MATCH_UPDATE_COLUMNS`, guarded by the offer
/// version.
pub const OFFER_SUBMITTED: &str = "INSERT INTO discovery_offer_demand_matches (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, item_subtitle, selected_options, product_summary, price_amount, price_currency_code, offer_stream_version, quantity_requested, status, accepted_seller_account_id, accepted_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) ON CONFLICT (offer_id) DO UPDATE SET buyer_account_id = EXCLUDED.buyer_account_id, catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id, product_id = EXCLUDED.product_id, item_title = EXCLUDED.item_title, item_subtitle = EXCLUDED.item_subtitle, selected_options = EXCLUDED.selected_options, product_summary = EXCLUDED.product_summary, price_amount = EXCLUDED.price_amount, price_currency_code = EXCLUDED.price_currency_code, offer_stream_version = EXCLUDED.offer_stream_version, quantity_requested = EXCLUDED.quantity_requested, status = EXCLUDED.status, accepted_seller_account_id = EXCLUDED.accepted_seller_account_id, accepted_at = EXCLUDED.accepted_at, updated_at = EXCLUDED.updated_at WHERE discovery_offer_demand_matches.offer_stream_version < EXCLUDED.offer_stream_version";

pub const OFFER_PRICE_UPDATED: &str = "UPDATE discovery_offer_demand_matches
         SET price_amount = $2,
             price_currency_code = $3,
             offer_stream_version = $4,
             updated_at = $5
         WHERE offer_id = $1
           AND offer_stream_version < $4
         RETURNING offer_id";

pub const OFFER_LIFECYCLE: &str = "UPDATE discovery_offer_demand_matches
     SET status = $2,
         offer_stream_version = $3,
         updated_at = $4
     WHERE offer_id = $1
       AND offer_stream_version < $3
     RETURNING offer_id";

pub const OFFER_ACCEPTED: &str = "UPDATE discovery_offer_demand_matches
         SET status = 'accepted',
             accepted_seller_account_id = $2,
             accepted_at = $3,
             updated_at = $3,
             offer_stream_version = $4
         WHERE offer_id = $1
           AND offer_stream_version < $4
         RETURNING offer_id";

pub const ACCEPTED_SELL_LIST_LINE: &str = "DELETE FROM discovery_item_detail_sell_list_lines
         WHERE seller_account_id = $1
           AND line_type = 'selected-offer'
           AND offer_id = $2";

pub const REVIEW_SUBMITTED: &str = "INSERT INTO discovery_market_account_reviews (
           review_id,
           order_id,
           author_account_id,
           subject_account_id,
           author_role,
           rating,
           feedback,
           status,
           submitted_at,
           updated_at,
           held,
           scoring_disposition,
           scoring_reason_code,
           scoring_policy_version,
           scoring_source_fact_versions,
           scoring_operational_signal
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $8, false, $9, $10, $11, $12::jsonb, $13)
         ON CONFLICT (review_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           author_account_id = EXCLUDED.author_account_id,
           subject_account_id = EXCLUDED.subject_account_id,
           author_role = EXCLUDED.author_role,
           rating = EXCLUDED.rating,
           feedback = EXCLUDED.feedback,
           status = EXCLUDED.status,
           scoring_disposition = EXCLUDED.scoring_disposition,
           scoring_reason_code = EXCLUDED.scoring_reason_code,
           scoring_policy_version = EXCLUDED.scoring_policy_version,
           scoring_source_fact_versions = EXCLUDED.scoring_source_fact_versions,
           scoring_operational_signal = EXCLUDED.scoring_operational_signal,
           submitted_at = COALESCE(discovery_market_account_reviews.submitted_at, EXCLUDED.submitted_at),
           updated_at = EXCLUDED.updated_at";

/// `updateRow` with `returning: ["subject_account_id"]`.
pub const REVIEW_UPDATED: &str = "UPDATE discovery_market_account_reviews SET rating = $1, feedback = $2, updated_at = $3 WHERE review_id = $4 RETURNING subject_account_id";

/// `transitionStatus` with `returning: ["subject_account_id"]`.
pub const REVIEW_WITHDRAWN: &str = "UPDATE discovery_market_account_reviews SET status = $1, updated_at = $2 WHERE review_id = $3 RETURNING subject_account_id";

pub const REVIEW_REVEALED: &str = "UPDATE discovery_market_account_reviews
         SET revealed_at = $2
         WHERE review_id = $1
           AND revealed_at IS NULL
         RETURNING subject_account_id";

pub const FEEDBACK_REDACTED: &str = "UPDATE discovery_market_account_reviews
         SET feedback = NULL,
             feedback_redacted_at = $2,
             updated_at = $2
         WHERE review_id = $1";

pub const REPLY_SUBMITTED: &str = "UPDATE discovery_market_account_reviews
         SET reply_id = $2,
             reply_feedback = $3,
             reply_status = 'active',
             reply_submitted_at = $4,
             reply_withdrawn_at = NULL,
             updated_at = $4
         WHERE review_id = $1
         RETURNING subject_account_id";

pub const REPLY_WITHDRAWN: &str = "UPDATE discovery_market_account_reviews
         SET reply_status = 'withdrawn',
             reply_withdrawn_at = $2,
             updated_at = $2
         WHERE review_id = $1
         RETURNING subject_account_id";

pub const SCORING_PROJECTED: &str = "UPDATE discovery_market_account_reviews
         SET scoring_disposition = CASE WHEN author_role = 'buyer' THEN $2 ELSE $4 END,
             scoring_reason_code = CASE WHEN author_role = 'buyer' THEN $3 ELSE $5 END,
             scoring_policy_version = $6,
             scoring_source_fact_versions = $7::jsonb,
             scoring_operational_signal = $8,
             last_scoring_stream_version = $9,
             updated_at = GREATEST(updated_at, $10::timestamptz)
         WHERE order_id = $1
           AND last_scoring_stream_version <= $9
         RETURNING subject_account_id";

pub const REVIEW_HOLD: &str = "UPDATE discovery_market_account_reviews
             SET held = CASE
               WHEN author_role = 'buyer' THEN 'buyer-to-seller' = ANY($2::text[])
               ELSE 'seller-to-buyer' = ANY($2::text[])
             END,
                 updated_at = GREATEST(updated_at, $3::timestamptz)
             WHERE order_id = $1
             RETURNING subject_account_id";

pub const REPUTATION: &str = "INSERT INTO discovery_market_accounts (
       account_id,
       average_rating_as_seller,
       review_count_as_seller,
       rating_count_as_seller,
       rating_1_count_as_seller,
       rating_2_count_as_seller,
       rating_3_count_as_seller,
       rating_4_count_as_seller,
       rating_5_count_as_seller,
       average_rating_as_buyer,
       review_count_as_buyer,
       rating_count_as_buyer,
       rating_1_count_as_buyer,
       rating_2_count_as_buyer,
       rating_3_count_as_buyer,
       rating_4_count_as_buyer,
       rating_5_count_as_buyer,
       reputation_updated_at,
       updated_at
     )
     SELECT
       $1,
       CASE
         WHEN COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included') = 0 THEN NULL
         ELSE ROUND(AVG(rating) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included')::numeric, 2)
       END,
       COUNT(*) FILTER (WHERE author_role = 'buyer')::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included')::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 1)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 2)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 3)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 4)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND scoring_disposition = 'included' AND rating = 5)::integer,
       CASE
         WHEN COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included') = 0 THEN NULL
         ELSE ROUND(AVG(rating) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included')::numeric, 2)
       END,
       COUNT(*) FILTER (WHERE author_role = 'seller')::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included')::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 1)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 2)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 3)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 4)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND scoring_disposition = 'included' AND rating = 5)::integer,
       $2,
       $2
     FROM discovery_market_account_reviews
     WHERE subject_account_id = $1
       AND status = 'active'
       AND revealed_at IS NOT NULL
       AND held = false
     ON CONFLICT (account_id) DO UPDATE SET
       average_rating_as_seller = EXCLUDED.average_rating_as_seller,
       review_count_as_seller = EXCLUDED.review_count_as_seller,
       rating_count_as_seller = EXCLUDED.rating_count_as_seller,
       rating_1_count_as_seller = EXCLUDED.rating_1_count_as_seller,
       rating_2_count_as_seller = EXCLUDED.rating_2_count_as_seller,
       rating_3_count_as_seller = EXCLUDED.rating_3_count_as_seller,
       rating_4_count_as_seller = EXCLUDED.rating_4_count_as_seller,
       rating_5_count_as_seller = EXCLUDED.rating_5_count_as_seller,
       average_rating_as_buyer = EXCLUDED.average_rating_as_buyer,
       review_count_as_buyer = EXCLUDED.review_count_as_buyer,
       rating_count_as_buyer = EXCLUDED.rating_count_as_buyer,
       rating_1_count_as_buyer = EXCLUDED.rating_1_count_as_buyer,
       rating_2_count_as_buyer = EXCLUDED.rating_2_count_as_buyer,
       rating_3_count_as_buyer = EXCLUDED.rating_3_count_as_buyer,
       rating_4_count_as_buyer = EXCLUDED.rating_4_count_as_buyer,
       rating_5_count_as_buyer = EXCLUDED.rating_5_count_as_buyer,
       reputation_updated_at = EXCLUDED.reputation_updated_at,
       updated_at = EXCLUDED.updated_at";
