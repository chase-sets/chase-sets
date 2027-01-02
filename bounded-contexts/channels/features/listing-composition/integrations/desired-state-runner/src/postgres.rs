mod repair;

use crate::awaiting::{self, Shown};
use crate::compose::{
    self, Buffer, Composed, Connection, EBAY, Facts, Listing, Quantity, Reference, Settings, Stock,
    TCGPLAYER,
};
use crate::link::{self, Link, Price, Report, Verdict};
use crate::policy::{self, Candidate};
use crate::run::{self, LIMIT, Run, Scope};
use crate::shape::{bounded, is_digest, normal, safe};
use crate::{
    CATALOG, CATALOG_FACTS_KEY, CATALOG_ITEM_STREAM, CATALOG_KEY, CATALOG_ORDER, CHANNELS,
    CHANNELS_ORDER, CREATED, INVENTORY, INVENTORY_ORDER, LISTING_STREAM, MARKETPLACE,
    MARKETPLACE_FACTS_KEY, MARKETPLACE_KEY, MARKETPLACE_ORDER, Stop, Work, allocation, id,
    of_stream, outbound, work, written_by,
};
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        append::{Context, Decided},
    },
    recovery::Reset,
};
use chrono::{DateTime, Datelike, Utc};
#[cfg(test)]
pub(crate) use repair::{CURRENT, EXPECTED, LATEST, REPAIR, REPUSH};
pub use repair::{Wanted, enqueue_repair, enqueue_repush, wanted, wanted_after};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::{
    Row, Statement,
    types::{FromSql, ToSql},
};

// The statements keep the incumbent's text; the tests compare them with it.
pub(crate) const LISTING_CONNECTIONS: &str = "SELECT connection.connection_id FROM channels_connection_facts AS connection
       JOIN channels_listing_publication_facts AS listing ON listing.account_id=connection.account_id
       WHERE listing.listing_id=$1 ORDER BY connection.connection_id";
pub(crate) const ACCOUNT_CONNECTIONS: &str = "SELECT connection_id FROM channels_connection_facts WHERE account_id=$1 ORDER BY connection_id";
pub(crate) const CATALOG_ITEM_CONNECTIONS: &str = "SELECT DISTINCT connection.connection_id FROM channels_connection_facts AS connection
       JOIN channels_listing_publication_facts AS listing ON listing.account_id=connection.account_id
       WHERE listing.catalog_item_id=$1 ORDER BY connection.connection_id";
pub(crate) const INVENTORY_ITEM_CONNECTIONS: &str =
    "SELECT DISTINCT connection.connection_id FROM channels_connection_facts AS connection
     JOIN channels_listing_publication_facts AS listing ON listing.account_id=connection.account_id
     WHERE listing.inventory_item_id=$1 ORDER BY connection.connection_id";
pub(crate) const HOLD_ITEM: &str =
    "SELECT item_id FROM channels_inventory_hold_facts WHERE hold_id=$1";
pub(crate) const ALLOCATION: &str = "INSERT INTO channels_inventory_allocation_facts
       (item_id,account_id,mode,partitions,updated_at,allocation_stream_version)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6)
     ON CONFLICT (item_id) DO UPDATE SET
       account_id=EXCLUDED.account_id, mode=EXCLUDED.mode, partitions=EXCLUDED.partitions,
       updated_at=EXCLUDED.updated_at, allocation_stream_version=EXCLUDED.allocation_stream_version
     WHERE channels_inventory_allocation_facts.allocation_stream_version < EXCLUDED.allocation_stream_version";
pub(crate) const COLLISION: &str = "SELECT connection_id,listing_id FROM channels_channel_listing_links WHERE channel_listing_id=$1";
pub(crate) const CONNECTION: &str = "SELECT connection_id,account_id,provider_key,environment,status FROM channels_connection_facts WHERE connection_id=$1";
pub(crate) const SETTINGS: &str = "SELECT title_prefix,title_suffix,description_footer,category_allowlist,excluded_listing_ids,publish_quantity_cap,
            low_stock_withhold_units,price_increase_percent,minimum_price_amount_minor,unmatched_condition
      FROM channels_connection_publication_settings WHERE connection_id=$1";
pub(crate) const LISTING: &str = "SELECT listing.*,COALESCE(availability.status,'available') AS seller_availability_status
     FROM channels_listing_publication_facts AS listing
     LEFT JOIN channels_seller_availability_facts AS availability ON availability.account_id=listing.account_id
     WHERE listing.listing_id=$1 AND listing.account_id=$2";
pub(crate) const QUANTITY: &str = "SELECT listing.quantity_cap, item.total_quantity, settings.publish_quantity_cap, settings.low_stock_withhold_units,
            allocation.mode AS allocation_mode, allocation.partitions AS allocation_partitions,
            COALESCE(SUM(hold.quantity) FILTER (WHERE hold.status='active'),0) AS held_quantity
     FROM channels_listing_publication_facts AS listing
     LEFT JOIN channels_inventory_item_facts AS item ON item.item_id=listing.inventory_item_id
     LEFT JOIN channels_inventory_hold_facts AS hold ON hold.item_id=item.item_id
     LEFT JOIN channels_inventory_allocation_facts AS allocation
       ON allocation.item_id=listing.inventory_item_id AND allocation.account_id=listing.account_id
     LEFT JOIN channels_connection_publication_settings AS settings ON settings.connection_id=$2
     WHERE listing.listing_id=$1
     GROUP BY listing.quantity_cap,item.total_quantity,allocation.mode,allocation.partitions,
              settings.publish_quantity_cap,settings.low_stock_withhold_units";
pub(crate) const CATEGORIES: &str = "SELECT category_id FROM channels_catalog_item_category_facts WHERE catalog_item_id=$1 AND assigned=true ORDER BY category_id";
pub(crate) const REFERENCE: &str = "SELECT provider_key,external_key FROM channels_external_catalog_item_reference_facts
     WHERE provider_key=$1 AND catalog_item_id=$2 AND link_state='linked' ORDER BY external_key LIMIT 2";
