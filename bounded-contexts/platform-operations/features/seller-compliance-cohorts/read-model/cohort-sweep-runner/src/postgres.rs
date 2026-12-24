use crate::{
    Stop,
    history::{self, Event, Record, Refusal, select},
    window::{self, Evaluation, Input, Previous, Sale, Standing, add_utc_months, evaluate},
};
use chase_sets_event_core_postgres_read_model::read_gap_safe_event_store_head;
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::{Job, run_job_fenced},
};
use serde_json::Value;
use std::cell::RefCell;
use std::num::NonZeroU32;
use std::rc::Rc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio_postgres::Row;
use tokio_postgres::types::{FromSql, ToSql};

/// The schedule the worker's incumbent passes as a constant.
pub const INTERVAL_MS: i32 = 60_000;
/// The incumbent's page of sellers.
const PAGE: i64 = 100;
/// How long one seller's evaluation may take.
const EVALUATION: Duration = Duration::from_secs(10);
/// `CohortReplayError`'s kinds and texts, and the one for any other failure.
pub(crate) const MISSING_PRIOR: (&str, &str) = (
    "missing-prior-policy",
    "Stored policy identity is absent from complete history.",
);
pub(crate) const POLICY_DECODE: (&str, &str) = (
    "policy-decode",
    "Selected policy history value failed cohort policy decoding.",
);
pub(crate) const EVALUATION_FAILED: (&str, &str) =
    ("evaluation", "Seller compliance evaluation failed.");

pub(crate) const ENROL: &str = "INSERT INTO platform_operations_seller_compliance_sweep_checkpoints (trigger) VALUES ('cohort') ON CONFLICT (trigger) DO NOTHING";
pub(crate) const CHECKPOINT: &str = "SELECT version, last_completed_snapshot, current_snapshot, raw_page_cursor, seller_cursor, policy_horizon, current_policy_horizon, evaluation_at, last_evaluation_at
     FROM platform_operations_seller_compliance_sweep_checkpoints WHERE trigger = 'cohort'";
pub(crate) const SAVE: &str = "UPDATE platform_operations_seller_compliance_sweep_checkpoints
     SET version = version + 1, last_completed_snapshot = $2, current_snapshot = $3,
       raw_page_cursor = $4, seller_cursor = $5, policy_horizon = $6,
       current_policy_horizon = $7, evaluation_at = $8, last_evaluation_at = $9
     WHERE trigger = 'cohort' AND version = $1";
pub(crate) const SNAPSHOT: &str = "SELECT MAX(change_sequence) AS snapshot
     FROM platform_operations_seller_compliance_sales
     WHERE recorded_at IS NOT NULL";
pub(crate) const EVENTS: &str =
    "SELECT global_position, event_id, stream_id, stream_version, event_type, payload, recorded_at
     FROM event_store_events
     WHERE global_position <= $1
       AND event_type IN ('platform-policy.document.created', 'platform-policy.document.revised')
       AND stream_context_name = 'platform-policy' AND stream_id LIKE 'platform-policy.document-%'
     ORDER BY global_position ASC";
pub(crate) const SELLERS: &str = "SELECT seller_account_id FROM (
       SELECT seller_account_id FROM platform_operations_seller_compliance_sales
       WHERE recorded_at IS NOT NULL AND seller_account_id IS NOT NULL
         AND change_sequence <= $2::bigint AND ($5::boolean OR change_sequence > $1::bigint)
       UNION
       SELECT seller_account_id FROM platform_operations_seller_compliance_cohorts
       WHERE $5::boolean OR next_reevaluation_at <= $4::timestamptz
     ) candidates
     WHERE ($3::text IS NULL OR seller_account_id > $3::text)
     ORDER BY seller_account_id ASC LIMIT $6";
