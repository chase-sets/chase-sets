//! The versions of how the Catalog reads each provider, and what an operator does with one as a
//! whole: `route-modules/provider-profile-routes.ts`.

use crate::{
    Refused, Stop,
    keys::Open,
    must, observations,
    profile::{
        COLUMNS, Selector, Version, editable, given, inner, lowered, member, or_null, revision,
        told,
    },
    profile_edit::Edit,
    profile_rules::faults,
    profile_sections::{is_editable, sections},
    sent,
    table::Row,
};
use chase_sets_api_mounts::{
    Answer, Body, Caller, Failed, Params, Query, coerce,
    rows::{self, Bind, unread},
};
use chase_sets_event_store::{
    Param, Pool, Session, Type, column, now, room::changes_only_databases,
};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Value, json};

pub const ALL: &str = "/api/catalog/source-observations/provider-profiles";
pub const CLONE: &str =
    "/api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/clone";
pub const ROLLBACK: &str =
    "/api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/rollback";
pub const RETIRE: &str =
    "/api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/retire";
pub const DEPRECATE: &str =
    "/api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/deprecate";

pub const PART: &str = "/api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/sections/{section}";

pub const UNREAD: &str = "Saving a profile section needs the section revision it was read at. Read the profile again and resend the change.";
pub const CHANGED: &str =
    "This section changed after the page read it. Read the profile again before saving.";
pub const UNCONFIRMED: &str =
    "Confirm the lifecycle impact and audit evidence before running this profile lifecycle action.";

const ORDER: &str = "ORDER BY provider_key ASC, profile_version DESC, profile_key ASC";
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const REFERENCES: &str = "SELECT (SELECT count(*) FROM catalog_source_observations WHERE provider_key = one.provider AND (source_profile_version = one.version OR promotion_profile_version = one.version)) AS count FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS one(provider, version, place) ORDER BY one.place";
/// `upsertProfileVersionSnapshot`
const SAVE: &str = "INSERT INTO catalog_provider_integration_profile_versions AS stored (provider_key, profile_key, profile_version, ingestion_unit_key, lifecycle, active, profile_json, source_contract_json, fixture_contract_json, retirement_plan_json, executable_mapping_contract_json, migration_evidence_json, authoring_audit_json) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb) ON CONFLICT (provider_key, profile_key, profile_version) DO UPDATE SET ingestion_unit_key = EXCLUDED.ingestion_unit_key, lifecycle = EXCLUDED.lifecycle, active = EXCLUDED.active, profile_json = EXCLUDED.profile_json, source_contract_json = EXCLUDED.source_contract_json, fixture_contract_json = EXCLUDED.fixture_contract_json, retirement_plan_json = EXCLUDED.retirement_plan_json, executable_mapping_contract_json = EXCLUDED.executable_mapping_contract_json, migration_evidence_json = EXCLUDED.migration_evidence_json, authoring_audit_json = EXCLUDED.authoring_audit_json, activated_at = CASE WHEN EXCLUDED.active THEN coalesce(stored.activated_at, now()) ELSE stored.activated_at END, deprecated_at = CASE WHEN EXCLUDED.lifecycle = 'deprecated' THEN coalesce(stored.deprecated_at, now()) ELSE stored.deprecated_at END, retired_at = CASE WHEN EXCLUDED.lifecycle = 'retired' THEN coalesce(stored.retired_at, now()) ELSE stored.retired_at END, updated_at = now() RETURNING";
const FORGET_FAULTS: &str = "DELETE FROM catalog_provider_profile_version_section_diagnostics WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $3";
const FORGET_SECTIONS: &str = "DELETE FROM catalog_provider_profile_version_sections WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $3";
const SAVE_SECTIONS: &str = "INSERT INTO catalog_provider_profile_version_sections (provider_key, profile_key, profile_version, section_key, ingestion_unit_key, editable, validation_status, section_fingerprint, section_json, last_edited_at, last_edited_by_user_id, last_edited_for_account_id) SELECT $1, $2, $3, one.section, $4, $5, one.status, one.fingerprint, one.section_json::jsonb, $6::timestamptz, $7, $8 FROM unnest($9::text[], $10::text[], $11::text[], $12::text[]) AS one(section, status, fingerprint, section_json)";
const SAVE_FAULTS: &str = "INSERT INTO catalog_provider_profile_version_section_diagnostics (provider_key, profile_key, profile_version, section_key, diagnostic_index, path, severity, code, diagnostic_text) SELECT $1, $2, $3, one.section, one.place, one.path, 'error', one.code, one.told FROM unnest($4::text[], $5::int4[], $6::text[], $7::text[], $8::text[]) AS one(section, place, path, code, told)";
/// `listActiveSnapshot` of the imports, whose kinds are the first of these.
const IMPORTS: &str = "SELECT job_id, status, payload FROM catalog_source_observation_integration_durable_jobs WHERE status IN ('queued', 'running') AND job_kind = ANY($1::text[]) AND event_context->>'tenantId' = $2 AND event_context->'audit'->>'forAccountId' = $3 AND event_context->'audit'->>'performedByUserId' = $4 ORDER BY created_at ASC, job_id ASC LIMIT 50";
const KINDS: [&str; 4] = [
    "import",
    "reapply",
    "extension-set-names",
    "extension-sealed-products",
];

