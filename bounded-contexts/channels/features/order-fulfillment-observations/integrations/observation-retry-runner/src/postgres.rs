use crate::observation::{
    self, Full, KIND, Line, Observation, Status, composed_reference, content_digest, hash,
    line_identity, sale_fingerprint,
};
use crate::page::{self, Counts, Cursor, LIMIT};
use crate::{LISTING_ORDER, LISTINGS, SALE_ORDER, SALES, Stop, connection, sort_lines};
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{
        self, Audit, Handler, Projection,
        append::{Context, Decided},
        row::iso_millis,
    },
    recovery::Reset,
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

pub mod due;

pub const ACCEPTED: &str = "channels.order-fulfillment-observation.accepted";
pub const STATUS_CHANGED: &str = "channels.order-fulfillment-observation.status-changed";
const TCGPLAYER: &str = "tcgplayer";
/// Reads older than this may have lost their payload to retention.
const RETENTION_MS: i64 = 7_776_000_000;
/// How long a read waits for its sale before the seller is asked.
const SALE_WAIT_MS: i64 = 86_400_000;
/// `newestReads`, `unfinishedReads` and the reads' retention window.
const NEWEST: i64 = 1_000;
const UNFINISHED_LIMIT: i64 = 100;
const RETENTION_SECONDS: f64 = 7_776_000.0;

// The statements keep the incumbent's text; the tests compare them with it.
pub(crate) const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))";
pub(crate) const SHARE: &str = "SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))";
pub(crate) const CONSUMER: &str =
    "SELECT cursor FROM channel_fulfillment_consumer WHERE connection_id=$1";
pub(crate) const HORIZON: &str = "SELECT COALESCE(MAX(admitted_sequence),0)::text AS horizon
        FROM channel_connector_inbound_events WHERE connection_id=$1 AND event_kind=$2";
pub(crate) const COUNTS: &str = "SELECT COUNT(*)::text AS total,
        COUNT(*) FILTER (WHERE admitted_sequence <= $4::bigint)::text AS before
        FROM channel_connector_inbound_events WHERE connection_id=$1 AND event_kind=$2 AND admitted_sequence <= $3::bigint";
pub(crate) const PAGE: &str = "SELECT e.provider_event_id,e.provider_object_reference,e.received_at,
        e.admitted_sequence::text,p.payload FROM channel_connector_inbound_events e
        LEFT JOIN channel_connector_inbound_payloads p USING (provider_event_id)
        WHERE e.connection_id=$1 AND e.event_kind=$2 AND e.admitted_sequence > $3::bigint AND e.admitted_sequence <= $4::bigint
        ORDER BY e.admitted_sequence LIMIT $5";
/// `PAGE` without what the reads say. A bare name would order by the text the
/// sequence is returned as.
const PLACES: &str = "SELECT e.provider_event_id,e.admitted_sequence::text FROM channel_connector_inbound_events e
        WHERE e.connection_id=$1 AND e.event_kind=$2 AND e.admitted_sequence > $3::bigint AND e.admitted_sequence <= $4::bigint
        ORDER BY e.admitted_sequence LIMIT $5";
pub(crate) const CONNECTION: &str = "SELECT account_id,clock_timestamp()::text AS now FROM channel_connections WHERE connection_id=$1 AND provider_key='tcgplayer'";
pub(crate) const UNFINISHED: &str = "SELECT event.provider_event_id,event.provider_object_reference,event.received_at,event.admitted_sequence::text,
       payload.payload
     FROM (
       SELECT provider_event_id,provider_object_reference,received_at,admitted_sequence
       FROM channel_connector_inbound_events WHERE connection_id=$1 AND event_kind=$2
         AND received_at > CURRENT_TIMESTAMP - make_interval(secs => $5)
       ORDER BY admitted_sequence DESC LIMIT $3
     ) event
     LEFT JOIN channel_fulfillment_observations observation USING (provider_event_id)
     LEFT JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
     WHERE observation.state IS NULL OR observation.state IN ('awaiting-sale','sale-absent')
     ORDER BY event.admitted_sequence DESC LIMIT $4";
pub(crate) const MOVE_CONSUMER: &str =
    "INSERT INTO channel_fulfillment_consumer (connection_id,cursor)
        VALUES ($1,$2) ON CONFLICT (connection_id) DO UPDATE SET cursor=$2
        WHERE channel_fulfillment_consumer.cursor IS DISTINCT FROM $2";
pub(crate) const STATE: &str =
    "SELECT state FROM channel_fulfillment_observations WHERE provider_event_id=$1";
pub(crate) const EXPIRE: &str = "UPDATE channel_fulfillment_observations SET state='expired',reason='input-unavailable',
      changed_at=$2,revision=revision+1 WHERE provider_event_id=$1 AND state IN ('awaiting-sale','sale-absent')";
pub(crate) const ORDER: &str =
    "SELECT status,content_digest,last_sequence::text,accepted_at,revision::text
    FROM channel_fulfillment_orders WHERE connection_id=$1 AND order_reference=$2";