/// `ebayPublicationScope`.
pub(crate) const SCOPE: &str = "SELECT 1 FROM channels_ebay_seller_bindings b
      JOIN channels_ebay_seller_setup s ON s.connection_id=b.current_connection_id AND s.account_id=b.account_id
      JOIN event_store_streams h ON h.stream_id='channels.ebay-listing-scan-' || b.binding_id
      JOIN event_store_events e ON e.stream_id=h.stream_id AND e.stream_version=h.current_version
      JOIN channels_listing_publication_facts l ON l.account_id=b.account_id AND l.listing_id=$3
     WHERE b.account_id=$1 AND b.current_connection_id=$2
       AND e.event_type='channels.ebay-listing-scan.completed' AND e.for_account_id=b.account_id
       AND e.payload->>'connectionId'=b.current_connection_id AND e.payload->>'bindingId'=b.binding_id
       AND e.payload->>'setupGeneration'=s.setup_generation::text
       AND NOT EXISTS (SELECT 1 FROM channels_ebay_listing_checks c WHERE c.binding_id=b.binding_id
         AND c.connection_id=b.current_connection_id AND c.account_id=b.account_id AND c.state<>'complete')
       AND NOT (e.payload->'heldItems' ? l.inventory_item_id)
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e.payload->'assigned') a
         WHERE a->>'inventoryItemId'=l.inventory_item_id AND
          (a->>'listingId'<>l.listing_id OR a->>'managed' IS DISTINCT FROM 'true' OR a->>'connectionId' IS DISTINCT FROM b.current_connection_id))
       AND ((e.payload->>'unidentified'='false' AND e.payload->>'legacy'='complete') OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(e.payload->'assigned') a
          WHERE a->>'listingId'=l.listing_id AND a->>'managed'='true' AND a->>'connectionId'=b.current_connection_id))
       AND NOT EXISTS (SELECT 1 FROM channels_external_product_reference_facts r
         WHERE r.provider_key='ebay' AND r.link_state='linked' AND r.catalog_item_id=l.catalog_item_id
           AND r.selected_option_key=l.selected_option_key AND e.payload->'heldProducts' ? r.external_key)";
pub(crate) const AFFECTED: &str = "SELECT listing.listing_id FROM channels_listing_publication_facts AS listing
     JOIN channels_connection_facts AS connection ON connection.connection_id=$1 AND connection.account_id=listing.account_id
     WHERE ($2='connection' AND connection.connection_id=$3 OR $2='account' AND listing.account_id=$3
       OR $2='catalog-item' AND listing.catalog_item_id=$3 OR $2='inventory-item' AND listing.inventory_item_id=$3)
       AND ($4::text IS NULL OR listing.listing_id>$4)
     ORDER BY listing.listing_id LIMIT $5";
pub(crate) const AFFECTED_COUNT: &str = "SELECT COUNT(*) AS total FROM channels_listing_publication_facts AS listing
     JOIN channels_connection_facts AS connection ON connection.connection_id=$1 AND connection.account_id=listing.account_id
     WHERE ($2='connection' AND connection.connection_id=$3 OR $2='account' AND listing.account_id=$3
       OR $2='catalog-item' AND listing.catalog_item_id=$3 OR $2='inventory-item' AND listing.inventory_item_id=$3)";
pub(crate) const LANE: &str =
    "INSERT INTO channel_outbound_lanes (connection_id, channel_listing_id)
           VALUES ($1, $2)
           ON CONFLICT (connection_id, channel_listing_id) DO NOTHING";
pub(crate) const LANE_LOCK: &str = "SELECT revision FROM channel_outbound_lanes
           WHERE connection_id = $1 AND channel_listing_id = $2
           FOR UPDATE";
pub(crate) const OPERATIONS: &str =
    "SELECT operation_id, operation_origin, status, revision, source_desired_state_sequence
           FROM channel_outbound_operations
           WHERE connection_id = $1 AND channel_listing_id = $2
           ORDER BY source_desired_state_sequence DESC
           FOR UPDATE";
pub(crate) const SUPERSEDE: &str = "WITH candidates AS (
             SELECT * FROM jsonb_to_recordset($1::jsonb) AS candidate(operation_id text,revision bigint)
           )
           UPDATE channel_outbound_operations AS operation
           SET status='failed',revision=operation.revision+1,
               terminal_reason='superseded-by-newer-desired-state',terminal_at=$2
           FROM candidates AS candidate
           WHERE operation.operation_id=candidate.operation_id AND operation.revision=candidate.revision
             AND operation.status='pending' AND operation.operation_origin<>'desired-state'";
// The incumbent returns the row the next two write, which the reaction drops.
pub(crate) const REPLACE: &str = "UPDATE channel_outbound_operations
               SET operation_id = $1, listing_id = $2, operation_kind = $3, operation_origin = 'desired-state', listing_revision = $4,
                   source_desired_state_sequence = $5, payload = $6::jsonb, payload_digest = $7,
                   revision = revision + 1, attempt_id = NULL, claimant_kind = NULL,
                   claim_owner_id = NULL, reservation_id = NULL, claimed_until = NULL,
                   next_attempt_at = $8, last_rejection_code = NULL, terminal_reason = NULL,
                   link_write_state = 'pending', source_event_id = $9, source_stream_id = $10,
                   source_stream_version = $11, source_global_position = $12,
                   source_desired_state_hash = $13, source_occurred_at = $14, enqueued_at = $8,
                   first_claimed_at = NULL, terminal_at = NULL, attempt_count = 0, staged_hold_count = 0
               WHERE operation_id = $15 AND status = 'pending' AND revision = $16";
pub(crate) const ENQUEUE: &str = "INSERT INTO channel_outbound_operations (
                 operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
                 listing_revision, source_desired_state_sequence, payload, payload_digest,
                 status, revision, next_attempt_at, source_event_id, source_stream_id,
                 source_stream_version, source_global_position, source_desired_state_hash,
                 source_occurred_at, enqueued_at
               ) VALUES ($1,$2,$3,$4,$5,'desired-state',$6,$7,$8::jsonb,$9,'pending',1,$10,$11,$12,$13,$14,$15,$16,$10)";

