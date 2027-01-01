//! The timeline of what was done, and the evidence it links to (`primary-workbench-audit-evidence.ts`,
//! `primary-workbench-audit-selection.ts`), of a page that lists no observations, candidates or
//! aliases.

use serde_json::{Value, json};
use url::Url;

use crate::{
    context::{self, Context, Params},
    evidence::{Reference, encoded},
    support::{Names, list, plain, text, texts},
    truthy,
};

const NEVER: &str = "1970-01-01T00:00:00.000Z";
const SETTINGS: &str = "/catalog/integrations/settings";
const SCOPES: &str = "/catalog/scopes";
const PROVIDERS: &str = "/catalog/providers";
const BASE: &str = "/catalog/integrations";
/// Rows of the timeline, all together.
const LISTED_AT_MOST: usize = 50;

/// What the timeline is made from.
pub(crate) struct Sources<'a> {
    pub url: &'a Url,
    pub overview: &'a Value,
    pub profiles: &'a [Value],
    /// Every job of the provider the address names, whatever its unit.
    pub jobs: &'a [Value],
    /// `dryRunEvidence`, as it is told.
    pub dry_runs: &'a [Value],
    pub promotion: &'a Value,
    /// The entries that count as signs of a conflict.
    pub events: &'a [&'a Value],
    pub triage: &'a Value,
    pub generated_at: &'a str,
}

/// One row of the timeline, with the one piece of evidence it names.
#[derive(Clone, Debug, Default)]
struct Row<'a> {
    id: String,
    at: &'a str,
    name: &'a str,
    category: &'a str,
    actor: String,
    kind: &'static str,
    target: &'a str,
    provider: Option<&'a str>,
    unit: Option<&'a str>,
    version: Option<&'a str>,
    job: Option<&'a str>,
    observation: Option<&'a str>,
    summary: String,
    codes: Value,
    link: Link,
}

#[derive(Clone, Debug, Default)]
struct Link {
    key: String,
    kind: &'static str,
    label: String,
    summary: String,
}

/// What an address asks to see, and whether there is such a thing here.
struct Asked<'a> {
    context: &'a Context,
    reference: Option<Reference>,
    is_resolved: bool,
    jobs: Names,
}

impl<'a> Asked<'a> {
    /// `resolveCatalogAuditSelection`
    fn of(of: &Sources<'_>, context: &'a Context, is_scope_page: bool) -> Self {
        let reference = truthy(&context.evidence_ref).and_then(Reference::parse);
        let provider = truthy(&context.provider_key);
        let scope = truthy(&context.scope_record_id);
        let is_candidate = reference.as_ref().is_some_and(|of| of.kind == "candidate");
        let has_import_scope = truthy(&context.import_scope).is_some();
        let jobs: Names = of
            .jobs
            .iter()
            .filter(|job| provider.is_none_or(|key| text(job, "providerKey") == Some(key)))
            .filter(|job| {
                !is_candidate
                    && (scope.is_none()
                        || has_import_scope && job["scopeMatchesRoute"] == Value::Bool(true))
            })
            .filter_map(|job| text(job, "jobId"))
            .collect();
        let is_resolved = reference.as_ref().is_some_and(|reference| {
            let id = reference.id.as_str();
            let is_named = |row: &Value| text(row, "providerKey") == Some(id);
            match reference.kind.as_str() {
                "provider" => {
                    let mut told = list(&of.overview["providerReadiness"], "providers").iter();
                    provider.is_none_or(|key| key == id)
                        && (of.profiles.iter().any(is_named) || told.any(is_named))
                        && scope.is_none()
                }
                "provider-profile" => {
                    let own = reference.provider_key.as_deref();
                    provider.is_none_or(|key| own == Some(key))
                        && of.profiles.iter().any(|profile| {
                            text(profile, "providerKey") == own
                                && text(profile, "profileVersion") == Some(id)
                        })
                        && scope.is_none()
                }
                "scope" => is_scope_page && context.scope_record_id.as_deref() == Some(id),
                "import-job" => jobs.has(id),
                "control-plane" => id == "settings" && context.section == "governance-controls",
                _ => false,
            }
        });
        Self {
            context,
            reference,
            is_resolved,
            jobs,
        }
    }

    /// Whether a row is of a job this page selects. It selects nothing else a row can be of.
    fn is_associated(&self, row: &Row<'_>) -> bool {
        row.job.is_some_and(|job| self.jobs.has(job))
            || row.kind == "import-job" && self.jobs.has(row.target)
    }

