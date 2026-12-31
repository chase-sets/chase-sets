//! The parts a stored version is shown and worked on in, as the workbench's tables keep them:
//! `providers/provider-profile-sections.ts` and `provider-profile-section-projection.ts`.

use crate::{
    lines::sha256,
    profile::{Members, Version, given, inner, list, member, members, or_null},
    profile_rules::{Fault, calls_providers, uncovered},
};
use chase_sets_api_mounts::Failed;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Debug)]
pub struct Section {
    pub key: &'static str,
    pub value: Members,
    pub faults: Vec<Fault>,
}

impl Section {
    fn new(key: &'static str, value: Members) -> Self {
        Self {
            key,
            value,
            faults: Vec::new(),
        }
    }

    fn with(self, faults: Vec<Fault>) -> Self {
        Self { faults, ..self }
    }

    pub fn status(&self) -> &'static str {
        if self.faults.is_empty() {
            "valid"
        } else {
            "invalid"
        }
    }

    fn validation(&self) -> Value {
        let faults: Vec<Value> = self.faults.iter().map(Fault::told).collect();
        json!({ "status": self.status(), "diagnostics": faults })
    }

    pub fn told(&self, unit: &str, is_editable: bool) -> Value {
        json!({
            "sectionKey": self.key,
            "ingestionUnitKey": unit,
            "editable": is_editable,
            "value": self.value.0,
            "validation": self.validation(),
        })
    }

    /// `catalogProviderProfileSectionFingerprint`, which writes `undefined` for a member that is not
    /// there.
    pub fn fingerprint(&self, unit: &str, is_editable: bool) -> String {
        let value = match &self.value {
            (Value::Object(value), missing) if !missing.is_empty() => {
                let there = value.iter();
                let there = there.map(|(name, value)| (name.as_str(), js::identity(value)));
                let missing = missing.iter().map(|name| (*name, "undefined".to_owned()));
                let all: BTreeMap<&str, String> = there.chain(missing).collect();
                let all = all
                    .iter()
                    .map(|(name, value)| format!("\"{name}\":{value}"));
                format!("{{{}}}", all.collect::<Vec<_>>().join(","))
            }
            (value, _) => js::identity(value),
        };
        let text = format!(
            "{{\"editable\":{is_editable},\"ingestionUnitKey\":{},\"sectionKey\":\"{}\",\"validation\":{},\"value\":{value}}}",
            js::identity(&unit.into()),
            self.key,
            js::identity(&self.validation()),
        );
        format!("sha256:{}", sha256(&text))
    }
}

/// `canEditCatalogProviderIngestionUnitProfile`
pub fn is_editable(lifecycle: &str) -> bool {
    lifecycle == "draft" || lifecycle == "test"
}

