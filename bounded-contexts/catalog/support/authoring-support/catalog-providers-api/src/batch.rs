//! The rules of a preview of a batch of syncs, without a database: `scope-sync-batches/domain/batch.ts`, and
//! what `api/planner.ts` makes of the plan of each scope.

use chase_sets_catalog_api::Refused;
use chase_sets_catalog_provider_scope_refresh_runner::text;
use chase_sets_catalog_scope_sync_batch_runner::postgres::planned::Accepted;
use chase_sets_catalog_sync_scope_planner::{game, mapping::Mapping};
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// The provider whose requests are paid for.
pub const PAID: &str = "scrydex";
const KINDS: [&str; 4] = ["product-line", "series", "expansion", "set"];
const EMPTY: &str = "No eligible active Catalog Scope Records matched this selection.";
const NO_WORK: &str = "Every provider unit this Catalog Scope Record requires has an accepted no-equivalent disposition, so it has no provider work and is excluded from the batch.";
/// How many scopes a preview tells of one by one.
const SAMPLES: usize = 20;

fn refused<T>(told: impl Into<String>) -> Result<T, Refused> {
    Err(Refused(told.into()))
}

/// Text that says something, without the blanks around it.
fn said(value: &Value) -> Option<&str> {
    let text = js::trim(value.as_str()?);
    (!text.is_empty()).then_some(text)
}

/// Which Scope Records a batch is made of.
#[derive(Clone, Debug, PartialEq)]
pub enum Selection {
    Ids(Vec<String>),
    Matching {
        domain: Option<String>,
        kind: Option<String>,
        language: Option<String>,
    },
}

impl Selection {
    /// `parseSelection` and `normalizeScopeSyncBatchSelection`.
    pub fn read(sent: &Value) -> Result<Self, Refused> {
        if !sent.is_object() {
            return refused("selection is required.");
        }
        match sent["mode"].as_str() {
            Some("ids") => {
                let Value::Array(ids) = &sent["scopeRecordIds"] else {
                    return refused("selection.scopeRecordIds must be an array.");
                };
                let mut kept = Vec::with_capacity(ids.len());
                for id in ids {
                    let Some(id) = said(id) else {
                        return refused("scopeRecordId is required.");
                    };
                    kept.push(id.to_owned());
                }
                js::sort(&mut kept);
                kept.dedup();
                Ok(Self::Ids(kept))
            }
            Some("matching-scope") => {
                let query = &sent["query"];
                let kind = said(&query["scopeKind"]);
                if kind.is_some_and(|kind| !KINDS.contains(&kind)) {
                    return refused("selection.query.scopeKind is invalid.");
                }
                let key = |name: &str| said(&query[name]).map(str::to_lowercase);
                Ok(Self::Matching {
                    domain: key("productDomain"),
                    kind: kind.map(str::to_owned),
                    language: key("languageCode"),
                })
            }
            _ => refused("selection.mode must be ids or matching-scope."),
        }
    }

    pub fn value(&self) -> Value {
        match self {
            Self::Ids(ids) => json!({ "mode": "ids", "scopeRecordIds": ids }),
            Self::Matching {
                domain,
                kind,
                language,
            } => json!({
                "mode": "matching-scope",
                "query": { "productDomain": domain, "scopeKind": kind, "languageCode": language },
            }),
        }
    }

    /// The language that every scope of the batch is asked for in, where one was chosen.
    pub fn language(&self) -> Option<&str> {
        match self {
            Self::Ids(_) => None,
            Self::Matching { language, .. } => language.as_deref(),
        }
    }
}

/// `boundedInteger`
fn bounded(value: &Value, min: i64, max: i64) -> Result<i64, Refused> {
    let whole = value.as_f64().filter(|number| number.fract() == 0.0);
    match whole {
        Some(number) if (min as f64..=max as f64).contains(&number) => Ok(number as i64),
        _ => refused(format!("Expected an integer between {min} and {max}.")),
    }
}