    fn shows(&self, row: &Row<'_>) -> bool {
        let is_asked = truthy(&self.context.evidence_ref).is_some();
        if is_asked && !self.is_resolved {
            return false;
        }
        if truthy(&self.context.provider_key).is_some_and(|key| row.provider != Some(key)) {
            return false;
        }
        let Some(reference) = &self.reference else {
            return truthy(&self.context.scope_record_id).is_none() || self.is_associated(row);
        };
        let id = reference.id.as_str();
        match reference.kind.as_str() {
            "provider" => row.provider == Some(id),
            "provider-profile" => {
                row.provider == reference.provider_key.as_deref()
                    && row.kind == "provider-profile"
                    && (row.version == Some(id) || row.target == id)
            }
            "scope" => self.is_associated(row),
            "control-plane" => true,
            "import-job" => row.job == Some(id) || row.kind == "import-job" && row.target == id,
            _ => false,
        }
    }

    fn told(&self) -> Value {
        let is_asked = truthy(&self.context.evidence_ref).is_some();
        json!({
            "reference": self.context.evidence_ref,
            "state": match (is_asked, self.is_resolved) {
                (false, _) => "not-requested",
                (true, true) => "resolved",
                (true, false) => "no-associated-evidence",
            },
            "deepLinkOpen": is_asked && self.is_resolved,
        })
    }
}

/// `auditEvidenceFor`. The context is what the address says by itself.
pub(crate) fn told(of: &Sources<'_>, context: &Context) -> Value {
    let owner = owner(of.url, context);
    let is_scope_page = context.scope_record_id.is_some()
        && context::named_in(owner.path(), "/catalog/scopes/") == context.scope_record_id;
    let asked = Asked::of(of, context, is_scope_page);
    let projection = &of.overview["auditLifecycle"];
    let status = text(projection, "projectionStatus");
    let is_missing = projection.is_null() || status == Some("unavailable");
    let is_partial = status == Some("partial");
    let shown = |row: &Row<'_>| asked.shows(row);
    let entries = list(projection, "entries").iter().filter_map(entry);
    let jobs = of.jobs.iter().map(job).filter(shown).take(12);
    let dry_runs = of
        .dry_runs
        .iter()
        .filter(|run| {
            ["profileVersion", "providerKey"]
                .iter()
                .all(|name| !plain(run, name).is_empty())
        })
        .map(|run| dry_run(run, context))
        .filter(shown)
        .take(8);
    let conflicts = of.events.iter().map(|event| conflict(event));
    let rows = entries
        .chain(jobs)
        .chain(dry_runs)
        .chain(promotion(of.promotion, context))
        .chain(conflicts)
        .filter(shown);
    let mut known = std::collections::HashSet::new();
    let mut rows: Vec<Row<'_>> = rows.filter(|row| known.insert(row.id.clone())).collect();
    rows.sort_by(|left, right| context::compare(right.at, left.at));
    rows.truncate(LISTED_AT_MOST);
    let mut links = Vec::new();
    let mut keys = std::collections::HashSet::new();
    let timeline: Vec<Value> = rows
        .iter()
        .map(|row| {
            let link = link(row, &href(row, &asked, &owner));
            if keys.insert(row.link.key.clone()) {
                links.push(link.clone());
            }
            row.told(&link)
        })
        .collect();
    let of_health = list(of.triage, "readModels").iter();
    let of_health = of_health
        .filter(|model| matches!(text(model, "freshness"), Some("partial" | "stale")))
        .count();
    let mut back = Params::of(owner.query());
    back.delete("evidenceRef");
    let unavailable = "Audit evidence timeline projection is unavailable.";
    json!({
        "selection": asked.told(),
        "status": if is_missing {
            "unavailable"
        } else if is_partial {
            "partial"
        } else {
            "ready"
        },
        "freshness": if is_missing { "unavailable" } else { "partial" },
        "generatedAt": of.generated_at,
        "returnToPrimaryHref": with_query(owner.path(), &back.query()),
        "summary": {
            "timelineEvents": timeline.len(),
            "redactedEvidenceLinks": links.len(),
            "partialProjectionCount": usize::from(is_partial) + of_health,
        },
        "filters": filters(context, &rows),
        "projectionState": {
            "queryKey": "audit-evidence-timeline",
            "freshness": if is_missing { "unavailable" } else { "partial" },
            "generatedAt": projection["generatedAt"],
            "statusMessage": text(projection, "statusMessage").unwrap_or(unavailable),
            "missingProjection": is_missing,
            "partialProjection": is_partial,
        },
        "redactionPolicy": {
            "sourcePayloadAccess": "not-required",
            "profileSnapshotAccess": "not-required",
            "unsafeEvidenceBlocked": false,
            "governedDataClasses": ["provider payload", "operator identity", "external source URLs"],
            "forbiddenEvidenceRequests": [
                "source payload body download",
                "provider profile snapshot document",
                "compatibility fallback export",
                "operator identity expansion",
            ],
            "summary": "Normal review uses redacted summaries and links; source payload bodies and profile snapshots are not required.",
        },
        "timeline": timeline,
        "evidenceLinks": links,
    })
}

