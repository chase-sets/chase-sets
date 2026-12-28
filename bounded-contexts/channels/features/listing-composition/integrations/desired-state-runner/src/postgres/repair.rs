//! What a calling job sends once more: the change a listing's channel should
//! still get, and one more operation for it in the listing's outbound lane.
use super::{LANE, LANE_LOCK, Session, get, now_ms, stopped, time};
use crate::{
    link::DESIRED,
    outbound::{self, Operation},
    shape::normal,
};
use chase_sets_projection_runner::{
    Fact, js,
    postgres::{Error, Handler},
};
use chrono::{DateTime, Utc};
use serde_json::Value;
use tokio_postgres::{Row, types::ToSql};

// The statements keep the incumbent's text; the tests compare them with it.
pub(crate) const EXPECTED: &str = "SELECT link.connection_id,listing.account_id,connection.account_id AS connection_account_id,link.channel_listing_id,link.listing_id,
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
/// Whether the operation that has this id already is the one it would be given to.
const REPAIRED: &str = "SELECT operation_origin='reconciliation-repair' AND connection_id=$2 AND channel_listing_id=$3
       AND listing_id=$4 AND operation_kind=$5 AND listing_revision=$6 AND source_desired_state_sequence=$7
       AND source_desired_state_hash=$8 AND payload_digest=$9
     FROM channel_outbound_operations WHERE operation_id=$1 FOR UPDATE";
/// The same of a repush, and whether that one is still to be sent or was.
const REPUSHED: &str = "SELECT operation_origin='repush' AND connection_id=$2 AND channel_listing_id=$3
       AND listing_id=$4 AND operation_kind=$5 AND listing_revision=$6 AND source_desired_state_sequence=$7
       AND source_desired_state_hash=$8 AND payload_digest=$9 AND source_event_id=$10 AND source_stream_id=$11
       AND source_stream_version=$12 AND source_global_position=$13
       AND date_trunc('milliseconds',source_occurred_at)=$14,
       status IN ('pending','in-flight','succeeded')
     FROM channel_outbound_operations WHERE operation_id=$1 FOR UPDATE";
pub(crate) const CURRENT: &str =
    "SELECT status,source_desired_state_sequence FROM channel_outbound_operations
           WHERE connection_id=$1 AND channel_listing_id=$2 ORDER BY source_desired_state_sequence DESC,revision DESC FOR UPDATE";
pub(crate) const LATEST: &str =
    "SELECT source_desired_state_sequence FROM channel_outbound_operations
           WHERE connection_id=$1 AND channel_listing_id=$2
           ORDER BY source_desired_state_sequence DESC,revision DESC LIMIT 1 FOR UPDATE";
pub(crate) const REPAIR: &str = "INSERT INTO channel_outbound_operations (
             operation_id,connection_id,channel_listing_id,listing_id,operation_kind,operation_origin,
             listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,
             source_event_id,source_stream_id,source_stream_version,source_global_position,
             source_desired_state_hash,source_occurred_at,enqueued_at
           ) VALUES ($1,$2,$3,$4,$5,'reconciliation-repair',$6,$7,$8::jsonb,$9,'pending',1,$10,$11,$12,$13,$14,$15,$16,$10)";
pub(crate) const REPUSH: &str = "INSERT INTO channel_outbound_operations (
             operation_id,connection_id,channel_listing_id,listing_id,operation_kind,operation_origin,
             listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,
             source_event_id,source_stream_id,source_stream_version,source_global_position,
             source_desired_state_hash,source_occurred_at,enqueued_at
           ) VALUES ($1,$2,$3,$4,$5,'repush',$6,$7,$8::jsonb,$9,'pending',1,$10,$11,$12,$13,$14,$15,$16,$10)";

/// What a listing's channel should show now, and the event that said so.
pub struct Wanted {
    source: Fact,
    operation: Operation,
    external: Option<String>,
    offer: Option<String>,
}

impl Wanted {
    pub fn channel_listing(&self) -> &str {
        &self.operation.desired.channel_listing
    }

    pub fn listing(&self) -> &str {
        &self.operation.desired.listing
    }

    /// What the channel calls the listing.
    pub fn external(&self) -> Option<&str> {
        self.external.as_deref()
    }

    /// What the channel calls the listing's offer, on one that has separate ones.
    pub fn offer(&self) -> Option<&str> {
        self.offer.as_deref()
    }

    pub fn currency(&self) -> &str {
        self.operation.desired.currency()
    }

