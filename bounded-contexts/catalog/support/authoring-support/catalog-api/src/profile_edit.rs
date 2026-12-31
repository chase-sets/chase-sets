//! An operator's change of one part of a version: the fields of that part's form, written over what
//! is stored. `providers/provider-profile-section-edit.ts` and `provider-profile-section-registry.ts`.

use crate::{
    Stop,
    measure_sent::names,
    profile::{Version, inner, member, stored_mapping},
    scopes::leading_number,
    sent::as_written,
};
use chase_sets_api_mounts::{Answer, Caller, Failed, coerce, rows::unread};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

type Members = Map<String, Value>;

/// The parts, and the fields an operator gives of each.
const PARTS: [(&str, &[&str]); 15] = [
    (
        "basics",
        &[
            "displayName",
            "lifecycle",
            "status",
            "capabilities",
            "supportedScopes",
            "languageOptions",
        ],
    ),
    (
        "provider-options",
        &[
            "optionQueryIndex",
            "optionQueryDisplayName",
            "optionQueryScope",
            "optionQueryOperation",
        ],
    ),
    (
        "connector",
        &[
            "connectorKind",
            "connectorBaseUrl",
            "connectorTransportOwns",
            "connectorMappingOwns",
        ],
    ),
    ("catalog-field-mapping", &["blueprintKey", "categoryKey"]),
    (
        "source-contract",
        &[
            "sourceOwner",
            "sourceRepository",
            "sourceCommit",
            "sourceDocumentPath",
            "fixtureSetVersion",
        ],
    ),
    ("fixtures", &["fixtureRoot", "coveredFlows"]),
    (
        "source-observation",
        &[
            "observationIdPath",
            "externalKeyPath",
            "sourceUrlPath",
            "sourceUpdatedAtPath",
        ],
    ),
    (
        "normalized-observation",
        &["normalizedOutputKind", "normalizedLanguagePath"],
    ),
    (
        "external-references",
        &[
            "externalReferenceProviderKey",
            "externalReferenceTarget",
            "externalKeyPrefix",
        ],
    ),
    ("selected-options", &["selectedOptionDimensionKey"]),
    (
        "reference-hierarchy",
        &[
            "referenceHierarchyType",
            "referenceHierarchyProviderAttribute",
        ],
    ),
    (
        "duplicate-prevention",
        &[
            "exactExternalCatalogItemReferencesFirst",
            "ambiguousCandidatePolicy",
            "replayPolicy",
        ],
    ),
    ("promotion-plan", &["promotionPlanKind"]),
    (
        "retirement-plan",
        &["retirementTrackingIssue", "retirementReason"],
    ),
    (
        EVIDENCE,
        &["migrationEvidenceText", "migrationFixtureRunId"],
    ),
];

/// The part that is stamped with who wrote it, when, and what it is about.
const EVIDENCE: &str = "migration-evidence";

/// The fields a form shows and nobody changes: the part, the field and its value.
const FIXED: [(&str, &str, &str); 2] = [
    ("fixtures", "liveProviderCallsAllowed", "false"),
    ("promotion-plan", "promotionRequiresReview", "true"),
];

fn refused(told: &str) -> Stop {
    let code = "invalid_profile_section_command";
    Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, told))
}

/// `textValue`: a text without the blanks around it, unless there is nothing else.
fn words(value: Option<&Value>) -> Option<&str> {
    let text = value.and_then(Value::as_str).map(js::trim);
    text.filter(|text| !text.is_empty())
}

/// `jsonObject`
fn object(value: Option<&Value>) -> Members {
    let members = value.and_then(Value::as_object);
    members.cloned().unwrap_or_default()
}

fn list(value: Option<&Value>) -> Vec<Value> {
    value.and_then(Value::as_array).cloned().unwrap_or_default()
}

/// `list.map(jsonObject)`
fn objects(list: &[Value]) -> Value {
    let objects = list.iter().map(|one| Value::Object(object(Some(one))));
    objects.collect()
}

fn texts(value: &Value) -> bool {
    let items = value.as_array();
    items.is_some_and(|items| items.iter().all(Value::is_string))
}

