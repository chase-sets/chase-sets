//! How far a profile version is proven (`primary-workbench-validation-readiness.ts`): its fixture
//! flows, its dry runs, what it changes, and what keeps it from being put in force.

use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

use crate::{
    authoring::{self, WORDS, concept_of, fault, faults_of, section_of},
    context::{self, Context},
    mapping,
    page::Core,
    selection::Input,
    support::{
        Names, action_state, add_jobs, is, list, or_none, plain, provider_href, says_json_of, text,
        texts, whole,
    },
    truthy,
};

/// `catalogProviderRequiredFixtureFlows`
const REQUIRED: [&str; 8] = [
    "normal",
    "partial",
    "stale",
    "changed",
    "ambiguous",
    "replay",
    "sealed-product",
    "unknown-option",
];
const CLOSED: &str = "fail-closed";

/// What is read of one profile version.
struct Proof<'a> {
    context: &'a Context,
    profile: Option<&'a Value>,
    /// The authoring model, where it is this version's.
    model: Option<&'a Value>,
    unit: Option<&'a Value>,
    can_manage: bool,
    active_jobs: usize,
}

/// `validationReadinessFor`. None where it would name a flow by nothing, or speak of whole
/// documents.
pub(crate) fn told(
    core: &Core<'_>,
    input: &Input<'_>,
    model: &Value,
    authoring: &Value,
    generated_at: &str,
) -> Option<Value> {
    let profile = core.selection.profile;
    let context = core.context();
    let is_same = |name: &str| {
        let own = profile.and_then(|profile| text(profile, name));
        own.is_some() && text(&model["review"], name) == own
    };
    let proof = Proof {
        context,
        profile,
        model: (is_same("providerKey") && is_same("profileVersion")).then_some(model),
        unit: unit(input.overview, context, profile),
        can_manage: input.can_manage,
        active_jobs: core.active_jobs(),
    };
    let flows = proof.flows();
    if flows.iter().any(|flow| plain(flow, "flow").is_empty()) {
        return None;
    }
    let runs = proof.dry_runs();
    let compare = proof.compare(authoring, &flows);
    let readiness = proof.readiness(&flows, &compare);
    let decision = proof.decision(&readiness, &compare);
    let count = |status: &str| {
        let is_so = |flow: &&Value| text(flow, "status") == Some(status);
        flows.iter().filter(is_so).count()
    };
    let blocked = count("blocked") + count("not-covered");
    let checks = list(&readiness, "groups").iter();
    let checks = checks
        .flat_map(|group| list(group, "checks"))
        .filter(|check| text(check, "status") == Some("blocked"))
        .count();
    let sections = list(&compare, "sections").iter();
    let changes: i64 = sections.map(|section| whole(section, "changeCount")).sum();
    let evidence = runs.iter().map(|run| list(run, "auditEvidence").len());
    let evidence: usize = evidence.sum();
    let status = if profile.is_none() {
        "unavailable"
    } else if blocked > 0 || checks > 0 || proof.is_unit_blocked("dryRunStatus") {
        "blocked"
    } else if count("warning") > 0 || changes > 0 {
        "degraded"
    } else {
        "ready"
    };
    let template = proof.model.map(|model| &model["dryRunInputTemplate"]);
    let default_flow = template.and_then(|template| text(template, "defaultFlow"));
    let first_ready = || {
        let mut flows = flows.iter();
        let ready = flows.find(|flow| text(flow, "status") == Some("ready"));
        ready.and_then(|flow| text(flow, "flow"))
    };
    let own = |name: &str| profile.and_then(|profile| text(profile, name));
    let told = json!({
        "status": status,
        "freshness": if proof.model.is_some() && !input.overview.is_null() {
            "fresh"
        } else if profile.is_some() {
            "partial"
        } else {
            "unavailable"
        },
        "generatedAt": template.map_or_else(|| json!(generated_at), |of| of["observedAt"].clone()),
        "selectedProviderKey": context.provider_key.as_deref().or(own("providerKey")),
        "selectedUnitKey": context.unit_key,
        "selectedProfileVersion": own("profileVersion"),
        "selectedFixtureFlow": default_flow.or_else(first_ready),
        "returnToPrimaryHref": context.back_href(),
        "summary": {
            "readyFixtureFlows": count("ready"),
            "totalFixtureFlows": flows.len(),
            "blockedFixtureFlows": blocked,
            "dryRunEvidenceCount": runs.len(),
            "semanticChangeCount": changes,
            "unchangedSectionCount": list(&compare, "unchangedSections").len(),
            "blockingReadinessChecks": checks,
            "auditEvidenceCount": evidence,
        },
        "fixtureFlows": flows,
        "dryRunEvidence": runs,
        "semanticCompare": compare,
        "activationReadiness": readiness,
        "activationDecision": decision,
    });
    (!says_json_of(&told.to_string().to_lowercase(), &["raw"])).then_some(told)
}