pub(crate) const SAVE: &str = "INSERT INTO channel_fulfillment_observations
      (provider_event_id,connection_id,account_id,order_reference,digest,sequence,state,reason,received_at,changed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (provider_event_id) DO UPDATE
      SET state=$7,reason=$8,changed_at=$10,revision=channel_fulfillment_observations.revision+1
      WHERE (channel_fulfillment_observations.state,channel_fulfillment_observations.reason) IS DISTINCT FROM ($7::text,$8::text)";
pub(crate) const STOP_WAITING: &str = "UPDATE channel_fulfillment_observations SET state='refused',reason=$4,changed_at=$3,revision=revision+1
      WHERE connection_id=$1 AND order_reference=$2 AND state IN ('awaiting-sale','sale-absent')";
pub(crate) const END: &str = "INSERT INTO channel_fulfillment_orders (connection_id,order_reference,account_id,status,last_sequence)
      VALUES ($1,$2,$3,$5,$4) ON CONFLICT (connection_id,order_reference) DO UPDATE
      SET status=$5,last_sequence=$4,revision=channel_fulfillment_orders.revision+1
      WHERE channel_fulfillment_orders.last_sequence<$4";
pub(crate) const FOLLOW: &str = "UPDATE channel_fulfillment_orders SET status=$3,last_sequence=$4,revision=revision+1,provider_order_status=$6::text::jsonb
      WHERE connection_id=$1 AND order_reference=$2 AND revision=$5 AND last_sequence<$4 AND accepted_at IS NOT NULL";
pub(crate) const ACCEPT: &str = "INSERT INTO channel_fulfillment_orders
    (connection_id,order_reference,account_id,status,content_digest,last_sequence,accepted_at,provider_order_status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text::jsonb) ON CONFLICT (connection_id,order_reference) DO UPDATE
    SET status=$4,content_digest=$5,last_sequence=$6,accepted_at=$7,provider_order_status=$8::text::jsonb,
      revision=channel_fulfillment_orders.revision+1
    WHERE channel_fulfillment_orders.accepted_at IS NULL AND channel_fulfillment_orders.last_sequence<$6
      AND channel_fulfillment_orders.revision=$9";
pub(crate) const SUPERSEDE: &str = "UPDATE channel_fulfillment_observations SET state='refused',reason='superseded',changed_at=$3,revision=revision+1
    WHERE connection_id=$1 AND order_reference=$2 AND state IN ('awaiting-sale','sale-absent') AND sequence<$4";
pub(crate) const LINKS: &str = "SELECT channel_listing_id,external_listing_id,external_offer_id FROM channels_channel_listing_links
     WHERE connection_id=$1 AND channel_tcgplayer_listing_sku(external_listing_id)=$2
       AND NOT (last_desired_intent='delist' AND publish_state='delisted')
     ORDER BY channel_listing_id LIMIT 2";
/// `selectTarget`, and which link it reads.
macro_rules! target {
    ($which:literal) => {
        concat!(
            "SELECT connection.account_id AS connection_account_id,connection_fact.account_id AS link_account_id,
            listing.account_id AS listing_account_id,item.account_id AS item_account_id,
            link.channel_listing_id,link.listing_id,listing.inventory_item_id,item.storage_location_id,
            connection.bindings
     FROM channels_channel_listing_links AS link
     JOIN channel_connections AS connection ON connection.connection_id=link.connection_id
     JOIN channels_connection_facts AS connection_fact ON connection_fact.connection_id=link.connection_id
     JOIN channels_listing_publication_facts AS listing ON listing.listing_id=link.listing_id
     LEFT JOIN channels_inventory_item_facts AS item ON item.item_id=listing.inventory_item_id
     ",
            $which
        )
    };
}
pub(crate) const TARGET: &str = target!(
    "WHERE link.connection_id=$1 AND link.external_listing_id=$2
       AND (($3::text IS NULL AND link.external_offer_id IS NULL) OR link.external_offer_id=$3)
       AND ($4::text IS NULL OR link.channel_listing_id=$4)
     ORDER BY link.channel_listing_id LIMIT 2"
);
/// Who gave the SKU's row up first after the sale. The sale's time is text
/// here, as the incumbent's driver sends it.
pub(crate) const EARLIER: &str =
    "SELECT listing_id FROM channel_tcgplayer_row_handovers WHERE connection_id=$1 AND sku_id=$2
       AND handed_over_at=(SELECT min(handed_over_at) FROM channel_tcgplayer_row_handovers
         WHERE connection_id=$1 AND sku_id=$2 AND handed_over_at>$3::text::timestamptz)
     ORDER BY listing_id LIMIT 2";
pub(crate) const EARLIER_TARGET: &str =
    target!("WHERE link.connection_id=$1 AND link.listing_id=$2");
pub(crate) const SALE: &str = "SELECT committed_sale,facts_fingerprint FROM channel_order_lines WHERE connection_id=$1
        AND committed_sale->'saleKey'->>'providerKey'=$2 AND committed_sale->'saleKey'->>'orderLineIdentity'=$3 LIMIT 2";
pub(crate) const LISTING: &str = "SELECT listing.catalog_item_id,item.product_id,listing.item_title FROM channels_listing_publication_facts listing
        JOIN channel_fulfillment_item_facts item ON item.item_id=listing.inventory_item_id AND item.account_id=listing.account_id
        WHERE listing_id=$1 AND listing.account_id=$2";
pub(crate) const ANSWERS: &str = "SELECT reason,answer FROM channel_order_attention
     WHERE connection_id=$1 AND order_reference=$2 AND answer IS NOT NULL";
pub(crate) const ISSUES: &str = "WITH read AS (
      SELECT state,line_outcomes FROM channel_order_observations
      WHERE account_id=$3 AND connection_id=$1 AND order_reference=$2
    ), sold AS (
      SELECT outcome->>'reason' AS reason,outcome->>'identity' AS identity,outcome->'detail' AS detail
      FROM read,jsonb_array_elements(line_outcomes) AS outcome WHERE outcome->>'reason' IS NOT NULL
    )
    SELECT reason,jsonb_agg(DISTINCT jsonb_build_object('identity',identity,'detail',detail)) AS lines FROM (
      SELECT reason,identity,detail FROM sold
      UNION ALL
      -- Packing waits for the sale, so it asks only when the sale itself has nothing to ask.
      SELECT CASE reason WHEN 'unmapped' THEN 'channel-order-unmapped' ELSE 'channel-order-sale-absent' END,
        provider_event_id,NULL::jsonb FROM channel_fulfillment_observations
      WHERE connection_id=$1 AND order_reference=$2 AND NOT EXISTS (SELECT 1 FROM sold)
        AND (state='sale-absent' OR (state='awaiting-sale' AND reason='unmapped'
          AND NOT EXISTS (SELECT 1 FROM read WHERE read.state IN ('pending','processing'))))
      UNION ALL
      SELECT 'tcgplayer-order-recording-refused',provider_event_id,NULL::jsonb FROM channel_fulfillment_observations
      WHERE connection_id=$1 AND order_reference=$2 AND state='refused' AND reason='accepted-content-changed'
      UNION ALL
      SELECT CASE CASE
  WHEN line.checked_at IS NOT NULL THEN NULL
  WHEN line.state IN ('unmapped','refused','in-check') THEN line.state
  WHEN line.state='recorded' AND line.detail='refunded' THEN 'refunded'
  WHEN line.state='recorded' AND line.cancelled THEN 'cancelled'
  WHEN line.state='recorded' AND line.detail='quantity-changed' THEN 'quantity-changed' END WHEN 'unmapped' THEN 'channel-order-unmapped'
          WHEN 'refunded' THEN 'ebay-order-refunded'
          WHEN 'cancelled' THEN 'ebay-order-cancelled' WHEN 'in-check' THEN 'ebay-order-in-check-interval'
          ELSE 'ebay-order-recording-refused' END,line.line_item_id,to_jsonb(line.detail)
      FROM channels_ebay_order_lines line
      WHERE line.connection_id=$1 AND line.order_id=$2 AND CASE
  WHEN line.checked_at IS NOT NULL THEN NULL
  WHEN line.state IN ('unmapped','refused','in-check') THEN line.state
  WHEN line.state='recorded' AND line.detail='refunded' THEN 'refunded'
  WHEN line.state='recorded' AND line.cancelled THEN 'cancelled'
  WHEN line.state='recorded' AND line.detail='quantity-changed' THEN 'quantity-changed' END IS NOT NULL
    ) contributions GROUP BY reason";
