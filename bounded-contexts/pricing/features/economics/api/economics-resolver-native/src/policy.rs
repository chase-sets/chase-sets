use chase_sets_pricing_economics_override_runner::FACT_NAMES;
use chase_sets_projection_runner::js;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};

use crate::{
    Refused, Result,
    fact::{fact, hash, named, signed_cents},
    instant::Instant,
    overhead::Overhead,
};

pub(crate) const POLICY_KEY: &str = "pricing.economics";
pub(crate) const DAY_MS: i64 = 86_400_000;
/// `ECONOMICS_LAUNCH_POLICY_EFFECTIVE_AT`.
const LAUNCHED_AT: &str = "2026-09-06T20:28:41Z";
const UNREADABLE: Refused = Refused("policy-document");

/// An active document of the policy, its window as `toISOString` writes it.
#[derive(Debug, Deserialize)]
pub(crate) struct Document {
    pub document_id: String,
    pub value: Value,
    pub effective_from: String,
    pub effective_until: Option<String>,
}

/// `ResolvedEconomicsPolicy`, which is also what it serializes to.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Policy {
    pub value: Values,
    pub policy_revision: String,
    observed_at: Instant,
    source: &'static str,
    document_id: Option<String>,
    effective_from: Option<Instant>,
    effective_until: Option<Instant>,
    /// What the seller's own handling costs them.
    #[serde(skip)]
    pub handling: Overhead,
    /// Taken off what stock cost, in cents. It may be below zero.
    #[serde(skip)]
    pub discount: i64,
}

/// `EconomicsPolicyValue`.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Values {
    pub seller_handling_relative_bps: i64,
    pub seller_handling_fixed_per_unit_amount: String,
    #[serde(deserialize_with = "nullable")]
    pub seller_handling_cap_per_unit_amount: Option<String>,
    pub cost_basis_discount_per_unit_amount: String,
    pub default_cost_basis_share_of_market_bps: i64,
    pub minimum_cost_basis_coverage_bps: i64,
    pub default_observed_hold_days: i64,
    pub default_turnaround_days: i64,
    pub default_daily_return_hurdle: f64,
    pub observation_window_days: i64,
    pub minimum_hold_samples: i64,
    pub minimum_turnaround_samples: i64,
    pub observation_statistic: String,
    pub maximum_observation_duration_days: i64,
}

/// Null, but not left out.
fn nullable<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    Option::deserialize(deserializer)
}

impl Values {
    /// `ECONOMICS_LAUNCH_POLICY_VALUE`.
    fn launch() -> Self {
        Self {
            seller_handling_relative_bps: 0,
            seller_handling_fixed_per_unit_amount: "0.30".to_owned(),
            seller_handling_cap_per_unit_amount: None,
            cost_basis_discount_per_unit_amount: "0.30".to_owned(),
            default_cost_basis_share_of_market_bps: 7_200,
            minimum_cost_basis_coverage_bps: 5_000,
            default_observed_hold_days: 30,
            default_turnaround_days: 28,
            default_daily_return_hurdle: 0.005,
            observation_window_days: 180,
            minimum_hold_samples: 5,
            minimum_turnaround_samples: 5,
            observation_statistic: "median".to_owned(),
            maximum_observation_duration_days: 180,
        }
    }

    /// `decodeEconomicsPolicyValue`.
    fn decode(raw: &Value) -> Option<Self> {
        // Written as JavaScript writes it, `28.0` is the whole number it is there.
        let own: Self = serde_json::from_str(&js::stringify(raw)).ok()?;
        let basis_points = 0..=10_000;
        let days = 1..=3_650;
        let samples = 1..=100_000;
        let valid = basis_points.contains(&own.seller_handling_relative_bps)
            && basis_points.contains(&own.default_cost_basis_share_of_market_bps)
            && basis_points.contains(&own.minimum_cost_basis_coverage_bps)
            && days.contains(&own.default_observed_hold_days)
            && days.contains(&own.default_turnaround_days)
            && days.contains(&own.observation_window_days)
            && days.contains(&own.maximum_observation_duration_days)
            && own.maximum_observation_duration_days <= own.observation_window_days
            && samples.contains(&own.minimum_hold_samples)
            && samples.contains(&own.minimum_turnaround_samples)
            && own.observation_statistic == "median";
        valid.then_some(own)
    }
}