fn with_query(path: &str, query: &str) -> String {
    if query.is_empty() {
        path.to_owned()
    } else {
        format!("{path}?{query}")
    }
}

/// The page the evidence belongs to: a scope's, else the one that asks, else the provider's.
fn owner(url: &Url, context: &Context) -> Url {
    let mut owner = url.clone();
    owner.set_fragment(None);
    if let Some(id) = truthy(&context.scope_record_id) {
        owner.set_path(&format!("{SCOPES}/{}", encoded(id)));
    }
    if !is_safe(owner.path()) {
        let own = provider_path(truthy(&context.provider_key));
        owner.set_path(own.as_deref().unwrap_or(BASE));
    }
    owner
}

fn provider_path(key: Option<&str>) -> Option<String> {
    key.map(|key| format!("{PROVIDERS}/{}", encoded(key)))
}

/// Whether a path is `base` with one part after it.
fn is_part_of(path: &str, base: &str) -> bool {
    let part = path
        .strip_prefix(base)
        .and_then(|rest| rest.strip_prefix('/'));
    part.is_some_and(|part| !part.is_empty() && !part.contains('/'))
}

/// `isSafePrimaryWorkbenchReturnPath`, of a path by itself.
fn is_safe(path: &str) -> bool {
    matches!(
        path,
        "/catalog/integrations"
            | "/catalog/integrations/governance"
            | "/catalog/integrations/health"
            | PROVIDERS
            | SCOPES
            | SETTINGS
    ) || path
        .strip_prefix(PROVIDERS)
        .is_some_and(|rest| rest.len() > 1 && rest.starts_with('/'))
        || is_part_of(path, SCOPES)
}
/// Where a row's evidence is shown.
fn href(row: &Row<'_>, asked: &Asked<'_>, owner: &Url) -> String {
    let reference = asked.reference.clone().unwrap_or_else(|| {
        let of_provider = row.provider.filter(|key| !key.is_empty());
        let of_profile = of_provider.filter(|_| row.kind == "provider-profile");
        let id = if of_profile.is_some() {
            row.version.unwrap_or(row.target)
        } else if row.kind == "control-plane" {
            "settings"
        } else {
            row.target
        };
        Reference {
            kind: row.kind.to_owned(),
            id: id.to_owned(),
            provider_key: of_profile.map(str::to_owned),
        }
    });
    let mut place = owner.clone();
    let mut params = Params::of(owner.query());
    let own = truthy(&asked.context.provider_key);
    let of_profile = truthy(&reference.provider_key)
        .filter(|_| reference.kind == "provider-profile")
        .and_then(|key| provider_path(Some(key)));
    if reference.kind == "control-plane" {
        place.set_path(SETTINGS);
    } else if let Some(path) = of_profile {
        place.set_path(&path);
        params.set("profileVersion", &reference.id);
    } else if !matches!(place.path(), SCOPES | SETTINGS)
        && !is_part_of(place.path(), SCOPES)
        && !is_part_of(place.path(), PROVIDERS)
    {
        let key = row.provider.or(own).filter(|key| !key.is_empty());
        place.set_path(provider_path(key).as_deref().unwrap_or(SCOPES));
    }
    if let Some(key) = own {
        params.set("providerKey", key);
    }
    params.sort();
    params.set("evidenceRef", &reference.told());
    with_query(place.path(), &params.query())
}

/// `auditEvidenceLink`
fn link(row: &Row<'_>, href: &str) -> Value {
    json!({
        "key": row.link.key,
        "label": row.link.label,
        "href": href,
        "kind": row.link.kind,
        "summary": row.link.summary,
        "redactionState": "redacted",
        "sourcePayloadAccess": "not-required",
        "profileSnapshotAccess": "not-required",
    })
}

