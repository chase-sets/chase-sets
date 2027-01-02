//! What a run compares a connection's listings with: the rows of its newest Live
//! exports that are of listings Chase Sets manages, and what Chase Sets put on
//! the channel itself.
use super::{CHANNELS, WORKING, claim::Connection, get, iso, rows};
use crate::{
    SAFE_INTEGER,
    age::Snapshot,
    material::{CLOCK_SKEW_MS, Change, Evidence, InPlace, Row, settled},
};
use chase_sets_channels_live_export_snapshot_runner::links::{external, parse};
use chase_sets_channels_sync_run_runner::{MemberDigest, READ_MEMBERS_SQL, member_reads};
use chase_sets_channels_tcgplayer_order_runner::{record::Record, sale::Sale};
use chase_sets_projection_runner::postgres::{Error, Handler, steps::Steps};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    time::Instant,
};

/// `tcgplayerLocalSnapshotRowCeiling`: the most listings Chase Sets may have put
/// on a channel, and the most members their runs may have, to be compared.
const CEILING: i64 = 1_000_000;
/// How many members of a run are read at once.
const MEMBERS_READ: i64 = 1_000;
/// How long before a sale its order may seem to have been received: the clocks of
/// TCGplayer and of the server differ.
const RECEIPT_SKEW_MS: i64 = 300_000;

pub(crate) const IMPORTED: &str = "WITH ranked AS (
       SELECT member.channel_listing_id,run.run_id,
         dense_rank() OVER (PARTITION BY member.channel_listing_id ORDER BY run.sequence DESC) AS rank
       FROM channel_sync_runs AS run JOIN channel_sync_run_rows AS member USING (run_id)
       WHERE run.connection_id=$1 AND run.state='applied' AND run.basis_kind='snapshot' AND member.member_kind<>'refused'
     ) SELECT channel_listing_id,run_id FROM ranked WHERE rank=1
       ORDER BY channel_listing_id,run_id LIMIT $2";
const RUNS: &str = "SELECT run_id,member_count,member_digest,reservation_id FROM channel_sync_runs
     WHERE connection_id=$1 AND state='applied' AND run_id=ANY($2::text[])";

pub(crate) const SENT: &str = "WITH newest AS (
       SELECT member.channel_listing_id,member.external_key,member.condition_text,member.target_quantity,
         member.target_price_amount_minor,run.basis_kind,run.sequence,
         CASE WHEN run.state='applied' THEN run.updated_at END AS proven_at,
         dense_rank() OVER (PARTITION BY member.channel_listing_id ORDER BY run.sequence DESC) AS rank,
         count(*) OVER (PARTITION BY member.channel_listing_id,run.sequence) AS members
       FROM channel_sync_runs AS run JOIN channel_sync_run_rows AS member USING (run_id)
       WHERE member.member_kind<>'refused' AND run.connection_id=$1
         AND (run.state='applied' OR run.move_attempted_at IS NOT NULL)
     ) SELECT channel_listing_id,external_key,condition_text,target_quantity,target_price_amount_minor,proven_at,members
       FROM newest WHERE rank=1 AND basis_kind='connector-readback'
       ORDER BY sequence,channel_listing_id LIMIT $2";
