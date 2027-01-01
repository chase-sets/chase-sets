//! A provider's profile version as an operator reads and edits it
//! (`primary-workbench-profile-authoring.ts`, `primary-workbench-profile-section-workspaces.ts`).
//! The words are the ones the TypeScript tells (`words.json`, which its test writes).

use std::sync::LazyLock;

use serde_json::{Value, json};

use crate::{
    context::Params,
    mapping,
    page::Core,
    selection::Input,
    support::{Names, action_state, add_jobs, is, list, plain, provider_href, text, texts},
    truthy,
};

/// What the TypeScript names the sections, their fields and the lifecycle's changes.
pub(crate) static WORDS: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("words.json")).unwrap_or_default());

const EDIT: &str = "provider-profile.edit-section";

/// `profileAuthoringFor`. None where the version does not say who it is, or a section has no
/// fingerprint its edit could be checked against.
pub(crate) fn told(core: &Core<'_>, input: &Input<'_>, generated_at: &str) -> Option<Value> {
    let profile = core.selection.profile;
    let is_named = |profile: &Value| {
        let names = ["providerKey", "profileKey", "profileVersion"];
        names.iter().all(|name| !plain(profile, name).is_empty())
    };
    if !profile.is_none_or(is_named) {
        return None;
    }
    let context = core.context();
    let status = if profile.is_some() {
        "ready"
    } else if truthy(&core.selection.asked_version).is_some() {
        "stale-selection"
    } else {
        "missing-profile"
    };
    let mut blockers = Names::default();
    if !input.can_manage {
        blockers.add("permission-denied");
    }
    if profile.is_none() {
        blockers.add("profile-version-missing");
    }
    add_jobs(&mut blockers, core.active_jobs());
    let own_key = profile.and_then(|profile| text(profile, "providerKey"));
    let submit = provider_href(context.provider_key.as_deref().or(own_key), None);
    let sections = match profile {
        Some(profile) => sections(core, input, profile, &submit)?,
        None => Vec::new(),
    };
    let facts = profile.map(facts).unwrap_or_default();
    let restriction = match profile {
        None if status == "stale-selection" => "stale".to_owned(),
        None => "missing".to_owned(),
        Some(profile) => plain(profile, "lifecycle").to_lowercase(),
    };
    let restrictions = &WORDS["restrictions"];
    let restrictions = restrictions
        .get(&restriction)
        .unwrap_or(&restrictions["active"]);
    Some(json!({
        "status": status,
        "generatedAt": generated_at,
        "selectedProfile": profile.map(|profile| overview(profile, &facts)),
        "activeProfile": core.selection.active.map(option),
        "returnToPrimaryHref": context.back_href(),
        "sectionGroups": WORDS["groups"],
        "sectionWorkspaces": sections,
        "cloneDraft": {
            "commandKey": "provider-profile.clone",
            "sourceProviderKey": own_key,
            "sourceProfileVersion": profile.map(|profile| &profile["profileVersion"]),
            "targetProfileVersion": profile.map(|profile| next_draft(profile, input.profiles)),
            "targetLifecycle": "draft",
            "state": action_state(&blockers, "available"),
            "blockers": blockers.told(),
            "submitHref": submit,
            "lifecycleRestrictions": restrictions,
            "immutableIdentityFacts": facts,
        },
    }))
}

