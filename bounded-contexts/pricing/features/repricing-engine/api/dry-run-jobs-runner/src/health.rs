//! What a dry run says of a seller's Pricing Health, from `health-summary.ts`. Each sum
//! keeps the TypeScript's order of operations.
use chase_sets_pricing_economics_resolver::Resolution;
use chase_sets_pricing_js_math::{log, pow};
use chase_sets_pricing_repricing_round_planner::{
    DemandCurve, Document, Economics, ForecastStatus, Listing, Refusal, net_proceeds, read_back,
};
use chase_sets_projection_runner::{
    js,
    time::{Parsed, parse},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

const DAY_MS: f64 = 86_400_000.0;
const HORIZON_DAYS: f64 = 7.0;

/// `RepricingHealthContribution`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contribution {
    pub listing_id: String,
    pub quantity: i64,
    pub current_price_amount: String,
    pub effective_price_amount: String,
    pub currency_code: Option<String>,
    pub modeled: Option<Modeled>,
    pub modeled_reason: Option<String>,
    pub economics: Option<Costs>,
    pub economics_reason: Option<String>,
    pub risk: Risk,
}

/// What the product's curve says of the price.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Modeled {
    pub median_days: f64,
    pub curve_version: i64,
    pub built_at: String,
    pub policy_revision_id: String,
    pub forecast_status: ForecastStatus,
}

/// What a sale at the price leaves of what the unit cost.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Costs {
    pub resolution: String,
    pub unit_cost_amount: String,
    pub turnaround_days: f64,
    pub daily_return_hurdle: f64,
    pub cost_basis_source_kinds: Vec<String>,
    pub daily_return_hurdle_source_kind: String,
    pub net_proceeds_amount: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Risk {
    Hopeless,
    Slow,
    None,
    /// The policy its curve was built by is not there to say.
    Unknown,
}

/// The waits a `pricing.demand-curve` policy calls slow and hopeless, in days.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Horizons {
    pub slow: f64,
    pub hopeless: f64,
}

impl Contribution {
    /// `buildHealthContributions` of a listing at the price it would have, without the
    /// Economics that one with a `modeled` wait still needs. `horizons` are by the
    /// revision of the policy a curve was built by, and `at` is in milliseconds.
    pub fn new(
        listing: &Listing,
        effective: &str,
        curve: Option<&Document<DemandCurve>>,
        horizons: &HashMap<String, Horizons>,
        at: i64,
    ) -> Result<Self, Refusal> {
        let currency = listing.price_currency_code.as_deref().map(upper);
        let mut own = Self {
            listing_id: listing.listing_id.clone(),
            quantity: listing.quantity_cap,
            current_price_amount: listing.price_amount.clone(),
            effective_price_amount: effective.to_owned(),
            currency_code: currency.filter(|code| !code.is_empty()),
            modeled: None,
            modeled_reason: None,
            economics: None,
            economics_reason: None,
            risk: Risk::Unknown,
        };
        match own.model(curve, at)? {
            Ok(modeled) => {
                if let Some(known) = horizons.get(&modeled.policy_revision_id) {
                    own.risk = known.risk(modeled.median_days);
                }
                own.modeled = Some(modeled);
            }
            Err(reason) => own.modeled_reason = Some(reason.to_owned()),
        }
        Ok(own)
    }