pub(crate) const IN_PLACE: &str = "SELECT DISTINCT ON (found.channel_listing_id) found.channel_listing_id,
       found.in_place_external_listing_id AS external_listing_id,found.in_place_at AS at,
       COALESCE(found.payload#>>'{draft,price,amountMinor}',found.payload#>>'{delist,lastPublishedPrice,amountMinor}')
         AS price_amount_minor,
       COALESCE((found.payload#>>'{draft,quantity}')::integer,0) AS quantity,
       (SELECT max(COALESCE(GREATEST(run.upload_attempted_at,run.move_attempted_at),run.updated_at)) FROM channel_sync_run_rows AS member
        JOIN channel_sync_runs AS run ON run.run_id=member.run_id
        WHERE member.channel_listing_id=found.channel_listing_id AND member.member_kind<>'refused'
          AND run.connection_id=$1 AND (run.state='applied' OR run.move_attempted_at IS NOT NULL)) AS written_at
     FROM channel_outbound_operations AS found
     WHERE found.connection_id=$1 AND found.in_place_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM channel_sync_run_rows AS member
         JOIN channel_sync_runs AS run ON run.run_id=member.run_id
         WHERE member.channel_listing_id=found.channel_listing_id AND member.member_kind<>'refused'
           AND run.connection_id=$1 AND (run.state='applied' OR run.move_attempted_at IS NOT NULL)
           AND COALESCE(GREATEST(run.upload_attempted_at,run.move_attempted_at),run.updated_at)>=found.in_place_at-make_interval(secs=>$3))
     ORDER BY found.channel_listing_id,found.in_place_at DESC,found.source_desired_state_sequence DESC,
       found.operation_id DESC LIMIT $2";
const EXPORT: &str =
    "SELECT connection_id,surface,snapshot_generation,captured_at,parsed_row_count,
       (SELECT count(*) FROM channel_inventory_snapshot_rows WHERE snapshot_id=$1)
     FROM channel_inventory_snapshots WHERE snapshot_id=$1";
const EXPORTED: &str = "SELECT external_key,condition_text,total_quantity,price_amount_minor
     FROM channel_inventory_snapshot_rows WHERE snapshot_id=$1 AND external_key=ANY($2::text[])";
pub(crate) const ORDERS: &str =
    "SELECT record,state,order_reference FROM channel_order_observations WHERE connection_id=$1
       AND (record->>'kind'='order' OR order_reference IS NOT NULL)
       AND received_at>$2::timestamptz ORDER BY received_at,sequence LIMIT $3";
pub(crate) const RECORDED: &str =
    "SELECT sale_key_fingerprint,facts_fingerprint FROM channel_order_lines
       WHERE connection_id=$1 AND sale_key_fingerprint=ANY($2::text[])
       ORDER BY sale_key_fingerprint LIMIT $3";

/// What there is to compare listings with.
pub(super) enum Found {
    Whole(Evidence),
    /// The exports are whole, but what Chase Sets put on the channel cannot be
    /// told.
    Unapplied,
    /// It cannot be read, or not all of it is there.
    Nothing,
    /// The database did not give it in time, which says nothing of it.
    Late,
}

/// `readPersistedClaimedState` of exports that are not too old. What cannot be
/// read is nothing to compare with, and does not end the run. No part of it but the
/// first is read once the run has had its time.
pub(super) async fn find(
    steps: &mut Steps<'_>,
    connection: &str,
    linked: &HashSet<&str>,
    newest: &[Snapshot],
) -> Result<Found, Error> {
    let until = Instant::now() + WORKING.saturating_sub(steps.elapsed());
    let found = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            read(handler, connection, linked, newest, until).await
        })
        .await;
    match found {
        Err(error @ (Error::Lease | Error::Drain)) => Err(error),
        Err(Error::Handler | Error::State) => Ok(Found::Nothing),
        Err(_) => Ok(Found::Late),
        found => found,
    }
}

/// Fails as a statement does that the database ended for the time it took.
fn in_time(until: Instant) -> Result<(), Error> {
    match Instant::now() < until {
        true => Ok(()),
        false => Err(Error::Database),
    }
}

