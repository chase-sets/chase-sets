//! `pricing.repricing-activity-digest`: once a UTC day has closed, one request per
//! seller for the digest of what repricing did that day, and the compaction of
//! the listing facts whose days are digested.
use crate::{CHECKPOINT, EVALUATED};
use chase_sets_event_core_postgres_read_model::read_gap_safe_event_store_head;
use chase_sets_projection_runner::{
    postgres::{
        Audit, Endpoint, Error, Handler,
        append::{Context, Decided, now},
        job::{Job, JobPass, Schedule, run_job_fenced},
        row::node_row,
    },
    time::{Parsed, iso, parse},
};
use serde_json::{Map, Value, json};
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::Duration;
use tokio_postgres::Row;
use tokio_postgres::types::{FromSql, ToSql};

const DAY_MS: i64 = 86_400_000;
/// How long a digested fact is kept.
const RETAIN_MS: i64 = 90 * DAY_MS;
pub(crate) const POLICY_KEY: &str = "pricing.repricing-management";
pub(crate) const REQUESTED: &str = "pricing.repricing-activity.digest-requested";
pub(crate) const STREAM: &str = "pricing.repricing-activity-digest-";

/// The first of `listActivePolicyDocuments`' candidates whose window covers the
/// pass's time, each bound cut to the whole milliseconds a JavaScript date
/// holds. An infinite bound is no date, so no window with one covers anything.
const POLICY: &str = "SELECT value FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND isfinite(effective_from)
       AND date_trunc('milliseconds', effective_from) <= $2::text::timestamptz
       AND (effective_until IS NULL
         OR isfinite(effective_until) AND $2::text::timestamptz < date_trunc('milliseconds', effective_until))
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC
     LIMIT 1";
pub(crate) const NEWEST: &str =
    "SELECT window_day::text, assigned_floor::text FROM pricing_repricing_digest_windows
     ORDER BY window_day DESC LIMIT 1";
pub(crate) const PENDING: &str = "SELECT window_day::text FROM pricing_repricing_digest_windows
       WHERE kind = 'day' AND emitted_at IS NULL ORDER BY window_day";
pub(crate) const BASELINE: &str = "INSERT INTO pricing_repricing_digest_windows
           (window_day, kind, assigned_floor, captured_at, emitted_at, updated_at)
         VALUES ($1::text::date, 'baseline', $2::bigint, $3::text::timestamptz, $3::text::timestamptz, $3::text::timestamptz)
         ON CONFLICT DO NOTHING";
pub(crate) const CLAIM: &str = "INSERT INTO pricing_repricing_digest_windows
             (window_day, kind, assigned_floor, captured_at, updated_at)
           VALUES ($1::text::date, 'day', $2::bigint, $3::text::timestamptz, $3::text::timestamptz)
           ON CONFLICT DO NOTHING";
pub(crate) const MEMBERS: &str = "INSERT INTO pricing_repricing_digest_window_members (global_position, window_day)
           SELECT global_position, $1::text::date FROM event_store_events
           WHERE event_type = 'pricing.repricing-policy.evaluated'
             AND global_position > $2::bigint AND global_position <= $3::bigint
             AND recorded_at < $4::text::timestamptz
           ON CONFLICT DO NOTHING";
pub(crate) const FLOOR: &str = "UPDATE pricing_repricing_digest_windows SET assigned_floor = COALESCE(
             (SELECT min(global_position) - 1 FROM event_store_events
              WHERE event_type = 'pricing.repricing-policy.evaluated'
                AND global_position > $2::bigint AND global_position <= $3::bigint
                AND recorded_at >= $4::text::timestamptz), $3::bigint), updated_at = $5::text::timestamptz
           WHERE window_day = $1::text::date AND kind = 'day' AND assigned_floor = $2::bigint
             AND captured_at = $5::text::timestamptz AND emitted_at IS NULL";
pub(crate) const LOCK_WINDOW: &str = "SELECT window_day FROM pricing_repricing_digest_windows
           WHERE window_day = $1::text::date AND emitted_at IS NULL FOR UPDATE";
pub(crate) const LAST_MEMBER: &str = "SELECT COALESCE(max(global_position), 0)::text AS position
           FROM pricing_repricing_digest_window_members WHERE window_day = $1::text::date";
/// `loadSubscriptionCheckpoint`.
pub(crate) const POSITION: &str = "SELECT last_global_position::text FROM event_subscription_checkpoints
     WHERE checkpoint_key = $1";
