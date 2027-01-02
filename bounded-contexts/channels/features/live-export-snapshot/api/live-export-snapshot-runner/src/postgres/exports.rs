//! The first step, `consumeDueConnections`: what each connection's newest export
//! lists goes to Inventory, and every new export is stored.
use super::{CHANNELS, Pass, TELLING, WORKING, execute, get, limits, number, rows};
use crate::{
    checkpoint::Checkpoint,
    snapshot::{self, Limits, Snapshot},
};
use chase_sets_channels_observation_retry_runner::{
    page::{self, Cursor},
    postgres::{Place, read_places, stopped},
};
use chase_sets_inventory_channel_sku_read_port::postgres::note;
use chase_sets_inventory_live_export_checker::{
    Export,
    postgres::{Outcome, check},
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::now,
    steps::{Fault, Steps},
};
use serde_json::value::RawValue;
use std::{cell::RefCell, collections::HashSet, time::Duration};
use tokio_postgres::{
    Row,
    types::{Json, ToSql},
};

/// The inbound kind of an export.
const EXPORT: &str = "export";
const LIVE: &str = "live";

// The statements keep the incumbent's text; the tests compare them with it.
pub(crate) const UNNOTED: &str = "SELECT connection.connection_id,connection.account_id,newest.provider_event_id,newest.admitted_sequence::text
      FROM channel_connections AS connection
      JOIN channel_connector_pairings AS pairing ON pairing.connection_id=connection.connection_id
        AND pairing.state='paired' AND pairing.sku_reads_granted
      JOIN LATERAL (SELECT event.provider_event_id,event.admitted_sequence FROM channel_connector_inbound_events AS event
        WHERE event.connection_id=connection.connection_id AND event.event_kind='export'
        ORDER BY event.admitted_sequence DESC LIMIT 1) AS newest ON true
      LEFT JOIN channel_live_export_consumer AS consumer ON consumer.connection_id=connection.connection_id
      WHERE connection.provider_key='tcgplayer' AND connection.status='active'
        AND newest.admitted_sequence > COALESCE(consumer.links_noted_sequence,0)
      ORDER BY consumer.links_tried_at NULLS FIRST,newest.admitted_sequence,connection.connection_id LIMIT 20";
/// A connection's turn at its links, and below at its exports. Each is kept before
/// it begins, so one that fails comes after the others in a later pass.
pub(crate) const TRIED: &str = "INSERT INTO channel_live_export_consumer (connection_id,links_tried_at) VALUES ($1,clock_timestamp())
          ON CONFLICT (connection_id) DO UPDATE SET links_tried_at=EXCLUDED.links_tried_at";
pub(crate) const PAYLOAD: &str =
    "SELECT payload FROM channel_connector_inbound_payloads WHERE provider_event_id=$1";
pub(crate) const NOTED: &str = "INSERT INTO channel_live_export_consumer (connection_id,links_noted_sequence) VALUES ($1,$2::bigint)
          ON CONFLICT (connection_id) DO UPDATE SET links_noted_sequence=
            GREATEST(channel_live_export_consumer.links_noted_sequence,EXCLUDED.links_noted_sequence)";
pub(crate) const UNREAD: &str = "SELECT connection.connection_id
        FROM channel_connections AS connection LEFT JOIN channel_live_export_consumer AS consumer USING (connection_id)
        WHERE connection.provider_key='tcgplayer'
          AND EXISTS (SELECT 1 FROM channel_connector_inbound_events AS event
            WHERE event.connection_id=connection.connection_id AND event.event_kind='export'
              AND event.admitted_sequence > COALESCE((consumer.cursor::jsonb->>'completedHorizon')::bigint,0))
        ORDER BY consumer.last_scanned_at NULLS FIRST,connection.connection_id LIMIT 20";
pub(crate) const SCANNED: &str = "INSERT INTO channel_live_export_consumer (connection_id,last_scanned_at) VALUES ($1,clock_timestamp())
            ON CONFLICT (connection_id) DO UPDATE SET last_scanned_at=EXCLUDED.last_scanned_at";
pub(crate) const ACCOUNT: &str = "SELECT account_id FROM channel_connections WHERE connection_id=$1 AND provider_key='tcgplayer'";
pub(crate) const CURSOR: &str =
    "SELECT cursor FROM channel_live_export_consumer WHERE connection_id=$1";
