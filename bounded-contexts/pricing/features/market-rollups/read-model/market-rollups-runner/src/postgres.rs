use crate::{
    COMPILED_REVISION, Hygiene, LIMIT, POLICY_KEY, PROJECTION, Product, ProductDay, QUEUE_LIMIT,
    Step, Window, aggregate, built_in_trim, key, patch, steps,
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
};
use chase_sets_projection_runner::{
    postgres::{
        Handler,
        append::now,
        job::{Job, run_job_fenced},
        realtime::{Patch, record},
        row::node_row,
    },
    time::{Parsed, add_days, iso, parse},
};
use serde_json::Value;
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::Duration;
use tokio_postgres::Row;
use tokio_postgres::types::{FromSql, ToSql};

/// `listQueuedTradeRollupRederives`.
pub(crate) const QUEUED: &str = "SELECT catalog_catalog_item_id, product_id, day::text, generation
     FROM pricing_market_trade_rollup_rederive_queue
     ORDER BY queued_at, catalog_catalog_item_id, product_id, day
     LIMIT $1";

/// `listRecentTradeDayTuples`.
pub(crate) const RECENT: &str = "SELECT DISTINCT
       catalog_catalog_item_id,
       product_id,
       (sold_at AT TIME ZONE 'UTC')::date::text AS day
     FROM pricing_market_trades
     WHERE sold_at IS NOT NULL
       AND sold_at >= $1::text::timestamptz
     ORDER BY day DESC
     LIMIT $2";

/// `listActiveOrTradedProductTuples`.
pub(crate) const LISTED: &str = "SELECT product.catalog_catalog_item_id, product.product_id
     FROM (
       SELECT catalog_catalog_item_id, product_id FROM pricing_market_listing_inputs WHERE status = 'active'
       UNION
       SELECT catalog_catalog_item_id, product_id FROM pricing_buyer_offer_inputs WHERE status = 'submitted'
       UNION
       SELECT catalog_catalog_item_id, product_id FROM pricing_market_trades
     ) AS product
     LEFT JOIN pricing_market_state_snapshots AS state
       ON state.catalog_catalog_item_id = product.catalog_catalog_item_id
      AND state.product_id = product.product_id
      AND state.day = $1::text::date
     ORDER BY state.updated_at NULLS FIRST, product.catalog_catalog_item_id, product.product_id
     LIMIT $2";

/// The first of `listActivePolicyDocuments`' candidates whose window covers the
/// pass's time, each bound cut to the whole milliseconds a JavaScript date
/// holds. An infinite bound is no date, so no window with one covers anything.
pub(crate) const POLICY: &str = "SELECT value FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND isfinite(effective_from)
       AND date_trunc('milliseconds', effective_from) <= $2::text::timestamptz
       AND (effective_until IS NULL
         OR isfinite(effective_until) AND $2::text::timestamptz < date_trunc('milliseconds', effective_until))
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC
     LIMIT 1";

/// The revision a stored rollup of the day is bound to.
pub(crate) const BOUND: &str =
    "SELECT stat_hygiene_policy_revision_id FROM pricing_daily_product_rollups
     WHERE catalog_catalog_item_id = $1 AND product_id = $2 AND day = $3::text::date
     ORDER BY currency_code LIMIT 1";

/// `loadMarketStatHygienePolicyRevision` of a recorded revision.
pub(crate) const REVISION: &str = "SELECT event_id, value
     FROM platform_policy_document_history
     WHERE event_id = $1
       AND policy_key = 'pricing.market-stat-hygiene'";

/// `resolveMarketStatHygienePolicyRevisionForPeriod`.
pub(crate) const PERIOD: &str = "SELECT event_id, value
     FROM platform_policy_document_history
     WHERE policy_key = 'pricing.market-stat-hygiene'
       AND status = 'active'
       AND effective_from < ($1::text::date + 1)::timestamp AT TIME ZONE 'UTC'
       AND (effective_until IS NULL OR effective_until >= ($1::text::date + 1)::timestamp AT TIME ZONE 'UTC')
       AND recorded_at < ($1::text::date + 1)::timestamp AT TIME ZONE 'UTC'
     ORDER BY effective_from DESC, recorded_at DESC, history_id DESC
     LIMIT 1";