impl Policy {
    /// The first document whose window covers `at`, or the launch policy when
    /// none does.
    pub fn in_force(documents: &[Document], at: &Instant) -> Result<Self> {
        for document in documents {
            let from = Instant::parse(&document.effective_from).ok_or(UNREADABLE)?;
            let until = document
                .effective_until
                .as_deref()
                .map(|until| Instant::parse(until).ok_or(UNREADABLE))
                .transpose()?;
            let ended = until.as_ref().is_some_and(|until| until.ms() <= at.ms());
            if from.ms() <= at.ms() && !ended {
                return Self::of(document, from, until);
            }
        }
        let launched = Instant::parse(LAUNCHED_AT).ok_or(UNREADABLE)?;
        if launched.ms() > at.ms() {
            return Err(Refused("policy-not-yet-effective"));
        }
        Self::new(Values::launch(), "fallback", launched, None, None, None)
    }

    /// `toResolvedEconomicsPolicy` of an active document.
    fn of(document: &Document, from: Instant, until: Option<Instant>) -> Result<Self> {
        let value = Values::decode(&document.value).ok_or(UNREADABLE)?;
        if !named(&document.document_id) {
            return Err(UNREADABLE);
        }
        let id = Some(document.document_id.clone());
        Self::new(value, "policy", from.clone(), id, Some(from), until)
    }

    fn new(
        value: Values,
        source: &'static str,
        observed_at: Instant,
        document_id: Option<String>,
        effective_from: Option<Instant>,
        effective_until: Option<Instant>,
    ) -> Result<Self> {
        let handling = Overhead::new(
            value.seller_handling_relative_bps,
            &value.seller_handling_fixed_per_unit_amount,
            value.seller_handling_cap_per_unit_amount.as_deref(),
        );
        let discount = signed_cents(&value.cost_basis_discount_per_unit_amount);
        let policy_revision = hash(&json!({
            "policyKey": POLICY_KEY,
            "source": source,
            "documentId": document_id,
            "effectiveFrom": effective_from,
            "effectiveUntil": effective_until,
            "decodedValue": value,
        }));
        Ok(Self {
            value,
            policy_revision,
            observed_at,
            source,
            document_id,
            effective_from,
            effective_until,
            handling: handling.ok_or(UNREADABLE)?,
            discount: discount.ok_or(UNREADABLE)?,
        })
    }

    /// Where the window of observations begins, in milliseconds.
    pub fn observed_since(&self, at: &Instant) -> i64 {
        at.ms() - self.value.observation_window_days * DAY_MS
    }

    /// The source of a fact taken from that many units.
    pub fn observes(&self, units: i64) -> Value {
        json!({
            "kind": "pricing-observation",
            "policyRevision": self.policy_revision,
            "sampleCount": units,
        })
    }

    /// The facts of the seller's own handling.
    pub fn handling_facts(&self, currency: &str) -> Map<String, Value> {
        self.handling
            .facts(&FACT_NAMES[3..6], currency, |value| self.states(value))
    }

    /// A fact the policy itself states.
    pub fn states(&self, value: impl Into<Value>) -> Value {
        let source = json!({ "kind": "policy-owned", "policyRevision": self.policy_revision });
        fact(value, source, &self.observed_at)
    }

    /// A fact the policy stands in for, and why it was not observed.
    pub fn defaults(&self, value: impl Into<Value>, reason: &str) -> Value {
        let source = json!({
            "kind": "policy-default",
            "policyRevision": self.policy_revision,
            "reason": reason,
        });
        fact(value, source, &self.observed_at)
    }
}
