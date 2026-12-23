//! `pricing.market-estimates-closer`: publishes each traded product's market
//! price again when its comparable sales, the policy or the day changed, and
//! expires one whose sales no longer support it.
use super::estimate::{DAY_MS, Decision, PUBLISHED, Policy, Sale, Source, decide, estimate};
use chase_sets_projection_runner::{
    postgres::{
        Endpoint, Error, Handler,
        append::now,
        job::{Job, JobPass, Schedule, Write, run_job_fenced},
    },
    time::{Parsed, iso, parse},
};
use serde_json::Value;
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_postgres::Row;
use tokio_postgres::types::{FromSql, ToSql};

pub(crate) const POLICY_KEY: &str = "pricing.market-estimate";
pub(crate) const STREAM: &str = "pricing.market-price-estimate-";
pub(crate) const CLOSER: &str = "market-price-estimate-closer";
/// How many products one pass considers.
pub(crate) const LIMIT: i64 = 500;
/// The last millisecond a JavaScript date holds.
const LAST_MS: i64 = 8_640_000_000_000_000;

pub(crate) const CURSOR: &str = "SELECT after_catalog_item_id, after_product_id
     FROM pricing_market_estimate_closer_cursors
     WHERE closer_name = $1";
pub(crate) const FORGET: &str =
    "DELETE FROM pricing_market_estimate_closer_cursors WHERE closer_name = $1";
pub(crate) const KEEP: &str = "INSERT INTO pricing_market_estimate_closer_cursors (closer_name, after_catalog_item_id, after_product_id, updated_at)
     VALUES ($1, $2, $3, $4::text::timestamptz)
     ON CONFLICT (closer_name) DO UPDATE SET
       after_catalog_item_id = EXCLUDED.after_catalog_item_id,
       after_product_id = EXCLUDED.after_product_id,
       updated_at = EXCLUDED.updated_at";
pub(crate) const CANDIDATES: &str = "SELECT catalog_catalog_item_id, product_id
     FROM (
       SELECT catalog_catalog_item_id, product_id
       FROM pricing_market_trades
       WHERE excluded = false AND sold_at IS NOT NULL AND sold_at >= $1::text::timestamptz
       UNION
       SELECT catalog_item_id AS catalog_catalog_item_id, catalog_product_key AS product_id
       FROM pricing_tcgplayer_price_signals
       WHERE market_price_amount IS NOT NULL AND observed_at >= $1::text::timestamptz
         AND status = 'current' AND stale_after > $2::text::timestamptz
       UNION
       SELECT catalog_catalog_item_id, product_id
       FROM pricing_market_price_estimates
       WHERE fresh_until >= $2::text::timestamptz
     ) AS estimate_candidates
     WHERE ($3::text IS NULL OR (catalog_catalog_item_id, product_id) > ($3::text, $4::text))
     ORDER BY catalog_catalog_item_id, product_id
     LIMIT $5";
pub(crate) const TRADES: &str =
    "SELECT unit_price_amount::text AS unit_price_amount, sold_at, verified,
              buyer_account_id, seller_account_id
       FROM pricing_market_trades
       WHERE catalog_catalog_item_id = $1 AND product_id = $2
         AND excluded = false AND sold_at IS NOT NULL AND sold_at >= $3::text::timestamptz
       ORDER BY order_id, line_id";
pub(crate) const EXTERNALS: &str =
    "SELECT market_price_amount::text AS market_price_amount, observed_at
       FROM (
         SELECT DISTINCT ON (external_key)
           external_key, market_price_amount, observed_at, status, stale_after
         FROM pricing_tcgplayer_price_signals
         WHERE catalog_item_id = $1 AND catalog_product_key = $2 AND observed_at >= $3::text::timestamptz
         ORDER BY external_key, observed_at DESC, signal_id DESC
       ) AS latest_signal_per_reference
       WHERE status = 'current' AND stale_after > $4::text::timestamptz AND market_price_amount IS NOT NULL
       ORDER BY external_key";
pub(crate) const READ_AT: &str = "SELECT updated_at
     FROM pricing_market_price_estimates
     WHERE catalog_catalog_item_id = $1 AND product_id = $2";
pub(crate) const EXPIRE: &str = "UPDATE pricing_market_price_estimates
     SET fresh_until = LEAST(fresh_until, $3::text::timestamptz),
         updated_at = GREATEST(updated_at, $3::text::timestamptz)
     WHERE catalog_catalog_item_id = $1
       AND product_id = $2
       AND fresh_until > $3::text::timestamptz
       AND updated_at = $4::text::timestamptz";
/// A published estimate replaces the whole of the incumbent's state, so the
/// newest stands for the stream.
pub(crate) const NEWEST: &str = "SELECT stream_version, event_type, payload FROM event_store_events
     WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1";

/// One leased pass of the closer.
pub async fn run_market_estimates(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&MarketEstimates, interval_ms, target, control, owner).await
}

/// The one time and the one policy a pass runs with.
struct Pass {
    at: i64,
    now: String,
    since: String,
    policy: Policy,
}

/// Where the next pass starts once an item is done.
enum Then {
    /// Another item follows.
    Continue,
    /// The page was full: after this product.
    Resume,
    /// The page reached the end: from the beginning.
    Restart,
}

/// A product to estimate, and the pass it belongs to.
pub struct Product {
    catalog_item: String,
    product: String,
    then: Then,
    pass: Arc<Pass>,
}

