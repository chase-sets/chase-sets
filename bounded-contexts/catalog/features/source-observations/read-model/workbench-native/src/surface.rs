//! The document of one surface, made from what the routes read
//! (`primary-workbench-read-model-composition.ts`, `primary-workbench-surface-read.ts`).

use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use url::Url;

use crate::{
    audit, authoring,
    context::{Context, Params},
    governance::{self, Governance},
    health, jobs,
    page::Core,
    providers, recovery,
    scope::Row,
    selection::{self, Input},
    support::{Names, list, says_json_of, text, texts},
    truthy, validation,
};

/// The selected version's own documents, null where there is none or it could not be read.
#[derive(Clone, Copy)]
pub struct Named<'a> {
    pub model: &'a Value,
    /// By operation.
    pub impacts: &'a Value,
}

/// Which scopes a page reads (`integrationScopeFilterFromLocation`).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Filter {
    pub source: Option<String>,
    pub language: Option<String>,
    pub set_id: Option<String>,
}

impl Filter {
    pub fn of(url: &Url) -> Self {
        let params = Params::of(url.query());
        Self {
            source: params.trimmed("source"),
            language: params.trimmed("language"),
            set_id: params.trimmed("setId"),
        }
    }
}

/// The version whose authoring model and impacts a page reads, as the address names it. Several
/// profiles of a provider can have the same version, so it says which one is shown: by its profile,
/// or by the address's unit where the profile is not known.
#[derive(Debug, PartialEq, Eq)]
pub struct Version {
    pub provider_key: String,
    pub profile_version: String,
    pub profile_key: Option<String>,
    pub unit_key: Option<String>,
}

impl Version {
    pub fn of(url: &Url, profiles: &[Value]) -> Option<Self> {
        let context = Context::of(url);
        let provider_key = truthy(&context.provider_key)?.to_owned();
        let profile_version = truthy(&context.profile_version)?.to_owned();
        let profile = selection::named_profile(profiles, &context);
        let unit_key = context.unit_key.filter(|key| !key.is_empty());
        Some(Self {
            provider_key,
            profile_version,
            profile_key: profile.and_then(|profile| Some(text(profile, "profileKey")?.to_owned())),
            unit_key: unit_key.filter(|_| profile.is_none()),
        })
    }
}

/// What a page can be told without: it says so then.
pub const OVERVIEW: &str = "control-plane-overview";
pub const SCOPES: &str = "integration-scopes";
pub const PROFILES: &str = "provider-profiles";

/// Nothing could be told of what was read.
#[derive(Debug)]
pub struct Unfit;

/// The parts of the settings page, in the order they are told.
const OF_SETTINGS: &[&str] = &[
    "sourceObservationReview",
    "importJobs",
    "promotionPreview",
    "healthTriage",
    "governanceControls",
    "auditEvidence",
];
/// Those of a provider's page.
const OF_PROVIDER: &[&str] = &[
    "generatedAt",
    "routeContext",
    "readiness",
    "providerScope",
    "healthTriage",
    "profileAuthoring",
    "validationReadiness",
    "lifecycleRecovery",
    "governanceControls",
    "auditEvidence",
    "importJobs",
    "sourceObservationReview",
    "promotionPreview",
];

