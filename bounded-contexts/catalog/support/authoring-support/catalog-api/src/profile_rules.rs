//! What is wrong with a version of how the Catalog reads a provider, so that it could not become the
//! active one: `validateCatalogProviderIntegrationProfileVersion` of `providers/registry.ts` and
//! `providers/provider-integration-mapping-contract.ts`.

use crate::profile::{Unit, Version, given, inner, is, is_truthy, list, lowered, member, text};
use chase_sets_api_mounts::{Failed, coerce, rows::unread};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// `catalogProviderRequiredFixtureFlows`
pub const FLOWS: [&str; 8] = [
    "normal",
    "partial",
    "stale",
    "changed",
    "ambiguous",
    "replay",
    "sealed-product",
    "unknown-option",
];

#[derive(Debug, PartialEq)]
pub struct Fault {
    pub code: &'static str,
    pub path: String,
    pub told: String,
}

impl Fault {
    pub fn new(code: &'static str, path: impl Into<String>, told: impl Into<String>) -> Self {
        Self {
            code,
            path: path.into(),
            told: told.into(),
        }
    }

    pub fn told(&self) -> Value {
        json!({
            "code": self.code,
            "path": self.path,
            "diagnosticText": self.told,
            "severity": "error",
        })
    }
}

/// `coveredFlows.includes(flow)`, for each flow that has to be there and is not.
pub fn uncovered(fixtures: &Value) -> Result<impl Iterator<Item = &'static str>, Failed> {
    let covered = list(fixtures, "coveredFlows")?;
    let missing = FLOWS.map(|flow| (!covered.iter().any(|one| one == flow)).then_some(flow));
    Ok(missing.into_iter().flatten())
}

pub fn calls_providers(fixtures: &Value) -> Result<bool, Failed> {
    Ok(is_truthy(member(fixtures, "liveProviderCallsAllowed")?))
}

pub fn faults(version: &Version) -> Result<Vec<Fault>, Failed> {
    let mut faults = Vec::new();
    let provider = lowered(&version.provider);
    if lowered(text(&version.profile, "providerKey")?) != provider {
        faults.push(Fault::new(
            "provider-key-mismatch",
            "profile.providerKey",
            "The profile payload provider key must match the version record provider key.",
        ));
    }
    if js::trim(&version.version).is_empty() {
        faults.push(Fault::new(
            "missing-profile-version",
            "profileVersion",
            "Provider profile versions must carry a version for replay and rollback.",
        ));
    }
    // Of the version a provider had for cards of Magic before others took them over.
    let is_retired = version.active
        && version.lifecycle == "active"
        && provider == "scrydex"
        && (is(
            inner(&version.profile, "connector")?,
            "kind",
            "scrydex-scryfall-json",
        )? || version.profile_key == "scryfall-card-fixture");
    if is_retired {
        faults.push(Fault::new(
            "retired-magic-scrydex-proof-active",
            "profile.connector.kind",
            "The retired Scrydex Scryfall-style Magic proof is test-scoped evidence and cannot be activated as a production sync unit. Use MTGJSON, Scryfall, and TCGplayer Magic profiles for production Magic sync.",
        ));
    }
    if calls_providers(&version.fixtures)? {
        faults.push(Fault::new(
            "fixture-live-provider-calls",
            "fixtures.liveProviderCallsAllowed",
            "Fixture validation must not require live provider calls.",
        ));
    }
    faults.extend(uncovered(&version.fixtures)?.map(|flow| {
        Fault::new(
            "missing-profile-fixture-flow",
            format!("fixtures.coveredFlows.{flow}"),
            format!("Provider profile fixtures must cover the {flow} flow before activation."),
        )
    }));
    let Some(contract) = &version.contract else {
        faults.push(Fault::new(
            "missing-executable-mapping-contract",
            "executableMappingContract",
            "Executable profile versions must carry a mapping contract before activation.",
        ));
        return Ok(faults);
    };
    let is_of_version = lowered(text(contract, "providerKey")?) == provider
        && is(contract, "profileKey", &version.profile_key)?
        && is(contract, "profileVersion", &version.version)?
        && is(contract, "lifecycle", &version.lifecycle)?;
    if !is_of_version {
        faults.push(Fault::new(
            "mapping-contract-mismatch",
            "executableMappingContract",
            "The executable mapping contract identity must match the profile version record.",
        ));
    }
    let identity = member(contract, "ingestionUnitIdentity")?;
    let identity = identity.filter(|identity| is_truthy(Some(identity)));
    if let Some(identity) = identity {
        let mut members = version.unit.members().into_iter();
        if !members.all(|(name, wanted)| identity.get(name).is_some_and(|value| value == wanted)) {
            faults.push(Fault::new(
                "ingestion-unit-identity-mismatch",
                "executableMappingContract.ingestionUnitIdentity",
                "The executable mapping contract ingestion-unit identity must match the profile version record.",
            ));
        }
    }
    of_contract(contract, identity, &mut faults)?;
    Ok(faults)
}