/// `profileOverviewFor`
fn overview(profile: &Value, facts: &[Value]) -> Value {
    let evidence = &profile["migrationEvidence"];
    let audit = &profile["authoringAudit"];
    let validation = &profile["validation"];
    let faults = list(validation, "diagnostics");
    let print = ["mappingFingerprintAfter", "mappingFingerprintBefore"];
    let print = print.iter().find_map(|name| text(evidence, name));
    json!({
        "providerKey": profile["providerKey"],
        "profileKey": profile["profileKey"],
        "profileVersion": profile["profileVersion"],
        "displayName": profile["displayName"],
        "lifecycle": profile["lifecycle"],
        "active": profile["active"],
        "status": profile["status"],
        "connectorKind": profile["connectorKind"],
        "capabilities": profile["capabilities"],
        "supportedScopes": profile["supportedScopes"],
        "languageOptions": profile["languageOptions"],
        "mappingOutputKind": profile["mappingOutputKind"],
        "hasExecutableMappingContract": profile["hasExecutableMappingContract"],
        "mappingFingerprint": print,
        "referenceCount": profile["referenceCount"],
        "sourceContract": profile["sourceContract"],
        "fixtures": profile["fixtures"],
        "validation": {
            "status": validation["status"],
            "diagnosticCount": faults.len(),
            "latestDiagnosticText": faults.last().map(|fault| &fault["diagnosticText"]),
        },
        "migrationEvidence": {
            "state": if evidence.is_null() { "not-recorded" } else { "recorded" },
            "recordedAt": evidence["recordedAt"],
            "fixtureRunId": evidence["fixtureRunId"],
            "mappingFingerprintBefore": evidence["mappingFingerprintBefore"],
            "mappingFingerprintAfter": evidence["mappingFingerprintAfter"],
        },
        "authoringAudit": {
            "createdAt": audit["createdAt"],
            "createdByUserId": audit["createdByUserId"],
            "createdForAccountId": audit["createdForAccountId"],
            "updatedAt": audit["updatedAt"],
            "updatedByUserId": audit["updatedByUserId"],
            "updatedForAccountId": audit["updatedForAccountId"],
        },
        "immutableIdentityFacts": facts,
    })
}

/// `immutableProfileFactsFor`: what a draft keeps of the version it is made from.
fn facts(profile: &Value) -> Vec<Value> {
    let nothing = plain(&WORDS, "notSelected");
    let source = &profile["sourceContract"];
    let scopes = texts(profile, "supportedScopes").join(", ");
    let facts = list(&WORDS, "facts").iter().map(|fact| {
        let value = match plain(fact, "key") {
            "provider-key" => plain(profile, "providerKey"),
            "profile-key" => plain(profile, "profileKey"),
            "source-contract-owner" => plain(source, "owner"),
            "source-contract-repository" => text(source, "repository").unwrap_or(nothing),
            "connector-kind" => plain(profile, "connectorKind"),
            _ if scopes.is_empty() => nothing,
            _ => &scopes,
        };
        json!({ "key": fact["key"], "label": fact["label"], "value": value })
    });
    facts.collect()
}

/// `profileOptionFor`
fn option(profile: &Value) -> Value {
    json!({
        "providerKey": profile["providerKey"],
        "profileKey": profile["profileKey"],
        "profileVersion": profile["profileVersion"],
        "displayName": profile["displayName"],
        "lifecycle": profile["lifecycle"],
        "active": profile["active"],
        "status": profile["status"],
        "href": provider_href(text(profile, "providerKey"), text(profile, "profileVersion")),
    })
}

/// `nextDraftProfileVersion`: a name that no version of the provider has.
fn next_draft(profile: &Value, profiles: &[Value]) -> String {
    let provider = text(profile, "providerKey");
    let is_free = |version: &String| {
        let mut known = profiles.iter();
        !known.any(|known| {
            text(known, "providerKey") == provider
                && text(known, "profileVersion") == Some(version.as_str())
        })
    };
    let base = format!("{}-draft", plain(profile, "profileVersion"));
    let later = (2..).map(|at| format!("{base}-{at}"));
    let mut names = std::iter::once(base.clone()).chain(later);
    names.find(is_free).unwrap_or(base)
}

