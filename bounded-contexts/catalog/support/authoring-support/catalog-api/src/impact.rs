//! What a change of how a provider is read would touch, before an operator makes it:
//! `governance/catalog-integration-impact-analysis.ts` and the previews of
//! `source-observation-integration-engine-runtime.ts`.

use crate::{
    Refused, Stop, jobs, observations,
    profile::{Selector, Version, given, inner, is, lowered, member, members, stored_reading},
    profile_sections::sections,
    profiles::{Named, import},
    sent,
};
use catalog_observation_bulk_review_status::normalized_scope;
use catalog_source_observation_list::{
    ListInput,
    impact::{Samples, of_version, replay},
};
use chase_sets_api_mounts::{
    Answer, Body, Caller, Failed, Params, Query, coerce,
    rows::{self, unread},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const LIFECYCLE: &str = "/api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/lifecycle-impact";
pub const REAPPLY: &str = "/api/catalog/source-observations/reapply/impact";
pub const PREVIEW: &str = "/api/catalog/source-observations/reapply/preview";

pub const OPERATION: &str =
    "Lifecycle impact operation must be activation, rollback, deprecate, or retire.";
pub const NO_VERSION: &str = "Provider key and profile version are required for impact analysis.";
pub const INELIGIBLE: &str =
    "{count} matched Source Observations are outside the promoted reapply set.";
pub const OVERLAPS: &str =
    "{count} active integration or review jobs may overlap this reapply preview.";
pub const HOLDS: &str =
    "{count} active integration or review jobs block this profile lifecycle action.";
pub const REFERENCED: &str = "{count} Source Observations still reference this profile version.";

/// `listActive` of both kinds of jobs: the oldest of everybody's.
const IMPORTS: &str = "SELECT job_id, status, payload, event_context FROM catalog_source_observation_integration_durable_jobs WHERE status IN ('queued', 'running') AND job_kind IN ('import', 'reapply') ORDER BY created_at ASC, job_id ASC LIMIT 50";
/// Without the observations it is about, which can be many.
const REVIEWS: &str = "SELECT job_id, status, CASE jsonb_typeof(payload) WHEN 'object' THEN payload - 'observationIds' ELSE payload END AS payload, event_context FROM catalog_source_observation_bulk_review_jobs WHERE status IN ('queued', 'running') AND job_kind IN ('promote', 'reject', 'reapply') ORDER BY created_at ASC, job_id ASC LIMIT 50";

/// `listCatalogIntegrationImpactActiveJobs`: the caller's own that read this provider, and the
/// reviews that do not say which one they are about.
async fn under_way(db: &Pool, caller: &Caller, provider: &str) -> Result<Vec<Value>, Failed> {
    let provider = lowered(provider);
    let is_about = |job: &Value| job["providerKey"].as_str().map(lowered);
    let is_blocking = |job: &Value| job["action"] != "reject" && job["action"] != "defer";
    let theirs = async |sql: &str| {
        let mut found = Vec::new();
        for mut row in rows::all(db, sql, &[]).await? {
            if jobs::is_theirs(&*jobs::read(&row["event_context"])?, caller) {
                row["payload"] = jobs::read(&row["payload"])?.into_owned();
                found.push(row);
            }
        }
        Ok::<_, Failed>(found)
    };
    let mut found = Vec::new();
    for row in theirs(IMPORTS).await? {
        let job = import(&row)?;
        if is_blocking(&job) && is_about(&job).as_ref() == Some(&provider) {
            found.push(job);
        }
    }
    for row in theirs(REVIEWS).await? {
        let payload = &row["payload"];
        let mut scope = normalized_scope(inner(payload, "scope")?).map_err(|_| unread())?;
        let (job, _) = members([
            ("jobId", Some(row["job_id"].clone())),
            ("jobKind", Some("bulk-review".into())),
            ("action", member(payload, "action")?.cloned()),
            ("status", Some(row["status"].clone())),
            (
                "providerKey",
                Some(scope.remove("provider").unwrap_or_default()),
            ),
            ("profileVersion", Some(Value::Null)),
        ]);
        if is_blocking(&job) && is_about(&job).is_none_or(|about| about == provider) {
            found.push(job);
        }
    }
    Ok(found)
}

/// What would be touched: how much of it, and the first of each.
#[derive(Default)]
struct Touched {
    items: i64,
    item_ids: Vec<Value>,
    references: i64,
    samples: Vec<Value>,
    observations: Vec<Value>,
}

impl Touched {
    async fn read(db: &Pool, asked: &Samples<'_>) -> Result<Self, Failed> {
        let items = observations::select(db, &asked.items).await?;
        let references = observations::select(db, &asked.references).await?;
        let observations = observations::select(db, &asked.observations).await?;
        let total = |rows: &[Value], name: &str| match rows.first() {
            Some(row) => row[name].as_i64().ok_or_else(unread),
            None => Ok(0),
        };
        let every = |rows: &[Value], name: &str| rows.iter().map(|row| row[name].clone()).collect();
        let is_said = |row: &&Value| row["provider_key"] != "" && row["external_key"] != "";
        Ok(Self {
            items: total(&items, "total_count")?,
            item_ids: every(&items, "promoted_catalog_item_id"),
            references: total(&references, "reference_count")?,
            samples: references.iter().filter(is_said).map(reference).collect(),
            observations: every(&observations, "observation_id"),
        })
    }

    fn told(self, told: &mut Map<String, Value>) {
        told.extend([
            ("impactedCatalogItemCount".into(), self.items.into()),
            ("impactedCatalogItemIds".into(), self.item_ids.into()),
            ("externalReferenceCount".into(), self.references.into()),
            ("externalReferenceSamples".into(), self.samples.into()),
            ("sampleObservationIds".into(), self.observations.into()),
        ]);
    }
}

/// `toExternalReferenceImpactSample`
fn reference(row: &Value) -> Value {
    json!({
        "observationId": row["observation_id"],
        "referenceKind": row["reference_kind"],
        "providerKey": row["provider_key"],
        "externalKey": row["external_key"],
        "catalogItemId": row["catalog_item_id"],
    })
}

/// `summarizeSourceObservationReplayImpact`
struct Replayed {
    matched: i64,
    eligible: i64,
    touched: Touched,
}

impl Replayed {
    async fn read(db: &Pool, scope: &Scope) -> Result<Self, Failed> {
        let count = async |asked| {
            let rows = observations::select(db, asked).await?;
            observations::counted(&rows).ok_or_else(unread)
        };
        let asked = replay(&scope.input());
        let matched = count(&asked.matched).await?;
        let (eligible, touched) = match &asked.eligible {
            Some((eligible, samples)) => {
                (count(eligible).await?, Touched::read(db, samples).await?)
            }
            None => (0, Touched::default()),
        };
        Ok(Self {
            matched,
            eligible,
            touched,
        })
    }

    fn blocked(&self) -> i64 {
        (self.matched - self.eligible).max(0)
    }

    fn told(self, told: &mut Map<String, Value>) {
        told.extend([
            ("matchedObservations".into(), self.matched.into()),
            ("eligibleObservations".into(), self.eligible.into()),
            ("blockedObservations".into(), self.blocked().into()),
        ]);
        self.touched.told(told);
    }
}

/// `parsePromotionScope` and `normalizeSourceObservationFilterScope`
#[derive(Debug, Default, PartialEq)]
struct Scope {
    search: String,
    status: String,
    provider: String,
    language: String,
    product_line: String,
    series: String,
    set: String,
}

impl Scope {
    fn read(sent: Option<&Value>) -> Self {
        let text = |name: &str| sent.and_then(|sent| sent.get(name)?.as_str());
        let said = |text: Option<&str>| js::trim(text.unwrap_or_default()).to_owned();
        Self {
            search: said(text("search")),
            status: said(text("status")),
            provider: said(text("provider").or_else(|| text("source"))),
            language: said(text("language")),
            product_line: said(text("productLineId")),
            series: said(text("seriesId")),
            set: said(text("expansionId").or_else(|| text("setId"))),
        }
    }

    fn input(&self) -> ListInput<'_> {
        ListInput {
            provider: Some(&self.provider),
            language: Some(&self.language),
            product_line_id: Some(&self.product_line),
            series_id: Some(&self.series),
            set_id: Some(&self.set),
            status: Some(&self.status),
            search: Some(&self.search),
            ..ListInput::default()
        }
    }

    fn told(&self) -> Value {
        json!({
            "search": self.search,
            "status": self.status,
            "syncRunId": "",
            "provider": self.provider,
            "language": self.language,
            "productLineId": self.product_line,
            "seriesId": self.series,
            "expansionId": self.set,
            "setId": self.set,
            "normalizedKind": "",
        })
    }
}