/// The faults of a contract by itself, named by their place in it.
pub fn contract_faults(contract: &Value) -> Result<Vec<Fault>, Failed> {
    let identity = member(contract, "ingestionUnitIdentity")?;
    let identity = identity.filter(|identity| is_truthy(Some(identity)));
    let mut faults = Vec::new();
    of_contract(contract, identity, &mut faults)?;
    Ok(faults)
}

/// `validateCatalogProviderExecutableMappingContract`. A review names these faults by their place in
/// the contract.
fn of_contract(
    contract: &Value,
    identity: Option<&Value>,
    faults: &mut Vec<Fault>,
) -> Result<(), Failed> {
    if js::trim(text(contract, "profileVersion")?).is_empty() {
        faults.push(Fault::new(
            "missing-profile-version",
            "profileVersion",
            "Provider mapping profiles must carry a version for replay and rollback.",
        ));
    }
    if let Some(identity) = identity {
        of_identity(identity, &contract["providerKey"], faults);
    }
    let fixtures = inner(contract, "fixtures")?;
    if calls_providers(fixtures)? {
        faults.push(Fault::new(
            "live-provider-calls-in-fixtures",
            "fixtures.liveProviderCallsAllowed",
            "Provider mapping fixtures must not require live provider calls.",
        ));
    }
    faults.extend(uncovered(fixtures)?.map(|flow| {
        let told = format!("Provider mapping fixtures must cover the {flow} flow.");
        Fault::new("missing-fixture-flow", "fixtures.coveredFlows", told)
    }));

    let normalized = inner(contract, "normalizedObservation")?;
    let path = "normalizedObservation";
    expression(
        &format!("{path}.languageCode"),
        inner(normalized, "languageCode")?,
        faults,
    )?;
    each(
        &format!("{path}.fields"),
        inner(normalized, "fields")?,
        faults,
    )?;
    for name in ["hashMaterial", "mergeIdentity"] {
        all(&format!("{path}.{name}"), list(normalized, name)?, faults)?;
    }
    let source = member(contract, "sourceObservation")?;
    if let Some(source) = source.filter(|source| is_truthy(Some(source))) {
        for name in [
            "observationId",
            "externalKey",
            "sourceUrl",
            "sourceUpdatedAt",
            "sourcePayload",
        ] {
            let path = format!("sourceObservation.{name}");
            expression(&path, inner(source, name)?, faults)?;
        }
    }
    for (index, reference) in list(contract, "externalReferences")?.iter().enumerate() {
        let path = format!("externalReferences.{index}");
        expression(
            &format!("{path}.source"),
            inner(reference, "source")?,
            faults,
        )?;
        if let Some(options) = given(reference, "selectedOptions")? {
            for (index, dimension) in list(options, "dimensions")?.iter().enumerate() {
                let path = format!("{path}.selectedOptions.dimensions.{index}.providerValue");
                expression(&path, inner(dimension, "providerValue")?, faults)?;
            }
        }
    }
    for (index, reference) in list(contract, "referenceHierarchy")?.iter().enumerate() {
        let (mut path, mut reference) = (format!("referenceHierarchy.{index}"), reference);
        loop {
            let key = inner(reference, "referenceRecordKey")?;
            expression(&format!("{path}.referenceRecordKey"), key, faults)?;
            let parent = member(reference, "parent")?;
            let Some(parent) = parent.filter(|parent| is_truthy(Some(parent))) else {
                break;
            };
            path.push_str(".parent");
            reference = parent;
        }
    }
    if given(contract, "aliasCandidates")?.is_some() {
        let candidates = list(contract, "aliasCandidates")?.iter().enumerate();
        for (index, candidate) in candidates {
            alias(&format!("aliasCandidates.{index}"), candidate, faults)?;
        }
    }
    let duplicates = inner(contract, "duplicatePrevention")?;
    let path = "duplicatePrevention";
    all(
        &format!("{path}.mergeCandidateEvidence"),
        list(duplicates, "mergeCandidateEvidence")?,
        faults,
    )?;
    for (index, rule) in list(duplicates, "identityRules")?.iter().enumerate() {
        let path = format!("{path}.identityRules.{index}.evidence");
        all(&path, list(rule, "evidence")?, faults)?;
    }
    let plan = inner(contract, "promotionCommandPlan")?;
    for (index, command) in list(plan, "commands")?.iter().enumerate() {
        let path = format!("promotionCommandPlan.commands.{index}.inputs");
        each(&path, inner(command, "inputs")?, faults)?;
    }
    Ok(())
}

