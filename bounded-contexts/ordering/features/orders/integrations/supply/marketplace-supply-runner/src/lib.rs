//! The leased group that keeps what Ordering knows of Marketplace's listings:
//! Marketplace's listing, seller availability and seller order capacity facts
//! and Catalog's Product Measure facts, both subscriptions under the group's
//! one lease, with its replay-only recovery and the operator's blocked-stream
//! retry of either member. No bootstrap, readiness or serving change. Each
//! stored fact becomes the statements of
//! `buildOrderingMarketplaceSupplyProjectionHandlers` with node-postgres's binds
//! over the passthrough payload; a capacity fact also reconciles the seller's At
//! Capacity signal, as the order pages do. See the README for what this does not
//! cover.
use chase_sets_ordering_order_page_runner::bind;
pub use chase_sets_ordering_order_page_runner::{Statement, Stop};
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "ordering-marketplace-supply-input-projection";
pub const LEASE: &str = "projection-group:ordering.ordering-marketplace-supply-input-projection";
pub const SUBSCRIPTION: &str = "ordering.marketplace-supply-input-projection";
pub const MARKETPLACE_KEY: &str = "ordering-marketplace-supply-input-projection:marketplace:v3";
pub const CATALOG_KEY: &str = "ordering-marketplace-supply-input-projection:catalog:v1";
/// Each subscription's manifest `order`: Marketplace, then Catalog.
pub const MARKETPLACE_ORDER: u32 = 30;
pub const CATALOG_ORDER: u32 = 31;

pub const CREATED: &str = "marketplace.listing.created";
pub const PRICE_UPDATED: &str = "marketplace.listing.price-updated";
pub const QUANTITY_CAP_UPDATED: &str = "marketplace.listing.quantity-cap-updated";
pub const PURCHASE_LIMITS_UPDATED: &str = "marketplace.listing.purchase-limits-updated";
pub const CERTIFICATION_SET: &str = "marketplace.listing.certification-number-set";
pub const PUBLISHED: &str = "marketplace.listing.published";
pub const PAUSED: &str = "marketplace.listing.paused";
pub const WITHDRAWN: &str = "marketplace.listing.withdrawn";
pub const DISABLED: &str = "marketplace.seller-listing-availability.disabled";
pub const ENABLED: &str = "marketplace.seller-listing-availability.enabled";
pub const CAPACITY_SET: &str = "marketplace.seller-order-capacity.set";
pub const CAPACITY_CLEARED: &str = "marketplace.seller-order-capacity.cleared";
/// The Marketplace subscription's manifest event types, in its order.
pub const MARKETPLACE_EVENT_TYPES: [&str; 12] = [
    CREATED,
    PRICE_UPDATED,
    QUANTITY_CAP_UPDATED,
    PURCHASE_LIMITS_UPDATED,
    CERTIFICATION_SET,
    PUBLISHED,
    PAUSED,
    WITHDRAWN,
    DISABLED,
    ENABLED,
    CAPACITY_SET,
    CAPACITY_CLEARED,
];
/// The Catalog subscription's manifest event types, in its order.
pub const CATALOG_EVENT_TYPES: [&str; 3] = [
    "catalog.catalog-item.product-measures-resolved",
    "catalog.catalog-item.product-measures-publication-part-recorded",
    "catalog.catalog-item.product-measures-publication-completed",
];
/// The group's `ownedTables`. Its reset is replay-only: the availability and
/// capacity rows its handlers also move are kept, and so are the listings.
pub const OWNED_TABLES: &[&str] = &["ordering_market_listing_inputs"];
const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

const fn replay(
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "ordering",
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
        rejected: "ordering marketplace supply mutation rejected",
        interrupted: "ordering marketplace supply transaction interrupted",
    }
}

pub const MARKETPLACE: Replay = replay("marketplace", 3, MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);
pub const CATALOG: Replay = replay("catalog", 1, CATALOG_KEY, &CATALOG_EVENT_TYPES);