pub(crate) const OPEN_ISSUE: &str = "INSERT INTO channel_order_attention
      (account_id,connection_id,order_reference,reason,generation,affected_lines,opened_at)
      VALUES ($1,$2,$3,$4,1,$5::text::jsonb,$6)
      ON CONFLICT (connection_id,order_reference,reason) DO UPDATE
      SET generation=channel_order_attention.generation+1, affected_lines=EXCLUDED.affected_lines,
          opened_at=EXCLUDED.opened_at,resolved_at=NULL
      WHERE (channel_order_attention.resolved_at IS NOT NULL OR channel_order_attention.affected_lines<>EXCLUDED.affected_lines)
        AND channel_order_attention.answer IS NULL
        AND channel_order_attention.reason
          NOT IN ('backdated-sale','tcgplayer-order-cancelled','tcgplayer-order-in-snapshot-interval')";
pub(crate) const RESOLVE_ISSUES: &str = "UPDATE channel_order_attention SET resolved_at=$4
    WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND resolved_at IS NULL
      AND reason NOT IN ('backdated-sale','tcgplayer-order-cancelled','tcgplayer-order-in-snapshot-interval')
      AND NOT (reason=ANY($5::text[]))";
/// What an append at any version of a stream reads first.
const HEAD: &str = "SELECT current_version FROM event_store_streams WHERE stream_id=$1";

/// The incumbent reads its page in a transaction of its own, so it holds the
/// admission lock no longer than that read.
const PAGE_BEGIN: &str = "SAVEPOINT inbound_page";
const PAGE_UNDO: &str = "ROLLBACK TO SAVEPOINT inbound_page";
const PAGE_END: &str = "RELEASE SAVEPOINT inbound_page";

/// Inventory, then Channels under the group lease, each from its own source
/// endpoint. None means contention. The result is returned only once the drain
/// and the lease release are confirmed.
pub async fn run_group_fenced(
    inventory: Endpoint<'_>,
    channels: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    let sources = [inventory, channels];
    postgres::run_group_fenced((Sales, Listings), &sources, target, control, owner).await
}

/// One leased step of the group's replay-only reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    inventory: Endpoint<'_>,
    channels: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    let sources = [inventory, channels];
    postgres::recover_group_fenced((Sales, Listings), &sources, target, control, owner, request)
        .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    inventory: Endpoint<'_>,
    channels: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    let sources = [inventory, channels];
    let members = (Sales, Listings);
    postgres::retry_group_fenced(
        members, &sources, target, control, owner, checkpoint, stream,
    )
    .await
}

