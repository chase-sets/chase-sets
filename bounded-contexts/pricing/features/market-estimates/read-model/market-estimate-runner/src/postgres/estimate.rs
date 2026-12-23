//! `calculateBlendedMarketValueEstimate`, the policy it runs under and what
//! `decideMarketPriceEstimate` publishes of it. The arithmetic is
//! JavaScript's, on doubles, in its order. The powers are the platform's, so
//! two builds can differ in a weight's last bits.
use crate::{ESTIMATED, js::to_number};
use chase_sets_projection_runner::{
    js::{to_fixed_2, trim},
    time::{Parsed, iso, parse},
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(crate) const DAY_MS: i64 = 24 * HOUR_MS;
pub(crate) const HOUR_MS: i64 = 60 * 60 * 1000;

/// `MarketEstimatePolicyValue`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Policy {
    pub half_life_days: f64,
    pub lookback_days: i64,
    pub percentile: f64,
    pub band_low: f64,
    pub band_high: f64,
    pub verified_weight: f64,
    pub platform_weight: f64,
    pub external_weight: f64,
    pub minimum_sales: f64,
    pub minimum_effective: f64,
    pub outlier_ratio: f64,
    pub maximum_share: f64,
    pub medium: f64,
    pub high: f64,
    pub fresh_for_hours: i64,
}

impl Policy {
    /// `MARKET_ESTIMATE_LAUNCH_POLICY_VALUE`.
    pub(crate) const LAUNCH: Self = Self {
        half_life_days: 7.0,
        lookback_days: 90,
        percentile: 50.0,
        band_low: 20.0,
        band_high: 80.0,
        verified_weight: 1.0,
        platform_weight: 0.7,
        external_weight: 0.4,
        minimum_sales: 3.0,
        minimum_effective: 2.0,
        outlier_ratio: 10.0,
        maximum_share: 0.3,
        medium: 8.0,
        high: 20.0,
        fresh_for_hours: 48,
    };

    /// `decodeMarketEstimatePolicyValue`. None: it throws.
    pub(crate) fn decode(value: &Value) -> Option<Self> {
        let value = value.as_object()?;
        let number = |raw: Option<&Value>, min: f64, max: f64| {
            let number = to_number(raw);
            (min..=max).contains(&number).then_some(number)
        };
        let whole = |raw: Option<&Value>, min: f64, max: f64| {
            number(raw, min, max).filter(|number| number.fract() == 0.0)
        };
        let share = |raw: Option<&Value>| number(raw, 0.0, 1.0).filter(|share| *share > 0.0);
        let weights = value.get("sourceWeights")?.as_object()?;
        let samples = value.get("confidenceSampleSizes")?.as_object()?;
        let launch = Self::LAUNCH;
        let policy = Self {
            half_life_days: whole(value.get("decayHalfLifeDays"), 1.0, 365.0)?,
            lookback_days: whole(value.get("lookbackDays"), 1.0, 365.0)? as i64,
            percentile: whole(value.get("estimatePercentile"), 1.0, 99.0)?,
            band_low: whole(value.get("bandLowPercentile"), 0.0, 99.0)?,
            band_high: whole(value.get("bandHighPercentile"), 1.0, 100.0)?,
            verified_weight: share(weights.get("platformVerifiedTrade"))?,
            platform_weight: share(weights.get("platformTrade"))?,
            external_weight: share(weights.get("externalComp"))?,
            minimum_sales: whole(value.get("minimumComparableSales"), 1.0, 50.0)?,
            // Added after the first published policies, so a stored one may lack them.
            minimum_effective: match value.get("minimumEffectiveSampleSize") {
                None => launch.minimum_effective,
                stored => number(stored, 1.0, 50.0)?,
            },
            outlier_ratio: match value.get("outlierPriceRatio") {
                None => launch.outlier_ratio,
                stored => number(stored, 2.0, 1000.0)?,
            },
            maximum_share: match value.get("maximumParticipantWeightShare") {
                None => launch.maximum_share,
                stored => share(stored)?,
            },
            medium: whole(samples.get("medium"), 1.0, 500.0)?,
            high: whole(samples.get("high"), 1.0, 500.0)?,
            fresh_for_hours: whole(value.get("freshForHours"), 1.0, 336.0)? as i64,
        };
        let ordered = policy.band_low <= policy.percentile
            && policy.percentile <= policy.band_high
            && policy.verified_weight >= policy.platform_weight
            && policy.platform_weight >= policy.external_weight
            && policy.high >= policy.medium;
        ordered.then_some(policy)
    }
}

