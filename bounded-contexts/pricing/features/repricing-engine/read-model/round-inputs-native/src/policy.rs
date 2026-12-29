//! The values of `pricing.repricing-engine` a round goes by.
use chase_sets_pricing_repricing_round_planner as planner;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Policy {
    /// `pauseResumeStableHours`.
    pub stable_hours: f64,
    /// `repauseCooldownHours`.
    pub repause_hours: f64,
    /// `lastSoldFreshForDays`.
    pub last_sold_days: f64,
    /// `shippingBasketHistoryDays`.
    pub basket_days: i32,
    /// `hardAskOutlierPriceRatio`.
    pub outlier_ratio: f64,
    /// `spiralBreakerRounds`.
    pub breaker_rounds: i32,
    /// `spiralBreakerFreezeMinutes`.
    pub freeze_minutes: f64,
}

impl Policy {
    /// `REPRICING_ENGINE_LAUNCH_POLICY_VALUE`.
    pub const LAUNCH: Self = Self {
        stable_hours: 12.0,
        repause_hours: 1.0,
        last_sold_days: 30.0,
        basket_days: 90,
        outlier_ratio: 10.0,
        breaker_rounds: 3,
        freeze_minutes: 120.0,
    };

    /// What the planner reads of it.
    pub fn planned(&self) -> planner::Policy {
        planner::Policy {
            hard_ask_outlier_price_ratio: self.outlier_ratio,
        }
    }

    /// `decodeRepricingEnginePolicyValue`, of numbers alone: a text or a null that
    /// JavaScript would take for one is refused. A policy from before it had one of
    /// the last three has their launch value.
    pub fn decode(value: &Value) -> Option<Self> {
        let value = value.as_object()?;
        let within = |name: &str, least: f64, most: f64| {
            let number = value.get(name)?.as_f64()?;
            (least..=most).contains(&number).then_some(number)
        };
        let or = |name: &str, least: f64, most: f64, launch: f64| {
            if value.contains_key(name) {
                within(name, least, most)
            } else {
                Some(launch)
            }
        };
        let whole = |number: f64| (number.fract() == 0.0).then_some(number as i32);
        let launch = Self::LAUNCH;
        within("productRoundCooldownMinutes", 15.0, 60.0)?;
        Some(Self {
            stable_hours: within("pauseResumeStableHours", 1.0, 72.0)?,
            repause_hours: within("repauseCooldownHours", 0.0, 24.0)?,
            last_sold_days: within("lastSoldFreshForDays", 1.0, 365.0)?,
            basket_days: whole(or(
                "shippingBasketHistoryDays",
                1.0,
                365.0,
                f64::from(launch.basket_days),
            )?)?,
            outlier_ratio: within("hardAskOutlierPriceRatio", 2.0, 1000.0)?,
            breaker_rounds: whole(or(
                "spiralBreakerRounds",
                2.0,
                10.0,
                f64::from(launch.breaker_rounds),
            )?)?,
            freeze_minutes: or(
                "spiralBreakerFreezeMinutes",
                60.0,
                1440.0,
                launch.freeze_minutes,
            )?,
        })
    }
}
