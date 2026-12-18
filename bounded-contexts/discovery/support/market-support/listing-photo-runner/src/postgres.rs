use crate::{
    MARKETPLACE_LISTING_PHOTOS_KEY, PROJECTION, REPLAY, listing_id, patch, topics, within_window,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        realtime::{self, Patch},
    },
    recovery::Reset,
};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Source is Marketplace's event store, target Discovery's database, control
/// the group lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Photos, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Photos, endpoints, owner).await
}

/// One leased step of the group's reset and replay (see `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Photos, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Photos, endpoints, owner, stream).await
}

// The incumbent's statements (listing-photo-invalidation.ts, with
// listing-visibility.ts expanded), whitespace collapsed. Each is prepared and
// refused unless PostgreSQL infers the parameter types the incumbent binds.

pub const DECIDED: &str =
    "SELECT event_id FROM discovery_listing_photo_notification_decisions WHERE event_id = $1";
pub const TARGET: &str = "SELECT listing.listing_id, listing.catalog_catalog_item_id, (listing.status = 'active' AND account.status = 'active' AND listing.price_currency_code IS NOT NULL AND listing.listing_stream_version > 0 AND account.seller_listing_availability_status = 'available' AND listing.product_measure_snapshot IS NOT NULL AND LEAST( listing.quantity_cap, GREATEST( COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0), 0 ) ) > 0) AS item_visible FROM discovery_market_listings AS listing INNER JOIN discovery_market_accounts AS account ON account.account_id = listing.account_id WHERE listing.listing_id = $1 AND listing.status = 'active' AND account.status = 'active' AND listing.product_measure_snapshot IS NOT NULL AND LEAST( listing.quantity_cap, GREATEST( COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0), 0 ) ) > 0";
pub const DECIDE: &str = "INSERT INTO discovery_listing_photo_notification_decisions (event_id, listing_id, source_global_position, notified, recorded_at) VALUES ($1, $2, $3::bigint, $4, $5) ON CONFLICT (event_id) DO NOTHING RETURNING event_id";

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The recorded time the incumbent binds as a string for a `timestamptz`.
/// Sent in text format, PostgreSQL parses it exactly as it parses that bind.
#[derive(Debug)]
struct Timestamp<'a>(&'a str);

impl ToSql for Timestamp<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TIMESTAMPTZ)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        out.extend_from_slice(self.0.as_bytes());
        Ok(IsNull::No)
    }
    to_sql_checked!();
}

/// Prepares an incumbent statement and checks the types the server inferred
/// for it against the binds the incumbent sends.
async fn statement(
    handler: &Handler<'_>,
    sql: &'static str,
    types: &[Type],
) -> Result<tokio_postgres::Statement, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params() != types {
        return Err(Error::State);
    }
    Ok(stmt)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

struct Photos;

impl Projection for Photos {
    const REPLAY: Replay = REPLAY;
    // context.json: discovery-listing-photo-projection resets by replay alone;
    // its decisions survive, so a replay records and sends nothing again.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let at = row.recorded_at.as_str();
        // 1. An old fact is dropped before anything is read.
        if !within_window(at, now_ms()) {
            return Ok(());
        }
        // 2. A fact already decided is a replay.
        let decided = statement(handler, DECIDED, &[Type::TEXT]).await?;
        if !handler.query(&decided, &[&row.id]).await?.is_empty() {
            return Ok(());
        }
        // 3. Wait for Marketplace to apply the same fact; 4. recheck the age.
        let applied = handler
            .source_projection_applied(MARKETPLACE_LISTING_PHOTOS_KEY)
            .await?;
        if !within_window(at, now_ms()) {
            return Ok(());
        }
        if !applied {
            // The incumbent's dependency wait: a transient failure the group retries.
            return Err(Error::Source);
        }
        // 5. Read the Listing's visibility and record the decision with its patch.
        let listing = listing_id(&row.stream).ok_or(Error::Handler)?;
        let target = statement(handler, TARGET, &[Type::TEXT]).await?;
        let found = match handler.query(&target, &[&listing]).await?.as_slice() {
            [] => None,
            [found] => Some((
                found
                    .try_get::<_, String>("listing_id")
                    .map_err(|_| Error::State)?,
                found
                    .try_get::<_, String>("catalog_catalog_item_id")
                    .map_err(|_| Error::State)?,
                // A NULL predicate is falsy to the incumbent.
                found
                    .try_get::<_, Option<bool>>("item_visible")
                    .map_err(|_| Error::State)?
                    == Some(true),
            )),
            _ => return Err(Error::State),
        };
        if !within_window(at, now_ms()) {
            return Ok(());
        }
        let decide = statement(
            handler,
            DECIDE,
            &[
                Type::TEXT,
                Type::TEXT,
                Type::INT8,
                Type::BOOL,
                Type::TIMESTAMPTZ,
            ],
        )
        .await?;
        let notified = found.is_some();
        let claimed = !handler
            .query(
                &decide,
                &[&row.id, &listing, &row.position, &notified, &Timestamp(at)],
            )
            .await?
            .is_empty();
        let Some((listing, catalog_item, item_visible)) = found.filter(|_| claimed) else {
            return Ok(());
        };
        let topics = topics(&listing, &catalog_item, item_visible);
        realtime::record(
            handler,
            &Patch {
                source_global_position: row.position,
                projection_name: PROJECTION,
                patch_key: &format!("listing-photos:{listing}"),
                topics: &topics,
                recorded_at: at,
                patch: &patch(&topics, &listing, &catalog_item),
            },
        )
        .await
    }
}