/// Public so the host's registry reads that this group is a reaction.
pub struct Sales;
impl Projection for Sales {
    const REPLAY: Replay = SALES;
    const ORDER: u32 = SALE_ORDER;
    // context.json: the group resets by replay alone. A replay interprets again
    // what is still unsettled.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct Listings;
impl Projection for Listings {
    const REPLAY: Replay = LISTINGS;
    const ORDER: u32 = LISTING_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

pub fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // decide the other.
        Stop::Data | Stop::Shape => Error::State,
        Stop::Poison => Error::Handler,
    }
}

async fn apply(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    match connection(row).map_err(stopped)? {
        Some(connection) => interpret_connection(handler, connection).await.map(drop),
        None => Ok(()),
    }
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, values).await
}

async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, values).await
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

/// A bigint or a count the statement returns as text.
fn number(row: &Row, at: usize) -> Result<i64, Error> {
    get::<&str>(row, at)?.parse().map_err(|_| Error::State)
}

/// A time as a `Date` holds it: whole milliseconds.
fn millis(at: DateTime<Utc>) -> Result<DateTime<Utc>, Error> {
    DateTime::from_timestamp_millis(at.timestamp_millis()).ok_or(Error::State)
}

/// `AdmittedConnectorInboundEvent`.
pub struct Event {
    pub id: String,
    pub reference: String,
    pub received: DateTime<Utc>,
    pub sequence: i64,
    /// None once retention took it.
    pub payload: Option<Value>,
}

fn event(row: &Row) -> Result<Event, Error> {
    Ok(Event {
        id: get(row, 0)?,
        reference: get(row, 1)?,
        received: millis(get(row, 2)?)?,
        sequence: number(row, 3)?,
        payload: get::<Option<Value>>(row, 4)?.filter(|payload| !payload.is_null()),
    })
}

/// One page of a sweep over one kind.
pub struct Page<T> {
    pub events: Vec<T>,
    /// Where the sweep goes on. None once it has taken every read.
    pub next: Option<Cursor>,
    /// The newest read when the sweep began.
    pub horizon: i64,
}

/// A read by its id and its place in the connection's admissions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    pub id: String,
    pub sequence: i64,
}

/// The connection's interpretation, and whose it is.
pub struct Scope<'a> {
    pub account: &'a str,
    pub connection: &'a str,
    /// In whole milliseconds.
    pub now: DateTime<Utc>,
}

async fn consumer(handler: &Handler<'_>, connection: &str) -> Result<Option<String>, Error> {
    match rows(handler, CONSUMER, &[&connection]).await?.first() {
        Some(row) => get(row, 0),
        None => Ok(None),
    }
}

/// `interpretConnection`: the connection's unsettled reads and the next page of
/// its sweep, in the order they were admitted. How many it settled or moved.
pub async fn interpret_connection(
    handler: &mut Handler<'_>,
    connection: &str,
) -> Result<u64, Error> {
    let stored = consumer(handler, connection).await?;
    page::opaque(connection).map_err(stopped)?;
    let cursor = match stored.as_deref() {
        None | Some("") => None,
        Some(stored) => Some(Cursor::decode(stored, connection, KIND).map_err(stopped)?),
    };
    rows(handler, PAGE_BEGIN, &[]).await?;
    let read = read_page(handler, connection, KIND, cursor.as_ref()).await?;
    rows(handler, PAGE_UNDO, &[]).await?;
    rows(handler, PAGE_END, &[]).await?;
    let Some((page, next)) = read else {
        return Ok(0);
    };
    let lock = format!("channels.fulfillment:{connection}");
    rows(handler, LOCK, &[&lock]).await?;
    if consumer(handler, connection).await? != stored {
        return Ok(0);
    }
    let found = rows(handler, CONNECTION, &[&connection]).await?;
    let Some(row) = found.first() else {
        return Ok(0);
    };
    let account: String = get(row, 0)?;
    let scope = Scope {
        account: &account,
        connection,
        now: clock(get(row, 1)?)?,
    };
    // In the order they were admitted, so a later read of an order always has
    // the last word.
    let mut events = BTreeMap::new();
    for row in &rows(
        handler,
        UNFINISHED,
        &[
            &connection,
            &KIND,
            &NEWEST,
            &UNFINISHED_LIMIT,
            &RETENTION_SECONDS,
        ],
    )
    .await?
    {
        let event = event(row)?;
        events.insert(event.sequence, event);
    }
    for event in page {
        events.insert(event.sequence, event);
    }
    let mut changed = 0;
    for event in events.values() {
        changed += interpret(handler, &scope, event).await?;
    }
    let next = next.map(|next| next.encode(connection, KIND));
    if next != stored {
        execute(handler, MOVE_CONSUMER, &[&connection, &next]).await?;
    }
    Ok(changed)
}

/// `new Date(clock_timestamp()::text)`.
fn clock(text: &str) -> Result<DateTime<Utc>, Error> {
    let at = DateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f%#z").map_err(|_| Error::State)?;
    millis(at.with_timezone(&Utc))
}

/// `readAdmittedConnectorInboundEvents`: the next page of a sweep over one kind
/// and where it goes on, or none when its counts disagree. It holds the kind's
/// admission lock until the transaction or a savepoint around it ends.
pub async fn read_page(
    handler: &Handler<'_>,
    connection: &str,
    kind: &str,
    cursor: Option<&Cursor>,
) -> Result<Option<(Vec<Event>, Option<Cursor>)>, Error> {
    let of = |row: &Row| event(row).map(|event| (event.sequence, event));
    let page = page_of(handler, (connection, kind), cursor, PAGE, of).await?;
    Ok(page.map(|page| (page.events, page.next)))
}