pub(crate) const INCOMPLETE: &str = "SELECT EXISTS (
             SELECT 1 FROM pricing_repricing_digest_window_members AS member
             WHERE member.window_day = $1::text::date AND NOT EXISTS (
               SELECT 1 FROM event_store_events AS event
               JOIN pricing_repricing_policy_evaluations AS evaluation
                 ON evaluation.evaluation_id = event.payload->>'evaluationId'
               WHERE event.global_position = member.global_position
                 AND event.event_type = 'pricing.repricing-policy.evaluated'
             )
           ) AS incomplete";
/// The columns are the payload's members.
pub(crate) const COUNTS: &str = "SELECT fact.seller_account_id AS \"sellerAccountId\",
             count(DISTINCT fact.policy_id)::integer AS \"policiesEvaluated\",
             count(*) FILTER (WHERE fact.trace->>'outcome' = 'changed')::integer AS \"listingsChanged\",
             count(*) FILTER (WHERE (fact.trace->'clamps'->>'floor')::boolean)::integer AS \"floorClamped\",
             count(*) FILTER (WHERE (fact.trace->'clamps'->>'ceiling')::boolean)::integer AS \"ceilingClamped\",
             count(*) FILTER (WHERE (fact.trace->'clamps'->>'maxMove')::boolean)::integer AS \"maxMoveClamped\",
             count(*) FILTER (WHERE fact.trace->>'skipReason' = 'budget-exhausted')::integer AS \"budgetExhausted\",
             count(*) FILTER (WHERE fact.trace->>'outcome' = 'pause-requested')::integer AS \"pausedForMissingInput\",
             count(*) FILTER (WHERE fact.trace->>'skipReason' = 'within-tolerance')::integer AS \"withinTolerance\",
             count(DISTINCT (fact.catalog_catalog_item_id, fact.product_id, fact.frozen_until))
               FILTER (WHERE fact.trace->'flags' ? 'spiral-breaker')::integer AS \"spiralBreakerTrips\"
           FROM pricing_repricing_listing_outcome_facts AS fact
           JOIN pricing_repricing_digest_window_members AS member USING (global_position)
           WHERE member.window_day = $1::text::date GROUP BY fact.seller_account_id ORDER BY fact.seller_account_id";
pub(crate) const EMITTED: &str = "UPDATE pricing_repricing_digest_windows SET emitted_at = $2::text::timestamptz, updated_at = $2::text::timestamptz
           WHERE window_day = $1::text::date AND emitted_at IS NULL";
pub(crate) const HORIZON: &str = "SELECT max(emitted.window_day)::text AS day FROM pricing_repricing_digest_windows AS emitted
       WHERE emitted.emitted_at IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM pricing_repricing_digest_windows AS held
         WHERE held.window_day < emitted.window_day AND held.emitted_at IS NULL)";
pub(crate) const LOCK_OUTCOMES: &str = "SELECT listing_id FROM pricing_repricing_listing_outcomes
     ORDER BY listing_id FOR UPDATE";