pub(crate) const COHORT: &str = "SELECT seller_account_id AS \"sellerAccountId\", state, disclosure_band AS band, version, policy_version AS \"policyVersion\", entry_effective_at AS \"entryEffectiveAt\", exit_effective_at AS \"exitEffectiveAt\", window_start AS \"windowStart\", window_end AS \"windowEnd\", qualifying_count AS \"qualifyingCount\", qualifying_gross_cents AS \"qualifyingGrossCents\", unclassifiable_count AS \"unclassifiableCount\", next_reevaluation_at AS \"nextReevaluationAt\", updated_at AS \"updatedAt\" FROM platform_operations_seller_compliance_cohorts WHERE seller_account_id = $1 FOR UPDATE";
pub(crate) const LEDGER: &str = "SELECT DISTINCT ON (kind) kind, transition_version AS version, effective_at, observed_at, policy_version, target_state, target_band FROM platform_operations_seller_compliance_cohort_transitions WHERE seller_account_id = $1 ORDER BY kind, transition_version DESC";
/// `listSellerCompletedSalesPage` without its pages, and the columns read of them.
pub(crate) const SALES: &str =
    "SELECT payment_id, order_id, sale_state, occurred_at, currency_code,
            shipping_charge_cents, marketplace_sales_fee_cents, seller_item_net_cents,
            refunded_order_total_cents, order_refund_cap_cents, cancelled_at IS NOT NULL,
            capture_anomalies, refund_anomalies, reconciliation_mismatches,
            classification_inputs
     FROM platform_operations_seller_compliance_sales
     WHERE seller_account_id = $1
       AND recorded_at IS NOT NULL
       AND occurred_at >= $2 AND occurred_at < $3
     ORDER BY occurred_at ASC, payment_id ASC, order_id ASC";
pub(crate) const INSERT: &str = "INSERT INTO platform_operations_seller_compliance_cohorts (seller_account_id,state,disclosure_band,entry_effective_at,exit_effective_at,window_start,window_end,qualifying_count,qualifying_gross_cents,unclassifiable_count,policy_version,version,next_reevaluation_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (seller_account_id) DO NOTHING";
pub(crate) const UPDATE: &str = "UPDATE platform_operations_seller_compliance_cohorts SET state=$2, disclosure_band=$3, entry_effective_at=$4, exit_effective_at=$5, window_start=$6, window_end=$7, qualifying_count=$8, qualifying_gross_cents=$9, unclassifiable_count=$10, policy_version=$11, version=$12, next_reevaluation_at=$13, updated_at=$14 WHERE seller_account_id=$1 AND version=$15 AND updated_at <= $14";
pub(crate) const TRANSITION: &str = "INSERT INTO platform_operations_seller_compliance_cohort_transitions (transition_id,seller_account_id,transition_version,kind,effective_at,observed_at,policy_version,target_state,target_band,published_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL)";
pub(crate) const FAILURE: &str =
    "INSERT INTO platform_operations_seller_compliance_evaluation_failures
       (seller_account_id, evaluation_at, failure_kind, policy_version, detail)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (seller_account_id, evaluation_at, failure_kind) DO NOTHING";

