//! The Demand Curve of a product from what one seller's own connection read of
//! the provider's market. From `seller-market-curve.ts` and `matchOwnSales`.

use std::{cmp::Reverse, collections::HashMap, iter::repeat_n};

use chase_sets_pricing_market_estimate_runner::postgres::curve::{
    self, Dials, OBSERVED, Source, Supply as Read, TRUNCATED, Window, calculate,
};
use chase_sets_pricing_repricing_round_planner::{CurvePoint, SupplyStatus};
use chase_sets_projection_runner::time::{self, Parsed};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::Product;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
/// The listing type of a sale without photos. A photo listing is often another
/// card under this one's name.
const STANDARD_SALE: &str = "ListingWithoutPhotos";

/// What a private curve is built by, of `SellerMarketCurvePolicies`.
#[derive(Clone, Debug, Deserialize)]
#[serde(try_from = "Value")]
pub struct Policies(Dials);

impl From<Dials> for Policies {
    /// `privateCurveSample`: what one seller's evidence needs for a curve. These
    /// are the provider's own sales of one card, already weighted by age, so two
    /// of them in any condition do, and none is dropped for its price.
    fn from(mut dials: Dials) -> Self {
        dials.minimum_sample = 2;
        dials.estimate.minimum_effective = 0.0;
        dials.trim_percentile = 0.0;
        Self(dials)
    }
}

impl TryFrom<Value> for Policies {
    type Error = &'static str;

    /// Of the values by the names `SellerMarketCurvePolicies` has for them.
    fn try_from(values: Value) -> Result<Self, Self::Error> {
        let [curve, estimate, observation] =
            ["demandCurve", "marketEstimate", "providerObservation"].map(|name| values.get(name));
        let dials = Dials::decode(curve, estimate, observation);
        dials.map(Self::from).ok_or("a policy that cannot be read")
    }
}

impl Policies {
    /// How far back a curve looks.
    pub fn history_days(&self) -> i64 {
        self.0.curve.history_days
    }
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
    windows: Vec<Window>,
    supply: Option<Supply>,
}