    /// In minor units.
    pub fn price(&self) -> i64 {
        self.operation.desired.amount()
    }

    /// None of a listing that is to leave the channel.
    pub fn quantity(&self) -> i64 {
        self.operation.desired.offered()
    }

    /// The digest of everything the channel should show.
    pub fn hash(&self) -> &str {
        &self.operation.desired.hash
    }
}

/// `readExpectedReconciliationListings` for one listing. None when nothing is
/// wanted of it, or when it is already off its channel. `Error::Handler` is a
/// change that cannot be read, or that its link and its event disagree on.
pub async fn wanted(
    handler: &mut Handler<'_>,
    connection: &str,
    channel_listing: &str,
) -> Result<Option<Wanted>, Error> {
    let after: Option<&str> = None;
    let values: [&(dyn ToSql + Sync); 4] = [&connection, &2_i64, &channel_listing, &after];
    let found = Session::new(handler, None).rows(EXPECTED, &values).await?;
    match found.as_slice() {
        [] => Ok(None),
        [row] => read(row).map(Some),
        _ => Err(Error::Handler),
    }
}

/// `readExpectedReconciliationListings` for up to `limit` of a connection's
/// listings that follow `after`, in the order of their ids, and whether there are
/// more. None when one of them cannot be read.
pub async fn wanted_after(
    handler: &mut Handler<'_>,
    connection: &str,
    after: Option<&str>,
    limit: usize,
) -> Result<Option<(Vec<Wanted>, bool)>, Error> {
    let (listing, most): (Option<&str>, _) = (None, limit as i64 + 1);
    let values: [&(dyn ToSql + Sync); 4] = [&connection, &most, &listing, &after];
    let found = Session::new(handler, None).rows(EXPECTED, &values).await?;
    let page: Result<Vec<_>, _> = found.iter().take(limit).map(read).collect();
    Ok(page.ok().map(|page| (page, found.len() > limit)))
}

/// `mapExpectedListing`.
fn read(row: &Row) -> Result<Wanted, Error> {
    let seller: Option<&str> = get(row, "account_id")?;
    let last: Option<Value> = get(row, "last_desired_payload")?;
    let payload: Option<Value> = get(row, "source_event_payload")?;
    let own = seller == Some(get(row, "connection_account_id")?);
    let Some(payload) = payload.filter(|_| own && last.is_some_and(|last| !last.is_null())) else {
        return Err(Error::Handler);
    };
    let occurred: DateTime<Utc> = get(row, "occurred_at")?;
    let occurred = DateTime::from_timestamp_millis(occurred.timestamp_millis());
    let occurred = occurred.ok_or(Error::State)?.to_rfc3339();
    let source = Fact {
        id: get(row, "event_id")?,
        stream: get(row, "stream_id")?,
        version: get(row, "stream_version")?,
        position: get(row, "global_position")?,
        kind: DESIRED.into(),
        payload,
        recorded_at: occurred.clone(),
        occurred_at: occurred,
        trace_id: None,
    };
    let operation = outbound::operation(&source).map_err(stopped)?;
    let desired = &operation.desired;
    let texts = [
        ("connection_id", desired.connection.as_str()),
        ("channel_listing_id", &desired.channel_listing),
        ("listing_id", &desired.listing),
        ("last_desired_state_hash", &desired.hash),
        ("last_desired_intent", desired.intent),
    ];
    for (column, said) in texts {
        if get::<Option<&str>>(row, column)? != Some(said) {
            return Err(Error::Handler);
        }
    }
    let revision: Option<i64> = get(row, "last_desired_listing_revision")?;
    let sequence: Option<i64> = get(row, "last_desired_state_sequence")?;
    let currency = desired.currency();
    let currency = currency.len() == 3 && currency.bytes().all(|b| b.is_ascii_uppercase());
    let pushed: Option<i64> = get(row, "last_pushed_listing_revision")?;
    let external: Option<String> = get(row, "external_listing_id")?;
    let offer: Option<String> = get(row, "external_offer_id")?;
    let named = [&external, &offer]
        .into_iter()
        .flatten()
        .all(|id| !id.is_empty());
    if (revision, sequence) != (Some(desired.revision), Some(desired.sequence))
        || !currency
        || !named
        || pushed.is_some_and(|pushed| pushed < 1)
    {
        return Err(Error::Handler);
    }
    Ok(Wanted {
        source,
        operation,
        external,
        offer,
    })
}

