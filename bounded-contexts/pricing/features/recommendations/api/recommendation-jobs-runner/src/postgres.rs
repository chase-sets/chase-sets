//! The lane: its statements and transactions.
use crate::{
    apply::{TOLD, dismissed_message},
    recommendation::{Refused, Stream, stream},
    refresh::{Candidate, Counts, Step, Unread, left},
};
use chase_sets_marketplace_listing_command_runner::postgres::{TARGET as MARKETPLACE, TERMS};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::Done,
};
use chase_sets_projection_runner::{
    postgres::{
        Handler,
        append::{Context, Decided, now},
        lane::{
            Claim, DurableJobStatus, Ended, Halt, Held, Jobs, Lane, Parent, Record, Unit, UnitEnd,
            UnitState, Units, run_lane_fenced,
        },
        row::node_row,
    },
    time::{Parsed, parse},
};
use serde_json::{Map, Value, json};
use std::{collections::HashMap, num::NonZeroU32, time::Duration};
use tokio_postgres::{Row, types::FromSql};

mod apply;

/// `listRefreshCandidates`' statement of a seller's listings, in an order of its
/// own.
pub(crate) const LISTED: &str = "SELECT
       CASE
         WHEN listing.status = 'active' THEN 'active-listing-price-update'
         ELSE 'draft-listing-price-update'
       END AS action_type,
       listing.seller_account_id,
       listing.catalog_catalog_item_id,
       listing.product_id,
       listing.listing_id,
       listing.inventory_item_id,
       listing.price_amount::text AS current_price_amount,
       listing.price_currency_code AS current_price_currency_code,
       listing.last_stream_version AS current_price_source_version,
       listing.quantity_cap,
       estimate.amount::text AS market_estimate_amount,
       UPPER(estimate.currency_code) AS market_estimate_currency_code,
       estimate.fresh_until AS market_estimate_fresh_until,
       competitor.amount AS competitor_price_amount,
       CASE WHEN competitor.amount IS NULL THEN NULL ELSE listing.price_currency_code END AS competitor_price_currency_code,
       offer.amount AS offer_price_amount,
       CASE WHEN offer.amount IS NULL THEN NULL ELSE listing.price_currency_code END AS offer_price_currency_code
     FROM pricing_market_listing_inputs AS listing
     LEFT JOIN pricing_market_price_estimates AS estimate
       ON estimate.catalog_catalog_item_id = listing.catalog_catalog_item_id
      AND estimate.product_id = listing.product_id
      AND UPPER(estimate.currency_code) = listing.price_currency_code
     LEFT JOIN LATERAL (
         SELECT MIN(other.price_amount)::text AS amount
         FROM pricing_market_listing_inputs AS other
         WHERE other.catalog_catalog_item_id = listing.catalog_catalog_item_id
           AND other.product_id = listing.product_id
           AND other.status = 'active'
           AND other.seller_account_id <> listing.seller_account_id
           AND other.price_currency_code = listing.price_currency_code
           AND other.last_stream_version > 0
     ) AS competitor ON true
     LEFT JOIN LATERAL (
         SELECT MAX(candidate.price_amount)::text AS amount
         FROM pricing_buyer_offer_inputs AS candidate
         WHERE candidate.catalog_catalog_item_id = listing.catalog_catalog_item_id
           AND candidate.product_id = listing.product_id
           AND candidate.status = 'submitted'
           AND candidate.price_currency_code = listing.price_currency_code
           AND candidate.last_stream_version > 0
     ) AS offer ON true
     WHERE listing.seller_account_id = $1
       AND listing.status IN ('active', 'draft')
     ORDER BY listing.listing_id";

