//! A check a seller asks for, and what they are shown of their last one (`listingCheck` of
//! `read-model/listing-checks.ts`), with the calls it reserves (`read-model/listing-census-budget.ts`).
//! Doing it is `check`'s.
use super::{
    Stop,
    budget::{APP_CALLS, CALLS, LOCK, LOCKED, WINDOW_SECONDS, settle},
    get,
};
use crate::Refusal;
use chase_sets_projection_runner::postgres::{Error, Handler, row::node_row};
use serde_json::{Map, Value, json};

/// How long after a seller's last scan the next one may begin.
pub(crate) const COOLDOWN_SECONDS: f64 = 120.0;
/// A seller's checks in a day once they have cost ten calls each. Before that there are four times as many.
pub(crate) const CHECKS: i32 = 24;

pub(crate) const USED: &str = "SELECT
   (SELECT coalesce(sum(calls),0) FROM channels_ebay_listing_census_reservations
     WHERE reserved_at>now()-make_interval(secs=>$2))::integer AS app_calls,
   (SELECT count(*) FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2))::integer AS seller_checks,
   (SELECT coalesce(sum(calls),0) FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2))::integer AS seller_calls,
   (SELECT extract(epoch FROM now()-max(reserved_at))::float8 FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND intent='scan' AND reserved_at>now()-make_interval(secs=>$2)) AS since_scan";
pub(crate) const AFTER_SCAN: &str = "SELECT max(reserved_at)+make_interval(secs=>$2) AS retry_at FROM channels_ebay_listing_census_reservations
   WHERE binding_id=$1 AND intent='scan'";
pub(crate) const AFTER_CHECKS: &str = "SELECT min(reserved_at)+make_interval(secs=>$2) AS retry_at FROM (
     SELECT reserved_at, count(*) OVER later AS checks, coalesce(sum(calls) OVER later,0) AS calls
     FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2)
     WINDOW later AS (ORDER BY reserved_at, reservation_id ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)
   ) expired WHERE checks+$3::integer<CASE WHEN calls<$4::integer THEN $5::integer ELSE $6::integer END";
pub(crate) const AFTER_CALLS: &str =
    "SELECT min(reserved_at)+make_interval(secs=>$1) AS retry_at FROM (
     SELECT reserved_at, sum(calls) OVER (ORDER BY reserved_at, reservation_id) AS freed
     FROM channels_ebay_listing_census_reservations WHERE reserved_at>now()-make_interval(secs=>$1)
   ) oldest WHERE freed>=$2::bigint";
pub(crate) const RESERVE: &str =
    "INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls)
   VALUES(gen_random_uuid(),$1,$2,$3) RETURNING reservation_id::text";

pub(crate) const STANDS: &str =
    "SELECT state,fence,account_id,census_reservation::text FROM channels_ebay_listing_checks
   WHERE binding_id=$1 FOR UPDATE";
pub(crate) const ASK: &str = "INSERT INTO channels_ebay_listing_checks AS c(binding_id,account_id,connection_id,fence,request,state,census_reservation,due_at,deadline_at)
    VALUES($1,$2,$3,$4,$5,'checking',$6::text::uuid,now()+make_interval(secs=>$7),now()+make_interval(secs=>$7)+interval '15 minutes') ON CONFLICT(binding_id) DO UPDATE SET
    connection_id=$3,fence=$4,state='checking',
    request=$5::jsonb||CASE WHEN $5::jsonb->'action'->>'intent'<>'scan' AND c.fence=$4 AND c.result ? 'rows'
      THEN jsonb_build_object('kept',c.result-'{state,reason,confirmationFailed,checked,total,adoption}'::text[])
      ELSE '{}' END,checked=0,total=NULL,checkpoint=NULL,
    lease_id=NULL,due_at=EXCLUDED.due_at,attempts=0,restarts=0,deadline_at=EXCLUDED.deadline_at,result=NULL,
    census_reservation=$6::text::uuid
    WHERE c.account_id=$2 AND (c.state<>'checking' OR c.fence<>$4)
      AND ($5::jsonb->'action'->>'intent'='scan' OR c.state='complete')
    RETURNING state,checked,total";