/// `previewSourceObservationReapplyScope`
pub async fn preview(db: &Pool, body: Body) -> Result<Answer, Stop> {
    let sent = sent::any(body).await?.unwrap_or_default();
    let scope = Scope::read(sent.get("scope"));
    let replayed = Replayed::read(db, &scope).await?;
    let mut told = json!({
        "matched": replayed.matched,
        "eligible": replayed.eligible,
        "ineligible": replayed.blocked(),
        "scope": scope.told(),
    });
    let mut impact = Map::new();
    replayed.told(&mut impact);
    told["impact"] = impact.into();
    Ok(Answer::ok(told))
}

/// `toCatalogAdminProfileVersionPointer`
fn pointer(version: &Version) -> Result<Value, Failed> {
    let connector = inner(&version.profile, "connector")?;
    let source = if is(connector, "kind", "tcgplayer-automation-client")? {
        member(inner(connector, "sourceRepository")?, "commit")?.cloned()
    } else {
        Some(Value::Null)
    };
    let (told, _) = members([
        (
            "schemaVersion",
            Some("catalog-provider-profile-version-v1".into()),
        ),
        (
            "compatibilityPolicy",
            Some("provider-profile-version".into()),
        ),
        ("providerKey", Some(version.provider.clone().into())),
        ("profileKey", Some(version.profile_key.clone().into())),
        ("profileVersion", Some(version.version.clone().into())),
        ("lifecycle", Some(version.lifecycle.clone().into())),
        ("active", Some(version.active.into())),
        ("connectorKind", member(connector, "kind")?.cloned()),
        ("connectorSourceVersion", source),
        (
            "sourceMappingFingerprint",
            Some(stored_reading(version).into()),
        ),
    ]);
    // What the parts are put together from has to be there.
    sections(version)?;
    Ok(told)
}