/// `listCatalogProviderProfileVersionReviews`
pub async fn all(db: &Pool) -> Result<Value, Failed> {
    let sql =
        format!("SELECT {COLUMNS} FROM catalog_provider_integration_profile_versions {ORDER}");
    let rows = rows::all(db, &sql, &[]).await?;
    let versions = rows.iter().map(Version::read);
    let versions: Vec<Version> = versions.collect::<Result<_, _>>()?;
    let providers: Vec<String> = versions.iter().map(|one| lowered(&one.provider)).collect();
    let providers: Vec<&str> = providers.iter().map(String::as_str).collect();
    let names: Vec<&str> = versions.iter().map(|one| js::trim(&one.version)).collect();
    let binds = [Bind::Texts(&providers), Bind::Texts(&names)];
    let counts = rows::all(db, REFERENCES, &binds).await?;
    let counts = counts.iter().map(|row| row["count"].as_str()?.parse().ok());
    let counts: Vec<i64> = counts.collect::<Option<_>>().ok_or_else(unread)?;
    let items = versions.iter().zip(counts);
    let items = items.map(|(version, references)| told(version, references));
    let items: Vec<Value> = items.collect::<Result<_, _>>()?;
    Ok(json!({ "items": items, "total": items.len(), "count": items.len() }))
}

/// The version a request is about, as its address names it.
pub struct Named<'a> {
    pub provider: &'a str,
    pub version: &'a str,
    pub selector: Selector,
}

impl<'a> Named<'a> {
    pub fn of_path(params: &'a Params, query: &Query) -> Result<Self, Refused> {
        let named = Self {
            provider: params.get("providerKey"),
            version: params.get("profileVersion"),
            selector: Selector::of(query),
        };
        sent::without_nul(&json!([named.provider, named.version]))?;
        Ok(named)
    }

    /// The version as it is stored, which nothing keeps from changing.
    pub async fn stored(&self, db: &Pool) -> Result<Version, Stop> {
        let sql = format!(
            "SELECT {COLUMNS} FROM catalog_provider_integration_profile_versions WHERE provider_key = $1 AND profile_version = $2 {ORDER}"
        );
        let provider = lowered(self.provider);
        let binds = [Bind::Text(&provider), Bind::Text(js::trim(self.version))];
        self.of(&rows::all(db, &sql, &binds).await?)
    }

    fn title(&self) -> String {
        let Self {
            provider, version, ..
        } = self;
        format!("Catalog provider profile version {provider}@{version}")
    }

    /// The one version that is meant, of the rows of its provider.
    fn of(&self, rows: &[Row]) -> Result<Version, Stop> {
        let version = js::trim(self.version);
        let rows = rows.iter().filter(|row| row["profile_version"] == version);
        self.among(&read(rows)?)
    }

