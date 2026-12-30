//! The third step, `resumeUnconfirmedListings`: a listing whose last change
//! nobody could confirm goes on once a later export was read. A change the
//! export already shows is recorded as applied, and any other is sent again.
use super::{CHANNELS, Pass, execute, get, instant, rows};
use crate::links;
use chase_sets_channels_desired_state_runner::{
    link::Report,
    postgres::{enqueue_repair, record_outcome, wanted},
};
use chase_sets_projection_runner::postgres::{
    Audit, Error, Handler,
    append::Context,
    steps::{Fault, Steps},
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::time::Duration;
use tokio_postgres::{Row, types::ToSql};

/// `unconfirmedChanges`: how often the same change is sent before its seller is
/// asked to look, and the seconds after which it is sent once more all the same.
pub(crate) const TRIES: i32 = 3;
pub(crate) const RETRY_SECONDS: f64 = 86_400.0;
/// TCGplayer can take minutes to show a change, so an export counts only when it
/// is this many seconds newer.
pub(crate) const READ_AFTER_SECONDS: f64 = 300.0;

// The statements keep the incumbent's text; the tests compare them with it.
pub(crate) const STOPPED: &str = "WITH stopped AS MATERIALIZED (
    SELECT lane.connection_id,lane.channel_listing_id,lane.revision,lane.blocked_operation_id,lane.blocked_reason,
      lane.blocked_at,link.listing_id,link.external_listing_id,link.publish_state,link.last_desired_state_sequence,
      EXISTS (SELECT 1 FROM channel_outbound_operations AS pending
        WHERE pending.connection_id=lane.connection_id AND pending.channel_listing_id=lane.channel_listing_id
          AND pending.status='pending') AS pending,
      EXISTS (SELECT 1 FROM channel_outbound_operations AS newer
        WHERE newer.connection_id=lane.connection_id AND newer.channel_listing_id=lane.channel_listing_id
          AND newer.status='pending' AND (newer.operation_origin='repush'
            OR newer.source_desired_state_sequence>blocked.source_desired_state_sequence)) AS newer
    FROM channel_outbound_lanes AS lane
    JOIN channel_outbound_operations AS blocked ON blocked.operation_id=lane.blocked_operation_id
    JOIN channel_connections AS connection ON connection.connection_id=lane.connection_id
      AND connection.provider_key='tcgplayer' AND connection.status='active'
    JOIN channels_channel_listing_links AS link ON link.connection_id=lane.connection_id
      AND link.channel_listing_id=lane.channel_listing_id
    WHERE lane.blocked_operation_id IS NOT NULL
      AND ($1::text IS NULL OR connection.account_id=$1) AND ($2::text IS NULL OR connection.connection_id=$2)
  ), tried AS (
    SELECT operation.connection_id,operation.channel_listing_id,count(*)::int AS tries
    FROM channel_outbound_operations AS operation
    JOIN stopped ON stopped.connection_id=operation.connection_id
      AND stopped.channel_listing_id=operation.channel_listing_id
      AND stopped.last_desired_state_sequence=operation.source_desired_state_sequence
    WHERE operation.status='failed' AND operation.terminal_reason='outcome-unknown'
    GROUP BY operation.connection_id,operation.channel_listing_id
  ), live AS (
       SELECT store.connection_id,newest.snapshot_id,newest.captured_at
       FROM (SELECT DISTINCT connection_id FROM stopped) AS store
       CROSS JOIN LATERAL (SELECT snapshot.snapshot_id,snapshot.captured_at FROM channel_inventory_snapshots AS snapshot
         WHERE snapshot.connection_id=store.connection_id AND snapshot.surface='live'
           AND snapshot.captured_at_source IN ('connector-captured','operator-declared')
         ORDER BY snapshot.snapshot_generation DESC LIMIT 1) AS newest
     )
     SELECT stopped.connection_id,stopped.channel_listing_id,stopped.revision,stopped.pending,
       (stopped.newer OR COALESCE(tried.tries,0)<$4 OR stopped.blocked_at<=$3::timestamptz-make_interval(secs=>$5)) AS due,
       wanted.operation_id,stopped.external_listing_id,live.snapshot_id
     FROM stopped
     LEFT JOIN tried ON tried.connection_id=stopped.connection_id
       AND tried.channel_listing_id=stopped.channel_listing_id
     LEFT JOIN live ON live.connection_id=stopped.connection_id
     LEFT JOIN channel_outbound_operations AS wanted ON wanted.operation_id=stopped.blocked_operation_id
       AND wanted.source_desired_state_sequence=stopped.last_desired_state_sequence
       AND stopped.blocked_reason='outcome-unknown'
     WHERE (stopped.newer OR (stopped.blocked_reason='outcome-unknown' AND stopped.publish_state<>'blocked')) AND (stopped.blocked_reason<>'outcome-unknown'
       OR live.captured_at>=stopped.blocked_at+make_interval(secs=>$6))
     ORDER BY due DESC,md5(stopped.channel_listing_id||$3::timestamptz::text) LIMIT 200";
