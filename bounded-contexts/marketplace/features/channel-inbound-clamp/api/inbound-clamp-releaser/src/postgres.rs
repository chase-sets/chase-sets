//! One transaction for each listing the run still holds.
use crate::{Act, DARK, Receipt, Run, last};
use chase_sets_marketplace_inventory_supply_runner::{
    Stop,
    listing::{self, COMMITTED, Listing, REGISTERED, STREAM, Status},
    postgres::{CREATED, SUPPLY, evidence, published, refreshed},
};
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Error, Handler,
        append::{Append, Attempt, Context, Decided, now},
        steps::{Fault, Steps},
    },
};
use serde_json::json;
use std::time::Duration;
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

const MARKETPLACE: &str = "marketplace";

/// `assertRequestedListings`, which the incumbent decides from every row.
const MEMBERS: &str = "SELECT NOT EXISTS (
       SELECT FROM unnest($1::text[]) AS requested (listing_id)
         LEFT JOIN marketplace_listing_pages AS listing
           ON listing.listing_id=requested.listing_id AND listing.account_id=$2
        WHERE COALESCE(listing.inventory_item_id,'')='')";
// The statements below keep the incumbent's text; the tests compare them with it.
pub(crate) const CLAMPS: &str = "SELECT listing_id,observed_stream_version,paused_stream_version
       FROM marketplace_channel_inbound_clamps
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND state IN ('pending','engaged')
      ORDER BY listing_id";
pub(crate) const ENGAGED: &str = "UPDATE marketplace_channel_inbound_clamps
        SET state='engaged', paused_stream_version=$5, updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state IN ('pending','released') AND observed_stream_version=$6";
pub(crate) const DROPPED: &str =
    "UPDATE marketplace_channel_inbound_clamps SET state='released', updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state='pending' AND observed_stream_version=$5";
pub(crate) const OWNER: &str = "SELECT 1
         FROM marketplace_channel_inbound_clamps AS owner
         JOIN event_store_streams AS stream
           ON stream.stream_id='marketplace.listing-' || owner.listing_id
        WHERE owner.account_id=$1 AND owner.listing_id=$2 AND owner.state='engaged'
          AND owner.paused_stream_version=stream.current_version
          AND NOT (owner.connection_id=$3 AND owner.run_id=$4)
        LIMIT 1";
pub(crate) const RECOVERY: &str = "UPDATE marketplace_channel_inbound_clamps
        SET state='recovery', paused_stream_version=NULL, updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state<>'released' AND (observed_stream_version=$5 OR paused_stream_version=$5)";
pub(crate) const RELEASED: &str = "UPDATE marketplace_channel_inbound_clamps
        SET state='released', paused_stream_version=NULL, updated_at=now()
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state='engaged' AND paused_stream_version=$5";
/// What the run still holds, one of the two counts the incumbent takes at the end.
const HELD: &str = "SELECT count(*) FROM marketplace_channel_inbound_clamps
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND state IN ('pending','engaged')";

/// What became of the listings a run held.
#[derive(Debug, PartialEq, Eq)]
pub struct Recovered {
    /// How many it held.
    pub examined: usize,
    /// How many it holds now.
    pub held: i64,
    /// Why the first listing that could not be decided on was not. One that may not
    /// go on sale yet is no failure.
    pub failed: Option<String>,
}

/// One listing the run holds.
struct Clamp {
    listing: String,
    observed: i64,
    /// The version it was paused at. None while the pause is unconfirmed.
    paused: Option<i64>,
}

/// `recover`: puts back what `run`, which was over `listings`, still holds. Each
/// listing is settled in a transaction of its own, so an end that is not confirmed
/// is safe to repeat. It begins no listing but the first after `until` of the pass.
pub async fn recover(
    steps: &mut Steps<'_>,
    context: &Context,
    run: &Run<'_>,
    listings: &[String],
    until: Duration,
) -> Result<Recovered, Fault> {
    if !run.takes(listings) {
        return Err(Fault::Failed("invalid-input".into()));
    }
    let held = steps
        .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
            clamps(handler, run, listings).await
        })
        .await?;
    let Some(clamps) = held else {
        return Err(Fault::Failed("listing-membership-incomplete".into()));
    };
    let mut failed = None;
    for (at, clamp) in clamps.iter().enumerate() {
        if at > 0 && steps.elapsed() >= until {
            break;
        }
        let settled = steps
            .on_settling(
                MARKETPLACE,
                MARKETPLACE,
                async |handler: &mut Handler<'_>| put_back(handler, context, run, clamp).await,
            )
            .await;
        match settled.map_err(Fault::from) {
            Ok(()) => {}
            Err(Fault::Failed(code)) => {
                failed.get_or_insert(code);
            }
            Err(ends) => return Err(ends),
        }
    }
    let held = steps
        .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
            let Run {
                account,
                connection,
                id,
            } = run;
            let counted = rows(handler, HELD, &[account, connection, id]).await?;
            get(counted.first().ok_or(Error::State)?, 0)
        })
        .await?;
    Ok(Recovered {
        examined: clamps.len(),
        held,
        failed,
    })
}

