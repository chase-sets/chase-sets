//! What a profile version's mapping says, as an operator reads it: the values of the sections'
//! fields (`primary-workbench-profile-section-fields.ts`) and the rows a dry run shows as evidence
//! (`primary-workbench-profile-mapping-rows.ts`). A mapping is stored as it was written, so a member
//! of another kind than expected counts as missing.

use chase_sets_projection_runner::js;
use serde_json::{Value, json};

use crate::{
    context,
    support::{list, plain, text, texts},
};

/// `stringValue`
fn said(value: &Value) -> Option<&str> {
    let text = js::trim(value.as_str()?);
    (!text.is_empty()).then_some(text)
}

/// `firstRecord`
fn first(value: &Value) -> &Value {
    let mut items = value.as_array().into_iter().flatten();
    items.find(|item| item.is_object()).unwrap_or(&Value::Null)
}

fn count(value: &Value) -> String {
    let count = match value {
        Value::Array(items) => items.len(),
        _ => 0,
    };
    count.to_string()
}

fn members(value: &Value) -> String {
    value
        .as_object()
        .map_or(0, |members| members.len())
        .to_string()
}

/// `String(value)`
pub(crate) fn string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => {
            let items = items.iter().map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    string(item)
                }
            });
            items.collect::<Vec<_>>().join(",")
        }
        Value::Object(_) => "[object Object]".to_owned(),
        _ => js::stringify(value),
    }
}

/// `expressionSummary`
fn summary(expression: &Value) -> String {
    let selector = &expression["selector"];
    let Some(kind) = said(&selector["kind"]) else {
        return said(&expression["owner"]).unwrap_or_default().to_owned();
    };
    let named = |name: &str| said(&selector[name]).unwrap_or_default().to_owned();
    match kind {
        "path" => named("path"),
        "template" => named("template"),
        "constant" => selector.get("value").map(string).unwrap_or_default(),
        "named-runtime-selector" => named("functionKey"),
        kind => kind.to_owned(),
    }
}

/// `compactMappingSummary`: the start and the end of a long one.
fn compact(summary: &str) -> String {
    let text = Some(js::trim(summary)).filter(|text| !text.is_empty());
    let text = text.unwrap_or("Configured mapping expression");
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= 120 {
        return text.to_owned();
    }
    let start = String::from_utf16_lossy(&units[..72]);
    let end = String::from_utf16_lossy(&units[units.len() - 36..]);
    format!("{start}...{end}")
}