    fn among(&self, versions: &[Version]) -> Result<Version, Stop> {
        let one = self
            .selector
            .select(versions, self.provider, self.version)?;
        one.ok_or_else(|| {
            let told = format!("{} was not found.", self.title());
            let code = "profile_version_not_found";
            Stop::Told(Answer::error(StatusCode::NOT_FOUND, code, &told))
        })
    }
}

fn read<'a>(rows: impl IntoIterator<Item = &'a Row>) -> Result<Vec<Version>, Failed> {
    rows.into_iter().map(Version::read).collect()
}

/// The revision an `If-Match` names, with or without quotes. `*` names none.
fn read_at(header: Option<&str>) -> Option<&str> {
    let tag = js::trim(header?);
    let tag = tag.strip_prefix("W/").unwrap_or(tag);
    let bare = tag.strip_prefix('"').and_then(|tag| tag.strip_suffix('"'));
    let tag = js::trim(bare.unwrap_or(tag));
    Some(tag).filter(|tag| !tag.is_empty() && *tag != "*")
}

/// Each of the five. None for a path that is none of them.
pub async fn command(
    (db, caller): (&Pool, &Caller),
    path: &str,
    (params, query, if_match): (&Params, &Query, Option<&str>),
    body: Body,
) -> Result<Option<Answer>, Stop> {
    let named = Named::of_path(params, query)?;
    let word = match path {
        CLONE => {
            let sent = sent::any(body).await?;
            let target = Target::read(sent::object(sent.as_ref())?)?;
            changes_only_databases();
            let told = copy(db, caller, &named, &target).await?;
            return Ok(Some(Answer::new(StatusCode::CREATED, told)));
        }
        PART => {
            let sent = sent::any(body).await?;
            let sent = sent::object(sent.as_ref())?;
            let read_at = read_at(if_match).ok_or_else(|| {
                let code = "profile_section_fingerprint_required";
                let status = StatusCode::PRECONDITION_REQUIRED;
                Stop::Told(Answer::error(status, code, UNREAD))
            })?;
            let edit = Edit::read(params.get("section"), sent.get("fields"))?;
            changes_only_databases();
            unhindered(db, caller, &named).await?;
            let told = change(db, caller, &named, &edit, read_at).await?;
            return Ok(Some(Answer::ok(told)));
        }
        ROLLBACK => "rollback",
        RETIRE => "retire",
        DEPRECATE => "deprecate",
        _ => return Ok(None),
    };
    let sent = sent::any(body).await?.unwrap_or_default();
    let Named {
        provider, version, ..
    } = named;
    if sent["lifecycleConfirmation"]
        != format!("confirm:provider-profile.{word}:{provider}:{version}")
    {
        let code = "lifecycle_confirmation_required";
        let refused = Answer::error(StatusCode::BAD_REQUEST, code, UNCONFIRMED);
        return Err(Stop::Told(refused));
    }
    changes_only_databases();
    unhindered(db, caller, &named).await?;
    let told = match path {
        ROLLBACK => rollback(db, &named).await?,
        RETIRE => retire(db, caller, &named).await?,
        _ => deprecate(db, &named).await?,
    };
    Ok(Some(Answer::ok(told)))
}

/// What a copy is to be called, and whether it is for tests.
#[derive(Debug, PartialEq)]
struct Target {
    version: String,
    lifecycle: &'static str,
}

impl Target {
    fn read(sent: &Value) -> Result<Self, Refused> {
        let version = coerce::text(sent.get("targetProfileVersion"));
        let version =
            version.ok_or_else(|| Refused("targetProfileVersion must be text.".into()))?;
        let is_test = sent["lifecycle"] == "test";
        Ok(Self {
            version,
            lifecycle: if is_test { "test" } else { "draft" },
        })
    }
}