/// Whether a move goes on that began to ask eBay, or is being looked after.
pub(crate) const GOES_ON: &str = "SELECT state='checking' AND request->'action'->>'intent'='adopt'
       AND (request ? 'moving' OR (lease_id IS NOT NULL AND due_at>now())) AS moving
     FROM channels_ebay_listing_checks WHERE binding_id=$1 AND account_id=$2 AND connection_id=$3 FOR UPDATE";
pub(crate) const TOLD: &str = "SELECT state,checked,total,result,request->'move' AS move,
     request->'action'=$5::jsonb AS same,fence=$4 AS current
   FROM channels_ebay_listing_checks WHERE binding_id=$1 AND account_id=$2 AND connection_id=$3";

/// What a check is for (`CensusIntent`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    Scan,
    Review,
    Manage,
    Adopt,
}

impl Intent {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Scan => "scan",
            Self::Review => "review",
            Self::Manage => "manage",
            Self::Adopt => "adopt",
        }
    }

    /// `checksKept`: how many of the day's checks it leaves, so that a seller can finish what they began.
    const fn leaves(self) -> i32 {
        match self {
            Self::Manage => 0,
            Self::Adopt => 1,
            Self::Scan | Self::Review => 2,
        }
    }
}

/// Which limit a check has to wait for (`CensusDeferral`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    /// The time between two scans of a seller.
    Cooldown,
    /// A seller's day.
    Seller,
    /// The day of all sellers together.
    App,
}

impl Limit {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cooldown => "seller-cooldown",
            Self::Seller => "seller-daily",
            Self::App => "app-daily",
        }
    }
}

/// What was reserved in the last day (`CensusUsage`).
#[derive(Debug, Clone, Copy)]
pub(crate) struct Used {
    pub app_calls: i32,
    pub checks: i32,
    pub calls: i32,
    pub since_scan: Option<f64>,
}

/// The calls after which a seller's day is the short one, for a check that leaves so many others.
const fn cheap(leaves: i32) -> i32 {
    CHECKS * 10 - leaves * CALLS
}

/// `censusDeferrals`: every limit that refuses this check now, the one a refusal names first.
pub(crate) fn deferred(used: &Used, intent: Intent, leaves: i32) -> Vec<Limit> {
    let most = match used.calls < cheap(leaves) {
        true => CHECKS * 4,
        false => CHECKS,
    };
    let is_soon = used
        .since_scan
        .is_some_and(|since| since < COOLDOWN_SECONDS);
    let all = [
        (Limit::App, used.app_calls + CALLS > APP_CALLS),
        (Limit::Seller, used.checks + leaves >= most),
        (Limit::Cooldown, intent == Intent::Scan && is_soon),
    ];
    let refusing = all.into_iter().filter(|(_, refuses)| *refuses);
    refusing.map(|(limit, _)| limit).collect()
}

/// A check that can't begin now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Deferred {
    /// The first of those that refuse it.
    pub limit: Limit,
    /// When the last of them leaves room for one, where that is known.
    pub at: Option<String>,
    /// Managing what is matched already could begin now.
    pub can_manage: bool,
}

async fn used(handler: &Handler<'_>, binding: &str) -> Result<Used, Error> {
    let used = handler.rows(USED, &[&binding, &WINDOW_SECONDS]).await?;
    let used = used.first().ok_or(Error::State)?;
    Ok(Used {
        app_calls: get(used, "app_calls")?,
        checks: get(used, "seller_checks")?,
        calls: get(used, "seller_calls")?,
        since_scan: get(used, "since_scan")?,
    })
}

/// `nextCensusAt`, for one of the limits.
async fn next(
    handler: &Handler<'_>,
    binding: &str,
    limit: Limit,
    leaves: i32,
    used: &Used,
) -> Result<Option<String>, Error> {
    let day = &WINDOW_SECONDS;
    let rows = match limit {
        Limit::Cooldown => {
            handler
                .rows(AFTER_SCAN, &[&binding, &COOLDOWN_SECONDS])
                .await?
        }
        Limit::Seller => {
            let (few, long) = (cheap(leaves), CHECKS * 4);
            handler
                .rows(
                    AFTER_CHECKS,
                    &[&binding, day, &leaves, &few, &long, &CHECKS],
                )
                .await?
        }
        Limit::App => {
            let expiring = i64::from(used.app_calls + CALLS - APP_CALLS);
            handler.rows(AFTER_CALLS, &[day, &expiring]).await?
        }
    };
    let row = rows.first().map(node_row).transpose()?;
    Ok(row.and_then(|row| row["retry_at"].as_str().map(str::to_owned)))
}

