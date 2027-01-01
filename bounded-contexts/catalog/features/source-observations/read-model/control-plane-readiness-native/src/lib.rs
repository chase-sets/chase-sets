//! Catalog's provider-readiness overview, from already admitted and redacted inputs.
//! Does not acquire provider evidence, read the spend ledger, or grant admission.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

pub mod activity;
pub mod job_failure_reason;
pub mod overview;
pub mod readiness;
pub mod readiness_unit;
pub mod scrydex_usage_cache;
pub mod scrydex_usage_ledger;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Readiness {
    generated_at: String,
    units: Vec<Unit>,
    provider_usage: Vec<UsageSnapshot>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Unit {
    provider_key: String,
    unit_key: String,
    credential_readiness: CredentialReadiness,
    credential_readiness_state: String,
    credential_requirement: CredentialRequirement,
    transport_readiness: TransportReadiness,
    diagnostics: Vec<Diagnostic>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum CredentialReadiness {
    Ready,
    Blocked,
    NotRequired,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialRequirement {
    Required,
    NotRequired,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum TransportReadiness {
    Ready,
    Blocked,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Diagnostic {
    code: String,
    severity: Severity,
    message: String,
    unit_key: Option<String>,
    retry_after_seconds: Option<f64>,
    source: DiagnosticSource,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Severity {
    Info,
    Warning,
    Error,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum DiagnosticSource {
    Catalog,
    ProviderAdapter,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageSnapshot {
    provider_key: String,
    credit_unit: String,
    credit_state: CreditState,
    total_credits: Option<f64>,
    remaining_credits: Option<f64>,
    billing_period: Option<BillingPeriod>,
    observed_at: Option<String>,
    attempted_at: Option<String>,
    lag_category: String,
    diagnostic_code: Option<String>,
    diagnostic: Option<String>,
    fresh_within_seconds: f64,
    unavailable_after_seconds: f64,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum CreditState {
    Available,
    Low,
    Exhausted,
    Unknown,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BillingPeriod {
    starts_at: String,
    ends_at: String,
    overage_credits_consumed: f64,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Status {
    Ready,
    Blocked,
    Degraded,
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderReadiness<'a> {
    provider_key: &'a str,
    adapter_key: &'a str,
    readiness: Status,
    credential_readiness: CredentialReadiness,
    credential_readiness_state: &'a str,
    credential_requirement: CredentialRequirement,
    unit_keys: Vec<&'a str>,
    api_reachability: Capability<'a>,
    option_query_health: Capability<'a>,
    rate_limit_status: Capability<'a>,
    payload_acquisition: Capability<'a>,
    usage_budget: Option<UsageBudget<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    count_spend: Option<Vec<serde_json::Value>>,
    diagnostics: Vec<&'a Diagnostic>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Capability<'a> {
    status: Status,
    diagnostic_codes: Vec<&'a str>,
    message: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageBudget<'a> {
    credit_balance: Option<f64>,
    credit_allowance: Option<f64>,
    billing_period: Option<&'a BillingPeriod>,
    credit_unit: &'a str,
    readiness: Status,
    freshness: Freshness,
    observed_at: Option<&'a str>,
    lag_category: &'a str,
    diagnostic_code: Option<&'a str>,
    diagnostic: Option<&'a str>,
    estimated_calls: Option<u64>,
    estimated_scope: Option<&'a str>,
}

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Freshness {
    Fresh,
    Stale,
    Unavailable,
    NeverObserved,
}

#[derive(Debug, Eq, PartialEq)]
pub enum ProjectionError {
    InvalidProviderKey,
}

pub fn project(readiness: &Readiness) -> Result<Vec<ProviderReadiness<'_>>, ProjectionError> {
    let mut by_provider = BTreeMap::<&str, Vec<&Unit>>::new();
    for unit in &readiness.units {
        // Registered Catalog provider slugs have the same order under the incumbent
        // collation and byte comparison. Do not silently extend that to arbitrary names.
        if unit.provider_key.is_empty()
            || !unit
                .provider_key
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        {
            return Err(ProjectionError::InvalidProviderKey);
        }
        by_provider
            .entry(&unit.provider_key)
            .or_default()
            .push(unit);
    }

    let generated_at = timestamp_ms(&readiness.generated_at);
    Ok(by_provider
        .into_iter()
        .map(|(provider_key, units)| {
            let mut diagnostics = Vec::new();
            for diagnostic in units.iter().flat_map(|unit| &unit.diagnostics) {
                if diagnostic.source == DiagnosticSource::ProviderAdapter
                    && !diagnostics.contains(&diagnostic)
                {
                    diagnostics.push(diagnostic);
                }
            }
            let blocker = units
                .iter()
                .find(|unit| unit.credential_readiness == CredentialReadiness::Blocked);
            let required = units
                .iter()
                .find(|unit| unit.credential_requirement == CredentialRequirement::Required);
            let credential = blocker.or(required).unwrap_or(&units[0]);
            let status = if blocker.is_some()
                || units
                    .iter()
                    .any(|unit| unit.transport_readiness == TransportReadiness::Blocked)
            {
                Status::Blocked
            } else if diagnostics
                .iter()
                .any(|item| item.severity == Severity::Warning)
            {
                Status::Degraded
            } else {
                Status::Ready
            };
            ProviderReadiness {
                provider_key,
                adapter_key: provider_key,
                readiness: status,
                credential_readiness: credential.credential_readiness,
                credential_readiness_state: &credential.credential_readiness_state,
                credential_requirement: required
                    .map_or(CredentialRequirement::NotRequired, |unit| {
                        unit.credential_requirement
                    }),
                unit_keys: units.iter().map(|unit| unit.unit_key.as_str()).collect(),
                api_reachability: capability(
                    &diagnostics,
                    &["api", "reachability", "network", "http", "authentication"],
                ),
                option_query_health: capability(&diagnostics, &["option", "query"]),
                rate_limit_status: capability(
                    &diagnostics,
                    &["rate-limit", "cooldown", "throttle"],
                ),
                payload_acquisition: capability(
                    &diagnostics,
                    &["payload", "fetch", "acquisition", "fixture"],
                ),
                usage_budget: readiness
                    .provider_usage
                    .iter()
                    .find(|usage| usage.provider_key == provider_key)
                    .map(|usage| usage_budget(usage, generated_at)),
                count_spend: None,
                diagnostics,
            }
        })
        .collect())
}

fn capability<'a>(diagnostics: &[&'a Diagnostic], tokens: &[&str]) -> Capability<'a> {
    let matches: Vec<_> = diagnostics
        .iter()
        .filter(|item| {
            let text = format!("{} {}", item.code, item.message).to_lowercase();
            tokens.iter().any(|token| text.contains(token))
        })
        .copied()
        .collect();
    let (status, message) =
        if let Some(error) = matches.iter().find(|d| d.severity == Severity::Error) {
            (Status::Blocked, Some(error.message.as_str()))
        } else if let Some(warning) = matches.iter().find(|d| d.severity == Severity::Warning) {
            (Status::Degraded, Some(warning.message.as_str()))
        } else if let Some(info) = matches.last() {
            (Status::Ready, Some(info.message.as_str()))
        } else {
            (Status::Unknown, None)
        };
    Capability {
        status,
        message,
        diagnostic_codes: matches.iter().map(|item| item.code.as_str()).collect(),
    }
}

fn timestamp_ms(value: &str) -> Option<i128> {
    let value = OffsetDateTime::parse(value, &Rfc3339).ok()?;
    Some(value.unix_timestamp_nanos().div_euclid(1_000_000))
}

fn freshness(snapshot: &UsageSnapshot, generated_at: Option<i128>) -> Freshness {
    let Some(observed_at) = snapshot.observed_at.as_deref() else {
        return if snapshot.attempted_at.is_none() {
            Freshness::NeverObserved
        } else {
            Freshness::Unavailable
        };
    };
    let Some((now, observed)) = generated_at.zip(timestamp_ms(observed_at)) else {
        return Freshness::Unavailable;
    };
    let age_seconds = (now - observed) as f64 / 1_000.;
    if age_seconds < 0. {
        Freshness::Unavailable
    } else if age_seconds <= snapshot.fresh_within_seconds {
        Freshness::Fresh
    } else if age_seconds <= snapshot.unavailable_after_seconds {
        Freshness::Stale
    } else {
        Freshness::Unavailable
    }
}

fn usage_budget(snapshot: &UsageSnapshot, generated_at: Option<i128>) -> UsageBudget<'_> {
    let freshness = freshness(snapshot, generated_at);
    let displayable = matches!(freshness, Freshness::Fresh | Freshness::Stale);
    let readiness = if snapshot.credit_state == CreditState::Exhausted {
        Status::Blocked
    } else if freshness == Freshness::Stale {
        Status::Degraded
    } else if freshness != Freshness::Fresh
        || snapshot.credit_state == CreditState::Unknown
        || snapshot.total_credits.is_none()
    {
        Status::Unknown
    } else if snapshot.credit_state == CreditState::Low {
        Status::Degraded
    } else {
        Status::Ready
    };
    UsageBudget {
        credit_balance: snapshot.remaining_credits.filter(|_| displayable),
        credit_allowance: snapshot.total_credits.filter(|_| displayable),
        billing_period: snapshot.billing_period.as_ref().filter(|_| displayable),
        credit_unit: &snapshot.credit_unit,
        readiness,
        freshness,
        observed_at: snapshot.observed_at.as_deref(),
        lag_category: &snapshot.lag_category,
        diagnostic_code: snapshot.diagnostic_code.as_deref(),
        diagnostic: snapshot.diagnostic.as_deref(),
        estimated_calls: None,
        estimated_scope: None,
    }
}
