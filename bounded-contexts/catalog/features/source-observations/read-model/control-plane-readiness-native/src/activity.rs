//! Activity from Catalog-owned, actor-scoped job snapshots, not a job-store reader.

use std::{collections::HashMap, sync::LazyLock};

use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::{Readiness, job_failure_reason};

pub mod audit_lifecycle;
mod extension_diagnostics;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    audience: Option<String>,
    active_jobs: ActiveInput,
    recent_jobs: Option<Vec<Job>>,
    job_summary_template: String,
}

impl Activity {
    pub(crate) fn from_reads(
        daily: bool,
        recent: Vec<Job>,
        active: Vec<Job>,
        completeness: Completeness,
        job_summary_template: String,
    ) -> Self {
        Self {
            audience: daily.then(|| "daily".to_owned()),
            active_jobs: ActiveInput::Snapshot {
                items: active,
                completeness,
            },
            recent_jobs: Some(recent),
            job_summary_template,
        }
    }

    fn recent_jobs(&self) -> &[Job] {
        self.recent_jobs
            .as_deref()
            .unwrap_or_else(|| match &self.active_jobs {
                ActiveInput::Jobs(items) => items,
                ActiveInput::Snapshot { .. } => &[],
            })
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ActiveInput {
    Jobs(Vec<Job>),
    Snapshot {
        items: Vec<Job>,
        completeness: Completeness,
    },
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Completeness {
    Complete,
    Incomplete,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Job {
    job_id: String,
    sync_run_id: Option<String>,
    action: String,
    scope: Scope,
    profile_snapshot: Option<Profile>,
    reapply_profile_mode: Option<String>,
    status: String,
    operator_status: String,
    error_message: Option<String>,
    progress: Progress,
    result: Option<JobResult>,
    started_at: Option<String>,
    created_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scope {
    provider: Option<String>,
    ingestion_unit_key: Option<String>,
    language: Option<String>,
    product_line_id: Option<String>,
    series_id: Option<String>,
    set_id: Option<String>,
    product_id: Option<String>,
    set_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    provider_key: String,
    profile_key: String,
    profile_version: String,
    ingestion_unit_key: Option<String>,
    lifecycle: String,
    connector_kind: String,
    connector_source_version: Option<String>,
    source_mapping_fingerprint: String,
}

#[derive(Deserialize)]
struct Progress {
    phase: String,
    completed: u64,
    total: u64,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Totals {
    requested: u64,
    imported: u64,
    observed: u64,
    reapplied: u64,
    skipped: u64,
    failed: u64,
}

#[derive(Deserialize)]
struct JobResult {
    #[serde(flatten)]
    totals: Totals,
    outcomes: Vec<Outcome>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Outcome {
    status: String,
    reason: Option<String>,
    provider_usage_evidence: Option<Usage>,
    /// Read as the incumbent does: only its closed tokens reach the summary.
    extension_failure: Option<serde_json::Value>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    actual_request_count: Option<f64>,
    page_count: Option<f64>,
    cache_hit_count: Option<f64>,
    cache_miss_count: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection<'a> {
    unit_activity: UnitActivity<'a>,
    active_jobs: ActiveSnapshot<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UnitActivity<'a> {
    generated_at: &'a str,
    units: Vec<ActivityUnit<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ActivityUnit<'a> {
    unit_key: &'a str,
    recent_jobs: Vec<Summary<'a>>,
}

#[derive(Serialize)]
struct ActiveSnapshot<'a> {
    items: Vec<Summary<'a>>,
    completeness: Completeness,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary<'a> {
    job_id: &'a str,
    sync_run_id: Option<&'a str>,
    action: &'a str,
    operator_status: &'a str,
    phase: &'a str,
    completed: u64,
    total: u64,
    unit_key: Option<&'a str>,
    provider_key: &'a str,
    import_scope: Option<String>,
    profile_version: Option<&'a str>,
    profile_snapshot: Option<ProfilePointer<'a>>,
    reapply_profile_mode: Option<&'a str>,
    result: Option<ResultSummary>,
    started_at: Option<&'a str>,
    created_at: &'a str,
    summary: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProfilePointer<'a> {
    schema_version: &'static str,
    compatibility_policy: &'static str,
    provider_key: &'a str,
    profile_key: &'a str,
    profile_version: &'a str,
    lifecycle: &'a str,
    active: bool,
    connector_kind: &'a str,
    connector_source_version: Option<&'a str>,
    source_mapping_fingerprint: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResultSummary {
    #[serde(flatten)]
    totals: Totals,
    outcome_count: usize,
    redacted_failure_reasons: Vec<Box<RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    extension_diagnostics: Option<Vec<String>>,
    usage: Option<Usage>,
}

/// The assembler supplies its single response timestamp and the Catalog-owned
/// copy template. Job timestamps are the durable store's canonical ISO strings.
pub fn project<'a>(
    readiness: &'a Readiness,
    generated_at: &'a str,
    activity: &'a Activity,
) -> Result<Projection<'a>, serde_json::Error> {
    let mut units_by_provider = HashMap::<&str, usize>::new();
    for unit in &readiness.units {
        *units_by_provider.entry(&unit.provider_key).or_default() += 1;
    }
    let (active, completeness) = match &activity.active_jobs {
        ActiveInput::Jobs(items) => (
            items
                .iter()
                .filter(|job| matches!(job.status.as_str(), "queued" | "running"))
                .collect::<Vec<_>>(),
            Completeness::Complete,
        ),
        ActiveInput::Snapshot {
            items,
            completeness,
        } => (items.iter().collect(), *completeness),
    };
    let mut recent: Vec<&Job> = activity.recent_jobs().iter().collect();
    // Preserve source order when the incumbent's stable sort finds equal timestamps.
    recent.sort_by(|left, right| right.occurred_at().cmp(left.occurred_at()));
    let mut active = active;
    active.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    let mut activity_units = Vec::new();
    let limit = if activity.audience.as_deref() == Some("daily") {
        10
    } else {
        usize::MAX
    };
    for unit in &readiness.units {
        let recent_jobs = recent
            .iter()
            .filter(|job| {
                job.provider_key() == unit.provider_key
                    && job.unit_key().map_or_else(
                        || units_by_provider[unit.provider_key.as_str()] == 1,
                        |key| key == unit.unit_key,
                    )
            })
            .take(limit)
            .map(|job| job.summary(Some(&unit.unit_key), &activity.job_summary_template))
            .collect::<Result<_, _>>()?;
        activity_units.push(ActivityUnit {
            unit_key: &unit.unit_key,
            recent_jobs,
        });
    }
    let items = active
        .iter()
        .map(|job| {
            let unit_key = job.unit_key().or_else(|| {
                let provider_key = job.provider_key();
                if units_by_provider.get(provider_key) == Some(&1) {
                    readiness
                        .units
                        .iter()
                        .find(|u| u.provider_key == provider_key)
                        .map(|u| u.unit_key.as_str())
                } else {
                    None
                }
            });
            job.summary(unit_key, &activity.job_summary_template)
        })
        .collect::<Result<_, _>>()?;
    Ok(Projection {
        unit_activity: UnitActivity {
            generated_at,
            units: activity_units,
        },
        active_jobs: ActiveSnapshot {
            items,
            completeness,
        },
    })
}

impl Job {
    fn occurred_at(&self) -> &str {
        self.started_at.as_deref().unwrap_or(&self.created_at)
    }

    fn provider_key(&self) -> &str {
        self.profile_snapshot
            .as_ref()
            .map(|profile| profile.provider_key.as_str())
            .or(self.scope.provider.as_deref())
            .unwrap_or("unknown")
    }

    fn unit_key(&self) -> Option<&str> {
        self.profile_snapshot
            .as_ref()
            .and_then(|profile| profile.ingestion_unit_key.as_deref())
            .or(self.scope.ingestion_unit_key.as_deref())
            .filter(|key| !key.is_empty())
    }

    fn summary<'a>(
        &'a self,
        unit_key: Option<&'a str>,
        template: &str,
    ) -> Result<Summary<'a>, serde_json::Error> {
        let progress = &self.progress;
        Ok(Summary {
            job_id: &self.job_id,
            sync_run_id: self.sync_run_id.as_deref(),
            action: &self.action,
            operator_status: &self.operator_status,
            phase: &progress.phase,
            completed: progress.completed,
            total: progress.total,
            unit_key: self.unit_key().or(unit_key),
            provider_key: self.provider_key(),
            import_scope: self.scope.label(),
            profile_version: self
                .profile_snapshot
                .as_ref()
                .map(|profile| profile.profile_version.as_str()),
            profile_snapshot: self.profile_snapshot.as_ref().map(ProfilePointer::from),
            reapply_profile_mode: self.reapply_profile_mode.as_deref(),
            result: self.result.as_ref().map(JobResult::summary).transpose()?,
            started_at: self.started_at.as_deref(),
            created_at: &self.created_at,
            summary: render_job_summary(template, self),
        })
    }
}

impl Scope {
    fn label(&self) -> Option<String> {
        let terminal = self
            .set_id
            .as_deref()
            .or(self.product_id.as_deref())
            .or(self.set_name.as_deref());
        let value = [
            self.language.as_deref(),
            self.product_line_id.as_deref(),
            self.series_id.as_deref(),
            terminal,
        ]
        .into_iter()
        .flatten()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(":");
        (!value.is_empty()).then_some(value)
    }
}

impl<'a> From<&'a Profile> for ProfilePointer<'a> {
    fn from(profile: &'a Profile) -> Self {
        Self {
            schema_version: "catalog-provider-profile-version-v1",
            compatibility_policy: "provider-profile-version",
            provider_key: &profile.provider_key,
            profile_key: &profile.profile_key,
            profile_version: &profile.profile_version,
            lifecycle: &profile.lifecycle,
            active: profile.lifecycle == "active",
            connector_kind: &profile.connector_kind,
            connector_source_version: profile.connector_source_version.as_deref(),
            source_mapping_fingerprint: &profile.source_mapping_fingerprint,
        }
    }
}

static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\{([A-Za-z0-9_.-]+)\}").expect("fixed localization placeholder syntax")
});

