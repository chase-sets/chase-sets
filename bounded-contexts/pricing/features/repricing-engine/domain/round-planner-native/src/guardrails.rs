//! Guardrails: what market evidence has to say about a price after its anchor.
//! From `guardrails/registry.ts`, the three registered guardrails, and the
//! engine's `captureGuardrailEvidence` and `applyGuardrails`.

use chase_sets_pricing_js_math::exp;
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    Refusal, Result,
    curve::{ForecastStatus, Views, net_proceeds_in_millionths},
    input::{
        CostSource, Document, Economics, Guardrail, PricingMode, ShippingBaskets,
        ShippingObservation, ShippingThreshold, Terms, ThresholdPreset, Thresholds,
    },
    market::{InputState, without_outliers},
    matching::Subject,
    money::{self, Rounding, divide, exact_percent_of, times},
};

/// The order values, in cents, of the `founder-usd` thresholds.
const FOUNDER_USD: &[i64] = &[500, 5_000, 25_000];
/// Orders a seller needs on each side of a threshold for their costs to count.
const ORDERS_PER_BAND: usize = 20;

/// A registered `GuardrailDefinition`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct GuardrailKind {
    pub kind: &'static str,
    pub version: u32,
    pub slot: Slot,
}

/// Where among a price's stages a guardrail runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Slot {
    PreOffset,
    PostMaxMove,
    ShippingThreshold,
}

const SHIPPING_THRESHOLD_SNAP: GuardrailKind = GuardrailKind {
    kind: "shipping-threshold-snap",
    version: 1,
    slot: Slot::ShippingThreshold,
};

static GUARDRAILS: [GuardrailKind; 3] = [
    GuardrailKind {
        kind: "market-evidence-floor",
        version: 1,
        slot: Slot::PostMaxMove,
    },
    GuardrailKind {
        kind: "hopeless-forecast-hold",
        version: 1,
        slot: Slot::PreOffset,
    },
    SHIPPING_THRESHOLD_SNAP,
];

/// Every registered guardrail.
pub fn guardrails() -> &'static [GuardrailKind] {
    &GUARDRAILS
}

/// `ShippingThresholdTrace`: a price just above a shipping threshold beside the
/// one just below it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingThresholdTrace {
    pub guardrail_version: u32,
    pub curve_version: Option<i64>,
    pub basket_version: Option<String>,
    pub economics_revision: Option<String>,
    pub policy_price_amount: String,
    pub candidate_price_amount: String,
    pub sample_count: u64,
    pub policy: Option<Valuation>,
    pub candidate: Option<Valuation>,
    pub outcome: SnapOutcome,
    pub reason: SnapReason,
}

/// What a unit is expected to earn at one of the two prices.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Valuation {
    pub median_sell_days: f64,
    pub expected_cost: f64,
    pub discounted_net: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SnapOutcome {
    Snapped,
    Kept,
    /// The lower price earns more, but a limit of the rule forbids it.
    Floor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SnapReason {
    HigherNet,
    NoImprovement,
    InsufficientSamples,
    ForecastUnavailable,
    EconomicsUnavailable,
    HardLimit,
}

/// What a rule's guardrails read about one listing, in its currency.
pub(crate) struct Evidence<'a> {
    guardrails: &'a [Guardrail],
    currency: String,
    seller: &'a str,
    outlier_ratio: f64,
    estimate: Result<i128, InputState>,
    asks: Vec<OtherAsk<'a>>,
    curve: Result<Vec<PricedPoint>, InputState>,
    /// Read only when a guardrail uses shipping thresholds.
    shipping: Option<Shipping<'a>>,
}

/// Another seller's hard ask.
struct OtherAsk<'a> {
    seller: &'a str,
    currency: Option<String>,
    cents: i128,
}

struct PricedPoint {
    cents: i128,
    median_sell_days: Option<f64>,
    hopeless: bool,
}

struct Shipping<'a> {
    baskets: Option<&'a Document<ShippingBaskets>>,
    economics: Option<(&'a Document<Economics>, &'a Terms)>,
    economics_revision: Option<&'a str>,
    curve_version: Option<i64>,
    curve: Option<&'a Views>,
}

