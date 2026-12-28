//! What a round reads and writes in Pricing's own tables.
use crate::{
    policy::Policy,
    round::{Job, Pause, Plan, State, Step, Turn, turn},
};
use chase_sets_pricing_market_estimate_runner::postgres::market_dials;
use chase_sets_pricing_repricing_round_inputs::{
    Product,
    postgres::{self as inputs, Loaded, load},
    private_curve::{
        DemandCurvePolicy, MarketEstimatePolicy, Policies, ProviderObservationPolicy,
        SourceWeights, StatHygienePolicy,
    },
};
use chase_sets_pricing_repricing_round_planner::{self as planner, ConditionSales};
use chase_sets_projection_runner::{
    postgres::{Error, Handler, append::now},
    time::{Parsed, parse},
};
use std::collections::{HashMap, HashSet};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

/// `PRODUCT_ROUND_LEASE_TTL_MS`.
const LEASE_MS: i32 = 30_000;

/// Also sweeps the leases of holders that went away long ago. A holder that has the
/// lease keeps it, as a transaction may run twice.
const ACQUIRE: &str = "WITH swept AS (
       DELETE FROM pricing_repricing_product_round_leases
       WHERE lease_key <> $1 AND expires_at <= clock_timestamp() - interval '1 hour'
     )
     INSERT INTO pricing_repricing_product_round_leases AS lease (lease_key, holder_id, expires_at)
     VALUES ($1, $2, clock_timestamp() + $3::integer * interval '1 millisecond')
     ON CONFLICT (lease_key) DO UPDATE
     SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at
     WHERE lease.expires_at <= clock_timestamp() OR lease.holder_id = EXCLUDED.holder_id";
const RENEW: &str = "UPDATE pricing_repricing_product_round_leases
     SET expires_at = clock_timestamp() + $3::integer * interval '1 millisecond'
     WHERE lease_key = $1 AND holder_id = $2 AND expires_at > clock_timestamp()";
const RELEASE: &str = "DELETE FROM pricing_repricing_product_round_leases
     WHERE lease_key = $1 AND holder_id = $2";

/// `loadConditionSales`, each week's start in milliseconds.
const SALES: &str = "SELECT (EXTRACT(EPOCH FROM week_start) * 1000)::bigint,
       sum(transaction_count)::bigint
     FROM pricing_external_weekly_sale_buckets
     WHERE provider_key = 'tcgplayer' AND catalog_item_id = $1 AND catalog_product_key = $2
       AND week_start > ($3::text::timestamptz - make_interval(days => 371))::date
       AND week_start <= $3::text::timestamptz
     GROUP BY week_start ORDER BY week_start";
const RECORDED: &str =
    "SELECT stream_id FROM event_store_streams WHERE stream_id = ANY($1::text[])";

const BUDGET: &str = "INSERT INTO pricing_repricing_daily_change_budgets
       (seller_account_id, budget_day, changes_reserved, updated_at)
     VALUES ($1, $2::text::date, 0, now())
     ON CONFLICT (seller_account_id, budget_day) DO NOTHING";
const RESERVED: &str = "SELECT changes_reserved FROM pricing_repricing_daily_change_budgets
     WHERE seller_account_id = $1 AND budget_day = $2::text::date FOR UPDATE";
const CHANGE: &str = "UPDATE pricing_repricing_daily_change_budgets
     SET changes_reserved = GREATEST(0, changes_reserved + $3::integer), updated_at = now()
     WHERE seller_account_id = $1 AND budget_day = $2::text::date";

/// `isRepricingPolicyRevisionActive`.
const ACTIVE: &str = "SELECT FROM pricing_repricing_policies AS policy
     WHERE policy_id = $1 AND status = 'active' AND updated_at::text = $2
       AND NOT EXISTS (
         SELECT FROM pricing_repricing_halts AS halt
         WHERE halt.seller_account_id = policy.seller_account_id AND halt.engaged
       )";
const PAUSES: &str = "SELECT listing_id,
       (EXTRACT(EPOCH FROM date_trunc('milliseconds', input_available_since)) * 1000)::bigint,
       (EXTRACT(EPOCH FROM date_trunc('milliseconds', resumed_at)) * 1000)::bigint
     FROM pricing_repricing_policy_listing_pauses
     WHERE listing_id = ANY($1::text[])";
const RESET: &str = "UPDATE pricing_repricing_policy_listing_pauses
     SET input_available_since = NULL, updated_at = $2::text::timestamptz
     WHERE listing_id = ANY($1::text[])";
