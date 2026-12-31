use crate::{
    absorption::{
        Absorbed, BACKDATED, Counted, Known, REFUSED, Step, UNIDENTIFIED, UNMAPPED, Whole,
        absorbed, ambiguous, counted,
    },
    history::{Other, READS, Rule},
    policy,
    record::{self, HISTORY_PULL, Order, Record, Summary},
    sale::{self, Outcome, Sale, WHOLE},
};
use chase_sets_channels_observation_retry_runner::{
    page::{self, Cursor},
    postgres::{
        Answer, Event, Scope, read_page, reconcile_attention, sale_target, seller_answer, stopped,
    },
};
use chase_sets_inventory_channel_sale_recorder::{
    Cancellation, Command,
    postgres::{
        Outcome as Recorded, cancel as cancel_in_inventory, record as record_in_inventory,
        stock_count,
    },
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::JobPass,
    sweeps::{Done, Failed},
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Handler,
        append::{Context, Decided, now},
        job::Schedule,
        steps::{Completion, Fault, Steps, run_steps_fenced},
    },
    time,
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    num::NonZeroU32,
    time::{Duration, SystemTime},
};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

const CHANNELS: &str = "channels";
const INVENTORY: &str = "inventory";
/// The databases a pass opens beside Channels' own: Inventory's, and
/// Marketplace's for the outcome of a repricing request that reserved the stock.
pub const FURTHER: &[&str] = &["inventory", "marketplace"];
/// The inbound kind of an order.
const ORDER: &str = "order";
/// The most withdrawals a pass publishes, the incumbent's `limit`.
const WITHDRAWALS: i64 = 100;
/// What a failure to publish them is named by.
const WITHDRAWN: &str = "evidence-withdrawals";
/// No connection or order starts later in a pass than this, and no sale later
/// than the other, so the pass ends by itself. What is left goes on in the next.
pub(crate) const STARTING: Duration = Duration::from_secs(20);
pub(crate) const RECORDING: Duration = Duration::from_secs(40);
/// A connection's turn ends after this many reads that failed, the incumbent's
/// `failuresPerPass`.
pub(crate) const FAILURES: usize = 5;

/// Public so the host's registry reads its schedule.
pub struct TcgplayerOrders;

impl TcgplayerOrders {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels-tcgplayer-orders",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

// The statements keep the incumbent's text; the tests compare them with it.
/// Which of these streams have an event.
const KNOWN: &str =
    "SELECT stream_id FROM event_store_events WHERE stream_id=ANY($1::text[]) AND stream_version=1";
/// `publishSellerMarketEvidenceWithdrawals`.
pub(crate) const WITHDRAW: &str = "DELETE FROM channel_seller_market_evidence_pending_withdrawals
       WHERE subject IN (
         SELECT subject FROM channel_seller_market_evidence_pending_withdrawals
         ORDER BY subject LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING subject::text AS subject, reason";
pub(crate) const DUE: &str = "SELECT connection.connection_id
        FROM channel_connections AS connection LEFT JOIN channel_order_consumer AS consumer USING (connection_id)
        WHERE connection.provider_key='tcgplayer'
        ORDER BY consumer.last_scanned_at NULLS FIRST,connection.connection_id LIMIT 20";
pub(crate) const ACCOUNT: &str = "SELECT account_id FROM channel_connections WHERE connection_id=$1 AND provider_key='tcgplayer'";
pub(crate) const LOOKED_AT: &str = "INSERT INTO channel_order_consumer (connection_id,last_scanned_at) VALUES ($1,clock_timestamp())
      ON CONFLICT (connection_id) DO UPDATE SET last_scanned_at=EXCLUDED.last_scanned_at";
pub(crate) const CURSOR: &str = "SELECT cursor FROM channel_order_consumer WHERE connection_id=$1";
/// Whether anything is unfinished, and how many of the page's events are known.
const WORK: &str = "SELECT EXISTS (SELECT FROM channel_order_observations
         WHERE connection_id=$1 AND state IN ('pending','processing','gap')),
       (SELECT count(*) FROM channel_order_observations
         WHERE connection_id=$1 AND provider_event_id=ANY($2::text[]))";
pub(crate) const CLAIM: &str = "INSERT INTO channel_order_consumer (connection_id,owner,lease_until,revision)
       VALUES ($1,$2,clock_timestamp()+interval '2 minutes',1)
       ON CONFLICT (connection_id) DO UPDATE SET owner=$2,lease_until=clock_timestamp()+interval '2 minutes',
         revision=channel_order_consumer.revision+1
       WHERE channel_order_consumer.lease_until IS NULL OR channel_order_consumer.lease_until<clock_timestamp()
       RETURNING revision::text,cursor";
pub(crate) const FENCE: &str =
    "SELECT 1 FROM channel_order_consumer WHERE connection_id=$1 AND owner=$2
        AND revision=$3 AND lease_until>clock_timestamp() FOR UPDATE";
pub(crate) const RELEASE: &str = "UPDATE channel_order_consumer SET owner=NULL,lease_until=NULL
        WHERE connection_id=$1 AND owner=$2 AND revision=$3";
const KEPT: &str = "SELECT provider_event_id FROM channel_order_observations
       WHERE provider_event_id=ANY($1::text[])";
pub(crate) const CANARY: &str = "SELECT 1 FROM channel_ready_to_ship_canaries
                   WHERE page_claim=$1 AND connection_id=$2 AND $3=ANY(admitted)";
pub(crate) const KEEP: &str = "INSERT INTO channel_order_observations
            (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,gap_reason,received_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7::text::jsonb,$8,$9,$10) ON CONFLICT DO NOTHING";
pub(crate) const MOVE: &str =
    "UPDATE channel_order_consumer SET cursor=$4,last_scanned_at=clock_timestamp()
          WHERE connection_id=$1 AND owner=$2 AND revision=$3";
pub(crate) const PENDING: &str = "SELECT provider_event_id,account_id,record,state,revision::text,received_at,sequence::text,line_outcomes,
          sale_started,sale_targets
        FROM channel_order_observations
        JOIN (SELECT turn_id,failed,row_number() OVER (PARTITION BY failed IS NULL ORDER BY failed,attempted_at,sequence)
              *CASE WHEN failed IS NULL THEN 1 ELSE 5 END AS place
          FROM (SELECT provider_event_id AS turn_id,attempted_at,sequence,
              max(failed_at) FILTER (WHERE state='processing')
                OVER (PARTITION BY COALESCE(order_reference,provider_event_id) ORDER BY sequence) AS failed
            FROM channel_order_observations
            WHERE connection_id=$1 AND state IN ('pending','processing','gap')) AS waiting
          ORDER BY place,failed LIMIT 100) AS turns ON turn_id=provider_event_id
        ORDER BY failed NULLS FIRST,attempted_at,channel_order_observations.sequence";
pub(crate) const BEGIN: &str =
    "UPDATE channel_order_observations SET state='processing',revision=revision+1
            WHERE provider_event_id=$1 AND revision=$2";
pub(crate) const FAILED: &str =
    "UPDATE channel_order_observations SET failed_at=clock_timestamp() WHERE provider_event_id=$1";
pub(crate) const OTHERS: &str = "SELECT pull_id,sequence::text,record,line_outcomes,sale_started FROM channel_order_observations
     WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND provider_event_id<>$4
     ORDER BY (pull_id=$5) DESC NULLS LAST,channel_order_observations.sequence DESC LIMIT $6";
/// `readCancellation`: whether any read of the order says it was cancelled, whether one
/// that does was interpreted before, and each line any of them began recording.
pub(crate) const CANCELLATION: &str = r#"WITH reads AS (
       SELECT record->'cancelled'='true'::jsonb AS cancelled,
         line_outcomes @> '[{"reason":"tcgplayer-order-cancelled"}]' AS told,
         CASE WHEN sale_started<>'[]'::jsonb THEN record->'lines' END AS lines,sale_started
       FROM channel_order_observations WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3
         AND (record->'cancelled'='true'::jsonb OR sale_started<>'[]'::jsonb))
     SELECT COALESCE(bool_or(cancelled),false) AS cancelled,COALESCE(bool_or(told),false) AS told,
       (SELECT COALESCE(jsonb_agg(begun.line),'[]') FROM (
          SELECT DISTINCT ON (identity) line FROM reads,jsonb_array_elements_text(sale_started) AS identity,
            jsonb_array_elements(lines) AS line
          WHERE identity::jsonb=jsonb_build_array(line->'productId',line->'skuId') ORDER BY identity) AS begun) AS started
     FROM reads"#;
