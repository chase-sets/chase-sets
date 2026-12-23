//! Pricing's daily market rollups closer as a leased scheduled job. It derives
//! each sold product's day, each day of the platform and each product's current
//! market state again from the Trades Tape and the listing and offer inputs.
//! See the README for what differs from the incumbent.
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// The most product days and the most products a pass reads, as the worker
/// asks (`limit: 500`).
pub const LIMIT: i64 = 500;
/// `DEFAULT_REDERIVE_QUEUE_LIMIT`.
pub const QUEUE_LIMIT: i64 = 100;

pub const POLICY_KEY: &str = "pricing.market-stat-hygiene";
/// The revisions a stored rollup may name that no policy document holds.
pub const LEGACY_REVISION: &str = "pricing.market-stat-hygiene/legacy-untrimmed-v1";
pub const COMPILED_REVISION: &str = "pricing.market-stat-hygiene/compiled-v1";

/// `MarketStatHygienePolicyValue`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hygiene {
    pub minimum_sample: i32,
    pub short_days: i64,
    pub long_days: i64,
    pub trim_percentile: i32,
    pub trailing_days: i64,
}

impl Hygiene {
    pub const LAUNCH: Self = Self {
        minimum_sample: 3,
        short_days: 30,
        long_days: 90,
        trim_percentile: 5,
        trailing_days: 3,
    };

    /// `decodeMarketStatHygienePolicyValue` of a document whose dials are JSON
    /// numbers. The incumbent's `Number()` would also take texts and booleans.
    pub fn decode(value: &Value) -> Option<Self> {
        let whole = |value: &Value, min: i64, max: i64| {
            let number = value.as_f64()?;
            #[allow(clippy::cast_possible_truncation)]
            let whole = number as i64;
            #[allow(clippy::cast_precision_loss)]
            ((min..=max).contains(&whole) && whole as f64 == number).then_some(whole)
        };
        let lookback = &value["lookbackDays"];
        let hygiene = Self {
            minimum_sample: whole(&value["minimumTradeSample"], 1, 50)?
                .try_into()
                .ok()?,
            short_days: whole(&lookback["short"], 1, 365)?,
            long_days: whole(&lookback["long"], 1, 365)?,
            trim_percentile: whole(&value["outlierTrimPercentile"], 0, 25)?
                .try_into()
                .ok()?,
            trailing_days: whole(&value["rollupCloserTrailingWindowDays"], 1, 30)?,
        };
        (hygiene.long_days >= hygiene.short_days).then_some(hygiene)
    }
}

/// The trim of a revision that is built in rather than recorded.
pub fn built_in_trim(revision: &str) -> Option<i32> {
    match revision {
        LEGACY_REVISION => Some(0),
        COMPILED_REVISION => Some(Hygiene::LAUNCH.trim_percentile),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Product {
    pub catalog_item: String,
    pub product: String,
}

/// A product on one UTC day, as `YYYY-MM-DD`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ProductDay {
    pub product: Product,
    pub day: String,
}

/// One thing a pass does, in a transaction of its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// `recomputeDailyProductRollup`.
    Rollup(ProductDay),
    /// `recomputePlatformDailyRollup`.
    Platform(String),
    /// `recomputeMarketStateSnapshot` and `recomputeProductMarketAggregate`,
    /// published when the product is one the pass found trades of.
    Refresh { product: Product, traded: bool },
    /// `acknowledgeTradeRollupRederive` of the generation the pass read.
    Acknowledge(ProductDay, i64),
}

/// What a pass does, in order. A queued day is acknowledged as soon as
/// everything that depends on it has run, so a pass that ends early keeps what
/// it did. Then the days of the trailing window and the products take turns, as
/// a pass lists every one of those days again and may not have time for both.
/// Neither reads what the other writes.
pub fn steps(
    queued: Vec<(ProductDay, i64)>,
    recent: Vec<ProductDay>,
    listed: Vec<Product>,
) -> Vec<Step> {
    let days = queued.iter().map(|(day, _)| day).chain(&recent);
    let traded: HashSet<Product> = days.map(|day| day.product.clone()).collect();
    let (mut rolled, mut platform, mut refreshed) =
        (HashSet::new(), HashSet::new(), HashSet::new());
    let mut steps = Vec::new();
    for (day, generation) in queued {
        rolled.insert(day.clone());
        steps.push(Step::Rollup(day.clone()));
        if platform.insert(day.day.clone()) {
            steps.push(Step::Platform(day.day.clone()));
        }
        if refreshed.insert(day.product.clone()) {
            steps.push(Step::Refresh {
                product: day.product.clone(),
                traded: true,
            });
        }
        steps.push(Step::Acknowledge(day, generation));
    }
    let (mut rollups, mut refreshes, mut platforms) = (Vec::new(), Vec::new(), Vec::new());
    for day in recent {
        if platform.insert(day.day.clone()) {
            platforms.push(Step::Platform(day.day.clone()));
        }
        if rolled.insert(day.clone()) {
            rollups.push(Step::Rollup(day));
        }
    }
    for product in listed {
        if refreshed.insert(product.clone()) {
            let traded = traded.contains(&product);
            refreshes.push(Step::Refresh { product, traded });
        }
    }
    let (mut rollups, mut refreshes) = (rollups.into_iter(), refreshes.into_iter());
    loop {
        let turn = [rollups.next(), refreshes.next()];
        if turn == [None, None] {
            break;
        }
        steps.extend(turn.into_iter().flatten());
    }
    steps.append(&mut platforms);
    steps
}

/// `TradeWindowStats`, before the minimum sample applies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Window {
    pub currency: String,
    pub median: Option<String>,
    pub volume: i32,
    pub trades: i32,
}

/// A product's aggregate in the currency of its last sale: the row as read,
/// with both windows and the Sell-Through Rate added. `listed` is the quantity
/// still on sale.
pub fn aggregate(
    mut last: Map<String, Value>,
    short: &[Window],
    long: &[Window],
    listed: i32,
    minimum_sample: i32,
) -> Value {
    let mut stats = |windows: &[Window], days: &str| {
        let window = windows
            .iter()
            .find(|window| last["currency_code"] == *window.currency);
        let (volume, trades) = window.map_or((0, 0), |window| (window.volume, window.trades));
        let median = window
            .filter(|window| window.trades >= minimum_sample)
            .and_then(|window| window.median.clone());
        last.insert(format!("median_price_{days}"), median.into());
        last.insert(format!("volume_{days}"), volume.into());
        last.insert(format!("trade_count_{days}"), trades.into());
        volume
    };
    let sold = f64::from(stats(short, "30d"));
    stats(long, "90d");
    let supply = sold + f64::from(listed);
    let rate = (supply > 0.0).then(|| js::to_fixed_4(sold / supply));
    last.insert("sell_through_rate".into(), rate.into());
    Value::Object(last)
}

pub const PROJECTION: &str = "pricing-market-rollups-closer";

/// `tupleKey`.
pub fn key(product: &Product) -> String {
    format!("{}:{}", product.catalog_item, product.product)
}

/// `createPricingProductMarketStatsPatch`.
pub fn patch(product: &Product, topics: &[String], aggregates: Value, state: Value) -> Value {
    json!({
        "kind": "projection.patch",
        "context": "pricing",
        "projection": PROJECTION,
        "topics": topics,
        "changes": [{
            "op": "summary",
            "entity": "pricing.productMarketStats",
            "id": key(product),
            "value": { "aggregates": aggregates, "marketState": state },
        }],
    })
}