/// `requireProjectionAppliedEvent`: whether a group has stopped on a stream at or
/// before a position.
pub(crate) const STOPPED: &str = "SELECT 1 FROM event_projection_blocked_streams
     WHERE projection_key = $1 AND stream_id = $2 AND state IN ('blocked', 'retrying')
       AND first_blocked_global_position <= $3::bigint";
/// How far the facts of the checkpoint `$2` are written down, by its recovery
/// marker too.
macro_rules! applied_through {
    () => {
        "COALESCE((SELECT LEAST(checkpoint.last_global_position,marker.last_global_position)
         FROM event_subscription_checkpoints AS checkpoint
         JOIN event_projection_recovery_markers AS marker
           ON marker.projection_kind='subscription' AND marker.projection_key=checkpoint.checkpoint_key
         WHERE checkpoint.checkpoint_key=$2),0)"
    };
}
#[cfg(test)]
pub(crate) const APPLIED_THROUGH: &str = applied_through!();
/// `isListed`: whether any seller has a listing of the Catalog Item.
pub(crate) const LISTED: &str =
    "SELECT 1 FROM channels_listing_publication_facts WHERE catalog_item_id=$1 LIMIT 1";
pub(crate) const LISTING_ITEM: &str =
    "SELECT catalog_item_id FROM channels_listing_publication_facts WHERE listing_id=$1";
/// The last event of a Catalog Item this group was done with that the facts have not
/// written down.
pub(crate) const PASSED: &str = concat!(
    "SELECT event_id,event_type,global_position::text,stream_version::text FROM event_subscription_applications
     WHERE projection_key=$1 AND stream_id=$3 AND global_position>LEAST(
       ",
    applied_through!(),
    ",
       (SELECT first_blocked_global_position-1 FROM event_projection_blocked_streams
        WHERE projection_key=$2 AND stream_id=$3 AND state IN ('blocked','retrying')))
     ORDER BY global_position DESC LIMIT 1"
);
/// Whether the ledger may no longer hold what `PASSED` looks for.
pub(crate) const TRIMMED: &str = concat!(
    "SELECT 1 WHERE ",
    applied_through!(),
    "<
         (SELECT min(global_position) FROM event_subscription_applications WHERE projection_key=$1)"
);
/// `isWrittenDown`: whether the item's facts hold a version, or a later one.
pub(crate) const WRITTEN_DOWN: &str = "SELECT 1 FROM (
       SELECT catalog_item_stream_version AS version FROM channels_catalog_item_category_facts WHERE catalog_item_id=$1
       UNION ALL
       SELECT reference_stream_version FROM channels_external_product_reference_facts WHERE catalog_item_id=$1
       UNION ALL
       SELECT reference_stream_version FROM channels_external_catalog_item_reference_facts WHERE catalog_item_id=$1
     ) AS fact WHERE version>=$2::bigint LIMIT 1";
/// `readListingsAwaitingCreation`.
pub(crate) const AWAITING: &str = "SELECT stream_id FROM event_subscription_applications
     WHERE projection_key=$1 AND stream_id=ANY($3::text[])
       AND event_type='marketplace.listing.created' AND status='applied'
       AND global_position>COALESCE(
         (SELECT last_global_position FROM event_subscription_checkpoints WHERE checkpoint_key=$2),0)
     UNION
     SELECT stream_id FROM event_projection_blocked_streams
     WHERE projection_key=$2 AND stream_id=ANY($3::text[]) AND state IN ('blocked','retrying')
       AND first_blocked_stream_version=1";
/// `readShownTcgplayerOffer`.
pub(crate) const SHOWN: &str =
    "SELECT total_quantity,price_amount_minor,currency FROM channel_inventory_snapshot_rows
     WHERE external_key=$2 AND condition_identity=$3 AND snapshot_id=(
       SELECT snapshot_id FROM channel_inventory_snapshots WHERE connection_id=$1 AND surface='live'
       ORDER BY snapshot_generation DESC LIMIT 1)";
/// Holds a link's stream until the transaction ends.
const HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
/// `reservePublicationOperation`: the desired state an operation reports on, once.
pub(crate) const RESERVE: &str = "INSERT INTO channels_channel_publication_operations
       (operation_id,channel_listing_id,desired_state_sequence,listing_revision,desired_state_hash,bound_at)
     VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (operation_id) DO NOTHING";
pub(crate) const RESERVED: &str =
    "SELECT channel_listing_id,desired_state_sequence,listing_revision,desired_state_hash
     FROM channels_channel_publication_operations WHERE operation_id=$1";

/// The group's source endpoints, one per member in its order.
#[derive(Clone, Copy)]
pub struct Sources<'a> {
    pub marketplace: Endpoint<'a>,
    pub catalog: Endpoint<'a>,
    pub inventory: Endpoint<'a>,
    pub channels: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 4] {
        [
            self.marketplace,
            self.catalog,
            self.inventory,
            self.channels,
        ]
    }
}

/// Marketplace, Catalog, Inventory, then Channels under the group lease, each
/// from its own source endpoint. None means contention. The result is returned
/// only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(MEMBERS, &sources.members(), target, control, owner).await
}

/// One leased step of the group's replay-only reset and replay over its four
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(MEMBERS, &sources.members(), target, control, owner, request)
        .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        MEMBERS,
        &sources.members(),
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

const MEMBERS: (Marketplace, Catalog, Inventory, Channels) =
    (Marketplace, Catalog, Inventory, Channels);

macro_rules! member {
    ($name:ident, $replay:ident, $order:ident) => {
        /// Public so the host's registry reads that this group is a reaction.
        pub struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json: the group resets by replay alone.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            const REACTION: bool = true;
            const INDEPENDENT: bool = true;
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, row).await
            }
        }
    };
}
member!(Marketplace, MARKETPLACE, MARKETPLACE_ORDER);
member!(Catalog, CATALOG, CATALOG_ORDER);
member!(Inventory, INVENTORY, INVENTORY_ORDER);
member!(Channels, CHANNELS, CHANNELS_ORDER);

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // decide the other.
        Stop::Data | Stop::Shape => Error::State,
        Stop::Poison => Error::Handler,
    }
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

