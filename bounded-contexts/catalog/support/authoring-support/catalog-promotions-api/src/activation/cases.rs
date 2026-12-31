//! What the fixtures of a profile say of a version: `providers/provider-profile-contract-harness.ts`.

use super::{is_reader, read};
use chase_sets_api_mounts::{Failed, rows::unread};
use chase_sets_catalog_api::requests::{FLOWS, Fault, Version, contract_faults, is_truthy};
use chase_sets_catalog_integration_jobs_runner::{
    mapping::{self, Diagnostic},
    normalize::{Contract, Observation},
};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::BTreeSet;

/// Each fixture with the case it is for. `native-activation-fixtures.test.ts` writes it.
const FIXTURES: &str = include_str!("fixtures.ndjson");
/// The flow of what is wrong whatever is read.
const OF_PROFILE: &str = "profile";
/// A version by which the native importer could not read a record is not put in force.
const UNREADABLE: &str = "The mapping contract cannot be read.";

/// `CatalogProviderProfileFixtureHarnessFailure`, but for the version.
#[derive(Debug, Clone, PartialEq)]
pub struct Failure {
    pub flow: String,
    pub path: String,
    pub told: String,
}

impl Failure {
    fn new(flow: &str, path: impl Into<String>, told: impl Into<String>) -> Self {
        Self {
            flow: flow.to_owned(),
            path: path.into(),
            told: told.into(),
        }
    }
}

struct Fixture {
    file: String,
    case: Value,
    payload: Value,
}

fn fixtures() -> Result<Vec<Fixture>, Failed> {
    let fixture = |line: &str| {
        let mut line: Value = serde_json::from_str(line).ok()?;
        Some(Fixture {
            file: line["file"].as_str()?.to_owned(),
            case: line["case"].take(),
            payload: line["payload"].take(),
        })
    };
    read(FIXTURES.lines().map(fixture).collect())
}

/// `validateCatalogProviderProfileFixtures` of one version.
pub fn failures(version: &Version, contract: &Value) -> Result<Vec<Failure>, Failed> {
    let unreadable = || Failure::new(OF_PROFILE, "executableMappingContract", UNREADABLE);
    let Ok(faults) = contract_faults(contract) else {
        return Ok(vec![unreadable()]);
    };
    let mut failures: Vec<Failure> = faults
        .into_iter()
        .map(|Fault { path, told, .. }| {
            Failure::new(
                OF_PROFILE,
                format!("executableMappingContract.{path}"),
                told,
            )
        })
        .collect();
    if is_truthy(&version.fixtures["liveProviderCallsAllowed"]) {
        failures.push(Failure::new(
            OF_PROFILE,
            "fixtures.liveProviderCallsAllowed",
            "Fixture harness forbids live provider calls.",
        ));
    }
    let reads = is_reader(contract)
        .then(|| Contract::read(contract).filter(|_| is_planned_readably(contract)));
    if let Some(None) = reads {
        failures.push(unreadable());
        return Ok(failures);
    }
    let run = Run {
        fixtures: &fixtures()?,
        root: read(version.fixtures["fixtureRoot"].as_str())?,
        contract,
        reads: reads.flatten(),
    };
    let mut sets = sets(run.fixtures, version).into_iter();
    let first = run.of_set(&sets.next().unwrap_or_default())?;
    if first.is_empty() {
        return Ok(failures);
    }
    // A version has to meet one set in full. Where it meets none, the failures of the first are told.
    for set in sets {
        if run.of_set(&set)?.is_empty() {
            return Ok(failures);
        }
    }
    failures.extend(first);
    Ok(failures)
}

/// Whether each expression can be read by which duplicates are found and commands are filled. An import
/// does not go by them, but a promotion does.
fn is_planned_readably(contract: &Value) -> bool {
    let duplicates = &contract["duplicatePrevention"];
    let all = |list: &Value, is_read: fn(&Value) -> bool| {
        list.as_array().is_some_and(|list| list.iter().all(is_read))
    };
    mapping::listed(&duplicates["mergeCandidateEvidence"]).is_some()
        && all(&duplicates["identityRules"], |rule| {
            mapping::listed(&rule["evidence"]).is_some()
        })
        && all(&contract["promotionCommandPlan"]["commands"], |command| {
            mapping::named(&command["inputs"]).is_some()
        })
}

