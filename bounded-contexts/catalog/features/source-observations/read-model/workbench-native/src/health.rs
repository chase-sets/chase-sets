//! What stands in an operator's way, by unit, provider, rollout control and job
//! (`primary-workbench-health-triage.ts`).

use serde_json::{Value, json};

use crate::{
    context::Context,
    support::{Names, list, text, texts},
};

const PARTIAL: &str = "Control-plane overview is partial, so this read model is degraded.";
const NO_AUDIT: &str = "Audit lifecycle projection is unavailable for this context.";
/// A provider the servers never ask: its pages are read through the operator extension.
const EXTENSION_ONLY: &str = "provider-retired";
/// What of a provider is looked at, in the order it is told.
const CAPABILITIES: [&str; 4] = [
    "apiReachability",
    "optionQueryHealth",
    "rateLimitStatus",
    "payloadAcquisition",
];

/// `healthTriageFor`, of every unit. `now` is told where there is no overview.
pub(crate) fn triage(
    overview: &Value,
    context: &Context,
    import_jobs: &[Value],
    now: &str,
) -> Value {
    triage_of(overview, context, import_jobs, None, now)
}

/// `healthTriageFor`, of the units with these keys alone where some are given: then nothing is told
/// of providers, rollout controls and changes, which go beyond a scope.
pub(crate) fn triage_of(
    overview: &Value,
    context: &Context,
    import_jobs: &[Value],
    only: Option<&[&str]>,
    now: &str,
) -> Value {
    let is_scoped = only.is_some();
    let has_overview = !overview.is_null();
    let of_all = if is_scoped { &Value::Null } else { overview };
    let audit = &of_all["auditLifecycle"];
    let providers: Vec<Value> = list(&of_all["providerReadiness"], "providers")
        .iter()
        .map(provider)
        .collect();
    let controls = list(&of_all["readiness"]["rolloutControls"], "controls");
    let rollout: Vec<Value> = controls.iter().map(control).collect();
    let units: Vec<Value> = list(&overview["readiness"], "units")
        .iter()
        .filter(|unit| {
            let key = text(unit, "unitKey");
            only.is_none_or(|only| key.is_some_and(|key| only.contains(&key)))
        })
        .map(unit)
        .collect();
    let jobs: Vec<Value> = import_jobs
        .iter()
        .filter(|job| matches!(text(job, "state"), Some("queued" | "running" | "failed")))
        .take(8)
        .map(job)
        .collect();
    let of = |rows: &[Value], name: &str, wanted: &str| {
        rows.iter()
            .filter(|row| text(row, name) == Some(wanted))
            .count()
    };
    let blocked_units = of(&units, "status", "blocked");
    let degraded_providers = providers.len() - of(&providers, "status", "ready");
    let stops = of(&rollout, "status", "blocked");
    let failed_jobs = of(&jobs, "phase", "failed");
    let has_no_audit = text(audit, "projectionStatus") == Some("unavailable");
    let status = if !has_overview || is_scoped && units.is_empty() {
        "unavailable"
    } else if blocked_units > 0 || stops > 0 {
        "blocked"
    } else if degraded_providers > 0
        || of(&units, "status", "degraded") > 0
        || of(&rollout, "status", "degraded") > 0
        || failed_jobs > 0
        || has_no_audit
    {
        "degraded"
    } else {
        "ready"
    };
    let freshness = if has_overview { "fresh" } else { "partial" };
    let read_model = |key: &str, at: &Value, says: &str, metric: &str| {
        json!({
            "queryKey": key,
            "freshness": freshness,
            "generatedAt": at,
            "statusMessage": if has_overview { says } else { PARTIAL },
            "ownerMetricKey": metric,
        })
    };
    let audit_says = text(audit, "statusMessage").unwrap_or(NO_AUDIT);
    let entries: Vec<Value> = list(audit, "entries").iter().take(6).map(entry).collect();
    let mut told = json!({
        "status": status,
        "freshness": freshness,
        "generatedAt": text(overview, "generatedAt").unwrap_or(now),
        "selectedProviderKey": context.provider_key,
        "selectedUnitKey": context.unit_key,
        "returnToPrimaryHref": context.back_href(),
        "summary": {
            "readyUnits": of(&units, "status", "ready"),
            "totalUnits": units.len(),
            "blockedUnits": blocked_units,
            "degradedProviders": degraded_providers,
            "activeJobs": jobs.len() - failed_jobs,
            "rolloutStops": stops,
            "auditEntries": list(audit, "entries").len(),
        },
        "readModels": [
            read_model(
                "integration-health-summary",
                &overview["readiness"]["generatedAt"],
                "Catalog semantic readiness is derived from unit, fixture, dry-run, and diagnostic evidence.",
                "catalog.integration.health.generated_at",
            ),
            read_model(
                "provider-transport-readiness-summary",
                &overview["providerReadiness"]["generatedAt"],
                "Provider adapter transport readiness is derived separately from Catalog semantic readiness.",
                "catalog.integration.provider_transport.generated_at",
            ),
            read_model(
                "import-job-progress-summary",
                &overview["unitActivity"]["generatedAt"],
                "Durable import job projection is fresh enough for active-job triage.",
                "catalog.integration.job_progress.generated_at",
            ),
            {
                "queryKey": "audit-evidence-timeline",
                "freshness": if audit.is_null() || has_no_audit { "unavailable" } else { "partial" },
                "generatedAt": audit["generatedAt"],
                "statusMessage": audit_says,
                "ownerMetricKey": "catalog.integration.audit.generated_at",
            },
        ],
        "units": units,
        "providers": providers,
        "rolloutControls": rollout,
        "recentJobs": jobs,
        "auditPreview": {
            "generatedAt": audit["generatedAt"],
            "projectionStatus": text(audit, "projectionStatus").unwrap_or("unavailable"),
            "statusMessage": audit_says,
            "entries": entries,
        },
    });
    if is_scoped && let Some(read_models) = told["readModels"].as_array_mut() {
        let is_of_scope = |row: &Value| {
            matches!(
                text(row, "queryKey"),
                Some("integration-health-summary" | "import-job-progress-summary")
            )
        };
        read_models.retain(is_of_scope);
    }
    told
}