/// `readRow` of the sale absorption, of what an order needs.
pub(crate) const CUTOFF: &str =
    "SELECT absorb_from,interval_from,snapshot_captured_at,revision::text
       FROM channel_order_absorption WHERE connection_id=$1";
/// The incumbent's read of one line's recorded sale, for every line at once.
const RECORDED: &str =
    "SELECT sale_key_fingerprint,facts_fingerprint,backdated FROM channel_order_lines
       WHERE connection_id=$1 AND sale_key_fingerprint=ANY($2::text[])";
pub(crate) const STARTED: &str =
    "UPDATE channel_order_observations SET sale_targets=sale_targets||$3::text::jsonb,
            sale_started=CASE WHEN sale_started @> to_jsonb($2::text) THEN sale_started
              ELSE sale_started||to_jsonb($2::text) END
          WHERE provider_event_id=$1";
pub(crate) const REMEMBER: &str = "INSERT INTO channel_order_lines (connection_id,sale_key_fingerprint,facts_fingerprint,committed_sale,backdated)
        VALUES ($1,$2,$3,$4::text::jsonb,$5) ON CONFLICT DO NOTHING";
/// `rememberRecordedSale`.
pub(crate) const RECEIPT: &str =
    "INSERT INTO channel_recorded_sale_receipts (connection_id,sale_key_fingerprint,recorded_at)
     VALUES ($1,$2,$3) ON CONFLICT DO NOTHING";
pub(crate) const SETTLE: &str =
    "UPDATE channel_order_observations SET state=$2,line_outcomes=$3::text::jsonb,
            attempted_at=$4,revision=revision+1 WHERE provider_event_id=$1 AND revision=$5";
pub(crate) const COMPLETE: &str =
    "SELECT 1 FROM channel_order_pulls WHERE connection_id=$1 AND pull_id=$2 AND state='complete'";
pub(crate) const SUMMARIES: &str = "SELECT record FROM channel_order_observations WHERE connection_id=$1 AND pull_id=$2 AND record->>'kind'='summary' ORDER BY sequence LIMIT 2";
pub(crate) const TOTALS: &str = "SELECT count(*)::text AS orders,count(DISTINCT order_reference)::text AS unique_orders,
      COALESCE(sum(jsonb_array_length(record->'lines')),0)::text AS lines,
      COALESCE(sum((SELECT count(*) FROM jsonb_array_elements(line_outcomes) AS line WHERE line->>'state'='sale' AND line->>'identity'<>'order')),0)::text AS sales,
      COALESCE(sum((SELECT count(*) FROM jsonb_array_elements(line_outcomes) AS line WHERE line->>'state'='gap')),0)::text AS gaps,
      COALESCE(bool_or(state<>'completed'),false) AS pending
     FROM channel_order_observations WHERE connection_id=$1 AND pull_id=$2 AND record->>'kind'='order'";
pub(crate) const PULL: &str = "INSERT INTO channel_order_pulls (connection_id,pull_id,state,gap_reason,order_count,line_count,sale_count,gap_count)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (connection_id,pull_id) DO UPDATE SET state=$3,gap_reason=$4,
      order_count=$5,line_count=$6,sale_count=$7,gap_count=$8,revision=channel_order_pulls.revision+1
    WHERE (channel_order_pulls.state,channel_order_pulls.gap_reason,channel_order_pulls.order_count,
      channel_order_pulls.line_count,channel_order_pulls.sale_count,channel_order_pulls.gap_count)
      IS DISTINCT FROM ($3::text,$4::text,$5::int,$6::int,$7::int,$8::int)";