/// The three statements of `recomputeDailyProductRollup` in one: the day's
/// facts, their rows, and the rows of currencies no longer among them.
pub(crate) const ROLLUP: &str = "WITH included_trades AS (
       SELECT currency_code, unit_price_amount, quantity, verified, sold_at, line_id
       FROM pricing_market_trades
       WHERE catalog_catalog_item_id = $1
         AND product_id = $2
         AND sold_at >= ($3::text::date)::timestamp AT TIME ZONE 'UTC'
         AND sold_at < ($3::text::date + 1)::timestamp AT TIME ZONE 'UTC'
         AND excluded = false AND currency_code IS NOT NULL
     ), trim_bounds AS (
       SELECT
         currency_code,
         CASE WHEN COUNT(*) * $4::integer::numeric / 100 >= 1
           THEN percentile_cont($4::integer::double precision / 100) WITHIN GROUP (ORDER BY unit_price_amount)
           ELSE NULL
         END AS lower_price_amount,
         CASE WHEN COUNT(*) * $4::integer::numeric / 100 >= 1
           THEN percentile_cont(1 - ($4::integer::double precision / 100)) WITHIN GROUP (ORDER BY unit_price_amount)
           ELSE NULL
         END AS upper_price_amount
       FROM included_trades
       GROUP BY currency_code
     ), facts AS (
       SELECT
         trade.currency_code,
         (array_agg(unit_price_amount ORDER BY sold_at ASC, line_id ASC))[1]
           AS first_price_amount,
         (array_agg(unit_price_amount ORDER BY sold_at DESC, line_id DESC))[1]
           AS last_price_amount,
         MIN(unit_price_amount) AS min_price_amount,
         MAX(unit_price_amount) AS max_price_amount,
         (SELECT ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY unit_price_amount))::numeric, 2)
        FROM included_trades AS median_trade
        WHERE median_trade.currency_code = trade.currency_code
          AND (bounds.lower_price_amount IS NULL
            OR median_trade.unit_price_amount BETWEEN bounds.lower_price_amount
                                                   AND bounds.upper_price_amount)) AS median_price_amount,
         COALESCE(SUM(quantity), 0)::integer AS unit_volume,
         COUNT(*)::integer AS trade_count,
         COUNT(*) FILTER (WHERE verified = true)::integer AS verified_trade_count
       FROM included_trades AS trade
       JOIN trim_bounds AS bounds ON bounds.currency_code = trade.currency_code
       GROUP BY trade.currency_code, bounds.lower_price_amount, bounds.upper_price_amount
     ), written AS (
       INSERT INTO pricing_daily_product_rollups (
         catalog_catalog_item_id, product_id, day, currency_code,
         first_price_amount, last_price_amount, min_price_amount, max_price_amount, median_price_amount,
         stat_hygiene_policy_revision_id,
         unit_volume, trade_count, verified_trade_count, updated_at
       ) SELECT $1, $2, $3::text::date, currency_code,
                first_price_amount, last_price_amount, min_price_amount, max_price_amount, median_price_amount,
                $5::text, unit_volume, trade_count, verified_trade_count, now()
         FROM facts
       ON CONFLICT (catalog_catalog_item_id, product_id, day, currency_code) DO UPDATE
       SET first_price_amount = EXCLUDED.first_price_amount,
           last_price_amount = EXCLUDED.last_price_amount,
           min_price_amount = EXCLUDED.min_price_amount,
           max_price_amount = EXCLUDED.max_price_amount,
           median_price_amount = EXCLUDED.median_price_amount,
           stat_hygiene_policy_revision_id = EXCLUDED.stat_hygiene_policy_revision_id,
           unit_volume = EXCLUDED.unit_volume,
           trade_count = EXCLUDED.trade_count,
           verified_trade_count = EXCLUDED.verified_trade_count,
           updated_at = EXCLUDED.updated_at
     )
     DELETE FROM pricing_daily_product_rollups AS rollup
     WHERE rollup.catalog_catalog_item_id = $1 AND rollup.product_id = $2 AND rollup.day = $3::text::date
       AND NOT EXISTS (SELECT 1 FROM facts WHERE facts.currency_code = rollup.currency_code)";

