//! One version of how the Catalog reads a provider, as it is stored and as an operator reviews it.
//! `providers/provider-integration-profile-store.ts` and `provider-profile-review.ts`.

use crate::{
    Stop,
    lines::sha256,
    order,
    profile_rules::{Fault, faults},
    sent::as_written,
    table::Row,
};
use chase_sets_api_mounts::{Answer, Failed, Query, rows::unread};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::borrow::Cow;

/// `of.name`: None where it is undefined. What reads a member of nothing throws, and so does this.
pub fn member<'a>(of: &'a Value, name: &str) -> Result<Option<&'a Value>, Failed> {
    if of.is_null() {
        return Err(unread());
    }
    Ok(of.get(name))
}

/// A member that has to be there, because its own members are read.
pub fn inner<'a>(of: &'a Value, name: &str) -> Result<&'a Value, Failed> {
    given(of, name)?.ok_or_else(unread)
}

/// `of.name ?? undefined`
pub fn given<'a>(of: &'a Value, name: &str) -> Result<Option<&'a Value>, Failed> {
    Ok(member(of, name)?.filter(|value| !value.is_null()))
}

pub fn text<'a>(of: &'a Value, name: &str) -> Result<&'a str, Failed> {
    inner(of, name)?.as_str().ok_or_else(unread)
}

pub fn list<'a>(of: &'a Value, name: &str) -> Result<&'a [Value], Failed> {
    let list = inner(of, name)?.as_array().ok_or_else(unread)?;
    Ok(list)
}

/// `of.name === wanted`
pub fn is(of: &Value, name: &str, wanted: &str) -> Result<bool, Failed> {
    Ok(member(of, name)?.is_some_and(|value| value == wanted))
}

pub fn or_null(value: Option<&Value>) -> Value {
    value.cloned().unwrap_or_default()
}

/// Whether JavaScript takes a value for true.
pub fn is_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

/// `value.trim().toLowerCase()`
pub fn lowered(text: &str) -> String {
    js::trim(text).to_lowercase()
}

/// What a profile takes in: `provider:domain:form:purpose`.
#[derive(Clone, Debug, PartialEq)]
pub struct Unit {
    pub key: String,
    pub provider: String,
    pub domain: String,
    pub form: String,
    /// A key may leave it out.
    pub purpose: Option<String>,
}

/// What a unit is for whose key does not say so.
pub const IMPORT: &str = "source-observation-import";

impl Unit {
    /// `parseCatalogIntegrationUnitKey`
    pub fn parse(key: &str) -> Option<Self> {
        let segments: Vec<&str> = key.split(':').collect();
        let (provider, domain, form, purpose) = match segments[..] {
            [provider, domain, form] => (provider, domain, form, None),
            [provider, domain, form, ""] => (provider, domain, form, None),
            [provider, domain, form, purpose] => (provider, domain, form, Some(purpose)),
            _ => return None,
        };
        let mut all = [provider, domain, form].into_iter().chain(purpose);
        all.all(is_segment).then(|| Self {
            key: key.to_owned(),
            provider: provider.to_owned(),
            domain: domain.to_owned(),
            form: form.to_owned(),
            purpose: purpose.map(str::to_owned),
        })
    }

    /// The purpose the stored version is given with the unit.
    pub fn purpose(&self) -> &str {
        self.purpose.as_deref().unwrap_or(IMPORT)
    }