/// `validateIngestionUnitIdentity`
fn of_identity(identity: &Value, provider: &Value, faults: &mut Vec<Fault>) {
    if identity.get("providerKey") != Some(provider) {
        faults.push(Fault::new(
            "ingestion-unit-provider-mismatch",
            "ingestionUnitIdentity.providerKey",
            "The ingestion unit provider key must match the executable mapping contract provider key.",
        ));
    }
    let unit = identity.get("unitKey").and_then(Value::as_str);
    let Some(unit) = unit.and_then(Unit::parse) else {
        faults.push(Fault::new(
            "ingestion-unit-invalid-key",
            "ingestionUnitIdentity.unitKey",
            "The ingestion unit key must be a valid provider:domain:form:purpose key.",
        ));
        return;
    };
    let is = |name: &str, wanted: Option<&str>| match (identity.get(name), wanted) {
        (Some(value), Some(wanted)) => value == wanted,
        (value, wanted) => value.is_none() && wanted.is_none(),
    };
    let is_same = is("providerKey", Some(&unit.provider))
        && is("productDomain", Some(&unit.domain))
        && is("productForm", Some(&unit.form))
        && is("ingestionPurpose", unit.purpose.as_deref());
    if !is_same {
        faults.push(Fault::new(
            "ingestion-unit-key-mismatch",
            "ingestionUnitIdentity.unitKey",
            "The ingestion unit key must match the declared provider, product domain, product form, and ingestion purpose.",
        ));
    }
}

fn all(path: &str, expressions: &[Value], faults: &mut Vec<Fault>) -> Result<(), Failed> {
    for (index, one) in expressions.iter().enumerate() {
        expression(&format!("{path}.{index}"), one, faults)?;
    }
    Ok(())
}

/// Each member of an object, by its name.
fn each(path: &str, expressions: &Value, faults: &mut Vec<Fault>) -> Result<(), Failed> {
    for (name, one) in expressions.as_object().ok_or_else(unread)? {
        expression(&format!("{path}.{name}"), one, faults)?;
    }
    Ok(())
}

/// `validateExpression`: what is no fact of the Catalog, or is a secret, is not used as a fact.
fn expression(path: &str, one: &Value, faults: &mut Vec<Fault>) -> Result<(), Failed> {
    const OF_CATALOG: [&str; 8] = [
        "normalized-observation",
        "hash-material",
        "merge-identity",
        "external-reference",
        "selected-option",
        "reference-hierarchy",
        "alias-candidate",
        "promotion-command",
    ];
    const OTHERS: [&str; 4] = [
        "pricing-signal",
        "inventory-signal",
        "operations",
        "excluded",
    ];
    let mut uses = list(one, "uses")?.iter().filter_map(Value::as_str);
    if !uses.any(|used| OF_CATALOG.contains(&used)) {
        return Ok(());
    }
    let owner = one.get("owner").and_then(Value::as_str);
    if let Some(owner) = owner.filter(|owner| OTHERS.contains(owner)) {
        let told = format!("{owner} evidence cannot be used as Catalog mapping truth.");
        faults.push(Fault::new("unsafe-owner-for-catalog-use", path, told));
    }
    if is(one, "redaction", "secret")? {
        faults.push(Fault::new(
            "secret-used-as-catalog-fact",
            path,
            "Secret provider evidence cannot be used in Catalog mapping facts.",
        ));
    }
    Ok(())
}

