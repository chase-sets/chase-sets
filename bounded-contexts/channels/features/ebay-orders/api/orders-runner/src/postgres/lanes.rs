//! Sending listings to eBay again without the seller having to notice: ones whose last
//! change failed, and ones held back for a sale that has since been accounted for
//! (`ebay-publication/api/runtime.ts` and its `read-model/store.ts`).
use super::{CLAIMED, Pass, clock, column, date};
use crate::orders::sha256;
use chase_sets_channels_desired_state_runner::outbound::{self, Operation};
use chase_sets_channels_ebay::Environment;
use chase_sets_inventory_channel_sale_recorder::postgres::Stop;
use chase_sets_projection_runner::{
    Fact, js,
    postgres::{Error, Handler},
    time as clocks,
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};

/// How old a listing's sales may be before those no read looks at again are carried
/// forward, and how old those are, in days.
pub(crate) const CARRY_AFTER: i32 = 150;
pub(crate) const CARRY_UP_TO: i32 = 120;
/// How many seconds after eBay refused a change it is sent again.
pub(crate) const RETRY_REFUSED: f64 = 21_600.0;
/// How many seconds after its stock ran out a listing eBay keeps up is still tried again in
/// every pass.
pub(crate) const STOCK_GONE_MARGIN: f64 = 600.0;

pub(crate) const CARRY: &str = "UPDATE channels_ebay_sale_links link SET sold_from=now()-make_interval(days=>$2),
       sold_base=link.sold_base+coalesce((SELECT sum(line.quantity) FROM channels_ebay_order_lines line
         WHERE line.connection_id=link.connection_id AND line.external_listing_id=link.external_listing_id
           AND line.variation=link.variation AND NOT line.cancelled
           AND line.sold_at>=coalesce(link.sold_from,link.sales_from) AND line.sold_at<now()-make_interval(days=>$2)),0)::int
     WHERE link.ended_at IS NULL AND coalesce(link.sold_from,link.sales_from)<now()-make_interval(days=>$1)";
pub(crate) const STOPPED: &str = r#"SELECT stopped.connection_id AS "connectionId",stopped.channel_listing_id AS "channelListingId",stopped.revision,
       stopped.pending
     FROM (SELECT lane.*,link.publish_state,link.listing_id,connection.account_id,EXISTS (SELECT 1 FROM channel_outbound_operations operation WHERE operation.connection_id=lane.connection_id
       AND operation.channel_listing_id=lane.channel_listing_id AND operation.status='pending') AS pending
       FROM channel_outbound_lanes lane
       JOIN channels_channel_listing_links link ON link.connection_id=lane.connection_id
         AND link.channel_listing_id=lane.channel_listing_id JOIN channel_connections connection ON connection.connection_id=link.connection_id
       AND connection.provider_key='ebay' AND connection.environment=$1 AND connection.status='active'
       WHERE lane.blocked_operation_id IS NOT NULL) stopped
     WHERE stopped.pending OR (stopped.publish_state<>'blocked' AND stopped.blocked_reason<>'not-found'
       AND (stopped.blocked_at<now()-CASE WHEN stopped.blocked_reason='outcome-unknown' THEN interval '5 minutes'
           ELSE make_interval(secs=>$2) END
         OR (stopped.blocked_reason='validation' AND EXISTS (SELECT 1 FROM channels_listing_publication_facts listing
           JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id
             AND item.account_id=listing.account_id
           CROSS JOIN LATERAL (SELECT coalesce(sum(hold.quantity),0) AS quantity,max(hold.updated_at) AS changed_at
             FROM channels_inventory_hold_facts hold WHERE hold.item_id=item.item_id AND hold.status='active') held
           WHERE listing.listing_id=stopped.listing_id AND listing.account_id=stopped.account_id
             AND item.total_quantity<=held.quantity
             AND greatest(item.updated_at,held.changed_at)>stopped.blocked_at-make_interval(secs=>$3)))))
     ORDER BY stopped.blocked_at,stopped.connection_id,stopped.channel_listing_id LIMIT 200"#;