/// The evidence as it is stored, the earliest sales first. Times are in
/// milliseconds.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rows {
    sales: Vec<Sale>,
    own_sales: Vec<OwnSale>,
    /// The span of time whose sales each read saw all of.
    sales_windows: Vec<(i64, i64)>,
    supply: Option<Supply>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sale {
    #[serde(flatten)]
    name: Name,
    listing_type: String,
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
    /// The only printing and language the read asked for, when it was not every
    /// one.
    variant: Option<String>,
    language: Option<String>,
    asks: Vec<Ask>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ask {
    #[serde(flatten)]
    name: Name,
    delivered_cents: i64,
    seller: i32,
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
            windows: rows
                .sales_windows
                .into_iter()
                .map(|(from, to)| Window { from, to })
                .collect(),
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

impl Supply {
    /// Whether the read asked for a name's variant and language. Asks of others
    /// alone don't say that this one has none.
    fn is_of(&self, name: &Name) -> bool {
        let asked = |only: &Option<String>, own| only.as_ref().is_none_or(|only| only == own);
        asked(&self.variant, &name.variant) && asked(&self.language, &name.language)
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
    let dials = &policies.0;
    let policy = &dials.curve;
    let target = policy.rank(&name.condition)?;
    let supply = evidence.supply.as_ref()?;
    let fresh_for = policy.fresh_for_hours * HOUR;
    if supply.captured_at < now - fresh_for || !supply.is_of(name) {
        return None;
    }

    // Every condition of the printing and language: the curve scales each to this
    // one.
    let mut matching: Vec<_> = evidence
        .sales_like(name)
        .filter(|sale| {
            sale.listing_type == STANDARD_SALE && policy.rank(&sale.name.condition).is_some()
        })
        .collect();
    let siblings = medians(&matching, dials.free_shipping);
    matching.sort_by_key(|sale| Reverse(sale.sold_at));
    matching.truncate(policy.sales_limit);
    let sales = matching.iter().map(|sale| {
        Some(curve::Sale {
            price: sale.price(dials.free_shipping),
            currency: currency.to_owned(),
            sold_at: time::iso(sale.sold_at)?,
            at: sale.sold_at,
            condition: sale.name.condition.clone(),
            source: Source::External,
            complete: true,
        })
    });
    let sales: Vec<_> = sales.collect::<Option<_>>()?;

    let asks = supply.asks.iter().filter(|ask| ask.name.is_like(name));
    let read = Read {
        status: if supply.complete { OBSERVED } else { TRUNCATED },
        asks: asks
            .map(|ask| curve::Ask {
                condition: ask.name.condition.clone(),
                amount: amount(ask.delivered_cents),
                seller: ask.seller,
            })
            .collect(),
        own_seller_excluded: Some(true),
        // Asks were read cheapest first, over every printing and language the read
        // asked for together.
        read_through: Some(amount(
            supply
                .asks
                .iter()
                .map(|ask| ask.delivered_cents)
                .fold(0, i64::max),
        )),
    };
    let windows = Some(evidence.windows.as_slice());
    let built = calculate(dials, &sales, windows, &siblings, target, &read, now)?;
    let coverage = if built.complete {
        "complete"
    } else {
        "truncated"
    };
    let points: Vec<_> = built
        .points
        .into_iter()
        .map(|point| CurvePoint {
            percentile: point.percentile,
            price_amount: point.price,
            exact_price: Some(point.exact_price),
            store_win_share_at_most: point.win_share_at_most,
            buyer_arrival_interval_days: point.interval_days,
            competing_seller_count: point.sellers.map(|sellers| sellers as f64),
            store_win_share: point.win_share,
            median_sell_days: point.sell_days,
            qualifying_sale_count: point.qualifying as f64,
            history_capped: point.capped,
            hopeless: point.hopeless,
            supply_status: if point.supply == OBSERVED {
                SupplyStatus::Observed
            } else {
                SupplyStatus::Truncated
            },
            sales_coverage: Some(coverage.to_owned()),
        })
        .collect();

    let captured_at = time::iso(supply.captured_at)?;
    let curve = json!({
        "catalogItemId": product.catalog_item_id,
        "productId": product.product_id,
        "version": 0,
        "providerCondition": name.condition,
        "providerVariant": name.variant,
        "providerLanguage": name.language,
        "fingerprint": format!("seller-market:{captured_at}:{}", sales.len()),
        "modelVersion": "seller-market-evidence-v2",
        "policyRevisionId": "seller-market-evidence-launch-policy",
        "ladderMethod": built.method,
        "anchorCondition": built.anchor,
        "exposureStartReason": built.exposure_start,
        "salesCoverage": coverage,
        "supplyStatus": points.first()?.supply_status,
        "ownSellerExclusionApplied": true,
        "builtAt": at,
        "currencyCode": currency,
        "freshUntil": time::iso(supply.captured_at + fresh_for)?,
        "points": points,
    });
    let source = json!({
        "kind": "seller-tcgplayer",
        "capturedAt": captured_at,
        "saleCount": sales.len(),
        "ownSalesExcluded": evidence.own_sales_excluded,
    });
    Some(PrivateCurve { curve, source })
}

/// The median price of each condition that sold.
fn medians(sales: &[&Sale], free_shipping_threshold: f64) -> HashMap<String, f64> {
    let mut prices: HashMap<&String, Vec<f64>> = HashMap::new();
    for sale in sales {
        let own = prices.entry(&sale.name.condition).or_default();
        own.push(sale.price(free_shipping_threshold));
    }
    let median = |mut prices: Vec<f64>| {
        prices.sort_by(f64::total_cmp);
        let middle = prices.len() / 2;
        if prices.len() % 2 == 1 {
            prices[middle]
        } else {
            (prices[middle - 1] + prices[middle]) / 2.0
        }
    };
    prices
        .into_iter()
        .map(|(condition, prices)| (condition.clone(), median(prices)))
        .collect()
}