/// Public so the host's registry reads its schedule.
pub struct MarketEstimates;
impl Job for MarketEstimates {
    const SCHEDULE: Schedule = Schedule {
        name: "pricing.market-estimates-closer",
        target: "pricing",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Product;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Product>, Error> {
        let now = now()?;
        let Parsed::Ms(at) = parse(&now) else {
            return Err(Error::State);
        };
        let policy = match handler.active_policy(POLICY_KEY, &now).await? {
            Some(dials) => Policy::decode(&dials).ok_or(Error::Handler)?,
            None => Policy::LAUNCH,
        };
        let since = iso(at - policy.lookback_days * DAY_MS).ok_or(Error::State)?;
        let cursor = rows(handler, CURSOR, &[&CLOSER]).await?;
        let (item, product): (Option<String>, Option<String>) = match cursor.first() {
            Some(row) => (get(row, 0)?, get(row, 1)?),
            None => (None, None),
        };
        let page = rows(
            handler,
            CANDIDATES,
            &[&since, &now, &item, &product, &LIMIT],
        )
        .await?;
        if page.is_empty() {
            execute(handler, FORGET, &[&CLOSER]).await?;
        }
        let full = page.len() as i64 == LIMIT;
        let pass = Arc::new(Pass {
            at,
            now,
            since,
            policy,
        });
        page.iter()
            .enumerate()
            .map(|(index, row)| {
                Ok(Product {
                    catalog_item: get(row, 0)?,
                    product: get(row, 1)?,
                    then: match (index + 1 == page.len(), full) {
                        (false, _) => Then::Continue,
                        (true, true) => Then::Resume,
                        (true, false) => Then::Restart,
                    },
                    pass: pass.clone(),
                })
            })
            .collect()
    }

    /// Whether an estimate was published.
    async fn run(&self, handler: &mut Handler<'_>, item: &Product) -> Result<bool, Error> {
        let published = close(handler, item).await?;
        match item.then {
            Then::Continue => {}
            Then::Resume => keep(handler, item).await?,
            Then::Restart => {
                execute(handler, FORGET, &[&CLOSER]).await?;
            }
        }
        Ok(published)
    }

    async fn cut_short(&self, handler: &mut Handler<'_>, last: &Product) -> Result<(), Error> {
        keep(handler, last).await
    }
}

async fn keep(handler: &Handler<'_>, last: &Product) -> Result<(), Error> {
    let row: [&(dyn ToSql + Sync); 4] =
        [&CLOSER, &last.catalog_item, &last.product, &last.pass.now];
    execute(handler, KEEP, &row).await?;
    Ok(())
}

async fn close(handler: &mut Handler<'_>, item: &Product) -> Result<bool, Error> {
    let Product {
        catalog_item,
        product,
        pass,
        ..
    } = item;
    let trades = rows(handler, TRADES, &[catalog_item, product, &pass.since]).await?;
    let mut sales = trades
        .iter()
        .map(|row| {
            Ok(Sale {
                price: amount(row)?,
                at: millis(row, 1)?,
                source: Source::Platform {
                    verified: get(row, 2)?,
                    buyer: get(row, 3)?,
                    seller: get(row, 4)?,
                },
            })
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let read: [&(dyn ToSql + Sync); 4] = [catalog_item, product, &pass.since, &pass.now];
    for row in rows(handler, EXTERNALS, &read).await? {
        sales.push(Sale {
            price: amount(&row)?,
            at: millis(&row, 1)?,
            source: Source::External,
        });
    }
    let Some(estimate) = estimate(sales, &pass.policy, pass.at).map_err(|_| Error::Handler)? else {
        expire(handler, item).await?;
        return Ok(false);
    };

    let stream = format!("{STREAM}{product}");
    let newest = rows(handler, NEWEST, &[&stream]).await?;
    let (length, stored) = match newest.first() {
        Some(row) if get::<&str>(row, 1)? == PUBLISHED => {
            (get::<i64>(row, 0)?, Some(get::<Value>(row, 2)?))
        }
        Some(_) => return Err(Error::Handler),
        None => (0, None),
    };
    let decision = decide(
        catalog_item,
        product,
        &estimate,
        &pass.policy,
        pass.at,
        stored.as_ref(),
    );
    match decision {
        Decision::Unchanged => Ok(false),
        Decision::Refused => Err(Error::Handler),
        Decision::Publish(payload) => {
            let write = Write {
                stream,
                length: usize::try_from(length).map_err(|_| Error::State)?,
                events: vec![(PUBLISHED, payload)],
            };
            handler
                .append_as("usr_pricing_system", "acc_pricing_system", vec![write])
                .await
        }
    }
}

/// Ends a stored estimate's freshness, unless it moved since it was read.
async fn expire(handler: &Handler<'_>, item: &Product) -> Result<(), Error> {
    let of = [&item.catalog_item, &item.product];
    let read = rows(handler, READ_AT, &[of[0], of[1]]).await?;
    let Some(row) = read.first() else {
        return Ok(());
    };
    let read_at = iso(millis(row, 0)?).ok_or(Error::State)?;
    let expired_at = iso(item.pass.at - 1).ok_or(Error::State)?;
    execute(handler, EXPIRE, &[of[0], of[1], &expired_at, &read_at]).await?;
    Ok(())
}

/// `Number` of an amount rendered as text.
fn amount(row: &Row) -> Result<f64, Error> {
    let text: &str = get(row, 0)?;
    text.parse().map_err(|_| Error::State)
}

/// A stored time in the whole milliseconds node-postgres keeps. The incumbent
/// throws over one no JavaScript date holds, infinity among them.
pub(super) fn millis(row: &Row, column: usize) -> Result<i64, Error> {
    let at: SystemTime = get(row, column)?;
    let since = at.duration_since(UNIX_EPOCH).map_err(|_| Error::State)?;
    i64::try_from(since.as_millis())
        .ok()
        .filter(|ms| *ms <= LAST_MS)
        .ok_or(Error::Handler)
}

pub(super) async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

pub(super) async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, params).await
}

pub(super) fn get<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::State)
}