/// What the run holds, or none when a listing it was over is not the account's.
async fn clamps(
    handler: &Handler<'_>,
    run: &Run<'_>,
    listings: &[String],
) -> Result<Option<Vec<Clamp>>, Error> {
    let members = rows(handler, MEMBERS, &[&listings, &run.account]).await?;
    if !get::<bool>(members.first().ok_or(Error::State)?, 0)? {
        return Ok(None);
    }
    let held = rows(handler, CLAMPS, &[&run.account, &run.connection, &run.id]).await?;
    let clamp = |row: &Row| {
        Ok(Clamp {
            listing: get(row, 0)?,
            observed: get(row, 1)?,
            paused: get(row, 2)?,
        })
    };
    held.iter().map(clamp).collect::<Result<_, _>>().map(Some)
}

async fn put_back(
    handler: &mut Handler<'_>,
    context: &Context,
    run: &Run<'_>,
    clamp: &Clamp,
) -> Result<(), Error> {
    let id = clamp.listing.as_str();
    let stream = format!("{STREAM}{id}");
    let history = handler.target_stream(&stream).await?;
    let paused = match clamp.paused {
        Some(paused) => paused,
        None => match settle_pending(handler, run, clamp, &stream, &history).await? {
            Some(paused) => paused,
            None => return Ok(()),
        },
    };
    let values: [&(dyn ToSql + Sync); 4] = [&run.account, &id, &run.connection, &run.id];
    if !rows(handler, OWNER, &values).await?.is_empty() {
        // Another run holds it too, and puts it back when that one ends.
        let held = run.holds(&history, id, paused).map_err(stopped)?;
        let left = if held { RELEASED } else { RECOVERY };
        return mark(handler, left, run, id, paused).await;
    }
    let attempt = run.attempt(Act::Release, id, paused);
    let stamped = handler.stamped(&stream, &history, &attempt.prefix).await?;
    match attempt.receipt(&stamped) {
        Receipt::Missing => {}
        Receipt::Kept => return mark(handler, RELEASED, run, id, paused).await,
        Receipt::Refused => return mark(handler, RECOVERY, run, id, paused).await,
    }

    // Until the refresh below nothing is written, so what stops it here is asked
    // again when the run is next looked at.
    let Some(listing) = run.listing(&history, id).map_err(stopped)? else {
        return Ok(());
    };
    if !listing.native || listing.sold_out() || !listing.certified() || !listing.measured() {
        return Ok(());
    }
    let Some(price) = listing.price().map_err(stopped)? else {
        return Ok(());
    };
    let now = now()?;
    let Some(evidence) = evidence(handler, &listing, &history, price, &now).await? else {
        return Ok(());
    };
    if listing.status == Status::Withdrawn {
        return Ok(());
    }
    if last(&history) != paused {
        return mark(handler, RECOVERY, run, id, paused).await;
    }
    if !listing.paused_for(DARK) {
        return Err(Error::State);
    }
    let refreshed = refreshed(evidence.requirements);
    let room = if evidence.ready {
        room(handler, &listing, &history).await?
    } else {
        None
    };
    let Some(room) = room else {
        // What the listing needs is recorded, although it may not go on sale.
        return handler.append(context, &stream, paused, &[refreshed]).await;
    };
    let writes = [
        Append {
            stream: &room.stream,
            loaded: room.version,
            events: &room.events,
        },
        Append {
            stream: &stream,
            loaded: paused,
            events: &[refreshed, published(&listing, &now)],
        },
    ];
    let attempt = Attempt {
        prefix: attempt.prefix,
        metadata: attempt.metadata,
    };
    // The refresh is no part of the attempt.
    handler
        .append_all_attempt(context, &attempt, (&stream, 1), &writes)
        .await?;
    mark(handler, RELEASED, run, id, paused).await
}