async fn read(
    handler: &Handler<'_>,
    connection: &str,
    linked: &HashSet<&str>,
    newest: &[Snapshot],
    until: Instant,
) -> Result<Found, Error> {
    let imported = imported(handler, connection, until).await?;
    in_time(until)?;
    let changes = sent(handler, connection).await?;
    in_time(until)?;
    let found = in_place(handler, connection).await?;
    let changes = match (changes, &found) {
        (Some(changes), Some(found)) => Some(settled(changes, found)),
        (changes, _) => changes,
    };
    let in_place: Option<Vec<Change>> =
        found.map(|found| found.into_iter().map(|found| found.shown).collect());
    let applied = match (imported, &changes, &in_place) {
        (Some(mut applied), Some(changes), Some(in_place)) => {
            // One that was found in place has the identity it had then.
            let sent = changes.iter().chain(in_place);
            let sent: HashMap<&str, &str> = sent
                .map(|c| (c.listing.as_str(), c.identity.as_str()))
                .collect();
            applied.retain(|(listing, _)| !sent.contains_key(listing.as_str()));
            applied.extend(sent.into_iter().map(|(id, at)| (id.into(), at.into())));
            Some(applied)
        }
        _ => None,
    };
    let given = applied
        .iter()
        .flatten()
        .map(|(_, identity)| identity.as_str());
    let keys = keys(linked.iter().copied().chain(given));
    let mut exports = Vec::with_capacity(2);
    for snapshot in newest.iter().take(2) {
        in_time(until)?;
        match export(handler, connection, snapshot, &keys).await? {
            Some((rows, total)) => exports.push((rows, total, snapshot.captured)),
            None => return Ok(Found::Nothing),
        }
    }
    let mut exports = exports.into_iter();
    let Some((rows, total, captured)) = exports.next() else {
        return Ok(Found::Nothing);
    };
    let (Some(applied), Some(changes), Some(in_place)) = (applied, changes, in_place) else {
        return Ok(Found::Unapplied);
    };
    Ok(Found::Whole(Evidence {
        captured,
        rows,
        total,
        applied,
        changes,
        in_place,
        previous: exports.next().map(|(rows, _, captured)| (rows, captured)),
    }))
}

/// `managedExternalKeys`: the keys an export can have the rows of these listings
/// under. A SKU is stored bare or as `product:<sku>`, and a sale of one that has
/// both cannot be told apart.
fn keys<'i>(identities: impl Iterator<Item = &'i str>) -> Vec<String> {
    let mut keys = BTreeSet::new();
    for identity in identities {
        let Some((key, _)) = parse(identity).filter(|(key, _)| !key.is_empty()) else {
            continue;
        };
        let sku = key.strip_prefix("product:").unwrap_or(key);
        keys.insert(sku.to_owned());
        keys.insert(format!("product:{sku}"));
    }
    keys.into_iter().collect()
}

/// `readSnapshotRowsById`: an export's rows with these keys, and how many it has
/// altogether. None when it is no longer the whole export the run began with.
async fn export(
    handler: &Handler<'_>,
    connection: &str,
    snapshot: &Snapshot,
    keys: &[String],
) -> Result<Option<(Vec<Row>, i64)>, Error> {
    let found = rows(handler, EXPORT, &[&snapshot.id]).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let captured: DateTime<Utc> = get(row, 3)?;
    let total = i64::from(get::<i32>(row, 4)?);
    let same = get::<&str>(row, 0)? == connection
        && get::<&str>(row, 1)? == "live"
        && get::<i64>(row, 2)? == snapshot.generation
        && captured.timestamp_millis() == snapshot.captured
        && get::<i64>(row, 5)? == total;
    if !same {
        return Ok(None);
    }
    let exported = rows(handler, EXPORTED, &[&snapshot.id, &keys]).await?;
    let read = |row| {
        let quantity: i32 = get(row, 2)?;
        Ok(Row::new(
            get(row, 0)?,
            get(row, 1)?,
            i64::from(quantity),
            get(row, 3)?,
        ))
    };
    let exported: Vec<Row> = exported.iter().map(read).collect::<Result<_, Error>>()?;
    Ok(Some((exported, total)))
}