impl Row<'_> {
    fn told(&self, link: &Value) -> Value {
        json!({
            "eventId": self.id,
            "occurredAt": self.at,
            "eventName": self.name,
            "category": self.category,
            "actorLabel": self.actor,
            "targetType": self.kind,
            "targetId": self.target,
            "providerKey": self.provider,
            "unitKey": self.unit,
            "profileVersion": self.version,
            "jobId": self.job,
            "observationId": self.observation,
            "catalogItemId": null,
            "summary": self.summary,
            "diagnosticCodes": self.codes,
            "redactionState": "redacted",
            "evidenceLinks": [link],
        })
    }
}

/// `auditProjectionRowsFor`
fn entry(entry: &Value) -> Option<Row<'_>> {
    let of = |name: &str| text(entry, name);
    let told = |name: &str| of(name).unwrap_or_default();
    let category = told("category");
    let kind = match category {
        "profile" | "profile-section" | "activation" | "dry-run" | "fixture-validation" => {
            "provider-profile"
        }
        "import-job" | "reapply" => "import-job",
        "source-observation" => "source-observation",
        "promotion" => "catalog-item",
        _ => "control-plane",
    };
    let target = if kind == "import-job" {
        of("relatedJobId")
    } else {
        of("profileVersion")
    };
    let actor = of("actorUserId").filter(|actor| !actor.is_empty());
    Some(Row {
        id: told("eventId").to_owned(),
        at: told("occurredAt"),
        name: told("eventName"),
        category,
        actor: actor.map_or_else(|| "system".to_owned(), |actor| format!("operator:{actor}")),
        kind,
        target: target.filter(|target| !target.is_empty())?,
        provider: of("providerKey"),
        unit: of("unitKey"),
        version: of("profileVersion"),
        job: of("relatedJobId"),
        observation: None,
        summary: told("summary").to_owned(),
        codes: entry["diagnosticCodes"].clone(),
        link: Link {
            key: format!("audit:{}", told("eventId")),
            kind: "audit-event",
            label: told("eventName").to_owned(),
            summary: told("summary").to_owned(),
        },
    })
}

/// `auditJobRowsFor`
fn job(job: &Value) -> Row<'_> {
    let of = |name: &str| text(job, name);
    let told = |name: &str| of(name).unwrap_or_default();
    let is_import = of("action") == Some("scope.import");
    let name = match of("state") {
        _ if !is_import => "reapply-run-executed",
        Some("failed") => "import-job-failed",
        Some("completed") => "import-job-completed",
        _ => "import-job-started",
    };
    let failures = list(job, "failureGroups");
    let codes: Vec<&Value> = failures.iter().map(|failure| &failure["key"]).collect();
    let id = told("jobId");
    let started = of("startedAt").or_else(|| of("createdAt"));
    Row {
        id: format!("job:{id}:{}", told("state")),
        at: started.unwrap_or_default(),
        name,
        category: if is_import { "import-job" } else { "reapply" },
        actor: "job worker".to_owned(),
        kind: "import-job",
        target: id,
        provider: of("providerKey"),
        unit: of("unitKey"),
        version: of("profileVersion"),
        job: Some(id),
        observation: None,
        summary: told("summary").to_owned(),
        codes: json!(codes),
        link: Link {
            key: format!("job:{id}"),
            kind: if failures.is_empty() {
                "audit-event"
            } else {
                "diagnostic"
            },
            label: format!("Job {id}"),
            summary: format!(
                "{}: {}/{} ({}%)",
                told("operatorStatus"),
                job["completed"],
                job["total"],
                job["progressPercent"]
            ),
        },
    }
}

/// `auditDryRunRowsFor`
fn dry_run<'a>(run: &'a Value, context: &'a Context) -> Row<'a> {
    let (key, version) = (plain(run, "externalKey"), plain(run, "profileVersion"));
    let codes = list(run, "diagnostics").iter().map(|of| of["code"].clone());
    let kept = list(run, "redactionSummary").iter();
    let kept = kept.map(|of| format!("{}: {}", plain(of, "label"), plain(of, "value")));
    Row {
        id: format!("dry-run:{}:{version}:{key}", plain(run, "providerKey")),
        at: NEVER,
        name: "dry-run-executed",
        category: "dry-run",
        actor: "system".to_owned(),
        kind: "provider-profile",
        target: version,
        provider: text(run, "providerKey"),
        unit: context.unit_key.as_deref(),
        version: Some(version),
        job: None,
        observation: None,
        summary: format!(
            "{key}: {}; {}",
            plain(run, "status"),
            texts(run, "auditEvidence").join("; ")
        ),
        codes: codes.collect(),
        link: Link {
            key: format!("dry-run:{key}"),
            kind: "proof",
            label: key.to_owned(),
            summary: kept.collect::<Vec<_>>().join("; "),
        },
    }
}