/// One leased pass of the job.
///
/// Of the pass it returns, `due` counts the connections listed, `ran` those whose
/// turn went without a failure and `acted` the orders and pull summaries it
/// interpreted with the withdrawals it published. `failed` names what did not.
pub async fn run_tcgplayer_orders(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| {
        // Neither half keeps the other from its turn.
        let published = match publish_withdrawals(steps).await {
            Err(error @ (Error::Drain | Error::Lease)) => return Err(error),
            published => published,
        };
        let connections: Vec<String> = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let due = rows(handler, DUE, &[]).await?;
                due.iter().map(|row| get(row, 0)).collect()
            })
            .await?;
        let (mut ran, mut acted, mut failed) = (0, 0, Vec::new());
        for connection in &connections {
            if steps.elapsed() >= STARTING {
                break;
            }
            let before = failed.len();
            match interpret_connection(steps, connection, &mut failed).await {
                Ok(interpreted) => acted += interpreted,
                Err(error) => failed.push(failure(steps, connection.clone(), error)?),
            }
            ran += u64::from(failed.len() == before);
        }
        match published {
            Ok(published) => acted += published,
            Err(error) => failed.push(failure(steps, WITHDRAWN.into(), error)?),
        }
        if !failed.is_empty() {
            // The incumbent goes on after a failure too, and throws the first at the end.
            steps.complete_as(Completion::Skip);
        }
        let due = connections.len() as u64;
        Ok(Done {
            failed,
            ..JobPass::Ran { due, ran, acted }.into()
        })
    };
    run_steps_fenced(
        &TcgplayerOrders::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        work,
    )
    .await
}

/// A failure that ends its item alone. One that ends the pass is an error again.
/// A claim that another pass took over ends the connection's turn, not the job's.
fn failure(steps: &Steps<'_>, item: String, error: Error) -> Result<Failed, Error> {
    let code = match error {
        Error::Lease if steps.active() => "claim-lost".into(),
        error => match Fault::from(error) {
            Fault::Ends(error) => return Err(error),
            Fault::Failed(code) => code,
        },
    };
    Ok(Failed {
        item,
        code: Some(code),
    })
}

/// `publishEvidenceWithdrawals`: each names a pseudonym, never its seller.
async fn publish_withdrawals(steps: &mut Steps<'_>) -> Result<u64, Error> {
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let at = now()?;
            let pending = rows(handler, WITHDRAW, &[&WITHDRAWALS]).await?;
            let pending = pending.iter().map(|row| Ok((get(row, 0)?, get(row, 1)?)));
            let mut pending = pending.collect::<Result<Vec<(String, String)>, Error>>()?;
            pending.sort_unstable();
            let context = acting("acc_channels_system");
            let stream =
                |subject: &str| format!("channels.seller-market-evidence-withdrawn-{subject}");
            // A subject is withdrawn once. Queued again, it only leaves the queue.
            let streams: Vec<_> = pending.iter().map(|(subject, _)| stream(subject)).collect();
            let known = rows(handler, KNOWN, &[&streams]).await?;
            let known = known.iter().map(|row| get(row, 0));
            let known = known.collect::<Result<HashSet<String>, _>>()?;
            for (subject, reason) in &pending {
                let stream = stream(subject);
                if known.contains(&stream) {
                    continue;
                }
                let withdrawn = Decided {
                    kind: "channels.seller-market-evidence.withdrawn",
                    payload: json!({ "subject": subject, "reason": reason, "withdrawnAt": at }),
                };
                handler.append(&context, &stream, 0, &[withdrawn]).await?;
            }
            Ok(pending.len() as u64)
        })
        .await
}

/// `accountScopedWorkerContext`.
fn acting(account: &str) -> Context {
    Context {
        audit: Audit {
            tenant_id: "tnt_channels_worker".into(),
            performed_by_user_id: "usr_channels_worker".into(),
            for_account_id: account.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

/// `interpretConnection`: how many orders and pull summaries it interpreted. One
/// that failed is named in `failed`.
async fn interpret_connection(
    steps: &mut Steps<'_>,
    connection: &str,
    failed: &mut Vec<Failed>,
) -> Result<u64, Error> {
    // It has had its turn even when it fails, so the others come before it.
    let account = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let found = rows(handler, ACCOUNT, &[&connection]).await?;
            let account: Option<String> = found.first().map(|row| get(row, 0)).transpose()?;
            if account.is_some() {
                execute(handler, LOOKED_AT, &[&connection]).await?;
            }
            Ok(account)
        })
        .await?;
    let Some(account) = account else {
        return Ok(0);
    };
    let page = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            Page::next(handler, connection).await
        })
        .await?;
    let Some(page) = page else {
        return Ok(0);
    };
    let claim = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            Claim::take(handler, &account, connection, &page).await
        })
        .await?;
    let Some(claim) = claim else {
        return Ok(0);
    };
    let interpreted = interpret_pending(steps, &claim, failed).await;
    if interpreted != Err(Error::Drain) {
        steps
            .settle(CHANNELS, async |handler: &mut Handler<'_>| {
                claim.release(handler).await
            })
            .await?;
    }
    interpreted
}

/// What a connection's connector sent next.
struct Page {
    /// Where the sweep over its orders was.
    cursor: Option<String>,
    events: Vec<Event>,
    next: Option<String>,
}