    fn model(
        &self,
        curve: Option<&Document<DemandCurve>>,
        at: i64,
    ) -> Result<Result<Modeled, &'static str>, Refusal> {
        let Some(currency) = &self.currency_code else {
            return Ok(Err("no-currency"));
        };
        if self.quantity <= 0 {
            return Ok(Err("zero-quantity"));
        }
        let Some(curve) = curve else {
            return Ok(Err("no-curve"));
        };
        if curve
            .currency_code
            .as_deref()
            .map(str::to_uppercase)
            .as_ref()
            != Some(currency)
        {
            return Ok(Err("currency-mismatch"));
        }
        let fresh = curve.fresh_until.as_deref().map(milliseconds).transpose()?;
        if fresh.is_none_or(|until| until <= at) {
            return Ok(Err("stale-curve"));
        }
        let price = number(&self.effective_price_amount);
        let forecast = match price.is_finite() {
            true => read_back(&curve.points, price)?,
            false => None,
        };
        let usable = forecast.filter(|own| own.status != ForecastStatus::Unavailable);
        let days = usable.and_then(|own| Some((own.median_sell_days?, own.status)));
        let Some((median_days, forecast_status)) =
            days.filter(|(days, _)| days.is_finite() && *days > 0.0)
        else {
            return Ok(Err("supply-unavailable"));
        };
        let text = |name: &str| curve.json()[name].as_str().map(str::to_owned);
        let unread = Refusal::Unread("a curve without its policy or its time");
        let (Some(built_at), Some(policy_revision_id)) =
            (text("builtAt"), text("policyRevisionId"))
        else {
            return Err(unread);
        };
        Ok(Ok(Modeled {
            median_days,
            curve_version: curve.version,
            built_at,
            policy_revision_id,
            forecast_status,
        }))
    }

    /// Adds the Economics of one unit valued at `market`. None: the listing names no
    /// stock.
    pub fn cost(&mut self, resolved: Option<&Resolution>, market: &str) -> Result<(), Refusal> {
        let Some(resolution) = resolved else {
            self.economics_reason = Some("inventory-item-missing".into());
            return Ok(());
        };
        let own = resolution.json();
        if own["kind"] != "resolved" {
            self.economics_reason = own["reason"].as_str().map(str::to_owned);
            return Ok(());
        }
        let unread = Refusal::Unread("Economics without one of their facts");
        let costs = costs(&own["economics"]["facts"], market).ok_or(unread.clone())?;
        let Ok(Economics::Resolved(terms)) = serde_json::from_value(resolution.for_goal()) else {
            return Err(unread);
        };
        let net = net_proceeds(number(&self.effective_price_amount), &terms)?;
        self.economics = Some(Costs {
            net_proceeds_amount: js::to_fixed_2(net),
            ..costs
        });
        Ok(())
    }
}

impl Horizons {
    fn risk(self, days: f64) -> Risk {
        if days > self.hopeless {
            Risk::Hopeless
        } else if days > self.slow {
            Risk::Slow
        } else {
            Risk::None
        }
    }
}

/// The costs of `EconomicsFacts`, without the proceeds.
fn costs(facts: &Value, market: &str) -> Option<Costs> {
    let share = &facts["costBasisShareOfMarketBps"];
    let discount = &facts["costBasisDiscountPerUnitAmount"];
    let hurdle = &facts["dailyReturnHurdle"];
    let source = |fact: &Value| Some(fact["source"]["kind"].as_str()?.to_owned());
    let valued = number(market) * share["effectiveValue"].as_f64()?;
    let unit = valued / 10_000.0 - number(discount["effectiveValue"]["amount"].as_str()?);
    Some(Costs {
        resolution: "resolved".into(),
        unit_cost_amount: js::to_fixed_2(unit),
        turnaround_days: facts["turnaroundDays"]["effectiveValue"].as_f64()?,
        daily_return_hurdle: hurdle["effectiveValue"].as_f64()?,
        cost_basis_source_kinds: vec![source(share)?, source(discount)?],
        daily_return_hurdle_source_kind: source(hurdle)?,
        net_proceeds_amount: String::new(),
    })
}

/// `summarizeHealth`, of contributions added in the order of their listings' ids.
#[derive(Clone, Debug, Default)]
pub struct Summary {
    listings: u64,
    units: i64,
    currencies: BTreeMap<String, Currency>,
    /// Of the listings without a currency.
    others: u64,
    other_units: i64,
    reasons: Counts,
}

type Counts = BTreeMap<String, u64>;

/// What the listings of one currency add up to.
#[derive(Clone, Debug, Default)]
struct Currency {
    listings: u64,
    units: i64,
    /// In cents, at the prices the listings have and at those they would have.
    listed: f64,
    effective: f64,
    modeled: u64,
    modeled_units: i64,
    reasons: Counts,
    bounds: u64,
    ages: Option<(f64, f64)>,
    waits: Vec<Weighed>,
    sales: f64,
    sales_cents: f64,
    hopeless: AtRisk,
    slow: AtRisk,
    unknown: u64,
    costed: u64,
    net: f64,
    cost: f64,
    costed_waits: Vec<Weighed>,
    turnarounds: Vec<Weighed>,
    hurdles: Vec<Weighed>,
    unavailable: Counts,
    sources: Counts,
    hurdle_sources: Counts,
}

/// A value and how many units it is of.
type Weighed = (f64, i64);

#[derive(Clone, Copy, Debug, Default)]
struct AtRisk {
    listings: u64,
    units: i64,
    cents: f64,
}

impl AtRisk {
    fn json(self) -> Value {
        json!({
            "listingCount": self.listings,
            "unitCount": self.units,
            "valueAmount": money(self.cents),
        })
    }
}