fn diagnostic(
    version: &Version,
    (code, severity, path): (&str, &str, &str),
    (told, count): (&str, i64),
) -> Value {
    json!({
        "code": code,
        "severity": severity,
        "diagnosticText": told.replace("{count}", &count.to_string()),
        "path": path,
        "providerKey": version.provider,
        "adapterKey": null,
        "unitKey": version.unit.key,
        "source": "catalog",
    })
}

fn number(jobs: &[Value]) -> i64 {
    i64::try_from(jobs.len()).unwrap_or(i64::MAX)
}

fn begun(version: &Version) -> Result<Map<String, Value>, Failed> {
    let mut told = Map::new();
    told.insert("generatedAt".into(), now().into());
    told.insert("unitKey".into(), version.unit.key.clone().into());
    told.insert("profile".into(), pointer(version)?);
    Ok(told)
}

/// `previewReplayReapplyImpact`
pub async fn reapply(db: &Pool, caller: &Caller, body: Body) -> Result<Answer, Stop> {
    let sent = sent::any(body).await?.unwrap_or_default();
    let text = |name: &str| {
        let text = coerce::text(sent.get(name));
        let text = text.ok_or_else(|| Refused(format!("{name} must be text.")))?;
        Ok::<_, Refused>(js::trim(&text).to_owned())
    };
    let (provider, version) = (text("providerKey")?, text("profileVersion")?);
    if provider.is_empty() || version.is_empty() {
        let code = "profile_version_required";
        let refused = Answer::error(StatusCode::BAD_REQUEST, code, NO_VERSION);
        return Err(Stop::Told(refused));
    }
    let named = Named {
        provider: &provider,
        version: &version,
        selector: Selector::default(),
    };
    let version = named.stored(db).await?;
    let mut scope = Scope::read(sent.get("scope"));
    scope.provider.clone_from(&provider);
    let replayed = Replayed::read(db, &scope).await?;
    let jobs = under_way(db, caller, &provider).await?;
    let mut told = begun(&version)?;
    let (blocked, active) = (replayed.blocked(), number(&jobs));
    replayed.told(&mut told);
    let mut found = Vec::new();
    if blocked > 0 {
        let code = "reapply-scope-ineligible-observations";
        let of = (code, "warning", "scope.status");
        found.push(diagnostic(&version, of, (INELIGIBLE, blocked)));
    }
    if active > 0 {
        let of = ("reapply-scope-active-jobs", "warning", "jobs.active");
        found.push(diagnostic(&version, of, (OVERLAPS, active)));
    }
    told.insert("activeJobCount".into(), active.into());
    let first: Vec<Value> = jobs.into_iter().take(10).collect();
    told.insert("activeJobSamples".into(), first.into());
    told.insert("diagnostics".into(), found.into());
    Ok(Answer::ok(told.into()))
}