impl Page {
    /// None when there is nothing to do, or when the page's counts disagree.
    async fn next(handler: &Handler<'_>, connection: &str) -> Result<Option<Self>, Error> {
        let stored = rows(handler, CURSOR, &[&connection]).await?;
        let cursor: Option<String> = match stored.first() {
            Some(row) => get(row, 0)?,
            None => None,
        };
        page::opaque(connection).map_err(stopped)?;
        let after = cursor
            .as_deref()
            .map(|text| Cursor::decode(text, connection, ORDER))
            .transpose()
            .map_err(stopped)?;
        let Some((events, next)) = read_page(handler, connection, ORDER, after.as_ref()).await?
        else {
            return Ok(None);
        };
        let next = next.map(|next| next.encode(connection, ORDER));
        let ids: Vec<&str> = events.iter().map(|event| event.id.as_str()).collect();
        let work = rows(handler, WORK, &[&connection, &ids]).await?;
        let work = work.first().ok_or(Error::State)?;
        let (unfinished, known): (bool, i64) = (get(work, 0)?, get(work, 1)?);
        let idle = !unfinished && known == events.len() as i64 && next == cursor;
        Ok((!idle).then_some(Self {
            cursor,
            events,
            next,
        }))
    }
}

/// A connection this pass interprets the orders of, which no other may
/// meanwhile. It outlives the pass, and lapses by itself after one that stopped.
struct Claim<'a> {
    account: &'a str,
    connection: &'a str,
    owner: String,
    revision: i64,
}

impl<'a> Claim<'a> {
    /// Claims the connection and keeps the page's orders. None while another
    /// pass holds it, or once one moved its cursor.
    async fn take(
        handler: &Handler<'_>,
        account: &'a str,
        connection: &'a str,
        page: &Page,
    ) -> Result<Option<Self>, Error> {
        let owner = handler.mint("tco").await?;
        let claimed = rows(handler, CLAIM, &[&connection, &owner]).await?;
        let Some(row) = claimed.first() else {
            return Ok(None);
        };
        let claim = Self {
            account,
            connection,
            owner,
            revision: number(row, 0)?,
        };
        if get::<Option<String>>(row, 1)? != page.cursor {
            claim.release(handler).await?;
            return Ok(None);
        }
        claim.keep(handler, page).await?;
        Ok(Some(claim))
    }

    async fn release(&self, handler: &Handler<'_>) -> Result<(), Error> {
        let values: [&(dyn ToSql + Sync); 3] = [&self.connection, &self.owner, &self.revision];
        execute(handler, RELEASE, &values).await.map(drop)
    }

    /// Holds the claim until the transaction ends.
    async fn fence(&self, handler: &Handler<'_>) -> Result<(), Error> {
        let values: [&(dyn ToSql + Sync); 3] = [&self.connection, &self.owner, &self.revision];
        match rows(handler, FENCE, &values).await?.len() {
            1 => Ok(()),
            _ => Err(Error::Lease),
        }
    }

    /// Keeps each event of the page that is not kept yet. What was kept stands
    /// when its payload expires, so it is never replaced.
    async fn keep(&self, handler: &Handler<'_>, page: &Page) -> Result<(), Error> {
        let ids: Vec<&str> = page.events.iter().map(|event| event.id.as_str()).collect();
        let kept = rows(handler, KEPT, &[&ids]).await?;
        let kept = kept.iter().map(|row| get(row, 0));
        let kept = kept.collect::<Result<HashSet<&str>, _>>()?;
        for event in &page.events {
            if kept.contains(event.id.as_str()) {
                continue;
            }
            let read = admitted(handler, self.connection, event).await?;
            let (state, reason) = match (&read, &event.payload) {
                (Some(_), _) => ("pending", None),
                (None, Some(_)) => ("invalid", Some("invalid-record")),
                (None, None) => ("expired", Some("content-expired")),
            };
            let record = read.as_ref().map(|(_, value)| js::stringify(value));
            let pull = read.as_ref().map(|(record, _)| record.pull());
            let order = read.as_ref().and_then(|(record, _)| match record {
                Record::Order(order) => Some(order.number),
                Record::Summary(_) => None,
            });
            let values: [&(dyn ToSql + Sync); 10] = [
                &event.id,
                &self.connection,
                &self.account,
                &event.sequence,
                &pull,
                &order,
                &record,
                &state,
                &reason,
                &event.received,
            ];
            execute(handler, KEEP, &values).await?;
        }
        let values: [&(dyn ToSql + Sync); 4] =
            [&self.connection, &self.owner, &self.revision, &page.next];
        execute(handler, MOVE, &values).await.map(drop)
    }
}

/// The one record of an event that was admitted for what it says, and none for
/// any other. Only that it was not is kept, never what it says instead.
async fn admitted<'e>(
    handler: &Handler<'_>,
    connection: &str,
    event: &'e Event,
) -> Result<Option<(Record<'e>, &'e Value)>, Error> {
    let records = event.payload.as_ref().and_then(|sent| sent.get("records"));
    let Some([value]) = records.and_then(Value::as_array).map(Vec::as_slice) else {
        return Ok(None);
    };
    let Some(record) = Record::read(value) else {
        return Ok(None);
    };
    if record.reference(value) != event.reference || record.pull() == HISTORY_PULL {
        return Ok(None);
    }
    if let Some(page) = record::canary(record.pull()) {
        let asked = rows(handler, CANARY, &[&page, &connection, &event.reference]).await?;
        if asked.is_empty() || !matches!(record, Record::Order(_)) {
            return Ok(None);
        }
    }
    Ok(Some((record, value)))
}

/// An observation that is not settled.
struct Read {
    id: String,
    record: Value,
    revision: i64,
    sequence: i64,
    outcomes: Vec<Value>,
    /// The lines an earlier attempt began recording, and where it sent them.
    started: Vec<String>,
    sent: Vec<Sent>,
}

struct Sent {
    identity: String,
    stock: Stock,
}

/// Where a sold card comes from.
#[derive(Clone)]
struct Stock {
    item: String,
    location: String,
    /// None when an earlier release began recording the line.
    listing: Option<String>,
}