/// Kinds of other names that a Reference Record has, and those that a Catalog Item has.
const OF_RECORDS: [&str; 2] = ["set-equivalent", "series-equivalent"];
const OF_ITEMS: [&str; 6] = [
    "official-equivalent",
    "provider-localized-name",
    "species-name",
    "literal-translation",
    "romanization",
    "generated-translation",
];

/// `catalogAliasSourceGovernancePolicies`: the kinds of names a source may give.
fn given_by(source: &str) -> Option<&'static [&'static str]> {
    const OFFICIAL: &[&str] = &["official-equivalent", "set-equivalent", "series-equivalent"];
    Some(match source {
        "official-english-source" | CURATED | "provider-same-id-localized-endpoint" => OFFICIAL,
        "provider-localized-name" => &["provider-localized-name"],
        "species-reference" => &["species-name"],
        CARD_NAME => &["official-equivalent"],
        "machine-translation" => &["literal-translation", "generated-translation"],
        "romanization" => &["romanization"],
        _ => return None,
    })
}

/// The two sources whose names nobody has to look at: an official one needs an approval on record,
/// which a contract does not carry.
const CURATED: &str = "curated-operator-mapping";
const CARD_NAME: &str = "species-card-name";

/// What a template literal makes of a member.
fn shown(value: Option<&Value>) -> Result<String, Failed> {
    match value {
        None => Ok("undefined".into()),
        Some(Value::Null) => Ok("null".into()),
        Some(value) => coerce::string(value).ok_or_else(unread),
    }
}

/// `validateAliasCandidate`
fn alias(path: &str, candidate: &Value, faults: &mut Vec<Fault>) -> Result<(), Failed> {
    let name = inner(candidate, "aliasText")?;
    expression(&format!("{path}.aliasText"), name, faults)?;
    let evidence = inner(candidate, "evidence")?;
    expression(&format!("{path}.evidence"), evidence, faults)?;
    if is_blank(inner(name, "selector")?)? {
        faults.push(Fault::new(
            "alias-candidate-missing-text",
            format!("{path}.aliasText"),
            "An alias candidate must declare a provider expression that yields the alias text.",
        ));
    }
    let kind = member(candidate, "aliasType")?;
    let shown_kind = shown(kind)?;
    let kind = kind.and_then(Value::as_str).unwrap_or_default();
    let is_of_records = OF_RECORDS.contains(&kind);
    if !is_of_records && !OF_ITEMS.contains(&kind) {
        faults.push(Fault::new(
            "alias-candidate-invalid-type",
            format!("{path}.aliasType"),
            format!("Alias type '{shown_kind}' is not a known Catalog Alias type."),
        ));
        return Ok(());
    }
    target(path, kind, inner(candidate, "target")?, faults)?;
    let language = inner(candidate, "aliasLanguage")?;
    spoken(&format!("{path}.aliasLanguage"), kind, language, faults)?;
    let source = member(candidate, "sourceLanguage")?;
    if let Some(source) = source.filter(|source| is_truthy(Some(source))) {
        spoken(&format!("{path}.sourceLanguage"), kind, source, faults)?;
    }
    let policy = inner(candidate, "confidencePolicy")?;
    let source = text(policy, "sourceCategory")?;
    let code = "alias-candidate-unsupported-confidence-policy";
    if !given_by(source).ok_or_else(unread)?.contains(&kind) {
        faults.push(Fault::new(
            code,
            format!("{path}.confidencePolicy.sourceCategory"),
            format!("Source category '{source}' cannot produce alias type '{kind}'."),
        ));
    } else if ![CURATED, CARD_NAME].contains(&source)
        && is(policy, "reviewPolicy", "governed-auto-accept")?
    {
        faults.push(Fault::new(
            code,
            format!("{path}.confidencePolicy.reviewPolicy"),
            format!(
                "Source category '{source}' does not permit auto-accept and must declare 'always-review'."
            ),
        ));
    }
    Ok(())
}