/// `Date.now()`: whole milliseconds since the epoch.
fn now_ms() -> Result<i64, Error> {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    let millis = since.ok().map(|since| since.as_millis());
    millis
        .and_then(|millis| i64::try_from(millis).ok())
        .ok_or(Error::State)
}

/// A stored time as the fact renders it.
fn time(text: &str) -> Result<DateTime<Utc>, Error> {
    let at = DateTime::parse_from_rfc3339(text).map_err(|_| Error::State)?;
    Ok(at.with_timezone(&Utc))
}

/// The strings of a stored list, as `strings` keeps them.
fn strings(value: &Value) -> Vec<String> {
    let items = value.as_array().into_iter().flatten();
    items.filter_map(Value::as_str).map(Into::into).collect()
}

/// A listing the seller already had on a channel without separate offers, and
/// the listing here that is to manage it. None ends what that one manages.
pub struct Existing<'a> {
    pub connection: &'a str,
    pub listing: &'a str,
    pub inventory_item: &'a str,
    pub external_listing: Option<&'a str>,
}

/// `linkExistingChannelListing` on a calling job's transaction: records what the
/// listing manages from now on, with what it should show then. Returns whether
/// that changed anything.
pub async fn link_existing(
    handler: &mut Handler<'_>,
    context: Context,
    existing: &Existing<'_>,
) -> Result<bool, Error> {
    let Existing {
        connection,
        listing,
        inventory_item,
        external_listing,
    } = *existing;
    for named in [connection, listing, inventory_item] {
        id(named).map_err(stopped)?;
    }
    if let Some(external) = external_listing {
        bounded(external, 512).map_err(stopped)?;
    }
    let channel_listing = compose::channel_listing(connection, listing);
    let stream = link::stream(&channel_listing);
    let mut session = Session::new(handler, Some(context));
    // Whoever writes it next waits, so what is decided here still holds when it
    // is appended.
    session.rows(HEAD, &[&stream]).await?;
    let mut link = session.link(&stream).await?;
    let loaded = link.version;
    let ids = [connection, channel_listing.as_str(), listing];
    let managed = link.manage(ids, inventory_item, external_listing);
    let mut events = managed.map_err(stopped)?;
    if events.is_empty() {
        return Ok(false);
    }
    let awaits = session.awaits(listing).await?;
    events.extend(session.decide(connection, listing, &link, awaits).await?);
    session.write(&stream, loaded, events).await?;
    Ok(true)
}

/// `recordChannelListingPublicationOutcomeInTransaction` on a calling job's
/// transaction: records what came of an operation, with what the listing should
/// show after a success. Returns whether the link stands by it, which it does
/// not when it now wants something else. `context` is the one of the event the
/// operation was sent for.
pub async fn record_outcome(
    handler: &mut Handler<'_>,
    context: Context,
    connection: &str,
    report: &Report,
) -> Result<bool, Error> {
    for named in [connection, &report.channel_listing] {
        id(named).map_err(stopped)?;
    }
    bounded(&report.operation, 512).map_err(stopped)?;
    for number in [report.sequence, report.revision] {
        safe(number).map_err(stopped)?;
    }
    if !is_digest(&report.hash) {
        return Err(Error::Handler);
    }
    let stream = link::stream(&report.channel_listing);
    let mut session = Session::new(handler, Some(context));
    let mut link = session.link(&stream).await?;
    let loaded = link.version;
    let verdict = link.outcome(connection, report).map_err(stopped)?;
    if verdict == Verdict::Refused || !session.reserve(report).await? {
        return Ok(false);
    }
    let Verdict::Records { event, recompose } = verdict else {
        return Ok(true);
    };
    link.evolve(link::RECORDED, &event).map_err(stopped)?;
    let mut events = vec![(link::RECORDED, event)];
    if recompose && let Some([_, _, listing]) = link.ids.clone() {
        let awaits = session.awaits(&listing).await?;
        let decided = session.decide(connection, &listing, &link, awaits);
        events.extend(decided.await?);
    }
    session.write(&stream, loaded, events).await?;
    Ok(true)
}

/// `resolveChannelPublishableQuantity` on a calling job's transaction: how many of a
/// listing a connection may offer now. None while its item's stock is not known here.
/// A listing that is not known here at all is `Error::State`.
pub async fn publishable(
    handler: &mut Handler<'_>,
    connection: &str,
    listing: &str,
) -> Result<Option<i64>, Error> {
    let mut session = Session::new(handler, None);
    let settings = session.rows(SETTINGS, &[&connection]).await?;
    let settings = settings.first().map(settled).transpose()?;
    let quantity = session.quantity(connection, settings.as_ref(), listing);
    Ok(match quantity.await? {
        Quantity::Units(units) => Some(units),
        Quantity::Withheld => Some(0),
        Quantity::Unavailable => None,
    })
}

/// One fact's application, or one command of a calling job. What it reads more
/// than once stays for it: its own transaction alone could change it.
struct Session<'s, 'h> {
    handler: &'s mut Handler<'h>,
    statements: HashMap<&'static str, Statement>,
    context: Option<Context>,
    buffer: Option<Buffer>,
    connections: HashMap<String, Option<Arc<Channel>>>,
}

/// A connection and its publication settings.
struct Channel {
    connection: Connection,
    settings: Option<Settings>,
}