/// `fixtureCaseSetsForVersion`: the cases of the version, or else those of each version of its profile
/// that has some, the newest first.
fn sets<'a>(fixtures: &'a [Fixture], version: &Version) -> Vec<Vec<&'a Value>> {
    let same = |one: &str, other: &str| small(one) == small(other);
    let of_profile = |case: &&Value| {
        let is = |member: &str, wanted: &str| {
            let said = said(case, member).filter(|said| !small(said).is_empty());
            said.is_none_or(|said| same(said, wanted))
        };
        same(
            said(case, "providerKey").unwrap_or_default(),
            &version.provider,
        ) && is("profileKey", &version.profile_key)
            && is("ingestionUnitKey", &version.unit.key)
    };
    let named = |case: &Value| said(case, "profileVersion").unwrap_or_default().to_owned();
    let cases = fixtures.iter().map(|fixture| &fixture.case);
    let cases: Vec<&Value> = cases.filter(of_profile).collect();
    let of = |name: &str, cases: &[&'a Value]| -> Vec<&'a Value> {
        let cases = cases.iter().copied();
        cases.filter(|case| named(case) == name).collect()
    };
    let own = of(&version.version, &cases);
    if !own.is_empty() {
        return vec![own];
    }
    let has_key =
        |case: &&Value| said(case, "profileKey").is_some_and(|key| !small(key).is_empty());
    let cases: Vec<&Value> = cases.into_iter().filter(has_key).collect();
    let versions: BTreeSet<String> = cases.iter().map(|case| named(case)).collect();
    versions.iter().rev().map(|name| of(name, &cases)).collect()
}

struct Run<'a> {
    fixtures: &'a [Fixture],
    /// Where the version says its fixtures are.
    root: &'a str,
    contract: &'a Value,
    /// None for a contract that reads no records.
    reads: Option<Contract>,
}