pub(crate) const LANE: &str = "SELECT 1 FROM channel_outbound_lanes WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3
         AND blocked_operation_id=$4 AND blocked_reason='outcome-unknown' FOR UPDATE";
/// The incumbent reads the whole operation, of which it uses these.
pub(crate) const SENT: &str = "SELECT revision,payload,listing_revision,source_desired_state_sequence,source_desired_state_hash,
         source_event_id,source_stream_id,source_stream_version,source_global_position FROM channel_outbound_operations
       WHERE operation_id=$1 AND status='failed' AND terminal_reason='outcome-unknown' FOR UPDATE";
pub(crate) const SHOWN: &str = "SELECT total_quantity,pending_quantity_delta,price_amount_minor,currency FROM channel_inventory_snapshot_rows
       WHERE snapshot_id=$1 AND external_key=$2 AND condition_identity=$3";
pub(crate) const SOURCE: &str =
    "SELECT source.tenant_id, source.performed_by_user_id, source.for_account_id,
            source.trace_id, source.span_id, source.parent_span_id, source.trace_state
     FROM event_store_events AS source
     JOIN channel_connections AS connection
       ON connection.connection_id = $2
      AND connection.account_id = source.for_account_id
     WHERE source.event_id = $1
       AND source.stream_id = $3
       AND source.stream_version = $4
       AND source.global_position = $5";
pub(crate) const APPLIED: &str =
    "UPDATE channel_outbound_operations SET status='succeeded',terminal_reason=NULL,last_rejection_code=NULL,
         link_write_state='applied',terminal_at=$3,revision=revision+1
       WHERE operation_id=$1 AND revision=$2";
pub(crate) const CLEARED: &str = "UPDATE channel_outbound_lanes
     SET generation = generation + 1, blocked_operation_id = NULL, blocked_reason = NULL,
         blocked_at = NULL, cleared_at = $4, revision = revision + 1
     WHERE connection_id = $1 AND channel_listing_id = $2 AND revision = $3";

/// A listing whose changes are stopped, and which may go on.
struct Stopped {
    connection: String,
    channel_listing: String,
    /// The lane's.
    revision: i64,
    /// A change waits behind the stopped one, so going on sends that instead of
    /// one more.
    pending: bool,
    /// Whether it may be sent now. One that is not due can still be found on Live.
    due: bool,
    proof: Option<Proof>,
}

/// Where the newest export would show the stopped change, when that is still the
/// one wanted.
struct Proof {
    operation: String,
    external: String,
    snapshot: String,
}

/// What the newest export says of a stopped change.
enum Shown {
    Applied,
    /// It does not show the change, or the listing now wants something else.
    No,
    /// The lane went on without this pass.
    Moved,
}

pub(super) async fn resume_listings(pass: &mut Pass<'_, '_>) -> Result<(), Error> {
    let due = async |handler: &mut Handler<'_>| {
        let any: Option<&str> = None;
        let at = instant()?;
        let values: [&(dyn ToSql + Sync); 6] =
            [&any, &any, &at, &TRIES, &RETRY_SECONDS, &READ_AFTER_SECONDS];
        let due = rows(handler, STOPPED, &values).await?;
        due.iter().map(stopped).collect()
    };
    pass.step(
        "stopped-listings",
        due,
        |stopped| &stopped.channel_listing,
        resume,
    )
    .await
}

fn stopped(row: &Row) -> Result<Stopped, Error> {
    let text = |at| {
        let text: Option<String> = get(row, at)?;
        Ok::<_, Error>(text.filter(|text| !text.is_empty()))
    };
    let proof = match (text(5)?, text(6)?, text(7)?) {
        (Some(operation), Some(external), Some(snapshot)) => Some(Proof {
            operation,
            external,
            snapshot,
        }),
        _ => None,
    };
    Ok(Stopped {
        connection: get(row, 0)?,
        channel_listing: get(row, 1)?,
        revision: get(row, 2)?,
        pending: get(row, 3)?,
        due: get(row, 4)?,
        proof,
    })
}

/// Whether the listing went on.
async fn resume(steps: &mut Steps<'_>, stopped: &Stopped, _until: Duration) -> Result<u64, Fault> {
    let moved = || Fault::Failed("lane-moved".into());
    if let Some(proof) = &stopped.proof
        && let Some((key, condition)) = links::parse(&proof.external)
    {
        let shown = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let condition = condition.unwrap_or_default();
                record_shown(handler, stopped, proof, [key, condition]).await
            })
            .await?;
        match shown {
            Shown::Applied => return Ok(1),
            Shown::Moved => return Err(moved()),
            Shown::No => {}
        }
    }
    if !stopped.due {
        return Ok(0);
    }
    if !stopped.pending {
        steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                send_again(handler, stopped).await
            })
            .await?;
    }
    let cleared = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            clear(handler, stopped, &instant()?).await
        })
        .await?;
    if cleared { Ok(1) } else { Err(moved()) }
}