impl Summary {
    /// Adds a listing, `at` in milliseconds.
    pub fn add(&mut self, own: &Contribution, at: i64) -> Result<(), Refusal> {
        let units = own.quantity.max(0);
        self.listings += 1;
        self.units += units;
        match &own.currency_code {
            Some(code) => {
                let currency = self.currencies.entry(code.clone()).or_default();
                currency.add(own, units, at)
            }
            None => {
                self.others += 1;
                self.other_units += units;
                let reason = own.modeled_reason.as_deref().unwrap_or("no-currency");
                count(&mut self.reasons, reason);
                Ok(())
            }
        }
    }

    /// `RepricingHealthSummary` as of a time.
    pub fn json(&self, at: &str) -> Value {
        let currencies = self.currencies.iter();
        let currencies: BTreeMap<_, _> = currencies.map(|(code, own)| (code, own.json())).collect();
        json!({
            "capturedAt": at,
            "population": { "listingCount": self.listings, "unitCount": self.units },
            "currencies": currencies,
            "uncategorized": {
                "listingCount": self.others,
                "unitCount": self.other_units,
                "reasons": self.reasons,
            },
        })
    }
}

impl Currency {
    fn add(&mut self, own: &Contribution, units: i64, at: i64) -> Result<(), Refusal> {
        let effective = cents(&own.effective_price_amount);
        self.listings += 1;
        self.units += units;
        self.listed += units as f64 * cents(&own.current_price_amount);
        self.effective += units as f64 * effective;
        if let Some(reason) = &own.modeled_reason {
            count(&mut self.reasons, reason);
        }
        let Some(modeled) = &own.modeled else {
            return Ok(());
        };
        let days = modeled.median_days;
        self.modeled += 1;
        self.modeled_units += units;
        self.bounds += u64::from(modeled.forecast_status != ForecastStatus::Interpolated);
        let age = (at - milliseconds(&modeled.built_at)?) as f64 / DAY_MS;
        let (youngest, oldest) = self.ages.unwrap_or((age, age));
        self.ages = Some((youngest.min(age), oldest.max(age)));
        self.waits.push((days, own.quantity));
        self.sales += sale_probability(days);
        self.sales_cents += effective * sale_probability(days);
        let risk = match own.risk {
            Risk::Hopeless => Some(&mut self.hopeless),
            Risk::Slow => Some(&mut self.slow),
            Risk::None => None,
            Risk::Unknown => {
                self.unknown += 1;
                None
            }
        };
        if let Some(risk) = risk {
            risk.listings += 1;
            risk.units += own.quantity;
            risk.cents += own.quantity as f64 * effective;
        }
        if let Some(reason) = own
            .economics_reason
            .as_deref()
            .filter(|own| !own.is_empty())
        {
            count(&mut self.unavailable, reason);
        }
        if let Some(costs) = &own.economics {
            self.costed += 1;
            self.net += own.quantity as f64 * cents(&costs.net_proceeds_amount);
            self.cost += own.quantity as f64 * cents(&costs.unit_cost_amount);
            self.costed_waits.push((days, own.quantity));
            self.turnarounds.push((costs.turnaround_days, own.quantity));
            self.hurdles.push((costs.daily_return_hurdle, own.quantity));
            for source in &costs.cost_basis_source_kinds {
                count(&mut self.sources, source);
            }
            count(
                &mut self.hurdle_sources,
                &costs.daily_return_hurdle_source_kind,
            );
        }
        Ok(())
    }