impl Run<'_> {
    /// `validateFixtureCaseSet`
    fn of_set(&self, cases: &[&Value]) -> Result<Vec<Failure>, Failed> {
        let covers = |flow: &&str| cases.iter().any(|case| said(case, "flow") == Some(flow));
        let missing = FLOWS.iter().filter(|flow| !covers(flow));
        let mut failures: Vec<Failure> = missing
            .map(|flow| {
                let path = format!("fixtures.coveredFlows.{flow}");
                Failure::new(
                    OF_PROFILE,
                    path,
                    format!("Missing fixture case for {flow}."),
                )
            })
            .collect();
        for case in cases {
            self.of_case(case, &mut failures)?;
        }
        Ok(failures)
    }

    /// `validateFixtureCase`
    fn of_case(&self, case: &Value, failures: &mut Vec<Failure>) -> Result<(), Failed> {
        let flow = read(said(case, "flow"))?;
        let mut fails = |path: &str, told: String| failures.push(Failure::new(flow, path, told));
        let name = read(said(case, "payloadFile"))?;
        let file = joined(self.root, name);
        let Some(fixture) = self.fixtures.iter().find(|one| one.file == file) else {
            let told = format!("The fixture {name} cannot be read there.");
            fails("fixtures.fixtureRoot", told);
            return Ok(());
        };
        let mut secrets = Vec::new();
        find_secrets(&fixture.payload, "payload", &mut secrets);
        for path in secrets {
            let told = "Fixture payload includes secret, seller, price, or inventory evidence.";
            fails(&path, told.to_owned());
        }

        let mut told = Vec::new();
        let observation = match &self.reads {
            Some(reads) => reads
                .mapped(&fixture.payload, &mut told)
                .map_err(|_| unread())?,
            None => {
                let words = "Profile version does not have an executable Source Observation mapping contract.";
                told.push(Diagnostic::open("executableMappingContract".into(), words));
                None
            }
        };
        let status = if observation.is_some() {
            "completed"
        } else {
            "blocked"
        };
        let expected = read(said(case, "expectedStatus"))?;
        if status != expected {
            fails("status", format!("Expected {expected} but got {status}."));
        }
        let expected = paths(case, "expectedDiagnosticPaths");
        for path in &expected {
            if !told.iter().any(|one| one.path == *path) {
                fails(path, "Expected diagnostic path was not reported.".into());
            }
        }
        for one in told
            .iter()
            .filter(|one| !expected.contains(&one.path.as_str()))
        {
            fails(&one.path, one.text.clone());
        }
        if let Some(expected) = case.get("expectedObservation") {
            of_observation(expected, observation.as_ref(), &mut fails)?;
        }
        self.of_evidence(case, &mut fails)?;
        self.of_duplicates(case, &mut fails)?;
        self.of_commands(case, &mut fails)
    }

    /// What the contract says at a path, which one that reads no records does not.
    fn said(&self, path: [&str; 2]) -> &Value {
        match self.reads {
            Some(_) => &self.contract[path[0]][path[1]],
            None => &Value::Null,
        }
    }

    /// `evidencePathFailures`: whatever an expression comes to, its place is evidence.
    fn of_evidence(
        &self,
        case: &Value,
        fails: &mut impl FnMut(&str, String),
    ) -> Result<(), Failed> {
        for (member, part, kind) in [
            (
                "expectedHashEvidencePaths",
                "normalizedObservation",
                "hashMaterial",
            ),
            (
                "expectedMergeEvidencePaths",
                "duplicatePrevention",
                "mergeCandidateEvidence",
            ),
        ] {
            let count = self.listed([part, kind])?.len();
            let known: Vec<String> = (0..count).map(|n| format!("{part}.{kind}.{n}")).collect();
            for path in paths(case, member) {
                if !known.iter().any(|known| known == path) {
                    fails(path, format!("Missing {kind} evidence."));
                }
            }
        }
        Ok(())
    }

    /// The members of a list of the contract.
    fn listed(&self, path: [&str; 2]) -> Result<&[Value], Failed> {
        match self.said(path) {
            Value::Null if self.reads.is_none() => Ok(&[]),
            list => Ok(read(list.as_array())?),
        }
    }

    /// `duplicatePreventionFailures`
    fn of_duplicates(
        &self,
        case: &Value,
        fails: &mut impl FnMut(&str, String),
    ) -> Result<(), Failed> {
        let Some(expected) = case.get("expectedDuplicatePrevention") else {
            return Ok(());
        };
        let part = "duplicatePrevention";
        for member in [
            "ambiguousCandidatePolicy",
            "replayPolicy",
            "exactExternalCatalogItemReferencesFirst",
        ] {
            let Some(wanted) = expected.get(member) else {
                continue;
            };
            let is_met = match self.reads {
                Some(_) => self.contract[part].get(member) == Some(wanted),
                None => *wanted == Value::Bool(false),
            };
            if !is_met {
                fails(
                    &format!("{part}.{member}"),
                    format!("Expected {}.", shown(wanted)),
                );
            }
        }
        let rules = self.listed([part, "identityRules"])?;
        for wanted in listed(expected, "rulePolicies") {
            let key = read(said(wanted, "ruleKey"))?;
            let policy = read(said(wanted, "candidatePolicy"))?;
            let rule = rules.iter().find(|rule| said(rule, "ruleKey") == Some(key));
            let Some(rule) = rule else {
                fails(&format!("{part}.identityRules"), format!("Missing {key}."));
                continue;
            };
            if said(rule, "candidatePolicy") != Some(policy) {
                let path = format!("{part}.identityRules.{key}.candidatePolicy");
                fails(&path, format!("Expected {policy}."));
            }
        }
        Ok(())
    }

    /// `promotionCommandFailures`
    fn of_commands(
        &self,
        case: &Value,
        fails: &mut impl FnMut(&str, String),
    ) -> Result<(), Failed> {
        let commands = self.listed(["promotionCommandPlan", "commands"])?;
        let is_planned = |name: &str| {
            let mut commands = commands.iter();
            commands.any(|command| said(command, "commandName") == Some(name))
        };
        let path = "promotionCommandPlan.commands";
        for name in paths(case, "expectedPromotionCommands") {
            if !is_planned(name) {
                fails(path, format!("Missing {name}."));
            }
        }
        for name in paths(case, "forbiddenPromotionCommands") {
            if is_planned(name) {
                fails(path, format!("Forbidden {name} was planned."));
            }
        }
        let has_input = |path: &str| {
            commands.iter().any(|command| {
                let name = said(command, "commandName").unwrap_or_default();
                let input = path
                    .strip_prefix(name)
                    .and_then(|path| path.strip_prefix('.'));
                input.is_some_and(|input| command["inputs"].get(input).is_some())
            })
        };
        for path in paths(case, "expectedPromotionInputPaths") {
            if !has_input(path) {
                fails(path, "Missing promotion command input evidence.".into());
            }
        }
        Ok(())
    }
}