/// `recomputeMarketStateSnapshot`.
pub(crate) const SNAPSHOT: &str = "WITH eligible_offers AS (
       SELECT offer.price_amount
       FROM pricing_buyer_offer_inputs AS offer
       WHERE offer.catalog_catalog_item_id = $1
         AND offer.product_id = $2
         AND offer.status = 'submitted'
         AND NOT EXISTS (
           SELECT 1
           FROM pricing_market_trade_linkage_clusters AS cluster
           WHERE cluster.flagged = true
             AND (
               (offer.seller_account_id IS NOT NULL
                AND cluster.account_ids @> ARRAY[offer.buyer_account_id, offer.seller_account_id]::text[])
               OR (offer.seller_account_id IS NULL
                   AND EXISTS (
                     SELECT 1
                     FROM pricing_market_listing_inputs AS listing
                     WHERE listing.catalog_catalog_item_id = offer.catalog_catalog_item_id
                       AND listing.product_id = offer.product_id
                       AND listing.status = 'active'
                       AND cluster.account_ids @> ARRAY[offer.buyer_account_id, listing.seller_account_id]::text[]
                   ))
             )
         )
     ), listed AS (
       SELECT COUNT(*)::integer AS active_listing_count, MIN(price_amount) AS min_ask_amount
       FROM pricing_market_listing_inputs
       WHERE catalog_catalog_item_id = $1 AND product_id = $2 AND status = 'active'
     ), offered AS (
       SELECT COUNT(*)::integer AS open_offer_count, MAX(price_amount) AS max_bid_amount FROM eligible_offers
     )
     INSERT INTO pricing_market_state_snapshots (
       catalog_catalog_item_id, product_id, day,
       active_listing_count, min_ask_amount, open_offer_count, max_bid_amount, spread_amount, updated_at
     ) SELECT $1, $2, $3::text::date,
              active_listing_count, min_ask_amount, open_offer_count, max_bid_amount,
              min_ask_amount - max_bid_amount, now()
       FROM listed CROSS JOIN offered
     ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
     SET active_listing_count = EXCLUDED.active_listing_count,
         min_ask_amount = EXCLUDED.min_ask_amount,
         open_offer_count = EXCLUDED.open_offer_count,
         max_bid_amount = EXCLUDED.max_bid_amount,
         spread_amount = EXCLUDED.spread_amount,
         updated_at = EXCLUDED.updated_at";

/// Each currency's last sale, under the names `AGGREGATE` reads them by.
pub(crate) const LAST_SOLD: &str = "SELECT DISTINCT ON (currency_code)
         currency_code, sold_at AS last_sold_at, unit_price_amount::text AS last_sold_price_amount
       FROM pricing_market_trades
       WHERE catalog_catalog_item_id = $1 AND product_id = $2 AND excluded = false
         AND sold_at IS NOT NULL AND currency_code IS NOT NULL
       ORDER BY currency_code, sold_at DESC, line_id DESC";

/// `queryTradeWindowStats`.
pub(crate) const WINDOW: &str = "WITH included_trades AS (
       SELECT currency_code, unit_price_amount, quantity
       FROM pricing_market_trades
       WHERE catalog_catalog_item_id = $1
         AND product_id = $2
         AND sold_at >= $3::text::timestamptz
         AND excluded = false AND currency_code IS NOT NULL
     ), trim_bounds AS (
       SELECT
         currency_code,
         CASE WHEN COUNT(*) * $4::integer::numeric / 100 >= 1
           THEN percentile_cont($4::integer::double precision / 100) WITHIN GROUP (ORDER BY unit_price_amount)
           ELSE NULL
         END AS lower_price_amount,
         CASE WHEN COUNT(*) * $4::integer::numeric / 100 >= 1
           THEN percentile_cont(1 - ($4::integer::double precision / 100)) WITHIN GROUP (ORDER BY unit_price_amount)
           ELSE NULL
         END AS upper_price_amount
       FROM included_trades
       GROUP BY currency_code
     )
     SELECT
       trade.currency_code,
       (SELECT ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY unit_price_amount))::numeric, 2)
        FROM included_trades AS median_trade
        WHERE median_trade.currency_code = trade.currency_code
          AND (bounds.lower_price_amount IS NULL
            OR median_trade.unit_price_amount BETWEEN bounds.lower_price_amount
                                                   AND bounds.upper_price_amount))::text AS median_price_amount,
       COALESCE(SUM(quantity), 0)::integer AS unit_volume,
       COUNT(*)::integer AS trade_count
     FROM included_trades AS trade
     JOIN trim_bounds AS bounds ON bounds.currency_code = trade.currency_code
     GROUP BY trade.currency_code, bounds.lower_price_amount, bounds.upper_price_amount";