const WAITS: &str = "INSERT INTO pricing_repricing_policy_listing_pauses AS pause
       (listing_id, policy_id, paused_at, input_available_since, resumed_at, updated_at)
     SELECT listing_id, $2, $3::text::timestamptz, $3::text::timestamptz, NULL,
       $3::text::timestamptz
     FROM unnest($1::text[]) AS asked(listing_id)
     ON CONFLICT (listing_id) DO UPDATE
     SET input_available_since =
           COALESCE(pause.input_available_since, EXCLUDED.input_available_since),
         updated_at = EXCLUDED.updated_at";
const PAUSED: &str = "INSERT INTO pricing_repricing_policy_listing_pauses
       (listing_id, policy_id, paused_at, input_available_since, resumed_at, updated_at)
     VALUES ($1, $2, $3::text::timestamptz, NULL, NULL, $3::text::timestamptz)
     ON CONFLICT (listing_id) DO UPDATE
     SET policy_id = EXCLUDED.policy_id,
         paused_at = EXCLUDED.paused_at,
         input_available_since = NULL,
         resumed_at = NULL,
         updated_at = EXCLUDED.updated_at";
const RESUMED: &str = "UPDATE pricing_repricing_policy_listing_pauses
     SET resumed_at = $2::text::timestamptz, input_available_since = NULL,
         updated_at = $2::text::timestamptz
     WHERE listing_id = $1";

const STATE: &str = "SELECT same_direction_rounds, last_direction,
       (EXTRACT(EPOCH FROM date_trunc('milliseconds', frozen_until)) * 1000)::bigint,
       updated_at::text
     FROM pricing_repricing_product_round_cooldowns
     WHERE catalog_catalog_item_id = $1 AND product_id = $2";
const BORN: &str = "INSERT INTO pricing_repricing_product_round_cooldowns
       (catalog_catalog_item_id, product_id, next_eligible_at, last_trigger_event_id, updated_at)
     VALUES ($1, $2, $3::text::timestamptz, '', $3::text::timestamptz)
     ON CONFLICT (catalog_catalog_item_id, product_id) DO NOTHING";
const FOLLOWED: &str = "UPDATE pricing_repricing_product_round_cooldowns
     SET same_direction_rounds = $3,
         last_direction = $4::text,
         frozen_until = $5::text::timestamptz,
         tripped_at = CASE WHEN $5::text IS NOT NULL
           THEN $6::text::timestamptz ELSE tripped_at END,
         next_eligible_at = COALESCE($5::text::timestamptz, next_eligible_at),
         updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond')
     WHERE catalog_catalog_item_id = $1 AND product_id = $2
       AND updated_at = $7::text::timestamptz";
/// The lease that admits one round of a product at a time, in either runtime.
#[derive(Clone)]
pub(super) struct Lease {
    pub key: String,
    pub holder: String,
}

impl Lease {
    /// Whether this holder has the lease now.
    pub async fn acquire(&self, handler: &Handler<'_>) -> Result<bool, Error> {
        let own: Params = &[&self.key, &self.holder, &LEASE_MS];
        Ok(write(handler, ACQUIRE, own).await? != 0)
    }

    /// Holds it for its full time again, unless it ran out.
    pub async fn renew(&self, handler: &Handler<'_>) -> Result<bool, Error> {
        let own: Params = &[&self.key, &self.holder, &LEASE_MS];
        Ok(write(handler, RENEW, own).await? != 0)
    }

    pub async fn release(&self, handler: &Handler<'_>) -> Result<(), Error> {
        let own: Params = &[&self.key, &self.holder];
        write(handler, RELEASE, own).await.map(drop)
    }
}

/// What a round is planned from.
pub(super) struct Read {
    pub policy: Policy,
    pub loaded: Loaded,
    /// Of the product's condition, where it has a Demand Curve.
    pub sales: Vec<ConditionSales>,
}

