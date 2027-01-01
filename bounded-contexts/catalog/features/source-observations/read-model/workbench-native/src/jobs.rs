//! The imports an operator sees, and the scope the next one would take
//! (`primary-workbench-import-jobs.ts`).

use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

use crate::{
    context::{self, Context},
    scope::{self, Row, Scope},
    support::{self, Names, game_of_record, game_of_unit, list, text, texts, whole},
    truthy,
};

/// What a page lists. The audit timeline takes all of them.
pub const LISTED_AT_MOST: usize = 10;

/// `extensionRequestFailures`
const EXTENSION_FAILURES: [&str; 5] = [
    "extension-unavailable",
    "provider-request-failed",
    "provider-response-unqualified",
    "extension-request-stale",
    "provider-collection-incomplete",
];

/// `selectedImportScopeFor`: its parts that do not follow from the address alone.
pub(crate) struct Selected<'a> {
    pub active: Option<&'a Value>,
    pub active_jobs: usize,
    pub blockers: &'a Names,
    pub transport: &'a [String],
    pub is_open: bool,
}

/// `selectedImportScopeFor`
pub(crate) fn selected(
    context: &Context,
    scopes: &[Row],
    overview: &Value,
    of: &Selected<'_>,
) -> Value {
    let (Some(provider), Some(import_scope)) =
        (truthy(&context.provider_key), truthy(&context.import_scope))
    else {
        return Value::Null;
    };
    let unit_key = context.unit_key.as_deref();
    let is_provider = |value: &&Value| text(value, "providerKey") == Some(provider);
    let mut providers = list(&overview["providerReadiness"], "providers").iter();
    let told = providers.find(is_provider).unwrap_or(&Value::Null);
    let mut units = list(&overview["readiness"], "units").iter();
    let unit = units
        .find(|unit| text(unit, "unitKey") == unit_key || is_provider(unit))
        .unwrap_or(&Value::Null);
    let rows: Vec<&Row> = scopes
        .iter()
        .filter(|row| row.provider_key == provider)
        .filter(|row| scope::import_scope_holds(Some(import_scope), row))
        .collect();
    let sum = |count: fn(&Row) -> i64| rows.iter().map(|row| count(row)).sum::<i64>();
    let mut blockers = of.blockers.clone();
    for kind in of.transport {
        blockers.add(support::transport_blocker(kind));
    }
    if of.active_jobs > 0 {
        blockers.add("active-job-conflict");
    }
    if of.active_jobs > 1 {
        blockers.add("concurrent-job");
    }
    let readiness = |of_provider: &str, of_unit: &str| {
        let told = text(told, of_provider).or_else(|| text(unit, of_unit));
        told.unwrap_or("unknown").to_owned()
    };
    json!({
        "providerKey": provider,
        "unitKey": unit_key,
        "scope": Scope::of_context(context),
        "importScope": import_scope,
        "profileVersion": of.active.map_or(&Value::Null, |profile| &profile["profileVersion"]),
        "profileSnapshot": support::pointer(of.active),
        "expectedObservationVolume": sum(|row| row.total_observations),
        "observedCount": sum(|row| row.observed_observations),
        "changedCount": sum(|row| row.changed_observations),
        "promotedCount": sum(|row| row.promoted_observations),
        "rejectedCount": sum(|row| row.rejected_observations),
        "readiness": {
            "adapterReadiness": readiness("readiness", "semanticReadiness"),
            "credentialReadiness": readiness("credentialReadiness", "credentialReadiness"),
            "rolloutEnabled": of.is_open,
            "providerTransport": of.transport,
            "blockers": blockers.told(),
        },
    })
}