/// `normalizePositiveIntegerRecord`
fn limits(value: &Value, min: i64, max: i64) -> Result<Map<String, Value>, Refused> {
    let mut kept = Map::new();
    match value {
        Value::Object(members) => {
            for (name, value) in members {
                kept.insert(text::key(name), bounded(value, min, max)?.into());
            }
        }
        // Its letters or its items would be the names.
        Value::String(text) if !text.is_empty() => _ = bounded(&Value::Null, min, max)?,
        Value::Array(items) => {
            for (at, value) in items.iter().enumerate() {
                kept.insert(at.to_string(), bounded(value, min, max)?.into());
            }
        }
        _ => {}
    }
    Ok(sorted(kept))
}

/// `sortRecord`, with the names JavaScript puts first in front.
fn sorted(record: Map<String, Value>) -> Map<String, Value> {
    let mut members: Vec<_> = record.into_iter().collect();
    members.sort_by(|(left, _), (right, _)| text::compare(left, right));
    let place = |(name, _): &(String, Value)| text::index(name).map_or((1, 0), |at| (0, at));
    members.sort_by_key(place);
    members.into_iter().collect()
}

/// What a batch may ask of its providers: `normalizeScopeSyncBatchBudget`.
#[derive(Clone, Debug, PartialEq)]
pub struct Budget(Value);

impl Budget {
    pub fn read(sent: &Value) -> Result<Self, Refused> {
        let number = |name: &str, max: i64, fallback: i64| match sent.get(name) {
            None => Ok(fallback),
            Some(value) => bounded(value, 1, max),
        };
        let record = |name: &str, min: i64, max: i64| limits(&sent[name], min, max);
        Ok(Self(json!({
            "maxScopesPerTurn": number("maxScopesPerTurn", 25, 1)?,
            "defaultProviderConcurrency": number("defaultProviderConcurrency", 20, 1)?,
            "providerConcurrency": record("providerConcurrency", 1, 20)?,
            "providerRequestLimits": record("providerRequestLimits", 0, 1_000_000)?,
            "creditedProviderRequestLimits": record("creditedProviderRequestLimits", 0, 1_000_000)?,
            "providerFailureThreshold": number("providerFailureThreshold", 100, 3)?,
        })))
    }

    fn limits(&self, name: &str) -> impl Iterator<Item = (&String, i64)> {
        let limits = self.0[name].as_object().into_iter().flatten();
        limits.map(|(provider, limit)| (provider, limit.as_i64().unwrap_or_default()))
    }
}

/// A Scope Record, as far as a batch is made of it.
#[derive(Clone, Debug)]
pub struct Record {
    pub id: String,
    /// When it was changed last.
    pub version: String,
    pub status: String,
    pub kind: String,
    pub domain: String,
}

impl Record {
    fn is_active(&self) -> bool {
        self.status == "active"
    }
}

fn versions(mappings: &[&Accepted]) -> Value {
    let told = mappings.iter().map(|one| {
        json!({
            "mappingId": one.mapping.mapping_id,
            "version": one.mapping.mapping_version,
            "reviewStatus": one.review,
        })
    });
    told.collect()
}

/// `catalogSyncScopeFromRecord`: what is asked for a record, by its mappings. The units it needs are not
/// in it yet.
fn scope(record: &Record, mappings: &[&Accepted], language: Option<&str>) -> (Value, Vec<String>) {
    // The mapping of a product line's sealed products carries its number for the sets below it. There is
    // nothing to ask for at the line itself.
    let is_set = ["set", "expansion"].contains(&record.kind.as_str());
    let units = mappings.iter().map(|one| one.unit.clone());
    let mut units: Vec<String> = units
        .filter(|unit| is_set || game::sealed_line(unit).is_none())
        .collect();
    if record.kind == "product-line" {
        units.extend(game::set_names_unit(&record.domain).map(str::to_owned));
    }
    let scope = json!({
        "scopeVersion": "catalog-sync-scope-v2",
        "productDomain": record.domain,
        "languageCode": language,
        "reference": { "kind": record.kind, "scopeRecordId": record.id },
    });
    (scope, units)
}

