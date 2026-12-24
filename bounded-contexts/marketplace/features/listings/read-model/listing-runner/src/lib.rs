//! The leased Marketplace listing group: Catalog's Product Measures and
//! Marketplace's own listing, seller availability and order capacity facts
//! into the seller's listing pages, both subscriptions under the group's one
//! lease, with the group's truncating reset-and-replay recovery and the
//! operator's blocked-stream retry of either member. No bootstrap, wake,
//! readiness or serving change. Each stored fact becomes the statements of
//! `buildMarketplaceListingProjectionHandlers` with the values node-postgres
//! would bind, then the seller's realtime patch read back from the page. See
//! the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

/// The read-modify-write edits of a listing's stored photos.
pub mod photos;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use photos::Edit;

pub const PROJECTION: &str = "marketplace-listing-projection";
pub const LEASE: &str = "projection-group:marketplace.marketplace-listing-projection";
/// The Catalog subscription's manifest `order`, which runs first.
pub const CATALOG_ORDER: u32 = 21;
/// The Marketplace subscription's manifest `order`.
pub const MARKETPLACE_ORDER: u32 = 22;
/// The Catalog subscription's manifest event types, in its order.
pub const CATALOG_EVENT_TYPES: [&str; 3] = [
    "catalog.catalog-item.product-measures-resolved",
    "catalog.catalog-item.product-measures-publication-part-recorded",
    "catalog.catalog-item.product-measures-publication-completed",
];
/// The Marketplace subscription's manifest event types, in its order. Neither
/// subscription has stream prefixes.
pub const MARKETPLACE_EVENT_TYPES: [&str; 24] = [
    "marketplace.listing.created",
    "marketplace.listing.photos-added",
    "marketplace.listing.photo-classified",
    "marketplace.listing.photo-replaced",
    "marketplace.listing.photo-removed",
    "marketplace.listing.photos-reordered",
    "marketplace.listing.evidence-requirements-refreshed",
    "marketplace.listing.price-updated",
    "marketplace.listing.quantity-cap-updated",
    "marketplace.listing.purchase-limits-updated",
    "marketplace.listing.certification-number-set",
    "marketplace.listing.published",
    "marketplace.listing.paused",
    "marketplace.listing.auto-unlisted",
    "marketplace.listing.operator-unlisted",
    "marketplace.listing.withdrawn",
    "marketplace.seller-listing-availability.disabled",
    "marketplace.seller-listing-availability.enabled",
    "marketplace.seller-listing-availability.offers-disabled",
    "marketplace.seller-listing-availability.offers-enabled",
    "marketplace.seller-listing-availability.away-window-scheduled",
    "marketplace.seller-listing-availability.away-window-cancelled",
    "marketplace.seller-order-capacity.set",
    "marketplace.seller-order-capacity.cleared",
];
/// The group's `ownedTables`, which its reset truncates together.
pub const OWNED_TABLES: &[&str] = &[
    "marketplace_listing_pages",
    "marketplace_seller_listing_availability_pages",
    "marketplace_seller_order_capacity_pages",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE marketplace_listing_pages, marketplace_seller_listing_availability_pages, marketplace_seller_order_capacity_pages";
const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

const fn replay(
    subscription: &'static str,
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection: PROJECTION,
        source,
        target: "marketplace",
        version,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "marketplace listing mutation rejected",
        interrupted: "marketplace listing transaction interrupted",
    }
}

pub const CATALOG: Replay = replay(
    "marketplace.listing-projection",
    "catalog",
    1,
    "marketplace-listing-projection:catalog:v1",
    &CATALOG_EVENT_TYPES,
);
pub const MARKETPLACE: Replay = replay(
    "marketplace.self-listing-projection",
    "marketplace",
    2,
    "marketplace-listing-projection:marketplace:v2",
    &MARKETPLACE_EVENT_TYPES,
);