impl Proof<'_> {
    /// Whether a member of the readiness unit says blocked.
    fn is_unit_blocked(&self, name: &str) -> bool {
        self.unit
            .is_some_and(|unit| text(unit, name) == Some("blocked"))
    }

    /// `validationFixtureFlowsFor`
    fn flows(&self) -> Vec<Value> {
        let Some(profile) = self.profile else {
            return Vec::new();
        };
        let cases = self
            .model
            .map_or(&[][..], |model| list(model, "fixtureCases"));
        let covered = texts(&profile["fixtures"], "coveredFlows");
        let of_cases = cases.iter().filter_map(|case| text(case, "flow"));
        let names: Names = REQUIRED
            .into_iter()
            .chain(covered.iter().copied())
            .chain(of_cases)
            .collect();
        let mut names = names.told();
        js::sort(&mut names);
        let flows = names.iter().map(|flow| {
            // Of two cases of a flow the later one counts.
            let case = cases.iter().rfind(|case| text(case, "flow") == Some(flow));
            let case = case.unwrap_or(&Value::Null);
            let faults = flow_faults(profile, flow);
            let is_covered = covered.contains(&flow.as_str());
            let mut errors = faults.iter();
            let is_failed = errors.any(|fault| text(fault, "severity") == Some("error"))
                || self.is_unit_blocked("fixtureValidationStatus");
            let mut blockers = Names::default();
            if !self.can_manage {
                blockers.add("permission-denied");
            }
            if !is_covered {
                blockers.add("missing-fixture-coverage");
            }
            if is_failed {
                blockers.add("fixture-validation-blocked");
            }
            add_jobs(&mut blockers, self.active_jobs);
            let status = if !is_covered {
                "not-covered"
            } else if is_failed {
                "blocked"
            } else if faults.is_empty() {
                "ready"
            } else {
                "warning"
            };
            json!({
                "flow": flow,
                "label": flow_label(flow),
                "status": status,
                "payloadFile": case["payloadFile"],
                "payloadPath": case["payloadPath"],
                "expectedStatus": case["expectedStatus"],
                "expectedDiagnosticPaths": or_none(case, "expectedDiagnosticPaths"),
                "expectedHashEvidencePaths": or_none(case, "expectedHashEvidencePaths"),
                "expectedMergeEvidencePaths": or_none(case, "expectedMergeEvidencePaths"),
                "expectedPromotionCommands": or_none(case, "expectedPromotionCommands"),
                "samplePayloadAvailable": is(case, "samplePayloadAvailable"),
                "diagnostics": faults,
                "actionState": action_state(&blockers, "available"),
                "blockers": blockers.told(),
            })
        });
        flows.collect()
    }

    /// `validationDryRunEvidenceFor`
    fn dry_runs(&self) -> Vec<Value> {
        let Some(profile) = self.profile else {
            return Vec::new();
        };
        let duplicates =
            mapping::duplicate_rows(profile, &faults_of(profile, "duplicate-prevention"));
        let options = mapping::option_rows(profile, &faults_of(profile, "selected-options"));
        let commands = mapping::commands(profile);
        let links = self.links(profile);
        let evidence = evidence(profile);
        let status = self.unit.and_then(|unit| text(unit, "dryRunStatus"));
        let run = |of: &Value, key: Option<&str>, otherwise: &str, facts: Vec<Value>| {
            let has_hash = !plain(of, "sourceHash").is_empty();
            json!({
                "providerKey": profile["providerKey"],
                "profileVersion": profile["profileVersion"],
                "externalKey": key,
                "sourceUrl": of["sourceUrl"],
                "sourceHash": of["sourceHash"],
                "status": status.unwrap_or(otherwise),
                "normalizedFacts": facts,
                "redactionSummary": redaction(facts.len(), has_hash),
                "duplicateCandidates": duplicates,
                "selectedOptions": options,
                "promotionCommandPreview": commands,
                "diagnostics": links,
                "auditEvidence": evidence,
            })
        };
        let runs = self
            .unit
            .map_or(&[][..], |unit| list(unit, "dryRunEvidence"));
        if runs.is_empty() {
            let key = self.context.provider_key.as_deref();
            let key = key.or_else(|| text(profile, "providerKey"));
            return vec![run(&Value::Null, key, "not-run", Vec::new())];
        }
        let told = runs.iter().map(|of| {
            let facts = of["normalizedFacts"].as_object();
            let mut facts: Vec<(&String, &Value)> = facts.into_iter().flatten().collect();
            facts.sort_by(|(left, _), (right, _)| context::compare(left, right));
            let facts = facts.into_iter();
            let facts = facts.map(|(name, fact)| json!({ "key": name, "value": fact }));
            run(of, text(of, "externalKey"), "completed", facts.collect())
        });
        told.collect()
    }

    /// `validationDiagnosticLinksFor`: the model's own checks, else the version's faults.
    fn links(&self, profile: &Value) -> Vec<Value> {
        let checks = self.model.map_or(&[][..], |model| {
            list(&model["activationReadiness"], "checks")
        });
        let blocked = checks
            .iter()
            .filter(|check| text(check, "status") == Some("blocked"));
        let links: Vec<Value> = blocked
            .map(|check| {
                json!({
                    "code": check["code"],
                    "path": check["path"],
                    "sectionKey": check["sectionKey"],
                    "domainConcept": check["domainConcept"],
                    "diagnosticText": check["diagnosticText"],
                    "severity": check["severity"],
                    "fixtureFlow": check["flow"],
                })
            })
            .collect();
        if !links.is_empty() {
            return links;
        }
        let faults = list(&profile["validation"], "diagnostics").iter();
        let links = faults.enumerate().map(|(at, fault)| {
            let path = plain(fault, "path");
            let section = section_of(path);
            json!({
                "code": format!("profile-validation-{}", at + 1),
                "path": path,
                "sectionKey": section,
                "domainConcept": concept_of(section),
                "diagnosticText": fault["diagnosticText"],
                "severity": fault["severity"],
                "fixtureFlow": flow_in(path),
            })
        });
        links.collect()
    }

    /// `validationSemanticCompareFor`
    fn compare(&self, authoring: &Value, flows: &[Value]) -> Value {
        let (print, impact, sections) = if let Some(model) = self.model {
            let diff = &model["semanticDiff"];
            let changes = list(diff, "changes").iter();
            let changes = changes.filter(|change| is(change, "changed"));
            let print = diff["mappingFingerprint"].clone();
            (print, impact_of(changes), compared(diff))
        } else {
            let sections = list(authoring, "sectionWorkspaces").iter();
            let sections: Vec<Value> = sections.map(changed).collect();
            let changes = sections.iter().flat_map(|section| list(section, "changes"));
            (self.prints(), impact_of(changes), sections)
        };
        let coverage = flows.iter();
        let coverage =
            coverage.map(|flow| json!({ "flow": flow["flow"], "status": flow["status"] }));
        let unchanged = sections.iter();
        let unchanged = unchanged
            .filter(|section| whole(section, "changeCount") == 0)
            .map(|section| {
                json!({
                    "sectionKey": section["sectionKey"],
                    "domainConcept": section["domainConcept"],
                })
            });
        json!({
            "mappingFingerprint": print,
            "activationImpact": impact,
            "fixtureCoverage": coverage.collect::<Vec<_>>(),
            "sections": sections,
            "unchangedSections": unchanged.collect::<Vec<_>>(),
        })
    }

    /// The mapping's fingerprints as the version's evidence has them.
    fn prints(&self) -> Value {
        let evidence = self.profile.map(|profile| &profile["migrationEvidence"]);
        let print = |name: &str| evidence.and_then(|evidence| text(evidence, name));
        let (before, after) = (
            print("mappingFingerprintBefore"),
            print("mappingFingerprintAfter"),
        );
        let is_told = |print: Option<&str>| print.is_some_and(|print| !print.is_empty());
        json!({
            "candidate": after.or(before),
            "active": before,
            "changed": is_told(before) && is_told(after) && before != after,
        })
    }

    /// `validationActivationReadinessFor`
    fn readiness(&self, flows: &[Value], compare: &Value) -> Value {
        if let Some(model) = self.model {
            let own = &model["activationReadiness"];
            let groups = list(own, "groups").iter().map(|group| {
                let checks = list(group, "checks").iter().map(|check| {
                    json!({
                        "checkKey": check["checkKey"],
                        "code": check["code"],
                        "sectionKey": check["sectionKey"],
                        "status": check["status"],
                        "path": check["path"],
                        "diagnosticText": check["diagnosticText"],
                        "severity": check["severity"],
                        "remediation": check["remediation"],
                        "blockingBehavior": check["blockingBehavior"],
                        "flow": check["flow"],
                    })
                });
                json!({
                    "domainConcept": group["domainConcept"],
                    "status": group["status"],
                    "checks": checks.collect::<Vec<_>>(),
                })
            });
            return json!({
                "status": own["status"],
                "requiresMigrationEvidence": own["requiresMigrationEvidence"],
                "referenceCount": own["referenceCount"],
                "groups": groups.collect::<Vec<_>>(),
            });
        }
        let groups = self.groups(flows);
        let mut states = groups.iter();
        let is_blocked = states.any(|group| text(group, "status") == Some("blocked"));
        let count = self.profile.map_or(0, |of| whole(of, "referenceCount"));
        json!({
            "status": if is_blocked { "blocked" } else { "ready" },
            "requiresMigrationEvidence": count != 0 && is(&compare["mappingFingerprint"], "changed"),
            "referenceCount": count,
            "groups": groups,
        })
    }

    /// `validationActivationGroupsFromProfile`
    fn groups(&self, flows: &[Value]) -> Vec<Value> {
        let mut groups: Map<String, Value> = Map::new();
        let mut add = |concept: &str, check: Value| {
            let checks = groups.entry(concept).or_insert_with(|| json!([]));
            if let Some(checks) = checks.as_array_mut() {
                checks.push(check);
            }
        };
        let faults = self.profile.map(|profile| &profile["validation"]);
        for fault in faults.map_or(&[][..], |validation| list(validation, "diagnostics")) {
            let path = plain(fault, "path");
            let section = section_of(path);
            let check = json!({
                "checkKey": format!("profile-diagnostic:{path}"),
                "code": "profile-section-invalid",
                "sectionKey": section,
                "status": "blocked",
                "path": path,
                "diagnosticText": fault["diagnosticText"],
                "severity": fault["severity"],
                "remediation": format!("Resolve {path} before activation."),
                "blockingBehavior": CLOSED,
                "flow": flow_in(path),
            });
            add(concept_of(section), check);
        }
        for of in flows {
            let (flow, status) = (plain(of, "flow"), plain(of, "status"));
            if status == "ready" {
                continue;
            }
            let (code, says, remedy) = if status == "not-covered" {
                (
                    "missing-fixture-coverage",
                    format!("Profile fixture contract must cover {flow}."),
                    format!("Add {flow} to covered fixture flows and rerun validation."),
                )
            } else {
                (
                    "fixture-validation-blocked",
                    format!("Fixture {flow} has blocking validation diagnostics."),
                    format!("Resolve fixture diagnostics for {flow}."),
                )
            };
            let is_warning = status == "warning";
            let check = json!({
                "checkKey": format!("fixture:{flow}"),
                "code": code,
                "sectionKey": "fixtures",
                "status": if is_warning { "passed" } else { "blocked" },
                "path": format!("fixtures.coveredFlows.{flow}"),
                "diagnosticText": says,
                "severity": if is_warning { "warning" } else { "error" },
                "remediation": remedy,
                "blockingBehavior": CLOSED,
                "flow": flow,
            });
            add("Fixture Coverage", check);
        }
        if let Some(unit) = self.unit.filter(|_| self.is_unit_blocked("dryRunStatus")) {
            let says = text(unit, "latestDiagnosticText");
            let check = json!({
                "checkKey": "dry-run:evidence",
                "code": "fixture-validation-blocked",
                "sectionKey": "fixtures",
                "status": "blocked",
                "path": "dryRunEvidence",
                "diagnosticText": says.unwrap_or("Dry-run evidence is blocked."),
                "severity": "error",
                "remediation": "Run fixture-backed dry-run proof until it completes without error diagnostics.",
                "blockingBehavior": CLOSED,
                "flow": null,
            });
            add("Dry Run Evidence", check);
        }
        if groups.is_empty() {
            let check = json!({
                "checkKey": "activation:ready",
                "code": "activation-ready",
                "sectionKey": "readiness",
                "status": "passed",
                "path": "activationReadiness",
                "diagnosticText": "Activation readiness has no blocking checks.",
                "severity": "warning",
                "remediation": "No remediation required.",
                "blockingBehavior": "allow",
                "flow": null,
            });
            groups.insert("Activation".to_owned(), json!([check]));
        }
        let told = groups.into_iter().map(|(concept, checks)| {
            let mut all = checks.as_array().into_iter().flatten();
            let is_blocked = all.any(|check| {
                text(check, "severity") == Some("error")
                    && text(check, "blockingBehavior") == Some(CLOSED)
            });
            json!({
                "domainConcept": concept,
                "status": if is_blocked { "blocked" } else { "ready" },
                "checks": checks,
            })
        });
        told.collect()
    }

    /// `validationActivationDecisionFor`
    fn decision(&self, readiness: &Value, compare: &Value) -> Value {
        let profile = self.profile;
        let own = |name: &str| profile.and_then(|profile| text(profile, name));
        let evidence = profile.map_or(&Value::Null, |profile| &profile["migrationEvidence"]);
        let is_recorded = !plain(evidence, "evidenceText").is_empty();
        let is_needed = is(readiness, "requiresMigrationEvidence");
        let is_changed = is(&compare["mappingFingerprint"], "changed");
        let count = whole(readiness, "referenceCount");
        let mut blockers = Names::default();
        if profile.is_none() {
            blockers.add("profile-version-missing");
        }
        if !self.can_manage {
            blockers.add("permission-denied");
        }
        let mut of_evidence = blockers.clone();
        add_jobs(&mut blockers, self.active_jobs);
        if text(readiness, "status") == Some("blocked") {
            blockers.add("activation-readiness-blocked");
        }
        if is_needed && !is_recorded {
            blockers.add("migration-evidence-missing");
            if count > 0 {
                blockers.add("reference-impact-review-required");
            }
        }
        if profile.is_some_and(|profile| is(profile, "active")) {
            blockers.add("profile-lifecycle-conflict");
        }
        // Evidence is an edit of a section, which any job under way keeps from being made.
        if profile.is_some_and(|profile| !authoring::takes_edits(profile)) {
            of_evidence.add("profile-section-read-only");
        }
        add_jobs(&mut of_evidence, self.active_jobs.min(1));
        let is_ready = profile.is_some() && blockers.is_empty();
        let provider = own("providerKey").or(self.context.provider_key.as_deref());
        let version = own("profileVersion").or(self.context.profile_version.as_deref());
        json!({
            "status": if profile.is_none() {
                "unavailable"
            } else if is_ready {
                "ready"
            } else {
                "blocked"
            },
            "actionState": action_state(&blockers, "available"),
            "blockers": blockers.told(),
            "saveEvidenceState": action_state(&of_evidence, "available"),
            "saveEvidenceBlockers": of_evidence.told(),
            "activationCommandKey": "provider-profile.activate",
            "evidenceCommandKey": "provider-profile.edit-section",
            "evidenceSectionFingerprint": profile
                .map(|profile| &profile["sectionFingerprints"]["migration-evidence"]),
            "workspaceHref": provider_href(provider, version),
            "providerKey": provider,
            "profileVersion": version,
            "lifecycle": own("lifecycle"),
            "importEligibility": if profile.is_none() {
                "not-selected"
            } else if text(readiness, "status") == Some("ready") {
                "eligible"
            } else {
                "blocked"
            },
            "affectedReferences": {
                "referenceCount": readiness["referenceCount"],
                "requiresMigrationEvidence": readiness["requiresMigrationEvidence"],
                "replayImplications": implications(count, is_changed),
            },
            "migrationEvidence": {
                "state": if is_recorded {
                    "recorded"
                } else if is_needed {
                    "required"
                } else {
                    "not-required"
                },
                "evidenceText": plain(evidence, "evidenceText"),
                "fixtureRunId": evidence["fixtureRunId"],
                "mappingFingerprintBefore": evidence["mappingFingerprintBefore"],
                "mappingFingerprintAfter": evidence["mappingFingerprintAfter"],
                "recordedAt": evidence["recordedAt"],
                "recordedByUserId": evidence["recordedByUserId"],
            },
            "auditConsequences": {
                "auditEvidenceUrl": self.context.supporting_href("audit-evidence"),
                "eventNames": ["activation-readiness-evaluated", "profile-activated"],
                "summary": if is_ready {
                    "Activation records readiness evaluation and profile activation audit evidence."
                } else {
                    "Blocked activation keeps readiness, migration evidence, and remediation visible before activation."
                },
            },
        })
    }
}

