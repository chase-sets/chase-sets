//! `pricing.forecast-grading`: grades every goal version and role over the
//! cohorts that closed at the start of today's UTC day, once a day and again
//! when its rules or inputs change.
use super::grade::{DAY_MS, Entry, Facts, Outcomes, Rules, forecasts, grade_scope};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Endpoint, Error, Handler,
        append::{Context, Decided, now},
        job::{Job, JobPass, Schedule, run_job_fenced},
    },
    time::{Parsed, iso, parse},
};
use serde_json::{Value, json};
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_postgres::Row;
use tokio_postgres::types::{FromSql, ToSql};

/// A scope's inputs are rechecked at most hourly.
const RECHECK_MS: i64 = 60 * 60 * 1000;
pub(crate) const POLICY_KEY: &str = "pricing.forecast-ledger";
pub(crate) const GRADED: &str = "pricing.forecast.graded";
pub(crate) const LOCK_KEY: &str = "pricing:forecast-grading";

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
pub(crate) const SCOPES: &str = "SELECT DISTINCT goal_id, goal_version, role FROM pricing_forecast_ledger_entries
     WHERE priced_at >= $1::text::timestamptz AND priced_at < $2::text::timestamptz ORDER BY goal_id, goal_version, role";
pub(crate) const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
pub(crate) const INPUT: &str =
    "SELECT rules_version, input_version, checked_at FROM pricing_forecast_grading_inputs
     WHERE goal_id = $1 AND goal_version = $2 AND role = $3 AND closed_on = $4::text::date";
pub(crate) const TOUCH: &str =
    "UPDATE pricing_forecast_grading_inputs SET checked_at = $5::text::timestamptz
     WHERE goal_id = $1 AND goal_version = $2 AND role = $3 AND closed_on = $4::text::date";

/// `scopeListingsSql`.
macro_rules! listings {
    () => {
        "SELECT DISTINCT entry.listing_id FROM pricing_forecast_ledger_entries AS entry
  WHERE entry.goal_id = $1 AND entry.goal_version = $2 AND entry.role = $3
    AND entry.priced_at >= $4::text::timestamptz AND entry.priced_at < $5::text::timestamptz"
    };
}

/// `realizedSalesSql`.
macro_rules! sales {
    () => {
        "SELECT listing.listing_id, trade.sold_at AS sold_at, trade.updated_at AS recorded_at,
    'trade:' || trade.order_id || ':' || trade.line_id AS sale_id
  FROM scope_listings JOIN pricing_market_listing_inputs AS listing USING (listing_id)
  JOIN pricing_market_trades AS trade
    ON trade.seller_account_id = listing.seller_account_id AND trade.inventory_item_id = listing.inventory_item_id
  WHERE trade.excluded = false AND trade.sold_at >= $4::text::timestamptz AND trade.sold_at < $5::text::timestamptz
  UNION ALL
  SELECT listing.listing_id, observation.sale_at, observation.updated_at, 'own-sale:' || observation.sale_event_id
  FROM scope_listings JOIN pricing_market_listing_inputs AS listing USING (listing_id)
  JOIN pricing_own_sale_observations AS observation
    ON observation.seller_account_id = listing.seller_account_id
   AND observation.inventory_item_id = listing.inventory_item_id
  WHERE observation.applied_quantity > 0 AND observation.sale_at >= $4::text::timestamptz AND observation.sale_at < $5::text::timestamptz"
    };
}

