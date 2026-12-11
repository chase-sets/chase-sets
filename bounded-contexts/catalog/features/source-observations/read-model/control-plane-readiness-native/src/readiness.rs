//! Standalone Catalog integration readiness document, from owner observations
//! in registry/descriptor order. The owner still samples time and evaluates
//! provider rollout policy; no provider I/O is performed by this projection.

use serde::{Deserialize, Deserializer, Serialize};

use crate::{
    Severity,
    readiness_unit::{ReadinessUnit, UnitEvidence, project_unit},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadinessEvidence {
    pub generated_at: String,
    pub rollout_controls: RolloutSnapshot,
    pub units: Vec<UnitEvidence>,
    pub provider_usage: Vec<ProviderUsageObservation>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RolloutSnapshot {
    pub generated_at: String,
    pub controls: Vec<RolloutControlObservation>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RolloutControlObservation {
    pub control_id: String,
    pub default_state: String,
    pub status: String,
    pub severity: Severity,
    pub capabilities: Vec<String>,
    pub provider_keys: Vec<String>,
    pub profile_keys: Vec<String>,
    pub unit_keys: Vec<String>,
    pub message: String,
    pub audit_event_name: String,
    pub metric_key: String,
}

/// Redacted cached counters only. No raw usage response, credential or account
/// identifiers go in the read-port input.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderUsageObservation {
    pub provider_key: String,
    pub credit_unit: String,
    pub credit_state: String,
    pub total_credits: Option<f64>,
    pub remaining_credits: Option<f64>,
    pub used_credits: Option<f64>,
    // The incumbent distinguishes omitted from explicitly null.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub billing_period: Option<Option<BillingPeriodObservation>>,
    pub observed_at: Option<String>,
    pub attempted_at: Option<String>,
    pub attempt_state: String,
    pub provider_updated_at: Option<String>,
    pub lag_category: String,
    pub diagnostic_code: Option<String>,
    pub diagnostic: Option<String>,
    pub fresh_within_seconds: f64,
    pub unavailable_after_seconds: f64,
}

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BillingPeriodObservation {
    pub starts_at: String,
    pub ends_at: String,
    pub overage_credits_consumed: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessDocument {
    generated_at: String,
    rollout_controls: RolloutSnapshot,
    units: Vec<ReadinessUnit>,
    provider_usage: Vec<ProviderUsageObservation>,
}

impl ReadinessEvidence {
    pub fn project(self) -> ReadinessDocument {
        ReadinessDocument {
            generated_at: self.generated_at,
            rollout_controls: self.rollout_controls,
            units: self.units.into_iter().map(project_unit).collect(),
            provider_usage: self.provider_usage,
        }
    }
}