// The incumbent's statements, byte for byte.
/// A listing as created, or created again over an older version of its row.
pub const CREATED_SQL: &str = r#"INSERT INTO ordering_market_listing_inputs (
           listing_id,
           seller_account_id,
           inventory_item_id,
           catalog_catalog_item_id,
           product_id,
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
           fee_locks,
           quantity_cap,
           max_units_per_order,
           max_units_per_day,
           max_units_per_customer_account,
           seller_listing_availability_status,
           status,
           updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, COALESCE((SELECT status FROM ordering_seller_listing_availability_inputs WHERE account_id = $2), 'available'), 'draft', $29
         )
         ON CONFLICT (listing_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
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
              fee_locks = EXCLUDED.fee_locks,
             quantity_cap = EXCLUDED.quantity_cap,
             max_units_per_order = EXCLUDED.max_units_per_order,
             max_units_per_day = EXCLUDED.max_units_per_day,
             max_units_per_customer_account = EXCLUDED.max_units_per_customer_account,
             seller_listing_availability_status = ordering_market_listing_inputs.seller_listing_availability_status,
             status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at
         WHERE ordering_market_listing_inputs.listing_stream_version < EXCLUDED.listing_stream_version"#;
/// The Product Measure replacement: each listing of the item takes its
/// product's snapshot.
pub const REPLACE_SQL: &str = r#"WITH resolved_products AS (
           SELECT measure
           FROM jsonb_array_elements($2::jsonb) AS product(measure)
         )
         UPDATE ordering_market_listing_inputs AS listing
         SET product_measure_snapshot = (
               SELECT measure
               FROM resolved_products
               WHERE measure->>'productId' = listing.product_id
               LIMIT 1
             ),
             updated_at = $3
         WHERE listing.catalog_catalog_item_id = $1"#;
/// A new price, over an older version of the row.
pub const PRICE_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET price_amount = $2,
             price_currency_code = $3,
             listing_stream_version = $4,
             marketplace_sales_fee_unit_amount = $5,
             seller_net_unit_amount = $6,
             shipping_allowance_percentage_bps = $7,
             terms_schedule_id = $8,
             terms_agreement_id = $9,
              terms_resolved_at = $10,
              fee_locks = $11,
              updated_at = $12
         WHERE listing_id = $1
           AND listing_stream_version < $4"#;
/// A new quantity cap, with its fees and, where the fact names them, its limits.
pub const QUANTITY_CAP_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET quantity_cap = $2,
             marketplace_sales_fee_unit_amount = $3,
             seller_net_unit_amount = $4,
             shipping_allowance_percentage_bps = $5,
             terms_schedule_id = $6,
             terms_agreement_id = $7,
              terms_resolved_at = $8,
              fee_locks = $9,
              max_units_per_order = CASE WHEN $10 THEN $11 ELSE max_units_per_order END,
              max_units_per_day = CASE WHEN $10 THEN $12 ELSE max_units_per_day END,
              max_units_per_customer_account = CASE WHEN $10 THEN $13 ELSE max_units_per_customer_account END,
              updated_at = $14
         WHERE listing_id = $1"#;
/// New purchase limits.
pub const PURCHASE_LIMITS_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET max_units_per_order = $2,
             max_units_per_day = $3,
             max_units_per_customer_account = $4,
             updated_at = $5
         WHERE listing_id = $1"#;
/// A graded card's certification number.
pub const CERTIFICATION_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET graded_card = jsonb_set(graded_card, '{certificationNumber}', to_jsonb($2::text)),
             updated_at = $3
         WHERE listing_id = $1"#;
pub const PUBLISHED_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET status = 'active',
             updated_at = $2
         WHERE listing_id = $1"#;
pub const PAUSED_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET status = 'paused',
             updated_at = $2
         WHERE listing_id = $1"#;
pub const WITHDRAWN_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET status = 'withdrawn',
             updated_at = $2
         WHERE listing_id = $1"#;
/// A seller who stops listing, which a later listing reads,
pub const DISABLED_SQL: &str = r#"INSERT INTO ordering_seller_listing_availability_inputs (
           account_id,
           status,
           updated_at
         ) VALUES ($1, 'unavailable', $2)
         ON CONFLICT (account_id) DO UPDATE SET
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at"#;
/// and the listings it already has.
pub const HIDE_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET seller_listing_availability_status = 'unavailable',
             updated_at = $2
         WHERE seller_account_id = $1"#;