impl<'a> Evidence<'a> {
    /// `captureGuardrailEvidence`.
    pub(crate) fn new(
        guardrails: &'a [Guardrail],
        subject: Subject<'a>,
        currency: &str,
    ) -> Result<Self> {
        let Subject {
            listing, market, ..
        } = subject;
        let estimate = market.estimate.map(|own| (own.currency, own.fresh_until));
        let estimate = match market.evidence_state(estimate, currency) {
            InputState::Present => market
                .estimate
                .and_then(|estimate| money::try_cents(estimate.amount))
                .ok_or(InputState::Absent),
            state => Err(state),
        };
        let fresh = subject.fresh_curve(currency);
        let curve = match fresh {
            Ok(curve) => {
                let points = curve.served.points.iter().map(|point| {
                    Ok(PricedPoint {
                        cents: money::cents(&point.price_amount)?,
                        median_sell_days: point.median_sell_days,
                        hopeless: point.hopeless,
                    })
                });
                Ok(points.collect::<Result<_>>()?)
            }
            Err(state) => Err(state),
        };
        let asks = market
            .asks
            .iter()
            .filter(|ask| {
                ask.pricing_mode == PricingMode::Hard
                    && ask.seller_account_id != listing.seller_account_id
            })
            .map(|ask| {
                Ok(OtherAsk {
                    seller: &ask.seller_account_id,
                    currency: ask.currency_code.as_deref().map(str::to_uppercase),
                    cents: money::cents(&ask.amount)?,
                })
            })
            .collect::<Result<_>>()?;
        let shipping = guardrails.iter().any(Guardrail::uses_shipping);
        Ok(Self {
            guardrails,
            currency: currency.to_owned(),
            seller: &listing.seller_account_id,
            outlier_ratio: market.outlier_ratio,
            estimate,
            asks,
            curve,
            shipping: shipping.then(|| Shipping {
                baskets: listing.shipping_baskets.as_ref(),
                economics: subject.economics(),
                economics_revision: listing.economics_revision.as_deref(),
                curve_version: subject.curve.map(|curve| curve.served.version),
                curve: fresh.ok().and_then(|curve| curve.views.as_ref()),
            }),
        })
    }

    /// The evidence as a constraint's identity hashes it, for a listing its goal
    /// anchors.
    pub(crate) fn json(&self, current: i128) -> Value {
        let big = |cents: i128| format!("{cents}n");
        let state = |state: InputState| json!({ "state": state });
        let asks = self.asks.iter().map(|ask| {
            json!({
                "sellerAccountId": ask.seller,
                "pricingMode": "hard",
                "currencyCode": ask.currency,
                "amountCents": big(ask.cents),
            })
        });
        let mut json = json!({
            "currencyCode": self.currency,
            "sellerAccountId": self.seller,
            "currentCents": big(current),
            "resolvedAnchorSource": "curve-objective",
            "marketEstimate": match self.estimate {
                Ok(cents) => json!({
                    "state": InputState::Present,
                    "currencyCode": self.currency,
                    "amountCents": big(cents),
                }),
                Err(missing) => state(missing),
            },
            "otherSellerHardAsks": asks.collect::<Vec<_>>(),
            "hardAskOutlierPriceRatio": self.outlier_ratio,
            "curve": match &self.curve {
                Ok(points) => json!({
                    "state": InputState::Present,
                    "currencyCode": self.currency,
                    "points": points.iter().map(|point| json!({
                        "amountCents": big(point.cents),
                        "medianSellDays": point.median_sell_days,
                        "hopeless": point.hopeless,
                    })).collect::<Vec<_>>(),
                }),
                Err(missing) => state(*missing),
            },
        });
        if let Some(shipping) = &self.shipping {
            json["shipping"] = json!({
                "baskets": shipping.baskets.map(Document::json),
                "economics": shipping.economics.map(|(economics, _)| economics.json()),
                "economicsRevision": shipping.economics_revision,
                "curveVersion": shipping.curve_version,
                "curve": shipping.curve,
            });
        }
        json
    }

    /// The guardrails before the offset: whether the listing keeps its price
    /// because even its fastest sale is hopeless. The first stage to reach every
    /// guardrail, so the one that refuses a kind it does not know.
    pub(crate) fn holds(&self, by_goal: bool) -> Result<bool> {
        for guardrail in self.guardrails {
            match guardrail {
                Guardrail::HopelessForecastHold if by_goal && self.is_hopeless() => {
                    return Ok(true);
                }
                Guardrail::Unregistered(kind) => {
                    return Err(Refusal::Thrown(format!(
                        "Repricing guardrail kind {kind} is not registered."
                    )));
                }
                _ => {}
            }
        }
        Ok(false)
    }