pub(crate) const CLAIM: &str = "INSERT INTO channel_live_export_consumer (connection_id,owner,lease_until,revision)
      VALUES ($1,$2,clock_timestamp()+interval '2 minutes',1)
      ON CONFLICT (connection_id) DO UPDATE SET owner=$2,lease_until=clock_timestamp()+interval '2 minutes',
        revision=channel_live_export_consumer.revision+1
      WHERE (channel_live_export_consumer.lease_until IS NULL OR channel_live_export_consumer.lease_until<clock_timestamp())
        AND channel_live_export_consumer.cursor IS NOT DISTINCT FROM $3
      RETURNING revision::text,cursor";
pub(crate) const FENCE: &str =
    "SELECT 1 FROM channel_live_export_consumer WHERE connection_id=$1 AND owner=$2
          AND revision=$3 AND lease_until>clock_timestamp() FOR UPDATE";
pub(crate) const RELEASE: &str =
    "UPDATE channel_live_export_consumer SET owner=NULL,lease_until=NULL
        WHERE connection_id=$1 AND owner=$2 AND revision=$3";
pub(crate) const MOVE: &str =
    "UPDATE channel_live_export_consumer SET cursor=$4,last_scanned_at=clock_timestamp()
          WHERE connection_id=$1 AND owner=$2 AND revision=$3";
/// Which of these snapshots an earlier pass stored.
const KEPT: &str =
    "SELECT snapshot_id FROM channel_inventory_snapshots WHERE snapshot_id=ANY($1::text[])";
// `persistTcgplayerExportSnapshot`.
pub(crate) const DISCONNECTED: &str = "SELECT 1 FROM event_store_events WHERE stream_id=$1 AND event_type='channels.connection.disconnected' LIMIT 1";
pub(crate) const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
pub(crate) const STORED: &str = "SELECT 1 FROM channel_inventory_snapshots WHERE snapshot_id=$1";
pub(crate) const GENERATION: &str = "SELECT coalesce(max(snapshot_generation),0)+1 AS next_generation FROM channel_inventory_snapshots WHERE connection_id=$1 AND surface=$2";
pub(crate) const SNAPSHOT: &str = "INSERT INTO channel_inventory_snapshots
     (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,ingested_at,captured_at,captured_at_source,custom_listings)
     VALUES ($1,$2,$3,'tcgplayer',$4,$5,'unverified',$6::text::timestamptz,$7::text::timestamptz,$8,$9::text::jsonb)";
pub(crate) const ROWS: &str = "INSERT INTO channel_inventory_snapshot_rows
     (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
      pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,captured_at,captured_at_source)
     SELECT $1,$2,$3,'tcgplayer',$4,row.external_key,row.condition_text,row.total_quantity,
            row.pending_quantity_delta,row.price_amount_text,row.price_amount_minor,'USD',row.reference_columns,
            row.row_number,$6::text::timestamptz,$7::text::timestamptz,$8
     FROM jsonb_to_recordset($5::text::jsonb) AS row(
       external_key text,condition_text text,total_quantity integer,pending_quantity_delta integer,
       price_amount_text text,price_amount_minor bigint,reference_columns jsonb,row_number integer
     )";
pub(crate) const STREAM: &str = "SELECT 1 FROM event_store_streams WHERE stream_id=$1 FOR SHARE";

/// The newest export of a connection whose connector can read SKUs.
struct Newest {
    connection: String,
    account: String,
    event: String,
    sequence: i64,
}

/// `openListedSkuLinks`.
pub(super) async fn note_listed(pass: &mut Pass<'_, '_>) -> Result<(), Error> {
    let due = async |handler: &mut Handler<'_>| {
        let due = rows(handler, UNNOTED, &[]).await?;
        let newest = due.iter().map(|row| {
            Ok(Newest {
                connection: get(row, 0)?,
                account: get(row, 1)?,
                event: get(row, 2)?,
                sequence: number(row, 3)?,
            })
        });
        newest.collect()
    };
    pass.step("sku-links", due, |newest| &newest.connection, note_newest)
        .await
}