/// `aliasTextIsMissing`
fn is_blank(selector: &Value) -> Result<bool, Failed> {
    let blank = |text: &str| js::trim(text).is_empty();
    Ok(match selector.get("kind").and_then(Value::as_str) {
        Some("path") => blank(text(selector, "path")?),
        Some("constant") => {
            let value = selector.get("value").and_then(Value::as_str);
            value.is_none_or(blank)
        }
        Some("template") => blank(text(selector, "template")?),
        _ => false,
    })
}

/// `validateAliasCandidateTarget`
fn target(path: &str, kind: &str, target: &Value, faults: &mut Vec<Fault>) -> Result<(), Failed> {
    let code = "alias-candidate-invalid-target";
    let is_of_records = OF_RECORDS.contains(&kind);
    let is_item = is(target, "kind", "catalog-item")?;
    if is_item == is_of_records {
        let told = if is_item {
            format!("Alias type '{kind}' targets a Reference Record, not a Catalog Item.")
        } else {
            format!("Alias type '{kind}' targets a Catalog Item, not a Reference Record.")
        };
        faults.push(Fault::new(code, format!("{path}.target"), told));
    }
    let (name, told) = if is_item {
        (
            "catalogItemFieldKey",
            "A Catalog Item alias target must name the Catalog Item field it aliases.",
        )
    } else {
        (
            "referenceTypeKey",
            "A Reference Record alias target must name the reference type it aliases.",
        )
    };
    if js::trim(text(target, name)?).is_empty() {
        faults.push(Fault::new(code, format!("{path}.target.{name}"), told));
    }
    Ok(())
}