impl Read {
    fn of(row: &Row) -> Result<Self, Error> {
        Ok(Self {
            id: get(row, 0)?,
            record: get(row, 2)?,
            revision: number(row, 4)?,
            sequence: number(row, 6)?,
            outcomes: list(row, 7)?,
            started: texts(row, 8)?,
            sent: list(row, 9)?
                .iter()
                .map(Sent::of)
                .collect::<Result<_, _>>()?,
        })
    }
}

impl Sent {
    fn of(value: &Value) -> Result<Self, Error> {
        let text = |name: &str| value[name].as_str().map(str::to_owned).ok_or(Error::State);
        Ok(Self {
            identity: text("identity")?,
            stock: Stock {
                item: text("inventoryItemId")?,
                location: text("storageLocationId")?,
                listing: value
                    .get("listingId")
                    .map(|_| text("listingId"))
                    .transpose()?,
            },
        })
    }
}

/// Interprets the connection's reads. One that failed is set back behind the others of
/// a pass, and the later reads of its order with it, because an order's first read is
/// its sale. Where more wait than a pass takes, one in five is kept for those.
async fn interpret_pending(
    steps: &mut Steps<'_>,
    claim: &Claim<'_>,
    failed: &mut Vec<Failed>,
) -> Result<u64, Error> {
    let (pending, late) = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let pending = rows(handler, PENDING, &[&claim.connection]).await?;
            let document = handler.active_policy(policy::KEY, &now()?).await?;
            let late = policy::backdating_after(document.as_ref()).ok_or(Error::Handler)?;
            Ok((pending, late))
        })
        .await?;
    let (mut interpreted, mut failures) = (0, 0);
    let mut stuck = HashSet::new();
    for row in &pending {
        if steps.elapsed() >= STARTING {
            break;
        }
        let order = numbered(row);
        if order.as_ref().is_some_and(|order| stuck.contains(order)) {
            continue;
        }
        let error = match interpret(steps, claim, row, late).await {
            Ok(true) => {
                interpreted += 1;
                continue;
            }
            // The pass had no time left, which is no failure.
            Ok(false) => break,
            Err(error) => error,
        };
        let read: String = get(row, 0)?;
        let item = format!("{}.{}", claim.connection, number(row, 6)?);
        failed.push(failure(steps, item, error)?);
        let marked = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                claim.fence(handler).await?;
                execute(handler, FAILED, &[&read]).await
            })
            .await;
        if let Err(error) = marked {
            // Another worker has the connection, or Channels' own database does not
            // answer. The read is named already.
            failure(steps, read, error)?;
            break;
        }
        stuck.extend(order);
        failures += 1;
        if failures == FAILURES {
            break;
        }
    }
    Ok(interpreted)
}

/// The number of the order a read is of, also of one that says nothing else.
fn numbered(row: &Row) -> Option<String> {
    let record: Value = get(row, 2).ok()?;
    let number = (record["kind"] == "order").then(|| record["orderNumber"].as_str())?;
    number.map(str::to_owned)
}

/// Interprets one observation. False when the pass had no time to finish it:
/// it is still being interpreted then, so it takes no answer and goes on first.
async fn interpret(
    steps: &mut Steps<'_>,
    claim: &Claim<'_>,
    row: &Row,
    late: i64,
) -> Result<bool, Error> {
    if matches!(get::<Option<Value>>(row, 2), Ok(None)) {
        return Ok(true);
    }
    // By itself, so what fails after it leaves the observation begun: it takes no
    // answer from then on, and its order's later reads wait behind it.
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            claim.fence(handler).await?;
            let (id, revision) = (get::<&str>(row, 0)?, number(row, 4)?);
            one(execute(handler, BEGIN, &[&id, &revision]).await?)
        })
        .await?;
    let read = &Read::of(row)?;
    let record = Record::read(&read.record).ok_or(Error::State)?;
    let (scope, plan) = steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            let scope = Scope {
                account: claim.account,
                connection: claim.connection,
                now: clock()?,
            };
            let plan = match &record {
                Record::Order(order) => Plan::of(handler, &scope, read, order, late).await?,
                Record::Summary(_) => Plan::default(),
            };
            Ok((scope, plan))
        })
        .await?;
    let Some(outcomes) = carry_out(steps, claim, read, &scope, plan).await? else {
        return Ok(false);
    };
    let gap = outcomes.iter().any(|outcome| outcome["state"] == "gap");
    let state = if gap { "gap" } else { "completed" };
    let outcomes = js::stringify(&outcomes.into());
    steps
        .on(CHANNELS, async |handler: &mut Handler<'_>| {
            claim.fence(handler).await?;
            let values: [&(dyn ToSql + Sync); 5] = [
                &read.id,
                &state,
                &outcomes,
                &scope.now,
                &(read.revision + 1),
            ];
            one(execute(handler, SETTLE, &values).await?)?;
            if let Record::Order(order) = &record {
                reconcile_attention(handler, &scope, order.number).await?;
            }
            let pull = record.pull();
            if pull != HISTORY_PULL && record::canary(pull).is_none() {
                reconcile_pull(handler, claim.connection, pull).await?;
            }
            Ok(())
        })
        .await?;
    Ok(true)
}

/// What an order does, as far as Channels knows before Inventory is asked.
#[derive(Default)]
struct Plan<'v> {
    whole: Whole,
    /// What a superseded read already says, which it goes on saying.
    kept: Option<Vec<Value>>,
    /// The keys of the sales begun before the first read that says the order was
    /// cancelled, which this one is. Inventory is told of them first.
    withdrawn: Vec<Value>,
    lines: Vec<Planned<'v>>,
    /// The issues the seller answered, which do not open again.
    answered: Vec<String>,
    /// The seller asked for a sale to be recorded that a count of their stock
    /// may include.
    asked: bool,
    /// The order was made so long ago that the seller is told of its sales.
    backdated: bool,
}

enum Planned<'v> {
    Says(Outcome),
    Sells(Selling<'v>),
}