pub(crate) const CHECKS: &str = r#"SELECT sale.connection_id AS "connectionId",link.channel_listing_id AS "channelListingId",
       sale.external_listing_id AS "externalListingId",sale.variation,sale.check_due_at::text AS "dueAt",
       link.publish_state='published' AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations operation WHERE operation.connection_id=link.connection_id
       AND operation.channel_listing_id=link.channel_listing_id AND operation.status='pending') AS send
     FROM channels_ebay_sale_links sale
     JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id AND link.listing_id=sale.listing_id
     JOIN channel_connections connection ON connection.connection_id=link.connection_id
       AND connection.provider_key='ebay' AND connection.environment=$1 AND connection.status='active'
     WHERE sale.check_due_at<=now() AND sale.ended_at IS NULL
     ORDER BY sale.check_due_at,sale.connection_id,sale.external_listing_id,sale.variation LIMIT 200"#;
pub(crate) const CHECKED: &str = "UPDATE channels_ebay_sale_links SET check_due_at=NULL
     WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND check_due_at=$4::text::timestamptz";
pub(crate) const RESUME: &str = "UPDATE channel_outbound_lanes
     SET generation = generation + 1, blocked_operation_id = NULL, blocked_reason = NULL,
         blocked_at = NULL, cleared_at = $4, revision = revision + 1
     WHERE connection_id = $1 AND channel_listing_id = $2 AND revision = $3";
pub(crate) const WANTED: &str = "SELECT link.connection_id,listing.account_id,connection.account_id AS connection_account_id,link.channel_listing_id,link.listing_id,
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
pub(crate) const REPLAY: &str = "SELECT operation_origin,connection_id,channel_listing_id,listing_id,operation_kind,listing_revision,
       source_desired_state_sequence,source_desired_state_hash,payload_digest
     FROM channel_outbound_operations WHERE operation_id=$1 FOR UPDATE";
pub(crate) const LANE: &str =
    "INSERT INTO channel_outbound_lanes (connection_id,channel_listing_id) VALUES ($1,$2)
           ON CONFLICT DO NOTHING";
pub(crate) const LANE_LOCK: &str = "SELECT revision FROM channel_outbound_lanes
           WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE";
pub(crate) const LATEST: &str =
    "SELECT source_desired_state_sequence FROM channel_outbound_operations
           WHERE connection_id=$1 AND channel_listing_id=$2
           ORDER BY source_desired_state_sequence DESC,revision DESC LIMIT 1 FOR UPDATE";
pub(crate) const REPAIR: &str = "INSERT INTO channel_outbound_operations (
             operation_id,connection_id,channel_listing_id,listing_id,operation_kind,operation_origin,
             listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,
             source_event_id,source_stream_id,source_stream_version,source_global_position,
             source_desired_state_hash,source_occurred_at,enqueued_at
           ) VALUES ($1,$2,$3,$4,$5,'reconciliation-repair',$6,$7,$8::text::jsonb,$9,'pending',1,$10,$11,$12,$13,$14,$15,$16,$10)";

const ORIGIN: &str = "reconciliation-repair";
/// Something else changed the listing's lane or its wanted state meanwhile
/// (`OutboundSyncError`).
const STALE: Stop = Stop::Refused("stale-fence");

/// A listing whose last change failed and that may go again.
struct Stopped {
    connection: String,
    listing: String,
    revision: i64,
    /// Something newer is waiting.
    pending: bool,
}

/// A listing to compare with eBay again because a sale had not been read yet.
struct Check {
    connection: String,
    listing: String,
    external: String,
    variation: String,
    due: String,
    send: bool,
}