/// `refusedCensus`: why a check of this kind could not begin now, or nothing. None is reserved.
pub async fn refused(
    handler: &Handler<'_>,
    binding: &str,
    intent: Intent,
) -> Result<Option<Deferred>, Error> {
    let used = used(handler, binding).await?;
    let limits = deferred(&used, intent, intent.leaves());
    waits(handler, binding, intent, &used, &limits).await
}

/// What is told of a check that these limits refuse (`censusStartsAt`), or nothing if there are none.
async fn waits(
    handler: &Handler<'_>,
    binding: &str,
    intent: Intent,
    used: &Used,
    limits: &[Limit],
) -> Result<Option<Deferred>, Error> {
    let Some(first) = limits.first() else {
        return Ok(None);
    };
    let mut at = None;
    for limit in limits {
        let next = next(handler, binding, *limit, intent.leaves(), used).await?;
        if next.is_none() {
            at = None;
            break;
        }
        // All are written alike, to the millisecond and in UTC, so the later text is the later time.
        at = at.max(next);
    }
    Ok(Some(Deferred {
        limit: *first,
        at,
        can_manage: deferred(used, Intent::Manage, 0).is_empty(),
    }))
}

/// `reserveListingCensus`: the calls of one check at its worst, and in how many seconds it may begin.
async fn reserve(
    handler: &Handler<'_>,
    binding: &str,
    intent: Intent,
    may_wait: bool,
) -> Result<Result<(String, f64), Deferred>, Error> {
    handler.rows(LOCK, &[&LOCKED]).await?;
    let used = used(handler, binding).await?;
    let mut limits = deferred(&used, intent, intent.leaves());
    let mut begins_in = 0.0;
    // It refuses nothing to a check that may wait for it.
    if may_wait && limits.pop_if(|last| *last == Limit::Cooldown).is_some() {
        begins_in = (COOLDOWN_SECONDS - used.since_scan.unwrap_or_default()).ceil();
    }
    if let Some(deferred) = waits(handler, binding, intent, &used, &limits).await? {
        return Ok(Err(deferred));
    }
    let made = handler
        .rows(RESERVE, &[&binding, &intent.as_str(), &CALLS])
        .await?;
    let made = made.first().ok_or(Error::State)?;
    Ok(Ok((get(made, "reservation_id")?, begins_in)))
}

/// What a check is asked for with. Both values are stored for the one that does it.
pub struct Wish {
    pub intent: Intent,
    pub action: Value,
    /// Who asks: `{tenantId, audit}`.
    pub context: Value,
    /// It reads the listings made outside the Inventory API too, which costs calls.
    pub has_census: bool,
    /// One that comes too soon after the last scan begins later, and is not refused.
    pub may_wait: bool,
}

/// Whose check it is, and what it stands on.
pub struct Of<'a> {
    pub account: &'a str,
    pub connection: &'a str,
    pub binding: &'a str,
    pub fence: &'a str,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Shown {
    /// No check, or one of something that has changed since.
    Nothing,
    /// How far a check is, or what came of it.
    Check(Map<String, Value>),
    /// The one asked for has to wait. Nothing was begun.
    Deferred(Deferred),
}

/// `listingCheck`: begins the check that is asked for, unless the same one goes on already, and shows
/// how the last one stands. A refusal leaves nothing of it only when the transaction is given up.
pub async fn check(handler: &Handler<'_>, of: &Of<'_>, wish: Option<&Wish>) -> Result<Shown, Stop> {
    if let Some(wish) = wish
        && let Some(begun) = begin(handler, of, wish).await?
    {
        return Ok(begun);
    }
    let action = wish.map_or(Value::Null, |wish| wish.action.clone());
    let rows = handler
        .rows(
            TOLD,
            &[&of.binding, &of.account, &of.connection, &of.fence, &action],
        )
        .await?;
    let row = rows.first().map(node_row).transpose()?;
    if wish.is_some() && !row.as_ref().is_some_and(|row| row["same"] == true) {
        return Err(Refusal::GenerationConflict.into());
    }
    row.map_or(Ok(Shown::Nothing), told)
}