/// `assembleCatalogProviderIngestionUnitProfileSections`
pub fn sections(version: &Version) -> Result<[Section; 16], Failed> {
    let profile = &version.profile;
    let of_profile = |name: &str| Ok::<_, Failed>(member(profile, name)?.cloned());
    let contract = version.contract.as_ref();
    let of_contract = |name: &str| Some(or_null(contract.and_then(|one| one.get(name))));
    let whole = |value: &Value| (value.clone(), Vec::new());
    let connector = match contract {
        Some(contract) => Some(inner(contract, "connector")?),
        None => None,
    };
    let of_connector = |name: &str| {
        let value = connector.and_then(|connector| connector.get(name));
        value.filter(|value| !value.is_null()).cloned()
    };
    let owned = |name: &str| Some(of_connector(name).unwrap_or_else(|| json!([])));
    let identity = version
        .unit
        .members()
        .map(|(name, value)| (name, Some(value.into())));
    let [key, provider, domain, form, purpose] = identity;
    let identity = [
        key,
        provider,
        domain,
        form,
        purpose,
        ("displayName", of_profile("displayName")?),
    ];
    Ok([
        Section::new("ingestion-unit-identity", members(identity)).with(of_unit(version)),
        Section::new(
            "profile-identity",
            members([
                ("providerKey", Some(version.provider.clone().into())),
                ("profileKey", Some(version.profile_key.clone().into())),
                ("profileVersion", Some(version.version.clone().into())),
                ("displayName", of_profile("displayName")?),
                ("status", of_profile("status")?),
                ("capabilities", of_profile("capabilities")?),
                ("supportedScopes", of_profile("supportedScopes")?),
                ("languageOptions", of_profile("languageOptions")?),
            ]),
        ),
        Section::new(
            "profile-lifecycle",
            members([
                ("lifecycle", Some(version.lifecycle.clone().into())),
                ("active", Some(version.active.into())),
                ("canEdit", Some(is_editable(&version.lifecycle).into())),
            ]),
        ),
        Section::new("source-contract", whole(&version.source)),
        Section::new("fixture-contract", whole(&version.fixtures))
            .with(of_fixtures(&version.fixtures)?),
        Section::new(
            "provider-options",
            members([
                ("optionQueries", of_profile("optionQueries")?),
                ("languageOptions", of_profile("languageOptions")?),
                ("supportedScopes", of_profile("supportedScopes")?),
            ]),
        ),
        Section::new(
            "connector-binding",
            members([
                (
                    "profileConnectorKind",
                    member(inner(profile, "connector")?, "kind")?.cloned(),
                ),
                (
                    "mappingConnectorKind",
                    Some(of_connector("kind").unwrap_or_default()),
                ),
                ("transportBoundary", Some("adapter-owned".into())),
                ("transportOwns", owned("transportOwns")),
                ("mappingOwns", owned("mappingOwns")),
            ]),
        ),
        Section::new(
            "normalized-observation",
            members([
                (
                    "profileMapping",
                    of_profile("normalizedObservationMapping")?,
                ),
                ("executableContract", of_contract("normalizedObservation")),
                ("catalogFieldMapping", of_profile("catalogFieldMapping")?),
            ]),
        ),
        Section::new(
            "condition-certification-mapping",
            (conditions(version)?, Vec::new()),
        )
        .with(of_form(&version.unit.form)),
        Section::new(
            "external-references",
            members([
                (
                    "profileRules",
                    of_profile("externalReferenceExtractionRules")?,
                ),
                ("executableContracts", of_contract("externalReferences")),
            ]),
        ),
        Section::new(
            "selected-options",
            (or_null(profile.get("selectedOptionMapping")), Vec::new()),
        ),
        Section::new(
            "reference-hierarchy",
            members([
                ("profileMapping", of_profile("referenceHierarchyMapping")?),
                ("executableContracts", of_contract("referenceHierarchy")),
            ]),
        ),
        Section::new(
            "duplicate-prevention",
            members([
                ("profileMapping", of_profile("duplicatePreventionMapping")?),
                ("ambiguityRules", of_profile("ambiguityRules")?),
                ("executableContract", of_contract("duplicatePrevention")),
            ]),
        ),
        Section::new(
            "promotion-plan",
            (
                of_contract("promotionCommandPlan").unwrap_or_default(),
                Vec::new(),
            ),
        ),
        Section::new("migration-evidence", whole(&version.migration)),
        Section::new("retirement-plan", whole(&version.retirement)),
    ])
}

/// `validateIngestionUnitIdentity` of a unit whose key can be read, as every stored one can.
fn of_unit(version: &Version) -> Vec<Fault> {
    let unit = &version.unit;
    let mut faults = Vec::new();
    if unit.provider != version.provider {
        faults.push(Fault::new(
            "ingestion-unit-provider-mismatch",
            "ingestionUnit.providerKey",
            "Ingestion unit provider key must match the provider profile version.",
        ));
    }
    if unit.purpose.is_none() {
        // The version is given one, so the two differ.
        faults.push(Fault::new(
            "ingestion-unit-key-mismatch",
            "ingestionUnit.unitKey",
            "Ingestion unit key must match the declared provider, product domain, product form, and ingestion purpose.",
        ));
    }
    faults.extend(of_form(&unit.form));
    faults
}

/// `validateRawAndGradedUnitSemantics`
fn of_form(form: &str) -> Vec<Fault> {
    let is_split = form == "raw-card" || form == "graded-card";
    let fault = is_split.then(|| {
        Fault::new(
            "raw-graded-unit-split",
            "ingestionUnit.productForm",
            "Raw and graded cards must be modeled as condition/certification semantics inside a single-card ingestion unit.",
        )
    });
    fault.into_iter().collect()
}