/// One leased pass of `platform-operations.seller-compliance-cohort-sweep`.
pub async fn run_cohort_sweep(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&CohortSweep, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct CohortSweep;

/// The sweep's row: where the pass that is open stands, and the last one closed.
#[derive(Clone)]
struct Checkpoint {
    version: i64,
    last_snapshot: i64,
    snapshot: Option<i64>,
    page: Option<String>,
    seller: Option<String>,
    last_horizon: i64,
    horizon: Option<i64>,
    at: Option<i64>,
    last_at: Option<i64>,
}

struct Pass {
    /// The one instant the whole sweep describes.
    at: i64,
    records: Vec<Record>,
    checkpoint: RefCell<Checkpoint>,
}

/// One seller's evaluation. None closes the sweep once every seller is done.
pub struct Item {
    seller: Option<String>,
    pass: Rc<Pass>,
}

impl Job for CohortSweep {
    const SCHEDULE: Schedule = Schedule {
        name: "platform-operations.seller-compliance-cohort-sweep",
        target: "platform-operations",
        statement_seconds: NonZeroU32::new(10).unwrap(),
        // Above `EVALUATION`, during which the transaction is idle.
        idle_transaction_seconds: NonZeroU32::new(20).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Item;

    /// Opens a sweep, or takes up the one left open at its own instant, and
    /// reads its next page of sellers.
    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Item>, Error> {
        execute(handler, ENROL, &[]).await?;
        let mut checkpoint = checkpoint(handler).await?;
        // Before the clock, so every sale it covers occurred by the instant.
        let opened = match checkpoint.snapshot {
            Some(_) => None,
            None => Some(get::<Option<i64>>(&one(handler, SNAPSHOT, &[]).await?, 0)?.unwrap_or(0)),
        };
        let at = match checkpoint.at {
            Some(at) => at,
            None => millis(SystemTime::now()),
        };
        let horizon = match checkpoint.horizon {
            Some(horizon) => horizon,
            None => head(handler).await?,
        };
        let events = rows(handler, EVENTS, &[&horizon]).await?;
        let events = events.iter().map(event).collect::<Result<Vec<_>, _>>()?;
        let mut records = history::read(events).map_err(|_| Error::Handler)?;
        records.retain(|record| record.recorded_at <= at);
        if let Some(snapshot) = opened {
            checkpoint = Checkpoint {
                snapshot: Some(snapshot),
                horizon: Some(horizon),
                at: Some(at),
                page: None,
                seller: None,
                ..checkpoint
            };
            save(handler, &mut checkpoint).await?;
        }
        let snapshot = checkpoint.snapshot.ok_or(Error::State)?;
        if checkpoint.last_snapshot < 0 || checkpoint.last_snapshot > snapshot {
            return Err(Error::Handler);
        }
        let since = |at: i64| checkpoint.last_at.is_none_or(|last| at > last);
        let moved = checkpoint.last_horizon != horizon
            || records.iter().any(|record| {
                let moments = [Some(record.starts_at()), record.until];
                moments.into_iter().flatten().any(|m| m <= at && since(m))
            });
        let page: [&(dyn ToSql + Sync); 6] = [
            &checkpoint.last_snapshot,
            &snapshot,
            &checkpoint.seller,
            &time(at),
            &moved,
            &PAGE,
        ];
        let sellers = rows(handler, SELLERS, &page).await?;
        let sellers: Vec<String> = sellers
            .iter()
            .map(|row| get(row, 0))
            .collect::<Result<_, _>>()?;
        if let Some(last) = sellers.last() {
            checkpoint.page = Some(last.clone());
        }
        save(handler, &mut checkpoint).await?;
        let closes = i64::try_from(sellers.len()).map_err(|_| Error::State)? < PAGE;
        let pass = Rc::new(Pass {
            at,
            records,
            checkpoint: RefCell::new(checkpoint),
        });
        let sellers = sellers.into_iter().map(Some);
        Ok(sellers
            .chain(closes.then_some(None))
            .map(|seller| Item {
                seller,
                pass: pass.clone(),
            })
            .collect())
    }

    async fn run(&self, handler: &mut Handler<'_>, item: &Item) -> Result<bool, Error> {
        let pass = &item.pass;
        let mut checkpoint = pass.checkpoint.borrow().clone();
        let acted = match &item.seller {
            Some(seller) => {
                let acted = sweep(handler, seller, pass).await?;
                checkpoint.seller = Some(seller.clone());
                acted
            }
            None => {
                checkpoint = Checkpoint {
                    last_snapshot: checkpoint.snapshot.ok_or(Error::State)?,
                    snapshot: None,
                    last_horizon: checkpoint.horizon.ok_or(Error::State)?,
                    horizon: None,
                    last_at: checkpoint.at,
                    at: None,
                    ..checkpoint
                };
                false
            }
        };
        save(handler, &mut checkpoint).await?;
        pass.checkpoint.replace(checkpoint);
        Ok(acted)
    }
}

/// Why a seller's evaluation is recorded as failed, or cannot be recorded.
enum Failed {
    Recorded {
        why: (&'static str, &'static str),
        version: Option<String>,
    },
    Pass(Error),
}

impl From<Error> for Failed {
    fn from(error: Error) -> Self {
        match error {
            Error::Lease | Error::Drain => Self::Pass(error),
            _ => Self::Recorded {
                why: EVALUATION_FAILED,
                version: None,
            },
        }
    }
}

impl From<Stop> for Failed {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Collation => Self::Pass(Error::Handler),
            Stop::Evaluation | Stop::Late => Error::State.into(),
        }
    }
}

/// Evaluates one seller and records its cohort, or the failure to. Whether
/// anything was written.
async fn sweep(handler: &Handler<'_>, seller: &str, pass: &Pass) -> Result<bool, Error> {
    execute(handler, "SAVEPOINT seller", &[]).await?;
    let mut selected = None;
    let (why, version) = match judge(handler, seller, pass, &mut selected).await {
        Ok(wrote) => {
            execute(handler, "RELEASE SAVEPOINT seller", &[]).await?;
            return Ok(wrote);
        }
        Err(Failed::Pass(error)) => return Err(error),
        Err(Failed::Recorded { why, version }) => (why, version.or(selected)),
    };
    execute(handler, "ROLLBACK TO SAVEPOINT seller", &[]).await?;
    execute(handler, "RELEASE SAVEPOINT seller", &[]).await?;
    let failure: [&(dyn ToSql + Sync); 5] = [&seller, &time(pass.at), &why.0, &version, &why.1];
    Ok(execute(handler, FAILURE, &failure).await? > 0)
}