pub(crate) const ON_SALE: &str =
    "SELECT COALESCE(SUM(quantity_cap), 0)::integer AS active_listing_quantity
       FROM pricing_market_listing_inputs
       WHERE catalog_catalog_item_id = $1 AND product_id = $2 AND status = 'active'";

/// The two writes of `recomputeProductMarketAggregate` in one.
pub(crate) const AGGREGATE: &str = "WITH facts AS (
       SELECT * FROM jsonb_to_recordset($3::jsonb) AS fact (
         currency_code text, last_sold_at timestamptz, last_sold_price_amount numeric,
         median_price_30d numeric, volume_30d integer, trade_count_30d integer,
         median_price_90d numeric, volume_90d integer, trade_count_90d integer,
         sell_through_rate numeric
       )
     ), written AS (
       INSERT INTO pricing_product_market_aggregates (
         catalog_catalog_item_id, product_id, currency_code,
         last_sold_at, last_sold_price_amount,
         median_price_30d, volume_30d, trade_count_30d,
         median_price_90d, volume_90d, trade_count_90d,
         sell_through_rate, updated_at
       ) SELECT $1::text, $2::text, currency_code,
                last_sold_at, last_sold_price_amount,
                median_price_30d, volume_30d, trade_count_30d,
                median_price_90d, volume_90d, trade_count_90d,
                sell_through_rate, $4::text::timestamptz
         FROM facts
       ON CONFLICT (catalog_catalog_item_id, product_id, currency_code) DO UPDATE
       SET last_sold_at = EXCLUDED.last_sold_at,
           last_sold_price_amount = EXCLUDED.last_sold_price_amount,
           median_price_30d = EXCLUDED.median_price_30d,
           volume_30d = EXCLUDED.volume_30d,
           trade_count_30d = EXCLUDED.trade_count_30d,
           median_price_90d = EXCLUDED.median_price_90d,
           volume_90d = EXCLUDED.volume_90d,
           trade_count_90d = EXCLUDED.trade_count_90d,
           sell_through_rate = EXCLUDED.sell_through_rate,
           updated_at = EXCLUDED.updated_at
     )
     DELETE FROM pricing_product_market_aggregates AS stored
     WHERE stored.catalog_catalog_item_id = $1 AND stored.product_id = $2
       AND NOT EXISTS (SELECT 1 FROM facts WHERE facts.currency_code = stored.currency_code)";

/// `getProductMarketAggregate`, under the names it answers with.
pub(crate) const AGGREGATES: &str = "SELECT
       currency_code AS \"currencyCode\",
       last_sold_at AS \"lastSoldAt\",
       last_sold_price_amount::text AS \"lastSoldPriceAmount\",
       median_price_30d::text AS \"medianPrice30d\",
       volume_30d AS \"volume30d\",
       trade_count_30d AS \"tradeCount30d\",
       median_price_90d::text AS \"medianPrice90d\",
       volume_90d AS \"volume90d\",
       trade_count_90d AS \"tradeCount90d\",
       sell_through_rate::text AS \"sellThroughRate\"
     FROM pricing_product_market_aggregates
     WHERE catalog_catalog_item_id = $1 AND product_id = $2
     ORDER BY trade_count_90d DESC, currency_code ASC";

/// `getLatestMarketStateSnapshot`, likewise.
pub(crate) const STATE: &str = "SELECT
       day::text AS \"day\",
       active_listing_count AS \"activeListingCount\",
       min_ask_amount::text AS \"minAskAmount\",
       open_offer_count AS \"openOfferCount\",
       max_bid_amount::text AS \"maxBidAmount\",
       spread_amount::text AS \"spreadAmount\"
     FROM pricing_market_state_snapshots
     WHERE catalog_catalog_item_id = $1 AND product_id = $2
     ORDER BY pricing_market_state_snapshots.day DESC
     LIMIT 1";