/// `assertNoActiveProfileLifecycleBlockingJobs`: the caller's own jobs under way that read this
/// provider, or do not say which one they read.
async fn unhindered(db: &Pool, caller: &Caller, named: &Named<'_>) -> Result<(), Stop> {
    let binds = [
        Bind::Texts(&KINDS),
        Bind::Text(&caller.tenant_id),
        Bind::Text(&caller.account_id),
        Bind::Text(&caller.user_id),
    ];
    let imports = rows::all(db, IMPORTS, &binds).await?;
    let imports = imports.iter().map(import).collect::<Result<Vec<_>, _>>()?;
    let reviews = observations::under_way(db, caller).await?;
    let provider = lowered(named.provider);
    let jobs = imports.into_iter().chain(reviews.iter().map(review));
    let jobs: Vec<Value> = jobs.filter(|job| blocks(job, &provider)).collect();
    if jobs.is_empty() {
        return Ok(());
    }
    let (version, count) = (js::trim(named.version), jobs.len());
    let are = if count == 1 { " is" } else { "s are" };
    let told = format!(
        "Catalog provider profile version {provider}@{version} cannot change while {count} matching integration or review job{are} active."
    );
    let body = json!({
        "error": {
            "code": "profile_lifecycle_job_conflict",
            "message": told,
            "blockingJobs": jobs,
        },
    });
    Err(Stop::Told(Answer::new(StatusCode::CONFLICT, body)))
}

/// `integrationJobToLifecycleBlockingJob`
pub fn import(row: &Row) -> Result<Value, Failed> {
    let payload = &row["payload"];
    let scope = given(inner(payload, "scope")?, "provider")?;
    let scope = scope.map(|provider| provider.as_str().ok_or_else(unread));
    let scope = scope.transpose()?.map(js::trim);
    let scope = scope.filter(|provider| !provider.is_empty());
    let snapshot = given(payload, "profileSnapshot")?;
    let of_snapshot = |name: &str| {
        let value = snapshot.and_then(|snapshot| snapshot.get(name));
        value.filter(|value| !value.is_null()).cloned()
    };
    let provider = of_snapshot("providerKey").or_else(|| scope.map(Value::from));
    let mut job = json!({ "jobId": row["job_id"], "jobKind": "integration" });
    if let Some(action) = member(payload, "action")? {
        job["action"] = action.clone();
    }
    job["status"] = row["status"].clone();
    job["providerKey"] = provider.unwrap_or_default();
    job["profileVersion"] = of_snapshot("profileVersion").unwrap_or_default();
    Ok(job)
}

/// `bulkReviewJobToLifecycleBlockingJob`
fn review(job: &Value) -> Value {
    json!({
        "jobId": job["jobId"],
        "jobKind": "bulk-review",
        "action": job["action"],
        "status": job["status"],
        "providerKey": or_null(job["scope"].get("provider")),
        "profileVersion": null,
    })
}

fn blocks(job: &Value, provider: &str) -> bool {
    let of = lowered(job["providerKey"].as_str().unwrap_or_default());
    job["action"] != "reject" && (of.is_empty() || of == provider)
}

/// The rows of a provider, which nobody else changes before the transaction ends.
async fn held(db: &mut Session, provider: &str) -> Result<Vec<Row>, Stop> {
    let provider = lowered(provider);
    let name = format!("catalog_provider_profile_versions:{provider}");
    db.query(LOCK, &[(&name, Type::TEXT)]).await?;
    let sql = format!(
        "SELECT {COLUMNS} FROM catalog_provider_integration_profile_versions WHERE provider_key = $1 {ORDER} FOR UPDATE"
    );
    let rows = db.query(&sql, &[(&provider, Type::TEXT)]).await?;
    let rows = rows.iter().map(node_row).collect::<Result<_, _>>();
    Ok(rows.map_err(|_| unread())?)
}