/// Its statement of the stock the seller has not listed, in an order of its own.
pub(crate) const UNLISTED: &str = "SELECT
       item.seller_account_id,
       item.catalog_catalog_item_id,
       item.product_id,
       item.item_id AS inventory_item_id,
       GREATEST(
         item.total_quantity
           - COALESCE(active_holds.held_quantity, 0)
           - COALESCE(active_listings.listed_quantity, 0),
         0
       )::integer AS available_quantity,
       estimate.amount::text AS market_estimate_amount,
       UPPER(estimate.currency_code) AS market_estimate_currency_code,
       estimate.fresh_until AS market_estimate_fresh_until,
       competitor.amount AS competitor_price_amount,
       competitor.currency_code AS competitor_price_currency_code,
       offer.amount AS offer_price_amount,
       offer.currency_code AS offer_price_currency_code
     FROM pricing_inventory_item_inputs AS item
     LEFT JOIN pricing_market_price_estimates AS estimate
       ON estimate.catalog_catalog_item_id = item.catalog_catalog_item_id
      AND estimate.product_id = item.product_id
     LEFT JOIN LATERAL (
         SELECT MIN(other.price_amount)::text AS amount,
                MIN(other.price_currency_code) AS currency_code
         FROM pricing_market_listing_inputs AS other
         WHERE other.catalog_catalog_item_id = item.catalog_catalog_item_id
           AND other.product_id = item.product_id
           AND other.status = 'active'
           AND other.seller_account_id <> item.seller_account_id
           AND other.price_currency_code IS NOT NULL
           AND other.last_stream_version > 0
         HAVING COUNT(DISTINCT other.price_currency_code) = 1
     ) AS competitor ON true
     LEFT JOIN LATERAL (
         SELECT MAX(candidate.price_amount)::text AS amount,
                MIN(candidate.price_currency_code) AS currency_code
         FROM pricing_buyer_offer_inputs AS candidate
         WHERE candidate.catalog_catalog_item_id = item.catalog_catalog_item_id
           AND candidate.product_id = item.product_id
           AND candidate.status = 'submitted'
           AND candidate.price_currency_code IS NOT NULL
           AND candidate.last_stream_version > 0
         HAVING COUNT(DISTINCT candidate.price_currency_code) = 1
     ) AS offer ON true
     LEFT JOIN (
       SELECT item_id, SUM(quantity)::integer AS held_quantity
       FROM pricing_inventory_hold_inputs
       WHERE status = 'active'
       GROUP BY item_id
     ) AS active_holds ON active_holds.item_id = item.item_id
     LEFT JOIN (
       SELECT inventory_item_id, SUM(quantity_cap)::integer AS listed_quantity
       FROM pricing_market_listing_inputs
       WHERE status IN ('active', 'draft')
         AND inventory_item_id IS NOT NULL
       GROUP BY inventory_item_id
     ) AS active_listings ON active_listings.inventory_item_id = item.item_id
     WHERE item.seller_account_id = $1
     ORDER BY item.item_id";

/// Each stream whole or from its last proposal on, which sets all that a command
/// asks of a recommendation.
const STREAMS: &str =
    "SELECT event.stream_id, event.stream_version, event.event_type, event.payload, event.global_position,
       (EXTRACT(EPOCH FROM date_trunc('milliseconds', event.recorded_at)) * 1000)::bigint
     FROM unnest($1::text[]) AS asked(stream_id)
     LEFT JOIN LATERAL (
       SELECT proposed.stream_version
       FROM event_store_events AS proposed
       WHERE NOT $2
         AND proposed.stream_id = asked.stream_id
         AND proposed.event_type = 'pricing.recommendation.proposed'
       ORDER BY proposed.stream_version DESC
       LIMIT 1
     ) AS opening ON true
     JOIN event_store_events AS event
       ON event.stream_id = asked.stream_id
      AND event.stream_version >= COALESCE(opening.stream_version, 1)
     ORDER BY event.stream_id, event.stream_version";

/// A recommendation a seller may still dismiss, as `listAccountRecommendationsByIds`
/// and `isSettled` find it. Its feed has one row for each page.
const OPEN: &str = "SELECT FROM pricing_recommendation_pages
     WHERE recommendation_id = $1 AND seller_account_id = $2 AND status IN ('proposed', 'failed')";

/// How many units a job has, how many of them ended, and how many of those
/// dismissed one, failed or found it settled.
const UNITS: &str = "SELECT COUNT(*),
       COUNT(*) FILTER (WHERE ended),
       COUNT(*) FILTER (WHERE ended AND result->>'status' = 'dismissed'),
       COUNT(*) FILTER (WHERE ended AND result->>'status' = 'failed'),
       COUNT(*) FILTER (WHERE ended AND result->>'status' = 'skipped')
     FROM pricing_recommendation_work_units,
       LATERAL (SELECT state IN ('completed', 'failed', 'skipped')) AS unit(ended)
     WHERE job_id = $1";

/// The contexts an apply works on beside Pricing's.
pub const FURTHER: &[&str] = &[MARKETPLACE, TERMS];

/// How many candidates or recommendations a transaction serves after the first,
/// and so how often a job saves how far it has come: the incumbent's
/// `minCompletedDelta`.
const CHUNK: usize = 10;