/// `settlePending`: the version a pause that was never confirmed took, when it
/// landed as the run's own. Otherwise there is nothing to put back.
async fn settle_pending(
    handler: &Handler<'_>,
    run: &Run<'_>,
    clamp: &Clamp,
    stream: &str,
    history: &[Fact],
) -> Result<Option<i64>, Error> {
    let (id, observed) = (clamp.listing.as_str(), clamp.observed);
    let paused = observed.checked_add(1).ok_or(Error::State)?;
    if run.holds(history, id, paused).map_err(stopped)? {
        // Another writer's dark pause looks the same; only its receipt proves this one.
        let attempt = run.attempt(Act::Pause, id, observed);
        let stamped = handler.stamped(stream, history, &attempt.prefix).await?;
        if attempt.is_last(history) && attempt.receipt(&stamped) == Receipt::Kept {
            let values: [&(dyn ToSql + Sync); 6] = [
                &run.account,
                &run.connection,
                &run.id,
                &id,
                &paused,
                &observed,
            ];
            let engaged = execute(handler, ENGAGED, &values).await?;
            return Ok((engaged == 1).then_some(paused));
        }
    }
    mark(handler, DROPPED, run, id, observed).await?;
    Ok(None)
}

/// Sets what the run's clamp of a listing has become, unless it moved on already.
async fn mark(
    handler: &Handler<'_>,
    sql: &'static str,
    run: &Run<'_>,
    listing: &str,
    version: i64,
) -> Result<(), Error> {
    let values: [&(dyn ToSql + Sync); 5] =
        [&run.account, &run.connection, &run.id, &listing, &version];
    execute(handler, sql, &values).await.map(|_| ())
}

/// What an item's capacity registry records when a listing goes on sale.
struct Room {
    stream: String,
    version: i64,
    events: Vec<Decided>,
}

/// `commitCapacityBoundListingCommand` for the listing: none when its item has no
/// stock left for it beside the others on sale.
async fn room(
    handler: &Handler<'_>,
    listing: &Listing,
    history: &[Fact],
) -> Result<Option<Room>, Error> {
    let item = history
        .first()
        .map(|created| &created.payload["inventoryItemId"]);
    let item = item.and_then(|item| item.as_str()).ok_or(Error::State)?;
    let stream = listing::capacity_stream(item).map_err(stopped)?;
    let registry = handler.target_stream(&stream).await?;
    let known = listing::registry(&registry, item).map_err(stopped)?;
    let mut ids = known.clone();
    if ids.is_empty() {
        let created = rows(handler, CREATED, &[&item]).await?;
        let created = created.iter().map(|row| get(row, 0));
        ids = created.collect::<Result<_, _>>()?;
    }
    ids.push(listing.id.clone());
    let ids = listing::listings(ids).map_err(stopped)?;
    let mut caps = vec![listing.cap];
    for id in ids.iter().filter(|id| **id != listing.id) {
        let history = handler.target_stream(&format!("{STREAM}{id}")).await?;
        let other = Listing::fold(&history, id, item).map_err(stopped)?;
        caps.extend(
            other
                .filter(|other| other.status == Status::Active)
                .map(|other| other.cap),
        );
    }
    let supply = rows(handler, SUPPLY, &[&item]).await?;
    let Some(supply) = supply.first() else {
        return Ok(None);
    };
    if !listing::fit(&caps, get(supply, 0)?) {
        return Ok(None);
    }
    let mut events = Vec::with_capacity(2);
    let unregistered: Vec<_> = ids.iter().filter(|id| !known.contains(id)).collect();
    if !unregistered.is_empty() {
        events.push(Decided {
            kind: REGISTERED,
            payload: json!({ "inventoryItemId": item, "listingIds": unregistered }),
        });
    }
    events.push(Decided {
        kind: COMMITTED,
        payload: json!({
            "inventoryItemId": item,
            "listingId": listing.id,
            "quantityCap": listing.cap,
        }),
    });
    Ok(Some(Room {
        stream,
        version: last(&registry),
        events,
    }))
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Stall => Error::State,
        Stop::Poison => Error::Handler,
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
    row.try_get(at).map_err(|_| Error::Database)
}
