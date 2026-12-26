//! What a rule's anchor chain resolves to, from `resolveAnchor`.

use serde::Serialize;

use crate::{
    Refusal, Result,
    curve::ForecastStatus,
    goals::{Goal, GoalUnavailable},
    input::{Anchor, Ask, PricingMode, Strata},
    last_sold::{CountedSale, LastSold},
    market::{InputState, without_outliers},
    matching::Matched,
    money::{self, exact_percent_of},
    portfolio::Assignment,
};

/// The anchor a price started from.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorTrace {
    pub source: AnchorSource,
    pub amount: String,
    pub stratum: Stratum,
    pub contributing_listing_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<GoalTrace>,
    /// The sales a last sold price is the middle one of, newest first.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sales: Option<Vec<CountedSale>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AnchorSource {
    MarketEstimate,
    LowestCompetingAsk,
    CompPercentile,
    LastSold,
    CurveObjective,
}

/// The evidence an anchor's amount came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Stratum {
    MarketEstimate,
    HardAsk,
    AnyAsk,
    LastSold,
    CurveObjective,
}

/// A goal read back at the evaluation's final price.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalTrace {
    pub goal_id: &'static str,
    pub goal_version: u32,
    pub curve_version: i64,
    pub equivalent_percentile: f64,
    pub forecast_median_sell_days: Option<f64>,
    pub forecast_status: ForecastStatus,
    pub unprofitable: bool,
}

/// An anchor of the chain that had no evidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ExhaustedAnchor {
    pub source: AnchorSource,
    pub state: InputState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

pub(crate) struct Resolved {
    pub found: Option<Found>,
    /// The anchors before the found one.
    pub exhausted: Vec<ExhaustedAnchor>,
}

/// An anchor that resolved. Its trace has no goal until its price is final.
pub(crate) struct Found {
    pub trace: AnchorTrace,
    pub band_binding: bool,
    pub goal: Option<&'static Goal>,
}

/// Why an anchor did not resolve.
pub(crate) struct Missing {
    pub state: InputState,
    pub reason: Option<&'static str>,
}

impl From<InputState> for Missing {
    fn from(state: InputState) -> Self {
        Self {
            state,
            reason: None,
        }
    }
}

impl From<GoalUnavailable> for Missing {
    fn from(unavailable: GoalUnavailable) -> Self {
        match unavailable {
            GoalUnavailable::EconomicsCurrencyMismatch => InputState::CurrencyMismatch.into(),
            GoalUnavailable::CurveEmpty | GoalUnavailable::CurrentPriceMissing => {
                InputState::Absent.into()
            }
            _ => Self {
                state: InputState::Absent,
                reason: Some(unavailable.reason()),
            },
        }
    }
}

impl Resolved {
    /// Whether an anchor's evidence was in no currency or another one.
    pub(crate) fn currency_failed(&self) -> bool {
        self.exhausted.iter().any(|anchor| {
            matches!(
                anchor.state,
                InputState::CurrencyIncomplete | InputState::CurrencyMismatch
            )
        })
    }
}