/// `read_page` without what the reads say, for a kind whose reads are too large
/// to hold a page of.
pub async fn read_places(
    handler: &Handler<'_>,
    connection: &str,
    kind: &str,
    cursor: Option<&Cursor>,
) -> Result<Option<Page<Place>>, Error> {
    let of = |row: &Row| {
        let (id, sequence) = (get(row, 0)?, number(row, 1)?);
        Ok((sequence, Place { id, sequence }))
    };
    page_of(handler, (connection, kind), cursor, PLACES, of).await
}

/// The page `sql` reads, whose rows `of` gives with their sequences.
async fn page_of<T>(
    handler: &Handler<'_>,
    (connection, kind): (&str, &str),
    cursor: Option<&Cursor>,
    sql: &'static str,
    of: impl Fn(&Row) -> Result<(i64, T), Error>,
) -> Result<Option<Page<T>>, Error> {
    let lock = js::stringify(&json!(["channels.connector-inbound", connection, kind]));
    rows(handler, SHARE, &[&lock]).await?;
    let newest = rows(handler, HORIZON, &[&connection, &kind]).await?;
    let newest = number(newest.first().ok_or(Error::State)?, 0)?;
    let horizon = cursor.map_or(newest, |cursor| cursor.horizon);
    let after = cursor.map_or(0, |cursor| cursor.after);
    let counted = rows(handler, COUNTS, &[&connection, &kind, &horizon, &after]).await?;
    let counted = counted.first().ok_or(Error::State)?;
    let found = rows(
        handler,
        sql,
        &[&connection, &kind, &after, &horizon, &(LIMIT + 1)],
    )
    .await?;
    let events = found.iter().take(LIMIT as usize).map(of);
    let events = events.collect::<Result<Vec<_>, _>>()?;
    let counts = Counts {
        total: number(counted, 0)?,
        before: number(counted, 1)?,
        rows: found.len() as i64,
        last: events.last().map(|(sequence, _)| *sequence),
    };
    Ok(page::next(cursor, horizon, counts).map(|next| Page {
        events: events.into_iter().map(|(_, event)| event).collect(),
        next,
        horizon,
    }))
}

/// What Channels keeps of one order.
struct Order {
    status: String,
    content: Option<String>,
    last: i64,
    accepted: bool,
    revision: i64,
}

/// One read of an order on its way to a decision.
struct Reading<'a> {
    scope: &'a Scope<'a>,
    event: &'a Event,
    observation: &'a Observation<'a>,
    digest: &'a str,
}

/// `interpret`: 1 when the read's own row changed.
async fn interpret(
    handler: &mut Handler<'_>,
    scope: &Scope<'_>,
    event: &Event,
) -> Result<u64, Error> {
    if let Some(row) = rows(handler, STATE, &[&event.id]).await?.first()
        && !matches!(get::<&str>(row, 0)?, "awaiting-sale" | "sale-absent")
    {
        return Ok(0);
    }
    let age = scope.now.timestamp_millis() - event.received.timestamp_millis();
    let payload = match &event.payload {
        Some(payload) if age <= RETENTION_MS => payload,
        // Expired bytes cannot be read again from anywhere.
        _ => {
            execute(handler, EXPIRE, &[&event.id, &scope.now]).await?;
            return Ok(0);
        }
    };
    let Some(observation) = observation::read(payload).map_err(stopped)? else {
        return Ok(0);
    };
    let digest = hash(observation.value);
    if composed_reference(observation.reference, &digest) != event.reference {
        return Ok(0);
    }
    let reading = Reading {
        scope,
        event,
        observation: &observation,
        digest: &digest,
    };
    let found = rows(handler, ORDER, &[&scope.connection, &observation.reference]).await?;
    let order = match found.first() {
        None => None,
        Some(row) => Some(Order {
            status: get(row, 0)?,
            content: get(row, 1)?,
            last: number(row, 2)?,
            accepted: get::<Option<DateTime<Utc>>>(row, 3)?.is_some(),
            revision: number(row, 4)?,
        }),
    };
    if order
        .as_ref()
        .is_some_and(|order| event.sequence <= order.last)
    {
        return reading.save(handler, "refused", Some("superseded")).await;
    }
    if let Some(order) = order.as_ref().filter(|order| order.accepted) {
        return reading.follow(handler, order).await;
    }
    let Some(full) = &observation.full else {
        return if observation.finished {
            reading.end(handler).await
        } else {
            reading.unaccepted(handler).await
        };
    };
    if observation.status == Status::Cancelled {
        return reading.end(handler).await;
    }
    let lines = match resolve_lines(handler, scope, &observation, full).await? {
        Lines::Resolved(lines) => lines,
        Lines::Refused(reason) => return reading.save(handler, "refused", Some(reason)).await,
        // The seller settled this order's stock by hand, so the sale it waits
        // for is never recorded.
        Lines::Waiting(_)
            if seller_answer(handler, scope.connection, observation.reference)
                .await?
                .leave =>
        {
            return reading
                .save(handler, "refused", Some("settled-by-seller"))
                .await;
        }
        Lines::Waiting(reason) => {
            let state = if age >= SALE_WAIT_MS {
                "sale-absent"
            } else {
                "awaiting-sale"
            };
            return reading.save(handler, state, Some(reason)).await;
        }
    };
    let revision = order.map(|order| order.revision);
    reading.accept(handler, full, lines, revision).await
}