/// A line whose sale is to be recorded.
struct Selling<'v> {
    identity: String,
    sale: Sale<'v>,
    stock: Stock,
    /// An earlier attempt began it, so Inventory may hold it already.
    started: bool,
    /// That attempt also kept where it sent it.
    sent: bool,
    /// A read of the order says it was cancelled, though perhaps not this one.
    cancelled: bool,
}

impl<'v> Plan<'v> {
    /// `interpretOrder` up to the lines whose sale is to be recorded.
    async fn of(
        handler: &Handler<'_>,
        scope: &Scope<'_>,
        read: &Read,
        order: &Order<'v>,
        late: i64,
    ) -> Result<Self, Error> {
        let past = order.pull == HISTORY_PULL;
        let (rule, allowed) = if past {
            let rule = history(handler, scope, read, order).await?;
            (rule, Some(cutoff(handler, scope, order).await?))
        } else {
            (Rule::default(), None)
        };
        let Answer {
            answered,
            leave,
            record: asked,
        } = seller_answer(handler, scope.connection, order.number).await?;
        if !rule.superseded && order.lines.is_empty() && !order.cancelled {
            // Nothing the seller answered about its lines settles this.
            let unidentified = Planned::Says(Outcome::gap(WHOLE, Some(UNIDENTIFIED)));
            return Ok(Self {
                lines: Vec::from_iter((!leave).then_some(unidentified)),
                ..Self::default()
            });
        }
        let absorbed = allowed.map(|allowed| if asked { Absorbed::Sale } else { allowed });
        let (cancelled, begun) = cancellation(handler, scope, order).await?;
        let sold_at = time::iso(order.sold).ok_or(Error::State)?;
        let sale = |(at, line)| {
            let named = !ambiguous(&order.lines, at);
            named.then(|| Sale::of(scope.account, scope.connection, order, &sold_at, line))?
        };
        let sales: Vec<_> = order.lines.iter().copied().enumerate().map(sale).collect();
        let identities: Vec<_> = order.lines.iter().map(sale::identity).collect();
        let recorded = recorded(handler, scope.connection, &sales).await?;
        let mut whole = Whole {
            cancelled: order.cancelled,
            lines: order.lines.len(),
            recorded: rule.recorded.len(),
            settled: leave,
            missing: rule.recorded.iter().any(|line| !identities.contains(line)),
            reread: rule.changed,
            absorbed,
            ..Whole::default()
        };
        let sales_kept = |outcomes: &[Value]| {
            let sales = outcomes.iter().filter(|outcome| outcome["state"] == "sale");
            sales.cloned().collect::<Vec<_>>()
        };
        let kept = rule.superseded.then(|| sales_kept(&read.outcomes));
        let mut lines = Vec::with_capacity(sales.len());
        for (identity, sale) in identities.into_iter().zip(sales) {
            let started = read.started.contains(&identity);
            // Its other gaps belong to the later read.
            if let Some(kept) = &kept
                && (!started || kept.iter().any(|outcome| outcome["identity"] == *identity))
            {
                continue;
            }
            let prior = sale
                .as_ref()
                .and_then(|sale| recorded.get(&sale.fingerprint));
            let step = Known {
                ambiguous: sale.is_none(),
                cancelled: order.cancelled,
                recorded: prior
                    .zip(sale.as_ref())
                    .map(|((facts, _), sale)| *facts == sale.facts),
                absorbed,
                reread: rule.changed,
                started,
            }
            .step();
            // The seller settled this line's stock by hand. No attempt to record
            // it is unfinished, because one that is takes no answer.
            if leave && !matches!(step, Step::Recorded | Step::Changed) {
                continue;
            }
            lines.push(match step {
                Step::Unidentified => Planned::Says(Outcome::gap(identity, Some(UNIDENTIFIED))),
                Step::Recorded => {
                    whole.recorded += 1;
                    let late = prior.is_some_and(|(_, late)| *late);
                    Planned::Says(Outcome::sale(identity, late.then_some(BACKDATED)))
                }
                Step::Changed => {
                    whole.recorded += 1;
                    Planned::Says(Outcome::gap(identity, Some(REFUSED)))
                }
                Step::Refused => Planned::Says(Outcome::gap(identity, Some(REFUSED))),
                Step::Leave => {
                    whole.left += usize::from(!order.cancelled);
                    continue;
                }
                Step::Record => {
                    let sale = sale.ok_or(Error::State)?;
                    let sent = read.sent.iter().find(|sent| sent.identity == identity);
                    let stock = match sent {
                        Some(sent) => Ok(sent.stock.clone()),
                        None => {
                            let target = sale_target(handler, scope, sale.sku, &sold_at).await?;
                            target.map(|target| Stock {
                                item: target.item,
                                location: target.location,
                                listing: Some(target.listing),
                            })
                        }
                    };
                    match stock {
                        Err(detail) => Planned::Says(Outcome {
                            detail: Some(detail),
                            ..Outcome::gap(identity, Some(UNMAPPED))
                        }),
                        Ok(stock) => Planned::Sells(Selling {
                            identity,
                            sale,
                            stock,
                            started,
                            sent: sent.is_some(),
                            cancelled,
                        }),
                    }
                }
            });
        }
        Ok(Self {
            whole,
            kept,
            withdrawn: begun,
            lines,
            answered,
            asked,
            backdated: !asked && scope.now.timestamp_millis() - order.sold >= late,
        })
    }
}

/// The part of `readHistoryRule` that the order's other reads decide.
async fn history(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    read: &Read,
    order: &Order<'_>,
) -> Result<Rule, Error> {
    let values: [&(dyn ToSql + Sync); 6] = [
        &scope.account,
        &scope.connection,
        &order.number,
        &read.id,
        &HISTORY_PULL,
        &(READS as i64 + 1),
    ];
    let others = rows(handler, OTHERS, &values).await?;
    let others = others.iter().map(|row| {
        let sold = |outcome: &Value| {
            let line = outcome["identity"].as_str().filter(|line| *line != WHOLE)?;
            (outcome["state"] == "sale").then(|| line.to_owned())
        };
        Ok(Other {
            pull: get(row, 0)?,
            sequence: number(row, 1)?,
            record: get(row, 2)?,
            sold: list(row, 3)?.iter().filter_map(sold).collect(),
            started: texts(row, 4)?,
        })
    });
    let others = others.collect::<Result<Vec<_>, Error>>()?;
    Ok(Rule::of(order, read.sequence, &others))
}