/// Gives Inventory the SKUs one export lists. One that stops before its sequence
/// is kept is given again, which changes nothing.
async fn note_newest(
    steps: &mut Steps<'_>,
    newest: &Newest,
    _until: Duration,
) -> Result<u64, Fault> {
    turn(steps, TRIED, &newest.connection).await?;
    let (payload, limits) = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let payload = payload(handler, &newest.event).await?;
            Ok((payload, limits(handler).await?))
        })
        .await?;
    // An expired or refused export lists nothing; the next one lists every SKU again.
    let text = payload.as_ref().map(text).transpose()?;
    let snapshot = text.and_then(|text| Snapshot::read(text, limits));
    let listed = snapshot.map_or_else(Vec::new, |snapshot| snapshot.listed());
    drop(payload);
    let Newest {
        connection,
        account,
        sequence,
        ..
    } = newest;
    if !listed.is_empty() {
        note(steps, account, connection, *sequence, &listed, TELLING).await?;
    }
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            execute(handler, NOTED, &[connection, sequence]).await
        })
        .await?;
    Ok(0)
}

/// Keeps that a connection has its turn now, whatever comes of it.
async fn turn(steps: &mut Steps<'_>, begun: &'static str, connection: &str) -> Result<(), Error> {
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            execute(handler, begun, &[&connection]).await.map(drop)
        })
        .await
}

/// A connection with an export it has not read.
struct Unread(String);

/// `consumeDueConnections`.
pub(super) async fn keep_exports(pass: &mut Pass<'_, '_>) -> Result<(), Error> {
    let due = async |handler: &mut Handler<'_>| {
        let due = rows(handler, UNREAD, &[]).await?;
        due.iter().map(|row| get(row, 0).map(Unread)).collect()
    };
    let unchecked = RefCell::new(Vec::new());
    let run = async |steps: &mut Steps<'_>, unread: &Unread, until: Duration| {
        let kept = consume(steps, unread, until).await?;
        if let Some(why) = kept.unchecked {
            unchecked.borrow_mut().push((unread.0.clone(), why));
        }
        Ok(kept.stored)
    };
    pass.step("snapshots", due, |unread| &unread.0, run).await?;
    for (connection, why) in unchecked.into_inner() {
        pass.fail(format!("snapshots.{connection}"), Fault::Failed(why.into()))?;
    }
    Ok(())
}

/// What came of a connection's turn.
#[derive(Default)]
struct Kept {
    /// How many of its exports are new here.
    stored: u64,
    /// Why Inventory has no check of the newest queued.
    unchecked: Option<&'static str>,
}

/// `consumeConnection`.
async fn consume(
    steps: &mut Steps<'_>,
    Unread(connection): &Unread,
    until: Duration,
) -> Result<Kept, Fault> {
    turn(steps, SCANNED, connection).await?;
    let sweep = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            Sweep::next(handler, connection).await
        })
        .await?;
    let Some(sweep) = sweep else {
        return Ok(Kept::default());
    };
    let claim = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            Claim::take(handler, connection, &sweep).await
        })
        .await?;
    let Some(claim) = claim else {
        return Ok(Kept::default());
    };
    let kept = claim.keep(steps, &sweep, until).await;
    if !matches!(kept, Err(Fault::Ends(Error::Drain))) {
        steps
            .settle(CHANNELS, async |handler: &mut Handler<'_>| {
                claim.release(handler).await
            })
            .await?;
    }
    kept
}

/// What a connection's connector sent since its exports were read last.
struct Sweep {
    account: String,
    /// Where they were read to, as it is stored.
    cursor: Option<String>,
    /// Where they are read to after this.
    next: String,
    /// The page's exports, oldest first.
    exports: Vec<Place>,
    /// The snapshots of those that an earlier pass stored before it stopped.
    kept: HashSet<String>,
    limits: Limits,
}