/// The seller's cohort row.
struct Cohort {
    standing: Standing,
    version: i64,
    policy: String,
    entry: Option<i64>,
    exit: Option<i64>,
    window: (Option<i64>, Option<i64>),
    qualifying: i32,
    gross: i64,
    unclassifiable: i32,
    next: Option<i64>,
    updated_at: i64,
}

/// The seller's latest recorded transition.
struct Ledger {
    standing: Standing,
    version: i64,
    policy: String,
    at: i64,
    observed_at: i64,
    entry: Option<i64>,
    exit: Option<i64>,
}

async fn judge(
    handler: &Handler<'_>,
    seller: &str,
    pass: &Pass,
    selected: &mut Option<String>,
) -> Result<bool, Failed> {
    let cohort = rows(handler, COHORT, &[&seller]).await?;
    let cohort = cohort.first().map(cohort_row).transpose()?;
    let ledger = ledger(&rows(handler, LEDGER, &[&seller]).await?)?;
    // A missing cohort continues from its ledger.
    let from_ledger = ledger.as_ref();
    let previous = match &cohort {
        Some(c) => Some((c.standing, c.version, &c.policy, c.entry, c.exit)),
        None => from_ledger.map(|l| (l.standing, l.version, &l.policy, l.entry, l.exit)),
    };
    let stored = previous.map(|previous| previous.2.as_str());
    let selection = select(&pass.records, pass.at, stored).map_err(|refusal| match refusal {
        Refusal::MissingPrior => Failed::Recorded {
            why: MISSING_PRIOR,
            version: stored.map(str::to_owned),
        },
        Refusal::Decode(version) => Failed::Recorded {
            why: POLICY_DECODE,
            version: Some(version),
        },
        Refusal::Stop(stop) => stop.into(),
    })?;
    let Some(selection) = selection else {
        return Ok(false);
    };
    *selected = Some(selection.version.clone());
    // A walk needs the whole lookback before its earliest instant.
    let latest = match (&ledger, &cohort) {
        (Some(ledger), _) => Some(ledger.at),
        (None, Some(cohort)) => cohort.entry.or(cohort.exit),
        (None, None) => None,
    };
    let earliest = latest.map_or(pass.at, |latest| latest.min(pass.at));
    let from = add_utc_months(earliest, -selection.lookback_months);
    let sales: [&(dyn ToSql + Sync); 3] = [&seller, &time(from), &time(pass.at + 1)];
    let sales = rows(handler, SALES, &sales).await?;
    let input = Input {
        sales: sales.iter().map(sale).collect::<Result<_, _>>()?,
        policy: selection.policy,
        revision: selection.revision,
        prior: selection.prior,
        at: pass.at,
        previous: previous.map(|(standing, _, _, entry, exit)| Previous {
            standing,
            entry,
            exit,
            transition: ledger.as_ref().map(|ledger| ledger.at),
        }),
    };
    // Off the host's one thread, which renews the leases meanwhile.
    let evaluation = tokio::task::spawn_blocking(move || {
        let started = Instant::now();
        evaluate(input, &|| started.elapsed() >= EVALUATION)
    });
    let evaluation = evaluation.await.map_err(|_| Error::State)??;
    let version = previous.map_or(0, |previous| previous.1);
    let recorded = Recorded {
        seller,
        at: pass.at,
        policy: &selection.version,
        cohort: cohort.as_ref(),
        ledger: ledger.as_ref(),
        prior: previous.map_or(window::OUTSIDE, |previous| previous.0),
        version,
    };
    recorded.write(handler, &evaluation).await
}

/// What a seller's evaluation is written over.
struct Recorded<'a> {
    seller: &'a str,
    at: i64,
    policy: &'a str,
    cohort: Option<&'a Cohort>,
    ledger: Option<&'a Ledger>,
    prior: Standing,
    version: i64,
}