    fn is_hopeless(&self) -> bool {
        let mut fastest: Option<(f64, bool)> = None;
        for point in self.curve.iter().flatten() {
            if let Some(days) = point.median_sell_days
                && fastest.is_none_or(|(least, _)| days < least)
            {
                fastest = Some((days, point.hopeless));
            }
        }
        fastest.is_some_and(|(_, hopeless)| hopeless)
    }

    /// The guardrails after the move limit: the floor that raises a price, if
    /// one does.
    pub(crate) fn raised(&self, price: i128) -> Result<Option<i128>> {
        let mut raised = None;
        for guardrail in self.guardrails {
            if let Guardrail::MarketEvidenceFloor {
                percent_of_estimate,
            } = guardrail
                && let Some(floor) = self.market_floor(*percent_of_estimate)?
                && raised.unwrap_or(price) < floor
            {
                raised = Some(floor);
            }
        }
        Ok(raised)
    }

    /// `marketEvidenceFloor`: a share of the market estimate, or the second
    /// lowest hard ask or any price of the curve where those are lower.
    fn market_floor(&self, percent: Option<f64>) -> Result<Option<i128>> {
        let Ok(estimate) = self.estimate else {
            return Ok(None);
        };
        let percent =
            percent.ok_or_else(|| Refusal::thrown("Missing market evidence floor percentage."))?;
        let share = exact_percent_of(estimate, percent)?;
        let asks = self
            .asks
            .iter()
            .filter(|ask| ask.currency.as_deref() == Some(self.currency.as_str()))
            .map(|ask| ask.cents)
            .collect();
        let mut asks = without_outliers(asks, Ok, Some(estimate), self.outlier_ratio)?;
        asks.sort_unstable();
        let prices = self.curve.iter().flatten().map(|point| point.cents);
        let lower = prices.chain(asks.get(1).copied()).min();
        Ok(Some(lower.map_or(share, |lower| share.min(lower))))
    }

    /// The guardrails of shipping thresholds: the first comparison one makes.
    pub(crate) fn compared(&self, price: i128) -> Result<Option<ShippingThresholdTrace>> {
        let Some(shipping) = &self.shipping else {
            return Ok(None);
        };
        for guardrail in self.guardrails {
            if let Guardrail::ShippingThresholdSnap(settings) = guardrail
                && guardrail.uses_shipping()
                && let Some(trace) = self.snap(settings, shipping, price)?
            {
                return Ok(Some(trace));
            }
        }
        Ok(None)
    }