/// The document of the settings page, and what it was made without.
pub fn governance(
    input: &Input<'_>,
    named: Named<'_>,
    failures: &[&'static str],
    now: &str,
) -> Result<(Value, Vec<&'static str>), Unfit> {
    finalized(OF_SETTINGS, input, named, failures, now)
}

/// The document of a provider's page, and what it was made without.
pub fn health(
    input: &Input<'_>,
    named: Named<'_>,
    failures: &[&'static str],
    now: &str,
) -> Result<(Value, Vec<&'static str>), Unfit> {
    finalized(OF_PROVIDER, input, named, failures, now)
}

/// What a page is made without, time after time until it can be made (`projectionFallbackMasks`): the
/// fewest of what it reads first. Of `optional`, those that are there can be left out.
pub(crate) fn attempts(
    optional: &[(&'static str, bool)],
    failures: &[&'static str],
) -> Vec<Vec<&'static str>> {
    let optional = optional.iter();
    let optional: Vec<&'static str> = optional
        .filter(|(name, is_there)| *is_there && !failures.contains(name))
        .map(|(name, _)| *name)
        .collect();
    let mut masks: Vec<u32> = (0..1 << optional.len()).collect();
    masks.sort_by_key(|mask| mask.count_ones());
    let left_out = |mask: u32| {
        let optional = optional.iter().enumerate();
        optional.filter(move |(at, _)| mask & (1 << at) != 0)
    };
    let attempts = masks.into_iter().map(|mask| {
        let left_out = left_out(mask).map(|(_, name)| *name);
        failures.iter().copied().chain(left_out).collect()
    });
    attempts.collect()
}

/// `finalizeSurfaceRead`. A part that keeps the document from being made is left out, as few of
/// them as will do.
fn finalized(
    parts: &[&str],
    input: &Input<'_>,
    named: Named<'_>,
    failures: &[&'static str],
    now: &str,
) -> Result<(Value, Vec<&'static str>), Unfit> {
    let optional = [(OVERVIEW, !input.overview.is_null()), (SCOPES, true)];
    for failures in attempts(&optional, failures) {
        let is_left_out = |name: &str| failures.contains(&name);
        let scopes: &[Row] = if is_left_out(SCOPES) {
            &[]
        } else {
            input.scopes
        };
        let overview = if is_left_out(OVERVIEW) {
            &Value::Null
        } else {
            input.overview
        };
        let input = Input {
            scopes,
            overview,
            overview_failed: is_left_out(OVERVIEW),
            ..*input
        };
        if let Some(mut document) = composed(&input, named, now) {
            let parts = parts.iter();
            let parts = parts.map(|name| ((*name).to_owned(), document[*name].take()));
            return Ok((Value::Object(parts.collect()), failures));
        }
    }
    Err(Unfit)
}

/// `buildCatalogPrimaryWorkbenchReadModelForSurface`, the parts the two pages read. Both are made
/// from all of them, so what keeps one of them from being told keeps both.
fn composed(input: &Input<'_>, named: Named<'_>, now: &str) -> Option<Value> {
    let core = Core::of(input).ok()?;
    let context = core.context();
    let overview = input.overview;
    let generated_at = text(overview, "generatedAt").unwrap_or(now);
    let triage = health::triage(overview, context, &core.jobs, now);
    let promotion = core.promotion(input);
    let authoring = authoring::told(&core, input, generated_at)?;
    let validation = validation::told(&core, input, named.model, &authoring, generated_at)?;
    let recovery = recovery::told(&core, input, named.impacts, &validation, generated_at)?;
    let providers = providers::told(&core, input).ok()?;
    let governance = Governance {
        core: &core,
        validation: &validation,
        recovery: &recovery,
        overview,
        triage: &triage,
        promotion: texts(&promotion, "blockers").into_iter().collect::<Names>(),
        can_manage: input.can_manage,
    };
    let controls = governance.told(generated_at);
    let own = Context::of(input.url);
    let of_provider = Context {
        unit_key: None,
        ..own.clone()
    };
    let jobs = jobs::rows(overview, &of_provider, input.scopes, None);
    let sources = audit::Sources {
        url: input.url,
        overview,
        profiles: input.profiles,
        jobs: &jobs,
        dry_runs: list(&validation, "dryRunEvidence"),
        promotion: &promotion,
        events: &governance::events(overview, context),
        triage: &triage,
        generated_at,
    };
    let audit = audit::told(&sources, &own);
    let import_jobs = core.import_jobs(input);
    let is_fit = is_told_cleanly(context)
        && is_named(&triage)
        && is_redacted(&import_jobs)
        && is_evidence(&audit);
    is_fit.then(|| {
        json!({
            "generatedAt": generated_at,
            "routeContext": context,
            "readiness": core.readiness(input),
            "providerScope": { "providers": providers },
            "profileAuthoring": authoring,
            "validationReadiness": validation,
            "lifecycleRecovery": recovery,
            "sourceObservationReview": core.review(),
            "importJobs": import_jobs,
            "promotionPreview": promotion,
            "healthTriage": triage,
            "governanceControls": controls,
            "auditEvidence": audit,
        })
    })
}

/// `validatePrimaryWorkbenchRouteContext`, what an address can bring about.
pub(crate) fn is_told_cleanly(context: &Context) -> bool {
    let mut picked = context.selected_observation_ids.iter();
    let scope = json!(context.scope);
    let parts = scope.as_object().into_iter();
    let mut parts = parts.flat_map(|scope| scope.values());
    !picked.any(|id| id.contains(['?', '#']))
        && !parts.any(|part| part.as_str().is_some_and(|part| part.contains('\n')))
}

/// `assertPrimaryWorkbenchHealthTriage`
pub(crate) fn is_named(triage: &Value) -> bool {
    let has = |row: &Value, name: &str| text(row, name).is_some_and(|text| !text.is_empty());
    let mut units = list(triage, "units").iter();
    let mut providers = list(triage, "providers").iter();
    units.all(|unit| has(unit, "unitKey") && has(unit, "providerKey"))
        && providers.all(|provider| has(provider, "providerKey"))
}

/// `assertPrimaryWorkbenchImportJobs`: whole counts, and reasons without a secret.
pub(crate) fn is_redacted(import_jobs: &Value) -> bool {
    let results = list(import_jobs, "jobs").iter().map(|job| &job["result"]);
    let mut results = results.filter(|result| !result.is_null());
    let is_count = |count: &Value| {
        count.is_null()
            || count.as_f64().is_some_and(|count| {
                count.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&count)
            })
    };
    results.all(|result| {
        let usage = result["usage"].as_object().into_iter();
        let mut reasons = list(result, "redactedFailureReasons").iter();
        usage.flat_map(|usage| usage.values()).all(is_count)
            && reasons.all(|reason| reason.as_str().is_some_and(is_safe_reason))
    })
}

/// A reason of one line that gives no credential away.
pub(crate) fn is_safe_reason(reason: &str) -> bool {
    const NAMES: [&str; 11] = [
        "api key",
        "api-key",
        "api_key",
        "apikey",
        "x-api-key",
        "x-team-id",
        "authorization",
        "bearer",
        "token",
        "secret",
        "password",
    ];
    if js::trim(reason).is_empty() || reason.contains('\n') {
        return false;
    }
    let reason = reason.to_lowercase();
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    !NAMES.iter().any(|name| {
        reason.match_indices(name).any(|(at, _)| {
            let rest = reason[at + name.len()..].trim_start();
            let value = rest.strip_prefix(['=', ':']);
            !reason[..at].ends_with(is_word)
                && value.is_some_and(|value| !value.starts_with("[redacted]"))
        })
    })
}

/// `assertPrimaryWorkbenchAuditEvidence`: every row and link names itself, and none speaks of the
/// documents a review does without.
pub(crate) fn is_evidence(audit: &Value) -> bool {
    let has = |row: &Value, names: &[&str]| {
        names
            .iter()
            .all(|name| text(row, name).is_some_and(|text| !text.is_empty()))
    };
    let of_row = ["eventId", "occurredAt", "eventName", "category", "targetId"];
    let mut rows = list(audit, "timeline").iter();
    rows.all(|row| has(row, &of_row) && has(&row["evidenceLinks"][0], &["key", "label", "summary"]))
        && !speaks_of_documents(&audit.to_string().to_lowercase())
}

fn speaks_of_documents(told: &str) -> bool {
    told.contains("compatibility holding area")
        || says_json_of(told, &["raw", "payload", "profile"])
}

#[cfg(test)]
mod tests {
    use super::{is_safe_reason, speaks_of_documents};

    #[test]
    fn a_reason_that_gives_a_credential_away_is_not_told() {
        for reason in [
            "",
            " ",
            "a\nb",
            "API key = abc",
            "x: token: abc",
            "Bearer: x",
            "token: [redacted]",
        ] {
            assert!(!is_safe_reason(reason), "{reason:?}");
        }
        for reason in ["timeout", "token:[redacted]", "mytoken: abc", "token abc"] {
            assert!(is_safe_reason(reason), "{reason:?}");
        }
    }

    #[test]
    fn evidence_does_not_speak_of_whole_documents() {
        for told in [
            "raw json",
            "a payload \u{a0}json b",
            "compatibility holding area",
        ] {
            assert!(speaks_of_documents(told), "{told}");
        }
        for told in ["rawjson", "json", "source json", "profile, json"] {
            assert!(!speaks_of_documents(told), "{told}");
        }
    }
}