/// `previewProviderProfileLifecycleImpact`
pub async fn lifecycle(
    db: &Pool,
    caller: &Caller,
    params: &Params,
    query: &Query,
) -> Result<Answer, Stop> {
    let operation = query.decoded("operation").unwrap_or_default();
    if !["activation", "rollback", "deprecate", "retire"].contains(&operation) {
        let code = "invalid_lifecycle_impact_operation";
        let refused = Answer::error(StatusCode::BAD_REQUEST, code, OPERATION);
        return Err(Stop::Told(refused));
    }
    let named = Named::of_path(params, query)?;
    let version = named.stored(db).await?;
    let (counts, samples) = of_version(named.provider, named.version);
    let counts = observations::select(db, &counts).await?;
    let counts = counts.first().ok_or_else(unread)?;
    let touched = Touched::read(db, &samples).await?;
    let jobs = under_way(db, caller, named.provider).await?;
    let mut told = begun(&version)?;
    told.insert("operation".into(), operation.into());
    for (name, column) in [
        ("referencedObservationCount", "referenced"),
        ("sourceProfileReferenceCount", "source"),
        ("promotionProfileReferenceCount", "promotion"),
    ] {
        told.insert(name.into(), counts[column].clone());
    }
    touched.told(&mut told);
    let active = number(&jobs);
    let referenced = given(counts, "referenced")?.and_then(Value::as_i64);
    let referenced = referenced.ok_or_else(unread)?;
    let mut blockers = Vec::new();
    if active > 0 {
        let of = ("profile-lifecycle-active-jobs", "error", "jobs.active");
        blockers.push(diagnostic(&version, of, (HOLDS, active)));
    }
    if operation == "retire" && referenced > 0 {
        let code = "profile-retirement-referenced-observations";
        let of = (code, "error", "profileVersion.references");
        blockers.push(diagnostic(&version, of, (REFERENCED, referenced)));
    }
    told.insert("impactedJobCount".into(), active.into());
    told.insert("allowed".into(), blockers.is_empty().into());
    told.insert("blockers".into(), blockers.into());
    Ok(Answer::ok(told.into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::tests::version;

    #[test]
    fn a_scope_is_read_by_the_first_name_that_is_there() {
        let of = |sent: Value| Scope::read(Some(&sent));
        let whole = of(json!({ "source": " tcgdex ", "setId": "base1", "status": 7 }));
        assert_eq!((&*whole.provider, &*whole.set), ("tcgdex", "base1"));
        assert_eq!(whole.status, "");
        let blank = of(json!({
            "provider": " ", "source": "tcgdex", "expansionId": "", "setId": "base1",
        }));
        assert_eq!(blank, Scope::default());
        assert_eq!(of(json!("tcgdex")), Scope::default());
        assert_eq!(whole.told()["expansionId"], "base1");
    }

    #[test]
    fn a_version_is_pointed_to_by_what_it_reads_with() {
        let mut version = version();
        assert!(pointer(&version).unwrap()["sourceMappingFingerprint"].is_null());
        let contract = version.contract.as_mut().unwrap().as_object_mut().unwrap();
        contract.insert("sourceObservation".into(), json!({}));
        let told = pointer(&version).unwrap();
        assert_eq!(told["connectorSourceVersion"], Value::Null);
        assert_eq!(
            told["sourceMappingFingerprint"].as_str().map(str::len),
            Some(64)
        );
        let contract = version.contract.as_mut().unwrap().as_object_mut().unwrap();
        contract.insert("sourceObservation".into(), Value::Null);
        assert!(pointer(&version).unwrap()["sourceMappingFingerprint"].is_string());
        version.profile["connector"] = json!({
            "kind": "tcgplayer-automation-client", "sourceRepository": { "commit": "abc" },
        });
        assert_eq!(pointer(&version).unwrap()["connectorSourceVersion"], "abc");
        version.profile["connector"] = json!({ "kind": "tcgplayer-automation-client" });
        assert!(pointer(&version).is_err());
    }
}
