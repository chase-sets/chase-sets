//! Assemble one Catalog integration readiness row from redacted owner evidence.
//! No provider calls, rollout admission decisions, or credential material belong here.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::{CredentialReadiness, CredentialRequirement, Diagnostic, DiagnosticSource, Severity};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnitEvidence {
    pub descriptor: Descriptor,
    pub transport_diagnostics: Vec<TransportDiagnostic>,
    pub credential_readiness: Vec<CredentialObservation>,
    pub dry_run: Option<DryRun>,
    // Keep the original decision order: transport, option queries, then import.
    pub transport: TransportRolloutDecision,
    pub option_query_controls: Vec<Control>,
    pub import_controls: Vec<Control>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Descriptor {
    pub unit_key: String,
    pub provider_key: String,
    pub display_name: String,
    pub product_domain: String,
    pub product_form: String,
    pub ingestion_purpose: Option<String>,
    #[serde(default)]
    pub profile_version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransportDiagnostic {
    pub code: String,
    pub severity: Severity,
    pub message: String,
    pub unit_key: Option<String>,
    pub retry_after_seconds: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CredentialObservation {
    pub unit_key: Option<String>,
    pub requirement: CredentialRequirement,
    pub state: CredentialState,
    pub import_blocking: bool,
    pub diagnostic_code: Option<String>,
    pub message: String,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialState {
    NotRequired,
    Configured,
    Missing,
    Invalid,
    Expired,
    Revoked,
    Unknown,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DryRun {
    pub diagnostics: Vec<ProofDiagnostic>,
    pub observations: Vec<ObservationEvidence>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProofDiagnostic {
    pub code: String,
    pub severity: Severity,
    pub diagnostic_text: String,
    pub unit_key: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservationEvidence {
    pub external_key: String,
    pub source_url: Option<String>,
    pub source_hash: Option<String>,
    pub normalized_facts: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransportRolloutDecision {
    pub allowed: bool,
    pub controls: Vec<Control>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Control {
    pub control_id: String,
    pub severity: Severity,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessUnit {
    #[serde(flatten)]
    descriptor: Descriptor,
    semantic_readiness: Verdict,
    credential_readiness: CredentialReadiness,
    credential_readiness_state: CredentialState,
    credential_requirement: CredentialRequirement,
    credential_diagnostic_code: Option<String>,
    transport_readiness: Verdict,
    fixture_validation_status: Verdict,
    dry_run_status: DryRunStatus,
    observation_facts: usize,
    diagnostic_counts: DiagnosticCounts,
    diagnostics: Vec<Diagnostic>,
    latest_diagnostic_text: Option<String>,
    dry_run_evidence: Vec<ObservationEvidence>,
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
enum Verdict {
    Ready,
    Blocked,
}

impl Verdict {
    fn from_ready(ready: bool) -> Self {
        if ready { Self::Ready } else { Self::Blocked }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
enum DryRunStatus {
    Completed,
    Blocked,
}

#[derive(Default, Serialize)]
struct DiagnosticCounts {
    info: usize,
    warning: usize,
    error: usize,
}

pub fn project_unit(input: UnitEvidence) -> ReadinessUnit {
    let UnitEvidence {
        descriptor,
        transport_diagnostics,
        credential_readiness,
        dry_run,
        transport,
        option_query_controls,
        import_controls,
    } = input;
    let unit_key = descriptor.unit_key.as_str();
    let attributed = credential_readiness
        .iter()
        .any(|observation| observation.unit_key.as_deref() == Some(unit_key));
    let credentials: Vec<_> = credential_readiness
        .iter()
        .filter(|observation| {
            if attributed {
                observation.unit_key.as_deref() == Some(unit_key)
            } else {
                observation.unit_key.as_deref().is_none_or(str::is_empty)
            }
        })
        .collect();
    let (credential_readiness, credential_state, credential_requirement, credential_code) =
        summarize_credentials(&credentials);

    let mut diagnostics: Vec<_> = transport_diagnostics
        .into_iter()
        .filter(|diagnostic| {
            diagnostic
                .unit_key
                .as_deref()
                .is_none_or(|key| key.is_empty() || key == unit_key)
        })
        .map(|diagnostic| Diagnostic {
            code: diagnostic.code,
            severity: diagnostic.severity,
            message: diagnostic.message,
            unit_key: diagnostic.unit_key,
            retry_after_seconds: diagnostic.retry_after_seconds,
            source: DiagnosticSource::ProviderAdapter,
        })
        .collect();
    diagnostics.extend(credentials.into_iter().filter_map(|observation| {
        let code = observation
            .diagnostic_code
            .as_ref()
            .filter(|code| !code.is_empty())?;
        Some(Diagnostic {
            code: code.clone(),
            severity: if observation.import_blocking {
                Severity::Error
            } else {
                Severity::Info
            },
            message: observation.message.clone(),
            unit_key: observation.unit_key.clone().filter(|key| !key.is_empty()),
            retry_after_seconds: None,
            source: DiagnosticSource::ProviderAdapter,
        })
    }));
    let transport_ready =
        transport.allowed && !diagnostics.iter().any(|d| d.severity == Severity::Error);

    let mut dry_run_completed = false;
    let dry_run_evidence = if let Some(proof) = dry_run {
        dry_run_completed = !proof
            .diagnostics
            .iter()
            .any(|d| d.severity == Severity::Error);
        diagnostics.extend(proof.diagnostics.into_iter().map(|diagnostic| Diagnostic {
            code: diagnostic.code,
            severity: diagnostic.severity,
            message: diagnostic.diagnostic_text,
            unit_key: diagnostic.unit_key,
            retry_after_seconds: None,
            source: DiagnosticSource::Catalog,
        }));
        proof.observations
    } else {
        Vec::new()
    };

    let mut controls = Vec::<Control>::new();
    for control in transport
        .controls
        .into_iter()
        .chain(option_query_controls)
        .chain(import_controls)
    {
        if let Some(first) = controls
            .iter_mut()
            .find(|existing| existing.control_id == control.control_id)
        {
            // JS Map replaces the value without moving the first insertion.
            *first = control;
        } else {
            controls.push(control);
        }
    }
    diagnostics.extend(controls.into_iter().map(|control| Diagnostic {
        code: "catalog-integration-rollout-control-denied".into(),
        severity: if control.severity == Severity::Error {
            Severity::Error
        } else {
            Severity::Warning
        },
        message: control.message,
        unit_key: Some(unit_key.to_owned()),
        retry_after_seconds: None,
        source: DiagnosticSource::Catalog,
    }));

    let mut diagnostic_counts = DiagnosticCounts::default();
    for diagnostic in &diagnostics {
        match diagnostic.severity {
            Severity::Info => diagnostic_counts.info += 1,
            Severity::Warning => diagnostic_counts.warning += 1,
            Severity::Error => diagnostic_counts.error += 1,
        }
    }
    let observation_facts = dry_run_evidence.len();
    ReadinessUnit {
        descriptor,
        semantic_readiness: Verdict::from_ready(dry_run_completed && observation_facts > 0),
        credential_readiness,
        credential_readiness_state: credential_state,
        credential_requirement,
        credential_diagnostic_code: credential_code,
        transport_readiness: Verdict::from_ready(transport_ready),
        fixture_validation_status: Verdict::from_ready(observation_facts > 0),
        dry_run_status: if dry_run_completed {
            DryRunStatus::Completed
        } else {
            DryRunStatus::Blocked
        },
        observation_facts,
        diagnostic_counts,
        latest_diagnostic_text: diagnostics.last().map(|d| d.message.clone()),
        diagnostics,
        dry_run_evidence,
    }
}

fn summarize_credentials(
    credentials: &[&CredentialObservation],
) -> (
    CredentialReadiness,
    CredentialState,
    CredentialRequirement,
    Option<String>,
) {
    let summary = |readiness, observation: &CredentialObservation| {
        (
            readiness,
            observation.state,
            observation.requirement,
            observation.diagnostic_code.clone(),
        )
    };
    if credentials.is_empty() {
        return (
            CredentialReadiness::Blocked,
            CredentialState::Unknown,
            CredentialRequirement::Required,
            Some("adapter-authentication-failed".into()),
        );
    }
    if let Some(blocker) = credentials
        .iter()
        .find(|observation| observation.import_blocking)
    {
        return summary(CredentialReadiness::Blocked, blocker);
    }
    if let Some(required) = credentials
        .iter()
        .find(|observation| observation.requirement == CredentialRequirement::Required)
    {
        return summary(CredentialReadiness::Ready, required);
    }
    if let Some(not_required) = credentials
        .iter()
        .find(|observation| observation.state == CredentialState::NotRequired)
    {
        return summary(CredentialReadiness::NotRequired, not_required);
    }
    (
        CredentialReadiness::NotRequired,
        CredentialState::Unknown,
        CredentialRequirement::NotRequired,
        None,
    )
}
