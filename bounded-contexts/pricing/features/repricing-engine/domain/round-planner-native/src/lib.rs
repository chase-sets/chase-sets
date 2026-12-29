//! Pricing's repricing round without a database: the next price of every
//! assigned listing of one product, from the inputs its round captured. A port
//! of `planRepricingRound`, down to its Portfolio Plan ids and its errors.

mod anchors;
mod curve;
mod evaluate;
mod forecast;
mod goals;
mod guardrails;
mod input;
mod last_sold;
mod market;
mod matching;
pub mod money;
mod number;
mod portfolio;
pub mod preview;
mod round;
mod search;

// The shared projection runner's own files, which read no database. They are
// compiled in because a crate that depends on the runner is a PostgreSQL client.
#[path = "../../../../../../../infrastructure/bounded-context-runtime/native-projection-runner/src/js.rs"]
pub mod js;
#[path = "../../../../../../../infrastructure/bounded-context-runtime/native-projection-runner/src/time.rs"]
pub mod time;

#[cfg(test)]
mod tests;

use std::{error::Error, fmt};

pub use anchors::{AnchorSource, AnchorTrace, ExhaustedAnchor, GoalTrace, Stratum};
pub use curve::{Forecast, ForecastStatus, net_proceeds, read_back};
pub use evaluate::{Action, Clamps, Evaluation, Flag, SkipReason};
pub use forecast::{ConditionSales, ForecastCurve, SellTime, forecasts};
pub use goals::{
    Decision, Feature, Goal, GoalUnavailable, Parameter, Parameters, Rationale, goals,
};
pub use guardrails::{
    GuardrailKind, ShippingThresholdTrace, Slot, SnapOutcome, SnapReason, Valuation, guardrails,
};
pub use input::*;
pub use last_sold::CountedSale;
pub use market::InputState;
pub use portfolio::{Counts, Plan, PlanListing, PlanOutcome, PlanStatus, ReachableRange, sha256};
pub use round::{Planned, market_source, plan_round, reads_demand_curve, requires_goal_economics};

/// Why a round has no plan.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The TypeScript throws here, with this message.
    Thrown(String),
    /// The TypeScript answers here, from a form this port does not evaluate.
    Unread(&'static str),
}

impl Refusal {
    fn thrown(message: &str) -> Self {
        Self::Thrown(message.to_owned())
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Thrown(message) => f.write_str(message),
            Self::Unread(form) => write!(f, "The round planner does not evaluate {form}."),
        }
    }
}

impl Error for Refusal {}

type Result<T, E = Refusal> = std::result::Result<T, E>;
