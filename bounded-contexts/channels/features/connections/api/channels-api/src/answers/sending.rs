//! What Chase Sets wants on a channel, sent there once more: `readExpectedReconciliationListings` for one
//! listing, and `enqueueRepush` and `enqueueReconciliationRepair` of `outbound-sync/api/store.ts`. Nothing
//! here reaches a channel. The workers and the seller's connector take what is queued.

use super::Stop;
use crate::{Row, column, read_on, text, whole};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_desired_state_runner::{
    link::DESIRED,
    outbound::{self, Operation},
};
use chase_sets_event_store::{Param, Session, Type, now};
use chase_sets_projection_runner::{Fact, js};
use serde_json::Value;

pub const EXPECTED: &str = "SELECT link.connection_id,listing.account_id,connection.account_id AS connection_account_id,link.channel_listing_id,link.listing_id,
            link.external_listing_id,link.external_offer_id,link.last_desired_listing_revision,
            link.last_desired_state_sequence,link.last_desired_state_hash,link.last_desired_intent,
            link.last_desired_payload,link.last_pushed_listing_revision,
            event.event_id,event.stream_id,event.stream_version,event.global_position,event.occurred_at,
            event.payload AS source_event_payload
     FROM channels_channel_listing_links AS link
     JOIN channel_connections AS connection ON connection.connection_id=link.connection_id
     LEFT JOIN channels_listing_publication_facts AS listing ON listing.listing_id=link.listing_id
     LEFT JOIN event_store_events AS event
       ON event.stream_id=('channels.channel-listing-' || link.channel_listing_id)
      AND event.stream_version=link.last_desired_state_sequence
      AND event.event_type='channels.channel-listing.desired-state-changed'
     WHERE link.connection_id=$1
       AND ($3::text IS NULL OR link.channel_listing_id=$3)
       AND ($4::text IS NULL OR link.channel_listing_id>$4)
       AND link.last_desired_state_sequence IS NOT NULL
       AND NOT (link.last_desired_intent='delist' AND link.publish_state='delisted')
     ORDER BY link.channel_listing_id LIMIT $2";

pub const LANE: &str =
    "INSERT INTO channel_outbound_lanes (connection_id,channel_listing_id) VALUES ($1,$2)
           ON CONFLICT DO NOTHING";

pub const LANE_LOCK: &str = "SELECT revision FROM channel_outbound_lanes
           WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE";

/// Whether the operation of this id is the one it is to be given to. The TypeScript compares the columns.
const REPUSHED: &str = "SELECT operation_origin='repush' AND connection_id=$2 AND channel_listing_id=$3
       AND listing_id=$4 AND operation_kind=$5 AND listing_revision=$6 AND source_desired_state_sequence=$7
       AND source_desired_state_hash=$8 AND payload_digest=$9 AND source_event_id=$10 AND source_stream_id=$11
       AND source_stream_version=$12 AND source_global_position=$13
       AND date_trunc('milliseconds',source_occurred_at)=$14::timestamptz AS is_same,
       status IN ('pending','in-flight','succeeded') AS is_sent
     FROM channel_outbound_operations WHERE operation_id=$1 FOR UPDATE";

/// The same of a repair.
const REPAIRED: &str = "SELECT operation_origin='reconciliation-repair' AND connection_id=$2 AND channel_listing_id=$3
       AND listing_id=$4 AND operation_kind=$5 AND listing_revision=$6 AND source_desired_state_sequence=$7
       AND source_desired_state_hash=$8 AND payload_digest=$9 AS is_same
     FROM channel_outbound_operations WHERE operation_id=$1 FOR UPDATE";

pub const CURRENT: &str =
    "SELECT status,source_desired_state_sequence FROM channel_outbound_operations
           WHERE connection_id=$1 AND channel_listing_id=$2 ORDER BY source_desired_state_sequence DESC,revision DESC FOR UPDATE";

pub const LATEST: &str = "SELECT source_desired_state_sequence FROM channel_outbound_operations
           WHERE connection_id=$1 AND channel_listing_id=$2
           ORDER BY source_desired_state_sequence DESC,revision DESC LIMIT 1 FOR UPDATE";

pub const REPUSH: &str = "INSERT INTO channel_outbound_operations (
             operation_id,connection_id,channel_listing_id,listing_id,operation_kind,operation_origin,
             listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,
             source_event_id,source_stream_id,source_stream_version,source_global_position,
             source_desired_state_hash,source_occurred_at,enqueued_at
           ) VALUES ($1,$2,$3,$4,$5,'repush',$6,$7,$8::jsonb,$9,'pending',1,$10::timestamptz,$11,$12,$13,$14,$15,$16::timestamptz,$10::timestamptz)";