/// Whether any read of the order says it was cancelled and, for the first one that does,
/// the keys of the sales begun before it. Inventory was told of those once such a read is
/// settled, and hears of a later sale as it is made.
async fn cancellation(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    order: &Order<'_>,
) -> Result<(bool, Vec<Value>), Error> {
    let values: [&(dyn ToSql + Sync); 3] = [&scope.account, &scope.connection, &order.number];
    let found = rows(handler, CANCELLATION, &values).await?;
    let found = found.first().ok_or(Error::State)?;
    let (cancelled, told): (bool, bool) = (get(found, 0)?, get(found, 1)?);
    if !order.cancelled || told {
        return Ok((cancelled, Vec::new()));
    }
    let begun = list(found, 2)?;
    let key = |line: &Value| {
        let part = |name: &str| line[name].as_str().ok_or(Error::State);
        let (product, sku) = (part("productId")?, part("skuId")?);
        let (account, connection) = (scope.account, scope.connection);
        Ok(sale::key(account, connection, order.number, product, sku))
    };
    let keys = begun.iter().map(key).collect::<Result<_, Error>>()?;
    Ok((cancelled, keys))
}

/// What the connection's cutoff allows the order to record.
async fn cutoff(
    handler: &Handler<'_>,
    scope: &Scope<'_>,
    order: &Order<'_>,
) -> Result<Absorbed, Error> {
    let found = rows(handler, CUTOFF, &[&scope.connection]).await?;
    let Some(row) = found.first() else {
        return Ok(Absorbed::Off);
    };
    let at = |at: usize| {
        let time = get::<Option<DateTime<Utc>>>(row, at)?;
        Ok::<_, Error>(time.map(|time| time.timestamp_millis()))
    };
    Ok(absorbed(at(0)?, at(1)?, order.sold))
}

/// The recorded sales of an order's lines by their key: the digest of the facts
/// each was recorded with, and whether it was late.
async fn recorded(
    handler: &Handler<'_>,
    connection: &str,
    sales: &[Option<Sale<'_>>],
) -> Result<HashMap<String, (String, bool)>, Error> {
    let keys: Vec<&str> = sales
        .iter()
        .flatten()
        .map(|sale| sale.fingerprint.as_str())
        .collect();
    let found = rows(handler, RECORDED, &[&connection, &keys]).await?;
    found
        .iter()
        .map(|row| Ok((get(row, 0)?, (get(row, 1)?, get(row, 2)?))))
        .collect()
}

/// What came of a line whose sale was to be recorded.
enum Sold {
    Recorded,
    /// Its key is another sale's in Inventory.
    Refused,
    /// Inventory does not show the item yet.
    Unseen,
    /// The stock was counted since, so its units are out of it already.
    Counted,
    /// Only the seller knows whether they are.
    Unsure,
}

/// Tells Inventory that TCGplayer cancelled the order of a sale. A sale it never recorded
/// is none to it, and telling it again changes nothing.
async fn withdraw(steps: &mut Steps<'_>, account: &str, key: &Value) -> Result<(), Error> {
    let cancellation = Cancellation::read(account, key.clone()).ok_or(Error::Handler)?;
    Ok(cancel_in_inventory(steps, &cancellation).await?)
}

/// Tells Inventory what was cancelled, records what the plan sells, line by line, and
/// returns what the order says in the end. None when the pass had no time for all of it.
async fn carry_out(
    steps: &mut Steps<'_>,
    claim: &Claim<'_>,
    read: &Read,
    scope: &Scope<'_>,
    plan: Plan<'_>,
) -> Result<Option<Vec<Value>>, Error> {
    let Plan {
        mut whole,
        kept,
        withdrawn,
        lines,
        answered,
        asked,
        backdated,
    } = plan;
    // Before anything says the read is done, so a stop in between only tells it again.
    for key in &withdrawn {
        if steps.elapsed() >= RECORDING {
            return Ok(None);
        }
        withdraw(steps, claim.account, key).await?;
    }
    let late = backdated.then_some(BACKDATED);
    let mut said = Vec::with_capacity(lines.len());
    for line in lines {
        let selling = match line {
            Planned::Says(outcome) => {
                said.push(outcome);
                continue;
            }
            Planned::Sells(selling) => selling,
        };
        if steps.elapsed() >= RECORDING {
            return Ok(None);
        }
        let sold = selling
            .record(steps, claim, read, scope, asked, backdated)
            .await?;
        let identity = selling.identity;
        said.push(match sold {
            Sold::Recorded => {
                whole.recorded += 1;
                Outcome::sale(identity, late)
            }
            Sold::Refused => Outcome::gap(identity, Some(REFUSED)),
            Sold::Unseen => Outcome::gap(identity, None),
            Sold::Counted => continue,
            Sold::Unsure => {
                whole.unsure += 1;
                continue;
            }
        });
    }
    let stored = |outcomes: Vec<Outcome>| outcomes.iter().map(Outcome::stored).collect::<Vec<_>>();
    if let Some(mut kept) = kept {
        kept.extend(stored(said));
        return Ok(Some(kept));
    }
    let of_order = whole.outcomes().into_iter().map(|(gap, reason)| match gap {
        true => Outcome::gap(WHOLE, reason),
        false => Outcome::sale(WHOLE, reason),
    });
    // An issue the seller answered neither opens again nor keeps the order waiting.
    let settled = |outcome: &Outcome| {
        let reason = outcome.reason.filter(|_| outcome.gap);
        reason.is_some_and(|reason| answered.iter().any(|answered| answered == reason))
    };
    let said = of_order.chain(said).filter(|outcome| !settled(outcome));
    Ok(Some(stored(said.collect())))
}

impl Selling<'_> {
    /// Takes the line's sale out of the stock, once, and remembers it. What
    /// stops it between the two leaves the line begun, and the next attempt gets
    /// the same sale from Inventory.
    async fn record(
        &self,
        steps: &mut Steps<'_>,
        claim: &Claim<'_>,
        read: &Read,
        scope: &Scope<'_>,
        asked: bool,
        backdated: bool,
    ) -> Result<Sold, Error> {
        let Self {
            identity,
            sale,
            stock,
            ..
        } = self;
        let sold = time::iso(sale.sold).ok_or(Error::State)?;
        if !self.started {
            // An order can wait long for its card to be linked, and the stock may
            // be counted meanwhile.
            let count = steps
                .on(INVENTORY, async |handler: &mut Handler<'_>| {
                    stock_count(handler, claim.account, &stock.item).await
                })
                .await?;
            let Some(count) = count else {
                return Ok(Sold::Unseen);
            };
            match counted(count.counted, count.corrected, sale.sold) {
                Counted::Yes => return Ok(Sold::Counted),
                Counted::Unsure if !asked => return Ok(Sold::Unsure),
                Counted::Unsure | Counted::No => {}
            }
        }
        if !self.sent {
            // Committed before Inventory is asked, so a later read of the order is
            // compared with this one even if the attempt stops there.
            let mut sent = json!({
                "identity": identity,
                "inventoryItemId": stock.item,
                "storageLocationId": stock.location,
            });
            if let Some(listing) = &stock.listing {
                sent["listingId"] = listing.as_str().into();
            }
            let sent = js::stringify(&json!([sent]));
            steps
                .on(CHANNELS, async |handler: &mut Handler<'_>| {
                    claim.fence(handler).await?;
                    one(execute(handler, STARTED, &[&read.id, identity, &sent]).await?)
                })
                .await?;
        }
        let mut command = json!({
            "accountId": claim.account,
            "inventoryItemId": stock.item,
            "storageLocationId": stock.location,
            "saleKey": sale.key,
            "requestedQuantity": sale.line.quantity,
            "unitPriceAmount": sale.line.unit_price,
            "currencyCode": "USD",
            "soldAt": sold,
            "connectionAuditReference": claim.connection,
        });
        if let Some(listing) = &stock.listing {
            command["listingId"] = listing.as_str().into();
        }
        let command = Command::read(&command).ok_or(Error::Handler)?;
        let committed = match record_in_inventory(steps, &command).await? {
            Recorded::Committed(sale) => js::stringify(&sale),
            Recorded::Conflict => return Ok(Sold::Refused),
        };
        // An earlier read of the order can be the last to finish.
        if self.cancelled {
            withdraw(steps, claim.account, &sale.key).await?;
        }
        steps
            .settle(CHANNELS, async |handler: &mut Handler<'_>| {
                claim.fence(handler).await?;
                let (connection, key) = (&claim.connection, &sale.fingerprint);
                let values: [&(dyn ToSql + Sync); 5] =
                    [connection, key, &sale.facts, &committed, &backdated];
                execute(handler, REMEMBER, &values).await?;
                execute(handler, RECEIPT, &[connection, key, &scope.now]).await
            })
            .await?;
        Ok(Sold::Recorded)
    }
}