/// A seller who lists again,
pub const ENABLED_SQL: &str = r#"INSERT INTO ordering_seller_listing_availability_inputs (
           account_id,
           status,
           updated_at
         ) VALUES ($1, 'available', $2)
         ON CONFLICT (account_id) DO UPDATE SET
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at"#;
/// and the listings it already has.
pub const RESTORE_SQL: &str = r#"UPDATE ordering_market_listing_inputs
         SET seller_listing_availability_status = 'available',
             updated_at = $2
         WHERE seller_account_id = $1"#;
/// A seller's cap on Open Orders.
pub const CAPACITY_SET_SQL: &str = r#"INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (seller_account_id) DO UPDATE
         SET max_open_orders = EXCLUDED.max_open_orders,
             updated_at = EXCLUDED.updated_at"#;
/// No cap.
pub const CAPACITY_CLEARED_SQL: &str = r#"INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders, updated_at)
         VALUES ($1, NULL, $2)
         ON CONFLICT (seller_account_id) DO UPDATE
         SET max_open_orders = NULL,
             updated_at = EXCLUDED.updated_at"#;

/// What a fact does: its statements in order, then the seller whose At Capacity
/// signal it reconciles.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub statements: Vec<Statement>,
    pub reconcile: Option<String>,
}

/// `value ?? fallback` as it is bound.
fn or(
    value: Option<&Value>,
    fallback: &str,
    name: &'static str,
) -> Result<Option<String>, Stop> {
    Ok(bind(value, name)?.or_else(|| Some(fallback.to_owned())))
}

/// `JSON.stringify(Array.isArray(value) ? value : [])`.
fn array_json(value: Option<&Value>) -> Option<String> {
    Some(
        value
            .filter(|value| value.is_array())
            .map_or_else(|| "[]".to_owned(), js::stringify),
    )
}

/// `value && typeof value === "object" ? JSON.stringify(value) : null`.
fn object_json(value: Option<&Value>) -> Option<String> {
    value
        .filter(|value| value.is_array() || value.is_object())
        .map(js::stringify)
}