/// Where a comparable sale comes from. A verified trade of the same time as an
/// unverified one of its pair stands for it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Source {
    Platform {
        verified: bool,
        buyer: String,
        seller: String,
    },
    External,
}

/// `ComparableSale`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Sale {
    pub price: f64,
    /// In milliseconds.
    pub at: i64,
    pub source: Source,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Counts {
    pub verified: usize,
    pub platform: usize,
    pub external: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Estimate {
    pub amount: String,
    pub low: String,
    pub high: String,
    pub confidence: &'static str,
    pub counts: Counts,
}

/// A sale by its share of the blend.
#[derive(Clone, Copy)]
pub(crate) struct Weighted<'a> {
    pub price: f64,
    pub weight: f64,
    /// None for an external comparable.
    pub buyer: Option<&'a str>,
}

/// A trade without its buyer or seller, which the incumbent throws over.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Unattributed;

/// The estimate, or None below one of its gates.
pub(crate) fn estimate(
    sales: Vec<Sale>,
    policy: &Policy,
    now: i64,
) -> Result<Option<Estimate>, Unattributed> {
    let sales = one_per_pair(sales)?;
    let mut counts = Counts::default();
    let mut buyers = HashSet::new();
    for sale in &sales {
        match &sale.source {
            Source::Platform {
                verified, buyer, ..
            } => {
                if *verified {
                    counts.verified += 1;
                } else {
                    counts.platform += 1;
                }
                buyers.insert(buyer.as_str());
            }
            Source::External => counts.external += 1,
        }
    }
    let evidence = (buyers.len() + counts.external) as f64;
    if evidence < policy.minimum_sales {
        return Ok(None);
    }

    let weighted = sales.iter().map(|sale| {
        // A sale after now has a negative age and weighs more than one, so
        // every weight moves by the same factor as time passes.
        let age_days = (now - sale.at) as f64 / DAY_MS as f64;
        let decay = 0.5_f64.powf(age_days / policy.half_life_days);
        let (source, buyer) = match &sale.source {
            Source::Platform {
                verified: true,
                buyer,
                ..
            } => (policy.verified_weight, Some(buyer.as_str())),
            Source::Platform { buyer, .. } => (policy.platform_weight, Some(buyer.as_str())),
            Source::External => (policy.external_weight, None),
        };
        Weighted {
            price: sale.price,
            weight: decay * source,
            buyer,
        }
    });
    let mut weighted: Vec<_> = weighted
        .filter(|sale| sale.weight > 0.0 && sale.weight.is_finite())
        .collect();
    cap_buyers(&mut weighted, policy.maximum_share);
    let total = weighted.iter().fold(0.0, |sum, sale| sum + sale.weight);
    if total <= 0.0 || !total.is_finite() {
        return Ok(None);
    }
    let squares = weighted
        .iter()
        .fold(0.0, |sum, sale| sum + sale.weight * sale.weight);
    if (total * total) / squares < policy.minimum_effective {
        return Ok(None);
    }

    // Every price is held within a ratio of the platform trades' median, or of
    // all of them where no trade is left.
    let core: Vec<_> = weighted
        .iter()
        .filter(|sale| sale.buyer.is_some())
        .copied()
        .collect();
    let core = cumulative(if core.is_empty() {
        weighted.clone()
    } else {
        core
    });
    let core = percentile(&core, core.last().map_or(0.0, |(_, sum)| *sum), 50.0);
    let (floor, ceiling) = (core / policy.outlier_ratio, core * policy.outlier_ratio);
    for sale in &mut weighted {
        sale.price = sale.price.max(floor).min(ceiling);
    }
    let blend = cumulative(weighted);
    let amount = percentile(&blend, total, policy.percentile);
    let low = percentile(&blend, total, policy.band_low);
    let high = percentile(&blend, total, policy.band_high);
    Ok(Some(Estimate {
        amount: to_fixed_2(amount),
        low: to_fixed_2(low.min(amount)),
        high: to_fixed_2(high.max(amount)),
        confidence: if evidence >= policy.high {
            "high"
        } else if evidence >= policy.medium {
            "medium"
        } else {
            "low"
        },
        counts,
    }))
}

