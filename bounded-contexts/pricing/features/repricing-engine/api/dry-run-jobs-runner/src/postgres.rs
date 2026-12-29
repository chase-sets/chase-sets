//! The lane: a dry run's pages, each read, planned and stored in one transaction.
use crate::{
    health::{Contribution, Horizons, Summary},
    trace::{Traced, traced},
};
use chase_sets_pricing_economics_resolver::postgres::{TERMS, resolve_now};
use chase_sets_pricing_market_estimate_runner::postgres::DemandCurvePolicy;
use chase_sets_pricing_repricing_round_inputs::{
    Product,
    postgres::{
        Candidate, Health, INVENTORY, InForce, Loaded, candidate_products, in_force,
        load_candidate, request,
    },
};
use chase_sets_pricing_repricing_round_planner::Refusal;
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::{Done, Failed},
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Handler,
        lane::{Claim, Ended, Halt, Held, Jobs, Lane, Record, run_lane_fenced},
        steps::Steps,
    },
    time::{Parsed, parse},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    num::NonZeroU32,
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

/// The contexts a dry run reads beside Pricing's: Commercial Terms, and Inventory for
/// the names of a seller's stock.
pub const FURTHER: &[&str] = &[TERMS, INVENTORY];

/// A page with fewer products is the last.
const PRODUCTS: usize = 500;
/// How many listings' health the end of a dry run reads at a time.
const LISTINGS: i64 = 5_000;

/// Takes up a dry run that has not ended. Its time is cut to the whole milliseconds a
/// JavaScript date holds.
const START: &str = r#"UPDATE pricing_repricing_dry_runs
     SET status = 'running', updated_at = clock_timestamp()
     WHERE seller_account_id = $1 AND dry_run_id = $2 AND status <> 'completed'
     RETURNING body, replacing_policy_id, cursor,
       to_char(requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#;
const COMPLETED: &str = "SELECT summary FROM pricing_repricing_dry_runs
     WHERE seller_account_id = $1 AND dry_run_id = $2 AND status = 'completed'";
const STORE: &str = "INSERT INTO pricing_repricing_dry_run_traces
       (dry_run_id, seller_account_id, listing_id, outcome, skip_reason, flags, delta_cents,
        trace, health)
     SELECT $2, $1, trace->>'listingId', trace->>'outcome', trace->>'skipReason',
       ARRAY(SELECT jsonb_array_elements_text(trace->'flags')), delta_cents, trace, health
     FROM jsonb_to_recordset($3::text::jsonb) AS item(trace jsonb, delta_cents bigint, health jsonb)
     ON CONFLICT (dry_run_id, listing_id) DO NOTHING";
const ADVANCE: &str = "UPDATE pricing_repricing_dry_runs
     SET cursor = $3::text::jsonb, updated_at = clock_timestamp()
     WHERE seller_account_id = $1 AND dry_run_id = $2 AND status = 'running'";
/// The policies curves were built by, each with the start of its window in
/// milliseconds.
const BUILT_BY: &str = "SELECT document_id, value,
       CASE WHEN isfinite(effective_from) THEN
         (EXTRACT(EPOCH FROM date_trunc('milliseconds', effective_from)) * 1000)::bigint END
     FROM platform_policy_documents
     WHERE document_id = ANY($1::text[])";
const HEALTH: &str = "SELECT listing_id, health
     FROM pricing_repricing_dry_run_traces
     WHERE seller_account_id = $1 AND dry_run_id = $2
       AND ($3::text IS NULL OR listing_id > $3::text)
     ORDER BY listing_id
     LIMIT $4";
/// The dry run's own counts, over the listings it stored.
const COMPLETE: &str = "WITH items AS MATERIALIZED (
       SELECT outcome, skip_reason, flags, delta_cents,
         trace->>'currentPriceAmount' AS current_price_amount
       FROM pricing_repricing_dry_run_traces
       WHERE seller_account_id = $1 AND dry_run_id = $2
     ), summary AS (SELECT jsonb_build_object(
       'listingsEvaluated', (SELECT count(*) FROM items),
       'withinTolerance', (SELECT count(*) FROM items WHERE skip_reason = 'within-tolerance'),
       'outcomes', COALESCE((SELECT jsonb_object_agg(key, n) FROM
         (SELECT outcome AS key, count(*) AS n FROM items GROUP BY outcome) AS counts), '{}'),
       'skipReasons', COALESCE((SELECT jsonb_object_agg(key, n) FROM
         (SELECT skip_reason AS key, count(*) AS n FROM items WHERE skip_reason IS NOT NULL
           GROUP BY skip_reason) AS counts), '{}'),
       'flags', COALESCE((SELECT jsonb_object_agg(key, n) FROM
         (SELECT flag.key, count(*) AS n FROM items CROSS JOIN LATERAL unnest(flags) AS flag(key)
           GROUP BY flag.key) AS counts), '{}'),
       'deltaBuckets', COALESCE((SELECT jsonb_object_agg(key, n) FROM
         (SELECT CASE
             -- A rise from zero has no percentage; it counts with the largest rises.
             WHEN current_price_amount::numeric = 0 THEN 8
             ELSE width_bucket(delta_cents::numeric / current_price_amount::numeric,
               ARRAY[-20,-10,-5,-1,1,5,10,20]::numeric[])
           END AS key, count(*) AS n
           FROM items WHERE outcome = 'changed' GROUP BY key) AS counts), '{}')
     ) AS value)
     UPDATE pricing_repricing_dry_runs AS run
     SET status = 'completed', completed_at = clock_timestamp(), summary = summary.value,
       health = $3::text::jsonb, updated_at = clock_timestamp()
     FROM summary
     WHERE run.seller_account_id = $1 AND run.dry_run_id = $2 AND run.status = 'running'
     RETURNING run.summary";