impl Matched<'_> {
    /// The first anchor of a chain that has evidence. A round's plan supplies the
    /// anchor it governs.
    pub(crate) fn resolve(
        &self,
        chain: &[Anchor],
        assignment: Option<Assignment>,
    ) -> Result<Resolved> {
        let mut exhausted = Vec::new();
        for (index, anchor) in chain.iter().enumerate() {
            let source = match anchor {
                Anchor::MarketEstimate => AnchorSource::MarketEstimate,
                Anchor::LowestCompetingAsk { .. } => AnchorSource::LowestCompetingAsk,
                Anchor::CompPercentile { .. } => AnchorSource::CompPercentile,
                Anchor::LastSold => AnchorSource::LastSold,
                Anchor::CurveObjective { .. } => AnchorSource::CurveObjective,
            };
            let planned = assignment.filter(|own| own.anchor_index == index);
            match self.find(source, anchor, planned)? {
                Ok(found) => {
                    return Ok(Resolved {
                        found: Some(found),
                        exhausted,
                    });
                }
                Err(Missing { state, reason }) => exhausted.push(ExhaustedAnchor {
                    source,
                    state,
                    reason,
                }),
            }
        }
        Ok(Resolved {
            found: None,
            exhausted,
        })
    }

    fn find(
        &self,
        source: AnchorSource,
        anchor: &Anchor,
        planned: Option<Assignment>,
    ) -> Result<Result<Found, Missing>> {
        let (subject, currency) = (self.subject, self.currency.as_str());
        let market = subject.market;
        let found = |amount: String, stratum, contributing_listing_count| Found {
            trace: AnchorTrace {
                source,
                amount,
                stratum,
                contributing_listing_count,
                goal: None,
                sales: None,
            },
            band_binding: false,
            goal: None,
        };
        Ok(match anchor {
            Anchor::MarketEstimate => {
                let quote = market.estimate;
                match (quote, market.anchor_state(quote, currency)) {
                    (Some(quote), InputState::Present) => {
                        Ok(found(quote.amount.to_owned(), Stratum::MarketEstimate, 0))
                    }
                    (_, state) => Err(state.into()),
                }
            }
            Anchor::LastSold => {
                let seller = &subject.listing.seller_account_id;
                LastSold::resolve(market.recent_sales, seller, currency)?.map(|sold| {
                    let mut found = found(sold.amount, Stratum::LastSold, 0);
                    found.trace.sales = Some(sold.sales);
                    found
                })
            }
            Anchor::LowestCompetingAsk {
                strata: Some(Strata::Any),
                band,
            } => {
                let ground = market
                    .estimate
                    .filter(|ground| {
                        ground.currency == Some(currency)
                            && ground.fresh_until >= market.captured_at
                    })
                    .and_then(|ground| money::try_cents(ground.amount));
                let Some(ground) = ground else {
                    return Ok(Err(InputState::Absent.into()));
                };
                let asks = market.asks.iter();
                let asks = without_outliers(
                    asks.filter(|ask| subject.competes(ask, currency)).collect(),
                    |ask| money::cents(&ask.amount),
                    Some(ground),
                    market.outlier_ratio,
                )?;
                let asks = ascending(&asks)?;
                let Some(lowest) = asks.first().copied() else {
                    return Ok(Err(self.ask_state(Strata::Any).into()));
                };
                let band = band.ok_or_else(|| {
                    Refusal::thrown(
                        "Cannot read properties of undefined (reading 'minPercentOfGround')",
                    )
                })?;
                let least = exact_percent_of(ground, band.min_percent_of_ground)?;
                Ok(Found {
                    band_binding: least > lowest,
                    ..found(
                        money::amount(lowest.max(least))?,
                        Stratum::AnyAsk,
                        asks.len(),
                    )
                })
            }
            Anchor::LowestCompetingAsk { .. } | Anchor::CompPercentile { .. } => {
                let asks = ascending(&self.hard_asks)?;
                let last = asks.len().saturating_sub(1);
                let place = match anchor {
                    Anchor::CompPercentile { percentile } => {
                        let place = (percentile / 100.0 * asks.len() as f64).ceil() - 1.0;
                        // A negative place becomes 0.
                        last.min(place as usize)
                    }
                    _ => 0,
                };
                match asks.get(place) {
                    Some(ask) => Ok(found(money::amount(*ask)?, Stratum::HardAsk, asks.len())),
                    None => Err(self.ask_state(Strata::Hard).into()),
                }
            }
            Anchor::CurveObjective {
                goal_id,
                goal_version,
                parameters,
            } => {
                let Some(goal) = Goal::find(goal_id, *goal_version) else {
                    return Ok(Err(Missing {
                        state: InputState::Absent,
                        reason: Some("goal-retired"),
                    }));
                };
                let curve = match subject.fresh_curve(currency) {
                    Ok(curve) => curve,
                    Err(state) => return Ok(Err(state.into())),
                };
                let decision = match planned {
                    Some(planned) => planned.listing.decision.clone(),
                    None => {
                        let current = money::cents(&subject.listing.price_amount)?;
                        let terms = subject.economics().map(|(_, terms)| terms);
                        goal.solve(curve, terms, parameters, current)?
                    }
                };
                match decision {
                    // The stages after the anchor constrain it, so a plan's
                    // price is not constrained twice.
                    Ok(decision) => Ok(Found {
                        goal: Some(goal),
                        ..found(
                            decision.unconstrained_price_amount,
                            Stratum::CurveObjective,
                            0,
                        )
                    }),
                    Err(unavailable) => Err(unavailable.into()),
                }
            }
        })
    }

    /// `incompatibleAskState`: why no competing ask anchors the price.
    fn ask_state(&self, strata: Strata) -> InputState {
        let mut state = InputState::Absent;
        for ask in self.subject.market.asks {
            let read = strata == Strata::Any || ask.pricing_mode == PricingMode::Hard;
            if !read || ask.seller_account_id == self.subject.listing.seller_account_id {
                continue;
            }
            match ask.currency_code.as_deref() {
                None | Some("") => return InputState::CurrencyIncomplete,
                Some(code) if code != self.currency => state = InputState::CurrencyMismatch,
                Some(_) => {}
            }
        }
        state
    }
}

fn ascending(asks: &[&Ask]) -> Result<Vec<i128>> {
    let mut cents = asks
        .iter()
        .map(|ask| money::cents(&ask.amount))
        .collect::<Result<Vec<_>>>()?;
    cents.sort_unstable();
    Ok(cents)
}