/// `applyPairDeduplication` of the sales with a usable price: each buyer and
/// seller's latest trade, in the place of their first, then the externals.
fn one_per_pair(sales: Vec<Sale>) -> Result<Vec<Sale>, Unattributed> {
    let mut trades: Vec<Sale> = Vec::new();
    let mut externals = Vec::new();
    let mut places = HashMap::new();
    for sale in sales {
        if !(sale.price.is_finite() && sale.price > 0.0) {
            continue;
        }
        let Source::Platform {
            verified,
            buyer,
            seller,
        } = &sale.source
        else {
            externals.push(sale);
            continue;
        };
        let (buyer, seller) = (trim(buyer).to_owned(), trim(seller).to_owned());
        if buyer.is_empty() || seller.is_empty() {
            return Err(Unattributed);
        }
        let trade = Sale {
            source: Source::Platform {
                verified: *verified,
                buyer: buyer.clone(),
                seller: seller.clone(),
            },
            ..sale
        };
        let place = *places.entry((buyer, seller)).or_insert(trades.len());
        match trades.get_mut(place) {
            None => trades.push(trade),
            Some(kept) if later(&trade, kept) => *kept = trade,
            Some(_) => {}
        }
    }
    trades.append(&mut externals);
    Ok(trades)
}

/// `comparePlatformSales` above zero.
fn later(sale: &Sale, kept: &Sale) -> bool {
    let rank = |sale: &Sale| {
        let verified = matches!(sale.source, Source::Platform { verified: true, .. });
        (sale.at, verified)
    };
    let (new, old) = (rank(sale), rank(kept));
    new > old || (new == old && sale.price > kept.price)
}