/// Gives an object a member, or takes it away.
fn write(of: &mut Value, name: &str, value: Option<Value>) {
    if let Value::Object(members) = of {
        match value {
            Some(value) => _ = members.insert(name.into(), value),
            None => _ = members.remove(name),
        }
    }
}

/// `expressionSummary`: what a form shows of where a value is read from.
fn shown(expression: &Members) -> Result<String, Failed> {
    let selector = object(expression.get("selector"));
    let of_selector = |name: &str| words(selector.get(name)).unwrap_or_default();
    let shown = match of_selector("kind") {
        "path" => of_selector("path"),
        "template" => of_selector("template"),
        "named-runtime-selector" => of_selector("functionKey"),
        "constant" => {
            return match selector.get("value") {
                None => Ok(String::new()),
                Some(value) => coerce::string(value).ok_or_else(unread),
            };
        }
        "" => words(expression.get("owner")).unwrap_or_default(),
        kind => kind,
    };
    Ok(shown.to_owned())
}

/// What the operator's form said of one part.
#[derive(Debug, PartialEq)]
pub struct Edit<'a> {
    pub part: &'static str,
    fields: HashMap<&'a str, &'a str>,
}

impl<'a> Edit<'a> {
    /// `parseCatalogProviderProfileSectionEdit`
    pub fn read(part: &str, fields: Option<&'a Value>) -> Result<Self, Stop> {
        let known = PARTS.iter().find(|(name, _)| *name == part);
        let (part, takes) =
            known.ok_or_else(|| refused("Unsupported profile section update command."))?;
        let sent = fields
            .and_then(Value::as_object)
            .ok_or_else(|| refused("fields must be a JSON object of the section's fields."))?;
        let mut fields = HashMap::new();
        for name in names(sent) {
            let text = sent[name]
                .as_str()
                .ok_or_else(|| refused(&format!("fields.{name} must be a string.")))?;
            let fixed = FIXED.iter().find(|one| (one.0, one.1) == (*part, name));
            if let Some((.., fixed)) = fixed {
                if js::trim(text) != *fixed {
                    return Err(refused(&format!("fields.{name} must remain {fixed}.")));
                }
            } else if takes.contains(&name) {
                fields.insert(name, text);
            } else {
                let told = format!("Profile section '{part}' has no field '{name}'.");
                return Err(refused(&told));
            }
        }
        Ok(Self { part, fields })
    }

    pub fn is_evidence(&self) -> bool {
        self.part == EVIDENCE
    }

