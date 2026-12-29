//! The Demand Curve of a product from what one seller's own connection read of
//! the provider's market. From `seller-market-curve.ts` and `matchOwnSales`, with
//! what `calculateDemandCurve` and its condition ladder make of sales that are all
//! of one condition.

use std::{
    cmp::Reverse,
    collections::HashSet,
    f64::consts::LN_2,
    iter::{once, repeat_n},
};

use chase_sets_pricing_js_math::{exp, pow};
use chase_sets_pricing_repricing_round_planner::{CurvePoint, SupplyStatus};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde::{Deserialize, Deserializer, de::Error};
use serde_json::{Value, json};

use crate::Product;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

/// What a private curve is built by, of `SellerMarketCurvePolicies`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policies {
    pub demand_curve: DemandCurvePolicy,
    pub market_estimate: MarketEstimatePolicy,
    pub stat_hygiene: StatHygienePolicy,
    pub provider_observation: ProviderObservationPolicy,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemandCurvePolicy {
    /// From the best to the worst.
    pub condition_order: Vec<String>,
    pub decay_half_life_days: f64,
    pub history_days: i64,
    pub sales_limit: usize,
    pub hopeless_horizon_days: f64,
    pub fresh_for_hours: i64,
    pub percentiles: Vec<f64>,
    pub sibling_ratio_reach_limit: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketEstimatePolicy {
    pub source_weights: SourceWeights,
    pub minimum_effective_sample_size: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceWeights {
    pub external_comp: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatHygienePolicy {
    pub minimum_trade_sample: usize,
    pub outlier_trim_percentile: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderObservationPolicy {
    #[serde(deserialize_with = "decimal")]
    pub free_shipping_threshold: f64,
}

fn decimal<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    let text = String::deserialize(deserializer)?;
    text.parse().map_err(D::Error::custom)
}

/// What the provider calls a product.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Name {
    pub condition: String,
    pub variant: String,
    pub language: String,
}

/// What one seller's connection read of the market of one Catalog item, without
/// the sales that were their own.
#[derive(Clone, Debug, Deserialize)]
#[serde(from = "Rows")]
pub struct Evidence {
    sales: Vec<Sale>,
    pub own_sales_excluded: usize,
    supply: Option<Supply>,
}

/// The evidence as it is stored, the earliest sales first. Times are in
/// milliseconds.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rows {
    sales: Vec<Sale>,
    own_sales: Vec<OwnSale>,
    supply: Option<Supply>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sale {
    #[serde(flatten)]
    name: Name,
    quantity: i64,
    unit_cents: i64,
    shipping_cents: i64,
    sold_at: i64,
    /// How many alike there were, by the read that saw the most.
    occurrences: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OwnSale {
    quantity: i64,
    unit_cents: i64,
    sold_at: i64,
}

/// The asks of the latest read that saw any, which leaves out the seller's own.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Supply {
    captured_at: i64,
    /// Whether the read saw every ask.
    complete: bool,
    asks: Vec<Ask>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ask {
    #[serde(flatten)]
    name: Name,
    delivered_cents: i64,
    seller: i64,
}

impl From<Rows> for Evidence {
    /// The provider does not say whose a sale was. As in `matchOwnSales`, each of
    /// the seller's own takes out the earliest one left of its quantity and price
    /// within a day of it.
    fn from(rows: Rows) -> Self {
        let mut sales = rows.sales;
        let mut own_sales_excluded = 0;
        for own in rows.own_sales {
            let near = own.sold_at - DAY..=own.sold_at + DAY;
            let alike = sales.iter_mut().find(|sale| {
                sale.occurrences > 0
                    && (sale.quantity, sale.unit_cents) == (own.quantity, own.unit_cents)
                    && near.contains(&sale.sold_at)
            });
            if let Some(sale) = alike {
                sale.occurrences -= 1;
                own_sales_excluded += 1;
            }
        }
        Self {
            sales,
            own_sales_excluded,
            supply: rows.supply,
        }
    }
}

impl Evidence {
    /// The sales of a name's variant and language, in any condition.
    fn sales_like<'a>(&'a self, name: &'a Name) -> impl Iterator<Item = &'a Sale> {
        let alike = self.sales.iter().filter(|sale| sale.name.is_like(name));
        alike.flat_map(|sale| repeat_n(sale, sale.occurrences))
    }
}

impl Name {
    fn is_like(&self, other: &Self) -> bool {
        self.variant == other.variant && self.language == other.language
    }
}

impl Sale {
    /// `effectiveSaleAmountExact`: what a unit sold for, with its share of the
    /// order's shipping from the threshold on.
    fn price(&self, free_shipping_threshold: f64) -> f64 {
        let unit = amount(self.unit_cents);
        if unit < free_shipping_threshold {
            return unit;
        }
        unit + amount(self.shipping_cents) / self.quantity.max(1) as f64
    }
}

/// The double nearest to an amount of cents, which `Number` reads its text as.
fn amount(cents: i64) -> f64 {
    cents as f64 / 100.0
}

/// A curve as `DemandCurveWithPoints` and what it was built from as
/// `SellerMarketSource`.
#[derive(Clone, Debug, PartialEq)]
pub struct PrivateCurve {
    pub curve: Value,
    pub source: Value,
}

/// `buildSellerMarketCurve`: the curve of `product`, which sold as `name`, in the
/// currency its evidence is in. None when the evidence is old or not enough, or
/// when the order of conditions does not have the name's.
pub fn build(
    evidence: &Evidence,
    product: &Product,
    name: &Name,
    currency: &str,
    at: &str,
    policies: &Policies,
) -> Option<PrivateCurve> {
    let Parsed::Ms(now) = time::parse(at) else {
        return None;
    };
    let policy = &policies.demand_curve;
    let conditions = &policy.condition_order;
    let target = conditions.iter().position(|own| *own == name.condition)?;
    let supply = evidence.supply.as_ref()?;
    let fresh_for = policy.fresh_for_hours * HOUR;
    if supply.captured_at < now - fresh_for {
        return None;
    }

    let threshold = policies.provider_observation.free_shipping_threshold;
    let mut newest: Vec<_> = evidence
        .sales_like(name)
        .filter(|sale| sale.name.condition == name.condition)
        .collect();
    newest.sort_by_key(|sale| Reverse(sale.sold_at));
    newest.truncate(policy.sales_limit);
    // The price and time of each, the newest first.
    let mut sales: Vec<(f64, i64)> = newest
        .iter()
        .map(|sale| (sale.price(threshold), sale.sold_at))
        .filter(|(price, _)| *price > 0.0)
        .collect();
    // As many as the limit say nothing of the time before the oldest of them.
    let capped = sales.len() == policy.sales_limit;
    let start = match sales.last() {
        Some((_, oldest)) if capped => *oldest,
        _ => now - policy.history_days * DAY,
    };
    trim_tails(&mut sales, policies.stat_hygiene.outlier_trim_percentile);
    if sales.len() < policies.stat_hygiene.minimum_trade_sample {
        return None;
    }

    let days = |ms: i64| ms as f64 / DAY as f64;
    let half_life = policy.decay_half_life_days;
    let estimate = &policies.market_estimate;
    let weight = |sold_at: i64| {
        pow(0.5, days(now - sold_at) / half_life) * estimate.source_weights.external_comp
    };
    let mut weighted: Vec<_> = sales
        .iter()
        .map(|(price, sold_at)| (*price, weight(*sold_at)))
        .collect();
    weighted.sort_by(|a, b| a.0.total_cmp(&b.0));
    let squares: f64 = weighted.iter().map(|(_, weight)| weight * weight).sum();
    // Each price with the weight of the sales up to it.
    let mut total = 0.0;
    for (_, weight) in &mut weighted {
        total += *weight;
        *weight = total;
    }
    if squares <= 0.0 || total * total / squares < estimate.minimum_effective_sample_size {
        return None;
    }

    let medians = medians(evidence, name, conditions, threshold);
    let ladder = Ladder::new(&medians, target, policy.sibling_ratio_reach_limit);
    let rivals: Vec<_> = supply
        .asks
        .iter()
        .filter(|ask| ask.name.is_like(name))
        .filter_map(|ask| {
            let rank = conditions
                .iter()
                .position(|own| *own == ask.name.condition)?;
            Some((
                amount(ask.delivered_cents) * ladder.multipliers[rank],
                ask.seller,
            ))
        })
        .collect();
    let supply_status = if supply.complete {
        SupplyStatus::Observed
    } else {
        SupplyStatus::Truncated
    };
    let decay = LN_2 / half_life;
    let hour = 1.0 / 24.0;
    let observed = days(now - start).max(hour);
    let exposure = ((1.0 - exp(-decay * observed)) / decay).max(hour);
    let points = policy.percentiles.iter().map(|&percentile| {
        let price = price_at(&weighted, percentile / 100.0 * total);
        let qualifying = sales.iter().filter(|(own, _)| *own >= price);
        let arrivals: f64 = qualifying
            .clone()
            .map(|(_, sold_at)| exp(-decay * (now - sold_at) as f64 / DAY as f64))
            .sum();
        let interval = (arrivals > 0.0).then(|| exposure / arrivals);
        let sellers = supply.complete.then(|| {
            let cheaper = rivals.iter().filter(|(own, _)| *own <= price);
            cheaper
                .map(|(_, seller)| seller)
                .collect::<HashSet<_>>()
                .len() as f64
        });
        let share = sellers.map(|sellers| 1.0 / (sellers + 1.0));
        let sell_days = interval
            .zip(share)
            .map(|(interval, share)| LN_2 * interval / share);
        CurvePoint {
            percentile,
            price_amount: money(price),
            buyer_arrival_interval_days: interval,
            competing_seller_count: sellers,
            store_win_share: share,
            median_sell_days: sell_days,
            qualifying_sale_count: qualifying.count() as f64,
            history_capped: capped,
            hopeless: sell_days.is_some_and(|days| days > policy.hopeless_horizon_days),
            supply_status,
            sales_coverage: Some("complete".to_owned()),
        }
    });

    let captured_at = time::iso(supply.captured_at)?;
    let curve = json!({
        "catalogItemId": product.catalog_item_id,
        "productId": product.product_id,
        "version": 0,
        "providerCondition": name.condition,
        "providerVariant": name.variant,
        "providerLanguage": name.language,
        "fingerprint": format!("seller-market:{captured_at}:{}", newest.len()),
        "modelVersion": "seller-market-evidence-v1",
        "policyRevisionId": "seller-market-evidence-launch-policy",
        "ladderMethod": ladder.method,
        "anchorCondition": ladder.anchor.map(|rank| &conditions[rank]),
        "exposureStartReason": if capped { "sales-cap" } else { "history-window" },
        "salesCoverage": "complete",
        "supplyStatus": supply_status,
        "ownSellerExclusionApplied": true,
        "builtAt": at,
        "currencyCode": currency,
        "freshUntil": time::iso(supply.captured_at + fresh_for)?,
        "points": points.collect::<Vec<_>>(),
    });
    let source = json!({
        "kind": "seller-tcgplayer",
        "capturedAt": captured_at,
        "saleCount": newest.len(),
        "ownSalesExcluded": evidence.own_sales_excluded,
    });
    Some(PrivateCurve { curve, source })
}

/// Leaves out the prices beyond the percentile of either tail, once there are
/// enough of them for it to name one.
fn trim_tails(sales: &mut Vec<(f64, i64)>, percentile: f64) {
    if sales.len() as f64 * percentile / 100.0 < 1.0 {
        return;
    }
    let mut prices: Vec<_> = sales.iter().map(|(price, _)| *price).collect();
    prices.sort_by(f64::total_cmp);
    let at = |fraction: f64| {
        let position = (prices.len() - 1) as f64 * fraction;
        let below = position.floor();
        let (from, to) = (prices[below as usize], prices[position.ceil() as usize]);
        from + (to - from) * (position - below)
    };
    let trim = percentile / 100.0;
    let kept = at(trim)..=at(1.0 - trim);
    sales.retain(|(price, _)| kept.contains(price));
}

/// The price at which the weight of the sales up to it reaches `target`.
fn price_at(sales: &[(f64, f64)], target: f64) -> f64 {
    let reached = sales.iter().position(|(_, sum)| *sum >= target);
    let upper = reached.unwrap_or(sales.len() - 1);
    let lower = upper.saturating_sub(1);
    let ((below, before), (above, after)) = (sales[lower], sales[upper]);
    let offset = if upper == lower {
        0.0
    } else {
        (target - before) / (after - before)
    };
    below + (above - below) * offset
}

fn money(value: f64) -> String {
    js::to_fixed_2(((value + f64::EPSILON) * 100.0).round() / 100.0)
}

/// The median price of each condition, or None for one that has none or whose
/// median is nothing.
fn medians(
    evidence: &Evidence,
    name: &Name,
    conditions: &[String],
    free_shipping_threshold: f64,
) -> Vec<Option<f64>> {
    let median = |condition: &String| {
        let own = evidence
            .sales_like(name)
            .filter(|sale| sale.name.condition == *condition);
        let mut prices: Vec<_> = own
            .map(|sale| sale.price(free_shipping_threshold))
            .collect();
        prices.sort_by(f64::total_cmp);
        let middle = prices.len() / 2;
        let upper = *prices.get(middle)?;
        let median = if prices.len() % 2 == 1 {
            upper
        } else {
            (prices[middle - 1] + upper) / 2.0
        };
        (median > 0.0).then_some(median)
    };
    conditions.iter().map(median).collect()
}

/// `ConditionLadder`: what a price in each condition is worth in the target's.
struct Ladder {
    method: &'static str,
    /// The condition whose price stands in for the target's.
    anchor: Option<usize>,
    multipliers: Vec<f64>,
}

impl Ladder {
    fn new(medians: &[Option<f64>], target: usize, reach: f64) -> Self {
        Self::of_siblings(medians, target, reach).unwrap_or_else(|| Self {
            method: "neutral-condition-fallback",
            anchor: None,
            multipliers: vec![1.0; medians.len()],
        })
    }

    /// A condition without a price takes that of the nearest better one, or else
    /// of the nearest worse one, and none is worth more than a better one. None
    /// when no condition has a price.
    fn of_siblings(medians: &[Option<f64>], target: usize, reach: f64) -> Option<Self> {
        let priced = |rank: usize| {
            let mut nearest = once(rank)
                .chain((0..rank).rev())
                .chain(rank + 1..medians.len());
            nearest.find_map(|near| Some((near, medians[near]?)))
        };
        let mut ceiling = f64::INFINITY;
        let mut values = Vec::with_capacity(medians.len());
        for rank in 0..medians.len() {
            ceiling = ceiling.min(priced(rank)?.1);
            values.push(ceiling);
        }
        let least = values[0] / reach;
        let worth = |rank: usize| values[rank].max(least);
        let (anchor, _) = priced(target)?;
        Some(Self {
            method: "sibling-market-ratio",
            anchor: (anchor != target).then_some(anchor),
            multipliers: (0..values.len())
                .map(|rank| worth(target) / worth(rank))
                .collect(),
        })
    }
}