/// `capParticipantWeights`: a buyer's sales weigh at most `share` of the
/// blend, and what that takes off goes to nobody.
pub(crate) fn cap_buyers(sales: &mut [Weighted<'_>], share: f64) {
    let total = sales.iter().fold(0.0, |sum, sale| sum + sale.weight);
    let mut held: HashMap<&str, f64> = HashMap::new();
    for sale in sales.iter() {
        if let Some(buyer) = sale.buyer {
            *held.entry(buyer).or_default() += sale.weight;
        }
    }
    for sale in sales {
        let Some(held) = sale.buyer.map(|buyer| held[buyer]) else {
            continue;
        };
        let most = if share == 1.0 {
            f64::INFINITY
        } else {
            (share / (1.0 - share)) * (total - held)
        };
        if held > most {
            sale.weight *= most / held;
        }
    }
}

/// The sales by price, each with the weight of all up to it.
pub(crate) fn cumulative(mut sales: Vec<Weighted<'_>>) -> Vec<(f64, f64)> {
    sales.sort_by(|a, b| a.price.total_cmp(&b.price));
    let mut sum = 0.0;
    sales
        .iter()
        .map(|sale| {
            sum += sale.weight;
            (sale.price, sum)
        })
        .collect()
}

/// `weightedPercentilePrice` of at least one sale.
fn percentile(sales: &[(f64, f64)], total: f64, percentile: f64) -> f64 {
    let (first, last) = (sales[0], sales[sales.len() - 1]);
    if percentile <= 0.0 {
        return first.0;
    }
    if percentile >= 100.0 {
        return last.0;
    }
    let target = (percentile / 100.0) * total;
    match sales.iter().position(|(_, sum)| *sum >= target) {
        None => last.0,
        Some(0) => first.0,
        Some(upper) => {
            let (lower, upper) = (sales[upper - 1], sales[upper]);
            let span = upper.1 - lower.1;
            let ratio = if span == 0.0 {
                0.0
            } else {
                (target - lower.1) / span
            };
            lower.0 + (upper.0 - lower.0) * ratio
        }
    }
}

/// What `decideMarketPriceEstimate` records for a product.
#[derive(Debug, PartialEq)]
pub(crate) enum Decision {
    /// The day's published estimate says the same.
    Unchanged,
    Publish(Value),
    /// It throws over a blank id. It also refuses an amount below a cent, which
    /// the stored prices' two decimals cannot make.
    Refused,
}

/// `stored` is the stream's newest estimate, whose members are the whole state
/// the incumbent folds the stream into.
pub(crate) fn decide(
    catalog_item: &str,
    product: &str,
    estimate: &Estimate,
    policy: &Policy,
    now: i64,
    stored: Option<&Value>,
) -> Decision {
    let (catalog_item, product) = (trim(catalog_item), trim(product));
    let window_ms = policy.lookback_days * DAY_MS;
    let fresh_ms = policy.fresh_for_hours * HOUR_MS;
    let (Some(since), Some(at), Some(fresh)) =
        (iso(now - window_ms), iso(now), iso(now + fresh_ms))
    else {
        return Decision::Refused;
    };
    if catalog_item.is_empty() || product.is_empty() {
        return Decision::Refused;
    }
    let inputs = json!({
        "platformVerifiedTradeCount": estimate.counts.verified,
        "platformTradeCount": estimate.counts.platform,
        "externalCompCount": estimate.counts.external,
    });
    if stored.is_some_and(|stored| unchanged(stored, estimate, &inputs, now, window_ms, fresh_ms)) {
        return Decision::Unchanged;
    }
    let revision = stored.map_or(0.0, |stored| to_number(stored.get("estimateVersion")));
    Decision::Publish(json!({
        "schemaVersion": 1,
        "catalogItemId": catalog_item,
        "productId": product,
        "estimateVersion": crate::js::number_to_string(revision + 1.0),
        "window": { "startedAt": since, "endedAt": at },
        "amount": estimate.amount,
        "currencyCode": CURRENCY,
        "band": { "lowAmount": estimate.low, "highAmount": estimate.high },
        "confidence": estimate.confidence,
        "estimatedAt": at,
        "freshUntil": fresh,
        "disclosure": DISCLOSURE,
        "previousAmount": stored.and_then(|stored| stored.get("amount")),
        "inputs": inputs,
    }))
}

pub(crate) const CURRENCY: &str = "usd";
pub(crate) const DISCLOSURE: &str = "account";
/// The one type the stream holds.
pub(crate) const PUBLISHED: &str = ESTIMATED;

/// `isUnchangedSameDayEstimate`.
fn unchanged(
    stored: &Value,
    estimate: &Estimate,
    inputs: &Value,
    now: i64,
    window_ms: i64,
    fresh_ms: i64,
) -> bool {
    let text =
        |path: &str, expected: &str| stored.pointer(path).and_then(Value::as_str) == Some(expected);
    let at = |path: &str| match stored.pointer(path).and_then(Value::as_str).map(parse) {
        Some(Parsed::Ms(at)) => Some(at),
        _ => None,
    };
    let counts = inputs.as_object().is_some_and(|inputs| {
        inputs.iter().all(|(name, count)| {
            let kept = stored.get("inputs").and_then(|kept| kept.get(name));
            kept.and_then(Value::as_f64) == count.as_f64()
        })
    });
    let (Some(estimated), Some(fresh), Some(started), Some(ended)) = (
        at("/estimatedAt"),
        at("/freshUntil"),
        at("/window/startedAt"),
        at("/window/endedAt"),
    ) else {
        return false;
    };
    estimated.div_euclid(DAY_MS) == now.div_euclid(DAY_MS)
        && text("/amount", &estimate.amount)
        && text("/band/lowAmount", &estimate.low)
        && text("/band/highAmount", &estimate.high)
        && text("/confidence", estimate.confidence)
        && counts
        && text("/currencyCode", CURRENCY)
        && ended - started == window_ms
        && fresh - estimated == fresh_ms
}