/// `observationFailures`
fn of_observation(
    expected: &Value,
    observation: Option<&Observation>,
    fails: &mut impl FnMut(&str, String),
) -> Result<(), Failed> {
    let Some(observation) = observation else {
        let told = "Expected an observation but normalization was blocked.";
        fails("observation", told.into());
        return Ok(());
    };
    let facts = &observation.normalized;
    if let Some(external) = said(expected, "externalKey")
        && observation.external != external
    {
        fails(
            "sourceObservation.externalKey",
            format!("Expected {external}."),
        );
    }
    if let Some(kind) = said(expected, "normalizedKind")
        && said(facts, "kind") != Some(kind)
    {
        fails("normalized.kind", format!("Expected {kind}."));
    }
    let fields = expected.get("normalizedFields").and_then(Value::as_object);
    for (path, wanted) in fields.into_iter().flatten() {
        let (wanted, found) = (js::stringify(wanted), at(facts, path).map(js::stringify));
        if found.as_ref() != Some(&wanted) {
            let found = found.as_deref().unwrap_or("undefined");
            let told = format!("Expected {wanted} but got {found}.");
            fails(&format!("normalized.{path}"), told);
        }
    }
    let is = |one: &&Value, other: &Value| {
        ["providerKey", "externalKey"]
            .iter()
            .all(|member| one.get(member) == other.get(member))
    };
    let missing = |wanted: &Value| {
        let [provider, external] =
            ["providerKey", "externalKey"].map(|member| said(wanted, member).unwrap_or_default());
        format!("Missing {provider}:{external}.")
    };
    let items = "externalCatalogItemReferences";
    for wanted in listed(expected, items) {
        if !listed(facts, items).iter().any(|one| is(&one, wanted)) {
            fails(&format!("normalized.{items}"), missing(wanted));
        }
    }
    let products = "externalProductReferences";
    for wanted in listed(expected, products) {
        let found = listed(facts, products).iter().find(|one| is(one, wanted));
        let Some(found) = found else {
            fails(&format!("normalized.{products}"), missing(wanted));
            continue;
        };
        for option in listed(wanted, "selectedOptions") {
            let has = |one: &Value, member: &str, other: &str| {
                let value = one.get(member).or_else(|| one.get(other));
                value == option.get(member)
            };
            let is_there = listed(found, "selectedOptions").iter().any(|one| {
                has(one, "dimensionKey", "dimensionId")
                    && has(one, "optionKey", "optionId")
                    && has(one, "providerValue", "providerValue")
            });
            if !is_there {
                let external = read(said(wanted, "externalKey"))?;
                let [dimension, value] = ["dimensionKey", "providerValue"]
                    .map(|member| said(option, member).unwrap_or_default());
                fails(
                    &format!("normalized.{products}.{external}.selectedOptions"),
                    format!("Missing {dimension}:{value}."),
                );
            }
        }
    }
    Ok(())
}

fn small(text: &str) -> String {
    js::trim(text).to_lowercase()
}

fn said<'a>(of: &'a Value, member: &str) -> Option<&'a str> {
    of.get(member)?.as_str()
}

fn listed<'a>(of: &'a Value, member: &str) -> &'a [Value] {
    let list = of.get(member).and_then(Value::as_array);
    list.map_or(&[], Vec::as_slice)
}

/// The texts of a list, each once.
fn paths<'a>(case: &'a Value, member: &str) -> Vec<&'a str> {
    let mut paths = Vec::new();
    for path in listed(case, member).iter().filter_map(Value::as_str) {
        if !paths.contains(&path) {
            paths.push(path);
        }
    }
    paths
}

fn shown(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        value => js::stringify(value),
    }
}