fn render_job_summary(template: &str, job: &Job) -> String {
    let completed = job.progress.completed.to_string();
    let total = job.progress.total.to_string();
    render_template(
        template,
        &[
            ("action", &job.action),
            ("jobId", &job.job_id),
            ("operatorStatus", &job.operator_status),
            ("completed", &completed),
            ("total", &total),
        ],
    )
}

fn render_template(template: &str, values: &[(&str, &str)]) -> String {
    TOKEN
        .replace_all(template, |captures: &Captures<'_>| {
            values
                .iter()
                .find(|(key, _)| *key == &captures[1])
                .map_or_else(|| captures[0].to_owned(), |(_, value)| (*value).to_owned())
        })
        .into_owned()
}

impl JobResult {
    fn summary(&self) -> Result<ResultSummary, serde_json::Error> {
        let mut reasons: Vec<Box<RawValue>> = Vec::new();
        for outcome in &self.outcomes {
            if outcome.status == "failed"
                && let Some(reason) = outcome.reason.as_deref()
                && let Some(redacted) = job_failure_reason::redact(reason)?
                && !reasons.iter().any(|reason| reason.get() == redacted.get())
            {
                reasons.push(redacted);
                if reasons.len() == 3 {
                    break;
                }
            }
        }
        let usage = self
            .outcomes
            .iter()
            .any(|outcome| outcome.provider_usage_evidence.is_some())
            .then(|| Usage {
                actual_request_count: self.sum(|usage| usage.actual_request_count),
                page_count: self.sum(|usage| usage.page_count),
                cache_hit_count: self.sum(|usage| usage.cache_hit_count),
                cache_miss_count: self.sum(|usage| usage.cache_miss_count),
            });
        let extension_diagnostics = extension_diagnostics::lines(
            self.outcomes
                .iter()
                .map(|outcome| (outcome.status.as_str(), outcome.extension_failure.as_ref())),
        )?;
        Ok(ResultSummary {
            totals: self.totals,
            outcome_count: self.outcomes.len(),
            redacted_failure_reasons: reasons,
            extension_diagnostics,
            usage,
        })
    }

    fn sum(&self, count: impl Fn(Usage) -> Option<f64>) -> Option<f64> {
        self.outcomes.iter().try_fold(0., |total, outcome| {
            Some(total + outcome.provider_usage_evidence.and_then(&count)?)
        })
    }
}