pub(crate) const VERSION: &str = concat!(
    "WITH scope_listings AS (",
    listings!(),
    "),
     entries AS (
       SELECT count(*) AS entry_count, COALESCE(max(global_position), 0) AS entry_position
       FROM pricing_forecast_ledger_entries
       WHERE goal_id = $1 AND goal_version = $2 AND role = $3 AND priced_at >= $4::text::timestamptz AND priced_at < $5::text::timestamptz
     ),
     sales AS (
       SELECT count(*) AS sale_count, max(recorded_at) AS sale_recorded_at,
         md5(COALESCE(string_agg(sale_id, ',' ORDER BY sale_id), '')) AS sale_ids
       FROM (",
    sales!(),
    ") AS sale
     ),
     stock AS (
       SELECT md5(COALESCE(string_agg(listing.listing_id, ',' ORDER BY listing.listing_id), '')) AS in_stock
       FROM scope_listings JOIN pricing_market_listing_inputs AS listing USING (listing_id)
       WHERE listing.status <> 'withdrawn' AND listing.quantity_cap > 0
     )
     SELECT concat_ws('|', entries.entry_count, entries.entry_position, sales.sale_count,
       sales.sale_recorded_at, sales.sale_ids, stock.in_stock) AS input_version
     FROM entries, sales, stock"
);
pub(crate) const ENTRIES: &str = "SELECT listing_id, priced_at, quantity, forecasts FROM pricing_forecast_ledger_entries
     WHERE goal_id = $1 AND goal_version = $2 AND role = $3 AND priced_at >= $4::text::timestamptz AND priced_at < $5::text::timestamptz
     ORDER BY listing_id, priced_at, entry_id";
pub(crate) const SALES: &str = concat!(
    "WITH scope_listings AS (",
    listings!(),
    ")
       SELECT listing_id, sold_at FROM (",
    sales!(),
    ") AS sale ORDER BY listing_id, sold_at"
);
pub(crate) const STOCK: &str = concat!(
    "WITH scope_listings AS (",
    listings!(),
    ")
       SELECT listing.listing_id FROM scope_listings
       JOIN pricing_market_listing_inputs AS listing USING (listing_id)
       WHERE listing.status <> 'withdrawn' AND listing.quantity_cap > 0"
);
pub(crate) const CLEAR: &str = "DELETE FROM pricing_forecast_grades
     WHERE goal_id = $1 AND goal_version = $2 AND role = $3 AND closed_on = $4::text::date";
pub(crate) const GRADE: &str = "INSERT INTO pricing_forecast_grades (
         goal_id, goal_version, role, forecast_kind, model, horizon_days, closed_on, rules_version, input_version,
         grade, graded_at
       ) VALUES ($1, $2, $3, $5, $6, $7, $4::text::date, $8, $9, $10::text::jsonb, $11::text::timestamptz)";
pub(crate) const RECORD: &str = "INSERT INTO pricing_forecast_grading_inputs
       (goal_id, goal_version, role, closed_on, rules_version, input_version, graded_at, checked_at)
     VALUES ($1, $2, $3, $4::text::date, $5, $6, $7::text::timestamptz, $7::text::timestamptz)
     ON CONFLICT (goal_id, goal_version, role, closed_on)
     DO UPDATE SET rules_version = EXCLUDED.rules_version, input_version = EXCLUDED.input_version,
       graded_at = EXCLUDED.graded_at, checked_at = EXCLUDED.checked_at";

/// One leased pass of the grading.
pub async fn run_forecast_grading(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&ForecastGrading, interval_ms, target, control, owner).await
}

/// What every scope of a pass is graded under.
pub(crate) struct Pass {
    at: i64,
    now: String,
    rules: Rules,
    rules_version: String,
    since: String,
    closed_at: i64,
    closes: String,
    closed_on: String,
}

impl Pass {
    pub(crate) fn new(now: String, rules: Rules) -> Option<Self> {
        let Parsed::Ms(at) = parse(&now) else {
            return None;
        };
        let closed_at = at.div_euclid(DAY_MS) * DAY_MS;
        let closes = iso(closed_at)?;
        Some(Self {
            at,
            now,
            rules_version: rules.version(),
            since: iso(closed_at - rules.window_ms())?,
            closed_at,
            closed_on: closes.split_once('T')?.0.to_owned(),
            closes,
            rules,
        })
    }

    /// The incumbent's lock on a scope's grades of the day.
    pub(crate) fn lock(&self, goal_id: &str, goal_version: i32, role: &str) -> String {
        let key = json!([LOCK_KEY, goal_id, goal_version, role, self.closed_on]);
        js::stringify(&key)
    }
}

/// One goal version in one role.
pub struct Scope {
    goal_id: String,
    goal_version: i32,
    role: String,
    pass: Arc<Pass>,
}