/// `profileSectionWorkspacesFor`
fn sections(
    core: &Core<'_>,
    input: &Input<'_>,
    profile: &Value,
    submit: &str,
) -> Option<Vec<Value>> {
    let params = Params::of(input.url.query());
    let result = match params.get("commandResult") {
        Some("section-saved") => "saved",
        Some("section-conflict") => "conflict",
        Some("section-invalid") => "invalid",
        Some("command-failed") => "failed",
        _ => "not-submitted",
    };
    let edited = params.get("commandSection");
    let edited = edited.filter(|_| params.get("commandIntent") == Some(EDIT));
    let sections = list(&WORDS, "sections").iter().map(|words| {
        let key = plain(words, "sectionKey");
        let print = text(&profile["sectionFingerprints"], key).filter(|print| !print.is_empty())?;
        let outcome = if edited == Some(key) {
            result
        } else {
            "not-submitted"
        };
        let mut blockers = Names::default();
        if !input.can_manage {
            blockers.add("permission-denied");
        }
        if !takes_edits(profile) {
            blockers.add("profile-section-read-only");
        }
        add_jobs(&mut blockers, core.active_jobs());
        if outcome == "conflict" {
            blockers.add("profile-section-stale");
        }
        let state = action_state(&blockers, "available");
        let is_open = state == "available";
        let faults = faults_of(profile, key);
        let is_changed = match key {
            "migration-evidence" => !profile["migrationEvidence"].is_null(),
            "retirement-plan" => !profile["retirementPlan"].is_null(),
            _ => false,
        };
        let status = if text(profile, "lifecycle") == Some("retired") {
            "blocked"
        } else if faults
            .iter()
            .any(|fault| text(fault, "severity") == Some("error"))
        {
            "error"
        } else if is_changed || !faults.is_empty() {
            "warning"
        } else {
            "valid"
        };
        Some(json!({
            "sectionKey": key,
            "displayName": words["displayName"],
            "group": words["group"],
            "groupLabel": words["groupLabel"],
            "description": words["description"],
            "domainConcept": words["domainConcept"],
            "status": status,
            "editable": is_open,
            "actionState": state,
            "blockers": blockers.told(),
            "dirtyState": "clean",
            "staleState": if outcome == "conflict" { "conflict" } else { "fresh" },
            "saveOutcome": outcome,
            "submitHref": submit,
            "commandKey": EDIT,
            "sectionFingerprint": print,
            "fields": fields(profile, words, is_open),
            "diagnostics": faults,
            "semanticChangeCount": usize::from(is_changed),
            "readinessCheckCount": faults.len(),
            "anchorId": format!("profile-section-{key}"),
        }))
    });
    sections.collect()
}

/// `profileSectionFields`
fn fields(profile: &Value, words: &Value, is_open: bool) -> Vec<Value> {
    let fields = list(words, "fields").iter().map(|field| {
        let name = plain(field, "key");
        // Its choices are the stored option queries.
        let queries = (name == "optionQueryIndex").then(|| mapping::option_queries(profile));
        let has_none = queries.as_ref().is_some_and(Vec::is_empty);
        json!({
            "key": name,
            "label": field["label"],
            "value": mapping::field(profile, name),
            "control": field["control"],
            "required": field["required"],
            "disabled": !is_open || has_none || is(field, "disabled"),
            "helpText": field["helpText"],
            "options": queries.map_or_else(|| field["options"].clone(), Value::from),
        })
    });
    fields.collect()
}

/// Whether a version's sections can be edited in place.
pub(crate) fn takes_edits(profile: &Value) -> bool {
    matches!(text(profile, "lifecycle"), Some("draft" | "test"))
}

/// `profileDiagnosticsBySection`, of one section.
pub(crate) fn faults_of(profile: &Value, section: &str) -> Vec<Value> {
    let faults = list(&profile["validation"], "diagnostics").iter();
    faults
        .filter(|fault| section_of(plain(fault, "path")) == section)
        .map(fault)
        .collect()
}

pub(crate) fn fault(fault: &Value) -> Value {
    json!({
        "path": fault["path"],
        "diagnosticText": fault["diagnosticText"],
        "severity": fault["severity"],
    })
}

/// `sectionForDiagnosticPath`
pub(crate) fn section_of(path: &str) -> &'static str {
    let path = path.to_lowercase();
    let sections = [
        ("optionquer", "provider-options"),
        ("connector", "connector"),
        ("catalogfieldmapping", "catalog-field-mapping"),
        ("sourcecontract", "source-contract"),
        ("fixture", "fixtures"),
        ("sourceobservation", "source-observation"),
        ("normalizedobservation", "normalized-observation"),
        ("externalreference", "external-references"),
        ("selectedoption", "selected-options"),
        ("referencehierarchy", "reference-hierarchy"),
        ("duplicateprevention", "duplicate-prevention"),
        ("ambiguity", "duplicate-prevention"),
        ("promotioncommandplan", "promotion-plan"),
        ("retirementplan", "retirement-plan"),
        ("migrationevidence", "migration-evidence"),
    ];
    let found = sections.iter().find(|(word, _)| path.contains(word));
    found.map_or("basics", |(_, section)| section)
}

/// `profileSectionDomainConcept`
pub(crate) fn concept_of(section: &str) -> &'static str {
    let mut sections = list(&WORDS, "sections").iter();
    let found = sections.find(|words| text(words, "sectionKey") == Some(section));
    found.map_or("", |words| plain(words, "domainConcept"))
}