/// `resumeListings`. What time runs out for is found by the next pass.
pub(super) async fn run(pass: &Pass<'_, '_>) {
    let carried = pass.on(async |handler: &mut Handler<'_>| {
        handler.run(CARRY, &[&CARRY_AFTER, &CARRY_UP_TO]).await?;
        Ok(())
    });
    if let Err(stop) = carried.await {
        pass.note("sold-counts", Err(stop));
    }
    let environment = pass.ebay.environment();
    let stopped = pass.on(async |handler: &mut Handler<'_>| stopped(handler, environment).await);
    match stopped.await {
        Ok(stopped) => {
            for lane in stopped {
                if !pass.within(CLAIMED) {
                    return;
                }
                pass.note(&lane.listing, resume(pass, &lane).await);
            }
        }
        Err(stop) => return pass.note("lanes", Err(stop)),
    }
    let checks = pass.on(async |handler: &mut Handler<'_>| checks(handler, environment).await);
    match checks.await {
        Ok(checks) => {
            for check in checks {
                if !pass.within(CLAIMED) {
                    return;
                }
                pass.note(&check.listing, compare(pass, &check).await);
            }
        }
        Err(stop) => pass.note("lanes", Err(stop)),
    }
}

/// `readStoppedEbayListings`
async fn stopped(handler: &Handler<'_>, environment: Environment) -> Result<Vec<Stopped>, Stop> {
    let environment = environment.as_str();
    let rows = handler
        .rows(STOPPED, &[&environment, &RETRY_REFUSED, &STOCK_GONE_MARGIN])
        .await?;
    let lane = |row| {
        Ok(Stopped {
            connection: column(row, 0)?,
            listing: column(row, 1)?,
            revision: column(row, 2)?,
            pending: column(row, 3)?,
        })
    };
    rows.iter().map(lane).collect()
}

/// `readDueEbayStockChecks`
async fn checks(handler: &Handler<'_>, environment: Environment) -> Result<Vec<Check>, Stop> {
    let rows = handler.rows(CHECKS, &[&environment.as_str()]).await?;
    let check = |row| {
        Ok(Check {
            connection: column(row, 0)?,
            listing: column(row, 1)?,
            external: column(row, 2)?,
            variation: column(row, 3)?,
            due: column(row, 4)?,
            send: column(row, 5)?,
        })
    };
    rows.iter().map(check).collect()
}

/// Lets a listing's lane go again, after sending what is wanted once more where nothing
/// newer waits. Where a pass ends between the two, the next finds that waiting.
async fn resume(pass: &Pass<'_, '_>, lane: &Stopped) -> Result<bool, Stop> {
    if !lane.pending {
        let repair = format!("ebay-retry-{}", lane.revision);
        send_again(pass, &lane.connection, &lane.listing, &repair).await?;
    }
    pass.on(async |handler: &mut Handler<'_>| {
        let now = date(clock()?)?;
        let ours = handler
            .run(
                RESUME,
                &[&lane.connection, &lane.listing, &lane.revision, &now],
            )
            .await?;
        if ours == 1 { Ok(true) } else { Err(STALE) }
    })
    .await
}

async fn compare(pass: &Pass<'_, '_>, check: &Check) -> Result<bool, Stop> {
    if check.send {
        let repair = format!("ebay-check-{}", check.due);
        send_again(pass, &check.connection, &check.listing, &repair).await?;
    }
    pass.on(async |handler: &mut Handler<'_>| {
        handler
            .run(
                CHECKED,
                &[
                    &check.connection,
                    &check.external,
                    &check.variation,
                    &check.due,
                ],
            )
            .await?;
        Ok(true)
    })
    .await
}

/// `sendAgain`: asks for what is wanted of a listing once more, unless nothing is.
async fn send_again(
    pass: &Pass<'_, '_>,
    connection: &str,
    listing: &str,
    repair: &str,
) -> Result<(), Stop> {
    pass.on(
        async |handler: &mut Handler<'_>| match wanted(handler, connection, listing).await? {
            Some((fact, operation)) => enqueue(handler, &fact, &operation, repair).await,
            None => Ok(()),
        },
    )
    .await
}