/// `readAppliedListingMembership`: each listing a file the seller imported put on
/// the channel, with the identity the newest one gave it. None when there are too
/// many, or when a run does not have the members it was recorded with.
async fn imported(
    handler: &Handler<'_>,
    connection: &str,
    until: Instant,
) -> Result<Option<Vec<(String, String)>>, Error> {
    let newest = rows(handler, IMPORTED, &[&connection, &(CEILING + 1)]).await?;
    let mut listings: HashSet<&str> = HashSet::with_capacity(newest.len());
    // Each run, with the listings whose newest it is and what it calls them.
    let mut runs: HashMap<String, HashMap<String, Named>> = HashMap::new();
    for row in &newest {
        let (listing, run): (&str, &str) = (get(row, 0)?, get(row, 1)?);
        if !listings.insert(listing) {
            return Ok(None);
        }
        let run = runs.entry(run.to_owned()).or_default();
        run.insert(listing.to_owned(), Named::Nowhere);
    }
    if newest.len() as i64 > CEILING {
        return Ok(None);
    }
    let ids: Vec<&str> = runs.keys().map(String::as_str).collect();
    let found = rows(handler, RUNS, &[&connection, &ids]).await?;
    let sizes = found.iter().map(|row| get::<i32>(row, 1).map(i64::from));
    let members: i64 = sizes.sum::<Result<_, _>>()?;
    if found.len() != runs.len() || members > CEILING {
        return Ok(None);
    }
    // A member that cannot be read is refused before any run is found wanting.
    let mut whole = true;
    for row in &found {
        let named = runs.get_mut(get::<&str>(row, 0)?).ok_or(Error::State)?;
        whole &= members_of(handler, row, named, until).await?;
    }
    let mut applied = Vec::with_capacity(newest.len());
    for (listing, named) in runs.into_values().flatten() {
        match named {
            Named::As(identity) => applied.push((listing, identity)),
            _ => whole = false,
        }
    }
    Ok(whole.then_some(applied))
}

/// What a run calls a listing.
enum Named {
    Nowhere,
    As(String),
    /// More than one thing, or it was refused.
    Unclear,
}

/// Reads the members of the run in `row` and names its listings. False is a run
/// that does not have the members it was recorded with.
async fn members_of(
    handler: &Handler<'_>,
    row: &tokio_postgres::Row,
    named: &mut HashMap<String, Named>,
    until: Instant,
) -> Result<bool, Error> {
    let (run, count): (&str, i32) = (get(row, 0)?, get(row, 1)?);
    let (recorded, reservation): (&str, &str) = (get(row, 2)?, get(row, 3)?);
    let (mut digest, mut reserved) = (MemberDigest::default(), true);
    let mut after: i32 = -1;
    loop {
        in_time(until)?;
        let page = rows(handler, READ_MEMBERS_SQL, &[&run, &after, &MEMBERS_READ]).await?;
        for row in &page {
            let member: Value = get(row, 0)?;
            if !member_reads(&member) {
                return Err(Error::Handler);
            }
            let text = |key: &str| member[key].as_str();
            let refused = text("memberKind") == Some("refused");
            reserved &= text("reservationId") == Some(reservation);
            let listing = text("channelListingId").ok_or(Error::State)?;
            if let Some(named) = named.get_mut(listing) {
                let key = text("externalKey").filter(|_| !refused);
                *named = match (&named, key) {
                    (Named::Nowhere, Some(key)) => Named::As(external(key, text("conditionText"))),
                    _ => Named::Unclear,
                };
            }
            after = member["ordinal"].as_i64().unwrap_or_default() as i32;
            digest.push(&member);
        }
        if (page.len() as i64) < MEMBERS_READ {
            break;
        }
    }
    let (members, digest) = digest.finish();
    Ok(members as i64 == i64::from(count) && digest == recorded && reserved)
}

/// `readExtensionLiveChanges`: the listings whose newest change on the channel the
/// seller's extension made, oldest first. None when there are too many, or when a
/// run changed one twice.
async fn sent(handler: &Handler<'_>, connection: &str) -> Result<Option<Vec<Change>>, Error> {
    let found = rows(handler, SENT, &[&connection, &(CEILING + 1)]).await?;
    let mut changes = Vec::with_capacity(found.len());
    for row in &found {
        if get::<i64>(row, 6)? != 1 {
            return Ok(None);
        }
        let proven: Option<DateTime<Utc>> = get(row, 5)?;
        changes.push(Change {
            listing: get(row, 0)?,
            identity: external(get(row, 1)?, get(row, 2)?),
            proven: proven.map(|proven| proven.timestamp_millis()),
            price: get(row, 4)?,
            quantity: i64::from(get::<i32>(row, 3)?),
        });
    }
    Ok((found.len() as i64 <= CEILING).then_some(changes))
}