/// `loadRealtimeListing`'s `SELECT *` with the table's columns named, so the
/// numeric amounts can be read as the text node-postgres returns.
pub const LISTING: &str = "SELECT listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_language_code, item_title, item_subtitle, selected_options, product_summary, product_measure_snapshot, graded_card, storage_location_name, ship_from_code, ship_from_address, price_amount::text AS price_amount, price_currency_code, listing_stream_version, marketplace_sales_fee_unit_amount::text AS marketplace_sales_fee_unit_amount, seller_net_unit_amount::text AS seller_net_unit_amount, shipping_allowance_percentage_bps, terms_schedule_id, terms_agreement_id, terms_resolved_at, fee_quote_fingerprint, fee_locks, quantity_cap, max_units_per_order, max_units_per_day, max_units_per_customer_account, evidence_requirements, evidence, status, pause_reason, inventory_capacity_recovery_block, created_at, updated_at, follows_stock FROM marketplace_listing_pages WHERE listing_id = $1";
/// `transformListingPhotos`'s read.
pub const READ_EVIDENCE: &str =
    "SELECT evidence FROM marketplace_listing_pages WHERE listing_id = $1";

// The incumbent's statements, byte for byte.
/// `transformListingPhotos`'s write.
pub const WRITE_EVIDENCE: &str = r#"UPDATE marketplace_listing_pages
     SET evidence = $2,
         updated_at = $3
     WHERE listing_id = $1"#;

/// The three pausing events share this text.
pub const PAUSED: &str = r#"UPDATE marketplace_listing_pages
       SET status = 'paused',
           updated_at = $2,
           pause_reason = $3,
           inventory_capacity_recovery_block = $4
       WHERE listing_id = $1"#;

/// A listing behind the page's stream version writes nothing.
pub const CREATED: &str = r#"INSERT INTO marketplace_listing_pages (
          listing_id,
          account_id,
          inventory_item_id,
          catalog_catalog_item_id,
          product_id,
          item_language_code,
          item_title,
          item_subtitle,
          selected_options,
          product_summary,
          product_measure_snapshot,
          graded_card,
          storage_location_name,
          ship_from_code,
          ship_from_address,
          price_amount,
          price_currency_code,
          listing_stream_version,
          marketplace_sales_fee_unit_amount,
          seller_net_unit_amount,
          shipping_allowance_percentage_bps,
          terms_schedule_id,
          terms_agreement_id,
          terms_resolved_at,
          fee_quote_fingerprint,
          fee_locks,
          quantity_cap,
          max_units_per_order,
          max_units_per_day,
          max_units_per_customer_account,
          evidence_requirements,
          evidence,
          status,
          created_at,
          updated_at,
          follows_stock
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, 'draft', $33, $33, $34
        )
        ON CONFLICT (listing_id) DO UPDATE SET
          account_id = EXCLUDED.account_id,
          inventory_item_id = EXCLUDED.inventory_item_id,
          catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
          product_id = EXCLUDED.product_id,
          item_language_code = EXCLUDED.item_language_code,
          item_title = EXCLUDED.item_title,
          item_subtitle = EXCLUDED.item_subtitle,
          selected_options = EXCLUDED.selected_options,
          product_summary = EXCLUDED.product_summary,
          product_measure_snapshot = EXCLUDED.product_measure_snapshot,
          graded_card = EXCLUDED.graded_card,
          storage_location_name = EXCLUDED.storage_location_name,
          ship_from_code = EXCLUDED.ship_from_code,
          ship_from_address = EXCLUDED.ship_from_address,
          price_amount = EXCLUDED.price_amount,
          price_currency_code = EXCLUDED.price_currency_code,
          listing_stream_version = EXCLUDED.listing_stream_version,
          marketplace_sales_fee_unit_amount = EXCLUDED.marketplace_sales_fee_unit_amount,
          seller_net_unit_amount = EXCLUDED.seller_net_unit_amount,
          shipping_allowance_percentage_bps = EXCLUDED.shipping_allowance_percentage_bps,
          terms_schedule_id = EXCLUDED.terms_schedule_id,
          terms_agreement_id = EXCLUDED.terms_agreement_id,
          terms_resolved_at = EXCLUDED.terms_resolved_at,
          fee_quote_fingerprint = EXCLUDED.fee_quote_fingerprint,
          fee_locks = EXCLUDED.fee_locks,
          quantity_cap = EXCLUDED.quantity_cap,
          max_units_per_order = EXCLUDED.max_units_per_order,
          max_units_per_day = EXCLUDED.max_units_per_day,
          max_units_per_customer_account = EXCLUDED.max_units_per_customer_account,
          evidence_requirements = EXCLUDED.evidence_requirements,
          evidence = EXCLUDED.evidence,
          updated_at = EXCLUDED.updated_at,
          follows_stock = EXCLUDED.follows_stock
        WHERE marketplace_listing_pages.listing_stream_version IS NULL
           OR marketplace_listing_pages.listing_stream_version < EXCLUDED.listing_stream_version"#;