/// What a field of a section shows.
pub(crate) fn field(profile: &Value, name: &str) -> String {
    let own = &profile["profile"];
    let contract = &profile["executableMappingContract"];
    let query = first(&own["optionQueries"]);
    let connector = &contract["connector"];
    let fields = &own["catalogFieldMapping"];
    let observation = &contract["sourceObservation"];
    let normalized = &contract["normalizedObservation"];
    let reference = first(&contract["externalReferences"]);
    let options = &own["selectedOptionMapping"];
    let hierarchy = first(&contract["referenceHierarchy"]);
    let duplicates = &contract["duplicatePrevention"];
    let plan = &contract["promotionCommandPlan"];
    let source = &profile["sourceContract"];
    let evidence = &profile["migrationEvidence"];
    let told = |value: &Value| said(value).unwrap_or_default().to_owned();
    let either = |one: &Value, other: &Value| {
        let found = said(one).or_else(|| said(other));
        found.unwrap_or_default().to_owned()
    };
    let is = |value: &Value, otherwise: bool| value.as_bool().unwrap_or(otherwise).to_string();
    match name {
        "displayName" | "lifecycle" | "status" | "connectorKind" => plain(profile, name).to_owned(),
        "capabilities" | "supportedScopes" | "languageOptions" => texts(profile, name).join(", "),
        "optionQueryIndex" => "0".to_owned(),
        "optionQueryDisplayName" => told(&query["displayName"]),
        "optionQueryScope" => told(&query["scope"]),
        "optionQueryOperation" => told(&query["operation"]),
        "connectorBaseUrl" => told(&own["connector"]["baseUrl"]),
        "connectorTransportOwns" => texts(connector, "transportOwns").join(", "),
        "connectorMappingOwns" => texts(connector, "mappingOwns").join(", "),
        "blueprintKey" | "categoryKey" => told(&fields[name]),
        "fieldKeyCount" => members(&fields["fieldKeys"]),
        "sourceOwner" => plain(source, "owner").to_owned(),
        "sourceRepository" => plain(source, "repository").to_owned(),
        "sourceCommit" => plain(source, "commit").to_owned(),
        "sourceDocumentPath" => plain(source, "documentPath").to_owned(),
        "fixtureSetVersion" => plain(source, name).to_owned(),
        "fixtureRoot" => plain(&profile["fixtures"], name).to_owned(),
        "coveredFlows" => texts(&profile["fixtures"], name).join(", "),
        "liveProviderCallsAllowed" => string(&profile["fixtures"][name]),
        "observationIdPath" => summary(&observation["observationId"]),
        "externalKeyPath" => summary(&observation["externalKey"]),
        "sourceUrlPath" => summary(&observation["sourceUrl"]),
        "sourceUpdatedAtPath" => summary(&observation["sourceUpdatedAt"]),
        "normalizedOutputKind" => said(&normalized["outputKind"])
            .unwrap_or_else(|| plain(profile, "mappingOutputKind"))
            .to_owned(),
        "normalizedLanguagePath" => summary(&normalized["languageCode"]),
        "normalizedFieldCount" => members(&normalized["fields"]),
        "hashMaterialCount" => count(&normalized["hashMaterial"]),
        "externalReferenceProviderKey" => told(&reference["providerKey"]),
        "externalReferenceTarget" => told(&reference["target"]),
        "externalKeyPrefix" => told(&reference[name]),
        "externalReferenceCount" => count(&contract["externalReferences"]),
        "selectedOptionDimensionKey" => told(&first(&options["dimensions"])["dimensionKey"]),
        "selectedOptionSource" => either(
            &contract["selectedOptions"]["missingOrUnknownOptionPolicy"],
            &options["source"],
        ),
        "selectedOptionDimensionCount" => count(&options["dimensions"]),
        "referenceHierarchyType" => told(&hierarchy["targetTypeKey"]),
        "referenceHierarchyProviderAttribute" => either(
            &hierarchy["providerAttributeKey"],
            &own["referenceHierarchyMapping"]["providerAttributeKey"],
        ),
        "referenceHierarchyContractCount" => count(&contract["referenceHierarchy"]),
        "exactExternalCatalogItemReferencesFirst" => is(&duplicates[name], false),
        "ambiguousCandidatePolicy" | "replayPolicy" => told(&duplicates[name]),
        "duplicatePreventionMappingSource" => told(&own["duplicatePreventionMapping"]["source"]),
        "promotionPlanKind" => told(&plan["planKind"]),
        "promotionRequiresReview" => is(&plan["requiresReview"], true),
        "promotionCommandCount" => count(&plan["commands"]),
        "retirementTrackingIssue" => {
            let issue = &profile["retirementPlan"]["trackingIssue"];
            let issue = Some(issue).filter(|issue| issue.is_number());
            issue.map(string).unwrap_or_default()
        }
        "retirementReason" => told(&profile["retirementPlan"]["reason"]),
        "migrationEvidenceText" => plain(evidence, "evidenceText").to_owned(),
        "migrationFixtureRunId" => plain(evidence, "fixtureRunId").to_owned(),
        "migrationFingerprintBefore" => plain(evidence, "mappingFingerprintBefore").to_owned(),
        "migrationFingerprintAfter" => plain(evidence, "mappingFingerprintAfter").to_owned(),
        "migrationRecordedAt" => plain(evidence, "recordedAt").to_owned(),
        _ => String::new(),
    }
}

/// The option queries a section's edit chooses from.
pub(crate) fn option_queries(profile: &Value) -> Vec<Value> {
    let queries = list(&profile["profile"], "optionQueries")
        .iter()
        .enumerate();
    queries
        .map(|(at, query)| {
            let name = said(&query["displayName"]).map(str::to_owned);
            json!({
                "value": at.to_string(),
                "label": name.unwrap_or_else(|| format!("Option query {}", at + 1)),
            })
        })
        .collect()
}

/// The rows of one section, with the faults found in each.
struct Rows<'a> {
    faults: &'a [Value],
    rows: Vec<Value>,
}

impl Rows<'_> {
    /// `diagnosticsForPath`
    fn faults_at(&self, path: &str) -> Vec<&Value> {
        let below = format!("{path}.");
        let is_at = |fault: &&Value| {
            text(fault, "path").is_some_and(|own| own == path || own.starts_with(&below))
        };
        self.faults.iter().filter(is_at).collect()
    }

    /// `addMappingExpressionRow`
    fn expression(&mut self, key: &str, label: &str, path: &str, value: &Value) {
        if value.is_object() {
            let mut row = expression_row(key, label, path, value);
            row["diagnostics"] = json!(self.faults_at(path));
            self.rows.push(row);
        }
    }

    /// `addMappingRecordRow`
    fn record(&mut self, key: &str, label: &str, path: &str, value: Option<&Value>) {
        let summary = value.map(string).unwrap_or_default();
        if !summary.is_empty() {
            self.rows.push(json!({
                "key": key,
                "label": label,
                "path": path,
                "summary": compact(&summary),
                "owner": null,
                "uses": [],
                "diagnostics": self.faults_at(path),
            }));
        }
    }
}

/// `validationExpressionEvidenceRow`
fn expression_row(key: &str, label: &str, path: &str, expression: &Value) -> Value {
    json!({
        "key": key,
        "label": label,
        "path": path,
        "summary": compact(&summary(expression)),
        "owner": said(&expression["owner"]),
        "uses": texts(expression, "uses"),
        "diagnostics": [],
    })
}