/// Reads all a round of the job's product is planned from, as it is `at`.
pub(super) async fn read(handler: &Handler<'_>, job: &Job, at: &str) -> Result<Read, Error> {
    let policy = handler
        .active_policy("pricing.repricing-engine", at)
        .await?;
    let policy = match policy {
        Some(value) => Policy::decode(&value).ok_or(Error::Handler)?,
        None => Policy::LAUNCH,
    };
    let product = Product {
        catalog_item_id: job.item.clone(),
        product_id: job.product.clone(),
    };
    let by = inputs::Policy {
        plan: planned(&policy),
        last_sold_fresh_for_days: policy.last_sold_days,
        shipping_basket_history_days: policy.basket_days,
    };
    let private = private(handler, at).await?;
    let loaded = load(handler, &[product], at, &by, &private).await?;
    let loaded = loaded.into_iter().next().ok_or(Error::State)?;
    let sales = match loaded.round.demand_curve {
        Some(_) => sales(handler, job, at).await?,
        None => Vec::new(),
    };
    Ok(Read {
        policy,
        loaded,
        sales,
    })
}

/// What the planner reads of the policy.
pub(super) fn planned(policy: &Policy) -> planner::Policy {
    planner::Policy {
        hard_ask_outlier_price_ratio: policy.outlier_ratio,
    }
}

/// How the curves of a seller's own market are built.
async fn private(handler: &Handler<'_>, at: &str) -> Result<Policies, Error> {
    let dials = market_dials(handler, at).await?;
    let curve = dials.curve;
    Ok(Policies {
        demand_curve: DemandCurvePolicy {
            condition_order: curve.conditions,
            decay_half_life_days: curve.half_life_days,
            history_days: curve.history_days,
            sales_limit: curve.sales_limit,
            hopeless_horizon_days: curve.hopeless_days,
            fresh_for_hours: curve.fresh_for_hours,
            percentiles: curve.percentiles,
            sibling_ratio_reach_limit: curve.sibling_reach,
        },
        market_estimate: MarketEstimatePolicy {
            source_weights: SourceWeights {
                external_comp: dials.estimate.external_weight,
            },
            minimum_effective_sample_size: dials.estimate.minimum_effective,
        },
        stat_hygiene: StatHygienePolicy {
            minimum_trade_sample: dials.minimum_sample,
            outlier_trim_percentile: dials.trim_percentile,
        },
        provider_observation: ProviderObservationPolicy {
            free_shipping_threshold: dials.free_shipping,
        },
    })
}

async fn sales(handler: &Handler<'_>, job: &Job, at: &str) -> Result<Vec<ConditionSales>, Error> {
    let weeks = rows(handler, SALES, &[&job.item, &job.product, &at]).await?;
    let week = |row: &Row| {
        Ok(ConditionSales {
            week_start: column(row, 0)?,
            transactions: column(row, 1)?,
        })
    };
    weeks.iter().map(week).collect()
}

/// Which of these evaluations are recorded already.
pub(super) async fn recorded(
    handler: &Handler<'_>,
    streams: &[String],
) -> Result<HashSet<String>, Error> {
    let rows = rows(handler, RECORDED, &[&streams]).await?;
    rows.iter().map(|row| column(row, 0)).collect()
}

/// `reserveDailyChangesInTransaction`: how many of the changes `asked` for the seller
/// may still make that day.
pub(super) async fn reserve(
    handler: &Handler<'_>,
    (seller, day): (&str, &str),
    limit: i64,
    asked: usize,
) -> Result<usize, Error> {
    write(handler, BUDGET, &[&seller, &day]).await?;
    let rows = rows(handler, RESERVED, &[&seller, &day]).await?;
    let before: i32 = column(rows.first().ok_or(Error::State)?, 0)?;
    let left = usize::try_from(limit - i64::from(before)).unwrap_or(0);
    let added = left.min(asked);
    if added > 0 {
        let more = i32::try_from(added).map_err(|_| Error::State)?;
        write(handler, CHANGE, &[&seller, &day, &more]).await?;
    }
    Ok(added)
}

/// `refundDailyChanges`.
pub(super) async fn refund(
    handler: &Handler<'_>,
    (seller, day): (&str, &str),
    unused: usize,
) -> Result<(), Error> {
    let less = i32::try_from(unused).map_err(|_| Error::State)?;
    let less = -less;
    write(handler, CHANGE, &[&seller, &day, &less])
        .await
        .map(drop)
}