fn severe(row: &Value, severity: &str) -> bool {
    let mut diagnostics = list(row, "diagnostics").iter();
    diagnostics.any(|diagnostic| text(diagnostic, "severity") == Some(severity))
}

fn is_extension_only(row: &Value) -> bool {
    let mut diagnostics = list(row, "diagnostics").iter();
    diagnostics.any(|diagnostic| text(diagnostic, "code") == Some(EXTENSION_ONLY))
}

fn is_blocked(row: &Value, name: &str) -> bool {
    text(row, name) == Some("blocked")
}

fn provider(provider: &Value) -> Value {
    let mut codes = Names::default();
    for name in CAPABILITIES {
        for code in texts(&provider[name], "diagnosticCodes") {
            codes.add(code);
        }
    }
    let diagnostics = list(provider, "diagnostics");
    for diagnostic in diagnostics {
        codes.add(text(diagnostic, "code").unwrap_or_default());
    }
    let latest = diagnostics
        .iter()
        .rfind(|diagnostic| text(diagnostic, "severity") != Some("info"));
    let latest = latest
        .and_then(|diagnostic| text(diagnostic, "message"))
        .or_else(|| {
            CAPABILITIES
                .iter()
                .find_map(|name| text(&provider[*name], "message"))
        });
    let readiness = text(provider, "readiness");
    let state = |name: &str| text(&provider[name], "status");
    let metric = || {
        if is_blocked(provider, "credentialReadiness") {
            let state = text(provider, "credentialReadinessState").unwrap_or_default();
            return format!("catalog.integration.provider_credential.{state}");
        }
        let metrics = [
            "catalog.integration.provider_api.reachability",
            "catalog.integration.provider_options.health",
            "catalog.integration.provider_rate_limit.status",
            "catalog.integration.provider_payload.acquisition",
        ];
        let mut of = CAPABILITIES.iter().zip(metrics);
        let found = of.find(|(name, _)| !matches!(state(name), Some("ready" | "unknown")));
        found
            .map_or("catalog.integration.provider.ready", |(_, metric)| metric)
            .to_owned()
    };
    let next = || {
        if is_extension_only(provider) {
            return "Chase Sets servers never contact this provider directly. Keep the Catalog operator extension paired and signed in, and sync from it.";
        }
        if is_blocked(provider, "credentialReadiness") {
            return "Configure or rotate provider credentials before operators pull provider data.";
        }
        let steps = [
            "Check provider reachability, credentials, and upstream health before retrying the pull.",
            "Refresh provider option queries and verify language, series, and set selectors before import.",
            "Wait for the rate-limit window or reduce provider pull scope before retrying.",
            "Inspect payload acquisition diagnostics and retry only after the provider can return complete records.",
        ];
        let mut of = CAPABILITIES.iter().zip(steps);
        let found = of.find(|(name, _)| matches!(state(name), Some("blocked" | "degraded")));
        found.map_or(
            "Provider adapter is ready; continue with the scoped provider pull.",
            |(_, step)| step,
        )
    };
    let mut told = json!({
        "providerKey": provider["providerKey"],
        "adapterKey": provider["adapterKey"],
        "status": readiness
            .filter(|state| matches!(*state, "blocked" | "degraded"))
            .unwrap_or("ready"),
        "readiness": provider["readiness"],
        "credentialReadiness": provider["credentialReadiness"],
        "credentialReadinessState": provider["credentialReadinessState"],
        "unitKeys": provider["unitKeys"],
        "apiReachability": state("apiReachability"),
        "optionQueryHealth": state("optionQueryHealth"),
        "rateLimitStatus": state("rateLimitStatus"),
        "payloadAcquisition": state("payloadAcquisition"),
        "usageBudget": provider["usageBudget"],
        "countSpend": provider["countSpend"],
        "diagnosticCodes": codes.told(),
        "latestDiagnosticText": latest,
        "ownerMetricKey": metric(),
        "nextAction": next(),
    });
    // Only a provider that credits are spent on has it.
    if provider.get("countSpend").is_none()
        && let Some(told) = told.as_object_mut()
    {
        told.shift_remove("countSpend");
    }
    told
}