/// What a scope is planned with.
pub struct Wanted<'a> {
    pub record: &'a Record,
    mappings: Vec<&'a Accepted>,
    /// Without the units, for what the scope needs by itself.
    pub bare: Value,
    units: Vec<String>,
}

impl<'a> Wanted<'a> {
    pub fn of(record: &'a Record, accepted: &'a [Accepted], selection: &Selection) -> Self {
        let mappings = accepted.iter();
        let mappings: Vec<_> = mappings
            .filter(|one| one.mapping.scope_record_id == record.id)
            .collect();
        let (bare, units) = scope(record, &mappings, selection.language());
        Self {
            record,
            mappings,
            bare,
            units,
        }
    }

    /// Whether what the scope needs by itself is asked for too.
    pub fn is_mapped(&self) -> bool {
        !self.mappings.is_empty()
    }

    pub fn mappings(&self) -> Vec<Mapping> {
        let mappings = self.mappings.iter();
        mappings.map(|one| one.mapping.clone()).collect()
    }

    /// The scope with its units, and those of `needed`, which are what it needs by itself.
    pub fn scope(&self, needed: &[String]) -> Value {
        let mut units = self.units.clone();
        if self.is_mapped() {
            let mut needed = needed.to_vec();
            js::sort(&mut needed);
            let given = std::mem::take(&mut units).into_iter().chain(needed);
            for unit in given {
                if !units.contains(&unit) {
                    units.push(unit);
                }
            }
        }
        let mut scope = self.bare.clone();
        scope["providerParticipation"] = json!({ "selectedUnitKeys": units });
        scope
    }

    /// What the plan of the scope comes to.
    pub fn told(&self, needed: &[String], scope: Value, plan: Value) -> Told {
        match self.excluded(needed, &plan) {
            Some(excluded) => Told::Excluded(excluded),
            None => Told::Planned(self.planned(scope, plan)),
        }
    }

    /// `noProviderWorkScope`
    fn excluded(&self, needed: &[String], plan: &Value) -> Option<Excluded> {
        let mut own: Vec<String> = Vec::new();
        for one in &self.mappings {
            if !one.mapping.is_without_equivalent() {
                return None;
            }
            if !own.contains(&one.mapping.unit_key) {
                own.push(one.mapping.unit_key.clone());
            }
        }
        let is_without = self.record.is_active()
            && !own.is_empty()
            && !needed.is_empty()
            && needed.iter().all(|unit| own.contains(unit))
            && !units(plan).any(is_selected);
        if !is_without {
            return None;
        }
        js::sort(&mut own);
        Some(Excluded(json!({
            "scopeRecordId": self.record.id,
            "scopeRecordVersion": self.record.version,
            "reason": "no-provider-work",
            "message": NO_WORK,
            "noEquivalentUnitKeys": own,
            "mappingVersions": versions(&self.mappings),
        })))
    }

    fn planned(&self, scope: Value, plan: Value) -> Plan {
        let mut blockers = self.blockers(&plan);
        let selected: Vec<_> = units(&plan).filter(|unit| is_selected(unit)).collect();
        let mut providers: Vec<String> = Vec::new();
        for provider in selected
            .iter()
            .filter_map(|unit| unit["providerKey"].as_str())
        {
            if !providers.iter().any(|known| known == provider) {
                providers.push(provider.to_owned());
            }
        }
        js::sort(&mut providers);
        let mut paid = Map::new();
        for unit in selected.iter().filter(|unit| unit["providerKey"] == PAID) {
            let estimate = &unit["estimate"];
            add(&mut paid, PAID, &estimate["estimatedRequestCount"]);
            if estimate["usageCheckState"] != "checked" {
                blockers.push(self.blocker(
                    "credited-provider-estimate-unavailable",
                    &unit["providerKey"],
                    "Scrydex credit readiness was not checked for this provider unit.",
                ));
            }
        }
        let profiles = selected.iter().map(|unit| {
            json!({
                "providerKey": unit["providerKey"],
                "unitKey": unit["unitKey"],
                "profileKey": unit["profileKey"],
                "profileVersion": unit["profileVersion"],
            })
        });
        Plan(json!({
            "scopeRecordId": self.record.id,
            "scopeRecordVersion": self.record.version,
            "mappingVersions": versions(&self.mappings),
            "profileVersions": profiles.collect::<Vec<_>>(),
            "providerKeys": providers,
            "providerUnitCount": selected.len(),
            "estimatedRequestCount": plan["estimate"]["totalEstimatedRequestCount"],
            "creditedProviderRequestEstimates": paid,
            "scope": scope,
            "participationPreview": plan,
            "blockers": blockers,
        }))
    }