/// Public so the host's registry reads its schedule.
pub struct ForecastGrading;
impl Job for ForecastGrading {
    const SCHEDULE: Schedule = Schedule {
        name: "pricing.forecast-grading",
        target: "pricing",
        // A scope's statements each read its ledger entries of twice the longest
        // horizon: 56 days, or 180 under the longest the policy allows.
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Scope;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Scope>, Error> {
        let now = now()?;
        let policy = match rows(handler, POLICY, &[&POLICY_KEY, &now]).await?.first() {
            Some(row) => get(row, 0)?,
            None => json!({}),
        };
        let rules = Rules::decode(&policy).ok_or(Error::Handler)?;
        let pass = Arc::new(Pass::new(now, rules).ok_or(Error::State)?);
        let scopes = rows(handler, SCOPES, &[&pass.since, &pass.closes]).await?;
        scopes
            .iter()
            .map(|row| {
                Ok(Scope {
                    goal_id: get(row, 0)?,
                    goal_version: get(row, 1)?,
                    role: get(row, 2)?,
                    pass: pass.clone(),
                })
            })
            .collect()
    }

    /// Whether the scope was graded. Its facts and its grades commit together.
    async fn run(&self, handler: &mut Handler<'_>, scope: &Scope) -> Result<bool, Error> {
        let Scope {
            goal_id,
            goal_version,
            role,
            pass,
        } = scope;
        let lock = pass.lock(goal_id, *goal_version, role);
        rows(handler, LOCK, &[&lock]).await?;
        let day: [&(dyn ToSql + Sync); 4] = [goal_id, goal_version, role, &pass.closed_on];
        let cached = rows(handler, INPUT, &day).await?;
        let cached = match cached.first() {
            Some(row) if get::<&str>(row, 0)? == pass.rules_version => {
                Some((get::<&str>(row, 1)?, millis(row, 2)?))
            }
            _ => None,
        };
        if cached.is_some_and(|(_, checked_at)| pass.at - checked_at < RECHECK_MS) {
            return Ok(false);
        }
        let window: [&(dyn ToSql + Sync); 5] =
            [goal_id, goal_version, role, &pass.since, &pass.closes];
        let version = rows(handler, VERSION, &window).await?;
        let version: &str = get(version.first().ok_or(Error::State)?, 0)?;
        if cached.is_some_and(|(input_version, _)| input_version == version) {
            let [goal_id, goal_version, role, closed_on] = day;
            let touched: [&(dyn ToSql + Sync); 5] =
                [goal_id, goal_version, role, closed_on, &pass.now];
            execute(handler, TOUCH, &touched).await?;
            return Ok(false);
        }

        let entries = rows(handler, ENTRIES, &window).await?;
        let entries = entries.iter().map(entry).collect::<Result<Vec<_>, _>>()?;
        let mut outcomes = Outcomes::default();
        for row in rows(handler, SALES, &window).await? {
            let sales = outcomes.sales.entry(get(&row, 0)?).or_default();
            sales.push(millis(&row, 1)?);
        }
        for row in rows(handler, STOCK, &window).await? {
            outcomes.in_stock.insert(get(&row, 0)?);
        }
        let grades = grade_scope(&entries, &outcomes, &pass.rules, pass.closed_at);

        let facts = Facts {
            goal_id,
            goal_version: *goal_version,
            role,
            closed_on: &pass.closed_on,
            rules_version: &pass.rules_version,
            input_version: version,
            graded_at: &pass.now,
        };
        execute(handler, CLEAR, &day).await?;
        for graded in &grades {
            let horizon_days = i32::try_from(graded.horizon_days).map_err(|_| Error::State)?;
            let grade = js::stringify(&graded.grade);
            let values: [&(dyn ToSql + Sync); 11] = [
                goal_id,
                goal_version,
                role,
                &pass.closed_on,
                &graded.kind,
                &graded.model,
                &horizon_days,
                &pass.rules_version,
                &version,
                &grade,
                &pass.now,
            ];
            execute(handler, GRADE, &values).await?;
        }
        let read: [&(dyn ToSql + Sync); 7] = [
            goal_id,
            goal_version,
            role,
            &pass.closed_on,
            &pass.rules_version,
            &version,
            &pass.now,
        ];
        execute(handler, RECORD, &read).await?;
        // The facts come last: the first takes the store's append lock until the
        // commit.
        for graded in &grades {
            let stream = facts.stream(graded);
            // The incumbent may have recorded it and stopped before the cache moved.
            if handler.target_stream(&stream).await?.is_empty() {
                let recorded = [Decided {
                    kind: GRADED,
                    payload: facts.payload(graded),
                }];
                handler
                    .append_at(&system(), &stream, 0, Some(&pass.now), &recorded)
                    .await?;
            }
        }
        Ok(true)
    }
}

/// The incumbent's `systemContext`.
fn system() -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: "usr_pricing_system".into(),
            for_account_id: "acc_pricing_system".into(),
            tenant_id: "tnt_identity".into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

fn entry(row: &Row) -> Result<Entry, Error> {
    let stored: Value = get(row, 3)?;
    Ok(Entry {
        listing: get(row, 0)?,
        priced_at: millis(row, 1)?,
        quantity: get(row, 2)?,
        forecasts: forecasts(&stored).ok_or(Error::Handler)?,
    })
}

/// A stored time in the whole milliseconds node-postgres keeps.
fn millis(row: &Row, column: usize) -> Result<i64, Error> {
    let at: SystemTime = get(row, column)?;
    let since = at.duration_since(UNIX_EPOCH).map_err(|_| Error::State)?;
    i64::try_from(since.as_millis()).map_err(|_| Error::State)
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