fn control(control: &Value) -> Value {
    json!({
        "controlId": control["controlId"],
        "status": control["status"],
        "severity": control["severity"],
        "metricKey": control["metricKey"],
        "message": control["message"],
        "providerKeys": control["providerKeys"],
        "unitKeys": control["unitKeys"],
        "nextAction": match text(control, "status") {
            Some("open") => "No operator action is needed for this rollout control.",
            Some("blocked") => "Clear the rollout stop before restarting provider pulls.",
            _ => "Check what this control limits before you start provider work.",
        },
    })
}

fn unit(unit: &Value) -> Value {
    let diagnostics = list(unit, "diagnostics");
    let states = [
        "semanticReadiness",
        "credentialReadiness",
        "transportReadiness",
        "fixtureValidationStatus",
        "dryRunStatus",
    ];
    let status = if states.iter().any(|name| is_blocked(unit, name)) || severe(unit, "error") {
        "blocked"
    } else if severe(unit, "warning") {
        "degraded"
    } else {
        "ready"
    };
    let of_adapter = |diagnostic: &Value| text(diagnostic, "source") == Some("provider-adapter");
    let affected = if is_blocked(unit, "transportReadiness")
        || is_blocked(unit, "credentialReadiness")
        || diagnostics.iter().any(|diagnostic| {
            of_adapter(diagnostic) && text(diagnostic, "severity") != Some("info")
        }) {
        "pull-provider-data"
    } else if [
        "semanticReadiness",
        "fixtureValidationStatus",
        "dryRunStatus",
    ]
    .iter()
    .any(|name| is_blocked(unit, name))
    {
        "observation.promote"
    } else {
        "review-source-observations"
    };
    let codes: Vec<&Value> = diagnostics
        .iter()
        .map(|diagnostic| &diagnostic["code"])
        .collect();
    let latest = text(unit, "latestDiagnosticText").or_else(|| {
        let last = diagnostics.last();
        last.and_then(|diagnostic| text(diagnostic, "message"))
    });
    let (metric, next) = unit_owner(unit, diagnostics.iter().any(of_adapter));
    json!({
        "unitKey": unit["unitKey"],
        "providerKey": unit["providerKey"],
        "displayName": unit["displayName"],
        "productDomain": unit["productDomain"],
        "productForm": unit["productForm"],
        "ingestionPurpose": unit["ingestionPurpose"],
        "profileVersion": unit["profileVersion"],
        "status": status,
        "semanticReadiness": unit["semanticReadiness"],
        "credentialReadiness": unit["credentialReadiness"],
        "credentialReadinessState": unit["credentialReadinessState"],
        "transportReadiness": unit["transportReadiness"],
        "fixtureValidationStatus": unit["fixtureValidationStatus"],
        "dryRunStatus": unit["dryRunStatus"],
        "observationFacts": unit["observationFacts"],
        "diagnosticCounts": unit["diagnosticCounts"],
        "diagnosticCodes": codes,
        "latestDiagnosticText": latest,
        "affectedPrimaryAction": affected,
        "ownerMetricKey": metric,
        "nextAction": next,
    })
}