/// `recomputePlatformDailyRollup`.
pub(crate) const PLATFORM: &str = "INSERT INTO pricing_platform_daily_rollups (
       day, gmv_amount, trade_count, unit_volume, order_count, verified_trade_count, updated_at
     ) SELECT
         $1::text::date,
         COALESCE(SUM(unit_price_amount * quantity) FILTER (WHERE excluded = false), 0)::numeric(14, 2),
         COUNT(*) FILTER (WHERE excluded = false)::integer,
         COALESCE(SUM(quantity) FILTER (WHERE excluded = false), 0)::integer,
         COUNT(DISTINCT order_id) FILTER (WHERE excluded = false)::integer,
         COUNT(*) FILTER (WHERE excluded = false AND verified = true)::integer,
         now()
       FROM pricing_market_trades
       WHERE sold_at >= ($1::text::date)::timestamp AT TIME ZONE 'UTC'
         AND sold_at < ($1::text::date + 1)::timestamp AT TIME ZONE 'UTC'
     ON CONFLICT (day) DO UPDATE
     SET gmv_amount = EXCLUDED.gmv_amount,
         trade_count = EXCLUDED.trade_count,
         unit_volume = EXCLUDED.unit_volume,
         order_count = EXCLUDED.order_count,
         verified_trade_count = EXCLUDED.verified_trade_count,
         updated_at = EXCLUDED.updated_at";

/// `acknowledgeTradeRollupRederive`.
pub(crate) const ACKNOWLEDGE: &str = "DELETE FROM pricing_market_trade_rollup_rederive_queue
     WHERE catalog_catalog_item_id = $1
       AND product_id = $2
       AND day = $3::text::date
       AND generation = $4";

/// One leased pass of `pricing.market-rollups-closer`.
pub async fn run_market_rollups(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&MarketRollups, interval_ms, target, control, owner).await
}

/// The one time and the one policy a pass runs with.
struct Pass {
    now: String,
    /// `now` in milliseconds.
    at: i64,
    hygiene: Hygiene,
}

impl Pass {
    /// `days` whole days before the pass.
    fn before(&self, days: i64) -> Result<String, Error> {
        iso(add_days(self.at, -days)).ok_or(Error::State)
    }

    /// The pass's own UTC day.
    fn today(&self) -> &str {
        &self.now[..10]
    }
}

/// A step, and the pass it belongs to.
pub struct Item {
    step: Step,
    pass: Arc<Pass>,
}