/// `importJobsFor`: those of the scope the page selects first, then the newest.
pub fn rows(
    overview: &Value,
    context: &Context,
    scopes: &[Row],
    at_most: Option<usize>,
) -> Vec<Value> {
    let transport = support::transport(overview, context.provider_key.as_deref());
    let game = game_of_record(context);
    let has_snapshot = !overview["activeJobs"].is_null();
    let active = list(&overview["activeJobs"], "items").iter();
    let active = active.map(|job| (text(job, "unitKey").unwrap_or_default(), job));
    let units = list(&overview["unitActivity"], "units").iter();
    let recent = units.flat_map(|unit| {
        let key = text(unit, "unitKey").unwrap_or_default();
        list(unit, "recentJobs").iter().map(move |job| (key, job))
    });
    let recent = recent.filter(|(_, job)| {
        !has_snapshot || !matches!(text(job, "operatorStatus"), Some("queued" | "running"))
    });
    let mut known = Names::default();
    let mut jobs: Vec<(bool, &str, &Value)> = Vec::new();
    for (unit, job) in active.chain(recent) {
        let is_of = |wanted: &Option<String>, own: Option<&str>| {
            truthy(wanted).is_none_or(|wanted| own == Some(wanted))
        };
        // Another game's job neither lists nor counts on a Scope Record's page. One whose unit names
        // no game does.
        let of_game = game_of_unit(text(job, "unitKey").or(Some(unit)));
        let is_other_game = game.is_some() && of_game.is_some() && of_game != game;
        let id = text(job, "jobId").unwrap_or_default();
        if !is_of(&context.unit_key, Some(unit))
            || !is_of(&context.provider_key, text(job, "providerKey"))
            || is_other_game
            || known.has(id)
        {
            continue;
        }
        known.add(id);
        jobs.push((is_of_scope(job, context), unit, job));
    }
    jobs.sort_by(|(left_is, _, left), (right_is, _, right)| {
        right_is
            .cmp(left_is)
            .then_with(|| context::compare(occurred_at(right), occurred_at(left)))
    });
    jobs.truncate(at_most.unwrap_or(usize::MAX));
    jobs.into_iter()
        .map(|(is_of_scope, unit, job)| row(context, scopes, &transport, is_of_scope, unit, job))
        .collect()
}

fn row(
    context: &Context,
    scopes: &[Row],
    transport: &[String],
    is_of_scope: bool,
    unit: &str,
    job: &Value,
) -> Value {
    let status = text(job, "operatorStatus").unwrap_or_default();
    let state = state(job);
    let is_reapply = text(job, "action") == Some("reapply");
    let mut blockers = Names::default();
    if status == "stale" {
        blockers.add("stale-replay");
    }
    if !is_of_scope && is_active(state) {
        blockers.add("active-job-conflict");
    }
    let import_scope = text(job, "importScope").map(str::to_owned);
    let evidence = Context {
        job_id: text(job, "jobId").map(str::to_owned),
        import_scope: import_scope.or_else(|| context.import_scope.clone()),
        ..context.clone()
    };
    let phase = text(job, "phase").unwrap_or_default();
    let mut told = Map::new();
    copy(&mut told, job, &["jobId", "syncRunId"]);
    let action = if is_reapply {
        "observation.reapply"
    } else {
        "scope.import"
    };
    told.insert("action".into(), json!(action));
    told.insert("state".into(), json!(state));
    copy(
        &mut told,
        job,
        &["operatorStatus", "summary", "completed", "total"],
    );
    let percent = percent(&job["completed"], &job["total"]);
    told.insert("progressPercent".into(), json!(percent));
    let unit_key = text(job, "unitKey").unwrap_or(unit);
    told.insert("unitKey".into(), json!(unit_key));
    copy(
        &mut told,
        job,
        &[
            "providerKey",
            "importScope",
            "profileVersion",
            "profileSnapshot",
        ],
    );
    told.insert("scopeMatchesRoute".into(), json!(is_of_scope));
    copy(&mut told, job, &["createdAt", "startedAt"]);
    let claims = if is_reapply {
        "leased-work-units"
    } else {
        "leased-job-turns"
    };
    let Value::Object(rest) = json!({
        "consistency": {
            "schemaVersion": "catalog-integration-durable-job-v1",
            "compatibilityPolicy": "integration-durable-job",
            "duplicateSubmissionPolicy": "reuse-active-job",
            "profileSnapshotPolicy": "snapshotted-at-enqueue",
            "retryResumePolicy": "skip-completed-outcomes",
            "partialFailurePolicy": "mixed-outcomes",
            "workUnitClaimPolicy": claims,
        },
        "failureGroups": failure_groups(job, transport),
        "retryAvailable": matches!(status, "failed" | "partial" | "stale" | "cancelled"),
        "resumeAvailable": matches!(status, "stale" | "retried"),
        "cancelAvailable": matches!(phase, "enqueued" | "fetching" | "processing"),
        "sourceObservationReviewHref": review_href(context, scopes, unit_key, job),
        "auditEvidenceUrl": evidence.supporting_href("audit-evidence"),
        "result": result(context, job),
        "blockers": blockers.told(),
    }) else {
        unreachable!("an object was just made")
    };
    told.extend(rest);
    Value::Object(told)
}