/// The Product Measure replacement of every listing of the item.
pub const REPLACE: &str = r#"WITH resolved_products AS (
           SELECT measure
           FROM jsonb_array_elements($2::jsonb) AS product(measure)
         )
         UPDATE marketplace_listing_pages AS listing
         SET product_measure_snapshot = (
               SELECT measure
               FROM resolved_products
               WHERE measure->>'productId' = listing.product_id
               LIMIT 1
             ),
             updated_at = $3
         WHERE listing.catalog_catalog_item_id = $1
         RETURNING listing.listing_id"#;

pub const PHOTOS_ADDED: &str = r#"UPDATE marketplace_listing_pages
         SET evidence = $2,
             updated_at = $3
         WHERE listing_id = $1"#;

pub const REQUIREMENTS: &str = r#"UPDATE marketplace_listing_pages
         SET evidence_requirements = $2,
             updated_at = $3
         WHERE listing_id = $1"#;

/// A price behind the page's stream version writes nothing.
pub const PRICE: &str = r#"UPDATE marketplace_listing_pages
         SET price_amount = $2,
             price_currency_code = $3,
             listing_stream_version = $4,
             marketplace_sales_fee_unit_amount = $5,
             seller_net_unit_amount = $6,
             shipping_allowance_percentage_bps = $7,
             terms_schedule_id = $8,
             terms_agreement_id = $9,
             terms_resolved_at = $10,
             fee_quote_fingerprint = $11,
             fee_locks = $12,
             updated_at = $13
         WHERE listing_id = $1
           AND (listing_stream_version IS NULL OR listing_stream_version < $4)"#;

pub const QUANTITY_CAP: &str = r#"UPDATE marketplace_listing_pages
         SET quantity_cap = $2,
             marketplace_sales_fee_unit_amount = $3,
             seller_net_unit_amount = $4,
             shipping_allowance_percentage_bps = $5,
             terms_schedule_id = $6,
             terms_agreement_id = $7,
             terms_resolved_at = $8,
             fee_quote_fingerprint = $9,
              fee_locks = $10,
              max_units_per_order = CASE WHEN $11 THEN $12 ELSE max_units_per_order END,
              max_units_per_day = CASE WHEN $11 THEN $13 ELSE max_units_per_day END,
              max_units_per_customer_account = CASE WHEN $11 THEN $14 ELSE max_units_per_customer_account END,
              updated_at = $15,
              follows_stock = COALESCE($16::boolean, follows_stock)
         WHERE listing_id = $1"#;

pub const PURCHASE_LIMITS: &str = r#"UPDATE marketplace_listing_pages
         SET max_units_per_order = $2,
             max_units_per_day = $3,
             max_units_per_customer_account = $4,
             updated_at = $5
         WHERE listing_id = $1"#;

pub const CERTIFICATION: &str = r#"UPDATE marketplace_listing_pages
         SET graded_card = jsonb_set(graded_card, '{certificationNumber}', to_jsonb($2::text)),
             updated_at = $3
         WHERE listing_id = $1"#;

pub const PUBLISHED: &str = r#"UPDATE marketplace_listing_pages
         SET status = 'active',
              pause_reason = NULL,
              inventory_capacity_recovery_block = NULL,
              updated_at = $2
         WHERE listing_id = $1"#;