async fn apply(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    if !row.payload.is_object() {
        return Err(stopped(Stop::Data));
    }
    // Nothing is composed from a Catalog Item no listing sells, so this group is done
    // with its changes at once. A listing created meanwhile waits for them.
    if row.kind.starts_with("catalog.") {
        let item = of_stream(&row.stream, CATALOG_ITEM_STREAM).map_err(stopped)?;
        if handler.rows(LISTED, &[&item]).await?.is_empty() {
            return Ok(());
        }
    }
    if let Some(facts) = written_by(&row.kind) {
        let event = (row.id.as_str(), row.stream.as_str(), row.position);
        written(handler, facts, event).await?;
    }
    if row.kind == CREATED {
        passed(handler, &row.stream).await?;
    }
    let work = work(row).map_err(stopped)?;
    let mut session = Session::new(handler, None);
    match &work {
        Work::Nothing => Ok(()),
        Work::Listing(listing) => {
            for connection in session.ids(LISTING_CONNECTIONS, listing).await? {
                id(&connection).map_err(stopped)?;
                id(listing).map_err(stopped)?;
                session.compose(&connection, listing, false).await?;
            }
            Ok(())
        }
        Work::Account(account) => {
            let found = session.ids(ACCOUNT_CONNECTIONS, account).await?;
            session.enqueue(&found, run::ACCOUNT, account).await
        }
        Work::CatalogItem(item) => {
            let found = session.ids(CATALOG_ITEM_CONNECTIONS, item).await?;
            session.enqueue(&found, run::CATALOG_ITEM, item).await
        }
        Work::InventoryItem(item) => session.inventory_item(item).await,
        Work::Hold(hold) => match session.ids(HOLD_ITEM, hold).await?.first() {
            Some(item) => session.inventory_item(item).await,
            None => Ok(()),
        },
        Work::Allocation(item) => {
            session.allocate(row).await?;
            session.inventory_item(item).await
        }
        Work::Connection(connection) => {
            let found = std::slice::from_ref(connection);
            session.enqueue(found, run::CONNECTION, connection).await
        }
        Work::Run(run) => session.drain(run).await,
        Work::Operation => session.operation(row).await,
    }
}

/// `requireProjectionAppliedEvent`: that the group which writes a change down has
/// applied the event with this id, stream and position. One that is only behind is
/// waited for. One that has stopped on the stream does not catch up by itself, so the
/// stream stops here too and the others go on.
async fn written(
    handler: &Handler<'_>,
    facts: &str,
    (event, stream, position): (&str, &str, i64),
) -> Result<(), Error> {
    let applied = handler.target_projection_applied_event(facts, event, stream, position);
    if applied.await? {
        return Ok(());
    }
    let found = handler.rows(STOPPED, &[&facts, &stream, &position]).await?;
    if found.is_empty() {
        return Err(Error::Waiting);
    }
    Err(Error::Handler)
}

/// `requirePassedCatalogEvents`: waits for the changes of a new listing's Catalog Item
/// that this group was done with while nobody sold it. Later ones find the listing. This
/// holds only because the group's sources run one after the other.
async fn passed(handler: &Handler<'_>, created: &str) -> Result<(), Error> {
    let listing = of_stream(created, LISTING_STREAM).map_err(stopped)?;
    let found = handler.rows(LISTING_ITEM, &[&listing]).await?;
    let Some(row) = found.first() else {
        return Ok(());
    };
    let item: &str = get(row, "catalog_item_id")?;
    let stream = format!("{CATALOG_ITEM_STREAM}{item}");
    let keys: [&(dyn ToSql + Sync); 3] = [&CATALOG_KEY, &CATALOG_FACTS_KEY, &stream];
    let last = handler.rows(PASSED, &keys).await?;
    let Some(last) = last.first() else {
        // The ledger keeps only its newest part. Where the facts are further behind, an
        // item without any may have had one.
        let trimmed = handler.rows(TRIMMED, &keys[..2]).await?;
        if trimmed.is_empty() || written_down(handler, item, 0).await? {
            return Ok(());
        }
        return Err(Error::Waiting);
    };
    let number = |name| {
        let text: &str = get(last, name)?;
        text.parse::<i64>().map_err(|_| Error::State)
    };
    if written_down(handler, item, number("stream_version")?).await? {
        return Ok(());
    }
    let event = (
        get(last, "event_id")?,
        stream.as_str(),
        number("global_position")?,
    );
    written(handler, CATALOG_FACTS_KEY, event).await
}

/// While the facts are written again from the start, those of most items are still there.
async fn written_down(handler: &Handler<'_>, item: &str, version: i64) -> Result<bool, Error> {
    let found = handler.rows(WRITTEN_DOWN, &[&item, &version]).await?;
    Ok(!found.is_empty())
}

impl<'s, 'h> Session<'s, 'h> {
    /// Without a context, what it appends has the fact's.
    fn new(handler: &'s mut Handler<'h>, context: Option<Context>) -> Self {
        Self {
            handler,
            statements: HashMap::new(),
            context,
            buffer: None,
            connections: HashMap::new(),
        }
    }

    async fn prepare(&mut self, sql: &'static str) -> Result<Statement, Error> {
        if let Some(statement) = self.statements.get(sql) {
            return Ok(statement.clone());
        }
        let statement = self.handler.prepare(sql).await?;
        self.statements.insert(sql, statement.clone());
        Ok(statement)
    }

    async fn rows(
        &mut self,
        sql: &'static str,
        values: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        let statement = self.prepare(sql).await?;
        self.handler.query(&statement, values).await
    }