/// The first member of these that says something, as `??` takes it.
fn either<'a>(record: &'a Value, names: &[&str]) -> Option<&'a Value> {
    let mut members = names.iter().map(|name| &record[*name]);
    members.find(|value| !value.is_null())
}

/// `profileSectionMappingRows` of the options a provider's words select.
pub(crate) fn option_rows(profile: &Value, faults: &[Value]) -> Vec<Value> {
    let mut rows = Rows {
        faults,
        rows: Vec::new(),
    };
    let contract = &profile["executableMappingContract"];
    for (at, reference) in list(contract, "externalReferences").iter().enumerate() {
        let options = &reference["selectedOptions"];
        for (of, dimension) in list(options, "dimensions").iter().enumerate() {
            let name = said(&dimension["dimensionKey"]).map(str::to_owned);
            let name = name.unwrap_or_else(|| format!("dimension {}", of + 1));
            rows.expression(
                &format!("selected-options.{at}.{of}"),
                &format!("Selected option: {name}"),
                &format!(
                    "executableMappingContract.externalReferences.{at}.selectedOptions.dimensions.{of}.providerValue"
                ),
                &dimension["providerValue"],
            );
        }
    }
    let mapping = &profile["profile"]["selectedOptionMapping"];
    for (at, dimension) in list(mapping, "dimensions").iter().enumerate() {
        let name = said(&dimension["dimensionKey"]).map(str::to_owned);
        let name = name.unwrap_or_else(|| (at + 1).to_string());
        rows.record(
            &format!("selected-option-mapping.{at}"),
            &format!("Option dimension: {name}"),
            &format!("profile.selectedOptionMapping.dimensions.{at}"),
            either(
                dimension,
                &["sourcePath", "providerValuePath", "optionLookupTableKey"],
            ),
        );
    }
    rows.rows
}

/// `profileSectionMappingRows` of what keeps a card from being stored twice.
pub(crate) fn duplicate_rows(profile: &Value, faults: &[Value]) -> Vec<Value> {
    let mut rows = Rows {
        faults,
        rows: Vec::new(),
    };
    let prevention = &profile["executableMappingContract"]["duplicatePrevention"];
    const PLACE: &str = "executableMappingContract.duplicatePrevention";
    let evidence = list(prevention, "mergeCandidateEvidence").iter();
    for (at, expression) in evidence.enumerate() {
        rows.expression(
            &format!("duplicate-prevention.mergeCandidateEvidence.{at}"),
            &format!("Merge evidence {}", at + 1),
            &format!("{PLACE}.mergeCandidateEvidence.{at}"),
            expression,
        );
    }
    for (at, rule) in list(prevention, "identityRules").iter().enumerate() {
        let name = said(&rule["ruleKey"]).map(str::to_owned);
        let name = name.unwrap_or_else(|| format!("Rule {}", at + 1));
        for (of, expression) in list(rule, "evidence").iter().enumerate() {
            rows.expression(
                &format!("duplicate-prevention.identityRules.{at}.{of}"),
                &format!("{name} evidence {}", of + 1),
                &format!("{PLACE}.identityRules.{at}.evidence.{of}"),
                expression,
            );
        }
    }
    let mapping = &profile["profile"]["duplicatePreventionMapping"];
    for (at, rule) in list(mapping, "rules").iter().enumerate() {
        let name = said(&rule["ruleKey"]).map(str::to_owned);
        let name = name.unwrap_or_else(|| (at + 1).to_string());
        rows.record(
            &format!("duplicate-prevention.mapping.{at}"),
            &format!("Duplicate rule: {name}"),
            &format!("profile.duplicatePreventionMapping.rules.{at}"),
            either(rule, &["sourcePath", "matchKind"]),
        );
    }
    rows.rows
}

/// `validationPromotionCommandPreviewFor`: the commands a promotion runs, and what they are given.
pub(crate) fn commands(profile: &Value) -> Vec<Value> {
    let plan = &profile["executableMappingContract"]["promotionCommandPlan"];
    let commands = list(plan, "commands").iter().enumerate();
    commands
        .map(|(at, command)| {
            let inputs = command["inputs"].as_object();
            let mut inputs: Vec<(&String, &Value)> = inputs.into_iter().flatten().collect();
            inputs.sort_by(|(left, _), (right, _)| context::compare(left, right));
            let inputs = inputs.into_iter().map(|(name, expression)| {
                let place = format!(
                    "executableMappingContract.promotionCommandPlan.commands.{at}.inputs.{name}"
                );
                expression_row(
                    &format!("promotion-command.{at}.{name}"),
                    name,
                    &place,
                    expression,
                )
            });
            let name = said(&command["commandName"]).map(str::to_owned);
            json!({
                "commandName": name.unwrap_or_else(|| format!("Command {}", at + 1)),
                "inputs": inputs.collect::<Vec<_>>(),
            })
        })
        .collect()
}