    fn blocker(&self, code: &str, provider: &Value, message: &str) -> Value {
        json!({
            "code": code,
            "scopeRecordId": self.record.id,
            "providerKey": provider,
            "message": message,
        })
    }

    /// `scopePlanBlockers`
    fn blockers(&self, plan: &Value) -> Vec<Value> {
        const PLANNING: &str = "scope-planning-blocked";
        let own = |code: &str, message: &str| self.blocker(code, &Value::Null, message);
        let mut blockers = Vec::new();
        if !self.record.is_active() {
            blockers.push(own("scope-inactive", "Catalog Scope Record is not active."));
        }
        let names_sets = |unit: &Value| {
            is_selected(unit) && unit["childExecutionScope"]["execution"] == "extension-set-names"
        };
        if self.mappings.is_empty() && !units(plan).any(names_sets) {
            let says = "Catalog Scope Record has no accepted Provider Scope Mapping.";
            blockers.push(own("mapping-missing", says));
        }
        if !units(plan).any(is_selected) {
            let says = "Catalog Scope Record has no selected provider units.";
            blockers.push(own(PLANNING, says));
        }

        // The plan tells first of units it needs and has not, then of what stops those it needs, and
        // each unit tells of its own.
        let of = |unit: &'_ Value| {
            let own = unit["blockers"].as_array().cloned().unwrap_or_default();
            let provider = unit["providerKey"].clone();
            own.into_iter().map(move |one| (one, provider.clone()))
        };
        let of_needed = units(plan)
            .filter(|unit| unit["requirement"] == "required")
            .flat_map(of);
        let of_needed: Vec<_> = of_needed.collect();
        let all = plan["blockers"].as_array().cloned().unwrap_or_default();
        let missing = all.len().saturating_sub(of_needed.len());
        let missing = all.into_iter().take(missing).map(|one| (one, Value::Null));
        let mut seen: Vec<Value> = Vec::new();
        for (one, provider) in missing.chain(of_needed).chain(units(plan).flat_map(of)) {
            let is_seen = seen.iter().any(|other| {
                ["code", "message", "action"]
                    .iter()
                    .all(|member| other[member] == one[member])
            });
            if !is_seen {
                let says = one["message"].as_str().unwrap_or_default();
                blockers.push(self.blocker(PLANNING, &provider, says));
                seen.push(one);
            }
        }
        blockers
    }
}

fn units(plan: &Value) -> impl Iterator<Item = &Value> {
    plan["units"].as_array().into_iter().flatten()
}

fn is_selected(unit: &Value) -> bool {
    unit["selected"] == true
}

/// The units a scope needs by itself, by a plan without mappings and choices.
pub fn needed(plan: &Value) -> Vec<String> {
    let needed = units(plan).filter(|unit| unit["requirement"] == "required");
    let needed = needed.filter_map(|unit| unit["unitKey"].as_str());
    needed.map(str::to_owned).collect()
}

/// `addNullable`: what is not known once stays unknown.
fn add(totals: &mut Map<String, Value>, provider: &str, count: &Value) {
    let total = match (totals.get(provider), count.as_u64()) {
        (None, Some(count)) => count.into(),
        (Some(total), Some(count)) => total.as_u64().map_or(Value::Null, |of| (of + count).into()),
        (_, None) => Value::Null,
    };
    totals.insert(provider.to_owned(), total);
}