    fn posted(&self, field: &str) -> Option<&'a str> {
        let text = self.fields.get(field).map(|text| js::trim(text));
        text.filter(|text| !text.is_empty())
    }

    /// The posted text, else the stored one, else `otherwise`.
    fn text(&self, field: &str, stored: Option<&Value>, otherwise: &str) -> Value {
        let text = self.posted(field).or_else(|| words(stored));
        text.unwrap_or(otherwise).into()
    }

    /// One of the values a field can have, exactly as it is written.
    fn choice(&self, field: &str, choices: [&str; 2]) -> Option<&'a str> {
        let text = self.fields.get(field).copied();
        text.filter(|text| choices.contains(text))
    }

    /// `listValue`: the words between the commas, or None for none.
    fn tags(&self, field: &str) -> Option<Value> {
        let text = self.fields.get(field).copied().unwrap_or_default();
        let tags = text.split(',').map(js::trim).filter(|tag| !tag.is_empty());
        let tags: Vec<&str> = tags.collect();
        (!tags.is_empty()).then(|| tags.into())
    }

    /// `nullableText`
    fn or_none(&self, field: &str, stored: Option<&Value>) -> Option<Value> {
        if self.fields.contains_key(field) {
            Some(self.posted(field).into())
        } else {
            stored.cloned()
        }
    }

    /// `expressionWithPath`: a path posted as the form showed it leaves the expression as it is.
    fn expression(&self, field: &str, stored: Option<&Value>) -> Result<Value, Failed> {
        let path = self.posted(field);
        let stored = stored.and_then(Value::as_object);
        if let Some(stored) = stored
            && (path.is_none() || path == Some(shown(stored)?.as_str()))
        {
            return Ok(stored.clone().into());
        }
        let mut expression = stored.cloned().unwrap_or_else(|| {
            object(Some(&json!({
                "owner": "catalog-truth", "uses": ["source-payload"], "redaction": "none",
            })))
        });
        let selector = expression.get("selector").and_then(Value::as_object);
        let mut selector = selector.cloned().unwrap_or_else(|| {
            object(Some(
                &json!({ "required": true, "nullPolicy": "diagnostic" }),
            ))
        });
        selector.insert("kind".into(), "path".into());
        selector.insert("path".into(), path.unwrap_or_default().into());
        expression.insert("selector".into(), selector.into());
        Ok(expression.into())
    }

    /// `catalogProviderProfileSectionCommandFromEdit` and `toCatalogProviderProfileSectionPatch`: the
    /// version with this part of it changed. `active` is the version in use in its place.
    pub fn applied(
        &self,
        version: &Version,
        active: Option<&Version>,
        (caller, now): (&Caller, &str),
    ) -> Result<Version, Stop> {
        let mut next = version.clone();
        next.active = false;
        let profile = version.profile.as_object().ok_or_else(unread)?;
        let contract = version.contract.as_ref();
        let contract = contract.map(|contract| contract.as_object().ok_or_else(unread));
        let contract = contract.transpose()?;
        match self.part {
            "basics" => return self.basics(next, profile),
            "provider-options" => {
                let options = self.options(profile.get("optionQueries"));
                write(&mut next.profile, "optionQueries", Some(options));
            }
            "catalog-field-mapping" => {
                let mut mapping = object(profile.get("catalogFieldMapping"));
                for name in ["blueprintKey", "categoryKey"] {
                    let text = self.text(name, mapping.get(name), "");
                    mapping.insert(name.into(), text);
                }
                let mapping = Some(mapping.into());
                write(&mut next.profile, "catalogFieldMapping", mapping);
            }
            "selected-options" => {
                let mapping = profile.get("selectedOptionMapping");
                let mapping = mapping.and_then(Value::as_object).map(|mapping| {
                    let mut mapping = mapping.clone();
                    let mut dimensions = list(mapping.get("dimensions"));
                    if let Some(Value::Object(first)) = dimensions.first_mut() {
                        let key =
                            self.text("selectedOptionDimensionKey", first.get("dimensionKey"), "");
                        first.insert("dimensionKey".into(), key);
                    }
                    mapping.insert("dimensions".into(), objects(&dimensions));
                    mapping.into()
                });
                write(&mut next.profile, "selectedOptionMapping", mapping);
            }
            "retirement-plan" => next.retirement = self.retirement(&version.retirement)?,
            EVIDENCE => {
                let text = self.posted("migrationEvidenceText").ok_or_else(|| {
                    refused("migrationEvidence.evidenceText must be a non-empty string.")
                })?;
                next.migration = json!({
                    "evidenceText": text,
                    "fixtureRunId": self.posted("migrationFixtureRunId"),
                    "recordedAt": now,
                    "recordedByUserId": caller.user_id,
                    "recordedForAccountId": caller.account_id,
                    "mappingFingerprintBefore": active.and_then(stored_mapping),
                    "mappingFingerprintAfter": stored_mapping(version),
                });
            }
            _ => {
                self.of_contract(&mut next, version, contract)?;
                return Ok(next);
            }
        }
        // What does not write the contract leaves it at the version's point of its life.
        next.contract_says("lifecycle", &version.lifecycle);
        Ok(next)
    }

    fn basics(&self, mut next: Version, profile: &Members) -> Result<Version, Stop> {
        let status = self
            .choice("status", ["active", "planned"])
            .map(Value::from);
        let status = status.or_else(|| profile.get("status").cloned());
        let is_status = |status: &Value| status == "active" || status == "planned";
        if !status.as_ref().is_none_or(is_status) {
            return Err(refused("status is not a supported value."));
        }
        write(&mut next.profile, "status", status);
        for name in ["capabilities", "supportedScopes", "languageOptions"] {
            let tags = self.tags(name).or_else(|| profile.get(name).cloned());
            if !tags.as_ref().is_none_or(texts) {
                let told = format!("{name} must be an array of strings when provided.");
                return Err(refused(&told));
            }
            write(&mut next.profile, name, tags);
        }
        if let Some(name) = self.posted("displayName") {
            write(&mut next.profile, "displayName", Some(name.into()));
            next.contract_says("displayName", name);
        }
        let lifecycle = self.choice("lifecycle", ["draft", "test"]);
        let lifecycle = lifecycle.map_or_else(|| next.lifecycle.clone(), str::to_owned);
        Ok(next.at(&lifecycle))
    }

    fn options(&self, stored: Option<&Value>) -> Value {
        let mut options = list(stored);
        let index = self.posted("optionQueryIndex").and_then(leading_number);
        // A number below 0 is the first one, and one past the end is none.
        let index = index.unwrap_or_default() as usize;
        if let Some(Value::Object(option)) = options.get_mut(index) {
            for (name, field) in [
                ("displayName", "optionQueryDisplayName"),
                ("scope", "optionQueryScope"),
                ("operation", "optionQueryOperation"),
            ] {
                let text = self.text(field, option.get(name), "");
                option.insert(name.into(), text);
            }
        }
        objects(&options)
    }

    fn retirement(&self, stored: &Value) -> Result<Value, Failed> {
        let number = |value: Option<&Value>| match value {
            Some(value @ Value::Number(_)) => Some(value.clone()),
            value => {
                let number = coerce::number_of(words(value)?);
                number.is_finite().then(|| as_written(&json!(number)))
            }
        };
        let issue = self.posted("retirementTrackingIssue").map(Value::from);
        let issue = number(issue.as_ref());
        let reason = self.posted("retirementReason");
        if issue.is_none() && reason.is_none() {
            return Ok(Value::Null);
        }
        let mut plan = object(Some(stored));
        let issue = issue.or_else(|| number(plan.get("trackingIssue")));
        let otherwise = "Remove retired profile completely before launch.";
        let reason = self.text("retirementReason", plan.get("diagnosticText"), otherwise);
        plan.insert("trackingIssue".into(), issue.unwrap_or_else(|| 0.into()));
        let after = "executable-mapping-contract-activated";
        plan.insert("removeAfter".into(), after.into());
        plan.insert("diagnosticText".into(), reason);
        Ok(plan.into())
    }

    /// The parts that write how a payload is read. Three of them are kept without it too.
    fn of_contract(
        &self,
        next: &mut Version,
        version: &Version,
        contract: Option<&Members>,
    ) -> Result<(), Stop> {
        let profile = &version.profile;
        let is_optional = matches!(self.part, "connector" | "source-contract" | "fixtures");
        if contract.is_none() && !is_optional {
            let told = format!(
                "Profile section '{}' requires an executable mapping contract.",
                self.part
            );
            return Err(refused(&told));
        }
        let of_contract = |name: &str| contract.and_then(|contract| contract.get(name));
        let (name, value) = match self.part {
            "connector" => {
                let connector = self.connector(next, profile, of_contract("connector"))?;
                ("connector", Some(connector))
            }
            "source-contract" => {
                next.source = self.source(&version.source)?;
                ("sourceContract", Some(next.source.clone()))
            }
            "fixtures" => {
                next.fixtures = self.fixtures(&version.fixtures)?;
                ("fixtures", Some(next.fixtures.clone()))
            }
            "source-observation" => {
                let stored = of_contract("sourceObservation").and_then(Value::as_object);
                let mut observation = stored.cloned();
                for (name, field) in [
                    ("observationId", "observationIdPath"),
                    ("externalKey", "externalKeyPath"),
                    ("sourceUrl", "sourceUrlPath"),
                    ("sourceUpdatedAt", "sourceUpdatedAtPath"),
                ] {
                    if let Some(observation) = &mut observation {
                        let expression = self.expression(field, observation.get(name))?;
                        observation.insert(name.into(), expression);
                    }
                }
                ("sourceObservation", observation.map(Value::Object))
            }
            "normalized-observation" => {
                let mut observation = object(of_contract("normalizedObservation"));
                let kind = observation.get("outputKind");
                let kind = self.text("normalizedOutputKind", kind, "unknown");
                observation.insert("outputKind".into(), kind);
                let language = observation.get("languageCode");
                let language = self.expression("normalizedLanguagePath", language)?;
                observation.insert("languageCode".into(), language);
                ("normalizedObservation", Some(observation.into()))
            }
            "external-references" => {
                let rules = "externalReferenceExtractionRules";
                let kept = object(profile.get(rules));
                write(&mut next.profile, rules, Some(kept.into()));
                let references = of_contract("externalReferences");
                let references = self.references(references, &version.provider);
                ("externalReferences", Some(references))
            }
            "reference-hierarchy" => {
                let mapping = "referenceHierarchyMapping";
                let kept = object(profile.get(mapping));
                write(&mut next.profile, mapping, Some(kept.into()));
                let mut levels = list(of_contract("referenceHierarchy"));
                if let Some(Value::Object(first)) = levels.first_mut() {
                    for (name, field) in [
                        ("targetTypeKey", "referenceHierarchyType"),
                        (
                            "providerAttributeKey",
                            "referenceHierarchyProviderAttribute",
                        ),
                    ] {
                        let text = self.text(field, first.get(name), "");
                        first.insert(name.into(), text);
                    }
                }
                ("referenceHierarchy", Some(objects(&levels)))
            }
            "duplicate-prevention" => {
                for name in ["duplicatePreventionMapping", "ambiguityRules"] {
                    let kept = object(profile.get(name));
                    write(&mut next.profile, name, Some(kept.into()));
                }
                let mut rules = object(of_contract("duplicatePrevention"));
                let exact = "exactExternalCatalogItemReferencesFirst";
                // A form leaves out a box that is not ticked.
                let is_exact = self.choice(exact, ["on", "true"]).is_some();
                rules.insert(exact.into(), is_exact.into());
                for (name, otherwise) in [
                    ("ambiguousCandidatePolicy", "review-only"),
                    ("replayPolicy", "same-profile-version"),
                ] {
                    let text = self.text(name, rules.get(name), otherwise);
                    rules.insert(name.into(), text);
                }
                ("duplicatePrevention", Some(rules.into()))
            }
            "promotion-plan" => {
                let mut plan = object(of_contract("promotionCommandPlan"));
                let kind = plan.get("planKind");
                let kind = self.text("promotionPlanKind", kind, "catalog-item-promotion");
                plan.insert("planKind".into(), kind);
                plan.insert("requiresReview".into(), true.into());
                ("promotionCommandPlan", Some(plan.into()))
            }
            _ => return Err(Failed("a part has no rules".into()).into()),
        };
        if let Some(contract) = &mut next.contract {
            write(contract, name, value);
        }
        Ok(())
    }

    /// Writes the profile's connector, and gives the one of the contract.
    fn connector(
        &self,
        next: &mut Version,
        profile: &Value,
        stored: Option<&Value>,
    ) -> Result<Value, Stop> {
        let posted = self.posted("connectorKind").map(Value::from);
        let of_profile = || Ok::<_, Failed>(member(inner(profile, "connector")?, "kind")?.cloned());
        let mut connector = Value::Object(object(profile.get("connector")));
        let kind = match &posted {
            Some(kind) => Some(kind.clone()),
            None => of_profile()?,
        };
        write(&mut connector, "kind", kind);
        if let Some(url) = self.posted("connectorBaseUrl") {
            write(&mut connector, "baseUrl", Some(url.into()));
        }
        write(&mut next.profile, "connector", Some(connector));
        let mut mapping = Value::Object(object(stored));
        let kind = posted.or_else(|| words(mapping.get("kind")).map(Value::from));
        let kind = match kind {
            Some(kind) => Some(kind),
            None => of_profile()?,
        };
        write(&mut mapping, "kind", kind);
        for (name, field) in [
            ("transportOwns", "connectorTransportOwns"),
            ("mappingOwns", "connectorMappingOwns"),
        ] {
            let tags = self.tags(field).unwrap_or_else(|| {
                let kept = list(mapping.get(name)).into_iter();
                kept.filter(Value::is_string).collect()
            });
            write(&mut mapping, name, Some(tags));
        }
        Ok(mapping)
    }

    fn source(&self, stored: &Value) -> Result<Value, Stop> {
        let required = |name: &str, field: &str| {
            let text = self.posted(field).map(Value::from);
            let text = text.or_else(|| member(stored, name).ok()?.cloned());
            let text = text.filter(|text| words(Some(text)).is_some());
            text.ok_or_else(|| {
                refused(&format!(
                    "sourceContract.{name} must be a non-empty string."
                ))
            })
        };
        let optional = |name: &str, field: &str| {
            let text = self.or_none(field, stored.get(name));
            let text = text.filter(|text| text.is_null() || text.is_string());
            text.ok_or_else(|| refused(&format!("sourceContract.{name} must be a string or null.")))
        };
        Ok(json!({
            "owner": required("owner", "sourceOwner")?,
            "repository": optional("repository", "sourceRepository")?,
            "commit": optional("commit", "sourceCommit")?,
            "documentPath": required("documentPath", "sourceDocumentPath")?,
            "fixtureSetVersion": required("fixtureSetVersion", "fixtureSetVersion")?,
        }))
    }

    fn fixtures(&self, stored: &Value) -> Result<Value, Stop> {
        let root = self.posted("fixtureRoot").map(Value::from);
        let root = root.or_else(|| stored.get("fixtureRoot").cloned());
        let root = root.filter(|root| words(Some(root)).is_some());
        let root =
            root.ok_or_else(|| refused("fixtures.fixtureRoot must be a non-empty string."))?;
        let mut fixtures = json!({ "fixtureRoot": root, "liveProviderCallsAllowed": false });
        let flows = self.tags("coveredFlows");
        let flows = flows.or_else(|| stored.get("coveredFlows").cloned());
        if !flows.as_ref().is_none_or(texts) {
            let told = "fixtures.coveredFlows must be an array of strings when provided.";
            return Err(refused(told));
        }
        write(&mut fixtures, "coveredFlows", flows);
        Ok(fixtures)
    }

    fn references(&self, stored: Option<&Value>, provider: &str) -> Value {
        let mut references = list(stored);
        let mut first = object(references.first());
        for (name, field, otherwise) in [
            ("providerKey", "externalReferenceProviderKey", provider),
            (
                "target",
                "externalReferenceTarget",
                "catalog-item-reference",
            ),
            ("externalKeyPrefix", "externalKeyPrefix", ""),
        ] {
            let text = self.text(field, first.get(name), otherwise);
            first.insert(name.into(), text);
        }
        if references.is_empty() {
            references.push(first.into());
        } else {
            references[0] = first.into();
        }
        objects(&references)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::tests::version;

    const NOW: &str = "2026-02-03T04:05:06.789Z";

    fn told(stop: Stop) -> String {
        match stop {
            Stop::Told(answer) => {
                assert_eq!(answer.status, StatusCode::BAD_REQUEST);
                answer.body["error"]["message"].as_str().unwrap().to_owned()
            }
            Stop::Failed(failed) => panic!("{failed:?}"),
        }
    }

    fn changed_from(version: &Version, part: &str, fields: Value) -> Result<Version, Stop> {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![],
        };
        let edit = Edit::read(part, Some(&fields))?;
        edit.applied(version, None, (&caller, NOW))
    }

    fn changed(part: &str, fields: Value) -> Version {
        changed_from(&version(), part, fields).unwrap()
    }

    #[test]
    fn a_part_takes_the_fields_of_its_form() {
        let refused =
            |part: &str, fields: Value| told(Edit::read(part, Some(&fields)).unwrap_err());
        assert_eq!(
            refused("raw", json!({})),
            "Unsupported profile section update command."
        );
        for none in [None, Some(&Value::Null), Some(&json!([]))] {
            assert_eq!(
                told(Edit::read("basics", none).unwrap_err()),
                "fields must be a JSON object of the section's fields."
            );
        }
        // Whole numbers come first, whatever the others are.
        assert_eq!(
            refused("basics", json!({ "status": 1, "7": "x" })),
            "Profile section 'basics' has no field '7'."
        );
        assert_eq!(
            refused("basics", json!({ "status": null, "x": "x" })),
            "fields.status must be a string."
        );
        assert_eq!(
            refused("fixtures", json!({ "liveProviderCallsAllowed": "true" })),
            "fields.liveProviderCallsAllowed must remain false."
        );
        let fields = json!({ "promotionRequiresReview": " true ", "promotionPlanKind": "a" });
        let edit = Edit::read("promotion-plan", Some(&fields)).unwrap();
        assert_eq!(edit.fields, HashMap::from([("promotionPlanKind", "a")]));
    }

    #[test]
    fn a_field_left_out_keeps_what_is_stored() {
        let version = version();
        let next = changed("basics", json!({}));
        assert_eq!(next, version);
        let next = changed(
            "basics",
            json!({ "displayName": " Cards ", "lifecycle": "draft", "status": " planned", "supportedScopes": "set,, series " }),
        );
        assert_eq!(next.lifecycle, "draft");
        assert_eq!(next.profile["displayName"], "Cards");
        assert_eq!(next.profile["status"], "active");
        assert_eq!(next.profile["supportedScopes"], json!(["set", "series"]));
        let contract = next.contract.unwrap();
        assert_eq!(
            (&contract["displayName"], &contract["lifecycle"]),
            (&json!("Cards"), &json!("draft"))
        );
        let mut odd = version.clone();
        odd.profile["status"] = "retired".into();
        let refused = told(changed_from(&odd, "basics", json!({})).unwrap_err());
        assert_eq!(refused, "status is not a supported value.");
    }

    #[test]
    fn one_option_is_named_by_its_place() {
        let mut version = version();
        version.profile["optionQueries"] = json!([{ "scope": " a ", "more": 1 }, 7]);
        let options = |fields: Value| {
            let next = changed_from(&version, "provider-options", fields).unwrap();
            next.profile["optionQueries"].clone()
        };
        let first =
            json!([{ "scope": "a", "more": 1, "displayName": "Sets", "operation": "" }, {}]);
        for index in [" 0 ", "-3", "x", "0.9"] {
            let fields = json!({ "optionQueryIndex": index, "optionQueryDisplayName": "Sets" });
            assert_eq!(options(fields), first, "{index}");
        }
        let kept = json!([{ "scope": " a ", "more": 1 }, {}]);
        for index in ["1", "2", "2nd", "99999999999999999999999"] {
            assert_eq!(options(json!({ "optionQueryIndex": index })), kept);
        }
    }

    #[test]
    fn a_path_as_it_was_shown_leaves_an_expression_alone() {
        let edit = |path: &str, stored: Value| {
            let fields = json!({ "normalizedLanguagePath": path });
            let edit = Edit::read("normalized-observation", Some(&fields)).unwrap();
            edit.expression("normalizedLanguagePath", Some(&stored))
                .unwrap()
        };
        let constant = json!({ "owner": "x", "selector": { "kind": "constant", "value": 7.0 } });
        assert_eq!(edit(" ", constant.clone()), constant);
        assert_eq!(edit(" 7 ", constant.clone()), constant);
        let path = json!({
            "owner": "x", "selector": { "kind": "path", "value": 7.0, "path": "lang" },
        });
        assert_eq!(edit("lang", constant), path);
        let template = json!({ "selector": { "kind": "template", "template": "{a}" } });
        assert_eq!(edit("{a}", template.clone()), template);
        let owned = json!({ "owner": "catalog" });
        assert_eq!(edit("catalog", owned.clone()), owned);
        let new = json!({
            "owner": "catalog-truth", "uses": ["source-payload"], "redaction": "none",
            "selector": {
                "required": true, "nullPolicy": "diagnostic", "kind": "path", "path": "lang",
            },
        });
        assert_eq!(edit("lang", Value::Null), new);
        assert_eq!(edit("", Value::Null)["selector"]["path"], "");
    }

    #[test]
    fn some_parts_need_the_contract_they_write() {
        let mut plain = version();
        plain.contract = None;
        for (part, _) in PARTS {
            let answer = changed_from(&plain, part, json!({ "migrationEvidenceText": "a" }));
            if part == EVIDENCE {
                let next = answer.unwrap();
                assert_eq!(next.migration["mappingFingerprintAfter"], Value::Null);
                continue;
            }
            assert!(told(answer.unwrap_err()).contains("has no field"));
            let answer = changed_from(&plain, part, json!({}));
            let needs =
                format!("Profile section '{part}' requires an executable mapping contract.");
            match part {
                "source-observation"
                | "normalized-observation"
                | "external-references"
                | "reference-hierarchy"
                | "duplicate-prevention"
                | "promotion-plan" => assert_eq!(told(answer.unwrap_err()), needs),
                "source-contract" => assert_eq!(
                    told(answer.unwrap_err()),
                    "sourceContract.repository must be a string or null."
                ),
                _ => assert_eq!(answer.unwrap().contract, None, "{part}"),
            }
        }
    }

    #[test]
    fn a_connector_and_a_source_are_written_twice() {
        let fields = json!({
            "connectorKind": "graph", "connectorBaseUrl": "https://api.example", "connectorMappingOwns": "a,b",
        });
        let next = changed("connector", fields);
        let expected =
            json!({ "kind": "graph", "aB": 1.0, "ab": 2, "baseUrl": "https://api.example" });
        assert_eq!(next.profile["connector"], as_written(&expected));
        let expected = json!({ "kind": "graph", "transportOwns": [], "mappingOwns": ["a", "b"] });
        assert_eq!(next.contract.unwrap()["connector"], expected);
        let fields = json!({
            "sourceRepository": " ", "sourceCommit": "c", "sourceDocumentPath": "d", "fixtureSetVersion": "1",
        });
        let next = changed("source-contract", fields);
        let expected = json!({
            "owner": "TCGdex", "repository": null, "commit": "c", "documentPath": "d",
            "fixtureSetVersion": "1",
        });
        assert_eq!(next.source, expected);
        assert_eq!(next.contract.unwrap()["sourceContract"], expected);
    }

    #[test]
    fn a_box_that_is_not_ticked_is_left_out() {
        let exact = |fields: Value| {
            let next = changed("duplicate-prevention", fields);
            let rules = next.contract.unwrap()["duplicatePrevention"].clone();
            assert_eq!(rules["replayPolicy"], "same-profile-version");
            rules["exactExternalCatalogItemReferencesFirst"].clone()
        };
        assert_eq!(exact(json!({})), false);
        for (text, is_exact) in [("on", true), ("true", true), ("yes", false), (" on", false)] {
            let fields = json!({ "exactExternalCatalogItemReferencesFirst": text });
            assert_eq!(exact(fields), is_exact, "{text}");
        }
    }

    #[test]
    fn a_plan_to_retire_is_an_issue_or_a_reason() {
        let plan = |issue: &str, reason: &str| {
            let fields = json!({ "retirementTrackingIssue": issue, "retirementReason": reason });
            changed("retirement-plan", fields).retirement
        };
        assert_eq!(plan("", " "), Value::Null);
        assert_eq!(plan("none", ""), Value::Null);
        let after = "executable-mapping-contract-activated";
        let expected = json!({
            "trackingIssue": 7, "removeAfter": after,
            "diagnosticText": "Remove retired profile completely before launch.",
        });
        assert_eq!(plan(" 7.0 ", ""), expected);
        let expected = json!({ "trackingIssue": 0, "removeAfter": after, "diagnosticText": "a" });
        assert_eq!(plan("", " a "), expected);
    }

    #[test]
    fn evidence_is_stamped_with_what_it_is_about() {
        let mut version = version();
        version.contract.as_mut().unwrap()["sourceObservation"] = json!({});
        let fields = json!({ "migrationEvidenceText": " seen ", "migrationFixtureRunId": " " });
        let next = changed_from(&version, EVIDENCE, fields).unwrap();
        let expected = json!({
            "evidenceText": "seen", "fixtureRunId": null, "recordedAt": NOW,
            "recordedByUserId": "usr_1", "recordedForAccountId": "acc_1",
            "mappingFingerprintBefore": null,
            "mappingFingerprintAfter": stored_mapping(&version).unwrap(),
        });
        assert_eq!(next.migration, expected);
        let refused = changed_from(&version, EVIDENCE, json!({})).unwrap_err();
        assert_eq!(
            told(refused),
            "migrationEvidence.evidenceText must be a non-empty string."
        );
    }
}