/// `validateAliasCandidateLanguage`
fn spoken(path: &str, kind: &str, language: &Value, faults: &mut Vec<Fault>) -> Result<(), Failed> {
    let code = "alias-candidate-invalid-language";
    if is(language, "kind", "path")? {
        if js::trim(text(language, "path")?).is_empty() {
            let told = "An alias language path must reference a provider field.";
            faults.push(Fault::new(code, format!("{path}.path"), told));
        }
        return Ok(());
    }
    let path = format!("{path}.languageCode");
    let language = js::trim(text(language, "languageCode")?);
    if language.is_empty() {
        let told = "An alias language code must not be empty.";
        faults.push(Fault::new(code, path, told));
    } else if kind == "official-equivalent" && language.to_lowercase() == "id" {
        let told = format!(
            "Language code '{language}' is Indonesian and is never valid English evidence for an official equivalent."
        );
        faults.push(Fault::new(code, path, told));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::tests::version;

    /// The places of what is wrong with a version after a change to it.
    fn paths(change: impl FnOnce(&mut Version)) -> Vec<String> {
        let mut version = version();
        change(&mut version);
        let faults = faults(&version).unwrap();
        faults.into_iter().map(|fault| fault.path).collect()
    }

    fn of_contract(change: impl FnOnce(&mut Value)) -> Vec<String> {
        paths(|version| change(version.contract.as_mut().unwrap()))
    }

    #[test]
    fn a_version_is_what_its_profile_and_its_contract_say() {
        assert_eq!(paths(|_| ()), [""; 0]);
        let other = paths(|version| version.profile["providerKey"] = " TCGdex".into());
        assert_eq!(other, [""; 0]);
        let other = paths(|version| version.profile["providerKey"] = "scryfall".into());
        assert_eq!(other, ["profile.providerKey"]);
        let other = paths(|version| version.contract = None);
        assert_eq!(other, ["executableMappingContract"]);
        let other = paths(|version| version.lifecycle = "draft".into());
        assert_eq!(other, ["executableMappingContract"]);
        let other = paths(|version| {
            version.fixtures = json!({ "coveredFlows": ["normal"], "liveProviderCallsAllowed": 1 })
        });
        assert_eq!(other.len(), 8);
        assert_eq!(other[0], "fixtures.liveProviderCallsAllowed");
        assert_eq!(other[7], "fixtures.coveredFlows.unknown-option");
        let mut broken = version();
        broken.fixtures = json!({});
        assert!(faults(&broken).is_err());
    }

    #[test]
    fn a_unit_of_a_contract_is_the_one_of_its_version() {
        let mut identity = json!({
            "unitKey": "tcgdex:pokemon:single-card:source-observation-import",
            "providerKey": "tcgdex", "productDomain": "pokemon", "productForm": "single-card",
            "ingestionPurpose": "source-observation-import",
        });
        let of = |identity: &Value| {
            of_contract(|contract| contract["ingestionUnitIdentity"] = identity.clone())
        };
        assert_eq!(of(&identity), [""; 0]);
        identity["productForm"] = "set".into();
        let unit = "executableMappingContract.ingestionUnitIdentity";
        assert_eq!(of(&identity), [unit, "ingestionUnitIdentity.unitKey"]);
        identity["unitKey"] = 1.into();
        assert_eq!(of(&identity), [unit, "ingestionUnitIdentity.unitKey"]);
        identity["providerKey"] = "scryfall".into();
        let provider = "ingestionUnitIdentity.providerKey";
        let all = [unit, provider, "ingestionUnitIdentity.unitKey"];
        assert_eq!(of(&identity), all);
    }

    #[test]
    fn a_price_and_a_secret_are_no_facts() {
        let owner = of_contract(|contract| {
            contract["normalizedObservation"]["fields"]["name"]["owner"] = "pricing-signal".into();
        });
        assert_eq!(owner, ["normalizedObservation.fields.name"]);
        let unused = of_contract(|contract| {
            let one = &mut contract["normalizedObservation"]["fields"]["name"];
            one["owner"] = "pricing-signal".into();
            one["uses"] = json!(["diagnostic"]);
        });
        assert_eq!(unused, [""; 0]);
        let fact = json!({ "uses": ["reference-hierarchy"], "redaction": "secret" });
        let hierarchy =
            json!([{ "referenceRecordKey": fact, "parent": { "referenceRecordKey": fact } }]);
        let secret = of_contract(|contract| contract["referenceHierarchy"] = hierarchy);
        let paths = [
            "referenceHierarchy.0.referenceRecordKey",
            "referenceHierarchy.0.parent.referenceRecordKey",
        ];
        assert_eq!(secret, paths);
    }

    #[test]
    fn another_name_is_of_a_kind_its_source_gives() {
        let good = json!({
            "aliasText": { "uses": [], "selector": { "kind": "path", "path": "name" } },
            "evidence": { "uses": [] },
            "aliasType": "official-equivalent",
            "target": { "kind": "catalog-item", "catalogItemFieldKey": "name" },
            "aliasLanguage": { "kind": "static", "languageCode": "en" },
            "confidencePolicy": {
                "sourceCategory": "curated-operator-mapping", "reviewPolicy": "governed-auto-accept",
            },
        });
        let of = |change: &dyn Fn(&mut Value)| {
            let mut one = good.clone();
            change(&mut one);
            of_contract(|contract| contract["aliasCandidates"] = json!([one]))
        };
        assert_eq!(of(&|_| ()), [""; 0]);
        let blank = of(&|one| one["aliasText"]["selector"] = json!({ "kind": "constant" }));
        assert_eq!(blank, ["aliasCandidates.0.aliasText"]);
        let unknown = of(&|one| one["aliasType"] = "other".into());
        assert_eq!(unknown, ["aliasCandidates.0.aliasType"]);
        let record = of(&|one| one["aliasType"] = "set-equivalent".into());
        assert_eq!(record, ["aliasCandidates.0.target"]);
        let item = of(&|one| one["target"] = json!({ "kind": "a", "referenceTypeKey": " " }));
        let target = "aliasCandidates.0.target";
        assert_eq!(item, [target, "aliasCandidates.0.target.referenceTypeKey"]);
        let language = of(&|one| one["aliasLanguage"]["languageCode"] = " ID".into());
        assert_eq!(language, ["aliasCandidates.0.aliasLanguage.languageCode"]);
        let source = |name: &'static str| {
            of(&move |one| one["confidencePolicy"]["sourceCategory"] = name.into())
        };
        let policy = "aliasCandidates.0.confidencePolicy";
        assert_eq!(source("romanization"), [format!("{policy}.sourceCategory")]);
        let official = source("official-english-source");
        assert_eq!(official, [format!("{policy}.reviewPolicy")]);
        assert_eq!(source("species-card-name"), [""; 0]);
    }
}
