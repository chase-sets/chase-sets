//! The overview's snapshot-derived timeline, not the append-only audit feed.

use serde::{Deserialize, Serialize};

use super::{Activity, Job, Readiness, render_job_summary, render_template};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLifecycle {
    profiles: Vec<ProfileReview>,
    profile_audit_templates: ProfileTemplates,
}

impl AuditLifecycle {
    pub(crate) fn from_reads(
        profiles: Vec<ProfileReview>,
        profile_audit_templates: ProfileTemplates,
    ) -> Self {
        Self {
            profiles,
            profile_audit_templates,
        }
    }
}

#[derive(Deserialize)]
pub struct ProfileTemplates {
    pub created: String,
    pub edited: String,
    pub lifecycle: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileReview {
    provider_key: String,
    ingestion_unit_key: String,
    profile_version: String,
    display_name: String,
    lifecycle: String,
    authoring_audit: Option<AuthoringAudit>,
    validation: Validation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthoringAudit {
    created_at: Option<String>,
    created_by_user_id: Option<String>,
    updated_at: Option<String>,
    updated_by_user_id: Option<String>,
}

#[derive(Deserialize)]
struct Validation {
    diagnostics: Vec<Diagnostic>,
}

#[derive(Deserialize)]
struct Diagnostic {
    code: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection<'a> {
    generated_at: &'a str,
    projection_status: &'static str,
    status_message: &'static str,
    entries: Vec<Entry<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry<'a> {
    event_id: String,
    occurred_at: &'a str,
    event_name: &'static str,
    category: &'static str,
    provider_key: &'a str,
    unit_key: Option<&'a str>,
    profile_version: Option<&'a str>,
    actor_user_id: Option<&'a str>,
    related_job_id: Option<&'a str>,
    summary: String,
    diagnostic_codes: Vec<&'a str>,
}

pub fn project<'a>(
    readiness: &'a Readiness,
    generated_at: &'a str,
    activity: &'a Activity,
    audit: &'a AuditLifecycle,
) -> Projection<'a> {
    if activity.audience.as_deref() == Some("daily") {
        return Projection {
            generated_at,
            projection_status: "unavailable",
            status_message: "Lifecycle audit evidence is not assembled for the daily import surface; open the governance or release surface for the full lifecycle timeline.",
            entries: Vec::new(),
        };
    }

    let mut entries = Vec::new();
    for profile in &audit.profiles {
        profile.append_entries(
            &mut entries,
            readiness,
            generated_at,
            &audit.profile_audit_templates,
        );
    }
    entries.extend(
        activity
            .recent_jobs()
            .iter()
            .map(|job| job_entry(job, readiness, &activity.job_summary_template)),
    );
    // Canonical ISO timestamps compare lexically. Stable sort keeps profile
    // creation/edit/lifecycle precedence and recent source order on equal dates.
    entries.sort_by(|left, right| right.occurred_at.cmp(left.occurred_at));
    Projection {
        generated_at,
        projection_status: "partial",
        status_message: "Lifecycle audit is assembled from current profile and active job metadata until the append-only audit projection is available.",
        entries,
    }
}

impl ProfileReview {
    fn append_entries<'a>(
        &'a self,
        entries: &mut Vec<Entry<'a>>,
        readiness: &'a Readiness,
        generated_at: &'a str,
        templates: &ProfileTemplates,
    ) {
        let created_at = self
            .authoring_audit
            .as_ref()
            .and_then(|audit| audit.created_at.as_deref());
        let updated_at = self
            .authoring_audit
            .as_ref()
            .and_then(|audit| audit.updated_at.as_deref());
        let creator = self
            .authoring_audit
            .as_ref()
            .and_then(|audit| audit.created_by_user_id.as_deref());
        let editor = self
            .authoring_audit
            .as_ref()
            .and_then(|audit| audit.updated_by_user_id.as_deref());
        let unit_key = matching_unit(
            readiness,
            &self.provider_key,
            Some(self.ingestion_unit_key.as_str()).filter(|key| !key.is_empty()),
        );
        let mut append = |prefix: &str,
                          occurred_at: &'a str,
                          event_name,
                          category,
                          actor_user_id,
                          template: &str| {
            entries.push(Entry {
                event_id: format!("{prefix}:{}:{}", self.provider_key, self.profile_version),
                occurred_at,
                event_name,
                category,
                provider_key: &self.provider_key,
                unit_key,
                profile_version: Some(&self.profile_version),
                actor_user_id,
                related_job_id: None,
                summary: render_template(
                    template,
                    &[
                        ("displayName", &self.display_name),
                        ("profileVersion", &self.profile_version),
                        ("lifecycle", &self.lifecycle),
                    ],
                ),
                diagnostic_codes: self
                    .validation
                    .diagnostics
                    .iter()
                    .map(|value| value.code.as_str())
                    .collect(),
            });
        };
        if let Some(created_at) = created_at.filter(|value| !value.is_empty()) {
            append(
                "profile-created",
                created_at,
                "profile-created",
                "profile",
                creator,
                &templates.created,
            );
        }
        if let Some(updated_at) = updated_at.filter(|value| !value.is_empty()) {
            append(
                "profile-edited",
                updated_at,
                "profile-section-edited",
                "profile-section",
                editor,
                &templates.edited,
            );
        }
        let event = match self.lifecycle.as_str() {
            "active" => "profile-activated",
            "deprecated" => "profile-deprecated",
            "retired" => "profile-retired",
            _ => return,
        };
        append(
            event,
            updated_at.or(created_at).unwrap_or(generated_at),
            event,
            "activation",
            editor.or(creator),
            &templates.lifecycle,
        );
    }
}

fn job_entry<'a>(job: &'a Job, readiness: &'a Readiness, template: &str) -> Entry<'a> {
    let (event_name, category) = if job.action == "import" {
        ("import-job-started", "import-job")
    } else {
        ("reapply-run-executed", "reapply")
    };
    Entry {
        event_id: format!("job:{}", job.job_id),
        occurred_at: job.occurred_at(),
        event_name,
        category,
        provider_key: job.provider_key(),
        unit_key: matching_unit(readiness, job.provider_key(), job.unit_key()),
        profile_version: job
            .profile_snapshot
            .as_ref()
            .map(|profile| profile.profile_version.as_str()),
        actor_user_id: None,
        related_job_id: Some(&job.job_id),
        summary: render_job_summary(template, job),
        diagnostic_codes: job
            .error_message
            .as_ref()
            .filter(|value| !value.is_empty())
            .map_or_else(Vec::new, |_| vec!["job-error"]),
    }
}

fn matching_unit<'a>(
    readiness: &'a Readiness,
    provider_key: &str,
    preferred: Option<&str>,
) -> Option<&'a str> {
    let mut units = readiness
        .units
        .iter()
        .filter(|unit| unit.provider_key == provider_key);
    if let Some(key) = preferred {
        units
            .find(|unit| unit.unit_key == key)
            .map(|unit| unit.unit_key.as_str())
    } else {
        let first = units.next()?;
        units.next().is_none().then_some(first.unit_key.as_str())
    }
}