/// `auditPromotionRowsFor`: the preview the address names, of the observations it picks.
fn promotion<'a>(preview: &'a Value, context: &'a Context) -> Option<Row<'a>> {
    let id = text(preview, "previewId").filter(|id| !id.is_empty())?;
    let mut picked = list(&preview["scope"], "selectedObservationIds").iter();
    let observation = picked.next()?.as_str().filter(|id| !id.is_empty())?;
    let counts = &preview["outcomeCounts"];
    Some(Row {
        id: format!("promotion-preview:{id}"),
        at: NEVER,
        name: "promotion-plan-generated",
        category: "promotion",
        actor: "operator scope".to_owned(),
        kind: "source-observation",
        target: observation,
        provider: context.provider_key.as_deref(),
        unit: context.unit_key.as_deref(),
        version: context.profile_version.as_deref(),
        job: context.job_id.as_deref(),
        observation: Some(observation),
        summary: format!(
            "Promotion targets: {} eligible, {} blocked",
            counts["eligible"], counts["blocked"]
        ),
        codes: preview["blockers"].clone(),
        link: Link {
            key: format!("promotion-preview:{id}"),
            kind: "proof",
            label: "Promotion command plan".to_owned(),
            summary: text(preview, "commandPlanHash")
                .unwrap_or_default()
                .to_owned(),
        },
    })
}

/// `auditConflictRowsFor`
fn conflict(event: &Value) -> Row<'_> {
    let told = |name: &str| text(event, name).unwrap_or_default();
    Row {
        id: format!("conflict:{}", told("eventId")),
        at: told("occurredAt"),
        name: "diagnostics-present",
        category: "diagnostic",
        actor: "system".to_owned(),
        kind: "control-plane",
        target: told("providerKey"),
        provider: text(event, "providerKey"),
        unit: text(event, "unitKey"),
        version: None,
        job: None,
        observation: None,
        summary: told("summary").to_owned(),
        codes: json!([event["eventName"]]),
        link: Link {
            key: format!("conflict:{}", told("eventId")),
            kind: "diagnostic",
            label: told("eventName").to_owned(),
            summary: told("summary").to_owned(),
        },
    }
}

/// `auditFiltersFor`
fn filters(context: &Context, rows: &[Row<'_>]) -> Vec<Value> {
    let filter = |key: &str, label: &str, value: Option<&str>, options: Vec<Option<&str>>| {
        let given = options
            .into_iter()
            .flatten()
            .filter(|name| !name.is_empty());
        let mut options = given.collect::<Names>().told();
        options.sort_by(|left, right| context::compare(left, right));
        json!({
            "key": key,
            "label": label,
            "value": value,
            "options": options,
            "active": value.is_some_and(|value| !value.is_empty()),
        })
    };
    let picked = context.selected_observation_ids.join(", ");
    let picked = (!picked.is_empty()).then_some(picked);
    let mut times: Vec<&str> = rows.iter().map(|row| row.at).collect();
    times.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    vec![
        filter(
            "provider",
            "Provider",
            context.provider_key.as_deref(),
            rows.iter().map(|row| row.provider).collect(),
        ),
        filter(
            "unit",
            "Unit",
            context.unit_key.as_deref(),
            rows.iter().map(|row| row.unit).collect(),
        ),
        filter(
            "profile-version",
            "Profile version",
            context.profile_version.as_deref(),
            rows.iter().map(|row| row.version).collect(),
        ),
        filter(
            "job",
            "Job",
            context.job_id.as_deref(),
            rows.iter().map(|row| row.job).collect(),
        ),
        filter(
            "observation",
            "Observation",
            picked.as_deref(),
            rows.iter().map(|row| row.observation).collect(),
        ),
        filter(
            "action-category",
            "Action category",
            context.filter("auditCategory"),
            rows.iter().map(|row| Some(row.category)).collect(),
        ),
        filter(
            "actor",
            "Actor",
            context.filter("actor"),
            rows.iter().map(|row| Some(row.actor.as_str())).collect(),
        ),
        filter(
            "time",
            "Time",
            context.filter("since"),
            vec![times.first().copied(), times.last().copied()],
        ),
    ]
}