    /// `summarizeCurrency`.
    fn json(&self) -> Value {
        let (net, cost) = (self.net / 100.0, self.cost / 100.0);
        let wait = quantile(&self.costed_waits, 0.5);
        let cycle = wait.zip(quantile(&self.turnarounds, 0.5));
        let cycle = cycle.map(|(wait, turnaround)| Cycle::new(net, cost, wait, turnaround));
        let days = cycle.as_ref().map(|own| own.days);
        let turns = days.is_some_and(|days| days > 0.0);
        let profit = match (self.costed, self.modeled) {
            (0, 0) => Some("no-modeled-listings"),
            (0, _) => Some("no-economics"),
            _ if !turns => Some("non-positive-cycle"),
            _ => None,
        };
        let turn = if self.costed == 0 {
            Some("no-economics")
        } else if !turns {
            Some("non-positive-cycle")
        } else if net <= 0.0 {
            Some("non-positive-net-proceeds")
        } else if cost <= 0.0 {
            Some("non-positive-cost")
        } else {
            None
        };
        let share = |part: f64, all: f64| if all == 0.0 { 0.0 } else { part / all };
        json!({
            "listedValueAmount": money(self.listed),
            "modeledValueAmount": money(self.effective),
            "modeledValueDeltaAmount": money(self.effective - self.listed),
            "coverage": {
                "listingCount": self.modeled,
                "listingTotal": self.listings,
                "unitCount": self.modeled_units,
                "unitTotal": self.units,
                "listingRatio": share(self.modeled as f64, self.listings as f64),
                "unitRatio": share(self.modeled_units as f64, self.units as f64),
                "missingReasons": self.reasons,
                "boundStatusCount": self.bounds,
            },
            "curveAge": {
                "newestAgeDays": self.ages.map(|ages| ages.0),
                "oldestAgeDays": self.ages.map(|ages| ages.1),
                "staleCount": self.reasons.get("stale-curve").copied().unwrap_or(0),
            },
            "expectedWait": {
                "medianDays": quantile(&self.waits, 0.5),
                "p90Days": quantile(&self.waits, 0.9),
            },
            "expectedSales": {
                "listingCount": self.sales,
                "valueAmount": money(self.sales_cents),
            },
            "valueAtRisk": {
                "hopeless": self.hopeless.json(),
                "slow": self.slow.json(),
                "unknownPolicyListingCount": self.unknown,
            },
            "profitPerDay": {
                "value": cycle.as_ref().filter(|_| turns).map(|own| own.profit_per_day),
                "cycleDays": days,
                "economicsListingCount": self.costed,
                "unavailableReason": profit,
                "economicsUnavailableReasons": self.unavailable,
                "costBasisSourceKinds": self.sources,
            },
            "capitalTurn": {
                "value": cycle.as_ref().and_then(|own| own.daily_return),
                "cycleDays": days,
                "dailyReturnHurdle": quantile(&self.hurdles, 0.5),
                "dailyReturnHurdleSourceKinds": self.hurdle_sources,
                "unavailableReason": turn,
            },
        })
    }
}

/// `capitalCycle`.
struct Cycle {
    days: f64,
    profit_per_day: f64,
    daily_return: Option<f64>,
}

impl Cycle {
    fn new(net: f64, cost: f64, wait: f64, turnaround: f64) -> Self {
        let days = wait + turnaround;
        let daily_return = (net > 0.0 && cost > 0.0 && days > 0.0).then(|| log(net / cost) / days);
        Self {
            days,
            profit_per_day: (net - cost) / days,
            daily_return: daily_return.filter(|own| own.is_finite()),
        }
    }
}

/// The value at a fraction of the units. It is the same whichever of two alike comes
/// first.
fn quantile(values: &[Weighed], fraction: f64) -> Option<f64> {
    let mut ordered = values.to_vec();
    ordered.sort_by(|a, b| a.0.total_cmp(&b.0));
    let units = |own: &Weighed| own.1.max(0);
    let target = fraction * ordered.iter().map(units).sum::<i64>() as f64;
    let mut seen = 0;
    let found = ordered.iter().find(|own| {
        seen += units(own);
        seen as f64 >= target
    });
    found.or(ordered.last()).map(|own| own.0)
}

/// `saleProbability` within a week.
fn sale_probability(median_days: f64) -> f64 {
    1.0 - pow(0.5, HORIZON_DAYS / median_days)
}

fn count(counts: &mut Counts, name: &str) {
    match counts.get_mut(name) {
        Some(own) => *own += 1,
        None => drop(counts.insert(name.to_owned(), 1)),
    }
}

/// Cents as the amount that is shown, which may be more than one price can be.
fn money(cents: f64) -> String {
    let amount = cents / 100.0;
    if !amount.is_finite() {
        return "0.00".into();
    }
    match js::to_fixed_2(amount) {
        text if text == "-0.00" => "0.00".into(),
        text => text,
    }
}

/// `Math.round(Number(amount) * 100)`.
fn cents(amount: &str) -> f64 {
    let cents = number(amount) * 100.0;
    let up = cents.ceil();
    if up - 0.5 <= cents { up } else { up - 1.0 }
}

/// `Number` of an amount.
fn number(amount: &str) -> f64 {
    amount.parse().unwrap_or(f64::NAN)
}

fn upper(code: &str) -> String {
    js::trim(code).to_uppercase()
}

fn milliseconds(time: &str) -> Result<i64, Refusal> {
    match parse(time) {
        Parsed::Ms(at) => Ok(at),
        _ => Err(Refusal::Unread("a curve with a time in an unexpected form")),
    }
}