/// One leased pass of `pricing.recommendation-jobs`.
pub async fn run_recommendations(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_lane_fenced(&Recommendations, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct Recommendations;

impl Lane for Recommendations {
    const SCHEDULE: Schedule = Schedule {
        name: "job:pricing.recommendation-jobs.lane-1",
        target: "pricing",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    const JOBS: Jobs = Jobs {
        units: Some(Units {
            table: "pricing_recommendation_work_units",
            kinds: &["dismiss"],
            workflow_limit: 1,
            job_limit: 1,
        }),
        snapshot,
        ..Jobs::new(
            "pricing_recommendation_jobs",
            "pricing_recommendation_job_events",
            &["refresh", "apply", "apply-approved"],
        )
    };
    const FAILED: &'static str = "We couldn't finish refreshing these. Try again.";
    const TERMINALS: Option<&'static str> = Some(MARKETPLACE);

    /// `processNextRecommendationJob`, of a job it claims whole.
    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let record = claim.job().clone();
        let job = Whole::read(&record)?;
        if !job.begun() {
            let message = "Processing recommendation job.";
            let started = progress("processing", 0, job.asked.len(), message);
            claim
                .on(async |held: &mut Held<'_, '_>| held.save(&started, None).await)
                .await?;
        }
        match text(&record.payload, "action")? {
            "apply" => apply::apply(claim, &job).await,
            "refresh" => refresh(claim, &job).await,
            _ => Err(Error::State.into()),
        }
    }

    /// `dismissRecommendations` of the one its unit names.
    async fn unit(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let job = claim.job().clone();
        let context = context(&job)?;
        let seller = text(&job.payload, "accountId")?;
        let payload = claim.unit().map(|unit| unit.payload.clone());
        let payload = payload.ok_or(Error::State)?;
        let id = text(&payload, "recommendationId")?;
        claim
            .on(async |held: &mut Held<'_, '_>| {
                let open = held.prepare(OPEN).await?;
                let (state, said) = if held.query(&open, &[&id, &seller]).await?.is_empty() {
                    (UnitState::Skipped, "skipped")
                } else {
                    dismiss(held, &context, id).await?;
                    (UnitState::Completed, "dismissed")
                };
                let result = outcome(id, said, None);
                let end = UnitEnd {
                    state,
                    result: Some(&result),
                    message: None,
                };
                held.finish(self, end).await
            })
            .await
    }

    /// `pricingDismissParentUpdateFromWorkUnits`: complete once every unit ended,
    /// however they did.
    async fn parent(&self, held: &mut Held<'_, '_>, _: UnitState) -> Result<Parent, Halt> {
        let statement = held.prepare(UNITS).await?;
        let rows = held.query(&statement, &[&held.job().id]).await?;
        let row = rows.first().ok_or(Error::State)?;
        let count = |at| column::<i64>(row, at);
        let (units, ended) = (count(0)?, count(1)?);
        let (dismissed, failed, settled) = (count(2)?, count(3)?, count(4)?);
        let saved = held.job().progress.get("total").and_then(Value::as_i64);
        let total = units.max(saved.unwrap_or(0));
        let mut result = json!({ "dismissedCount": dismissed });
        for (name, count) in [("failedCount", failed), ("alreadyHandledCount", settled)] {
            if count > 0 {
                result[name] = json!(count);
            }
        }
        let (progress, status) = if total > 0 && ended >= total {
            let message = dismissed_message(dismissed, failed, settled);
            let progress = progress("completed", ended, total, &message);
            (progress, DurableJobStatus::Completed)
        } else {
            let message = "Dismissing recommendations.";
            let progress = progress("processing", ended, total, message);
            (progress, DurableJobStatus::Running)
        };
        Ok(Parent {
            progress,
            result: Some(result),
            status,
        })
    }

    /// `JOB_STOPPED`, whose dismissals end with their units.
    fn stopped(&self, job: &Record) -> &'static str {
        match text(&job.payload, "action") {
            Ok("apply") => apply::STOPPED,
            _ => Self::FAILED,
        }
    }

    /// `DISMISS_FAILED`.
    fn unit_stopped(&self, _: &Record) -> &'static str {
        "We couldn't dismiss this one. Try again."
    }

    /// As it was queued, whatever it had saved since.
    fn failed(&self, job: &Record, message: &str) -> Value {
        let asked = job.payload.get("recommendationIds");
        let asked = asked.and_then(Value::as_array).map_or(0, Vec::len);
        progress("failed", 0, asked, message)
    }

    fn unit_failed(&self, unit: &Unit, message: &str) -> Option<Value> {
        let id = unit.payload.get("recommendationId")?.as_str()?;
        Some(outcome(id, "failed", Some(message)))
    }
}