    async fn execute(
        &mut self,
        sql: &'static str,
        values: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, Error> {
        let statement = self.prepare(sql).await?;
        self.handler.execute(&statement, values).await
    }

    /// The ids a statement of one text finds.
    async fn ids(&mut self, sql: &'static str, of: &str) -> Result<Vec<String>, Error> {
        let found = self.rows(sql, &[&of]).await?;
        let id = |row: &Row| row.try_get(0).map_err(|_| Error::State);
        found.iter().map(id).collect()
    }

    /// One event with the context's tenant, audit and trace.
    async fn append(
        &mut self,
        stream: &str,
        loaded: i64,
        kind: &'static str,
        payload: Value,
    ) -> Result<(), Error> {
        self.write(stream, loaded, vec![(kind, payload)]).await
    }

    async fn write(
        &mut self,
        stream: &str,
        loaded: i64,
        events: Vec<(&'static str, Value)>,
    ) -> Result<(), Error> {
        let context = match self.context.take() {
            Some(context) => context,
            None => self.handler.source_context().await?,
        };
        let events = events.into_iter();
        let events: Vec<_> = events
            .map(|(kind, payload)| Decided { kind, payload })
            .collect();
        let appended = self.handler.append(&context, stream, loaded, &events).await;
        self.context = Some(context);
        appended
    }

    async fn inventory_item(&mut self, item: &str) -> Result<(), Error> {
        if item.is_empty() {
            return Ok(());
        }
        let found = self.ids(INVENTORY_ITEM_CONNECTIONS, item).await?;
        self.enqueue(&found, run::INVENTORY_ITEM, item).await
    }

    /// `projectChannelInventoryAllocationFact`.
    async fn allocate(&mut self, row: &Fact) -> Result<(), Error> {
        let ([item, account, mode], partitions) = allocation(row).map_err(stopped)?;
        let recorded = time(&row.recorded_at)?;
        let values: [&(dyn ToSql + Sync); 6] =
            [&item, &account, &mode, &partitions, &recorded, &row.version];
        self.execute(ALLOCATION, &values).await?;
        Ok(())
    }

    /// `enqueueChannelListingDesiredStateReconciliation` on each connection.
    async fn enqueue(
        &mut self,
        connections: &[String],
        kind: &'static str,
        key: &str,
    ) -> Result<(), Error> {
        for connection in connections {
            let scope = Scope::new(connection, kind, key).map_err(stopped)?;
            let stream = scope.stream();
            let history = self.handler.target_stream(&stream).await?;
            let run = Run::load(&history).map_err(stopped)?;
            let payload = run.enqueued(&scope, &stream);
            self.append(&stream, run.version, run::ENQUEUED, payload)
                .await?;
        }
        Ok(())
    }

    /// `drainChannelListingDesiredStateReconciliation`.
    async fn drain(&mut self, name: &str) -> Result<(), Error> {
        let stream = run::stream_of(name).map_err(stopped)?;
        let history = self.handler.target_stream(&stream).await?;
        let run = Run::load(&history).map_err(stopped)?;
        let Some(scope) = run.live(name) else {
            return Ok(());
        };
        if run.restart {
            let payload = run.restarted(name);
            return self
                .append(&stream, run.version, run::DRAINED, payload)
                .await;
        }
        let Scope {
            connection,
            kind,
            key,
        } = scope;
        let more = LIMIT as i64 + 1;
        let values: [&(dyn ToSql + Sync); 5] = [connection, kind, key, &run.cursor, &more];
        let found = self.rows(AFFECTED, &values).await?;
        let mut page = found
            .iter()
            .map(|row| get(row, "listing_id"))
            .collect::<Result<Vec<String>, _>>()?;
        let remaining = page.len() > LIMIT;
        page.truncate(LIMIT);
        let awaiting = self.awaiting(&page).await?;
        for listing in &page {
            let awaits = awaiting.contains(listing);
            self.compose(connection, listing, awaits).await?;
        }
        if remaining {
            let payload = run.drained(name, &page);
            return self
                .append(&stream, run.version, run::DRAINED, payload)
                .await;
        }
        let counted = self.rows(AFFECTED_COUNT, &[connection, kind, key]).await?;
        let total = get(counted.first().ok_or(Error::State)?, "total")?;
        let payload = run.settled(name, page.len(), total);
        self.append(&stream, run.version, run::SETTLED, payload)
            .await
    }

    /// `readListingsAwaitingCreation`: which of these listings this group has not
    /// composed for the first time. Their creation is written down, but this group has
    /// yet to handle it, or stopped on it.
    async fn awaiting(&mut self, listings: &[String]) -> Result<HashSet<String>, Error> {
        if listings.is_empty() {
            return Ok(HashSet::new());
        }
        let streams = listings.iter().map(|id| format!("{LISTING_STREAM}{id}"));
        let streams: Vec<String> = streams.collect();
        let values: [&(dyn ToSql + Sync); 3] = [&MARKETPLACE_FACTS_KEY, &MARKETPLACE_KEY, &streams];
        let found = self.rows(AWAITING, &values).await?;
        let listing = |row: &Row| {
            let stream: &str = get(row, "stream_id")?;
            let id = of_stream(stream, LISTING_STREAM).map_err(stopped)?;
            Ok(id.to_owned())
        };
        found.iter().map(listing).collect()
    }

    /// The same of one listing.
    async fn awaits(&mut self, listing: &str) -> Result<bool, Error> {
        let awaiting = self.awaiting(&[listing.to_owned()]).await?;
        Ok(!awaiting.is_empty())
    }

    /// `recordDesiredState`. `awaits` is whether the listing's creation is still ahead
    /// of this group.
    async fn compose(
        &mut self,
        connection: &str,
        listing: &str,
        awaits: bool,
    ) -> Result<(), Error> {
        let named = compose::channel_listing(connection, listing);
        if let Some(row) = self.rows(COLLISION, &[&named]).await?.first()
            && (get::<&str>(row, "connection_id")? != connection
                || get::<&str>(row, "listing_id")? != listing)
        {
            return Ok(());
        }
        let stream = link::stream(&named);
        let link = self.link(&stream).await?;
        match self.decide(connection, listing, &link, awaits).await? {
            Some((kind, payload)) => self.append(&stream, link.version, kind, payload).await,
            None => Ok(()),
        }
    }

    async fn link(&mut self, stream: &str) -> Result<Link, Error> {
        let history = self.handler.target_stream(stream).await?;
        Link::load(&history).map_err(stopped)
    }

    /// `reservePublicationOperation`: whether the operation is for the desired
    /// state it reports on.
    async fn reserve(&mut self, report: &Report) -> Result<bool, Error> {
        let Report {
            operation,
            channel_listing,
            sequence,
            revision,
            hash,
            ..
        } = report;
        let values: [&(dyn ToSql + Sync); 5] =
            [operation, channel_listing, sequence, revision, hash];
        self.execute(RESERVE, &values).await?;
        let reserved = self.rows(RESERVED, &[operation]).await?;
        let Some(row) = reserved.first() else {
            return Ok(false);
        };
        Ok(get::<&str>(row, "channel_listing_id")? == channel_listing
            && get::<i64>(row, "desired_state_sequence")? == *sequence
            && get::<i64>(row, "listing_revision")? == *revision
            && get::<&str>(row, "desired_state_hash")? == hash)
    }

    /// `decideDesiredState`: the event that says what the listing should show
    /// now. None when its link says so already, when the connection has no facts
    /// here, or when that waits for the listing's creation.
    async fn decide(
        &mut self,
        connection: &str,
        listing: &str,
        link: &Link,
        awaits: bool,
    ) -> Result<Option<(&'static str, Value)>, Error> {
        let Some(channel) = self.channel(connection).await? else {
            return Ok(None);
        };
        let Channel {
            connection: seller,
            settings,
        } = channel.as_ref();
        // eBay listings are the seller's own until they are linked.
        let ebay = seller.provider == EBAY;
        if ebay && link.external_listing.is_none() {
            return Ok(None);
        }
        let found = self.listing(seller, settings.as_ref(), listing).await?;
        let reference = match &found {
            Some(found) => {
                self.reference(&seller.provider, &found.catalog_item)
                    .await?
            }
            None => Reference::Unlinked,
        };
        let current = ebay && {
            let values: [&(dyn ToSql + Sync); 3] = [&seller.account, &connection, &listing];
            self.rows(SCOPE, &values).await?.len() == 1
        };
        let facts = Facts {
            connection: seller,
            settings: settings.as_ref(),
            listing_id: listing,
            listing: found.as_ref(),
            reference,
            current,
            link,
        };
        let mut composed: Composed = compose::compose(&facts).map_err(stopped)?;
        if awaits {
            let shown = match &link.external_listing {
                Some(external) if seller.provider == TCGPLAYER => {
                    self.shown(connection, external).await?
                }
                _ => None,
            };
            let Some(sent) = awaiting::compose(link, found.as_ref(), composed, shown) else {
                return Ok(None);
            };
            composed = sent;
        }
        let revision = found.as_ref().map_or(0, |found| found.revision);
        let named = compose::channel_listing(connection, listing);
        let ids = [connection, named.as_str(), listing];
        Ok(link.decide(ids, revision, composed))
    }

    /// `readShownTcgplayerOffer`: what the newest export of a seller's TCGplayer
    /// inventory says of a listing. None where it names no such listing.
    async fn shown(&mut self, connection: &str, external: &str) -> Result<Option<Shown>, Error> {
        let Some((key, condition)) = awaiting::parse(external) else {
            return Ok(None);
        };
        let condition = condition.unwrap_or_default();
        let found = self.rows(SHOWN, &[&connection, &key, &condition]).await?;
        let Some(row) = found.first() else {
            return Ok(None);
        };
        let amount: Option<i64> = get(row, "price_amount_minor")?;
        let currency: String = get(row, "currency")?;
        Ok(Some(Shown {
            quantity: get::<i32>(row, "total_quantity")?.into(),
            price: amount.map(|amount| Price { amount, currency }),
        }))
    }

    async fn channel(&mut self, id: &str) -> Result<Option<Arc<Channel>>, Error> {
        if let Some(channel) = self.connections.get(id) {
            return Ok(channel.clone());
        }
        let connection = match self.rows(CONNECTION, &[&id]).await?.first() {
            Some(row) => Some(Connection {
                id: get(row, "connection_id")?,
                account: get(row, "account_id")?,
                provider: get(row, "provider_key")?,
                connected: ["active", "paused"].contains(&get(row, "status")?),
            }),
            None => None,
        };
        let channel = match connection {
            Some(connection) => {
                let settings = settings(self.handler, id).await?;
                Some(Arc::new(Channel {
                    connection,
                    settings,
                }))
            }
            None => None,
        };
        self.connections.insert(id.into(), channel.clone());
        Ok(channel)
    }

    /// The listing's facts, None when the connection's seller has none here.
    async fn listing(
        &mut self,
        seller: &Connection,
        settings: Option<&Settings>,
        listing: &str,
    ) -> Result<Option<Listing>, Error> {
        let found = self.rows(LISTING, &[&listing, &seller.account]).await?;
        let Some(row) = found.first() else {
            return Ok(None);
        };
        let quantity = self.quantity(&seller.id, settings, listing).await?;
        let categories = self.ids(CATEGORIES, get(row, "catalog_item_id")?).await?;
        presented(row, &seller.provider, categories, quantity).map(Some)
    }

    /// `resolveChannelPublishableQuantity`.
    async fn quantity(
        &mut self,
        connection: &str,
        settings: Option<&Settings>,
        listing: &str,
    ) -> Result<Quantity, Error> {
        let buffer = self.buffer().await?;
        let found = self.rows(QUANTITY, &[&listing, &connection]).await?;
        let row = found.first().ok_or(Error::State)?;
        let units = settings.map_or([None; 2], |settings| settings.units);
        publishable_units(row, connection, units, buffer)
    }

    /// The stock buffer policy in force now.
    async fn buffer(&mut self) -> Result<Buffer, Error> {
        if let Some(buffer) = self.buffer {
            return Ok(buffer);
        }
        let buffer = buffer(self.handler).await?;
        self.buffer = Some(buffer);
        Ok(buffer)
    }

    async fn reference(&mut self, provider: &str, item: &str) -> Result<Reference, Error> {
        let found = self.rows(REFERENCE, &[&provider, &item]).await?;
        Ok(match found.as_slice() {
            [] => Reference::Unlinked,
            [row] => Reference::Linked(get(row, "external_key")?),
            _ => Reference::Ambiguous,
        })
    }

    /// `enqueueDesiredState`: the lane's next operation, unless the lane is
    /// there already.
    async fn operation(&mut self, row: &Fact) -> Result<(), Error> {
        let operation = outbound::operation(row).map_err(stopped)?;
        let outbound::Operation {
            id,
            desired,
            digest,
            ..
        } = &operation;
        let lane: [&(dyn ToSql + Sync); 2] = [&desired.connection, &desired.channel_listing];
        self.execute(LANE, &lane).await?;
        self.rows(LANE_LOCK, &lane).await?;
        let mut superseded = Vec::new();
        let mut pending: Option<(String, i64)> = None;
        for row in &self.rows(OPERATIONS, &lane).await? {
            if get::<i64>(row, "source_desired_state_sequence")? >= desired.sequence {
                return Ok(());
            }
            if get::<&str>(row, "status")? != "pending" {
                continue;
            }
            let (id, revision): (String, i64) = (get(row, "operation_id")?, get(row, "revision")?);
            if get::<&str>(row, "operation_origin")? != "desired-state" {
                superseded.push(json!({ "operation_id": id, "revision": revision }));
            } else if pending.is_none() {
                pending = Some((id, revision));
            }
        }
        let now = DateTime::from_timestamp_millis(now_ms()?).ok_or(Error::State)?;
        let count = superseded.len() as u64;
        let superseded = Value::Array(superseded);
        if self.execute(SUPERSEDE, &[&superseded, &now]).await? != count {
            return Err(Error::Handler);
        }
        let payload = normal(&operation.payload);
        let occurred = time(&row.occurred_at)?;
        let written = if let Some((replaced, revision)) = &pending {
            let values: [&(dyn ToSql + Sync); 16] = [
                id,
                &desired.listing,
                &desired.intent,
                &desired.revision,
                &desired.sequence,
                &payload,
                digest,
                &now,
                &row.id,
                &row.stream,
                &row.version,
                &row.position,
                &desired.hash,
                &occurred,
                replaced,
                revision,
            ];
            self.execute(REPLACE, &values).await?
        } else {
            let values: [&(dyn ToSql + Sync); 16] = [
                id,
                &desired.connection,
                &desired.channel_listing,
                &desired.listing,
                &desired.intent,
                &desired.revision,
                &desired.sequence,
                &payload,
                digest,
                &now,
                &row.id,
                &row.stream,
                &row.version,
                &row.position,
                &desired.hash,
                &occurred,
            ];
            self.execute(ENQUEUE, &values).await?
        };
        if written == 1 {
            Ok(())
        } else {
            Err(Error::Handler)
        }
    }
}

/// The stock buffer policy in force now.
pub async fn buffer(handler: &Handler<'_>) -> Result<Buffer, Error> {
    let found = handler
        .rows(policy::ACTIVE_SQL, &[&policy::POLICY_KEY])
        .await?;
    let candidates = found.iter().map(candidate).collect::<Result<Vec<_>, _>>()?;
    policy::resolve(&candidates, now_ms()?).map_err(stopped)
}

/// How a seller wants a connection's listings written, if they said (`readSettings`).
pub async fn settings(handler: &Handler<'_>, connection: &str) -> Result<Option<Settings>, Error> {
    let found = handler.rows(SETTINGS, &[&connection]).await?;
    found.first().map(settled).transpose()
}

/// The listing of a row that has all of its facts and whether its seller is available, as
/// `provider`'s channel is to show it (`presentListing`).
pub fn presented(
    row: &Row,
    provider: &str,
    categories: Vec<String>,
    quantity: Quantity,
) -> Result<Listing, Error> {
    let named: Option<Value> = get(row, "channel_prices")?;
    let named = named.filter(|named| !named.is_null());
    // A listing that names prices never has Chase Sets' own on a channel: it can be the lower.
    let amount = match &named {
        None => get(row, "price_amount")?,
        Some(named) => named[provider].as_str().map(str::to_owned),
    };
    Ok(Listing {
        revision: get(row, "listing_stream_version")?,
        status: get(row, "listing_status")?,
        pause: get(row, "pause_reason")?,
        available: get::<&str>(row, "seller_availability_status")? == "available",
        catalog_item: get(row, "catalog_item_id")?,
        options: get(row, "selected_options")?,
        option_key: get(row, "selected_option_key")?,
        categories,
        texts: [
            get(row, "item_title")?,
            get(row, "item_subtitle")?,
            get(row, "product_summary")?,
        ],
        graded: get::<Option<Value>>(row, "graded_card")?.filter(|graded| !graded.is_null()),
        price: amount.zip(get(row, "price_currency_code")?),
        named_for_channel: named.is_some(),
        quantity,
    })
}

/// How much of a row's stock its listing offers on `connection`, whose publish quantity cap
/// and low-stock withhold are `units` (`publishableStock`).
pub fn publishable_units(
    row: &Row,
    connection: &str,
    units: [Option<i32>; 2],
    buffer: Buffer,
) -> Result<Quantity, Error> {
    let Some(total) = get(row, "total_quantity")? else {
        return Ok(Quantity::Unavailable);
    };
    let shared = get::<Option<&str>>(row, "allocation_mode")?.is_none_or(|m| m == "shared-pool");
    let partitions: Option<Value> = get(row, "allocation_partitions")?;
    // One with no list has no units for any connection.
    let partitions = partitions.unwrap_or(Value::Null);
    let stock = Stock {
        connection,
        cap: get(row, "quantity_cap")?,
        total,
        held: get(row, "held_quantity")?,
        partitions: (!shared).then_some(&partitions),
        units,
        buffer,
    };
    Ok(stock.quantity())
}

/// `readSettings`' row.
fn settled(row: &Row) -> Result<Settings, Error> {
    let allowed: Option<Value> = get(row, "category_allowlist")?;
    let excluded: Option<Value> = get(row, "excluded_listing_ids")?;
    Ok(Settings {
        texts: [
            get(row, "title_prefix")?,
            get(row, "title_suffix")?,
            get(row, "description_footer")?,
        ],
        categories: allowed
            .filter(|allowed| !allowed.is_null())
            .as_ref()
            .map(strings),
        excluded: excluded.as_ref().map(strings).unwrap_or_default(),
        units: [
            get(row, "publish_quantity_cap")?,
            get(row, "low_stock_withhold_units")?,
        ],
        percent: get(row, "price_increase_percent")?,
        minimum: get(row, "minimum_price_amount_minor")?,
        unmatched: get(row, "unmatched_condition")?,
    })
}

/// One active document: its value and `Date.parse` of each window bound as
/// node-postgres parses them, `None` outside the years read plainly.
fn candidate(row: &Row) -> Result<Candidate, Error> {
    let millis = |at: DateTime<Utc>| {
        (100..=9999)
            .contains(&at.year())
            .then(|| at.timestamp_millis())
    };
    let until: Option<DateTime<Utc>> = get(row, "effective_until")?;
    Ok(Candidate {
        value: get(row, "value")?,
        from_ms: millis(get(row, "effective_from")?),
        until_ms: match until {
            None => Some(None),
            Some(until) => millis(until).map(Some),
        },
    })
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
}