/// The members a document has, as they are. A missing one stays missing.
fn copy(to: &mut Map<String, Value>, from: &Value, names: &[&str]) {
    for name in names {
        if let Some(value) = from.get(name) {
            to.insert((*name).to_owned(), value.clone());
        }
    }
}

/// Whether a job of this state is still to be done.
pub(crate) fn is_active(state: &str) -> bool {
    matches!(state, "queued" | "running")
}

/// `importJobState`
fn state(job: &Value) -> &'static str {
    match text(job, "phase") {
        _ if text(job, "operatorStatus") == Some("cancelled") => "cancelled",
        Some("completed") => "completed",
        Some("failed") => "failed",
        Some("enqueued") => "queued",
        _ => "running",
    }
}

/// `jobMatchesRouteScope`
fn is_of_scope(job: &Value, context: &Context) -> bool {
    let own = text(job, "importScope");
    let Some(wanted) = truthy(&context.import_scope) else {
        return own.is_none_or(str::is_empty);
    };
    scope::comparable_key(own, text(job, "providerKey"))
        == scope::comparable_key(Some(wanted), context.provider_key.as_deref())
}

/// `jobOccurredAt`
fn occurred_at(job: &Value) -> &str {
    let at = text(job, "startedAt").or_else(|| text(job, "createdAt"));
    at.unwrap_or_default()
}

/// `jobResultFor`
fn result(context: &Context, job: &Value) -> Value {
    let result = &job["result"];
    if result.is_null() {
        return Value::Null;
    }
    let asked = Context {
        provider_key: text(job, "providerKey").map(str::to_owned),
        import_scope: text(job, "importScope").map(str::to_owned),
        ..context.clone()
    };
    let again = match text(job, "reapplyProfileMode") {
        _ if text(job, "action") != Some("reapply") => "not-applicable",
        Some("current-active-profile") => "reapply-current-active-profile",
        Some("original-source-profile") => "replay-original-source-profile",
        _ => "unknown",
    };
    json!({
        "requestedScope": Scope::of_context(&asked),
        "requestedCount": result["requested"],
        "importedSetCount": result["imported"],
        "observedCount": result["observed"],
        "reappliedCount": result["reapplied"],
        "skippedCount": result["skipped"],
        "failedCount": result["failed"],
        "redactedFailureReasons": list(result, "redactedFailureReasons"),
        "usage": result["usage"],
        "replayOrReapplyState": again,
    })
}

/// `sourceObservationReviewHrefFor`: what the job stored, for review.
fn review_href(context: &Context, scopes: &[Row], unit_key: &str, job: &Value) -> String {
    let told = |name: &str| text(job, name).map(str::to_owned);
    let scope = match row_of(scopes, job) {
        Some(row) => Some(Scope::of_row(row)),
        None => context.scope.clone(),
    };
    let of_scope = || scope.as_ref().and_then(Scope::import_scope);
    let review = Context {
        provider_key: told("providerKey"),
        unit_key: Some(unit_key.to_owned()),
        job_id: told("jobId"),
        import_scope: told("importScope")
            .or_else(of_scope)
            .or_else(|| context.import_scope.clone()),
        profile_version: told("profileVersion").or_else(|| context.profile_version.clone()),
        selected_observation_ids: Vec::new(),
        review_offset: None,
        review_limit: None,
        promotion_preview_id: None,
        source_observation_filters: Vec::new(),
        scope,
        ..context.clone()
    };
    review.href("source-observation-review")
}