/// `toPricingRecommendationJobStatus`, without whom the lane remembers to have told.
fn snapshot(job: &Record) -> Value {
    let mut shown = job.public();
    shown["jobKind"] = job.payload["action"].clone();
    if let Some(progress) = shown["progress"].as_object_mut() {
        progress.remove(TOLD);
    }
    shown
}

/// A job the lane claimed whole, as its transactions share it.
struct Whole<'a> {
    record: &'a Record,
    context: Context,
    seller: &'a str,
    /// The recommendations its asker named, by which its last progress counts.
    asked: Vec<&'a str>,
}

impl<'a> Whole<'a> {
    fn read(record: &'a Record) -> Result<Self, Halt> {
        let context = context(record)?;
        let seller = text(&record.payload, "accountId")?;
        let asked = record.payload.get("recommendationIds");
        let asked = asked.and_then(Value::as_array).ok_or(Error::State)?;
        let asked: Option<_> = asked.iter().map(Value::as_str).collect();
        Ok(Self {
            record,
            context,
            seller,
            asked: asked.ok_or(Error::State)?,
        })
    }

    /// Whether an earlier slice started it, or a worker that lost it.
    fn begun(&self) -> bool {
        self.record.progress.get("phase") == Some(&json!("processing"))
    }

    /// Saves that it has done so many of so many.
    async fn save(
        &self,
        held: &mut Held<'_, '_>,
        (completed, total): (usize, usize),
        message: &str,
        result: &Value,
    ) -> Result<(), Halt> {
        let saved = progress("processing", completed, total, message);
        held.save(&saved, Some(result)).await
    }

    async fn complete(
        &self,
        held: &mut Held<'_, '_>,
        message: &str,
        result: &Value,
    ) -> Result<Ended, Halt> {
        let asked = self.asked.len();
        let completed = progress("completed", asked, asked, message);
        held.complete(&completed, result).await
    }
}

/// `refreshRecommendations`.
async fn refresh(claim: &mut Claim<'_, '_>, job: &Whole<'_>) -> Result<Ended, Halt> {
    let (begun, now) = (job.begun(), now()?);
    let (steps, mut counts) = claim
        .on(async |held: &mut Held<'_, '_>| {
            let steps = steps(held, job.seller, &now).await?;
            if !begun {
                return Ok((steps, Counts::default()));
            }
            let streams = streams(held, &steps).await?;
            // The database's clock stamped the job's start and a worker's the
            // proposals, so the two may be a minute apart.
            let since = milliseconds(job.record.started_at.as_deref())? - 60_000;
            Ok(left(steps, &streams, &now, since))
        })
        .await?;
    let refresh = Refresh {
        job,
        now,
        total: counts.completed + steps.len(),
    };
    let mut rest = steps.as_slice();
    let mut size = if begun { CHUNK } else { 1 };
    loop {
        let (chunk, after) = rest.split_at(size.min(rest.len()));
        let (full, last) = (chunk.len() == size, after.is_empty());
        let (served, ended) = claim
            .on(async |held: &mut Held<'_, '_>| {
                refresh.serve(held, chunk, counts, full, last).await
            })
            .await?;
        if let Some(ended) = ended {
            return ended;
        }
        (rest, counts, size) = (after, served, CHUNK);
        claim.check()?;
    }
}

/// What the transactions of a refresh share.
struct Refresh<'a> {
    job: &'a Whole<'a>,
    /// When it, or this slice of it, read what it goes by.
    now: String,
    total: usize,
}

impl Refresh<'_> {
    /// Serves some of the candidates in one transaction, saves how far the job has
    /// come after a full chunk, and ends with the last or at the first proposal its
    /// stream refuses. What was proposed before that one stands.
    async fn serve(
        &self,
        held: &mut Held<'_, '_>,
        steps: &[Step],
        mut counts: Counts,
        full: bool,
        last: bool,
    ) -> Result<(Counts, Option<Result<Ended, Halt>>), Halt> {
        let mut streams = streams(held, steps).await?;
        for step in steps {
            if let Step::Propose(proposal) = step {
                let name = stream(&proposal.recommendation);
                let held_stream = streams.entry(name.clone()).or_default();
                match held_stream.recommendation.propose(proposal, &self.now) {
                    Ok(None) => {}
                    Ok(Some((kind, payload))) => {
                        let event = [Decided { kind, payload }];
                        let loaded = held_stream.version;
                        let context = &self.job.context;
                        held.append(context, &name, loaded, &event).await?;
                        held_stream.follow(loaded + 1, kind, &event[0].payload);
                    }
                    Err(Refused) => return Ok((counts, Some(Err(Error::Handler.into())))),
                }
            }
            counts.add(step);
        }
        let result = counts.result();
        if full && let Some(step) = steps.last() {
            let come = (counts.completed, self.total);
            self.job.save(held, come, step.message(), &result).await?;
        }
        if !last {
            return Ok((counts, None));
        }
        let ended = self.job.complete(held, "Suggestions refreshed.", &result);
        Ok((counts, Some(Ok(ended.await?))))
    }
}

