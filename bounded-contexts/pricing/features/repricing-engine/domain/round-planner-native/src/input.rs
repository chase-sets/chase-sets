//! What a round reads, in the shapes `RepricingRoundInputs` has as JSON. Members
//! the planner does not read are ignored. A kind it does not know is refused
//! here, except a guardrail's: the TypeScript throws for one only where a
//! listing reaches it.

use std::{collections::HashMap, ops::Deref};

use serde::{
    Deserialize, Deserializer, Serialize,
    de::{DeserializeOwned, Error},
};
use serde_json::{Map, Value};

/// A value the round reads by its type and hashes by its JSON.
#[derive(Clone, Debug)]
pub struct Document<T> {
    json: Value,
    read: T,
}

impl<T: DeserializeOwned> Document<T> {
    pub fn new(json: Value) -> serde_json::Result<Self> {
        let read = T::deserialize(&json)?;
        Ok(Self { json, read })
    }
}

impl<T> Document<T> {
    pub fn json(&self) -> &Value {
        &self.json
    }
}

impl<T> Deref for Document<T> {
    type Target = T;

    fn deref(&self) -> &T {
        &self.read
    }
}

impl<'de, T: DeserializeOwned> Deserialize<'de> for Document<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::new(Value::deserialize(deserializer)?).map_err(D::Error::custom)
    }
}

/// `RepricingRoundInputs`: one product's assigned listings and its market.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Round {
    pub listings: Vec<Listing>,
    pub competing_asks: Vec<Ask>,
    pub market_estimate: Option<MarketEstimate>,
    /// Newest first. The read keeps to the policy's last-sold window.
    pub recent_sales: Vec<RecentSale>,
    pub demand_curve: Option<DemandCurve>,
    /// The curves built from a seller's own evidence, by listing id. Each stands
    /// in for the product's.
    #[serde(default)]
    pub seller_market_curves: HashMap<String, DemandCurve>,
}

/// `RepricingRoundListing`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub listing_id: String,
    pub seller_account_id: String,
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub quantity_cap: i64,
    pub listing_version: i64,
    pub category_ids: Vec<String>,
    pub grading: Option<Grading>,
    pub created_at: Option<String>,
    pub cost_basis_amount: Option<String>,
    pub cost_basis_currency_code: Option<String>,
    pub policy_id: String,
    pub rules: Vec<Rule>,
    /// Read only where the matched goal or guardrail needs them.
    pub economics: Option<Document<Economics>>,
    pub economics_revision: Option<String>,
    pub shipping_baskets: Option<Document<ShippingBaskets>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Grading {
    Graded,
    Raw,
    SealedWrapper,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub seller_account_id: String,
    pub amount: String,
    pub currency_code: Option<String>,
    pub pricing_mode: PricingMode,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PricingMode {
    /// A price its seller set.
    Hard,
    /// A price a repricing policy set.
    Derived,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketEstimate {
    pub amount: String,
    pub currency_code: Option<String>,
    pub fresh_until: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentSale {
    pub amount: String,
    pub currency_code: Option<String>,
    pub sold_at: String,
    pub seller_account_id: String,
    pub buyer_account_id: String,
}

/// The Demand Curve served at the capture instant.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemandCurve {
    pub version: i64,
    pub currency_code: Option<String>,
    pub fresh_until: Option<String>,
    pub points: Vec<CurvePoint>,
}

/// A curve point. Every plan id hashes its points whole, so a member this type
/// does not have is refused.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CurvePoint {
    pub percentile: f64,
    pub price_amount: String,
    pub buyer_arrival_interval_days: Option<f64>,
    pub competing_seller_count: Option<f64>,
    pub store_win_share: Option<f64>,
    pub median_sell_days: Option<f64>,
    pub qualifying_sale_count: f64,
    pub history_capped: bool,
    pub hopeless: bool,
    pub supply_status: SupplyStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sales_coverage: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SupplyStatus {
    Observed,
    Truncated,
    Unavailable,
    Disabled,
}

/// The values of `pricing.repricing-engine` a plan reads.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub hard_ask_outlier_price_ratio: f64,
}

/// Old policies did not validate this field. An unknown value matches no listing;
/// the other rules and the original JSON for the policy hash must stay intact.
fn rule_grading<'de, D: Deserializer<'de>>(input: D) -> Result<Option<Grading>, D::Error> {
    let value = Value::deserialize(input)?;
    if value.is_string() {
        Ok(Grading::deserialize(&value).ok())
    } else {
        Ok(None)
    }
}

/// `RepricingRule`. The first rule whose conditions all hold prices a listing.
#[derive(Clone, Debug, Deserialize)]
pub struct Rule {
    pub conditions: Vec<Condition>,
    pub directive: Document<Directive>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Condition {
    Category {
        category_id: String,
    },
    ItemGrading {
        #[serde(default, deserialize_with = "rule_grading")]
        grading: Option<Grading>,
    },
    QuantityAtLeast {
        quantity: f64,
    },
    ListingAgeAtLeast {
        days: f64,
    },
    CostBasisPresent,
    CostBasisAbsent,
    CompetingListingCountAtLeast {
        count: f64,
    },
    /// UTC days, Sunday first, and `HH:MM` times.
    ScheduleWindow {
        days_of_week: Vec<f64>,
        start_time: String,
        end_time: String,
    },
}

/// `RepricingRuleDirective`: the stages a matched rule prices a listing through.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Directive {
    pub currency_code: Option<String>,
    pub anchor_chain: Vec<Anchor>,
    #[serde(default)]
    pub guardrails: Vec<Guardrail>,
    pub offset: Adjustment,
    pub floor: Floor,
    #[serde(deserialize_with = "nullable")]
    pub ceiling: Option<Adjustment>,
    pub tolerance: Adjustment,
    pub rounding: Rounding,
    #[serde(deserialize_with = "nullable")]
    pub max_move_percent: Option<f64>,
    pub terminal: Terminal,
}

/// Null, but not left out: the TypeScript throws for a directive without it.
fn nullable<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::deserialize(deserializer)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "source",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Anchor {
    MarketEstimate,
    LowestCompetingAsk {
        strata: Option<Strata>,
        band: Option<Band>,
    },
    CompPercentile {
        percentile: f64,
    },
    LastSold,
    CurveObjective {
        goal_id: String,
        goal_version: f64,
        parameters: Map<String, Value>,
    },
}

/// Which competing asks an anchor reads: the hard ones unless it says any.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Strata {
    Hard,
    Any,
}

