//! What an operator is told of one version of how the Catalog reads a provider, beside its own review:
//! how it differs from the version in force, whether it can be put in force, and its fixtures.
//! `getCatalogProviderProfileAuthoringModel` of `providers/provider-profile-review.ts`, the members the
//! integration workbench reads. `providers/native-profile-authoring.test.ts` writes the words.

use crate::{
    profile::{IMPORT, Version, inner, list, member, or_null, stored_mapping, text},
    profile_rules::{FLOWS, calls_providers, contract_faults, faults, uncovered},
};
use chase_sets_api_mounts::{Failed, rows::unread};
use chase_sets_projection_runner::js;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

/// A place of a version that is compared with the one in force.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Place {
    path: String,
    label: String,
    severity: String,
    activation_impact: String,
}

#[derive(Deserialize)]
struct Words {
    changes: Vec<Place>,
    /// The name of each part of a version.
    concepts: HashMap<String, String>,
    /// What to do about each check, by its code.
    checks: HashMap<String, Value>,
}

static WORDS: LazyLock<Words> = LazyLock::new(|| {
    serde_json::from_str(include_str!("authoring/words.json")).expect("the words of a model")
});
/// The first case of each flow, by provider: `catalogProviderProfileFixtureCases`.
static CASES: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("authoring/fixtures.json")).expect("the cases of a model")
});

/// Where the fixtures are, and which there are. The host has none of them itself.
const FIXTURES: &str = "bounded-contexts/catalog/features/source-observations/api/__fixtures__/";
static PAYLOADS: LazyLock<HashSet<&str>> =
    LazyLock::new(|| include_str!("authoring/payloads.txt").lines().collect());

/// What is compared as a list also where the version in force has none.
const LISTS: [&str; 6] = [
    "profile.capabilities",
    "profile.supportedScopes",
    "profile.languageOptions",
    "profile.optionQueries",
    "fixtures.coveredFlows",
    COMMANDS,
];
const COMMANDS: &str = "promotionCommandPlan.commands";
const FINGERPRINT: &str = "sourceMappingFingerprint";

/// `all` are the versions of its provider, and `references` how many observations rest on it.
pub fn told(version: &Version, all: &[Version], references: i64) -> Result<Value, Failed> {
    let mut in_force = all.iter();
    let in_force =
        in_force.find(|one| one.active && one.lifecycle == "active" && one.competes_with(version));
    let cases = cases(version)?;
    let is_there = |case: &&Value| case["samplePayloadAvailable"] == true;
    let normal = cases.iter().find(|case| case["flow"] == "normal");
    let shown = normal.filter(is_there);
    let shown = shown.or_else(|| cases.iter().find(is_there));
    let (own, other) = (stored_mapping(version), in_force.and_then(stored_mapping));
    Ok(json!({
        "review": { "providerKey": version.provider, "profileVersion": version.version },
        "dryRunInputTemplate": {
            "observedAt": "1970-01-01T00:00:00.000Z",
            "defaultFlow": shown.map(|case| &case["flow"]),
        },
        "fixtureCases": cases,
        "semanticDiff": differences(version, in_force, own.as_deref(), other.as_deref())?,
        "activationReadiness": readiness(version, own.as_deref(), other.as_deref(), references)?,
    }))
}

/// `toFixtureMetadata` of each flow a version has to cover.
fn cases(version: &Version) -> Result<Vec<Value>, Failed> {
    let known = &CASES[version.provider.as_str()];
    let root = text(&version.fixtures, "fixtureRoot")?;
    let case = |flow: &&str| {
        let known = &known[*flow];
        let file = known["payloadFile"].as_str();
        let file = file.map_or_else(|| format!("{flow}.json"), str::to_owned);
        let path = joined(root, &file);
        let or_none = |name: &str| known.get(name).cloned().unwrap_or_else(|| json!([]));
        let from_root = path.strip_prefix('/').unwrap_or(&path);
        let own = from_root.strip_prefix(FIXTURES);
        json!({
            "flow": flow,
            "payloadFile": file,
            "payloadPath": path,
            "expectedStatus": known["expectedStatus"].as_str().unwrap_or("completed"),
            "expectedDiagnosticPaths": or_none("expectedDiagnosticPaths"),
            "expectedHashEvidencePaths": or_none("expectedHashEvidencePaths"),
            "expectedMergeEvidencePaths": or_none("expectedMergeEvidencePaths"),
            "expectedPromotionCommands": or_none("expectedPromotionCommands"),
            "samplePayloadAvailable": own.is_some_and(|own| PAYLOADS.contains(own)),
        })
    };
    Ok(FLOWS.iter().map(case).collect())
}