/// `readPath`
fn at<'a>(facts: &'a Value, path: &str) -> Option<&'a Value> {
    if path == "." {
        return Some(facts);
    }
    path.split('.').try_fold(facts, |value, step| match value {
        Value::Array(items) => items.get(step.parse::<usize>().ok()?),
        value => value.get(step),
    })
}

/// `path.join`
fn joined(root: &str, file: &str) -> String {
    let mut parts = Vec::new();
    for part in root.split('/').chain(file.split('/')) {
        match part {
            "" | "." => {}
            ".." => _ = parts.pop(),
            part => parts.push(part),
        }
    }
    parts.join("/")
}

/// `secretFailures`: what a fixture has no business to hold.
fn find_secrets(value: &Value, path: &str, found: &mut Vec<String>) {
    const SECRET: [&str; 8] = [
        "cookie",
        "auth",
        "secret",
        "token",
        "password",
        "seller",
        "price",
        "inventory",
    ];
    // A fixture may say that it was left out.
    let is_allowed = |path: &str| {
        let mut names = ["price", "inventory", "seller"].iter();
        names.any(|name| path.contains(&format!("sourcePayload.excludedEvidence.{name}")))
    };
    match value {
        Value::Array(items) => {
            for (n, item) in items.iter().enumerate() {
                find_secrets(item, &format!("{path}.{n}"), found);
            }
        }
        Value::Object(members) => {
            for (name, value) in members {
                let path = format!("{path}.{name}");
                let small = name.to_lowercase();
                if SECRET.iter().any(|secret| small.contains(secret)) && !is_allowed(&path) {
                    found.push(path.clone());
                }
                find_secrets(value, &path, found);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_set_of_cases_has_each_flow_and_no_secret() {
        let fixtures = fixtures().unwrap();
        let mut sets: Vec<(Vec<&str>, Vec<&str>)> = Vec::new();
        for Fixture {
            file,
            case,
            payload,
        } in &fixtures
        {
            assert!(file.ends_with(&format!("/{}", said(case, "payloadFile").unwrap())));
            let members = [
                "providerKey",
                "profileKey",
                "ingestionUnitKey",
                "profileVersion",
            ];
            let key = members.map(|member| said(case, member).unwrap_or_default());
            // The profile of a version is what its copies find the cases by.
            assert!(
                key.iter().all(|part| !part.is_empty()) || key[2].is_empty(),
                "{key:?}"
            );
            assert!(!key[1].is_empty(), "{key:?}");
            let flow = said(case, "flow").unwrap();
            match sets.iter_mut().find(|(known, _)| known[..] == key) {
                Some((_, flows)) => flows.push(flow),
                None => sets.push((key.to_vec(), vec![flow])),
            }
            let mut secrets = Vec::new();
            find_secrets(payload, "payload", &mut secrets);
            assert_eq!(secrets, Vec::<String>::new(), "{file}");
        }
        assert!(sets.len() > 20);
        for (key, flows) in sets {
            assert_eq!(flows, FLOWS, "{key:?}");
        }
    }

    #[test]
    fn a_fixture_is_found_where_its_version_says_it_is() {
        assert_eq!(joined("a/b/", "c.json"), "a/b/c.json");
        assert_eq!(joined("./a//x/../b", "c.json"), "a/b/c.json");
    }

    #[test]
    fn a_path_leads_through_lists_and_members() {
        let facts = json!({ "a": [{ "b": null }], "c": "d" });
        assert_eq!(at(&facts, "a.0.b"), Some(&Value::Null));
        assert_eq!(at(&facts, "."), Some(&facts));
        for path in ["a.1", "a.b", "c.0", "", "a.0.b.c"] {
            assert_eq!(at(&facts, path), None, "{path}");
        }
    }

    #[test]
    fn a_secret_is_known_by_its_name_unless_it_says_what_was_left_out() {
        let mut found = Vec::new();
        let payload = json!({
            "authToken": [{ "sellerId": 1 }],
            "sourcePayload": { "excludedEvidence": { "prices": { "low": 1 }, "cookies": 1 } },
            "PRICE": null,
        });
        find_secrets(&payload, "payload", &mut found);
        assert_eq!(
            found,
            [
                "payload.authToken",
                "payload.authToken.0.sellerId",
                "payload.sourcePayload.excludedEvidence.cookies",
                "payload.PRICE",
            ]
        );
    }
}