pub enum Told {
    Planned(Plan),
    Excluded(Excluded),
}

/// A scope of the batch: `ScopeSyncBatchPlannedScope`, as it is stored.
#[derive(Clone, Debug)]
pub struct Plan(pub Value);

/// A scope that was matched and has nothing to ask any provider for.
#[derive(Clone, Debug)]
pub struct Excluded(pub Value);

/// What was chosen for a batch.
#[derive(Clone, Debug)]
pub struct Chosen {
    pub selection: Selection,
    pub budget: Budget,
    /// Sets that are imported already are imported again.
    pub again: bool,
}

impl Chosen {
    /// `parsePreviewRequest`, and what `normalizeScopeSyncBatchBudget` refuses.
    pub fn read(sent: &Value) -> Result<Self, Refused> {
        if !sent.is_object() {
            return refused("Scope Sync Batch request body is required.");
        }
        let again = match sent.get("importAgain") {
            None => false,
            Some(Value::Bool(again)) => *again,
            Some(_) => return refused("importAgain must be true or false."),
        };
        Ok(Self {
            selection: Selection::read(&sent["selection"])?,
            budget: Budget::read(&sent["budget"])?,
            again,
        })
    }
}

/// What an operator confirms: the preview that was looked at.
#[derive(Clone, Debug)]
pub struct Confirmed {
    pub chosen: Chosen,
    pub fingerprint: String,
    /// When it was made, where sets are to be imported again.
    pub previewed_at: Option<String>,
}

impl Confirmed {
    /// `parseConfirmRequest`. None for a time in a form that only the TypeScript API reads.
    pub fn read(sent: &Value) -> Result<Option<Self>, Refused> {
        let chosen = Chosen::read(sent)?;
        let Some(fingerprint) = said(&sent["planFingerprint"]) else {
            return refused("planFingerprint is required.");
        };
        let previewed_at = if chosen.again {
            let Some(at) = said(&sent["previewedAt"]) else {
                return refused(
                    "previewedAt is required to import again. Send the preview's resolvedAt.",
                );
            };
            let time::Parsed::Ms(at) = time::parse(at) else {
                return Ok(None);
            };
            let Some(at) = time::iso(at) else {
                return Ok(None);
            };
            Some(at)
        } else {
            None
        };
        Ok(Some(Self {
            fingerprint: fingerprint.to_owned(),
            chosen,
            previewed_at,
        }))
    }

    /// Why the batch may not be started as it would be planned now, as a code and what is said of it:
    /// `assertScopeSyncBatchPreviewCurrent`.
    pub fn refusal(&self, current: &Value) -> Option<(&'static str, &'static str)> {
        if current["planFingerprint"] != self.fingerprint.as_str() {
            return Some((
                "scope_sync_batch_stale_preview",
                "Scope Sync Batch evidence changed after preview. Preview again before confirming.",
            ));
        }
        (current["confirmAllowed"] != true).then_some((
            "scope_sync_batch_blocked",
            "Scope Sync Batch confirmation is blocked by current planning evidence.",
        ))
    }
}