impl Reading<'_> {
    async fn save(
        &self,
        handler: &Handler<'_>,
        state: &str,
        reason: Option<&str>,
    ) -> Result<u64, Error> {
        let Scope {
            account,
            connection,
            now,
        } = self.scope;
        let Event {
            id,
            received,
            sequence,
            ..
        } = self.event;
        let order = &self.observation.reference;
        let values: [&(dyn ToSql + Sync); 10] = [
            id,
            connection,
            account,
            order,
            &self.digest,
            sequence,
            &state,
            &reason,
            received,
            now,
        ];
        let saved = execute(handler, SAVE, &values).await?;
        reconcile_attention(handler, self.scope, order).await?;
        Ok(saved)
    }

    async fn unaccepted(&self, handler: &Handler<'_>) -> Result<u64, Error> {
        self.save(handler, "refused", Some("accepted-reference-required"))
            .await
    }

    /// An order that ended before it was accepted leaves nothing to pack, so
    /// its earlier reads stop waiting.
    async fn end(&self, handler: &Handler<'_>) -> Result<u64, Error> {
        let Scope {
            account,
            connection,
            now,
        } = self.scope;
        let Observation {
            reference: order,
            status,
            full,
            ..
        } = self.observation;
        let reason = match status {
            Status::Cancelled => "cancelled-before-acceptance",
            Status::Active => "shipped-before-acceptance",
        };
        let waited = execute(handler, STOP_WAITING, &[connection, order, now, &reason]).await?;
        if full.is_none() && waited == 0 {
            return self.unaccepted(handler).await;
        }
        let status = status.as_str();
        let values: [&(dyn ToSql + Sync); 5] =
            [connection, order, account, &self.event.sequence, &status];
        execute(handler, END, &values).await?;
        self.save(handler, "refused", Some(reason)).await
    }

    /// A later read of an accepted order.
    async fn follow(&self, handler: &mut Handler<'_>, order: &Order) -> Result<u64, Error> {
        let observation = self.observation;
        if observation.full.is_some()
            && order.content.as_deref() != Some(&content_digest(observation.value))
        {
            return self
                .save(handler, "refused", Some("accepted-content-changed"))
                .await;
        }
        let status = observation.status.as_str();
        let values: [&(dyn ToSql + Sync); 6] = [
            &self.scope.connection,
            &observation.reference,
            &status,
            &self.event.sequence,
            &order.revision,
            &js::stringify(observation.provider_status),
        ];
        if execute(handler, FOLLOW, &values).await? != 1 {
            return Err(Error::Handler);
        }
        if order.status != status {
            let says = json!({ "status": status });
            publish(
                handler,
                self.scope,
                TCGPLAYER,
                observation.reference,
                STATUS_CHANGED,
                says,
            )
            .await?;
        }
        self.save(handler, "accepted", None).await
    }

    async fn accept(
        &self,
        handler: &mut Handler<'_>,
        full: &Full<'_>,
        lines: Vec<Value>,
        revision: Option<i64>,
    ) -> Result<u64, Error> {
        let accepted = Accepted {
            observation: self.observation,
            full,
            lines,
            sequence: self.event.sequence,
            revision,
        };
        accept_order(handler, self.scope, accepted).await?;
        stop_waiting(
            handler,
            self.scope,
            self.observation.reference,
            self.event.sequence,
        )
        .await?;
        self.save(handler, "accepted", None).await
    }
}

/// An order on its way to Fulfillment.
struct Accepted<'a> {
    observation: &'a Observation<'a>,
    full: &'a Full<'a>,
    lines: Vec<Value>,
    /// The newest read it follows.
    sequence: i64,
    /// Of what Channels already keeps of it.
    revision: Option<i64>,
}

/// `acceptOrder`: the order is recorded as accepted and handed to Fulfillment.
async fn accept_order(
    handler: &mut Handler<'_>,
    scope: &Scope<'_>,
    accepted: Accepted<'_>,
) -> Result<(), Error> {
    let Scope {
        account,
        connection,
        now,
    } = scope;
    let Accepted {
        observation,
        full,
        lines,
        sequence,
        revision,
    } = accepted;
    let order = &observation.reference;
    let status = observation.status.as_str();
    let values: [&(dyn ToSql + Sync); 9] = [
        connection,
        order,
        account,
        &status,
        &content_digest(observation.value),
        &sequence,
        now,
        &js::stringify(observation.provider_status),
        &revision,
    ];
    if execute(handler, ACCEPT, &values).await? != 1 {
        return Err(Error::Handler);
    }
    let mut payload = json!({
        "status": status,
        "orderedAt": full.ordered_at,
        "acceptedAt": iso_millis(*now).ok_or(Error::State)?,
        "shippingOption": full.shipping_option,
        // The buyer's address stays with the connector's read, which expires.
        "shipTo": null,
        "lines": lines,
        "productAmount": full.product_amount,
        "shippingAmount": full.shipping_amount,
        "currencyCode": "USD",
    });
    if full.channel_label {
        payload["label"] = "channel".into();
    }
    publish(handler, scope, TCGPLAYER, order, ACCEPTED, payload).await
}