/// `compactListingOutcomeFacts` over `digestedFactSql`, whose day is bound here.
pub(crate) const COMPACT: &str = "WITH locked AS MATERIALIZED (
       SELECT outcome.* FROM pricing_repricing_listing_outcomes AS outcome
       WHERE outcome.listing_id = ANY($2::text[])
       ORDER BY outcome.listing_id FOR UPDATE
     ), ordered AS MATERIALIZED (
       SELECT fact.*, locked.compacted_through_at, locked.compacted_through_evaluation_id,
         locked.compaction_run_since,
         row_number() OVER (PARTITION BY fact.listing_id
           ORDER BY fact.evaluated_at DESC, fact.evaluation_id DESC) AS descending_position,
         bool_and(fact.evaluated_at < $1::text::timestamptz AND COALESCE(((
    EXISTS (SELECT 1 FROM pricing_repricing_digest_windows AS baseline
      WHERE baseline.kind = 'baseline' AND fact.global_position <= baseline.assigned_floor)
    OR EXISTS (SELECT 1 FROM pricing_repricing_digest_window_members AS member
      WHERE member.global_position = fact.global_position
        AND member.window_day <= $3::text::date)
  )), false)) OVER (
           PARTITION BY fact.listing_id ORDER BY fact.evaluated_at, fact.evaluation_id
           ROWS UNBOUNDED PRECEDING) AS eligible
       FROM locked JOIN pricing_repricing_listing_outcome_facts AS fact USING (listing_id)
     ), prefix AS MATERIALIZED (
       SELECT * FROM ordered WHERE eligible AND descending_position > 1
     ), above_boundary AS (
       SELECT prefix.*, count(*) FILTER (WHERE NOT floor_binding) OVER (
         PARTITION BY listing_id ORDER BY evaluated_at, evaluation_id
         ROWS UNBOUNDED PRECEDING) AS run
       FROM prefix WHERE compacted_through_at IS NULL OR
         (evaluated_at, evaluation_id) > (compacted_through_at, compacted_through_evaluation_id)
     ), runs AS (
       SELECT above_boundary.*, min(evaluated_at) FILTER (WHERE floor_binding) OVER (
         PARTITION BY listing_id, run) AS run_since FROM above_boundary
     ), boundary AS (
       SELECT DISTINCT ON (listing_id) * FROM runs
       ORDER BY listing_id, evaluated_at DESC, evaluation_id DESC
     ), summarized AS (
       UPDATE pricing_repricing_listing_outcomes AS outcome SET
         compacted_through_at = boundary.evaluated_at,
         compacted_through_evaluation_id = boundary.evaluation_id,
         compaction_run_since = CASE WHEN NOT boundary.floor_binding THEN NULL
           WHEN boundary.run = 0 THEN COALESCE(boundary.compaction_run_since, boundary.run_since)
           ELSE boundary.run_since END
       FROM boundary WHERE outcome.listing_id = boundary.listing_id
       RETURNING outcome.listing_id
     ), deleted AS (
       DELETE FROM pricing_repricing_listing_outcome_facts AS fact USING prefix
       WHERE fact.listing_id = prefix.listing_id AND fact.evaluation_id = prefix.evaluation_id
       RETURNING fact.listing_id
     ) SELECT count(*)::integer AS deleted FROM deleted";

/// One leased pass of the digest.
pub async fn run_activity_digest(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&ActivityDigest, interval_ms, target, control, owner).await
}

/// The dials of `RepricingManagementPolicyValue` the digest reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Dials {
    pub settle_minutes: i64,
    pub warn_hours: i64,
}

impl Dials {
    /// `decodeRepricingManagementPolicyValue`: None where it throws.
    pub(crate) fn decode(value: &Value) -> Option<Self> {
        const KNOWN: [(&str, i64, i64); 3] = [
            ("floorBindingAlertDays", 7, 90),
            ("digestSettleMinutes", 10, 120),
            ("digestLagWarnHours", 6, 48),
        ];
        let stored = value.as_object()?;
        if stored
            .keys()
            .any(|key| !KNOWN.iter().any(|known| known.0 == key))
        {
            return None;
        }
        let [alert_days, settle_minutes, warn_hours] = KNOWN.map(|(key, launch, most)| {
            let Some(dial) = stored.get(key) else {
                return Some(launch);
            };
            let dial = dial.as_f64()?;
            (1..=most).find(|whole| *whole as f64 == dial)
        });
        alert_days?;
        Some(Self {
            settle_minutes: settle_minutes?,
            warn_hours: warn_hours?,
        })
    }
}

/// A UTC day, counted from 1970.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Day(i64);

impl Day {
    pub(crate) fn of(at: i64) -> Self {
        Self(at.div_euclid(DAY_MS))
    }

    pub(crate) fn read(text: &str) -> Result<Self, Error> {
        match parse(&format!("{text}T00:00:00.000Z")) {
            Parsed::Ms(at) => Ok(Self::of(at)),
            _ => Err(Error::State),
        }
    }

    pub(crate) fn next(self) -> Self {
        Self(self.0 + 1)
    }

    fn before(self) -> Self {
        Self(self.0 - 1)
    }

    /// The first instant after it.
    fn closes(self) -> i64 {
        self.next().0 * DAY_MS
    }

    pub(crate) fn text(self) -> Result<String, Error> {
        let mut text = instant(self.0 * DAY_MS)?;
        text.truncate("0000-00-00".len());
        Ok(text)
    }
}

fn instant(at: i64) -> Result<String, Error> {
    iso(at).ok_or(Error::State)
}

/// What a pass does, each step in a transaction of its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    /// The first pass ever takes every fact so far as digested.
    Baseline(Day),
    /// Assigns a closed day its facts.
    Capture(Day),
    /// Requests the day's digests.
    Emit(Day),
    Compact,
    /// Fails the pass when a day waits too long for its evaluations.
    Report,
}