/// `readListingsInPlace`: the listings an export showed just as Chase Sets wanted
/// them, and nothing was put on the channel for since. None when there are too many.
async fn in_place(handler: &Handler<'_>, connection: &str) -> Result<Option<Vec<InPlace>>, Error> {
    let skew = CLOCK_SKEW_MS as f64 / 1_000.0;
    let found = rows(handler, IN_PLACE, &[&connection, &(CEILING + 1), &skew]).await?;
    let mut listings = Vec::with_capacity(found.len());
    for row in &found {
        let (at, written): (DateTime<Utc>, Option<DateTime<Utc>>) = (get(row, 2)?, get(row, 5)?);
        let price = get::<Option<&str>>(row, 3)?.unwrap_or("0");
        listings.push(InPlace {
            shown: Change {
                listing: get(row, 0)?,
                identity: get(row, 1)?,
                proven: Some(at.timestamp_millis()),
                price: price.parse().map_err(|_| Error::State)?,
                quantity: i64::from(get::<i32>(row, 4)?),
            },
            written: written.map(|written| written.timestamp_millis()),
        });
    }
    Ok((found.len() as i64 <= CEILING).then_some(listings))
}

/// `readRecordedTcgplayerSaleFacts`: how many of each SKU were sold after `from`
/// and until `to`, both in milliseconds, of the orders the seller's extension
/// sent. None when that cannot be told of `most` lines.
pub(super) async fn sold(
    steps: &mut Steps<'_>,
    connection: &Connection,
    (from, to): (i64, i64),
    most: i64,
) -> Result<Option<HashMap<String, i64>>, Error> {
    if from >= to {
        return Ok(None);
    }
    let sold = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            recorded(handler, connection, (from, to), most).await
        })
        .await;
    match sold {
        Err(error) if ![Error::Lease, Error::Drain].contains(&error) => Ok(None),
        sold => sold,
    }
}

async fn recorded(
    handler: &Handler<'_>,
    connection: &Connection,
    (from, to): (i64, i64),
    most: i64,
) -> Result<Option<HashMap<String, i64>>, Error> {
    let Connection { id, account, .. } = connection;
    let since = DateTime::from_timestamp_millis(from - RECEIPT_SKEW_MS).ok_or(Error::State)?;
    let orders = rows(handler, ORDERS, &[id, &since, &(most + 1)]).await?;
    if orders.len() as i64 > most {
        return Ok(None);
    }
    // Each sale by its fingerprint: what its line said, its SKU and how many.
    let mut sales: HashMap<String, (String, String, i64)> = HashMap::new();
    let mut lines = 0;
    for row in &orders {
        let stored: Option<Value> = get(row, 0)?;
        let Some(record) = stored.as_ref().and_then(Record::read) else {
            if get::<Option<&str>>(row, 2)?.is_some() {
                return Ok(None);
            }
            continue;
        };
        let Record::Order(order) = record else {
            continue;
        };
        if order.sold <= from || order.sold > to {
            continue;
        }
        lines += order.lines.len() as i64;
        if ["expired", "invalid"].contains(&get(row, 1)?) || lines > most {
            return Ok(None);
        }
        let at = DateTime::from_timestamp_millis(order.sold).ok_or(Error::State)?;
        let at = iso(at)?;
        for line in &order.lines {
            let Some(sale) = Sale::of(account, id, &order, &at, *line) else {
                continue;
            };
            let said = (sale.facts, sale.sku.to_owned(), line.quantity);
            let known = sales
                .entry(sale.fingerprint)
                .or_insert_with(|| said.clone());
            if known.0 != said.0 {
                return Ok(None);
            }
        }
    }
    let keys: Vec<&str> = sales.keys().map(String::as_str).collect();
    let mut sold: HashMap<String, i64> = HashMap::new();
    for row in &rows(handler, RECORDED, &[id, &keys, &(most + 1)]).await? {
        let (facts, sku, quantity) = sales.get(get::<&str>(row, 0)?).ok_or(Error::State)?;
        if get::<&str>(row, 1)? != facts {
            return Ok(None);
        }
        let of = sold.entry(sku.clone()).or_default();
        *of += quantity;
        if *of > SAFE_INTEGER {
            return Ok(None);
        }
    }
    Ok(Some(sold))
}