/// `buildScopeSyncBatchPreview`
pub fn preview(chosen: &Chosen, plans: &[Plan], excluded: &[Excluded], now: &str) -> Value {
    let id = |of: &Value| of["scopeRecordId"].as_str().unwrap_or_default().to_owned();
    let mut plans: Vec<&Value> = plans.iter().map(|plan| &plan.0).collect();
    plans.sort_by(|left, right| text::compare(&id(left), &id(right)));
    let mut excluded: Vec<&Value> = excluded.iter().map(|one| &one.0).collect();
    excluded.sort_by(|left, right| text::compare(&id(left), &id(right)));

    let of = |plan: &&Value| plan["blockers"].as_array().cloned().unwrap_or_default();
    let mut blockers: Vec<Value> = plans.iter().flat_map(of).collect();
    let mut block = |code: &str, provider: Option<&str>, message: String| {
        blockers.push(json!({
            "code": code,
            "scopeRecordId": null,
            "providerKey": provider,
            "message": message,
        }));
    };
    if plans.is_empty() {
        block("empty-selection", None, EMPTY.to_owned());
    }
    let mut paid = Map::new();
    let mut requests = Map::new();
    let mut totals = Map::new();
    for plan in &plans {
        for (provider, count) in plan["creditedProviderRequestEstimates"]
            .as_object()
            .into_iter()
            .flatten()
        {
            add(&mut paid, provider, count);
        }
        let mut own = Map::new();
        for unit in units(&plan["participationPreview"]).filter(|unit| is_selected(unit)) {
            let provider = unit["providerKey"].as_str().unwrap_or_default();
            add(
                &mut own,
                provider,
                &unit["estimate"]["estimatedRequestCount"],
            );
            add(&mut totals, provider, &1.into());
        }
        for (provider, count) in &own {
            add(&mut requests, provider, count);
        }
    }
    for (provider, limit) in chosen.budget.limits("creditedProviderRequestLimits") {
        match paid.get(provider).map(Value::as_i64) {
            Some(None) => block(
                "credited-provider-estimate-unavailable",
                Some(provider),
                format!(
                    "{provider} request or credit evidence is unavailable; confirmation is closed."
                ),
            ),
            Some(Some(estimate)) if estimate > limit => block(
                "credited-provider-budget-exceeded",
                Some(provider),
                format!(
                    "{provider} estimated requests ({estimate}) exceed the configured batch limit ({limit})."
                ),
            ),
            _ => {}
        }
    }
    for (provider, limit) in chosen.budget.limits("providerRequestLimits") {
        let estimate = requests.get(provider).and_then(Value::as_i64);
        if let Some(estimate) = estimate.filter(|estimate| *estimate > limit) {
            block(
                "provider-request-budget-exceeded",
                Some(provider),
                format!(
                    "{provider} estimated requests ({estimate}) exceed the configured provider request limit ({limit})."
                ),
            );
        }
    }

    let status = match (plans.is_empty(), blockers.is_empty()) {
        (true, _) => "empty",
        (false, false) => "blocked",
        (false, true) => "ready",
    };
    let is_blocked = |plan: &Value| plan["blockers"].as_array().is_some_and(|of| !of.is_empty());
    let blocked = plans.iter().filter(|plan| is_blocked(plan)).count();
    let of_units = |plan: &&Value| plan["providerUnitCount"].as_u64().unwrap_or_default();
    let samples = plans.iter().take(SAMPLES).map(|plan| {
        json!({
            "scopeRecordId": plan["scopeRecordId"],
            "providerUnitCount": plan["providerUnitCount"],
            "blockerCount": plan["blockers"].as_array().map_or(0, Vec::len),
            "estimatedRequestCount": plan["estimatedRequestCount"],
            "providerKeys": plan["providerKeys"],
            "mappingVersions": plan["mappingVersions"],
            "profileVersions": plan["profileVersions"],
        })
    });
    let mut told = Map::new();
    let mut put = |name: &str, value: Value| _ = told.insert(name.to_owned(), value);
    put("previewVersion", "scope-sync-batch-preview-v1".into());
    put("selection", chosen.selection.value());
    put("budget", chosen.budget.0.clone());
    if chosen.again {
        put("importAgain", true.into());
    }
    put(
        "planFingerprint",
        fingerprint(chosen, &plans, &excluded).into(),
    );
    put("status", status.into());
    put("confirmAllowed", (status == "ready").into());
    put(
        "counts",
        json!({
            "scopes": plans.len(),
            "readyScopes": plans.len() - blocked,
            "blockedScopes": blocked,
            "providerUnits": plans.iter().map(of_units).sum::<u64>(),
        }),
    );
    put("providerUnitTotals", sorted(totals).into());
    put("providerRequestEstimates", sorted(requests).into());
    put("samples", samples.collect());
    put("blockers", blockers.into());
    if !excluded.is_empty() {
        put("excludedScopes", excluded.into_iter().cloned().collect());
    }
    put("resolvedAt", now.into());
    told.into()
}