/// `validationReplayImplicationsFor`
fn implications(references: i64, is_changed: bool) -> Vec<String> {
    let of_references = (references > 0).then(|| {
        format!(
            "{references} existing references may need replay or reapply review after activation."
        )
    });
    let of_mapping = if is_changed {
        "Mapping fingerprint changed; replay and reapply decisions must use this activation evidence."
    } else {
        "No mapping fingerprint change detected for replay or reapply decisions."
    };
    let told = of_references.into_iter();
    told.chain([of_mapping.to_owned()]).collect()
}

/// What changes bring about, each once.
fn impact_of<'a>(changes: impl Iterator<Item = &'a Value>) -> Vec<String> {
    let impacts = changes.map(|change| plain(change, "activationImpact"));
    let impacts: Names = impacts.filter(|impact| !impact.is_empty()).collect();
    impacts.told()
}

/// The sections of the model's comparison with the version in force.
fn compared(diff: &Value) -> Vec<Value> {
    let sections = list(diff, "sections").iter().map(|section| {
        let changes = list(section, "changes");
        let told = changes.iter().map(|change| {
            json!({
                "path": change["path"],
                "label": change["label"],
                "candidateSummary": summarized(&change["candidate"]),
                "activeSummary": summarized(&change["active"]),
                "changed": change["changed"],
                "severity": change["severity"],
                "activationImpact": change["activationImpact"],
            })
        });
        json!({
            "sectionKey": section["sectionKey"],
            "domainConcept": section["domainConcept"],
            "status": section["status"],
            "changeCount": changes.iter().filter(|change| is(change, "changed")).count(),
            "changes": told.collect::<Vec<_>>(),
        })
    });
    sections.collect()
}