/// `matchingProviderScopeForJob`: the stored scope a job's names, in any of the ways to write one.
fn row_of<'a>(scopes: &'a [Row], job: &Value) -> Option<&'a Row> {
    let provider = text(job, "providerKey");
    let written = |scope: &str| {
        let scope = js::trim(scope);
        let is_folded = provider == Some("tcgdex");
        (!scope.is_empty()).then(|| {
            if is_folded {
                scope.to_lowercase()
            } else {
                scope.to_owned()
            }
        })
    };
    let wanted = written(text(job, "importScope")?)?;
    let names = |parts: &[&str]| {
        let parts = parts.iter().map(|part| js::trim(part));
        let parts: Vec<&str> = parts.filter(|part| !part.is_empty()).collect();
        written(&parts.join(":")).as_ref() == Some(&wanted)
    };
    scopes.iter().find(|row| {
        let language = row.language_code.as_str();
        let (line, series) = (row.product_line_id.as_str(), row.series_id.as_str());
        let (set, name) = (row.expansion_id.as_str(), row.expansion_name.as_str());
        Some(row.provider_key.as_str()) == provider
            && (names(&[&scope::row_key(row)])
                || names(&[language, line])
                || names(&[language, line, set])
                || names(&[language, line, name])
                || names(&[language, series])
                || names(&[language, series, set])
                || names(&[language, series, name])
                || names(&[language, set])
                || names(&[language, name]))
    })
}

/// `failureGroupsFor`: codes only, never a provider's words.
fn failure_groups(job: &Value, transport: &[String]) -> Vec<Value> {
    let status = text(job, "operatorStatus").unwrap_or_default();
    let left = (whole(job, "total") - whole(job, "completed")).max(1);
    let mut groups = Vec::new();
    let mut add = |key: &str, label: &str, count: i64, severity: &str| {
        groups.push(json!({ "key": key, "label": label, "count": count, "severity": severity }));
    };
    if status == "cancelled" {
        add(
            "durable-job-cancelled",
            "durable-job-cancelled",
            1,
            "warning",
        );
    } else if status == "failed" || text(job, "phase") == Some("failed") {
        add("durable-job-failed", "durable-job-failed", left, "error");
        let reasons: Names = texts(&job["result"], "redactedFailureReasons")
            .into_iter()
            .filter(|reason| EXTENSION_FAILURES.contains(reason))
            .collect();
        for code in reasons.told() {
            add(&format!("extension-failure-{code}"), &code, 1, "error");
        }
        let lines = texts(&job["result"], "extensionDiagnostics");
        for (index, line) in lines.into_iter().enumerate() {
            add(&format!("extension-diagnostic-{index}"), line, 1, "error");
        }
    }
    if status == "partial" {
        add(
            "partial-provider-data",
            "partial-provider-data",
            left,
            "warning",
        );
    }
    if status == "stale" {
        add("stale-replay", "stale-replay", 1, "warning");
    }
    for kind in transport {
        let key = format!("provider-transport-{kind}");
        let is_mild = kind == "degraded-provider";
        add(&key, &key, 1, if is_mild { "warning" } else { "error" });
    }
    groups
}

/// `progressPercent`
pub(crate) fn percent(completed: &Value, total: &Value) -> i64 {
    let number = |value: &Value| value.as_f64().unwrap_or_default();
    let (completed, total) = (number(completed), number(total));
    if total <= 0.0 {
        return 0;
    }
    #[allow(clippy::cast_possible_truncation, reason = "between 0 and 100")]
    let percent = (completed / total * 100.0 + 0.5).floor().clamp(0.0, 100.0) as i64;
    percent
}