/// How far below the market estimate an ask of any stratum may anchor a price.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Band {
    pub min_percent_of_ground: f64,
}

/// An offset, a ceiling or a tolerance.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum Adjustment {
    Percent { percent: f64 },
    Absolute { amount: String },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Floor {
    Absolute {
        amount: String,
    },
    CostBasisPlusMargin {
        margin_percent: f64,
        /// The floor of a listing whose cost is not recorded.
        absolute_fallback_amount: String,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Rounding {
    None,
    Charm,
    Increment { increment_amount: String },
}

/// What a listing does when no anchor of its chain has evidence.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Terminal {
    Hold,
    Pause,
    FallbackPrice { amount: String },
    PriceAtFloor,
    NotifyOnly,
}

#[derive(Clone, Debug)]
pub enum Guardrail {
    MarketEvidenceFloor {
        percent_of_estimate: Option<f64>,
    },
    HopelessForecastHold,
    ShippingThresholdSnap(ShippingThreshold),
    /// Any other kind.
    Unregistered(String),
}

impl Guardrail {
    /// `usesShippingThreshold`.
    pub fn uses_shipping(&self) -> bool {
        matches!(self, Self::ShippingThresholdSnap(own) if own.enabled != Some(false))
    }
}

impl<'de> Deserialize<'de> for Guardrail {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut members = Map::deserialize(deserializer)?;
        let Some(Value::String(kind)) = members.remove("kind") else {
            return Err(D::Error::missing_field("kind"));
        };
        Ok(match kind.as_str() {
            "market-evidence-floor" => Self::MarketEvidenceFloor {
                percent_of_estimate: members.get("percentOfEstimate").and_then(Value::as_f64),
            },
            "hopeless-forecast-hold" => Self::HopelessForecastHold,
            "shipping-threshold-snap" => Self::ShippingThresholdSnap(
                ShippingThreshold::deserialize(Value::Object(members)).map_err(D::Error::custom)?,
            ),
            _ => Self::Unregistered(kind),
        })
    }
}

/// `ShippingThresholdSettings`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingThreshold {
    /// Off only when it says so.
    pub enabled: Option<bool>,
    /// Whether the seller's own orders give the net costs instead of the policy.
    pub cost_source: Option<CostSource>,
    pub thresholds_cents: Thresholds,
    /// Postage less what the buyer pays for it, one for each band of order value.
    pub net_cost_cents: Vec<i64>,
    pub minimum_samples: u64,
    pub range_bps: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CostSource {
    Orders,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum Thresholds {
    Preset(ThresholdPreset),
    Cents(Vec<i64>),
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ThresholdPreset {
    FounderUsd,
}

/// `RepricingListingEconomics`.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "availability", rename_all = "kebab-case")]
pub enum Economics {
    Resolved(Terms),
    Unavailable,
}

/// What a sale costs its seller, and what a day of waiting for it costs.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Terms {
    pub currency: String,
    pub daily_return_hurdle: Hurdle,
    pub platform_fee_relative_bps: i64,
    pub platform_fee_fixed_per_unit_amount: Money,
    pub platform_fee_cap_per_unit_amount: Option<Money>,
    pub seller_handling_relative_bps: i64,
    pub seller_handling_fixed_per_unit_amount: Money,
    pub seller_handling_cap_per_unit_amount: Option<Money>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hurdle {
    pub effective_value: f64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Money {
    pub amount: String,
}

/// `ShippingBaskets`: what else was in the orders a unit sold in.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingBaskets {
    pub seller_account_id: String,
    pub currency_code: String,
    pub version: String,
    #[serde(default)]
    pub observations: Vec<ShippingObservation>,
    pub samples: Vec<BasketSample>,
    #[serde(default)]
    pub observed_samples: Vec<BasketSample>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingObservation {
    pub subtotal: i64,
    pub net_cents: i64,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BasketSample {
    pub unit_cents: i64,
    pub remaining_cents: i64,
    pub units: u32,
}