/// `stopWaiting`: an accepted order leaves nothing for its earlier reads to
/// wait for.
async fn stop_waiting(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    order: &str,
    before: i64,
) -> Result<(), Error> {
    let values: [&(dyn ToSql + Sync); 4] = [&scope.connection, &order, &scope.now, &before];
    execute(handler, SUPERSEDE, &values).await?;
    Ok(())
}

/// `publishOrderFulfillment`: the order's identity and `says`. The eBay order
/// job tells Fulfillment through it too.
pub async fn publish(
    handler: &mut Handler<'_>,
    scope: &Scope<'_>,
    provider: &str,
    order: &str,
    kind: &'static str,
    mut says: Value,
) -> Result<(), Error> {
    let identity = json!({
        "accountId": scope.account,
        "connectionId": scope.connection,
        "providerKey": provider,
        "externalOrderReference": order,
    });
    let stream = format!("channels.order-fulfillment-{}", hash(&identity));
    if let (Value::Object(payload), Value::Object(identity)) = (&mut says, identity) {
        payload.extend(identity);
    }
    let loaded = match rows(handler, HEAD, &[&stream]).await?.first() {
        Some(row) => get(row, 0)?,
        None => 0,
    };
    let context = Context {
        audit: Audit {
            tenant_id: "tnt_channels_worker".into(),
            performed_by_user_id: "usr_channels_worker".into(),
            for_account_id: scope.account.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    };
    let payload = says;
    handler
        .append(&context, &stream, loaded, &[Decided { kind, payload }])
        .await
}

/// `resolveLines`'s answer for an order's lines, or for one of them.
enum Lines<T> {
    Resolved(T),
    Waiting(&'static str),
    Refused(&'static str),
}

/// Every line's recorded sale and what was sold.
async fn resolve_lines(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    observation: &Observation<'_>,
    full: &Full<'_>,
) -> Result<Lines<Vec<Value>>, Error> {
    let mut lines = Vec::with_capacity(full.lines.len());
    for line in &full.lines {
        match resolve_line(handler, scope, observation, full, line).await? {
            Lines::Resolved(line) => lines.push(line),
            Lines::Waiting(reason) => return Ok(Lines::Waiting(reason)),
            Lines::Refused(reason) => return Ok(Lines::Refused(reason)),
        }
    }
    Ok(Lines::Resolved(lines))
}

async fn resolve_line(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    observation: &Observation<'_>,
    full: &Full<'_>,
    line: &Line<'_>,
) -> Result<Lines<Value>, Error> {
    if line_identity(observation.reference, line) != line.identity {
        return Ok(Lines::Waiting("sale-not-found"));
    }
    let Ok(target) = sale_target(handler, scope, line.sku, full.ordered_at).await? else {
        return Ok(Lines::Waiting("unmapped"));
    };
    let found = rows(
        handler,
        SALE,
        &[&scope.connection, &"tcgplayer", &line.identity],
    )
    .await?;
    let row = match found.as_slice() {
        [] => return Ok(Lines::Waiting("sale-not-found")),
        [row] => row,
        _ => return Ok(Lines::Refused("ambiguous-sale")),
    };
    let (sale, fingerprint): (Value, &str) = (get(row, 0)?, get(row, 1)?);
    let is = |name: &str, text: &str| sale.get(name).and_then(Value::as_str) == Some(text);
    let sold = sale.get("requestedQuantity").and_then(Value::as_f64);
    if !is("accountId", scope.account)
        || !is("inventoryItemId", &target.item)
        || sold.is_none()
        || sold != line.quantity.as_f64()
        || fingerprint != sale_fingerprint(line, &full.sold_at)
    {
        return Ok(Lines::Refused("sale-facts-mismatch"));
    }
    let Some(listed) = listed_item(handler, scope, &target.listing).await? else {
        return Ok(Lines::Waiting("unmapped"));
    };
    let mut resolved = json!({
        "inventoryItemId": target.item,
        "catalogItemId": listed.catalog_item,
        "productId": listed.product,
        "itemTitle": listed.title,
        "quantity": line.quantity,
        "unitPriceAmount": line.unit_price,
    });
    // One the stored sale does not have stays out of the JSON.
    for name in ["saleKey", "storageLocationId"] {
        if let Some(kept) = sale.get(name) {
            resolved[name] = kept.clone();
        }
    }
    Ok(Lines::Resolved(resolved))
}

/// What a listing sells and what it calls it.
struct Listed {
    catalog_item: Option<String>,
    product: Option<String>,
    title: String,
}

/// `readListedItem`, none for one without a title.
async fn listed_item(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    listing: &str,
) -> Result<Option<Listed>, Error> {
    let named = rows(handler, LISTING, &[&listing, &scope.account]).await?;
    let Some(row) = named.first() else {
        return Ok(None);
    };
    let title: Option<String> = get(row, 2)?;
    let Some(title) = title.filter(|title| !title.is_empty()) else {
        return Ok(None);
    };
    Ok(Some(Listed {
        catalog_item: get(row, 0)?,
        product: get(row, 1)?,
        title,
    }))
}

/// Where a sold card comes from.
pub struct Target {
    pub listing: String,
    pub item: String,
    pub location: String,
}

/// `resolveTcgplayerOrderSaleTarget`: where a sale of a SKU at `sold` comes
/// from, or the incumbent's reason when Chase Sets cannot say. A listing that
/// has given the SKU's row up since the sale comes before the one that holds it
/// now.
pub async fn sale_target(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    sku: &str,
    sold: &str,
) -> Result<Result<Target, &'static str>, Error> {
    let earlier = rows(handler, EARLIER, &[&scope.connection, &sku, &sold]).await?;
    let found = match earlier.as_slice() {
        [] => {
            let links = rows(handler, LINKS, &[&scope.connection, &sku]).await?;
            let link = match only(&links) {
                Ok(link) => link,
                Err(reason) => return Ok(Err(reason)),
            };
            let channel_listing: &str = get(link, 0)?;
            let external: &str = get(link, 1)?;
            let offer: Option<&str> = get(link, 2)?;
            let values: [&(dyn ToSql + Sync); 4] =
                [&scope.connection, &external, &offer, &channel_listing];
            rows(handler, TARGET, &values).await?
        }
        [holder] => {
            let listing: &str = get(holder, 0)?;
            rows(handler, EARLIER_TARGET, &[&scope.connection, &listing]).await?
        }
        _ => return Ok(Err("duplicate-link")),
    };
    let row = match only(&found) {
        Ok(row) => row,
        Err(reason) => return Ok(Err(reason)),
    };
    if get::<Option<&str>>(row, 3)?.is_none() {
        return Ok(Err("item-not-found"));
    }
    for account in [0, 1, 2, 3] {
        if get::<Option<&str>>(row, account)? != Some(scope.account) {
            return Ok(Err("account-mismatch"));
        }
    }
    let location: Option<String> = get(row, 7)?;
    let bindings: Option<Value> = get(row, 8)?;
    let bound = |id: &String| {
        let bindings = bindings.as_ref().and_then(Value::as_array);
        bindings.is_some_and(|all| {
            all.iter()
                .any(|binding| binding.get("storageLocationId").and_then(Value::as_str) == Some(id))
        })
    };
    let Some(location) = location.filter(|id| !id.is_empty()) else {
        return Ok(Err("storage-location-not-found"));
    };
    if !bound(&location) {
        return Ok(Err("storage-location-not-bound"));
    }
    Ok(Ok(Target {
        listing: get(row, 5)?,
        item: get(row, 6)?,
        location,
    }))
}

/// The one row a target needs, or why there is none.
fn only(found: &[Row]) -> Result<&Row, &'static str> {
    match found {
        [] => Err("link-not-found"),
        [row] => Ok(row),
        _ => Err("duplicate-link"),
    }
}

/// `SellerOrderAnswer`: what the seller already said about an order.
#[derive(Debug, Default)]
pub struct Answer {
    /// The issues that never open again.
    pub answered: Vec<String>,
    /// The seller settled the stock of the lines without a recorded sale.
    pub leave: bool,
    /// A sale made while stock was being read is not in the count.
    pub record: bool,
}

/// `readSellerOrderAnswer`.
pub async fn seller_answer(
    handler: &Handler<'_>,
    connection: &str,
    order: &str,
) -> Result<Answer, Error> {
    let found = rows(handler, ANSWERS, &[&connection, &order]).await?;
    let mut said = Answer::default();
    for row in &found {
        let (reason, answer): (String, &str) = (get(row, 0)?, get(row, 1)?);
        // A late or cancelled sale is one that was recorded.
        let recorded = matches!(
            reason.as_str(),
            "backdated-sale" | "tcgplayer-order-cancelled"
        );
        said.leave |= answer == "handled" && !recorded;
        said.record |= answer == "record";
        said.answered.push(reason);
    }
    Ok(said)
}

/// `reconcileOrderAttention`: what the seller is asked about the order. The
/// eBay order job asks through it too.
pub async fn reconcile_attention(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    order: &str,
) -> Result<(), Error> {
    let Scope {
        account,
        connection,
        now,
    } = scope;
    let lock = js::stringify(&json!(["channels.order-attention", connection, order]));
    rows(handler, LOCK, &[&lock]).await?;
    let issues = rows(handler, ISSUES, &[connection, &order, account]).await?;
    let mut reasons = Vec::with_capacity(issues.len());
    for issue in &issues {
        let reason: String = get(issue, 0)?;
        let Value::Array(mut lines) = get(issue, 1)? else {
            return Err(Error::State);
        };
        sort_lines(&mut lines).map_err(stopped)?;
        let lines = js::stringify(&Value::Array(lines));
        let values: [&(dyn ToSql + Sync); 6] = [account, connection, &order, &reason, &lines, now];
        execute(handler, OPEN_ISSUE, &values).await?;
        reasons.push(reason);
    }
    let values: [&(dyn ToSql + Sync); 5] = [account, connection, &order, now, &reasons];
    execute(handler, RESOLVE_ISSUES, &values).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Shape] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn the_server_clock_keeps_whole_milliseconds() {
        for (text, kept) in [
            ("2026-12-23 08:50:12.123987+00", "2026-12-23T08:50:12.123Z"),
            ("2026-12-23 08:50:12+00", "2026-12-23T08:50:12.000Z"),
            ("2026-12-23 14:20:12.5+05:30", "2026-12-23T08:50:12.500Z"),
        ] {
            assert_eq!(iso_millis(clock(text).unwrap()).unwrap(), kept);
        }
        assert!(clock("infinity").is_err());
    }
}