/// `path.join(root, file)`
fn joined(root: &str, file: &str) -> String {
    let path = format!("{root}/{file}");
    let start = if root.starts_with('/') { "/" } else { "" };
    let mut names: Vec<&str> = Vec::new();
    for name in path.split('/') {
        match name {
            "" | "." => {}
            ".." if names.last().is_some_and(|last| *last != "..") => _ = names.pop(),
            ".." if !start.is_empty() => {}
            name => names.push(name),
        }
    }
    format!("{start}{}", names.join("/"))
}

/// `toSemanticDiff`
fn differences(
    version: &Version,
    in_force: Option<&Version>,
    own: Option<&str>,
    other: Option<&str>,
) -> Result<Value, Failed> {
    let mut changes = Vec::new();
    for place in &WORDS.changes {
        let path = place.path.as_str();
        let candidate = at(version, path)?;
        let is_list = LISTS.contains(&path);
        // Its members are listed one by one, so it has to be there.
        if is_list && path != "profile.optionQueries" {
            let is_there = candidate.as_ref().is_some_and(Value::is_array);
            is_there.then_some(()).ok_or_else(unread)?;
        }
        let active = in_force.map(|version| at(version, path)).transpose()?;
        let active = active.flatten().filter(|value| !value.is_null());
        let active = active.unwrap_or_else(|| if is_list { json!([]) } else { Value::Null });
        let is_changed = candidate.as_ref().map(js::stringify) != Some(js::stringify(&active));
        let severity = if path == FINGERPRINT && !is_changed {
            "info"
        } else {
            place.severity.as_str()
        };
        let part = part_of(path);
        let mut change = Map::new();
        change.insert("sectionKey".into(), part.into());
        change.insert("domainConcept".into(), json!(WORDS.concepts.get(part)));
        change.insert("path".into(), path.into());
        change.insert("label".into(), place.label.as_str().into());
        if let Some(candidate) = candidate {
            change.insert("candidate".into(), candidate);
        }
        change.insert("active".into(), active);
        change.insert("changed".into(), is_changed.into());
        change.insert("severity".into(), severity.into());
        let impact = place.activation_impact.as_str();
        change.insert("activationImpact".into(), impact.into());
        changes.push(Value::Object(change));
    }
    let parts = by_part(&changes, |part, concept, changes| {
        let is = |severity: &str| {
            let mut changes = changes.iter();
            changes.any(|change| change["changed"] == true && change["severity"] == severity)
        };
        let status = if is("error") {
            "error"
        } else if is("warning") {
            "warning"
        } else {
            "valid"
        };
        json!({
            "sectionKey": part, "domainConcept": concept, "status": status, "changes": changes,
        })
    });
    Ok(json!({
        "mappingFingerprint": { "candidate": own, "active": other, "changed": own != other },
        "changes": changes,
        "sections": parts,
    }))
}

/// What a version has at a place; None where it is undefined.
fn at(version: &Version, path: &str) -> Result<Option<Value>, Failed> {
    let nested = |of: &Value, path: &str| {
        let (mut of, mut names) = (of, path.split('.').peekable());
        while let Some(name) = names.next() {
            if names.peek().is_none() {
                return Ok(member(of, name)?.cloned());
            }
            of = inner(of, name)?;
        }
        Err(unread())
    };
    if let Some(path) = path.strip_prefix("profile.") {
        let value = nested(&version.profile, path)?;
        // The one a profile may do without.
        return Ok(value.or_else(|| (path == "selectedOptionMapping").then_some(Value::Null)));
    }
    if let Some(path) = path.strip_prefix("executableMappingContract.") {
        let value = match &version.contract {
            Some(contract) => nested(contract, path)?,
            None => None,
        };
        return Ok(Some(value.unwrap_or_default()));
    }
    Ok(Some(match path {
        "lifecycle" => version.lifecycle.as_str().into(),
        "sourceContract" => version.source.clone(),
        "fixtures" => version.fixtures.clone(),
        "fixtures.coveredFlows" => return nested(&version.fixtures, "coveredFlows"),
        "retirementPlan" => version.retirement.clone(),
        "migrationEvidence" => version.migration.clone(),
        "authoringAudit" => version.audit.clone(),
        FINGERPRINT => json!(stored_mapping(version)),
        COMMANDS => {
            let plan = version.contract.as_ref();
            let plan = plan.map(|contract| inner(contract, "promotionCommandPlan"));
            let commands = plan.transpose()?.map(|plan| list(plan, "commands"));
            let commands = commands.transpose()?.unwrap_or_default().iter();
            let names = commands.map(|command| Ok(or_null(member(command, "commandName")?)));
            names.collect::<Result<Value, Failed>>()?
        }
        _ => return Err(unread()),
    }))
}