/// Nothing is wanted of a listing that is already withdrawn. One whose change
/// cannot be read stays stopped.
async fn send_again(handler: &mut Handler<'_>, stopped: &Stopped) -> Result<(), Error> {
    let Stopped {
        connection,
        channel_listing,
        revision,
        ..
    } = stopped;
    match wanted(handler, connection, channel_listing).await? {
        Some(wanted) => enqueue_repair(handler, &wanted, &format!("resume-{revision}")).await,
        None => Ok(()),
    }
}

/// `clearOutboundLane`. False is a lane that moved since it was listed.
async fn clear(
    handler: &Handler<'_>,
    stopped: &Stopped,
    at: &DateTime<Utc>,
) -> Result<bool, Error> {
    let values: [&(dyn ToSql + Sync); 4] = [
        &stopped.connection,
        &stopped.channel_listing,
        &stopped.revision,
        at,
    ];
    Ok(execute(handler, CLEARED, &values).await? == 1)
}

/// `recordShownOnLive`.
async fn record_shown(
    handler: &mut Handler<'_>,
    stopped: &Stopped,
    proof: &Proof,
    [key, condition]: [&str; 2],
) -> Result<Shown, Error> {
    let Stopped {
        connection,
        channel_listing,
        revision,
        ..
    } = stopped;
    let Proof {
        operation,
        external,
        snapshot,
    } = proof;
    // The lane before its operations, the order every enqueue takes them in.
    let values: [&(dyn ToSql + Sync); 4] = [connection, channel_listing, revision, operation];
    if rows(handler, LANE, &values).await?.is_empty() {
        return Ok(Shown::Moved);
    }
    let found = rows(handler, SENT, &[operation]).await?;
    let Some(sent) = found.first() else {
        return Ok(Shown::No);
    };
    let found = rows(handler, SHOWN, &[snapshot, &key, &condition]).await?;
    // TCGplayer keeps the row of a listing that sold out at zero, so a missing one
    // proves nothing, not even a withdrawal.
    let shows = match found.first() {
        Some(row) => shows(&get(sent, 1)?, &Live::read(row)?).ok_or(Error::Handler)?,
        None => false,
    };
    if !shows {
        return Ok(Shown::No);
    }
    let Some(context) = context(handler, connection, sent).await? else {
        return Ok(Shown::No);
    };
    let report = Report {
        operation: operation.clone(),
        channel_listing: channel_listing.clone(),
        sequence: get(sent, 3)?,
        revision: get(sent, 2)?,
        hash: get(sent, 4)?,
        outcome: json!({ "kind": "succeeded", "externalListingId": external }),
    };
    if !record_outcome(handler, context, connection, &report).await? {
        return Ok(Shown::No);
    }
    let at = instant()?;
    let version: i64 = get(sent, 0)?;
    let settled = execute(handler, APPLIED, &[operation, &version, &at]).await?;
    if settled != 1 || !clear(handler, stopped, &at).await? {
        return Err(Error::State);
    }
    Ok(Shown::Applied)
}

/// One listing as the newest export has it.
pub(crate) struct Live {
    pub quantity: i32,
    pub delta: i32,
    pub minor: Option<i64>,
    pub currency: String,
}

impl Live {
    fn read(row: &Row) -> Result<Self, Error> {
        Ok(Self {
            quantity: get(row, 0)?,
            delta: get(row, 1)?,
            minor: get(row, 2)?,
            currency: get(row, 3)?,
        })
    }
}

/// `showsChange`: whether Live is exactly what the change asked for, with nothing
/// still waiting on it. None is a change that names no quantity and price.
pub(crate) fn shows(change: &Value, live: &Live) -> Option<bool> {
    if live.delta != 0 {
        return Some(false);
    }
    if change["kind"] == "delist" {
        return Some(live.quantity == 0);
    }
    let draft = change.get("draft")?;
    let price = draft.get("price")?;
    let [quantity, minor] = [draft.get("quantity")?, price.get("amountMinor")?].map(Value::as_f64);
    Some(
        quantity? == f64::from(live.quantity)
            && price.get("currency")? == live.currency.as_str()
            && live.minor.is_some_and(|live| Some(live as f64) == minor),
    )
}

/// `readSourceEventContext`: the context of the event an operation was sent for.
/// None when it is not one of the connection's seller.
async fn context(
    handler: &Handler<'_>,
    connection: &str,
    sent: &Row,
) -> Result<Option<Context>, Error> {
    let (event, stream): (&str, &str) = (get(sent, 5)?, get(sent, 6)?);
    let (version, position): (i64, i64) = (get(sent, 7)?, get(sent, 8)?);
    let values: [&(dyn ToSql + Sync); 5] = [&event, &connection, &stream, &version, &position];
    let found = rows(handler, SOURCE, &values).await?;
    let [row] = found.as_slice() else {
        return Ok(None);
    };
    let traced = |at| {
        let text: Option<String> = get(row, at)?;
        Ok::<_, Error>(text.filter(|text| !text.is_empty()))
    };
    Ok(Some(Context {
        audit: Audit {
            tenant_id: get(row, 0)?,
            performed_by_user_id: get(row, 1)?,
            for_account_id: get(row, 2)?,
        },
        trace_id: traced(3)?,
        span_id: traced(4)?,
        parent_span_id: traced(5)?,
        trace_state: traced(6)?,
    }))
}