pub const REPAIR: &str = "INSERT INTO channel_outbound_operations (
             operation_id,connection_id,channel_listing_id,listing_id,operation_kind,operation_origin,
             listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,
             source_event_id,source_stream_id,source_stream_version,source_global_position,
             source_desired_state_hash,source_occurred_at,enqueued_at
           ) VALUES ($1,$2,$3,$4,$5,'reconciliation-repair',$6,$7,$8::jsonb,$9,'pending',1,$10::timestamptz,$11,$12,$13,$14,$15,$16::timestamptz,$10::timestamptz)";

/// What a listing's channel should show now, and the event that said so.
pub struct Wanted {
    source: Fact,
    operation: Operation,
}

/// The event a row names, whose columns are called as the statement calls them.
pub struct Names {
    pub id: &'static str,
    pub stream: &'static str,
    pub version: &'static str,
    pub position: &'static str,
    pub occurred: &'static str,
}

impl Wanted {
    /// What an event wanted, by what it said.
    pub fn of(row: &Row, names: &Names, payload: &Value) -> Result<Self, Failed> {
        let occurred = text(row, names.occurred)?.to_owned();
        let source = Fact {
            id: text(row, names.id)?.to_owned(),
            stream: text(row, names.stream)?.to_owned(),
            version: whole(row.get(names.version))?,
            position: whole(row.get(names.position))?,
            kind: DESIRED.into(),
            payload: payload.clone(),
            recorded_at: occurred.clone(),
            occurred_at: occurred,
            trace_id: None,
        };
        let operation = outbound::operation(&source).map_err(|_| rows::unread())?;
        Ok(Self { source, operation })
    }

    /// Whether it is of this listing on this connection.
    pub fn is_of(&self, connection: &str, listing: &str) -> bool {
        let desired = &self.operation.desired;
        desired.connection == connection && desired.channel_listing == listing
    }
}

/// `readExpectedReconciliationListings` for one listing. That nothing is wanted of it fails too.
pub async fn wanted(session: &mut Session, id: &str, listing: &str) -> Result<Wanted, Failed> {
    let after: Option<&str> = None;
    let binds: [Param<'_>; 4] = [
        (&id, Type::TEXT),
        (&2_i64, Type::INT8),
        (&listing, Type::TEXT),
        (&after, Type::TEXT),
    ];
    let found = read_on(session, EXPECTED, &binds).await?;
    expected(found.first().ok_or_else(rows::unread)?)
}

/// `mapExpectedListing`
fn expected(row: &Row) -> Result<Wanted, Failed> {
    const SAID: Names = Names {
        id: "event_id",
        stream: "stream_id",
        version: "stream_version",
        position: "global_position",
        occurred: "occurred_at",
    };
    let is_own = column(row, "account_id")? == column(row, "connection_account_id")?
        && !column(row, "last_desired_payload")?.is_null();
    let payload = column(row, "source_event_payload")?;
    if !is_own || payload.is_null() {
        return Err(rows::unread());
    }
    let wanted = Wanted::of(row, &SAID, payload)?;
    let desired = &wanted.operation.desired;
    let texts = [
        ("connection_id", desired.connection.as_str()),
        ("channel_listing_id", &desired.channel_listing),
        ("listing_id", &desired.listing),
        ("last_desired_state_hash", &desired.hash),
        ("last_desired_intent", desired.intent),
    ];
    let mut is_same = true;
    for (name, said) in texts {
        is_same &= column(row, name)? == said;
    }
    for name in ["external_listing_id", "external_offer_id"] {
        is_same &= column(row, name)? != "";
    }
    let pushed = column(row, "last_pushed_listing_revision")?;
    is_same &= pushed.is_null() || whole(Some(pushed))? >= 1;
    is_same &= whole(row.get("last_desired_listing_revision"))? == desired.revision;
    is_same &= whole(row.get("last_desired_state_sequence"))? == desired.sequence;
    let currency = desired.currency();
    is_same &= currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_uppercase());
    is_same.then_some(wanted).ok_or_else(rows::unread)
}