/// What a section tells as changed where there is no comparison.
fn changed(section: &Value) -> Value {
    let concept = plain(section, "domainConcept");
    let faults = list(section, "diagnostics").iter().map(|fault| {
        json!({
            "path": fault["path"],
            "label": section["displayName"],
            "candidateSummary": fault["diagnosticText"],
            "activeSummary": "previous validated profile",
            "changed": true,
            "severity": fault["severity"],
            "activationImpact": format!("Blocks or degrades {concept}."),
        })
    });
    let own = (whole(section, "semanticChangeCount") > 0).then(|| {
        json!({
            "path": section["sectionKey"],
            "label": section["displayName"],
            "candidateSummary": "updated section evidence",
            "activeSummary": "active section evidence",
            "changed": true,
            "severity": "warning",
            "activationImpact": format!("Review {concept} before activation."),
        })
    });
    let changes: Vec<Value> = faults.chain(own).collect();
    let status = Some(plain(section, "status")).filter(|status| *status != "blocked");
    json!({
        "sectionKey": section["sectionKey"],
        "domainConcept": concept,
        "status": status.unwrap_or("error"),
        "changeCount": changes.len(),
        "changes": changes,
    })
}

/// `summarizeValidationValue`
fn summarized(value: &Value) -> String {
    match value {
        Value::Null => "not set".to_owned(),
        Value::Array(items) => {
            let ending = if items.len() == 1 { "" } else { "s" };
            format!("{} item{ending}", items.len())
        }
        Value::Object(members) if members.is_empty() => "structured value".to_owned(),
        Value::Object(members) => {
            let names: Vec<&str> = members.keys().take(4).map(String::as_str).collect();
            format!("structured value: {}", names.join(", "))
        }
        _ => mapping::string(value),
    }
}

