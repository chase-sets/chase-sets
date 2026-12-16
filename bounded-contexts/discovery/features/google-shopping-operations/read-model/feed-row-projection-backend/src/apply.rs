//! Apply one plan. The caller owns the transaction, the claim and the cursor
//! store; a partial pass commits its chunk and cursor but leaves the event
//! pending. Any error requires rollback.
use crate::Plan;
use crate::row::{self, Facts, RowError};
use serde::Deserialize;
use serde_json::{Value, json};

/// Fan-out listings one transaction may refresh for an event.
pub const BUDGET: usize = 500;
const DEBOUNCE_MS: i32 = 30_000;

#[derive(Debug, PartialEq)]
pub enum Error<E> {
    Port(E),
    InvalidRow,
    Row(RowError),
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Cursor {
    /// The last refreshed listing, in `COLLATE "C"` order.
    pub cursor_id: Option<String>,
    pub completed: bool,
}

#[derive(Debug, Default)]
pub struct Reply {
    pub rows: Vec<Value>,
}

pub trait Transaction {
    type Error;
    /// Integers are int4 numbers; `::jsonb` and `::timestamptz` binds are text.
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply, Self::Error>;
    /// The event's single fan-out site, persisted in the same transaction.
    fn load_cursor(&mut self) -> Result<Cursor, Self::Error>;
    fn save_cursor(&mut self, cursor: Cursor, refreshed: usize) -> Result<(), Self::Error>;
    /// Listings this transaction may still refresh. A chunk that does not fit
    /// is left whole for a later transaction, so chunk boundaries never move.
    fn allowance(&mut self) -> Result<usize, Self::Error>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Complete,
    Partial { refreshed: usize },
}

type Applied<T, R> = Result<R, Error<<T as Transaction>::Error>>;

#[derive(Deserialize)]
struct Listing {
    listing_id: String,
}

/// The incumbent visits every listing of the item in one handler call. This
/// visits at most `BUDGET` per transaction, after the saved listing, in a
/// collation-independent order, and reads one more to know whether it is done.
pub fn apply<T: Transaction>(tx: &mut T, plan: &Plan, indexing: bool) -> Applied<T, Outcome> {
    let cursor = tx.load_cursor().map_err(Error::Port)?;
    if cursor.completed {
        return Ok(Outcome::Complete);
    }
    let rows = tx
        .query(
            sql::AFFECTED,
            &[
                json!(plan.catalog_item_id),
                json!(cursor.cursor_id),
                json!(BUDGET as i32 + 1),
            ],
        )
        .map_err(Error::Port)?
        .rows;
    let mut ids = rows
        .into_iter()
        .map(|row| {
            if !row.is_object() {
                return Err(Error::InvalidRow);
            }
            serde_json::from_value::<Listing>(row)
                .map(|l| l.listing_id)
                .map_err(|_| Error::InvalidRow)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let completed = ids.len() <= BUDGET;
    ids.truncate(BUDGET);
    if ids.len() > tx.allowance().map_err(Error::Port)? {
        tx.save_cursor(cursor, 0).map_err(Error::Port)?;
        return Ok(Outcome::Partial { refreshed: 0 });
    }
    for id in &ids {
        refresh_listing(tx, id, plan.reason, &plan.requested_at, indexing)?;
    }
    let refreshed = ids.len();
    let cursor_id = ids.pop().or(cursor.cursor_id);
    tx.save_cursor(
        Cursor {
            cursor_id,
            completed,
        },
        refreshed,
    )
    .map_err(Error::Port)?;
    Ok(if completed {
        Outcome::Complete
    } else {
        Outcome::Partial { refreshed }
    })
}

/// `refreshGoogleShoppingFeedRowForListing`: false when the listing is gone.
/// The market projection refreshes single listings through the same path.
pub fn refresh_listing<T: Transaction>(
    tx: &mut T,
    listing_id: &str,
    reason: &str,
    requested_at: &str,
    indexing: bool,
) -> Applied<T, bool> {
    let mut rows = tx
        .query(sql::FACTS, &[json!(listing_id)])
        .map_err(Error::Port)?
        .rows;
    if rows.len() > 1 {
        return Err(Error::InvalidRow);
    }
    let Some(row) = rows.pop() else {
        return Ok(false);
    };
    let facts = Facts::from_row(row).map_err(Error::Row)?;
    let feed = row::build(&facts, indexing).map_err(Error::Row)?;
    tx.query(sql::UPSERT, &feed.binds(&facts))
        .map_err(Error::Port)?;
    tx.query(
        sql::ENQUEUE,
        &[
            json!(listing_id),
            json!(json!([reason]).to_string()),
            json!(requested_at),
            json!(DEBOUNCE_MS),
        ],
    )
    .map_err(Error::Port)?;
    Ok(true)
}

pub mod sql {
    /// Not the incumbent's statement: it pages under a cursor instead of
    /// reading every listing in database collation order.
    pub const AFFECTED: &str = r#"SELECT listing_id
     FROM discovery_market_listings
     WHERE catalog_catalog_item_id = $1
       AND ($2::text IS NULL OR listing_id COLLATE "C" > $2::text COLLATE "C")
     ORDER BY listing_id COLLATE "C"
     LIMIT $3::integer"#;

    pub const FACTS: &str = "SELECT
       listing.listing_id,
       listing.listing_slug,
       listing.account_id,
       listing.catalog_catalog_item_id,
       listing.product_id,
       listing.item_title,
       listing.item_subtitle,
       listing.selected_options,
       listing.product_summary,
       listing.ship_from_code,
       listing.price_amount,
       listing.price_currency_code,
       listing.listing_stream_version,
       listing.shipping_allowance_percentage_bps,
       listing.quantity_cap,
       listing.status,
       account.seller_listing_availability_status,
       account.status AS seller_account_status,
       item.title AS catalog_title,
       item.subtitle AS catalog_subtitle,
       item.description AS catalog_description,
       item.status AS catalog_status,
       item.image_urls,
       item.product_asset_sets,
       item.image_fallback,
       item.product_schema
     FROM discovery_market_listings AS listing
     LEFT JOIN discovery_market_accounts AS account
       ON account.account_id = listing.account_id
     LEFT JOIN discovery_item_detail_pages AS item
       ON item.catalog_item_id = listing.catalog_catalog_item_id
     WHERE listing.listing_id = $1";

    pub const UPSERT: &str = "INSERT INTO discovery_google_shopping_feed_rows (
       row_id,
       listing_id,
       account_id,
       catalog_catalog_item_id,
       product_id,
       merchant_offer_id,
       external_seller_id,
       canonical_url,
       target_country,
       content_language,
       feed_label,
       source_price_amount,
       source_price_currency_code,
       listing_stream_version,
       payload,
       payload_hash,
       eligibility_status,
       exclusion_reasons,
       image_eligibility_status,
       image_exclusion_reasons,
       shipping_policy_url,
       return_policy_url,
       return_policy_label,
       tombstone_status,
       updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, 'US', 'en', 'US', $9, $10, $11, $12::jsonb, $13, $14, $15::jsonb, $16, $17::jsonb, $18, $19, $20, $21, now()
     )
     ON CONFLICT (row_id) DO UPDATE SET
       listing_id = EXCLUDED.listing_id,
       account_id = EXCLUDED.account_id,
       catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
       product_id = EXCLUDED.product_id,
       merchant_offer_id = EXCLUDED.merchant_offer_id,
       external_seller_id = EXCLUDED.external_seller_id,
       canonical_url = EXCLUDED.canonical_url,
       target_country = EXCLUDED.target_country,
       content_language = EXCLUDED.content_language,
       feed_label = EXCLUDED.feed_label,
       source_price_amount = CASE
         WHEN discovery_google_shopping_feed_rows.listing_stream_version < EXCLUDED.listing_stream_version
           THEN EXCLUDED.source_price_amount
         ELSE discovery_google_shopping_feed_rows.source_price_amount
       END,
       source_price_currency_code = CASE
         WHEN discovery_google_shopping_feed_rows.listing_stream_version < EXCLUDED.listing_stream_version
           THEN EXCLUDED.source_price_currency_code
         ELSE discovery_google_shopping_feed_rows.source_price_currency_code
       END,
       listing_stream_version = GREATEST(
         discovery_google_shopping_feed_rows.listing_stream_version,
         EXCLUDED.listing_stream_version
       ),
       payload = EXCLUDED.payload,
       payload_hash = EXCLUDED.payload_hash,
       eligibility_status = EXCLUDED.eligibility_status,
       exclusion_reasons = EXCLUDED.exclusion_reasons,
       image_eligibility_status = EXCLUDED.image_eligibility_status,
       image_exclusion_reasons = EXCLUDED.image_exclusion_reasons,
       shipping_policy_url = EXCLUDED.shipping_policy_url,
       return_policy_url = EXCLUDED.return_policy_url,
       return_policy_label = EXCLUDED.return_policy_label,
       tombstone_status = EXCLUDED.tombstone_status,
       updated_at = now()";

    pub const ENQUEUE: &str = "INSERT INTO discovery_google_shopping_incremental_sync_requests (
       listing_id,
       reasons,
       requested_at,
       not_before,
       updated_at
     ) VALUES (
       $1,
       $2::jsonb,
       $3::timestamptz,
       $3::timestamptz + ($4::integer * interval '1 millisecond'),
       now()
     )
     ON CONFLICT (listing_id) DO UPDATE SET
       reasons = (
         SELECT COALESCE(jsonb_agg(DISTINCT reason ORDER BY reason), '[]'::jsonb)
         FROM jsonb_array_elements_text(discovery_google_shopping_incremental_sync_requests.reasons || EXCLUDED.reasons) AS reason
       ),
       requested_at = LEAST(discovery_google_shopping_incremental_sync_requests.requested_at, EXCLUDED.requested_at),
       not_before = GREATEST(discovery_google_shopping_incremental_sync_requests.not_before, EXCLUDED.not_before),
       updated_at = now()";
}