pub const WITHDRAWN: &str = r#"UPDATE marketplace_listing_pages
         SET status = 'withdrawn',
             pause_reason = NULL,
             inventory_capacity_recovery_block = NULL,
             updated_at = $2
         WHERE listing_id = $1"#;

/// The away window is kept, for Offers alone, when the event keeps the other side.
pub const DISABLED: &str = r#"INSERT INTO marketplace_seller_listing_availability_pages AS availability (
           account_id,
           status,
           disabled_reason_category,
           available_again_on,
           available_again_at,
           disabled_at,
           enabled_at,
           away_window_starts_at,
           away_window_ends_at,
           away_window_reason_category,
           updated_at
         ) VALUES ($1, 'unavailable', $2, $3, $4, $5, NULL, NULL, NULL, NULL, $6)
         ON CONFLICT (account_id) DO UPDATE SET
           status = EXCLUDED.status,
           disabled_reason_category = EXCLUDED.disabled_reason_category,
           available_again_on = EXCLUDED.available_again_on,
           available_again_at = EXCLUDED.available_again_at,
           disabled_at = EXCLUDED.disabled_at,
           enabled_at = EXCLUDED.enabled_at,
           away_window_starts_at = CASE WHEN $7 AND availability.away_window_scope IN ('offers', 'both') THEN availability.away_window_starts_at END,
           away_window_ends_at = CASE WHEN $7 AND availability.away_window_scope IN ('offers', 'both') THEN availability.away_window_ends_at END,
           away_window_reason_category = CASE WHEN $7 AND availability.away_window_scope IN ('offers', 'both') THEN availability.away_window_reason_category END,
           away_window_scope = CASE WHEN $7 AND availability.away_window_scope IN ('offers', 'both') THEN 'offers' ELSE 'listings' END,
           updated_at = EXCLUDED.updated_at"#;

pub const ENABLED: &str = r#"INSERT INTO marketplace_seller_listing_availability_pages (
           account_id,
           status,
           disabled_reason_category,
           available_again_on,
           available_again_at,
           disabled_at,
           enabled_at,
           updated_at
         ) VALUES ($1, 'available', NULL, NULL, NULL, NULL, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           status = EXCLUDED.status,
           disabled_reason_category = EXCLUDED.disabled_reason_category,
           available_again_on = EXCLUDED.available_again_on,
           available_again_at = EXCLUDED.available_again_at,
           enabled_at = EXCLUDED.enabled_at,
           updated_at = EXCLUDED.updated_at"#;

pub const CAPACITY: &str = r#"INSERT INTO marketplace_seller_order_capacity_pages (
           account_id,
           max_open_orders,
           updated_at
         ) VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           max_open_orders = EXCLUDED.max_open_orders,
           updated_at = EXCLUDED.updated_at"#;

/// A returned row means Offers went away.
pub const OFFERS_DISABLED: &str = r#"WITH previous AS (
           SELECT availability.offers_status
           FROM marketplace_seller_listing_availability_pages AS availability WHERE account_id = $1
         ), updated AS (
         INSERT INTO marketplace_seller_listing_availability_pages AS availability
           (account_id, offers_status, offers_reason_category, offers_available_again_at, updated_at, offers_stream_version)
         VALUES ($1, 'unavailable', $2, $3, $4, $5)
         ON CONFLICT (account_id) DO UPDATE SET
           offers_status = EXCLUDED.offers_status,
           offers_reason_category = EXCLUDED.offers_reason_category,
           offers_available_again_at = EXCLUDED.offers_available_again_at,
           offers_stream_version = EXCLUDED.offers_stream_version,
           away_window_starts_at = NULL,
           away_window_ends_at = NULL,
           away_window_reason_category = NULL,
           away_window_scope = DEFAULT,
           updated_at = EXCLUDED.updated_at
         WHERE availability.offers_stream_version < EXCLUDED.offers_stream_version
         RETURNING account_id
         ) SELECT account_id FROM updated
           WHERE COALESCE((SELECT previous.offers_status FROM previous), 'available') <> 'unavailable'"#;