/// `cloneCatalogProviderProfileVersionForReview`
async fn copy(
    db: &Pool,
    caller: &Caller,
    named: &Named<'_>,
    target: &Target,
) -> Result<Value, Stop> {
    let Open(mut db) = Open::begin(db).await?;
    let rows = held(&mut db, named.provider).await?;
    let mut copy = named.of(&rows)?.at(target.lifecycle);
    copy.version.clone_from(&target.version);
    copy.contract_says("profileVersion", &target.version);
    copy.migration = Value::Null;
    copy.audit = audit(&Value::Null, caller, &now());
    is_of_its_provider(&copy)?;
    let mut rows = rows.iter();
    let there = rows.find(|row| {
        row["profile_key"] == copy.profile_key && row["profile_version"] == copy.version
    });
    if let Some(lifecycle) = there.and_then(|row| row["lifecycle"].as_str()) {
        can_change(lifecycle)?;
    }
    let copy = save(&mut db, &copy).await?;
    ended(db, &copy).await
}

/// `assertMutableLifecycle`
fn can_change(lifecycle: &str) -> Result<(), Stop> {
    if is_editable(lifecycle) {
        return Ok(());
    }
    let told = format!(
        "Only draft or test Catalog provider profile versions can be edited; '{lifecycle}' is immutable."
    );
    let body = json!({
        "error": {
            "code": "profile_version_immutable",
            "message": told,
            "lifecycle": lifecycle,
        },
    });
    Err(Stop::Told(Answer::new(StatusCode::CONFLICT, body)))
}

/// `updateCatalogProviderProfileSectionForReview`. The version is read while nobody else changes it, so
/// a change of another part is kept, and one of this part is told.
async fn change(
    db: &Pool,
    caller: &Caller,
    named: &Named<'_>,
    edit: &Edit<'_>,
    read_at: &str,
) -> Result<Value, Stop> {
    let Open(mut db) = Open::begin(db).await?;
    let rows = held(&mut db, named.provider).await?;
    let version = named.of(&rows)?;
    let now = now();
    let all = if edit.is_evidence() {
        read(&rows)?
    } else {
        vec![]
    };
    let is_active = |one: &&Version| one.active && one.lifecycle == "active";
    let mut all = all.iter().filter(is_active);
    let active = all.find(|one| one.competes_with(&version));
    let mut changed = edit.applied(&version, active, (caller, &now))?;
    can_change(&version.lifecycle)?;
    is_of_its_provider(&changed)?;
    let parts = editable(&version)?;
    let state = parts.iter().find(|(name, _)| *name == edit.part);
    let (_, state) = state.ok_or_else(unread)?;
    if revision(state) != read_at {
        let code = "profile_section_changed";
        let refused = Answer::error(StatusCode::CONFLICT, code, CHANGED);
        return Err(Stop::Told(refused));
    }
    changed.audit = audit(&version.audit, caller, &now);
    let changed = save(&mut db, &changed).await?;
    ended(db, &changed).await
}

/// `assertProfileVersionIdentity`
fn is_of_its_provider(version: &Version) -> Result<(), Stop> {
    let provider = member(&version.profile, "providerKey")?;
    if provider != Some(&Value::from(version.provider.as_str())) {
        let told = format!(
            "Profile providerKey '{}' must match version providerKey '{}'.",
            coerce::text(provider).ok_or_else(unread)?,
            version.provider
        );
        return Err(Refused(told).into());
    }
    let is_same = version.contract.as_ref().is_none_or(|contract| {
        let says = |name: &str, wanted: &str| contract.get(name).is_some_and(|one| one == wanted);
        says("providerKey", &version.provider)
            && says("profileKey", &version.profile_key)
            && says("profileVersion", &version.version)
            && says("lifecycle", &version.lifecycle)
    });
    must(
        is_same,
        "Executable mapping contract identity must match providerKey, profileKey, profileVersion, and lifecycle.",
    )?;
    Ok(())
}

/// `mergeAuthoringAudit`
fn audit(before: &Value, caller: &Caller, now: &str) -> Value {
    let kept = |name: &str, new: &str| {
        let kept = before.get(name).filter(|value| !value.is_null());
        kept.cloned().unwrap_or_else(|| new.into())
    };
    json!({
        "createdAt": kept("createdAt", now),
        "createdByUserId": kept("createdByUserId", &caller.user_id),
        "createdForAccountId": kept("createdForAccountId", &caller.account_id),
        "updatedAt": now,
        "updatedByUserId": caller.user_id,
        "updatedForAccountId": caller.account_id,
    })
}