/// `scopeSyncBatchPlanFingerprint`
fn fingerprint(chosen: &Chosen, plans: &[&Value], excluded: &[&Value]) -> String {
    let some = |of: &&Value, members: &[&str]| -> Value {
        let kept = members
            .iter()
            .map(|name| ((*name).to_owned(), of[name].clone()));
        kept.collect::<Map<_, _>>().into()
    };
    let mut print = Print(Sha256::new());
    // In the order that the names of the members sort in.
    print.write("{\"budget\":");
    print.stable(&chosen.budget.0);
    if !excluded.is_empty() {
        print.write(",\"excludedScopes\":");
        print.list(excluded, |one| {
            some(
                one,
                &[
                    "scopeRecordId",
                    VERSION,
                    "reason",
                    "noEquivalentUnitKeys",
                    "mappingVersions",
                ],
            )
        });
    }
    if chosen.again {
        print.write(",\"importAgain\":true");
    }
    print.write(",\"plans\":");
    print.list(plans, |plan| {
        some(
            plan,
            &[
                "scopeRecordId",
                VERSION,
                "mappingVersions",
                "profileVersions",
                "scope",
                "participationPreview",
                "blockers",
            ],
        )
    });
    print.write(",\"selection\":");
    print.stable(&chosen.selection.value());
    print.write("}");
    print
        .0
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

const VERSION: &str = "scopeRecordVersion";
/// What an import is asked for with. The TypeScript keeps a name for each of these also where there is
/// nothing to say, and writes that into what it hashes.
const ASKED: [&str; 7] = [
    "language",
    "productLineId",
    "seriesId",
    "setId",
    "setName",
    "productId",
    "planningFingerprint",
];

/// `stableJson`, hashed as it is written.
struct Print(Sha256);

impl Print {
    fn write(&mut self, text: &str) {
        self.0.update(text);
    }

    fn list(&mut self, of: &[&Value], told: impl Fn(&&Value) -> Value) {
        for (at, one) in of.iter().enumerate() {
            self.write(if at == 0 { "[" } else { "," });
            self.stable(&told(one));
        }
        self.write(if of.is_empty() { "[]" } else { "]" });
    }

    fn stable(&mut self, value: &Value) {
        match value {
            Value::Array(items) => {
                self.write("[");
                for (at, item) in items.iter().enumerate() {
                    if at > 0 {
                        self.write(",");
                    }
                    self.stable(item);
                }
                self.write("]");
            }
            Value::Object(members) => {
                let members = members
                    .iter()
                    .map(|(name, value)| (name.as_str(), Some(value)));
                self.members(members.collect());
            }
            scalar => self.write(&js::stringify(scalar)),
        }
    }

    fn members(&mut self, mut members: Vec<(&str, Option<&Value>)>) {
        members.sort_by(|(left, _), (right, _)| text::compare(left, right));
        self.write("{");
        for (at, (name, value)) in members.into_iter().enumerate() {
            if at > 0 {
                self.write(",");
            }
            self.write(&text::quoted(name));
            self.write(":");
            match (name, value) {
                (_, None) => self.write("undefined"),
                // A date of the database driver, which has no members of its own.
                (VERSION, Some(_)) => self.write("{}"),
                ("childExecutionScope", Some(Value::Object(asked)))
                    if asked
                        .get("execution")
                        .is_none_or(|of| of != "extension-set-names") =>
                {
                    let mut asked: Vec<_> = asked
                        .iter()
                        .map(|(name, value)| (name.as_str(), Some(value)))
                        .collect();
                    for name in ASKED {
                        if !asked.iter().any(|(known, _)| *known == name) {
                            asked.push((name, None));
                        }
                    }
                    self.members(asked);
                }
                (_, Some(value)) => self.stable(value),
            }
        }
        self.write("}");
    }
}

#[cfg(test)]
mod tests;