    /// `shippingThresholdSnap`: whether a price just above a threshold earns
    /// more just below it. None when no threshold is near.
    fn snap(
        &self,
        settings: &ShippingThreshold,
        shipping: &Shipping,
        price: i128,
    ) -> Result<Option<ShippingThresholdTrace>> {
        let thresholds = match &settings.thresholds_cents {
            Thresholds::Preset(ThresholdPreset::FounderUsd) => FOUNDER_USD,
            Thresholds::Cents(cents) => cents,
        };
        let passed = |total: i128| move |threshold: &&i64| i128::from(**threshold) <= total;
        let Some(threshold) = thresholds.iter().rfind(passed(price)).copied() else {
            return Ok(None);
        };
        let reach = times(threshold.into(), 10_000 + i128::from(settings.range_bps))?;
        if times(price, 10_000)? > reach {
            return Ok(None);
        }
        let candidate = i128::from(threshold) - 1;
        let from_orders = settings.cost_source == Some(CostSource::Orders);
        let baskets = shipping.baskets.filter(|baskets| {
            baskets.seller_account_id == self.seller && baskets.currency_code == self.currency
        });
        let samples = baskets.map_or(&[][..], |baskets| {
            if from_orders {
                &baskets.observed_samples
            } else {
                &baskets.samples
            }
        });
        let near: Vec<_> = samples
            .iter()
            .filter(|sample| {
                let unit = i128::from(sample.unit_cents);
                unit * 2 >= threshold.into() && unit <= i128::from(threshold) * 2
            })
            .collect();
        let sample_count = near.iter().map(|sample| u64::from(sample.units)).sum();
        let mut trace = ShippingThresholdTrace {
            guardrail_version: SHIPPING_THRESHOLD_SNAP.version,
            curve_version: shipping.curve_version,
            basket_version: baskets.map(|baskets| baskets.version.clone()),
            economics_revision: shipping.economics_revision.map(str::to_owned),
            policy_price_amount: money::amount(price)?,
            candidate_price_amount: money::amount(candidate)?,
            sample_count,
            policy: None,
            candidate: None,
            outcome: SnapOutcome::Kept,
            reason: SnapReason::InsufficientSamples,
        };
        let Some(baskets) = baskets.filter(|_| sample_count >= settings.minimum_samples) else {
            return Ok(Some(trace));
        };
        let costs = if from_orders {
            mean_costs(&baskets.observations, threshold)?
        } else {
            Some(
                settings
                    .net_cost_cents
                    .iter()
                    .map(|cost| i128::from(*cost))
                    .collect(),
            )
        };
        let Some(costs) = costs else {
            return Ok(Some(trace));
        };
        let revised = shipping
            .economics_revision
            .is_some_and(|revision| !revision.is_empty());
        let terms = shipping.economics.map(|(_, terms)| terms);
        let Some(terms) =
            terms.filter(|terms| revised && terms.currency.to_uppercase() == self.currency)
        else {
            trace.reason = SnapReason::EconomicsUnavailable;
            return Ok(Some(trace));
        };

        // The net shipping cost of an order, by the band its value is in.
        let cost = |total: i128| match total {
            0 => Ok(0),
            _ => {
                let band = thresholds.iter().filter(passed(total)).count();
                costs.get(band).copied().ok_or_else(|| {
                    Refusal::thrown(
                        "The number NaN cannot be converted to a BigInt because it is not an integer",
                    )
                })
            }
        };
        let value = |cents: i128| -> Result<Option<Valuation>> {
            let forecast = shipping
                .curve
                .map(|curve| curve.read_back(cents as f64 / 100.0).forecast)
                .filter(|forecast| forecast.status == ForecastStatus::Interpolated);
            let Some(days) = forecast
                .and_then(|forecast| forecast.median_sell_days)
                .filter(|days| days.is_finite() && *days > 0.0)
            else {
                return Ok(None);
            };
            // What the unit adds to an order, whose other lines stay in it.
            let mut added = 0;
            for sample in &near {
                let rest = i128::from(sample.remaining_cents);
                added += times(cost(rest + cents)? - cost(rest)?, sample.units.into())?;
            }
            // Both terms are exact until one division, so equal proceeds
            // discount equally whatever costs make them up.
            let net = times(
                net_proceeds_in_millionths(cents, terms)?,
                sample_count.into(),
            )? - times(added, 10_000)?;
            let count = sample_count as f64;
            let net = net as f64 / (count * 1_000_000.0);
            let discounted_net = if net > 0.0 {
                net * exp(-terms.daily_return_hurdle.effective_value * days)
            } else {
                net
            };
            Ok(discounted_net.is_finite().then_some(Valuation {
                median_sell_days: days,
                expected_cost: added as f64 / count / 100.0,
                discounted_net,
            }))
        };
        trace.policy = value(price)?;
        trace.candidate = value(candidate)?;
        (trace.outcome, trace.reason) = match (trace.policy, trace.candidate) {
            (Some(above), Some(below)) if below.discounted_net > above.discounted_net => {
                (SnapOutcome::Snapped, SnapReason::HigherNet)
            }
            (Some(_), Some(_)) => (SnapOutcome::Kept, SnapReason::NoImprovement),
            _ => (SnapOutcome::Kept, SnapReason::ForecastUnavailable),
        };
        Ok(Some(trace))
    }
}

/// `shippingBands`: the mean net shipping cost of the orders below a threshold,
/// then of those at or above it.
fn mean_costs(orders: &[ShippingObservation], threshold: i64) -> Result<Option<Vec<i128>>> {
    let (below, above): (Vec<_>, Vec<_>) =
        orders.iter().partition(|order| order.subtotal < threshold);
    if below.len().min(above.len()) < ORDERS_PER_BAND {
        return Ok(None);
    }
    let mean = |orders: Vec<&ShippingObservation>| {
        let total: i128 = orders.iter().map(|order| i128::from(order.net_cents)).sum();
        let mean = divide(total.abs(), orders.len() as i128, Rounding::Nearest)?;
        Ok(mean * total.signum())
    };
    Ok(Some(vec![mean(below)?, mean(above)?]))
}