/// `activateCatalogProviderIntegrationProfileVersion`: the version becomes the active one in place of
/// those that take in the same.
async fn rollback(db: &Pool, named: &Named<'_>) -> Result<Value, Stop> {
    let Open(mut db) = Open::begin(db).await?;
    let versions = read(&held(&mut db, named.provider).await?)?;
    let before = named.among(&versions)?;
    let target = before.clone().at("active");
    let faults = faults(&target)?;
    if !faults.is_empty() {
        let faults: Vec<&str> = faults.iter().map(|fault| fault.told.as_str()).collect();
        let faults = faults.join(" ");
        let told = format!("{} failed activation validation: {faults}", named.title());
        return Err(Refused(told).into());
    }
    // Only one of them can be active at a time, so the target is the last.
    for other in versions {
        if other.active && !other.is_same(&target) && other.competes_with(&target) {
            save(&mut db, &other.at("deprecated")).await?;
        }
    }
    if (before.active, before.lifecycle.as_str()) != (true, "active") {
        save(&mut db, &target).await?;
    }
    ended(db, &target).await
}

/// `retireCatalogProviderProfileVersionForReview`
async fn retire(db: &Pool, caller: &Caller, named: &Named<'_>) -> Result<Value, Stop> {
    let Open(mut db) = Open::begin(db).await?;
    let rows = held(&mut db, named.provider).await?;
    let version = named.of(&rows)?;
    if version.active {
        let told = format!("{} must be deactivated before retirement.", named.title());
        return Err(Refused(told).into());
    }
    let (provider, name) = (lowered(named.provider), js::trim(named.version));
    let binds: [Param<'_>; 2] = [
        (&vec![provider.as_str()], Type::TEXT_ARRAY),
        (&vec![name], Type::TEXT_ARRAY),
    ];
    let count = db.query(REFERENCES, &binds).await?;
    let count: i64 = column(count.first().ok_or_else(unread)?, 0)?;
    if count > 0 {
        let told = format!(
            "{} is referenced by {count} Source Observations and cannot be retired.",
            named.title()
        );
        return Err(Refused(told).into());
    }
    let mut retired = version.at("retired");
    retired.audit = audit(&retired.audit, caller, &now());
    let retired = save(&mut db, &retired).await?;
    ended(db, &retired).await
}

/// `deprecateProfileVersion`
async fn deprecate(db: &Pool, named: &Named<'_>) -> Result<Value, Stop> {
    let Open(mut db) = Open::begin(db).await?;
    let version = named.of(&held(&mut db, named.provider).await?)?;
    let deprecated = save(&mut db, &version.at("deprecated")).await?;
    ended(db, &deprecated).await
}

/// A version that cannot be told is not kept either.
async fn ended(mut db: Session, version: &Version) -> Result<Value, Stop> {
    let told = told(version, 0)?;
    db.commit().await?;
    Ok(told)
}

/// Stores a version and the sections it is shown in.
async fn save(db: &mut Session, version: &Version) -> Result<Version, Stop> {
    let json = |value: &Value| (!value.is_null()).then(|| js::stringify(value));
    let [profile, source, fixtures] =
        [&version.profile, &version.source, &version.fixtures].map(js::stringify);
    let retirement = json(&version.retirement);
    let contract = version.contract.as_ref().and_then(json);
    let (migration, audit) = (json(&version.migration), json(&version.audit));
    let binds: [Param<'_>; 13] = [
        (&version.provider, Type::TEXT),
        (&version.profile_key, Type::TEXT),
        (&version.version, Type::TEXT),
        (&version.unit.key, Type::TEXT),
        (&version.lifecycle, Type::TEXT),
        (&version.active, Type::BOOL),
        (&profile, Type::TEXT),
        (&source, Type::TEXT),
        (&fixtures, Type::TEXT),
        (&retirement, Type::TEXT),
        (&contract, Type::TEXT),
        (&migration, Type::TEXT),
        (&audit, Type::TEXT),
    ];
    let stored = db.query(&format!("{SAVE} {COLUMNS}"), &binds).await?;
    let stored = node_row(stored.first().ok_or_else(unread)?).map_err(|_| unread())?;
    let stored = Version::read(&stored)?;
    project(db, &stored).await?;
    Ok(stored)
}