/// `validateFixtureContract`
fn of_fixtures(fixtures: &Value) -> Result<Vec<Fault>, Failed> {
    let calls = calls_providers(fixtures)?.then(|| {
        Fault::new(
            "fixture-live-provider-calls",
            "fixtures.liveProviderCallsAllowed",
            "Profile fixture contracts must not require live provider calls.",
        )
    });
    let missing = uncovered(fixtures)?.map(|flow| {
        Fault::new(
            "fixture-missing-flow",
            format!("fixtures.coveredFlows.{flow}"),
            format!("Profile fixtures must cover {flow}."),
        )
    });
    Ok(calls.into_iter().chain(missing).collect())
}

/// `conditionCertificationMappingValue`
fn conditions(version: &Version) -> Result<Value, Failed> {
    let options = given(&version.profile, "selectedOptionMapping")?;
    let mut dimensions = Vec::new();
    let mut required = None;
    if let Some(options) = options {
        for dimension in list(options, "dimensions")? {
            dimensions.push(inner(dimension, "dimensionKey")?.clone());
        }
        required = given(
            inner(options, "productReferenceRule")?,
            "requiredSourceKeys",
        )?;
    }
    let is_about_condition = dimensions
        .iter()
        .filter_map(Value::as_str)
        .any(|dimension| ["condition", "product-form", "grading-company"].contains(&dimension));
    let mode = if version.unit.form == "single-card" && is_about_condition {
        "condition-certification-within-single-card"
    } else {
        "not-declared"
    };
    Ok(json!({
        "rawAndGradedMode": mode,
        "forbiddenUnitProductForms": ["raw-card", "graded-card"],
        "selectedOptionDimensions": dimensions,
        "productReferenceRequiredSourceKeys": required.cloned().unwrap_or_else(|| json!([])),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::{Unit, tests::version};

    #[test]
    fn a_member_that_is_not_there_counts_in_a_fingerprint() {
        let version = version();
        let sections = sections(&version).unwrap();
        let options = sections.iter().find(|one| one.key == "provider-options");
        let options = options.unwrap();
        assert_eq!(options.value.1, ["languageOptions"]);
        // sha256 of what `stableJsonStringify` of the projection gives, by Node.
        let expected = "sha256:906003458b769cd66e68d64aa2336f651628bbbf7dfd98beb09bd81cf48882fe";
        assert_eq!(options.fingerprint(&version.unit.key, true), expected);
        let told = options.told(&version.unit.key, true);
        assert_eq!(told["value"].get("languageOptions"), None);
        assert!(sections.iter().all(|section| section.status() == "valid"));
    }

    #[test]
    fn a_section_says_what_is_wrong_with_it() {
        let mut version = version();
        version.unit = Unit::parse("scryfall:pokemon:raw-card").unwrap();
        version.fixtures["coveredFlows"] = json!(["normal"]);
        version.profile["selectedOptionMapping"] = json!({
            "dimensions": [{ "dimensionKey": "condition" }], "productReferenceRule": {},
        });
        let all = sections(&version).unwrap();
        let of = |key: &str| {
            let section = all.iter().find(|section| section.key == key).unwrap();
            let codes = section.faults.iter().map(|fault| fault.code);
            codes.collect::<Vec<_>>()
        };
        let unit = [
            "ingestion-unit-provider-mismatch",
            "ingestion-unit-key-mismatch",
            "raw-graded-unit-split",
        ];
        assert_eq!(of("ingestion-unit-identity"), unit);
        assert_eq!(of("fixture-contract").len(), 7);
        let conditions = "condition-certification-mapping";
        assert_eq!(of(conditions), ["raw-graded-unit-split"]);
        let mode = |version: &Version| {
            let conditions = super::conditions(version).unwrap();
            conditions["rawAndGradedMode"].as_str().unwrap().to_owned()
        };
        assert_eq!(mode(&version), "not-declared");
        version.unit = Unit::parse("tcgdex:pokemon:single-card").unwrap();
        assert_eq!(mode(&version), "condition-certification-within-single-card");
    }
}