/// `enqueueRepush`: whether the operation is there and may still reach the channel. One that waits for
/// something else, and one that something newer has overtaken, is not.
pub async fn repush(session: &mut Session, wanted: &Wanted, choice: &str) -> Result<bool, Failed> {
    let Wanted { source, operation } = wanted;
    let desired = &operation.desired;
    let id = outbound::repush_id(desired, choice);
    let lane: [Param<'_>; 2] = [
        (&desired.connection, Type::TEXT),
        (&desired.channel_listing, Type::TEXT),
    ];
    session.execute(LANE, &lane).await?;
    session.query(LANE_LOCK, &lane).await?;
    let mut binds = same(&id, operation).to_vec();
    binds.extend([
        (&source.id as _, Type::TEXT),
        (&source.stream as _, Type::TEXT),
        (&source.version as _, Type::INT8),
        (&source.position as _, Type::INT8),
        (&source.occurred_at as _, Type::TEXT),
    ]);
    if let Some(row) = read_on(session, REPUSHED, &binds).await?.first() {
        return Ok(column(row, "is_same")? == true && column(row, "is_sent")? == true);
    }
    let current = read_on(session, CURRENT, &lane).await?;
    for row in &current {
        if matches!(text(row, "status")?, "pending" | "in-flight") {
            return Ok(false);
        }
    }
    if let Some(row) = current.first()
        && whole(row.get("source_desired_state_sequence"))? != desired.sequence
    {
        return Ok(false);
    }
    enqueue(session, REPUSH, &id, wanted).await?;
    Ok(true)
}

/// `enqueueReconciliationRepair`, in a transaction of its own: whether it is queued, or was before. It is
/// not when something newer is on its way.
pub(super) async fn repair(
    session: &mut Session,
    wanted: &Wanted,
    why: &str,
) -> Result<bool, Stop> {
    session.begin().await?;
    let is_queued = repaired(session, wanted, why).await;
    match is_queued {
        Ok(true) => session.commit().await?,
        _ => {
            let _ = session.rollback().await;
        }
    }
    Ok(is_queued?)
}

async fn repaired(session: &mut Session, wanted: &Wanted, why: &str) -> Result<bool, Failed> {
    let operation = &wanted.operation;
    let desired = &operation.desired;
    let id = outbound::repair_id(desired, why);
    if let Some(row) = read_on(session, REPAIRED, &same(&id, operation))
        .await?
        .first()
    {
        return Ok(column(row, "is_same")? == true);
    }
    let lane: [Param<'_>; 2] = [
        (&desired.connection, Type::TEXT),
        (&desired.channel_listing, Type::TEXT),
    ];
    session.execute(LANE, &lane).await?;
    session.query(LANE_LOCK, &lane).await?;
    if let Some(row) = read_on(session, LATEST, &lane).await?.first()
        && whole(row.get("source_desired_state_sequence"))? > desired.sequence
    {
        return Ok(false);
    }
    enqueue(session, REPAIR, &id, wanted).await?;
    Ok(true)
}

/// What an operation of this id must be to be the same one.
fn same<'a>(id: &'a String, operation: &'a Operation) -> [Param<'a>; 9] {
    let desired = &operation.desired;
    [
        (id, Type::TEXT),
        (&desired.connection, Type::TEXT),
        (&desired.channel_listing, Type::TEXT),
        (&desired.listing, Type::TEXT),
        (&desired.intent, Type::TEXT),
        (&desired.revision, Type::INT8),
        (&desired.sequence, Type::INT8),
        (&desired.hash, Type::TEXT),
        (&operation.digest, Type::TEXT),
    ]
}

/// Queues it under this id, to be sent at once.
async fn enqueue(
    session: &mut Session,
    sql: &str,
    id: &String,
    wanted: &Wanted,
) -> Result<(), Failed> {
    let Wanted { source, operation } = wanted;
    let desired = &operation.desired;
    let (at, payload) = (now(), js::stringify(&operation.payload));
    let binds: [Param<'_>; 16] = [
        (id, Type::TEXT),
        (&desired.connection, Type::TEXT),
        (&desired.channel_listing, Type::TEXT),
        (&desired.listing, Type::TEXT),
        (&desired.intent, Type::TEXT),
        (&desired.revision, Type::INT8),
        (&desired.sequence, Type::INT8),
        (&payload, Type::TEXT),
        (&operation.digest, Type::TEXT),
        (&at, Type::TEXT),
        (&source.id, Type::TEXT),
        (&source.stream, Type::TEXT),
        (&source.version, Type::INT8),
        (&source.position, Type::INT8),
        (&desired.hash, Type::TEXT),
        (&source.occurred_at, Type::TEXT),
    ];
    match session.execute(sql, &binds).await? {
        1 => Ok(()),
        _ => Err(rows::unread()),
    }
}