/// Told by part, in the order each comes first.
fn by_part(told: &[Value], group: impl Fn(&str, &Value, Vec<&Value>) -> Value) -> Vec<Value> {
    let mut parts: Vec<&str> = Vec::new();
    for part in told.iter().filter_map(|one| one["sectionKey"].as_str()) {
        if !parts.contains(&part) {
            parts.push(part);
        }
    }
    let groups = parts.into_iter().map(|part| {
        let own = told.iter().filter(|one| one["sectionKey"] == part);
        let own: Vec<&Value> = own.collect();
        let first = own[0];
        group(part, &first["domainConcept"], own)
    });
    groups.collect()
}

/// `toActivationReadiness`. Every flow has a case, so none is ever told as without one.
fn readiness(
    version: &Version,
    own: Option<&str>,
    in_force: Option<&str>,
    references: i64,
) -> Result<Value, Failed> {
    let mut checks = Vec::new();
    let mut check = |is_met: bool, key: &str, code: &str, path: &str, told: &str| {
        checks.push(checked(is_met, key, code, path, told));
    };
    let is_open = matches!(version.lifecycle.as_str(), "draft" | "test");
    let immutable = format!(
        "Only draft or test profiles can be activated from the admin; '{}' is immutable.",
        version.lifecycle
    );
    check(
        is_open,
        "mutable-lifecycle",
        "activation-mutable-lifecycle",
        "lifecycle",
        if is_open {
            "Profile version is in an activation-ready lifecycle."
        } else {
            immutable.as_str()
        },
    );
    let has_contract = version.contract.is_some();
    check(
        has_contract,
        "executable-mapping-contract",
        "activation-executable-mapping-contract",
        "executableMappingContract",
        if has_contract {
            "Executable mapping contract is present."
        } else {
            "Activation requires an executable mapping contract."
        },
    );
    let mut can = list(&version.profile, "capabilities")?.iter();
    let can_import = can.any(|one| one == IMPORT);
    check(
        can_import,
        "import-eligibility",
        "activation-import-eligibility",
        "profile.capabilities",
        if can_import {
            "Profile is eligible for new Source Observation imports."
        } else {
            "Activation requires the source-observation-import capability so new provider imports can use this profile."
        },
    );
    let is_isolated = !calls_providers(&version.fixtures)?;
    check(
        is_isolated,
        "fixture-live-calls",
        "activation-fixture-live-calls",
        "fixtures.liveProviderCallsAllowed",
        if is_isolated {
            "Fixture validation is isolated from live provider calls."
        } else {
            "Fixture validation must not require live provider calls."
        },
    );
    let covering = "activation-fixture-covered-flow";
    let mut lacks_none = true;
    for flow in uncovered(&version.fixtures)? {
        lacks_none = false;
        let path = format!("fixtures.coveredFlows.{flow}");
        let told = format!("Profile fixture contract must cover {flow}.");
        let mut one = checked(false, "fixture-covered-flow", covering, &path, &told);
        one["flow"] = flow.into();
        checks.push(one);
    }
    if lacks_none {
        let told = "All required fixture flows are covered.";
        let path = "fixtures.coveredFlows";
        checks.push(checked(true, "fixture-coverage", covering, path, told));
    }
    // Those of the contract come last, and a review names their place in it alone.
    let faults = faults(version)?;
    let of_contract = version.contract.as_ref().map(contract_faults);
    let of_contract = of_contract.transpose()?.unwrap_or_default().len();
    let of_contract = faults.len() - of_contract;
    checks.extend(faults.iter().enumerate().map(|(at, fault)| {
        let within = if at < of_contract {
            ""
        } else {
            "executableMappingContract."
        };
        let path = format!("{within}{}", fault.path);
        let code = "activation-profile-validation";
        checked(false, "profile-validation", code, &path, &fault.told)
    }));
    let needs_evidence = own.is_some() && in_force.is_some() && own != in_force;
    let evidence = version.migration["evidenceText"].as_str();
    let has_evidence = evidence.is_some_and(|text| !js::trim(text).is_empty());
    let (path, told) = match (needs_evidence, has_evidence) {
        (false, _) => (
            "migrationEvidence",
            "No migration evidence is required for this activation.",
        ),
        (true, false) => (
            "migrationEvidence.evidenceText",
            "Source Observation mapping fingerprint changes require explicit migration evidence before activation.",
        ),
        (true, true) => (
            "migrationEvidence.evidenceText",
            "Migration evidence is recorded for the fingerprint change.",
        ),
    };
    checks.push(checked(
        !needs_evidence || has_evidence,
        "migration-evidence",
        "activation-migration-evidence",
        path,
        told,
    ));
    let groups = by_part(&checks, |_, concept, checks| {
        json!({
            "domainConcept": concept,
            "status": status(checks.iter().copied()),
            "checks": checks,
        })
    });
    Ok(json!({
        "status": status(checks.iter()),
        "checks": checks,
        "groups": groups,
        "requiresMigrationEvidence": needs_evidence,
        "referenceCount": references,
    }))
}