/// Public so the host's registry reads its schedule.
pub struct MarketRollups;
impl Job for MarketRollups {
    const SCHEDULE: Schedule = Schedule {
        name: "pricing.market-rollups-closer",
        target: "pricing",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Item;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Item>, Error> {
        let now = now()?;
        let Parsed::Ms(at) = parse(&now) else {
            return Err(Error::State);
        };
        let documents = rows(handler, POLICY, &[&POLICY_KEY, &now]).await?;
        let hygiene = match documents.first() {
            Some(row) => decoded(row, 0)?,
            None => Hygiene::LAUNCH,
        };
        let pass = Pass { now, at, hygiene };
        let since = pass.before(hygiene.trailing_days)?;
        let queued = rows(handler, QUEUED, &[&QUEUE_LIMIT]).await?;
        let queued = queued
            .iter()
            .map(|row| Ok((product_day(row)?, get(row, 3)?)));
        let queued = queued.collect::<Result<_, Error>>()?;
        let recent = rows(handler, RECENT, &[&since, &LIMIT]).await?;
        let recent = recent.iter().map(product_day).collect::<Result<_, _>>()?;
        let listed = rows(handler, LISTED, &[&pass.today(), &LIMIT]).await?;
        let listed = listed.iter().map(product).collect::<Result<_, _>>()?;
        let pass = Arc::new(pass);
        let steps = steps(queued, recent, listed);
        Ok(steps
            .into_iter()
            .map(|step| Item {
                step,
                pass: pass.clone(),
            })
            .collect())
    }

    async fn run(&self, handler: &mut Handler<'_>, item: &Item) -> Result<bool, Error> {
        match &item.step {
            Step::Rollup(day) => roll_up(handler, day).await?,
            Step::Platform(day) => {
                execute(handler, PLATFORM, &[day]).await?;
            }
            Step::Refresh { product, traded } => {
                refresh(handler, product, &item.pass).await?;
                if *traded {
                    publish(handler, product, &item.pass).await?;
                }
            }
            Step::Acknowledge(ProductDay { product, day }, generation) => {
                let Product {
                    catalog_item,
                    product,
                } = product;
                let row: [&(dyn ToSql + Sync); 4] = [catalog_item, product, day, generation];
                return Ok(execute(handler, ACKNOWLEDGE, &row).await? > 0);
            }
        }
        Ok(true)
    }
}

/// `recomputeDailyProductRollup`, under the revision the day is bound to.
async fn roll_up(handler: &Handler<'_>, day: &ProductDay) -> Result<(), Error> {
    let Product {
        catalog_item,
        product,
    } = &day.product;
    let bound = rows(handler, BOUND, &[catalog_item, product, &day.day]).await?;
    let (revision, trim) = match bound.first() {
        Some(row) => {
            let revision: String = get(row, 0)?;
            match built_in_trim(&revision) {
                Some(trim) => (revision, trim),
                None => {
                    let recorded = rows(handler, REVISION, &[&revision]).await?;
                    recorded_trim(recorded.first().ok_or(Error::Handler)?)?
                }
            }
        }
        None => match rows(handler, PERIOD, &[&day.day]).await?.first() {
            Some(row) => recorded_trim(row)?,
            None => (COMPILED_REVISION.into(), Hygiene::LAUNCH.trim_percentile),
        },
    };
    let day = [catalog_item, product, &day.day];
    execute(handler, ROLLUP, &[day[0], day[1], day[2], &trim, &revision]).await?;
    Ok(())
}

/// A recorded revision's id and its trim.
fn recorded_trim(row: &Row) -> Result<(String, i32), Error> {
    Ok((get(row, 0)?, decoded(row, 1)?.trim_percentile))
}

/// The product's market state of today and its aggregate.
async fn refresh(handler: &Handler<'_>, product: &Product, pass: &Pass) -> Result<(), Error> {
    let Product {
        catalog_item: item,
        product,
    } = product;
    let hygiene = pass.hygiene;
    execute(handler, SNAPSHOT, &[item, product, &pass.today()]).await?;
    let sold = rows(handler, LAST_SOLD, &[item, product]).await?;
    let mut windows = Vec::new();
    for days in [hygiene.short_days, hygiene.long_days] {
        let since = pass.before(days)?;
        let read = [item, product, &since];
        let trim = &hygiene.trim_percentile;
        let read = rows(handler, WINDOW, &[read[0], read[1], read[2], trim]).await?;
        windows.push(read.iter().map(window).collect::<Result<Vec<_>, _>>()?);
    }
    let on_sale = rows(handler, ON_SALE, &[item, product]).await?;
    let on_sale: i32 = get(on_sale.first().ok_or(Error::State)?, 0)?;
    let aggregates = sold.iter().map(|row| {
        let last = node_row(row)?;
        let (short, long) = (&windows[0], &windows[1]);
        Ok(aggregate(
            last,
            short,
            long,
            on_sale,
            hygiene.minimum_sample,
        ))
    });
    let aggregates = Value::Array(aggregates.collect::<Result<_, Error>>()?);
    execute(handler, AGGREGATE, &[item, product, &aggregates, &pass.now]).await?;
    Ok(())
}

/// `emitProductMarketStatsPatch`: the stats as stored, for the item's page.
async fn publish(handler: &Handler<'_>, product: &Product, pass: &Pass) -> Result<(), Error> {
    let of = [&product.catalog_item, &product.product];
    let aggregates = rows(handler, AGGREGATES, &[of[0], of[1]]).await?;
    let aggregates = aggregates
        .iter()
        .map(|row| node_row(row).map(Value::Object));
    let aggregates = Value::Array(aggregates.collect::<Result<_, _>>()?);
    let state = rows(handler, STATE, &[of[0], of[1]]).await?;
    let state = state.first().map(node_row).transpose()?;
    let topics = [format!("item:{}", product.catalog_item)];
    let patch = patch(product, &topics, aggregates, state.into());
    let input = Patch {
        source_global_position: pass.at,
        projection_name: PROJECTION,
        patch_key: &format!("market-stats:{}", key(product)),
        topics: &topics,
        recorded_at: &pass.now,
        patch: &patch,
    };
    record(handler, &input).await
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

/// The policy in a column. One that does not decode ends the pass, as the
/// incumbent's throw does.
fn decoded(row: &Row, column: usize) -> Result<Hygiene, Error> {
    Hygiene::decode(&get(row, column)?).ok_or(Error::Handler)
}

fn product(row: &Row) -> Result<Product, Error> {
    Ok(Product {
        catalog_item: get(row, 0)?,
        product: get(row, 1)?,
    })
}

fn product_day(row: &Row) -> Result<ProductDay, Error> {
    Ok(ProductDay {
        product: product(row)?,
        day: get(row, 2)?,
    })
}

fn window(row: &Row) -> Result<Window, Error> {
    Ok(Window {
        currency: get(row, 0)?,
        median: get(row, 1)?,
        volume: get(row, 2)?,
        trades: get(row, 3)?,
    })
}