/// `enqueueReconciliationRepair`: sends `wanted` to the listing's channel once
/// more. `repair` names the reason, for which it is sent only once.
/// `Error::Handler` is a lane that has a newer change already.
pub async fn enqueue_repair(
    handler: &mut Handler<'_>,
    wanted: &Wanted,
    repair: &str,
) -> Result<(), Error> {
    if !(1..=512).contains(&js::length(repair)) {
        return Err(Error::Handler);
    }
    let operation = &wanted.operation;
    let desired = &operation.desired;
    let id = outbound::repair_id(desired, repair);
    let mut session = Session::new(handler, None);
    let values: [&(dyn ToSql + Sync); 9] = [
        &id,
        &desired.connection,
        &desired.channel_listing,
        &desired.listing,
        &desired.intent,
        &desired.revision,
        &desired.sequence,
        &desired.hash,
        &operation.digest,
    ];
    if let Some(row) = session.rows(REPAIRED, &values).await?.first() {
        let same: bool = row.try_get(0).map_err(|_| Error::State)?;
        return if same { Ok(()) } else { Err(Error::Handler) };
    }
    let lane: [&(dyn ToSql + Sync); 2] = [&desired.connection, &desired.channel_listing];
    session.execute(LANE, &lane).await?;
    session.rows(LANE_LOCK, &lane).await?;
    if let Some(row) = session.rows(LATEST, &lane).await?.first()
        && get::<i64>(row, "source_desired_state_sequence")? > desired.sequence
    {
        return Err(Error::Handler);
    }
    enqueue(&mut session, REPAIR, &id, wanted).await
}

/// `enqueueRepush`: sends `wanted` to the listing's channel once more, as the
/// seller chose with the operation named `choice`. False while something else is
/// still to be sent there, or when that operation came to nothing already.
/// `Error::Handler` is a lane whose newest change is another one.
pub async fn enqueue_repush(
    handler: &mut Handler<'_>,
    wanted: &Wanted,
    choice: &str,
) -> Result<bool, Error> {
    if !(1..=512).contains(&js::length(choice)) {
        return Err(Error::Handler);
    }
    let Wanted {
        source, operation, ..
    } = wanted;
    let desired = &operation.desired;
    let id = outbound::repush_id(desired, choice);
    let mut session = Session::new(handler, None);
    let lane: [&(dyn ToSql + Sync); 2] = [&desired.connection, &desired.channel_listing];
    session.execute(LANE, &lane).await?;
    session.rows(LANE_LOCK, &lane).await?;
    let occurred = time(&source.occurred_at)?;
    let values: [&(dyn ToSql + Sync); 14] = [
        &id,
        &desired.connection,
        &desired.channel_listing,
        &desired.listing,
        &desired.intent,
        &desired.revision,
        &desired.sequence,
        &desired.hash,
        &operation.digest,
        &source.id,
        &source.stream,
        &source.version,
        &source.position,
        &occurred,
    ];
    if let Some(row) = session.rows(REPUSHED, &values).await?.first() {
        let said = |at: usize| row.try_get(at).map_err(|_| Error::State);
        return if said(0)? {
            said(1)
        } else {
            Err(Error::Handler)
        };
    }
    let current = session.rows(CURRENT, &lane).await?;
    for row in &current {
        if ["pending", "in-flight"].contains(&get(row, "status")?) {
            return Ok(false);
        }
    }
    if let Some(row) = current.first()
        && get::<i64>(row, "source_desired_state_sequence")? != desired.sequence
    {
        return Err(Error::Handler);
    }
    enqueue(&mut session, REPUSH, &id, wanted).await?;
    Ok(true)
}

/// Queues `wanted` under this id, to be sent at once.
async fn enqueue(
    session: &mut Session<'_, '_>,
    sql: &'static str,
    id: &str,
    wanted: &Wanted,
) -> Result<(), Error> {
    let Wanted {
        source, operation, ..
    } = wanted;
    let desired = &operation.desired;
    let now = DateTime::from_timestamp_millis(now_ms()?).ok_or(Error::State)?;
    let payload = normal(&operation.payload);
    let occurred = time(&source.occurred_at)?;
    let values: [&(dyn ToSql + Sync); 16] = [
        &id,
        &desired.connection,
        &desired.channel_listing,
        &desired.listing,
        &desired.intent,
        &desired.revision,
        &desired.sequence,
        &payload,
        &operation.digest,
        &now,
        &source.id,
        &source.stream,
        &source.version,
        &source.position,
        &desired.hash,
        &occurred,
    ];
    match session.execute(sql, &values).await? {
        1 => Ok(()),
        _ => Err(Error::State),
    }
}