/// Every day that closed the settling time ago is captured in order, then each
/// day not yet requested is, and the facts are compacted last.
pub(crate) fn steps(newest: Option<Day>, pending: Vec<Day>, at: i64, dials: Dials) -> Vec<Step> {
    let Some(newest) = newest else {
        return vec![
            Step::Baseline(Day::of(at).before()),
            Step::Compact,
            Step::Report,
        ];
    };
    let settled = at - dials.settle_minutes * 60_000;
    let captured: Vec<Day> = std::iter::successors(Some(newest.next()), |day| Some(day.next()))
        .take_while(|day| day.closes() <= settled)
        .collect();
    let emitted = pending.into_iter().chain(captured.iter().copied());
    let emitted: Vec<Step> = emitted.map(Step::Emit).collect();
    let captured = captured.into_iter().map(Step::Capture);
    captured
        .chain(emitted)
        .chain([Step::Compact, Step::Report])
        .collect()
}

/// Whether a day still not requested is late.
pub(crate) fn delayed(day: Day, at: i64, dials: Dials) -> bool {
    at >= day.closes() + dials.warn_hours * 3_600_000
}

/// The digest's stream and payload.
pub(crate) fn request(day: &str, counts: Map<String, Value>) -> Option<(String, String, Value)> {
    let seller = counts.get("sellerAccountId")?.as_str()?.to_owned();
    let digest = format!("{seller}-{day}");
    let stream = format!("{STREAM}{digest}");
    let mut payload = json!({ "schemaVersion": 1, "digestId": digest, "day": day });
    payload.as_object_mut()?.extend(counts);
    Some((seller, stream, payload))
}

struct Pass {
    now: String,
    at: i64,
    dials: Dials,
}

pub struct Item {
    step: Step,
    pass: Arc<Pass>,
}