impl Recorded<'_> {
    /// `writeSellerComplianceCohort`, whose reads the caller has made and locked.
    async fn write(&self, handler: &Handler<'_>, evaluation: &Evaluation) -> Result<bool, Failed> {
        if self
            .cohort
            .is_some_and(|cohort| cohort.updated_at > self.at)
            || self
                .ledger
                .is_some_and(|ledger| ledger.observed_at > self.at)
        {
            return Ok(false);
        }
        let count = |count: usize| i32::try_from(count).map_err(|_| Error::State);
        let (qualifying, unclassifiable) = (
            count(evaluation.qualifying)?,
            count(evaluation.unclassifiable)?,
        );
        let gross = i64::try_from(evaluation.gross).map_err(|_| Error::State)?;
        let window = (
            evaluation.window.map(|window| window.0),
            evaluation.window.map(|window| window.1),
        );
        if self.cohort.is_some_and(|cohort| {
            cohort.standing == evaluation.standing
                && cohort.entry == evaluation.entry
                && cohort.exit == evaluation.exit
                && cohort.window == window
                && cohort.qualifying == qualifying
                && cohort.gross == gross
                && cohort.unclassifiable == unclassifiable
                && cohort.next == evaluation.next
        }) {
            return Ok(false);
        }
        let ledger = self.ledger.map(|ledger| ledger.at);
        let transitions = window::transitions(self.prior, ledger, evaluation, self.at)?;
        let step = |index: usize| {
            let step = i64::try_from(index).ok();
            let version = step.and_then(|step| self.version.checked_add(step));
            version.ok_or(Error::State)
        };
        let version = step(transitions.len())?;
        let (state, band) = names(evaluation.standing);
        let instant = |at: Option<i64>| at.map(time);
        let (entry, exit) = (instant(evaluation.entry), instant(evaluation.exit));
        let (start, end) = (instant(window.0), instant(window.1));
        let (next, observed) = (instant(evaluation.next), time(self.at));
        let mut values: Vec<&(dyn ToSql + Sync)> = vec![
            &self.seller,
            &state,
            &band,
            &entry,
            &exit,
            &start,
            &end,
            &qualifying,
            &gross,
            &unclassifiable,
            &self.policy,
            &version,
            &next,
            &observed,
        ];
        let written = match self.cohort {
            None => execute(handler, INSERT, &values).await?,
            Some(cohort) => {
                values.push(&cohort.version);
                execute(handler, UPDATE, &values).await?
            }
        };
        if written != 1 {
            return Ok(false);
        }
        for (index, (kind, at)) in transitions.iter().enumerate() {
            let version = step(index + 1)?;
            let id = format!("{}:{version}:{kind}", self.seller);
            let state = if *kind == window::EXITED {
                "outside"
            } else {
                "member"
            };
            let band = if *kind == window::BAND_CHANGED {
                band
            } else {
                "none"
            };
            let transition: [&(dyn ToSql + Sync); 9] = [
                &id,
                &self.seller,
                &version,
                kind,
                &time(*at),
                &observed,
                &self.policy,
                &state,
                &band,
            ];
            execute(handler, TRANSITION, &transition).await?;
        }
        Ok(true)
    }
}

fn names(standing: Standing) -> (&'static str, &'static str) {
    (
        if standing.member { "member" } else { "outside" },
        if standing.disclosed {
            "disclosure"
        } else {
            "none"
        },
    )
}

fn standing(state: &str, band: &str) -> Standing {
    Standing {
        member: state == "member",
        disclosed: band == "disclosure",
    }
}

fn cohort_row(row: &Row) -> Result<Cohort, Error> {
    Ok(Cohort {
        standing: standing(get(row, 1)?, get(row, 2)?),
        version: get(row, 3)?,
        policy: get(row, 4)?,
        entry: at(row, 5)?,
        exit: at(row, 6)?,
        window: (at(row, 7)?, at(row, 8)?),
        qualifying: get(row, 9)?,
        gross: get(row, 10)?,
        unclassifiable: get(row, 11)?,
        next: at(row, 12)?,
        updated_at: at(row, 13)?.ok_or(Error::State)?,
    })
}

/// `readSellerComplianceCohortLedgerHead` over the last transition of each kind.
fn ledger(rows: &[Row]) -> Result<Option<Ledger>, Error> {
    let mut latest: Option<(i64, &Row)> = None;
    for row in rows {
        let version = get(row, 1)?;
        if latest.is_none_or(|latest| version > latest.0) {
            latest = Some((version, row));
        }
    }
    let Some((version, latest)) = latest else {
        return Ok(None);
    };
    let of = |kind: &str| {
        let row = rows.iter().find(|row| get(row, 0) == Ok(kind));
        row.map_or(Ok(None), |row| at(row, 2))
    };
    let standing = standing(get(latest, 5)?, get(latest, 6)?);
    let last = |applies: bool, kind| if applies { of(kind) } else { Ok(None) };
    Ok(Some(Ledger {
        standing,
        version,
        policy: get(latest, 4)?,
        at: at(latest, 2)?.ok_or(Error::State)?,
        observed_at: at(latest, 3)?.ok_or(Error::State)?,
        entry: last(standing.member, window::ENTERED)?,
        exit: last(!standing.member, window::EXITED)?,
    }))
}