/// `validationDiagnosticsForFixtureFlow`
fn flow_faults(profile: &Value, flow: &str) -> Vec<Value> {
    let flow = flow.to_lowercase();
    let is_of_flow = |fault: &&Value| {
        let path = plain(fault, "path").to_lowercase();
        path.contains("fixture") && (path.contains(&flow) || path.ends_with("coveredflows"))
    };
    let faults = list(&profile["validation"], "diagnostics").iter();
    faults.filter(is_of_flow).map(fault).collect()
}

/// `fixtureFlowFromPath`
fn flow_in(path: &str) -> Option<&'static str> {
    let path = path.to_lowercase();
    REQUIRED.into_iter().find(|flow| path.contains(flow))
}

/// `flowLabel`
fn flow_label(flow: &str) -> String {
    let words = flow.split('-').map(|word| {
        let mut word = word.to_owned();
        if let Some(first) = word.get_mut(..1) {
            first.make_ascii_uppercase();
        }
        word
    });
    words.collect::<Vec<_>>().join(" ")
}

/// `validationRedactionSummary`
fn redaction(facts: usize, has_hash: bool) -> Vec<Value> {
    let hash = if has_hash { "captured" } else { "not captured" };
    let values = [
        "not retained".to_owned(),
        format!("{facts} redacted summaries"),
        hash.to_owned(),
    ];
    let rows = list(&WORDS, "redaction").iter().zip(values);
    rows.map(|(label, value)| json!({ "label": label, "value": value }))
        .collect()
}