/// What the plan's policy may do with each of its listings, `at` when its inputs were
/// read, or None where it is no longer to price any.
pub(super) async fn gate(
    handler: &Handler<'_>,
    plan: &Plan,
    (at, ms): (&str, i64),
    policy: &Policy,
) -> Result<Option<Vec<Step>>, Error> {
    let active = rows(handler, ACTIVE, &[&plan.policy, &plan.revision]).await?;
    if active.is_empty() {
        return Ok(None);
    }
    let listings: Vec<&str> = plan.lines.iter().map(|line| line.listing()).collect();
    let mut pauses = HashMap::new();
    for row in &rows(handler, PAUSES, &[&listings]).await? {
        let pause = Pause {
            input_since: column(row, 1)?,
            resumed: column(row, 2)?,
        };
        pauses.insert(column::<String>(row, 0)?, pause);
    }
    let steps = plan.lines.iter().map(|line| {
        let pause = pauses.get(line.listing()).copied().unwrap_or_default();
        line.gate(pause, ms, policy)
    });
    let steps: Vec<_> = steps.collect();
    let those = |step: Step| -> Vec<&str> {
        let own = listings.iter().zip(&steps);
        own.filter(|own| *own.1 == step).map(|own| *own.0).collect()
    };
    let reset = those(Step::Reset);
    if !reset.is_empty() {
        write(handler, RESET, &[&reset, &at]).await?;
    }
    let waits = those(Step::Wait { first: true });
    if !waits.is_empty() {
        write(handler, WAITS, &[&waits, &plan.policy, &at]).await?;
    }
    Ok(Some(steps))
}

/// `recordPolicyListingPaused`.
pub(super) async fn paused(
    handler: &Handler<'_>,
    listing: &str,
    policy: &str,
    at: &str,
) -> Result<(), Error> {
    let own: Params = &[&listing, &policy, &at];
    write(handler, PAUSED, own).await.map(drop)
}

/// `recordPolicyListingResumed`.
pub(super) async fn resumed(handler: &Handler<'_>, listing: &str, at: &str) -> Result<(), Error> {
    write(handler, RESUMED, &[&listing, &at]).await.map(drop)
}

/// `readProductRoundState`.
pub(super) async fn state(handler: &Handler<'_>, job: &Job) -> Result<Option<State>, Error> {
    let rows = rows(handler, STATE, &[&job.item, &job.product]).await?;
    let state = rows.first().map(|row| {
        Ok(State {
            rounds: column(row, 0)?,
            direction: column(row, 1)?,
            frozen: column(row, 2)?,
            updated: column(row, 3)?,
        })
    });
    state.transpose()
}

/// `recordProductRoundDirection`. A round in the other runtime that wrote the row
/// since it was read is read again, as each statement sees what was committed.
pub(super) async fn follow(
    handler: &mut Handler<'_>,
    job: &Job,
    direction: Option<&str>,
    policy: &Policy,
) -> Result<Turn, Error> {
    const FREEZE: &str = "repricing-product-freeze";
    let now = now()?;
    let at = milliseconds(&now)?;
    let own = [job.item.as_str(), job.product.as_str()];
    if state(handler, job).await?.is_none() {
        let born = handler.prepare(BORN).await?;
        let row: Params = &[&job.item, &job.product, &now];
        handler.predicate_write(FREEZE, &own, &born, row).await?;
    }
    loop {
        let state = state(handler, job).await?.ok_or(Error::State)?;
        let turn = turn(&state, direction, policy, at).ok_or(Error::State)?;
        let (rounds, after, until) = match &turn {
            Turn::Frozen => return Ok(turn),
            Turn::Counted(rounds) => (*rounds, direction, None),
            Turn::Tripped { until, .. } => (0, None, Some(until.as_str())),
        };
        let statement = handler.prepare(FOLLOWED).await?;
        let row: Params = &[
            &job.item,
            &job.product,
            &rounds,
            &after,
            &until,
            &now,
            &state.updated,
        ];
        // Only a freeze changes what a request may have reserved.
        let changed = match until {
            Some(_) => {
                let frozen = handler.predicate_write(FREEZE, &own, &statement, row);
                frozen.await?
            }
            None => handler.execute(&statement, row).await?,
        };
        if changed != 0 {
            return Ok(turn);
        }
    }
}

type Params<'a> = &'a [&'a (dyn ToSql + Sync)];

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    params: Params<'_>,
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

async fn write(handler: &Handler<'_>, sql: &'static str, params: Params<'_>) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, params).await
}

/// A column that cannot be read is the database's failure, after which the job is
/// tried again.
fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::Database)
}

/// A time of this worker's clock.
pub(super) fn milliseconds(time: &str) -> Result<i64, Error> {
    match parse(time) {
        Parsed::Ms(at) => Ok(at),
        _ => Err(Error::State),
    }
}