/// `unitOwnerMetric` and `unitNextAction`: where to look, and what to do about it.
fn unit_owner(unit: &Value, is_of_adapter: bool) -> (String, &'static str) {
    const TRANSPORT: &str =
        "Fix provider adapter transport or wait for retry recovery before starting another pull.";
    const SEMANTIC: &str =
        "Resolve Catalog semantic mapping readiness before previewing promotion.";
    let (metric, next) = if is_blocked(unit, "credentialReadiness") {
        let state = text(unit, "credentialReadinessState").unwrap_or_default();
        (
            format!("credential.{state}"),
            "Configure or rotate credentials, then rerun provider readiness before pulling provider data.",
        )
    } else if is_blocked(unit, "transportReadiness") {
        ("provider_transport.blocked".to_owned(), TRANSPORT)
    } else if is_blocked(unit, "semanticReadiness") {
        ("semantic_readiness.blocked".to_owned(), SEMANTIC)
    } else if is_blocked(unit, "fixtureValidationStatus") {
        (
            "fixture_validation.blocked".to_owned(),
            "Add fixture coverage for this ingestion unit before enabling provider pulls.",
        )
    } else if is_blocked(unit, "dryRunStatus") {
        (
            "dry_run.blocked".to_owned(),
            "Run the profile dry-run and keep Catalog writes blocked until evidence is completed.",
        )
    } else {
        let of = if is_of_adapter {
            "provider_transport"
        } else {
            "semantic_readiness"
        };
        if severe(unit, "error") {
            let next = if is_of_adapter { TRANSPORT } else { SEMANTIC };
            (format!("{of}.diagnostic.error"), next)
        } else if severe(unit, "warning") {
            (
                format!("{of}.diagnostic.warning"),
                "Review the diagnostic warning, then decide whether to continue with Source Observation review.",
            )
        } else {
            (
                "unit.ready".to_owned(),
                "Unit is ready; continue with provider pull, review, and promotion preview.",
            )
        }
    };
    let is_extension_only =
        text(unit, "credentialDiagnosticCode") == Some(EXTENSION_ONLY) || is_extension_only(unit);
    let next = if is_extension_only {
        "This unit is read only through the paired Catalog operator extension. Keep it paired and signed in; no server credentials apply."
    } else {
        next
    };
    (format!("catalog.integration.{metric}"), next)
}

fn job(job: &Value) -> Value {
    let is_failed = text(job, "state") == Some("failed");
    let progress = format!(
        "{}/{} work units, {}% complete",
        job["completed"], job["total"], job["progressPercent"]
    );
    json!({
        "jobId": job["jobId"],
        "providerKey": job["providerKey"],
        "unitKey": job["unitKey"],
        "operatorStatus": job["operatorStatus"],
        "phase": job["state"],
        "progressLabel": progress,
        "summary": job["summary"],
        "ownerMetricKey": if is_failed {
            "catalog.integration.job.failed"
        } else {
            "catalog.integration.job.active"
        },
        "nextAction": if is_failed {
            "Open the durable job evidence, resolve the failure group, then retry from the primary workbench."
        } else {
            "Let the active job finish or cancel it before starting another provider pull."
        },
    })
}

fn entry(entry: &Value) -> Value {
    json!({
        "eventId": entry["eventId"],
        "occurredAt": entry["occurredAt"],
        "eventName": entry["eventName"],
        "category": entry["category"],
        "providerKey": entry["providerKey"],
        "unitKey": entry["unitKey"],
        "summary": entry["summary"],
    })
}