/// The event that says what is wanted of a listing, and the change it asks for
/// (`readExpectedReconciliationListings`). None where there is none, where the link was made
/// from another, or where it cannot be read.
async fn wanted(
    handler: &Handler<'_>,
    connection: &str,
    listing: &str,
) -> Result<Option<(Fact, Operation)>, Error> {
    let after: Option<&str> = None;
    let rows = handler
        .rows(WANTED, &[&connection, &2_i64, &listing, &after])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |at| column::<Option<String>>(row, at);
    let number = |at| column::<Option<i64>>(row, at);
    let (owner, account) = (text(1)?, text(2)?);
    let payload: Option<Value> = column(row, 18)?;
    let kept: Option<Value> = column(row, 11)?;
    let (Some(id), Some(stream), Some(version), Some(position), Some(payload)) =
        (text(13)?, text(14)?, number(15)?, number(16)?, payload)
    else {
        return Ok(None);
    };
    let known = json!({
        "connectionId": text(0)?,
        "channelListingId": text(3)?,
        "listingId": text(4)?,
        "listingRevision": number(7)?,
        "desiredStateSequence": number(8)?,
        "desiredStateHash": text(9)?,
        "intent": text(10)?,
    });
    let said = |(name, value): (&String, &Value)| {
        let said = payload.get(name).map(js::stringify);
        !value.is_null() && said == Some(js::stringify(value))
    };
    let usable = known
        .as_object()
        .is_some_and(|known| known.iter().all(said))
        && owner == account
        && owner.is_some_and(|owner| !owner.is_empty())
        && kept.is_some_and(|kept| !kept.is_null())
        && text(5)?.is_none_or(|id| !id.is_empty())
        && text(6)?.is_none_or(|id| !id.is_empty())
        && number(12)?.is_none_or(|revision| revision >= 1);
    if !usable {
        return Ok(None);
    }
    let occurred: DateTime<Utc> = column(row, 17)?;
    let occurred = clocks::iso(occurred.timestamp_millis()).ok_or(Error::State)?;
    let fact = Fact {
        id,
        stream,
        version,
        position,
        kind: "channels.channel-listing.desired-state-changed".into(),
        payload,
        // Nothing here reads when it was recorded.
        recorded_at: occurred.clone(),
        occurred_at: occurred,
        trace_id: None,
    };
    let operation = outbound::operation(&fact).ok();
    Ok(operation.map(|operation| (fact, operation)))
}

/// `enqueueReconciliationRepair`. A repair asked for before is not sent twice.
async fn enqueue(
    handler: &Handler<'_>,
    fact: &Fact,
    operation: &Operation,
    repair: &str,
) -> Result<(), Stop> {
    let Operation {
        desired,
        payload,
        digest,
        ..
    } = operation;
    let framed = [
        ORIGIN,
        &desired.connection,
        &desired.channel_listing,
        repair,
    ];
    let id = format!("cop_{}", &sha256(&framed.join("\0"))[..40]);
    if let Some(row) = handler.rows(REPLAY, &[&id]).await?.first() {
        let texts = [
            (0, ORIGIN),
            (1, &desired.connection),
            (2, &desired.channel_listing),
            (3, &desired.listing),
            (4, desired.intent),
            (7, &desired.hash),
            (8, digest),
        ];
        for (at, wanted) in texts {
            if column::<&str>(row, at)? != wanted {
                return Err(STALE);
            }
        }
        let same = column::<i64>(row, 5)? == desired.revision
            && column::<i64>(row, 6)? == desired.sequence;
        return if same { Ok(()) } else { Err(STALE) };
    }
    let lane = [&desired.connection, &desired.channel_listing];
    handler.run(LANE, &[lane[0], lane[1]]).await?;
    handler.rows(LANE_LOCK, &[lane[0], lane[1]]).await?;
    if let Some(row) = handler.rows(LATEST, &[lane[0], lane[1]]).await?.first()
        && column::<i64>(row, 0)? > desired.sequence
    {
        return Err(STALE);
    }
    let now = date(clock()?)?;
    let occurred: DateTime<Utc> = fact.occurred_at.parse().map_err(|_| Error::State)?;
    let written = handler
        .run(
            REPAIR,
            &[
                &id,
                &desired.connection,
                &desired.channel_listing,
                &desired.listing,
                &desired.intent,
                &desired.revision,
                &desired.sequence,
                &js::stringify(payload),
                digest,
                &now,
                &fact.id,
                &fact.stream,
                &fact.version,
                &fact.position,
                &desired.hash,
                &occurred,
            ],
        )
        .await?;
    if written == 1 { Ok(()) } else { Err(STALE) }
}