/// `reconcilePull`: whether a pull showed every order and each of them is
/// settled. One that did stays complete.
async fn reconcile_pull(handler: &Handler<'_>, connection: &str, pull: &str) -> Result<(), Error> {
    if !rows(handler, COMPLETE, &[&connection, &pull])
        .await?
        .is_empty()
    {
        return Ok(());
    }
    let found = rows(handler, SUMMARIES, &[&connection, &pull]).await?;
    let found = found.iter().map(|row| get(row, 0));
    let found = found.collect::<Result<Vec<Value>, _>>()?;
    let summaries = found.iter().map(|value| match Record::read(value) {
        Some(Record::Summary(summary)) => Ok(summary),
        _ => Err(Error::State),
    });
    let summaries = summaries.collect::<Result<Vec<Summary<'_>>, _>>()?;
    let totals = rows(handler, TOTALS, &[&connection, &pull]).await?;
    let totals = totals.first().ok_or(Error::State)?;
    let count = |at: usize| i32::try_from(number(totals, at)?).map_err(|_| Error::State);
    let orders = record::Orders {
        reads: number(totals, 0)?,
        orders: number(totals, 1)?,
        gaps: number(totals, 4)?,
        unsettled: get(totals, 5)?,
    };
    let reason = orders.incomplete(&summaries);
    let state = if reason.is_some() {
        "unknown"
    } else {
        "complete"
    };
    let values: [&(dyn ToSql + Sync); 8] = [
        &connection,
        &pull,
        &state,
        &reason,
        &count(1)?,
        &count(2)?,
        &count(3)?,
        &count(4)?,
    ];
    execute(handler, PULL, &values).await.map(drop)
}

/// An update of a row that is the claim's alone.
fn one(updated: u64) -> Result<(), Error> {
    (updated == 1).then_some(()).ok_or(Error::Database)
}

/// `new Date()`.
fn clock() -> Result<DateTime<Utc>, Error> {
    let now = DateTime::<Utc>::from(SystemTime::now());
    DateTime::from_timestamp_millis(now.timestamp_millis()).ok_or(Error::State)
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

fn list(row: &Row, at: usize) -> Result<Vec<Value>, Error> {
    match get(row, at)? {
        Value::Array(items) => Ok(items),
        _ => Err(Error::State),
    }
}

fn texts(row: &Row, at: usize) -> Result<Vec<String>, Error> {
    let text = |value: Value| match value {
        Value::String(text) => Ok(text),
        _ => Err(Error::State),
    };
    list(row, at)?.into_iter().map(text).collect()
}