fn status<'a>(mut checks: impl Iterator<Item = &'a Value>) -> &'static str {
    if checks.any(|check| check["status"] == "blocked") {
        "blocked"
    } else {
        "ready"
    }
}

/// `readinessCheck`
fn checked(is_met: bool, key: &str, code: &str, path: &str, told: &str) -> Value {
    let part = part_of(path);
    let words = &WORDS.checks[code];
    json!({
        "checkKey": key,
        "code": code,
        "sectionKey": part,
        "domainConcept": WORDS.concepts.get(part),
        "status": if is_met { "passed" } else { "blocked" },
        "path": path,
        "diagnosticText": told,
        "severity": if is_met { "warning" } else { "error" },
        "remediation": words["remediation"],
        "blockingBehavior": words["blockingBehavior"],
    })
}

/// `sectionKeyForPath`: which part of a version a place belongs to.
fn part_of(path: &str) -> &'static str {
    const PARTS: [(&[&str], &str); 13] = [
        (&["sourceContract"], "source-contract"),
        (&["fixtures"], "fixture-contract"),
        (&["profile.optionQueries"], "provider-options"),
        (
            &["profile.connector", "executableMappingContract.connector"],
            "connector-binding",
        ),
        (
            &[
                "profile.normalizedObservationMapping",
                "profile.catalogFieldMapping",
                "executableMappingContract.normalizedObservation",
                "normalizedObservation.",
            ],
            OBSERVED,
        ),
        (
            &["profile.condition", "conditionCertification"],
            "condition-certification-mapping",
        ),
        (
            &[
                "executableMappingContract.externalReferences",
                "externalReferences",
            ],
            "external-references",
        ),
        (
            &["profile.selectedOptionMapping", "selectedOptions"],
            "selected-options",
        ),
        (
            &[
                "executableMappingContract.referenceHierarchy",
                "referenceHierarchy",
            ],
            "reference-hierarchy",
        ),
        (
            &[
                "executableMappingContract.duplicatePrevention",
                "duplicatePrevention.",
            ],
            "duplicate-prevention",
        ),
        (&["promotionCommandPlan"], "promotion-plan"),
        (&["migrationEvidence"], "migration-evidence"),
        (&["retirementPlan"], "retirement-plan"),
    ];
    const OBSERVED: &str = "normalized-observation";
    const OF_PROFILE: [&str; 3] = [
        "profile.capabilities",
        "profile.supportedScopes",
        "profile.languageOptions",
    ];
    if path.starts_with("ingestionUnit.") {
        return "ingestion-unit-identity";
    }
    if path == "lifecycle" || path == "active" || path.starts_with("authoringAudit") {
        return "profile-lifecycle";
    }
    let starts = |names: &[&str]| names.iter().any(|name| path.starts_with(name));
    if path == "profile.status" || starts(&OF_PROFILE) {
        return "profile-identity";
    }
    if path == "referenceCount" {
        return "retirement-plan";
    }
    let part = PARTS.iter().find(|(names, _)| starts(names));
    part.map_or(OBSERVED, |(_, part)| part)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{lines::sha256, table::Row};

    /// The stored version of a case: a known one with some of its places changed.
    fn version(stored: &Value, patch: &Value) -> Version {
        let mut row = stored.clone();
        for change in patch.as_array().unwrap() {
            let path = change[0].as_str().unwrap();
            let (of, name) = path.rsplit_once('.').unwrap_or(("", path));
            let mut at = &mut row;
            for name in of.split('.').filter(|name| !name.is_empty()) {
                at = &mut at[name];
            }
            let at = at.as_object_mut().unwrap();
            match change.get(1) {
                Some(value) => _ = at.insert(name.into(), value.clone()),
                None => _ = at.shift_remove(name),
            }
        }
        // A column is null where the version has no such part.
        let empty = Value::Null;
        let row: Row = stored
            .as_object()
            .unwrap()
            .keys()
            .map(|name| (name.clone(), row.get(name).unwrap_or(&empty).clone()))
            .collect();
        Version::read(&row).unwrap()
    }

    /// `short` of the test that wrote the cases, of both sides of each change.
    fn shorten(changes: &mut Value) {
        for change in changes.as_array_mut().unwrap() {
            for name in ["candidate", "active"] {
                let Some(value) = change.get_mut(name) else {
                    continue;
                };
                if value.is_object() || value.is_array() {
                    *value = sha256(&js::stringify(value))[..16].into();
                }
            }
        }
    }

    /// `shorter` of the test that wrote the cases.
    fn shorter(value: &Value, first: &Value) -> Value {
        // As texts, so that the order of the members counts.
        let [text, known] = [value, first].map(js::stringify);
        if text == known {
            return "=".into();
        }
        match (value, first) {
            (Value::Array(items), Value::Array(known)) => {
                let told = items
                    .iter()
                    .enumerate()
                    .map(|(at, item)| match known.get(at) {
                        Some(known) => shorter(item, known),
                        None => item.clone(),
                    });
                told.collect()
            }
            (Value::Object(members), Value::Object(known)) => {
                let told = members.iter().map(|(name, item)| match known.get(name) {
                    Some(known) => (name.clone(), shorter(item, known)),
                    None => (name.clone(), item.clone()),
                });
                Value::Object(told.collect())
            }
            _ => value.clone(),
        }
    }

    #[test]
    fn a_version_is_told_as_the_typescript_tells_it() {
        let stored: Value =
            serde_json::from_str(include_str!("authoring/cases/versions.json")).unwrap();
        let cases = include_str!("authoring/cases/models.ndjson");
        assert!(cases.lines().count() > 10);
        let mut first = Value::Null;
        for line in cases.lines() {
            let wanted: Value = serde_json::from_str(line).unwrap();
            let stored = &stored[wanted["of"].as_str().unwrap()];
            let own = version(stored, &wanted["version"]);
            let mut all = vec![own.clone()];
            if !wanted["active"].is_null() {
                all.push(version(stored, &wanted["active"]));
            }
            let mut model = told(&own, &all, wanted["references"].as_i64().unwrap()).unwrap();
            shorten(&mut model["semanticDiff"]["changes"]);
            let parts = model["semanticDiff"]["sections"].as_array_mut().unwrap();
            for part in parts {
                shorten(&mut part["changes"]);
            }
            for name in wanted["model"].as_object().unwrap().keys() {
                let own = &model[name];
                let own = if first.is_null() {
                    own.clone()
                } else {
                    shorter(own, &first[name])
                };
                assert_eq!(
                    own.to_string(),
                    wanted["model"][name].to_string(),
                    "{name} of {}",
                    wanted["name"]
                );
            }
            if first.is_null() {
                first = model;
            }
        }
    }

    #[test]
    fn a_version_without_what_is_listed_of_it_is_not_told() {
        let mut version = crate::profile::tests::version();
        version.profile["languageOptions"] = json!(["en"]);
        assert!(told(&version, &[], 0).is_ok());
        for name in ["capabilities", "supportedScopes", "languageOptions"] {
            let mut version = version.clone();
            version.profile[name] = Value::Null;
            assert!(told(&version, &[], 0).is_err(), "{name}");
        }
        version.fixtures["fixtureRoot"] = Value::Null;
        assert!(told(&version, &[], 0).is_err());
    }
}