impl Sweep {
    /// None when there is nothing new, or when the page's counts disagree.
    async fn next(handler: &Handler<'_>, connection: &str) -> Result<Option<Self>, Error> {
        let found = rows(handler, ACCOUNT, &[&connection]).await?;
        let Some(account) = found.first() else {
            return Ok(None);
        };
        let found = rows(handler, CURSOR, &[&connection]).await?;
        let cursor: Option<String> = match found.first() {
            Some(row) => get(row, 0)?,
            None => None,
        };
        let checkpoint = Checkpoint::read(cursor.as_deref()).ok_or(Error::Handler)?;
        page::opaque(connection).map_err(stopped)?;
        let after = checkpoint.after.as_deref();
        let after = after
            .map(|after| Cursor::decode(after, connection, EXPORT))
            .transpose()
            .map_err(stopped)?;
        let Some(page) = read_places(handler, connection, EXPORT, after.as_ref()).await? else {
            return Ok(None);
        };
        if after.is_none() && page.horizon == checkpoint.horizon {
            return Ok(None);
        }
        let after = page.next.map(|next| next.encode(connection, EXPORT));
        let next = Checkpoint {
            horizon: match after {
                Some(_) => checkpoint.horizon,
                None => page.horizon,
            },
            after,
        };
        let mut exports = page.events;
        exports.retain(|export| export.sequence > checkpoint.horizon);
        let ids = exports.iter().map(|export| snapshot::id(&export.id));
        let kept = rows(handler, KEPT, &[&ids.collect::<Vec<_>>()]).await?;
        Ok(Some(Self {
            account: get(account, 0)?,
            next: next.write(),
            exports,
            kept: kept
                .iter()
                .map(|row| get(row, 0))
                .collect::<Result<_, _>>()?,
            limits: limits(handler).await?,
            cursor,
        }))
    }
}

/// A connection whose exports this pass reads, which no other may meanwhile. It
/// outlives the pass, and lapses by itself after one that stopped.
struct Claim<'a> {
    connection: &'a str,
    owner: String,
    revision: i64,
}

impl<'a> Claim<'a> {
    /// None while another pass holds it, or once one moved its cursor.
    async fn take(
        handler: &Handler<'_>,
        connection: &'a str,
        sweep: &Sweep,
    ) -> Result<Option<Self>, Error> {
        let owner = handler.mint("lxs").await?;
        let claimed = rows(handler, CLAIM, &[&connection, &owner, &sweep.cursor]).await?;
        let Some(row) = claimed.first() else {
            return Ok(None);
        };
        let claim = Self {
            connection,
            owner,
            revision: number(row, 0)?,
        };
        if get::<Option<String>>(row, 1)? != sweep.cursor {
            claim.release(handler).await?;
            return Ok(None);
        }
        Ok(Some(claim))
    }

    async fn release(&self, handler: &Handler<'_>) -> Result<(), Error> {
        let values: [&(dyn ToSql + Sync); 3] = [&self.connection, &self.owner, &self.revision];
        execute(handler, RELEASE, &values).await.map(drop)
    }

    /// `fenced`: a transaction in which nobody else can take the claim.
    async fn on<T>(
        &self,
        steps: &mut Steps<'_>,
        work: impl AsyncFnOnce(&Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Fault> {
        let done = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let values: [&(dyn ToSql + Sync); 3] =
                    [&self.connection, &self.owner, &self.revision];
                match rows(handler, FENCE, &values).await?.len() {
                    1 => work(handler).await.map(Some),
                    _ => Ok(None),
                }
            })
            .await?;
        done.ok_or_else(|| Fault::Failed("claim-lost".into()))
    }