    /// The members of an `ingestionUnitIdentity` that say the same.
    pub fn members(&self) -> [(&'static str, &str); 5] {
        [
            ("unitKey", &self.key),
            ("providerKey", &self.provider),
            ("productDomain", &self.domain),
            ("productForm", &self.form),
            ("ingestionPurpose", self.purpose()),
        ]
    }
}

/// `^[a-z0-9]+(?:-[a-z0-9]+)*$`
fn is_segment(text: &str) -> bool {
    text.split('-').all(|part| {
        let mut bytes = part.bytes();
        !part.is_empty() && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Version {
    pub provider: String,
    pub profile_key: String,
    pub version: String,
    pub unit: Unit,
    pub lifecycle: String,
    pub active: bool,
    pub profile: Value,
    pub source: Value,
    pub fixtures: Value,
    /// Null where there is none, as the two at the end are.
    pub retirement: Value,
    /// How a payload is read, for a version that can read one.
    pub contract: Option<Value>,
    pub migration: Value,
    pub audit: Value,
}

/// The columns `Version::read` reads.
pub const COLUMNS: &str = "provider_key, profile_key, profile_version, ingestion_unit_key, lifecycle, active, profile_json, source_contract_json, fixture_contract_json, retirement_plan_json, executable_mapping_contract_json, migration_evidence_json, authoring_audit_json";

impl Version {
    /// `rowToProfileVersion`. A unit is stored with every version that is written.
    pub fn read(row: &Row) -> Result<Self, Failed> {
        let text = |name: &str| row[name].as_str().map(str::to_owned).ok_or_else(unread);
        let optional = |name: &str| {
            let value = Some(&row[name]).filter(|value| is_truthy(Some(value)));
            value.map(stored).transpose()
        };
        Ok(Self {
            provider: text("provider_key")?,
            profile_key: text("profile_key")?,
            version: text("profile_version")?,
            unit: Unit::parse(&text("ingestion_unit_key")?).ok_or_else(unread)?,
            lifecycle: text("lifecycle")?,
            active: row["active"].as_bool().ok_or_else(unread)?,
            profile: stored(&row["profile_json"])?,
            source: stored(&row["source_contract_json"])?,
            fixtures: stored(&row["fixture_contract_json"])?,
            retirement: optional("retirement_plan_json")?.unwrap_or_default(),
            contract: optional("executable_mapping_contract_json")?
                .filter(|contract| is_truthy(Some(contract))),
            migration: optional("migration_evidence_json")?.unwrap_or_default(),
            audit: optional("authoring_audit_json")?.unwrap_or_default(),
        })
    }

    /// The same version at another point of its life, which how it reads a payload says too.
    pub fn at(mut self, lifecycle: &str) -> Self {
        lifecycle.clone_into(&mut self.lifecycle);
        self.active = lifecycle == "active";
        self.contract_says("lifecycle", lifecycle);
        self
    }

    pub fn contract_says(&mut self, name: &str, value: &str) {
        if let Some(Value::Object(contract)) = &mut self.contract {
            contract.insert(name.into(), value.into());
        }
    }

    /// `catalogProviderProfileVersionsCompete`: only one of the two can be active.
    pub fn competes_with(&self, other: &Self) -> bool {
        lowered(&self.provider) == lowered(&other.provider)
            && (self.profile_key == other.profile_key || self.unit.key == other.unit.key)
    }

    pub fn is_same(&self, other: &Self) -> bool {
        self.version == other.version
            && self.profile_key == other.profile_key
            && self.unit.key == other.unit.key
    }
}

/// A column of JSON. One that holds a text holds JSON in it.
pub fn stored(value: &Value) -> Result<Value, Failed> {
    let value = match value {
        Value::String(text) => Cow::Owned(serde_json::from_str(text).map_err(|_| unread())?),
        value => Cow::Borrowed(value),
    };
    Ok(as_written(&value))
}

/// Which of the versions with one name is meant, for a provider that has several.
#[derive(Default)]
pub struct Selector {
    profile: String,
    unit: String,
}

impl Selector {
    pub fn of(query: &Query) -> Self {
        let said = |name| query.decoded(name);
        Self {
            profile: lowered(said("profileKey").unwrap_or_default()),
            unit: lowered(
                said("ingestionUnitKey")
                    .or_else(|| said("unitKey"))
                    .unwrap_or_default(),
            ),
        }
    }

    /// By what somebody already knows of the version.
    pub fn named(profile_key: Option<&str>, unit_key: Option<&str>) -> Self {
        Self {
            profile: lowered(profile_key.unwrap_or_default()),
            unit: lowered(unit_key.unwrap_or_default()),
        }
    }

    fn takes(&self, version: &Version) -> bool {
        (self.profile.is_empty() || lowered(&version.profile_key) == self.profile)
            && (self.unit.is_empty() || lowered(&version.unit.key) == self.unit)
    }

    /// `selectProfileVersion`. `provider` is as the path has it, and a name that several have is
    /// refused.
    pub fn select(
        &self,
        versions: &[Version],
        provider: &str,
        version: &str,
    ) -> Result<Option<Version>, Stop> {
        let version = js::trim(version);
        let taken = versions.iter();
        let taken = taken.filter(|one| one.version == version && self.takes(one));
        let taken: Vec<&Version> = taken.collect();
        if taken.len() < 2 {
            return Ok(taken.first().map(|one| (*one).clone()));
        }
        let options = taken.iter().map(|one| {
            let key = &one.unit.key;
            format!(
                "{}/{}@{} ({key})",
                one.provider, one.profile_key, one.version
            )
        });
        let told = format!(
            "Catalog provider '{}' has multiple profile units for version '{version}'. Select a profileKey or ingestionUnitKey. Versions: {}.",
            lowered(provider),
            options.collect::<Vec<_>>().join(", ")
        );
        let answer = Answer::error(StatusCode::CONFLICT, "profile_version_ambiguous", &told);
        Err(Stop::Told(answer))
    }
}

/// An object, and which of its members are undefined.
pub type Members = (Value, Vec<&'static str>);

pub fn members<const N: usize>(all: [(&'static str, Option<Value>); N]) -> Members {
    let (mut object, mut missing) = (Map::new(), Vec::new());
    for (name, value) in all {
        match value {
            Some(value) => _ = object.insert(name.into(), value),
            None => missing.push(name),
        }
    }
    (object.into(), missing)
}

/// What an operator edits together, by the name of its form, and what is stored of it now.
pub fn editable(version: &Version) -> Result<[(&'static str, Value); 15], Failed> {
    let profile = &version.profile;
    let of_profile = |name: &str| Ok::<_, Failed>(member(profile, name)?.cloned());
    let of_contract = |name: &str| {
        let value = version.contract.as_ref().and_then(|one| one.get(name));
        Some(or_null(value))
    };
    Ok([
        (
            "basics",
            members([
                ("lifecycle", Some(version.lifecycle.clone().into())),
                ("displayName", of_profile("displayName")?),
                ("status", of_profile("status")?),
                ("capabilities", of_profile("capabilities")?),
                ("supportedScopes", of_profile("supportedScopes")?),
                ("languageOptions", of_profile("languageOptions")?),
                ("mappingDisplayName", of_contract("displayName")),
            ]),
        ),
        (
            "provider-options",
            members([("optionQueries", of_profile("optionQueries")?)]),
        ),
        (
            "connector",
            members([
                ("connector", of_profile("connector")?),
                ("mappingConnector", of_contract("connector")),
            ]),
        ),
        (
            "catalog-field-mapping",
            members([("catalogFieldMapping", of_profile("catalogFieldMapping")?)]),
        ),
        (
            "source-contract",
            members([
                ("sourceContract", Some(version.source.clone())),
                ("mappingSourceContract", of_contract("sourceContract")),
            ]),
        ),
        (
            "fixtures",
            members([
                ("fixtures", Some(version.fixtures.clone())),
                ("mappingFixtures", of_contract("fixtures")),
            ]),
        ),
        (
            "source-observation",
            members([("sourceObservation", of_contract("sourceObservation"))]),
        ),
        (
            "normalized-observation",
            members([
                (
                    "normalizedObservationMapping",
                    of_profile("normalizedObservationMapping")?,
                ),
                (
                    "normalizedObservationContract",
                    of_contract("normalizedObservation"),
                ),
            ]),
        ),
        (
            "external-references",
            members([
                (
                    "externalReferenceExtractionRules",
                    of_profile("externalReferenceExtractionRules")?,
                ),
                (
                    "externalReferenceContracts",
                    of_contract("externalReferences"),
                ),
            ]),
        ),
        (
            "selected-options",
            members([(
                "selectedOptionMapping",
                Some(or_null(profile.get("selectedOptionMapping"))),
            )]),
        ),
        (
            "reference-hierarchy",
            members([
                (
                    "referenceHierarchyMapping",
                    of_profile("referenceHierarchyMapping")?,
                ),
                (
                    "referenceHierarchyContracts",
                    of_contract("referenceHierarchy"),
                ),
            ]),
        ),
        (
            "duplicate-prevention",
            members([
                (
                    "duplicatePreventionMapping",
                    of_profile("duplicatePreventionMapping")?,
                ),
                ("ambiguityRules", of_profile("ambiguityRules")?),
                (
                    "duplicatePreventionContract",
                    of_contract("duplicatePrevention"),
                ),
            ]),
        ),
        (
            "promotion-plan",
            members([("promotionCommandPlan", of_contract("promotionCommandPlan"))]),
        ),
        (
            "retirement-plan",
            members([("retirementPlan", Some(version.retirement.clone()))]),
        ),
        (
            "migration-evidence",
            members([("migrationEvidence", Some(version.migration.clone()))]),
        ),
    ]
    .map(|(name, (state, _))| (name, state)))
}

/// What a part's stored values are told apart by.
pub fn revision(state: &Value) -> String {
    format!("sha256:{}", sha256(&stable(state)))
}

/// `sourceMappingFingerprint`: what tells apart how two versions read their records. None for one that
/// reads none.
pub fn stored_mapping(version: &Version) -> Option<String> {
    let contract = version.contract.as_ref()?;
    is_truthy(contract.get("sourceObservation")).then(|| mapping(contract))
}

/// The same as an impact tells it: None for a contract without a member for either side.
pub fn stored_reading(version: &Version) -> Option<String> {
    let contract = version.contract.as_ref()?;
    let has = |name: &str| contract.get(name).is_some();
    (has("sourceObservation") && has("normalizedObservation")).then(|| mapping(contract))
}

/// `catalogProviderSourceMappingFingerprint`
fn mapping(contract: &Value) -> String {
    let of_contract = |name: &'static str| (name, contract.get(name).cloned());
    let (mapping, _) = members([
        of_contract("providerKey"),
        of_contract("profileKey"),
        of_contract("profileVersion"),
        of_contract("sourceObservation"),
        of_contract("normalizedObservation"),
        ("naturalKeyNormalization", Some(natural_keys())),
        of_contract("externalReferences"),
        of_contract("duplicatePrevention"),
    ]);
    sha256(&js::stringify(&mapping))
}

/// `catalogNaturalKeyNormalizationContract`
fn natural_keys() -> Value {
    json!({
        "version": 1,
        "fields": {
            "setCode": "trim and lowercase",
            "collectorNumber": "trim and remove leading zeroes from numeric-only values",
            "cardNumber": "trim and remove leading zeroes from numeric-only values",
            "languageCode": "BCP-47",
            "providerKey": "trim and lowercase",
            "externalKey": "trim and preserve provider-issued casing and formatting",
        },
        "paddingPolicy": "Numeric-only card and collector numbers use their unpadded form. Alphanumeric or composite numbers remain provider/game significant.",
    })
}

/// `stableJsonStringify` of `source-observation-job-serialization.ts`
fn stable(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let items: Vec<String> = items.iter().map(stable).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(members) => {
            let mut members: Vec<_> = members.iter().collect();
            members.sort_by(|(left, _), (right, _)| order::compare(left, right));
            let members = members.into_iter();
            let members = members.map(|(name, value)| {
                let name = js::stringify(&name.as_str().into());
                format!("{name}:{}", stable(value))
            });
            format!("{{{}}}", members.collect::<Vec<_>>().join(","))
        }
        value => js::stringify(value),
    }
}

/// `toSourceOptionKind`
fn option_kind(query: &Value) -> Result<Value, Failed> {
    let parent = given(query, "parentValue")?;
    let of_parent = |name: &str| parent.and_then(|parent| parent.get(name));
    let synonyms = given(query, "queryKeySynonyms")?;
    let required = of_parent("required").filter(|value| !value.is_null());
    let (told, _) = members([
        ("queryKind", member(query, "queryKind")?.cloned()),
        (
            "queryKeySynonyms",
            Some(synonyms.cloned().unwrap_or_else(|| json!([]))),
        ),
        ("displayName", member(query, "displayName")?.cloned()),
        ("scope", member(query, "scope")?.cloned()),
        ("parentScope", member(query, "parentScope")?.cloned()),
        (
            "parentRequired",
            Some(required.cloned().unwrap_or(Value::Bool(false))),
        ),
        ("parentValueKind", Some(or_null(of_parent("valueKind")))),
        (
            "parentDiagnosticText",
            Some(or_null(of_parent("diagnosticText"))),
        ),
    ]);
    Ok(told)
}

/// `toProfileVersionReview`. `references` is how many observations were read with the version, which
/// only the list says.
pub fn told(version: &Version, references: i64) -> Result<Value, Failed> {
    let faults = faults(version)?;
    let profile = &version.profile;
    let of_profile = |name: &str| Ok::<_, Failed>(member(profile, name)?.cloned());
    let contract = version.contract.as_ref();
    let output = match contract {
        Some(contract) => given(inner(contract, "normalizedObservation")?, "outputKind")?,
        None => None,
    };
    let options = list(profile, "optionQueries")?.iter().map(option_kind);
    let revisions = editable(version)?;
    let revisions = revisions.map(|(name, state)| (name.to_owned(), revision(&state).into()));
    let (told, _) = members([
        ("providerKey", Some(version.provider.clone().into())),
        ("profileKey", Some(version.profile_key.clone().into())),
        ("profileVersion", Some(version.version.clone().into())),
        ("ingestionUnitKey", Some(version.unit.key.clone().into())),
        ("displayName", of_profile("displayName")?),
        ("lifecycle", Some(version.lifecycle.clone().into())),
        ("active", Some(version.active.into())),
        ("status", of_profile("status")?),
        (
            "connectorKind",
            member(inner(profile, "connector")?, "kind")?.cloned(),
        ),
        ("profile", Some(profile.clone())),
        ("sourceContract", Some(version.source.clone())),
        ("fixtures", Some(version.fixtures.clone())),
        ("retirementPlan", Some(version.retirement.clone())),
        ("executableMappingContract", contract.cloned()),
        ("referenceCount", Some(references.into())),
        ("capabilities", of_profile("capabilities")?),
        ("supportedScopes", of_profile("supportedScopes")?),
        ("languageOptions", of_profile("languageOptions")?),
        (
            "sourceOptionKinds",
            Some(options.collect::<Result<_, _>>()?),
        ),
        (
            "mappingOutputKind",
            Some(output.cloned().unwrap_or_else(|| "unknown".into())),
        ),
        (
            "hasExecutableMappingContract",
            Some(contract.is_some().into()),
        ),
        ("migrationEvidence", Some(version.migration.clone())),
        ("authoringAudit", Some(version.audit.clone())),
        (
            "sectionFingerprints",
            Some(Value::Object(revisions.into_iter().collect())),
        ),
        (
            "validation",
            Some(json!({
                "status": if faults.is_empty() { "valid" } else { "invalid" },
                "diagnostics": faults.iter().map(Fault::told).collect::<Vec<_>>(),
            })),
        ),
    ]);
    Ok(told)
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A version of TCGdex for tests, with a contract that says nothing wrong.
    pub fn version() -> Version {
        let unit = "tcgdex:pokemon:single-card:source-observation-import";
        let flows = json!({
            "fixtureRoot": "fixtures",
            "coveredFlows": crate::profile_rules::FLOWS,
            "liveProviderCallsAllowed": false,
        });
        let fact = json!({
            "uses": ["normalized-observation"], "owner": "catalog", "redaction": "none",
            "selector": { "kind": "path", "path": "name" },
        });
        let row = json!({
            "provider_key": "tcgdex",
            "profile_key": "tcgdex-card",
            "profile_version": "2026-01",
            "ingestion_unit_key": unit,
            "lifecycle": "test",
            "active": false,
            "profile_json": {
                "providerKey": "tcgdex",
                "displayName": "TCGdex",
                "status": "active",
                "capabilities": ["source-observation-import"],
                "supportedScopes": ["set"],
                "connector": { "kind": "json", "aB": 1.0, "ab": 2 },
                "optionQueries": [],
            },
            "source_contract_json": { "owner": "TCGdex" },
            "fixture_contract_json": flows,
            "retirement_plan_json": null,
            "executable_mapping_contract_json": {
                "providerKey": "tcgdex",
                "profileKey": "tcgdex-card",
                "profileVersion": "2026-01",
                "lifecycle": "test",
                "connector": { "kind": "json" },
                "fixtures": flows,
                "normalizedObservation": {
                    "outputKind": "pokemon-card",
                    "languageCode": fact,
                    "fields": { "name": fact },
                    "hashMaterial": [fact],
                    "mergeIdentity": [fact],
                },
                "externalReferences": [],
                "referenceHierarchy": [],
                "duplicatePrevention": { "mergeCandidateEvidence": [], "identityRules": [] },
                "promotionCommandPlan": { "commands": [] },
            },
            "migration_evidence_json": null,
            "authoring_audit_json": "{\"createdAt\":\"2026-01-01T00:00:00.000Z\"}",
        });
        Version::read(row.as_object().unwrap()).unwrap()
    }

    #[test]
    fn a_unit_has_three_or_four_segments() {
        let unit = Unit::parse("tcgdex:pokemon:single-card").unwrap();
        assert_eq!((unit.purpose.as_deref(), unit.purpose()), (None, IMPORT));
        let unit = Unit::parse("tcgdex:pokemon:single-card:").unwrap();
        assert_eq!(unit.purpose, None);
        let unit = Unit::parse("tcgdex:pokemon:set:reference-data").unwrap();
        assert_eq!(unit.purpose(), "reference-data");
        for key in [
            "",
            "tcgdex",
            "tcgdex:pokemon",
            "a:b:c:d:e",
            "Tcgdex:pokemon:set",
            "tcgdex:-a:set",
            "tcgdex:a-:set",
            "tcgdex:a--b:set",
            "tcgdex::set",
            "tcgdex:a_b:set",
        ] {
            assert_eq!(Unit::parse(key), None, "{key}");
        }
    }

    #[test]
    fn a_version_is_told_without_the_members_it_does_not_have() {
        let version = version();
        assert_eq!(version.audit["createdAt"], "2026-01-01T00:00:00.000Z");
        let told = told(&version, 3).unwrap();
        assert_eq!(told["referenceCount"], 3);
        assert_eq!(told["connectorKind"], "json");
        assert_eq!(told["mappingOutputKind"], "pokemon-card");
        assert_eq!(told.get("languageOptions"), None);
        assert_eq!(
            told["validation"],
            json!({ "status": "valid", "diagnostics": [] })
        );
        // sha256 of what `stableJsonStringify` gives, by Node.
        let mut plain = version.clone();
        plain.contract = None;
        let told = super::told(&plain, 0).unwrap();
        assert_eq!(
            told["sectionFingerprints"]["connector"],
            "sha256:4a5950d3ca0ed9c72fefe5f0c93f3a01eb6af642127c33ada763daa337583d50"
        );
        assert_eq!(told["mappingOutputKind"], "unknown");
        assert_eq!(told.get("executableMappingContract"), None);
        assert_eq!(told["validation"]["status"], "invalid");
        // Without the member its members are read of, TypeScript cannot tell it either.
        plain.profile["connector"] = Value::Null;
        assert!(super::told(&plain, 0).is_err());
    }

    #[test]
    fn an_option_query_says_what_it_does_not_have() {
        let told = option_kind(&json!({ "queryKind": "sets", "scope": "set" })).unwrap();
        let expected = json!({
            "queryKind": "sets", "queryKeySynonyms": [], "scope": "set", "parentRequired": false,
            "parentValueKind": null, "parentDiagnosticText": null,
        });
        assert_eq!(told, expected);
        let parent = json!({ "parentValue": { "required": true, "valueKind": "id" } });
        let told = option_kind(&parent).unwrap();
        assert_eq!(
            (&told["parentRequired"], &told["parentValueKind"]),
            (&json!(true), &json!("id"))
        );
        assert!(option_kind(&Value::Null).is_err());
    }

    #[test]
    fn one_of_several_versions_with_one_name_has_to_be_named() {
        let one = version();
        let mut other = version();
        other.profile_key = "tcgdex-set".into();
        other.unit = Unit::parse("tcgdex:pokemon:set").unwrap();
        assert!(!one.competes_with(&other));
        let both = [one, other];
        let select = |profile: &str, unit: &str| {
            let selector = Selector {
                profile: profile.into(),
                unit: unit.into(),
            };
            let one = selector.select(&both, " TCGdex", " 2026-01 ");
            one.map(|one| one.map(|one| one.profile_key))
        };
        assert_eq!(select("tcgdex-set", "").unwrap().unwrap(), "tcgdex-set");
        let unit = "tcgdex:pokemon:single-card:source-observation-import";
        assert_eq!(select("", unit).unwrap().unwrap(), "tcgdex-card");
        assert_eq!(select("other", "").unwrap(), None);
        let Err(Stop::Told(answer)) = select("", "") else {
            panic!("one of two is taken");
        };
        assert_eq!(answer.status, StatusCode::CONFLICT);
        let told = "Catalog provider 'tcgdex' has multiple profile units for version '2026-01'. Select a profileKey or ingestionUnitKey. Versions: tcgdex/tcgdex-card@2026-01 (tcgdex:pokemon:single-card:source-observation-import), tcgdex/tcgdex-set@2026-01 (tcgdex:pokemon:set).";
        assert_eq!(answer.body["error"]["message"], told);
    }
}