/// What a seller sees of the row, or why they can't.
fn told(mut row: Map<String, Value>) -> Result<Shown, Stop> {
    let mut of_row = |name: &str| row.remove(name).unwrap_or_default();
    let (state, checked, total) = (of_row("state"), of_row("checked"), of_row("total"));
    let mut shown = Map::new();
    shown.insert("state".into(), state.clone());
    shown.insert("checked".into(), checked);
    shown.insert("total".into(), total);
    if of_row("current") != true {
        if state == "complete" {
            return Ok(Shown::Nothing);
        }
        shown["state"] = "failed".into();
        shown.insert("reason".into(), Refusal::GenerationConflict.as_str().into());
        return Ok(Shown::Check(shown));
    }
    match of_row("result") {
        Value::Null => {}
        Value::Object(result) => return Ok(Shown::Check(result)),
        _ => return Err(Error::State.into()),
    }
    if state != "checking" {
        return Err(Refusal::Incomplete.into());
    }
    let moving = of_row("move");
    let is_asking = matches!(&moving["looks"], Value::Null) || moving["looks"] == 0;
    if !moving.is_null() && is_asking {
        let count = |name: &str| moving[name].as_array().map(Vec::len).ok_or(Error::State);
        let done = count("moved")? + count("refused")? + count("unclear")?;
        let of = count("listings")?;
        shown.insert("moving".into(), json!({ "done": done, "of": of }));
    }
    Ok(Shown::Check(shown))
}

/// `mayCheckAgain`: whether a seller who chose anew had asked for a check before, and nothing of it goes
/// on that must not be given up. It stays so until the transaction ends.
pub async fn may_check_again(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
    binding: &str,
) -> Result<bool, Error> {
    let last = handler
        .rows(GOES_ON, &[&binding, &account, &connection])
        .await?;
    let moving = last.first().map(|row| get::<Option<bool>>(row, "moving"));
    Ok(moving.transpose()?.flatten() == Some(false))
}

async fn begin(handler: &Handler<'_>, of: &Of<'_>, wish: &Wish) -> Result<Option<Shown>, Error> {
    let is_scan = wish.intent == Intent::Scan;
    let row = handler.rows(STANDS, &[&of.binding]).await?;
    let (mut begins, mut replaced) = (true, None);
    if let Some(row) = row.first() {
        let (state, fence): (String, String) = (get(row, "state")?, get(row, "fence")?);
        let account: String = get(row, "account_id")?;
        begins = account == of.account
            && (state != "checking" || fence != of.fence)
            && (is_scan || state == "complete");
        replaced = get::<Option<String>>(row, "census_reservation")?;
    }
    let (mut reservation, mut begins_in) = (None, 0.0);
    if begins && wish.has_census {
        match reserve(handler, of.binding, wish.intent, wish.may_wait).await? {
            Ok((reserved, seconds)) => (reservation, begins_in) = (Some(reserved), seconds),
            Err(deferred) => return Ok(Some(Shown::Deferred(deferred))),
        }
    }
    // One that is replaced can no longer spend what it reserved.
    if let Some(replaced) = replaced.filter(|_| begins) {
        settle(handler, &replaced).await?;
    }
    let request = json!({ "action": wish.action, "context": wish.context });
    let begun = handler
        .rows(
            ASK,
            &[
                &of.binding,
                &of.account,
                &of.connection,
                &of.fence,
                &request,
                &reservation,
                &begins_in,
            ],
        )
        .await?;
    if let Some(row) = begun.first() {
        return Ok(Some(Shown::Check(node_row(row)?)));
    }
    if let Some(reservation) = reservation {
        settle(handler, &reservation).await?;
    }
    Ok(None)
}