/// `validationReadinessUnitFor`
fn unit<'a>(overview: &'a Value, context: &Context, profile: Option<&Value>) -> Option<&'a Value> {
    let units = list(&overview["readiness"], "units");
    let provider = |unit: &Value, key: Option<&str>| text(unit, "providerKey") == key;
    let named = truthy(&context.unit_key)
        .and_then(|key| units.iter().find(|unit| text(unit, "unitKey") == Some(key)));
    let of_profile = || {
        let profile = profile?;
        units.iter().find(|unit| {
            let version = text(unit, "profileVersion").filter(|version| !version.is_empty());
            provider(unit, text(profile, "providerKey"))
                && version.is_none_or(|version| text(profile, "profileVersion") == Some(version))
        })
    };
    let of_provider = || {
        let key = truthy(&context.provider_key)?;
        units.iter().find(|unit| provider(unit, Some(key)))
    };
    named.or_else(of_profile).or_else(of_provider)
}

/// `validationAuditEvidenceFor`
fn evidence(profile: &Value) -> Vec<String> {
    let migration = &profile["migrationEvidence"];
    [
        ("fixture-run", plain(migration, "fixtureRunId")),
        ("migration-evidence", plain(migration, "recordedAt")),
        (
            "profile-authoring",
            plain(&profile["authoringAudit"], "updatedAt"),
        ),
    ]
    .into_iter()
    .filter(|(_, value)| !value.is_empty())
    .map(|(kind, value)| format!("{kind}:{value}"))
    .collect()
}
