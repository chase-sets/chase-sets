//! The calls that reading sellers' listings may cost, reserved before a read begins and
//! settled at what it used (`read-model/listing-census-budget.ts`).
use super::get;
use crate::census::PAGES;
use chase_sets_projection_runner::postgres::{Error, Handler};

/// The rolling day that every limit counts over.
pub(crate) const WINDOW_SECONDS: f64 = 86_400.0;
/// The calls all sellers together may reserve in it.
pub const APP_CALLS: i32 = 2000;
/// What reading all of a seller's listings reserves: every page of the longest list, and one
/// repeat per try.
pub const CALLS: i32 = PAGES as i32 + 3;

pub(crate) const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))";
pub(crate) const LOCKED: &str = "channels-ebay-listing-census-budget";
pub(crate) const USED: &str = "SELECT
   (SELECT coalesce(sum(calls),0) FROM channels_ebay_listing_census_reservations
     WHERE reserved_at>now()-make_interval(secs=>$2))::integer AS app_calls,
   (SELECT count(*) FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2))::integer AS seller_checks,
   (SELECT coalesce(sum(calls),0) FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2))::integer AS seller_calls";
pub(crate) const RESERVE: &str =
    "INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls)
   VALUES(gen_random_uuid(),$1,'review',$2) RETURNING reservation_id::text";
pub(crate) const SPEND: &str = "UPDATE channels_ebay_listing_census_reservations SET used=used+1
   WHERE reservation_id=$1::text::uuid AND used<calls RETURNING used";
pub(crate) const SETTLE: &str = "UPDATE channels_ebay_listing_census_reservations SET calls=used WHERE reservation_id=$1::text::uuid";

/// Whose day has no room for another read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Spent {
    /// That of all sellers together.
    App,
    Seller,
}

/// `dayOf`: how many reads a seller's day holds after reads that reserved `read_calls`. There are
/// four times as many until they have cost ten calls for each of the day's number. None of these
/// reads has to leave others for later.
pub(crate) fn day_of(reads_per_day: i32, read_calls: i32) -> i32 {
    if read_calls < reads_per_day * 10 {
        reads_per_day * 4
    } else {
        reads_per_day
    }
}

/// `censusDeferral`, for a read that no seller's scan has to be a while ago for.
pub(crate) fn spent(
    app_calls: i32,
    calls: i32,
    (reads, read_calls): (i32, i32),
    reads_per_day: i32,
    of_all: i32,
) -> Option<Spent> {
    if app_calls + calls > of_all {
        Some(Spent::App)
    } else {
        (reads >= day_of(reads_per_day, read_calls)).then_some(Spent::Seller)
    }
}

/// Reserves the calls one read of a seller's listings may cost at most, counted under `name`,
/// or says whose day has no room for it. All sellers' reads together may then have `of_all`
/// calls. No other is reserved until the caller's transaction ends.
pub async fn reserve(
    handler: &Handler<'_>,
    name: &str,
    reads_per_day: i32,
    calls: i32,
    of_all: i32,
) -> Result<Result<String, Spent>, Error> {
    handler.rows(LOCK, &[&LOCKED]).await?;
    let used = handler.rows(USED, &[&name, &WINDOW_SECONDS]).await?;
    let used = used.first().ok_or(Error::State)?;
    let all = get(used, "app_calls")?;
    let reads = (get(used, "seller_checks")?, get(used, "seller_calls")?);
    if let Some(spent) = spent(all, calls, reads, reads_per_day, of_all) {
        return Ok(Err(spent));
    }
    let made = handler.rows(RESERVE, &[&name, &calls]).await?;
    let made = made.first().ok_or(Error::State)?;
    Ok(Ok(get(made, "reservation_id")?))
}

/// Takes one of the calls, before eBay is asked. False when none is left. One that eBay
/// may have counted stays counted, whatever comes of the read.
pub async fn spend(handler: &Handler<'_>, reservation: &str) -> Result<bool, Error> {
    Ok(handler.rows(SPEND, &[&reservation]).await?.len() == 1)
}

/// Gives back the calls that were not used.
pub async fn settle(handler: &Handler<'_>, reservation: &str) -> Result<(), Error> {
    handler.run(SETTLE, &[&reservation]).await.map(drop)
}
