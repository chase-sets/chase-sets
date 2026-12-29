//! Whether a seller is away, and how many orders the seller takes at once: `getSellerListingAvailability`
//! and `getSellerOrderCapacity` of `queries.ts`.

use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

/// The times as the database writes them.
const AVAILABILITY: &str = "SELECT account_id, status, disabled_reason_category, \
    available_again_on::text AS available_again_on, available_again_at::text AS available_again_at, \
    disabled_at::text AS disabled_at, enabled_at::text AS enabled_at, \
    away_window_starts_at::text AS away_window_starts_at, away_window_ends_at::text AS away_window_ends_at, \
    away_window_reason_category, away_window_scope, offers_status, \
    offers_available_again_at::text AS offers_available_again_at, offers_reason_category, \
    updated_at::text AS updated_at \
    FROM marketplace_seller_listing_availability_pages WHERE account_id = $1";

const CAPACITY: &str = "SELECT account_id, max_open_orders, updated_at::text AS updated_at \
    FROM marketplace_seller_order_capacity_pages WHERE account_id = $1";

/// `new Date(0).toISOString()`: when a seller changed what the seller never did.
const NEVER: &str = "1970-01-01T00:00:00.000Z";

/// `GET /account/listing-availability`
pub async fn availability(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let usual = json!({
        "account_id": account,
        "status": "available",
        "disabled_reason_category": null,
        "available_again_on": null,
        "available_again_at": null,
        "disabled_at": null,
        "enabled_at": null,
        "away_window_starts_at": null,
        "away_window_ends_at": null,
        "away_window_reason_category": null,
        "away_window_scope": "listings",
        "offers_status": "available",
        "offers_available_again_at": null,
        "offers_reason_category": null,
        "updated_at": NEVER,
    });
    kept(db, AVAILABILITY, account, usual).await
}

/// `GET /account/order-capacity`: without a limit unless the seller set one.
pub async fn capacity(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let usual = json!({ "account_id": account, "max_open_orders": null, "updated_at": NEVER });
    kept(db, CAPACITY, account, usual).await
}

async fn kept(db: &Pool, sql: &str, account: &str, usual: Value) -> Result<Answer, Failed> {
    let found = rows::all(db, sql, &[Bind::Text(account)]).await?;
    let found = found.into_iter().next().map(Value::Object);
    Ok(Answer::ok(found.unwrap_or(usual)))
}