fn sale(row: &Row) -> Result<Sale, Error> {
    let mut sound = get::<&str>(row, 2)? == "captured";
    for column in 11..14 {
        let recorded: Value = get(row, column)?;
        sound &= recorded.as_array().ok_or(Error::State)?.is_empty();
    }
    Ok(Sale {
        payment: get(row, 0)?,
        order: get(row, 1)?,
        at: at(row, 3)?.ok_or(Error::State)?,
        currency: get(row, 4)?,
        sound,
        shipping: get(row, 5)?,
        fee: get(row, 6)?,
        net: get(row, 7)?,
        refunded: get(row, 8)?,
        refund_cap: get(row, 9)?,
        cancelled: get(row, 10)?,
        inputs: get(row, 14)?,
    })
}

fn event(row: &Row) -> Result<Event, Error> {
    Ok(Event {
        position: get(row, 0)?,
        id: get(row, 1)?,
        stream: get(row, 2)?,
        version: get(row, 3)?,
        kind: get(row, 4)?,
        payload: get(row, 5)?,
        recorded_at: at(row, 6)?.ok_or(Error::State)?,
    })
}

async fn checkpoint(handler: &Handler<'_>) -> Result<Checkpoint, Error> {
    let row = one(handler, CHECKPOINT, &[]).await?;
    Ok(Checkpoint {
        version: get(&row, 0)?,
        last_snapshot: get(&row, 1)?,
        snapshot: get(&row, 2)?,
        page: get(&row, 3)?,
        seller: get(&row, 4)?,
        last_horizon: get(&row, 5)?,
        horizon: get(&row, 6)?,
        at: at(&row, 7)?,
        last_at: at(&row, 8)?,
    })
}

/// `writeCohortSweepCheckpoint`: only over the version that was read.
async fn save(handler: &Handler<'_>, checkpoint: &mut Checkpoint) -> Result<(), Error> {
    let (at, last_at) = (checkpoint.at.map(time), checkpoint.last_at.map(time));
    let values: [&(dyn ToSql + Sync); 9] = [
        &checkpoint.version,
        &checkpoint.last_snapshot,
        &checkpoint.snapshot,
        &checkpoint.page,
        &checkpoint.seller,
        &checkpoint.last_horizon,
        &checkpoint.horizon,
        &at,
        &last_at,
    ];
    if execute(handler, SAVE, &values).await? != 1 {
        return Err(Error::State);
    }
    checkpoint.version += 1;
    Ok(())
}

/// `readGapSafeEventStoreHead`. Its lock keeps every append out until it is
/// released, so it is taken in a savepoint and not held to the commit.
async fn head(handler: &Handler<'_>) -> Result<i64, Error> {
    execute(handler, "SAVEPOINT head", &[]).await?;
    let head = read_gap_safe_event_store_head(async |sql, key, table| {
        get::<Option<String>>(&one(handler, sql, &[&key, &table]).await?, 0)
    })
    .await
    .map_err(|_| Error::Database)?;
    execute(handler, "ROLLBACK TO SAVEPOINT head", &[]).await?;
    execute(handler, "RELEASE SAVEPOINT head", &[]).await?;
    Ok(head.global_position())
}

/// The whole milliseconds a JavaScript date holds of a stored time.
fn millis(at: SystemTime) -> i64 {
    let whole = |since: Duration| i64::try_from(since.as_millis()).unwrap_or(i64::MAX);
    match at.duration_since(UNIX_EPOCH) {
        Ok(since) => whole(since),
        Err(before) => -whole(before.duration()),
    }
}

fn time(at: i64) -> SystemTime {
    let from_epoch = Duration::from_millis(at.unsigned_abs());
    if at < 0 {
        UNIX_EPOCH - from_epoch
    } else {
        UNIX_EPOCH + from_epoch
    }
}

fn at(row: &Row, column: usize) -> Result<Option<i64>, Error> {
    Ok(get::<Option<SystemTime>>(row, column)?.map(millis))
}

async fn one(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Row, Error> {
    let mut rows = rows(handler, sql, params).await?.into_iter();
    rows.next().ok_or(Error::State)
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, params).await
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::State)
}