/// Public so the host's registry reads its schedule.
pub struct ActivityDigest;
impl Job for ActivityDigest {
    const SCHEDULE: Schedule = Schedule {
        name: "pricing.repricing-activity-digest",
        target: "pricing",
        // The incumbent's: the compaction reads every retained fact and waits
        // behind the projection's row locks.
        statement_seconds: NonZeroU32::new(30).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Item;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Item>, Error> {
        let now = now()?;
        let Parsed::Ms(at) = parse(&now) else {
            return Err(Error::State);
        };
        let dials = match rows(handler, POLICY, &[&POLICY_KEY, &now]).await?.first() {
            Some(row) => get(row, 0)?,
            None => json!({}),
        };
        let dials = Dials::decode(&dials).ok_or(Error::Handler)?;
        let newest = newest(handler).await?.map(|(day, _)| day);
        let pending = rows(handler, PENDING, &[]).await?;
        let pending = pending
            .iter()
            .map(|row| Day::read(get(row, 0)?))
            .collect::<Result<_, _>>()?;
        let pass = Arc::new(Pass { now, at, dials });
        let steps = steps(newest, pending, at, dials).into_iter();
        Ok(steps
            .map(|step| Item {
                step,
                pass: pass.clone(),
            })
            .collect())
    }

    async fn run(&self, handler: &mut Handler<'_>, item: &Item) -> Result<bool, Error> {
        let pass = &item.pass;
        match item.step {
            Step::Baseline(day) => baseline(handler, day, pass).await,
            Step::Capture(day) => capture(handler, day, pass).await,
            Step::Emit(day) => emit(handler, day, pass).await,
            Step::Compact => compact(handler, pass).await,
            Step::Report => match rows(handler, PENDING, &[]).await?.first() {
                Some(row) if delayed(Day::read(get(row, 0)?)?, pass.at, pass.dials) => {
                    Err(Error::Handler)
                }
                _ => Ok(false),
            },
        }
    }
}

async fn baseline(handler: &Handler<'_>, day: Day, pass: &Pass) -> Result<bool, Error> {
    let head = head(handler).await?;
    Ok(execute(handler, BASELINE, &[&day.text()?, &head, &pass.now]).await? > 0)
}

async fn capture(handler: &Handler<'_>, day: Day, pass: &Pass) -> Result<bool, Error> {
    let Some((newest, floor)) = newest(handler).await? else {
        return Ok(false);
    };
    if newest.next() != day {
        return Ok(false);
    }
    // After the floor, as the incumbent: a capture that ended between the two
    // reads assigned no fact above this head.
    let head = head(handler).await?;
    if head < floor {
        return Err(Error::State);
    }
    let closes = instant(day.closes())?;
    let day = day.text()?;
    if execute(handler, CLAIM, &[&day, &floor, &pass.now]).await? == 0 {
        return Ok(false);
    }
    execute(handler, MEMBERS, &[&day, &floor, &head, &closes]).await?;
    let window: [&(dyn ToSql + Sync); 5] = [&day, &floor, &head, &closes, &pass.now];
    match execute(handler, FLOOR, &window).await? {
        1 => Ok(true),
        _ => Err(Error::State),
    }
}

/// Requests the day's digests once every evaluation assigned to it, and to the
/// days before it, is projected.
async fn emit(handler: &mut Handler<'_>, day: Day, pass: &Pass) -> Result<bool, Error> {
    let pending = rows(handler, PENDING, &[]).await?;
    let Some(first) = pending.first() else {
        return Ok(false);
    };
    if Day::read(get(first, 0)?)? != day {
        return Ok(false);
    }
    let day = day.text()?;
    if rows(handler, LOCK_WINDOW, &[&day]).await?.is_empty() {
        return Ok(false);
    }
    let projected = match rows(handler, POSITION, &[&CHECKPOINT]).await?.first() {
        Some(row) => position(row, 0)?,
        None => 0,
    };
    let last = rows(handler, LAST_MEMBER, &[&day]).await?;
    if projected < position(last.first().ok_or(Error::State)?, 0)? {
        return Ok(false);
    }
    let incomplete = rows(handler, INCOMPLETE, &[&day]).await?;
    if get(incomplete.first().ok_or(Error::State)?, 0)? {
        return Ok(false);
    }
    for counts in rows(handler, COUNTS, &[&day]).await? {
        let (seller, stream, payload) = request(&day, node_row(&counts)?).ok_or(Error::State)?;
        // A pass before the window was marked may have requested it already.
        if !handler.target_stream(&stream).await?.is_empty() {
            continue;
        }
        let context = Context {
            audit: Audit {
                performed_by_user_id: "usr_pricing_system".into(),
                for_account_id: seller,
                tenant_id: "tnt_identity".into(),
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        let requested = [Decided {
            kind: REQUESTED,
            payload,
        }];
        handler
            .append_at(&context, &stream, 0, Some(&pass.now), &requested)
            .await?;
    }
    Ok(execute(handler, EMITTED, &[&day, &pass.now]).await? > 0)
}

async fn compact(handler: &Handler<'_>, pass: &Pass) -> Result<bool, Error> {
    let horizon = rows(handler, HORIZON, &[]).await?;
    let horizon: Option<String> = get(horizon.first().ok_or(Error::State)?, 0)?;
    let listings = rows(handler, LOCK_OUTCOMES, &[]).await?;
    let listings = listings
        .iter()
        .map(|row| get(row, 0))
        .collect::<Result<Vec<&str>, _>>()?;
    let retained = instant(pass.at - RETAIN_MS)?;
    let deleted = rows(handler, COMPACT, &[&retained, &listings, &horizon]).await?;
    let deleted: i32 = get(deleted.first().ok_or(Error::State)?, 0)?;
    Ok(deleted > 0)
}

/// The newest window and the position its day was assigned through.
async fn newest(handler: &Handler<'_>) -> Result<Option<(Day, i64)>, Error> {
    let newest = rows(handler, NEWEST, &[]).await?;
    let newest = newest.first();
    newest
        .map(|row| Ok((Day::read(get(row, 0)?)?, position(row, 1)?)))
        .transpose()
}

/// `readGapSafeEventStoreHead`. Its lock keeps every append out until it is
/// released, so it is taken in a savepoint and not held to the commit.
async fn head(handler: &Handler<'_>) -> Result<i64, Error> {
    execute(handler, "SAVEPOINT head", &[]).await?;
    let head = read_gap_safe_event_store_head(async |sql, key, table| {
        let read = rows(handler, sql, &[&key, &table]).await?;
        get::<Option<String>>(read.first().ok_or(Error::State)?, 0)
    })
    .await
    .map_err(|_| Error::Database)?;
    execute(handler, "ROLLBACK TO SAVEPOINT head", &[]).await?;
    execute(handler, "RELEASE SAVEPOINT head", &[]).await?;
    Ok(head.global_position())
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

fn position(row: &Row, column: usize) -> Result<i64, Error> {
    let text: &str = get(row, column)?;
    text.parse().map_err(|_| Error::State)
}