    /// Stores the page's exports, has Inventory check the newest and moves the
    /// cursor past them. What stops it before that leaves the cursor, so the next
    /// pass offers the same exports again.
    async fn keep(
        &self,
        steps: &mut Steps<'_>,
        sweep: &Sweep,
        until: Duration,
    ) -> Result<Kept, Fault> {
        let mut kept = Kept::default();
        // It comes to one that it can store, however many it cannot read.
        let mut storing = WORKING;
        // Only one is held at a time, because an export can be large.
        let mut held: Option<(&Place, Row)> = None;
        for export in &sweep.exports {
            let id = snapshot::id(&export.id);
            if sweep.kept.contains(&id) {
                continue;
            }
            if steps.elapsed() >= storing {
                // The rest is read in a later pass, after the other connections'.
                return Ok(kept);
            }
            held = None;
            let Some(payload) = load(steps, export).await? else {
                continue;
            };
            let Some(snapshot) = Snapshot::read(text(&payload)?, sweep.limits) else {
                continue;
            };
            let new = self
                .on(steps, async |handler: &Handler<'_>| {
                    self.store(handler, &id, &snapshot).await
                })
                .await?;
            kept.stored += u64::from(new);
            storing = until;
            held = Some((export, payload));
        }
        // Only the newest matters to Inventory, which would replace an older one at once.
        for export in sweep.exports.iter().rev() {
            if steps.elapsed() >= TELLING {
                // Checking a large one takes longest, so a later pass begins with that.
                return Ok(kept);
            }
            let payload = match held.take().filter(|(held, _)| *held == export) {
                Some((_, payload)) => Some(payload),
                None => load(steps, export).await?,
            };
            let text = payload.as_ref().map(text).transpose()?;
            let Some(snapshot) = text.and_then(|text| Snapshot::read(text, sweep.limits)) else {
                continue;
            };
            let export = Export {
                account: &sweep.account,
                connection: self.connection,
                snapshot: &snapshot::id(&export.id),
                sequence: export.sequence,
                captured_at: &snapshot.captured_at,
                content: &snapshot.file,
                count: snapshot.count(),
                row: &|at| snapshot.listing(at),
            };
            match check(steps, &export, TELLING).await? {
                // A later pass goes on with the same export, unless a newer one came.
                Outcome::Begun => {
                    kept.unchecked = Some("check-unfinished");
                    return Ok(kept);
                }
                // Its marker keeps the reason.
                Outcome::Refused(_) => kept.unchecked = Some("check-refused"),
                Outcome::Queued | Outcome::Superseded => {}
            }
            break;
        }
        self.on(steps, async |handler: &Handler<'_>| {
            let values: [&(dyn ToSql + Sync); 4] =
                [&self.connection, &self.owner, &self.revision, &sweep.next];
            execute(handler, MOVE, &values).await.map(drop)
        })
        .await?;
        Ok(kept)
    }

    /// `persistTcgplayerExportSnapshot` of a Live export: whether it is new. The
    /// lock on its connection's exports gives each its own generation. A connection
    /// that ended keeps none.
    async fn store(
        &self,
        handler: &Handler<'_>,
        id: &str,
        snapshot: &Snapshot<'_>,
    ) -> Result<bool, Error> {
        let stream = format!("channels.connection-{}", self.connection);
        if ended(handler, &stream).await? {
            return Ok(false);
        }
        let lock = format!("tcgplayer-snapshot:{}:{LIVE}", self.connection);
        rows(handler, LOCK, &[&lock]).await?;
        if !rows(handler, STORED, &[&id]).await?.is_empty() {
            return Ok(false);
        }
        let generation = rows(handler, GENERATION, &[&self.connection, &LIVE]).await?;
        let generation: i64 = get(generation.first().ok_or(Error::State)?, 0)?;
        let count = i32::try_from(snapshot.count()).map_err(|_| Error::State)?;
        let ingested = now()?;
        let source = "connector-captured";
        let values: [&(dyn ToSql + Sync); 8] = [
            &id,
            &generation,
            &self.connection,
            &LIVE,
            &count,
            &ingested,
            &snapshot.captured_at,
            &source,
        ];
        let customs = snapshot.customs().map_err(|_| Error::State)?;
        let [
            id,
            generation,
            connection,
            live,
            count,
            ingested,
            captured,
            source,
        ] = values;
        let kept: [&(dyn ToSql + Sync); 9] = [
            id, generation, connection, live, count, ingested, captured, source, &customs,
        ];
        execute(handler, SNAPSHOT, &kept).await?;
        drop(customs);
        for page in snapshot.stored() {
            let page = page.ok_or(Error::State)?;
            let mut values = values;
            values[4] = &page;
            execute(handler, ROWS, &values).await?;
        }
        // Disconnecting takes this lock too. An end since then undoes the insert, so
        // nothing stays behind the deletion that follows an account's closure.
        rows(handler, STREAM, &[&stream]).await?;
        if ended(handler, &stream).await? {
            return Err(Error::Handler);
        }
        Ok(true)
    }
}

/// Whether the seller disconnected the connection whose events these are.
async fn ended(handler: &Handler<'_>, stream: &str) -> Result<bool, Error> {
    Ok(!rows(handler, DISCONNECTED, &[&stream]).await?.is_empty())
}

/// What an export holds, or none once it expired.
async fn load(steps: &mut Steps<'_>, export: &Place) -> Result<Option<Row>, Error> {
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            payload(handler, &export.id).await
        })
        .await
}

/// It stays as the database sent it, because an export can be large.
async fn payload(handler: &Handler<'_>, event: &str) -> Result<Option<Row>, Error> {
    Ok(rows(handler, PAYLOAD, &[&event]).await?.pop())
}

fn text(payload: &Row) -> Result<&str, Error> {
    let Json(payload): Json<&RawValue> = get(payload, 0)?;
    Ok(payload.get())
}