/// A returned row means Offers came back.
pub const OFFERS_ENABLED: &str = r#"WITH previous AS (
           SELECT availability.offers_status
           FROM marketplace_seller_listing_availability_pages AS availability WHERE account_id = $1
         ), updated AS (
         INSERT INTO marketplace_seller_listing_availability_pages AS availability (account_id, updated_at, offers_stream_version)
         VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           offers_status = DEFAULT,
           offers_reason_category = NULL,
           offers_available_again_at = NULL,
           offers_stream_version = EXCLUDED.offers_stream_version,
           updated_at = EXCLUDED.updated_at
         WHERE availability.offers_stream_version < EXCLUDED.offers_stream_version
         RETURNING account_id
         ) SELECT account_id FROM updated WHERE (SELECT previous.offers_status FROM previous) = 'unavailable'"#;

pub const CAPACITY_CLEARED: &str = r#"INSERT INTO marketplace_seller_order_capacity_pages (
           account_id,
           max_open_orders,
           updated_at
         ) VALUES ($1, NULL, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           max_open_orders = EXCLUDED.max_open_orders,
           updated_at = EXCLUDED.updated_at"#;

pub const WINDOW_SCHEDULED: &str = r#"INSERT INTO marketplace_seller_listing_availability_pages (
           account_id,
           away_window_starts_at,
           away_window_ends_at,
           away_window_reason_category,
           away_window_scope,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id) DO UPDATE SET
           away_window_starts_at = EXCLUDED.away_window_starts_at,
           away_window_ends_at = EXCLUDED.away_window_ends_at,
           away_window_reason_category = EXCLUDED.away_window_reason_category,
           away_window_scope = EXCLUDED.away_window_scope,
           updated_at = EXCLUDED.updated_at"#;

pub const WINDOW_CANCELLED: &str = r#"INSERT INTO marketplace_seller_listing_availability_pages (
           account_id,
           away_window_starts_at,
           away_window_ends_at,
           away_window_reason_category,
           updated_at
         ) VALUES ($1, NULL, NULL, NULL, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           away_window_starts_at = EXCLUDED.away_window_starts_at,
           away_window_ends_at = EXCLUDED.away_window_ends_at,
           away_window_reason_category = EXCLUDED.away_window_reason_category,
           away_window_scope = DEFAULT,
           updated_at = EXCLUDED.updated_at"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What follows the planned statement.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// Record the listing's patch, whatever the write changed. The id is
    /// `None` when the payload has none, which the write itself refuses.
    Patch(Option<String>),
    /// `assertUpdatedListingRow`: no updated row throws, otherwise the patch.
    PatchUpdated(String),
    /// A price that updated no row is behind the page, which is left alone,
    /// unless there is no page, which throws.
    PatchPriced(String),
    /// Record the patches of the account's submitted offers when the write
    /// returned a row: its Offers went away or came back.
    PatchOffers(Option<String>),
}