/// The Marketplace member's writes for a fact, or `None` for a type outside its
/// subscription.
pub fn marketplace(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !MARKETPLACE_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |name| bind(data.get(name), name);
    let recorded = || Some(row.recorded_at.clone());
    let version = || Some(row.version.to_string());
    // `streamId.replace(prefix, "")`: its first occurrence, wherever that is,
    // and the whole id where there is none. It never throws.
    let listing = || Some(row.stream.replacen(LISTING_STREAM_PREFIX, "", 1));
    let allowance = || {
        let name = "shippingAllowancePercentageBps";
        or(data.get(name), "500", name)
    };
    // `data.purchaseLimits?.name ?? null`: a value that is not an object has none.
    let limits = data.get("purchaseLimits");
    let limit = |name| bind(limits.and_then(|limits| limits.get(name)), name);
    let one = |sql, values| vec![Statement { sql, values }];
    let mut reconcile = None;
    let statements = match kind {
        CREATED => one(
            CREATED_SQL,
            vec![
                get("listingId")?,
                get("accountId")?,
                get("inventoryItemId")?,
                get("catalogItemId")?,
                get("productId")?,
                get("itemTitle")?,
                get("itemSubtitle")?,
                array_json(data.get("selectedOptions")),
                get("productSummary")?,
                object_json(data.get("productMeasureSnapshot")),
                object_json(data.get("gradedCard")),
                get("storageLocationName")?,
                get("shipFromCode")?,
                // `JSON.stringify(undefined)` is undefined, bound as NULL.
                data.get("shipFromAddress").map(js::stringify),
                get("priceAmount")?,
                get("priceCurrencyCode")?,
                version(),
                get("marketplaceSalesFeeUnitAmount")?,
                get("sellerNetUnitAmount")?,
                allowance()?,
                get("termsScheduleId")?,
                get("termsAgreementId")?,
                get("termsResolvedAt")?,
                array_json(data.get("feeLocks")),
                get("quantityCap")?,
                limit("maxUnitsPerOrder")?,
                limit("maxUnitsPerDay")?,
                limit("maxUnitsPerCustomerAccount")?,
                recorded(),
            ],
        ),
        PRICE_UPDATED => one(
            PRICE_SQL,
            vec![
                listing(),
                get("priceAmount")?,
                get("priceCurrencyCode")?,
                version(),
                get("marketplaceSalesFeeUnitAmount")?,
                get("sellerNetUnitAmount")?,
                allowance()?,
                get("termsScheduleId")?,
                get("termsAgreementId")?,
                get("termsResolvedAt")?,
                array_json(data.get("feeLocks")),
                recorded(),
            ],
        ),
        QUANTITY_CAP_UPDATED => one(
            QUANTITY_CAP_SQL,
            vec![
                listing(),
                get("quantityCap")?,
                get("marketplaceSalesFeeUnitAmount")?,
                get("sellerNetUnitAmount")?,
                allowance()?,
                get("termsScheduleId")?,
                get("termsAgreementId")?,
                get("termsResolvedAt")?,
                array_json(data.get("feeLocks")),
                // `!== undefined`: limits stored as null are named, and clear.
                Some(limits.is_some().to_string()),
                limit("maxUnitsPerOrder")?,
                limit("maxUnitsPerDay")?,
                limit("maxUnitsPerCustomerAccount")?,
                recorded(),
            ],
        ),
        PURCHASE_LIMITS_UPDATED => {
            // This handler reads its limits without `?.`.
            if limits.is_none_or(Value::is_null) {
                return Err(Stop::Poison);
            }
            one(
                PURCHASE_LIMITS_SQL,
                vec![
                    listing(),
                    limit("maxUnitsPerOrder")?,
                    limit("maxUnitsPerDay")?,
                    limit("maxUnitsPerCustomerAccount")?,
                    recorded(),
                ],
            )
        }
        CERTIFICATION_SET => one(
            CERTIFICATION_SQL,
            vec![listing(), get("certificationNumber")?, recorded()],
        ),
        PUBLISHED => one(PUBLISHED_SQL, vec![listing(), recorded()]),
        PAUSED => one(PAUSED_SQL, vec![listing(), recorded()]),
        WITHDRAWN => one(WITHDRAWN_SQL, vec![listing(), recorded()]),
        DISABLED | ENABLED => {
            let (latch, listings) = if kind == DISABLED {
                (DISABLED_SQL, HIDE_SQL)
            } else {
                (ENABLED_SQL, RESTORE_SQL)
            };
            let values = vec![get("accountId")?, recorded()];
            vec![
                Statement {
                    sql: latch,
                    values: values.clone(),
                },
                Statement {
                    sql: listings,
                    values,
                },
            ]
        }
        _ => {
            // The signal's decision trims the account, which throws on any other
            // value but null; the row refuses null before it.
            reconcile = match data.get("accountId") {
                Some(Value::String(seller)) => Some(seller.clone()),
                None | Some(Value::Null) => None,
                Some(_) => return Err(Stop::Poison),
            };
            if kind == CAPACITY_SET {
                one(
                    CAPACITY_SET_SQL,
                    vec![reconcile.clone(), get("maxOpenOrders")?, recorded()],
                )
            } else {
                one(CAPACITY_CLEARED_SQL, vec![reconcile.clone(), recorded()])
            }
        }
    };
    Ok(Some(Plan {
        statements,
        reconcile,
    }))
}

/// Whether a fact is one of the Catalog member's, whose Product Measure facts
/// are staged and replaced in `postgres`. A payload that is not an object is
/// refused, as the page read refuses it first.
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

/// The incumbent's `replace`: the products bound as their JSON when they are an
/// array, otherwise as none.
pub fn replacement(item: Option<String>, products: Option<&Value>, recorded_at: &str) -> Statement {
    Statement {
        sql: REPLACE_SQL,
        values: vec![item, array_json(products), Some(recorded_at.to_owned())],
    }
}