const FAIL: &str = "UPDATE pricing_repricing_dry_runs
     SET status = 'failed', updated_at = clock_timestamp()
     WHERE seller_account_id = $1 AND dry_run_id = $2 AND status IN ('queued', 'running')";
/// `onClaimExhausted`'s statements, of the dry run and of its job.
pub(crate) const EXHAUST: &str = "UPDATE pricing_repricing_dry_runs
     SET status = 'failed', updated_at = clock_timestamp()
     WHERE seller_account_id = $1 AND dry_run_id = $2 AND status <> 'failed' AND consumed_at IS NULL";
pub(crate) const EXHAUSTED: &str =
    "UPDATE pricing_repricing_dry_run_jobs SET error_message = $2, progress = $3::jsonb
     WHERE job_id = $1 AND status = 'failed'";
/// What the job says of a dry run that is not there.
pub(crate) const GONE: &str = "Repricing dry run not found.";

/// The jobs this process ended for a reason their sellers are not told, for the
/// worker's log.
static STOPPED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn stopped() -> MutexGuard<'static, Vec<String>> {
    STOPPED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One leased pass of `pricing.repricing-dry-run-jobs`.
pub async fn run_dry_runs(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_lane_fenced(&DryRuns, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct DryRuns;

impl Lane for DryRuns {
    const SCHEDULE: Schedule = Schedule {
        name: "job:pricing.repricing-dry-run-jobs.lane-1",
        target: "pricing",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    const JOBS: Jobs = Jobs::new(
        "pricing_repricing_dry_run_jobs",
        "pricing_repricing_dry_run_job_events",
        &["repricing-dry-run"],
    );
    const FAILED: &'static str =
        "This preview failed. Run it again before you activate the policy.";
    /// It writes no listing and no item's stock.
    const TERMINALS: Option<&'static str> = None;

    /// Names those that `STOPPED`.
    async fn before(&self, _: &mut Steps<'_>) -> Result<Done, Error> {
        let stopped = std::mem::take(&mut *stopped());
        if stopped.is_empty() {
            return Ok(JobPass::NotDue.into());
        }
        let failed = stopped.into_iter().map(|item| Failed { item, code: None });
        let (due, ran, acted) = (0, 0, 0);
        Ok(Done {
            failed: failed.collect(),
            ..JobPass::Ran { due, ran, acted }.into()
        })
    }

    /// `processNextDryRunJob`, of the job it claims. After an error that passes the dry
    /// run keeps the place it reached. Any other ends it with its job.
    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let own = Named::read(&claim.job().payload)?;
        let done = run(claim, &own).await;
        if let Err(Halt::Error(Error::Handler | Error::State)) = done {
            claim
                .on(async |held: &mut Held<'_, '_>| {
                    own.write(held, FAIL, &[]).await?;
                    held.fail(&failed(), Self::FAILED).await
                })
                .await?;
            stopped().push(own.id);
            // The claim ended with the job.
            return Err(Halt::Lost);
        }
        if let Err(Halt::Fail(_)) = done {
            stopped().push(own.id);
        }
        done
    }

    /// Nobody else ends the dry run.
    async fn exhausted(&self, handler: &mut Handler<'_>, job: &Record) -> Result<(), Error> {
        if let Ok(own) = Named::read(&job.payload) {
            own.write(handler, EXHAUST, &[]).await?;
        }
        let statement = handler.prepare(EXHAUSTED).await?;
        handler
            .execute(&statement, &[&job.id, &Self::FAILED, &failed()])
            .await?;
        Ok(())
    }

    fn failed(&self, _: &Record, _: &str) -> Value {
        failed()
    }
}

fn failed() -> Value {
    json!({ "phase": "failed" })
}

/// A dry run by its seller and its id, which each of its statements binds first.
struct Named {
    seller: String,
    id: String,
}

type Params<'a> = &'a [&'a (dyn ToSql + Sync)];

impl Named {
    fn read(payload: &Value) -> Result<Self, Error> {
        let text = |name: &str| payload[name].as_str().map(str::to_owned);
        Ok(Self {
            seller: text("sellerAccountId").ok_or(Error::Handler)?,
            id: text("dryRunId").ok_or(Error::Handler)?,
        })
    }

    fn bound<'a>(&'a self, more: Params<'a>) -> Vec<&'a (dyn ToSql + Sync)> {
        let mut params: Vec<&(dyn ToSql + Sync)> = vec![&self.seller, &self.id];
        params.extend(more);
        params
    }

    async fn rows(
        &self,
        handler: &Handler<'_>,
        sql: &'static str,
        more: Params<'_>,
    ) -> Result<Vec<Row>, Error> {
        let statement = handler.prepare(sql).await?;
        handler.query(&statement, &self.bound(more)).await
    }

    async fn write(
        &self,
        handler: &Handler<'_>,
        sql: &'static str,
        more: Params<'_>,
    ) -> Result<u64, Error> {
        let statement = handler.prepare(sql).await?;
        handler.execute(&statement, &self.bound(more)).await
    }
}

/// What every page of a dry run goes by.
struct DryRun {
    candidate: Candidate,
    /// The instant it was asked for, at which every page captures.
    at: String,
    ms: i64,
    policies: InForce,
}

/// Goes through the products that are left, as far as one slice comes, and ends the
/// job after the last.
async fn run(claim: &mut Claim<'_, '_>, own: &Named) -> Result<Ended, Halt> {
    // The policies stay those of the job's first start, whichever pass goes on with it.
    let started = claim.job().started_at.clone().ok_or(Error::State)?;
    let start = async |held: &mut Held<'_, '_>| Ok(start(held, own, &started).await?);
    let Some((dry_run, mut cursor)) = claim.on(start).await? else {
        return claim
            .on(async |held: &mut Held<'_, '_>| {
                let rows = own.rows(held, COMPLETED, &[]).await?;
                if rows.is_empty() {
                    // Nothing can bring it back, so its job must not come up again.
                    return Err(Halt::Fail(GONE.into()));
                }
                end(held, &rows).await
            })
            .await;
    };
    loop {
        let after = cursor.as_ref();
        let products = claim
            .on(async |held: &mut Held<'_, '_>| Ok(page(held, own, &dry_run, after).await?))
            .await?;
        let last = products.len() < PRODUCTS;
        cursor = products.into_iter().next_back();
        if last {
            break;
        }
        claim.check()?;
    }
    claim.check()?;
    claim
        .on(async |held: &mut Held<'_, '_>| {
            let health = summarized(held, own, &dry_run).await?;
            let health = health.as_ref().map(js::stringify);
            let rows = own.rows(held, COMPLETE, &[&health]).await?;
            end(held, &rows).await
        })
        .await
}

/// Ends the job with the summary its dry run has.
async fn end(held: &mut Held<'_, '_>, rows: &[Row]) -> Result<Ended, Halt> {
    let summary: Value = column(rows.first().ok_or(Error::Handler)?, 0)?;
    held.complete(&json!({ "phase": "completed" }), &summary)
        .await
}

/// None for a dry run that is completed, whose job is not.
async fn start(
    handler: &Handler<'_>,
    own: &Named,
    started: &str,
) -> Result<Option<(DryRun, Option<Product>)>, Error> {
    let rows = own.rows(handler, START, &[]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let (body, replacing): (Value, Option<String>) = (column(row, 0)?, column(row, 1)?);
    let cursor: Option<Value> = column(row, 2)?;
    let cursor = cursor.map(serde_json::from_value).transpose();
    let at: String = column(row, 3)?;
    let dry_run = DryRun {
        candidate: Candidate::new(&own.seller, &body, replacing.as_deref()),
        ms: milliseconds(&at).ok_or(Error::Handler)?,
        at,
        policies: in_force(handler, started).await?,
    };
    Ok(Some((dry_run, cursor.map_err(|_| Error::Handler)?)))
}

/// Traces the listings of the next products, and returns those.
async fn page(
    handler: &Handler<'_>,
    own: &Named,
    dry_run: &DryRun,
    after: Option<&Product>,
) -> Result<Vec<Product>, Error> {
    let DryRun {
        candidate,
        at,
        policies,
        ..
    } = dry_run;
    let products = candidate_products(handler, candidate, after).await?;
    let Some(last) = products.last() else {
        return Ok(products);
    };
    let by = (&policies.engine).into();
    let private = &policies.private;
    let rounds = load_candidate(handler, &products, at, &by, private, candidate).await?;
    // The one policy cannot price some listing of its own.
    if rounds.iter().any(|(own, _)| !own.withheld.is_empty()) {
        return Err(Error::Handler);
    }
    let plan = |(loaded, _): &(Loaded, Health)| traced(&loaded.round, at, &by.plan);
    let traced = rounds.iter().map(plan).collect::<Result<Vec<_>, _>>();
    let traced = traced.map_err(refused)?;
    let health = contributions(handler, dry_run, &products, &rounds, &traced).await?;
    let stored = traced.iter().flatten().zip(&health).map(|(own, health)| {
        json!({
            "trace": own.trace,
            "delta_cents": own.delta.map(|cents| cents.to_string()),
            "health": health,
        })
    });
    let stored = js::stringify(&stored.collect());
    own.write(handler, STORE, &[&stored]).await?;
    let cursor = js::stringify(&json!(last));
    match own.write(handler, ADVANCE, &[&cursor]).await? {
        0 => Err(Error::Handler),
        _ => Ok(products),
    }
}

/// `buildHealthContributions` of the listings of a page, in its order.
async fn contributions(
    handler: &Handler<'_>,
    dry_run: &DryRun,
    products: &[Product],
    rounds: &[(Loaded, Health)],
    traced: &[Vec<Traced>],
) -> Result<Vec<Contribution>, Error> {
    let horizons = horizons(handler, rounds).await?;
    let mut all = Vec::new();
    // The listings whose Economics the round did not need, with their valuation.
    let (mut left, mut requests) = (Vec::new(), Vec::new());
    for ((product, (loaded, health)), traced) in products.iter().zip(rounds).zip(traced) {
        let round = &loaded.round;
        let stored = round.json()["listings"].as_array().ok_or(Error::State)?;
        for ((listing, stored), own) in round.listings.iter().zip(stored).zip(traced) {
            let curve = health.curve.as_ref();
            let mut added =
                Contribution::new(listing, &own.effective, curve, &horizons, dry_run.ms)
                    .map_err(refused)?;
            if added.modeled.is_some() {
                let item = stored["inventoryItemId"].as_str();
                let asked = request(round, listing, product, item.unwrap_or_default());
                match (health.economics.get(&listing.listing_id), item) {
                    (None, Some(_)) => {
                        left.push(all.len());
                        requests.push(asked);
                    }
                    (resolved, _) => added.cost(resolved, &asked.unit_price).map_err(refused)?,
                }
            }
            all.push(added);
        }
    }
    if !requests.is_empty() {
        let resolved = resolve_now(handler, &dry_run.at, &requests).await?;
        for ((place, asked), resolution) in left.into_iter().zip(&requests).zip(resolved) {
            let resolution = resolution.map_err(|_| Error::Handler)?;
            all[place]
                .cost(Some(&resolution), &asked.unit_price)
                .map_err(refused)?;
        }
    }
    Ok(all)
}

/// The horizons of the policies the curves of a page were built by. A curve that names
/// none, or one that is not there as it was, has none.
async fn horizons(
    handler: &Handler<'_>,
    rounds: &[(Loaded, Health)],
) -> Result<HashMap<String, Horizons>, Error> {
    let curves = rounds
        .iter()
        .filter_map(|(_, health)| health.curve.as_ref());
    let revisions: BTreeSet<_> = curves
        .filter_map(|curve| curve.json()["policyRevisionId"].as_str())
        .collect();
    let named = revisions.into_iter().filter_map(|revision| {
        let (document, from) = revision.split_once(':')?;
        let from = milliseconds(from).filter(|_| document.starts_with("pol_"))?;
        Some((revision, document, from))
    });
    let named: Vec<_> = named.collect();
    let mut found = HashMap::new();
    if named.is_empty() {
        return Ok(found);
    }
    let documents: BTreeSet<_> = named.iter().map(|(_, document, _)| *document).collect();
    let documents: Vec<_> = documents.into_iter().collect();
    let statement = handler.prepare(BUILT_BY).await?;
    for row in handler.query(&statement, &[&documents]).await? {
        let (document, from): (&str, Option<i64>) = (column(&row, 0)?, column(&row, 2)?);
        let of = named
            .iter()
            .filter(|own| own.1 == document && Some(own.2) == from);
        for (revision, ..) in of {
            let value: Value = column(&row, 1)?;
            let policy = DemandCurvePolicy::decode(&value).ok_or(Error::Handler)?;
            let own = Horizons {
                slow: policy.history_days as f64,
                hopeless: policy.hopeless_days,
            };
            found.insert((*revision).to_owned(), own);
        }
    }
    Ok(found)
}

/// `summarizeHealth` of the whole dry run. None where a listing was traced before
/// dry runs had it.
async fn summarized(
    handler: &Handler<'_>,
    own: &Named,
    dry_run: &DryRun,
) -> Result<Option<Value>, Error> {
    let mut summary = Summary::default();
    let mut after: Option<String> = None;
    loop {
        let rows = own.rows(handler, HEALTH, &[&after, &LISTINGS]).await?;
        for row in &rows {
            let health: Option<Value> = column(row, 1)?;
            let Some(health) = health else {
                return Ok(None);
            };
            let health = serde_json::from_value(health).map_err(|_| Error::Handler)?;
            summary.add(&health, dry_run.ms).map_err(refused)?;
        }
        match rows.last() {
            Some(row) if rows.len() as i64 == LISTINGS => after = Some(column(row, 0)?),
            _ => return Ok(Some(summary.json(&dry_run.at))),
        }
    }
}

/// The incumbent throws here, or answers from a form this port does not know.
fn refused(_: Refusal) -> Error {
    Error::Handler
}

fn milliseconds(time: &str) -> Option<i64> {
    match parse(time) {
        Parsed::Ms(at) => Some(at),
        _ => None,
    }
}

/// A column that cannot be read is the database's failure, after which the job is
/// tried again.
fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::Database)
}