/// `refreshCatalogProviderProfileVersionSectionProjections`
async fn project(db: &mut Session, version: &Version) -> Result<(), Stop> {
    let sections = sections(version)?;
    let edited = |last: &str, first: &str| {
        let value = [last, first].map(|name| version.audit.get(name));
        let mut value = value.into_iter().flatten().filter(|value| !value.is_null());
        let value = value.next().map(|value| value.as_str().ok_or_else(unread));
        value.transpose()
    };
    let at = edited("updatedAt", "createdAt")?;
    let by = edited("updatedByUserId", "createdByUserId")?;
    let account = edited("updatedForAccountId", "createdForAccountId")?;
    let (unit, is_editable) = (&version.unit.key, is_editable(&version.lifecycle));
    let of_version: [Param<'_>; 3] = [
        (&version.provider, Type::TEXT),
        (&version.profile_key, Type::TEXT),
        (&version.version, Type::TEXT),
    ];
    db.execute(FORGET_FAULTS, &of_version).await?;
    db.execute(FORGET_SECTIONS, &of_version).await?;
    let keys: Vec<&str> = sections.iter().map(|one| one.key).collect();
    let statuses: Vec<&str> = sections.iter().map(|one| one.status()).collect();
    let fingerprints = sections
        .iter()
        .map(|one| one.fingerprint(unit, is_editable));
    let fingerprints: Vec<String> = fingerprints.collect();
    let values = sections.iter().map(|one| one.told(unit, is_editable));
    let values: Vec<String> = values.map(|value| js::stringify(&value)).collect();
    let [provider, profile, name] = of_version;
    let binds: [Param<'_>; 12] = [
        provider.clone(),
        profile.clone(),
        name.clone(),
        (unit, Type::TEXT),
        (&is_editable, Type::BOOL),
        (&at, Type::TEXT),
        (&by, Type::TEXT),
        (&account, Type::TEXT),
        (&keys, Type::TEXT_ARRAY),
        (&statuses, Type::TEXT_ARRAY),
        (&fingerprints, Type::TEXT_ARRAY),
        (&values, Type::TEXT_ARRAY),
    ];
    db.execute(SAVE_SECTIONS, &binds).await?;
    let faults = sections.iter().flat_map(|section| {
        let faults = (0_i32..).zip(&section.faults);
        faults.map(|(place, fault)| (section.key, place, fault))
    });
    let faults: Vec<_> = faults.collect();
    if faults.is_empty() {
        return Ok(());
    }
    let keys: Vec<&str> = faults.iter().map(|(key, ..)| *key).collect();
    let places: Vec<i32> = faults.iter().map(|(_, place, _)| *place).collect();
    let paths: Vec<&str> = faults.iter().map(|one| one.2.path.as_str()).collect();
    let codes: Vec<&str> = faults.iter().map(|one| one.2.code).collect();
    let words: Vec<&str> = faults.iter().map(|one| one.2.told.as_str()).collect();
    let binds: [Param<'_>; 8] = [
        provider,
        profile,
        name,
        (&keys, Type::TEXT_ARRAY),
        (&places, Type::INT4_ARRAY),
        (&paths, Type::TEXT_ARRAY),
        (&codes, Type::TEXT_ARRAY),
        (&words, Type::TEXT_ARRAY),
    ];
    db.execute(SAVE_FAULTS, &binds).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caller() -> Caller {
        Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![],
        }
    }

    #[test]
    fn a_copy_is_a_draft_unless_it_is_for_tests() {
        let read = |sent: Value| {
            let target = Target::read(&sent).ok()?;
            Some((target.version, target.lifecycle))
        };
        let sent = json!({ "targetProfileVersion": " 2 ", "lifecycle": "active" });
        assert_eq!(read(sent).unwrap(), (" 2 ".into(), "draft"));
        let sent = json!({ "targetProfileVersion": 2, "lifecycle": "test" });
        assert_eq!(read(sent).unwrap(), ("2".into(), "test"));
        assert_eq!(read(json!({})).unwrap().0, "");
        assert_eq!(
            read(json!({ "targetProfileVersion": { "toString": 1 } })),
            None
        );
    }

    #[test]
    fn a_revision_is_named_with_or_without_quotes() {
        for tag in ["a", "\"a\"", " W/\"a\" ", "W/a", "\" a \""] {
            assert_eq!(read_at(Some(tag)), Some("a"), "{tag}");
        }
        for none in [
            None,
            Some(""),
            Some("*"),
            Some("\"*\""),
            Some("W/"),
            Some("\"\""),
        ] {
            assert_eq!(read_at(none), None, "{none:?}");
        }
        assert_eq!(read_at(Some("\"")), Some("\""));
    }

    #[test]
    fn an_import_blocks_the_provider_it_reads() {
        let of = |payload: Value| {
            let row = json!({ "job_id": "job_1", "status": "running", "payload": payload });
            import(row.as_object().unwrap())
        };
        let job = of(json!({
            "action": "import", "scope": { "provider": " tcgdex " },
            "profileSnapshot": { "providerKey": null, "profileVersion": "2" },
        }));
        let job = job.unwrap();
        let expected = json!({
            "jobId": "job_1", "jobKind": "integration", "action": "import", "status": "running",
            "providerKey": "tcgdex", "profileVersion": "2",
        });
        assert_eq!(job, expected);
        assert!(blocks(&job, "tcgdex"));
        assert!(!blocks(&job, "scryfall"));
        let unsaid = of(json!({ "action": "reapply", "scope": { "provider": " " } })).unwrap();
        assert_eq!(unsaid["providerKey"], Value::Null);
        assert!(blocks(&unsaid, "scryfall"));
        assert!(of(json!({ "action": "import" })).is_err());
        let rejection =
            json!({ "jobId": "job_2", "action": "reject", "status": "queued", "scope": {} });
        assert!(!blocks(&review(&rejection), "tcgdex"));
    }

    #[test]
    fn who_made_a_version_stays() {
        let now = "2026-01-02T00:00:00.000Z";
        let first = audit(&Value::Null, &caller(), "2026-01-01T00:00:00.000Z");
        assert_eq!(first["createdAt"], first["updatedAt"]);
        let mut before = first.clone();
        before["createdByUserId"] = "usr_0".into();
        before["createdForAccountId"] = Value::Null;
        let after = audit(&before, &caller(), now);
        assert_eq!(after["createdAt"], first["createdAt"]);
        assert_eq!(after["createdByUserId"], "usr_0");
        assert_eq!(after["createdForAccountId"], "acc_1");
        assert_eq!(
            (&after["updatedAt"], &after["updatedByUserId"]),
            (&json!(now), &json!("usr_1"))
        );
    }

    #[test]
    fn a_copy_is_of_the_provider_its_profile_names() {
        let version = crate::profile::tests::version();
        assert!(is_of_its_provider(&version).is_ok());
        let mut other = version.clone();
        other.profile["providerKey"] = "TCGdex".into();
        let Err(Stop::Told(answer)) = is_of_its_provider(&other) else {
            panic!("another provider is taken");
        };
        assert_eq!(
            answer.body["error"]["message"],
            "Profile providerKey 'TCGdex' must match version providerKey 'tcgdex'."
        );
        let mut other = version;
        other.contract_says("profileKey", "tcgdex-set");
        assert!(is_of_its_provider(&other).is_err());
    }
}