/// Appends the dismissal of a recommendation that was not dismissed yet.
async fn dismiss(handler: &mut Handler<'_>, context: &Context, id: &str) -> Result<(), Halt> {
    let name = stream(id);
    let mut streams = folded(handler, vec![name.clone()], false).await?;
    let held = streams.remove(&name).unwrap_or_default();
    let held = held.ok_or(Error::State)?;
    let event = held.recommendation.dismiss(&now()?);
    if let Some((kind, payload)) = event.map_err(|Refused| Error::Handler)? {
        let event = [Decided { kind, payload }];
        handler.append(context, &name, held.version, &event).await?;
    }
    Ok(())
}

/// What there is to do for each of a seller's listings, and then for each item
/// with stock left to list.
async fn steps(handler: &Handler<'_>, seller: &str, now: &str) -> Result<Vec<Step>, Error> {
    type Read = fn(&Map<String, Value>, &str) -> Result<Option<Candidate>, Unread>;
    let reads: [(&'static str, Read); 2] =
        [(LISTED, Candidate::listed), (UNLISTED, Candidate::unlisted)];
    let mut steps = Vec::new();
    for (sql, read) in reads {
        let statement = handler.prepare(sql).await?;
        for row in handler.query(&statement, &[&seller]).await? {
            let candidate = read(&node_row(&row)?, now).map_err(|Unread| Error::State)?;
            steps.extend(candidate.map(|candidate| candidate.step()));
        }
    }
    Ok(steps)
}

/// The streams that steps propose on, by name, without those that have no facts.
async fn streams(handler: &Handler<'_>, steps: &[Step]) -> Result<HashMap<String, Stream>, Error> {
    let mut names: Vec<_> = steps.iter().filter_map(Step::stream).collect();
    names.sort();
    names.dedup();
    let streams = folded(handler, names, false).await?.into_iter();
    let read = streams.map(|(name, held)| Some((name, held?)));
    read.collect::<Option<_>>().ok_or(Error::State)
}

/// Streams by name, each of them asked for once, `whole` or as far as a command
/// needs. None is one with a fact that cannot be read. It never will be, because a
/// stored fact does not change.
async fn folded(
    handler: &Handler<'_>,
    names: Vec<String>,
    whole: bool,
) -> Result<HashMap<String, Option<Stream>>, Error> {
    let mut streams = HashMap::new();
    if names.is_empty() {
        return Ok(streams);
    }
    let statement = handler.prepare(STREAMS).await?;
    for row in handler.query(&statement, &[&names, &whole]).await? {
        let name: String = column(&row, 0)?;
        let kind: &str = column(&row, 2)?;
        let entry = streams.entry(name).or_insert(Some(Stream::default()));
        let Some(stream) = entry else { continue };
        let data = row.try_get(3).unwrap_or(Value::Null);
        if data.is_object() && stream.follow(column(&row, 1)?, kind, &data) {
            stream.note(kind, column(&row, 4)?, column(&row, 5)?);
        } else {
            *entry = None;
        }
    }
    Ok(streams)
}

/// A column that cannot be read is the database's failure, after which its job or unit
/// is tried again.
fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::Database)
}

/// A time of a job's.
fn milliseconds(time: Option<&str>) -> Result<i64, Error> {
    match time.map(parse) {
        Some(Parsed::Ms(at)) => Ok(at),
        _ => Err(Error::State),
    }
}

/// The context a job was asked in, which what it appends carries.
fn context(job: &Record) -> Result<Context, Error> {
    job.context().ok_or(Error::State)
}

fn text<'a>(of: &'a Value, name: &str) -> Result<&'a str, Error> {
    of.get(name).and_then(Value::as_str).ok_or(Error::State)
}

/// `pricingJobProgress`.
fn progress(
    phase: &str,
    completed: impl Into<Value>,
    total: impl Into<Value>,
    message: &str,
) -> Value {
    let (completed, total) = (completed.into(), total.into());
    json!({ "phase": phase, "completed": completed, "total": total, "message": message })
}

/// `PricingRecommendationWorkUnitResult`.
fn outcome(id: &str, status: &str, message: Option<&str>) -> Value {
    json!({ "recommendationId": id, "status": status, "message": message })
}