#[derive(Debug, PartialEq)]
pub enum Plan {
    Write {
        statement: Statement,
        then: Then,
    },
    /// `transformListingPhotos`: read the page's photos, edit them, write them
    /// back and record the patch. No page throws.
    Photos {
        listing: String,
        at: String,
        edit: Edit,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's handler throws before its transaction commits: reading
    /// a member of missing purchase limits, an `orderedPhotoIds` that is not
    /// an array or a null stored photo. Its strict-per-stream policy
    /// quarantines the stream, and so does this port.
    Poison(&'static str),
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array or object where the incumbent binds a scalar. This port
    /// does not build its node-postgres text; the group stalls until a
    /// handback.
    Coercion(&'static str),
    /// A stored photo that is not an object matched an edit. The incumbent
    /// spreads it (a string into its characters); this port stalls instead.
    Spread,
}

/// Whether the stored fact is one of the Catalog member's Product Measure
/// facts, which are staged and replaced in `postgres`.
pub fn catalog(row: &Fact) -> Result<bool, Stop> {
    if !CATALOG_EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(false);
    }
    match row.payload {
        Value::Object(_) => Ok(true),
        _ => Err(Stop::Data),
    }
}

/// The replacement a `product-measures-resolved` fact makes from its own payload.
pub fn resolved(data: &Map<String, Value>, recorded_at: &str) -> Result<Statement, Stop> {
    Ok(replacement(
        bind(data.get("catalogItemId"), "catalogItemId")?,
        data.get("products"),
        recorded_at,
    ))
}

/// The incumbent's `replace`: the products bound as their JSON when they are
/// an array, otherwise as none.
pub fn replacement(item: Option<String>, products: Option<&Value>, recorded_at: &str) -> Statement {
    Statement {
        sql: REPLACE,
        values: vec![
            item,
            Some(array_json(products)),
            Some(recorded_at.to_owned()),
        ],
    }
}

/// The Marketplace member's write for the stored fact, or `None` for a type
/// outside its subscription. Every throw the handler can reach is checked
/// before any bind is refused: the incumbent quarantines such a fact whatever
/// it bound first, since its transaction rolls back.
pub fn marketplace(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !MARKETPLACE_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |name: &'static str| bind(data.get(name), name);
    let version = Some(row.version.to_string());
    let at = Some(row.recorded_at.clone());
    // `streamId.replace(prefix, "")`: the first occurrence, and no check.
    let listing = || row.stream.replacen(LISTING_STREAM_PREFIX, "", 1);
    let updated = |sql, values| Plan::Write {
        statement: Statement { sql, values },
        then: Then::PatchUpdated(listing()),
    };
    let unpatched = |sql, values| Plan::Write {
        statement: Statement { sql, values },
        then: Then::Nothing,
    };
    let edited = |edit| Plan::Photos {
        listing: listing(),
        at: row.recorded_at.clone(),
        edit,
    };
    let photo = |name: &str| data.get(name).cloned();
    let allowance = || -> Result<Option<String>, Stop> {
        Ok(get("shippingAllowancePercentageBps")?.or_else(|| Some("500".to_owned())))
    };
    // `typeof value === "string" ? value : null`.
    let currency = || {
        data.get("priceCurrencyCode")
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    Ok(Some(match kind {
        "marketplace.listing.created" => {
            let limits = data.get("purchaseLimits");
            Plan::Write {
                statement: Statement {
                    sql: CREATED,
                    values: vec![
                        get("listingId")?,
                        get("accountId")?,
                        get("inventoryItemId")?,
                        get("catalogItemId")?,
                        get("productId")?,
                        get("itemLanguageCode")?,
                        get("itemTitle")?,
                        get("itemSubtitle")?,
                        Some(array_json(data.get("selectedOptions"))),
                        get("productSummary")?,
                        object_json(data.get("productMeasureSnapshot")),
                        object_json(data.get("gradedCard")),
                        get("storageLocationName")?,
                        get("shipFromCode")?,
                        // `JSON.stringify(undefined)` is undefined, bound as NULL.
                        data.get("shipFromAddress").map(js::stringify),
                        get("priceAmount")?,
                        currency(),
                        version,
                        get("marketplaceSalesFeeUnitAmount")?,
                        get("sellerNetUnitAmount")?,
                        allowance()?,
                        get("termsScheduleId")?,
                        get("termsAgreementId")?,
                        get("termsResolvedAt")?,
                        get("feeQuoteFingerprint")?,
                        Some(array_json(data.get("feeLocks"))),
                        get("quantityCap")?,
                        limit(limits, "maxUnitsPerOrder")?,
                        limit(limits, "maxUnitsPerDay")?,
                        limit(limits, "maxUnitsPerCustomerAccount")?,
                        object_json(data.get("evidenceRequirements")),
                        Some(array_json(data.get("evidence"))),
                        at,
                        Some((data.get("followsStock") == Some(&Value::Bool(true))).to_string()),
                    ],
                },
                then: Then::Patch(get("listingId")?),
            }
        }
        "marketplace.listing.photos-added" => updated(
            PHOTOS_ADDED,
            vec![Some(listing()), Some(array_json(data.get("evidence"))), at],
        ),
        "marketplace.listing.photo-classified" => edited(Edit::Classify {
            photo: photo("photoId"),
            fields: ["slotId", "viewKind", "altText", "capturedAt"]
                .into_iter()
                .map(|name| (name, photo(name)))
                .collect(),
        }),
        "marketplace.listing.photo-replaced" => edited(Edit::Replace {
            photo: photo("replacedPhotoId"),
            // An undefined array element is null in its JSON.
            with: photo("photo").unwrap_or(Value::Null),
        }),
        "marketplace.listing.photo-removed" => edited(Edit::Remove {
            photo: photo("photoId"),
        }),
        "marketplace.listing.photos-reordered" => {
            // `orderedPhotoIds.map` throws unless it is an array.
            let Some(Value::Array(ids)) = data.get("orderedPhotoIds") else {
                return Err(Stop::Poison("orderedPhotoIds"));
            };
            edited(Edit::reorder(ids))
        }
        "marketplace.listing.evidence-requirements-refreshed" => updated(
            REQUIREMENTS,
            vec![
                Some(listing()),
                data.get("evidenceRequirements").map(js::stringify),
                at,
            ],
        ),
        "marketplace.listing.price-updated" => Plan::Write {
            statement: Statement {
                sql: PRICE,
                values: vec![
                    Some(listing()),
                    get("priceAmount")?,
                    currency(),
                    version,
                    get("marketplaceSalesFeeUnitAmount")?,
                    get("sellerNetUnitAmount")?,
                    allowance()?,
                    get("termsScheduleId")?,
                    get("termsAgreementId")?,
                    get("termsResolvedAt")?,
                    get("feeQuoteFingerprint")?,
                    Some(array_json(data.get("feeLocks"))),
                    at,
                ],
            },
            then: Then::PatchPriced(listing()),
        },
        "marketplace.listing.quantity-cap-updated" => {
            // `purchaseLimits !== undefined`: a null clears all three.
            let limits = data.get("purchaseLimits");
            updated(
                QUANTITY_CAP,
                vec![
                    Some(listing()),
                    get("quantityCap")?,
                    get("marketplaceSalesFeeUnitAmount")?,
                    get("sellerNetUnitAmount")?,
                    allowance()?,
                    get("termsScheduleId")?,
                    get("termsAgreementId")?,
                    get("termsResolvedAt")?,
                    get("feeQuoteFingerprint")?,
                    Some(array_json(data.get("feeLocks"))),
                    Some(limits.is_some().to_string()),
                    limit(limits, "maxUnitsPerOrder")?,
                    limit(limits, "maxUnitsPerDay")?,
                    limit(limits, "maxUnitsPerCustomerAccount")?,
                    at,
                    get("followsStock")?,
                ],
            )
        }
        "marketplace.listing.purchase-limits-updated" => {
            // Reading a member of null or undefined throws.
            let limits = match data.get("purchaseLimits") {
                None | Some(Value::Null) => return Err(Stop::Poison("purchaseLimits")),
                limits => limits,
            };
            updated(
                PURCHASE_LIMITS,
                vec![
                    Some(listing()),
                    limit(limits, "maxUnitsPerOrder")?,
                    limit(limits, "maxUnitsPerDay")?,
                    limit(limits, "maxUnitsPerCustomerAccount")?,
                    at,
                ],
            )
        }
        "marketplace.listing.certification-number-set" => updated(
            CERTIFICATION,
            vec![Some(listing()), get("certificationNumber")?, at],
        ),
        "marketplace.listing.published" => updated(PUBLISHED, vec![Some(listing()), at]),
        "marketplace.listing.withdrawn" => updated(WITHDRAWN, vec![Some(listing()), at]),
        "marketplace.listing.paused" => {
            let reason = get("reason")?.unwrap_or_else(|| "seller".to_owned());
            // `reason === "inventory-capacity"`, which only a string can be.
            let block = if reason == "inventory-capacity" {
                get("inventoryCapacityRecoveryBlock")?
            } else {
                None
            };
            updated(PAUSED, vec![Some(listing()), at, Some(reason), block])
        }
        // Not the seller's own pause, so the page records no reason.
        "marketplace.listing.auto-unlisted" | "marketplace.listing.operator-unlisted" => {
            updated(PAUSED, vec![Some(listing()), at, None, None])
        }
        "marketplace.seller-listing-availability.disabled" => unpatched(
            DISABLED,
            vec![
                get("accountId")?,
                get("reasonCategory")?,
                get("availableAgainOn")?,
                get("availableAgainAt")?,
                get("disabledAt")?,
                at,
                Some((data.get("preserveOtherSide") == Some(&Value::Bool(true))).to_string()),
            ],
        ),
        "marketplace.seller-listing-availability.enabled" => {
            unpatched(ENABLED, vec![get("accountId")?, get("enabledAt")?, at])
        }
        "marketplace.seller-listing-availability.offers-disabled" => Plan::Write {
            statement: Statement {
                sql: OFFERS_DISABLED,
                values: vec![
                    get("accountId")?,
                    get("reasonCategory")?,
                    get("availableAgainAt")?,
                    at,
                    version,
                ],
            },
            then: Then::PatchOffers(get("accountId")?),
        },
        "marketplace.seller-listing-availability.offers-enabled" => Plan::Write {
            statement: Statement {
                sql: OFFERS_ENABLED,
                values: vec![get("accountId")?, at, version],
            },
            then: Then::PatchOffers(get("accountId")?),
        },
        "marketplace.seller-listing-availability.away-window-scheduled" => unpatched(
            WINDOW_SCHEDULED,
            vec![
                get("accountId")?,
                get("startsAt")?,
                get("endsAt")?,
                get("reasonCategory")?,
                get("scope")?.or_else(|| Some("listings".to_owned())),
                at,
            ],
        ),
        "marketplace.seller-listing-availability.away-window-cancelled" => {
            unpatched(WINDOW_CANCELLED, vec![get("accountId")?, at])
        }
        "marketplace.seller-order-capacity.set" => {
            unpatched(CAPACITY, vec![get("accountId")?, get("maxOpenOrders")?, at])
        }
        // The last subscribed type: an order capacity cleared.
        _ => unpatched(CAPACITY_CLEARED, vec![get("accountId")?, at]),
    }))
}

/// `loadRealtimeListing`'s value: the page's row, with a measure or graded
/// card that is not an object read as null, and options, evidence or fee locks
/// that are not an array read as none.
pub fn listing_value(mut row: Map<String, Value>) -> Map<String, Value> {
    for name in ["product_measure_snapshot", "graded_card"] {
        if !row.get(name).is_some_and(|v| v.is_object() || v.is_array()) {
            row.insert(name.to_owned(), Value::Null);
        }
    }
    for name in ["selected_options", "evidence", "fee_locks"] {
        if !row.get(name).is_some_and(Value::is_array) {
            row.insert(name.to_owned(), json!([]));
        }
    }
    row
}

/// `marketplaceRealtimeTopics.accountListings`.
pub fn listings_topic(account: &str) -> String {
    format!("account:{account}:listings")
}

/// `createMarketplaceListingPatch` over [`listing_value`]'s row.
pub fn listing_patch(topic: &str, listing: Map<String, Value>) -> Value {
    json!({
        "kind": "projection.patch",
        "context": "marketplace",
        "projection": PROJECTION,
        "topics": [topic],
        "changes": [{
            "op": "upsert",
            "entity": "marketplace.sellerListing",
            "id": listing.get("listing_id"),
            "value": listing,
        }],
    })
}

/// `purchaseLimits?.name ?? null`: a value that is not an object has no member.
fn limit(limits: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    bind(
        limits.and_then(Value::as_object).and_then(|l| l.get(name)),
        name,
    )
}

/// `JSON.stringify(Array.isArray(value) ? value : [])`.
fn array_json(value: Option<&Value>) -> String {
    match value {
        Some(list @ Value::Array(_)) => js::stringify(list),
        _ => "[]".to_owned(),
    }
}

/// `value && typeof value === "object" ? JSON.stringify(value) : null`.
fn object_json(value: Option<&Value>) -> Option<String> {
    match value {
        Some(value @ (Value::Array(_) | Value::Object(_))) => Some(js::stringify(value)),
        _ => None,
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`. An
/// array or object is refused (see `Stop`).
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number) => Some(js::stringify(number)),
    })
}
