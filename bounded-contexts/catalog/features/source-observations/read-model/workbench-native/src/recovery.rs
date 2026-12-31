//! What a profile version's lifecycle can be changed to, and what stands in the way
//! (`primary-workbench-lifecycle-recovery.ts`).

use serde_json::{Value, json};

use crate::{
    authoring::WORDS,
    page::Core,
    selection::Input,
    support::{Names, action_state, add_jobs, is, list, plain, provider_href, text, texts, whole},
    truthy,
};

const OPERATIONS: [&str; 4] = ["activation", "rollback", "deprecate", "retire"];
/// The entries a version's history is told from.
const LIFECYCLE: [&str; 6] = [
    "profile-created",
    "profile-section-edited",
    "profile-activated",
    "profile-deprecated",
    "profile-rolled-back",
    "profile-retired",
];
const CONFLICT: &str = "profile-lifecycle-conflict";
const REFERENCED: &str = "profile-retirement-references";

/// The members of an impact that a page is told.
const IMPACT: [&str; 10] = [
    "generatedAt",
    "referencedObservationCount",
    "sourceProfileReferenceCount",
    "promotionProfileReferenceCount",
    "impactedCatalogItemCount",
    "impactedCatalogItemIds",
    "externalReferenceCount",
    "sampleObservationIds",
    "impactedJobCount",
    "blockers",
];

/// What a change is decided on.
struct Change<'a> {
    core: &'a Core<'a>,
    can_manage: bool,
    /// Null where nothing is selected.
    profile: &'a Value,
    provider_key: Option<&'a str>,
    version: Option<&'a str>,
}

/// `lifecycleRecoveryFor`. `impacts` are by operation, and `validation` is `validationReadiness`.
/// None where a retirement would say that references stand in its way without counting any.
pub(crate) fn told(
    core: &Core<'_>,
    input: &Input<'_>,
    impacts: &Value,
    validation: &Value,
    generated_at: &str,
) -> Option<Value> {
    let context = core.context();
    let profile = core.selection.profile.unwrap_or(&Value::Null);
    let change = Change {
        core,
        can_manage: input.can_manage,
        profile,
        provider_key: text(profile, "providerKey").or(context.provider_key.as_deref()),
        version: text(profile, "profileVersion").or(context.profile_version.as_deref()),
    };
    let operations = OPERATIONS
        .iter()
        .map(|operation| change.told(operation, &impacts[*operation], validation))
        .collect::<Option<Vec<_>>>()?;
    let blockers: Names = operations
        .iter()
        .flat_map(|operation| texts(operation, "blockers"))
        .collect();
    let events = events(input.overview, change.provider_key);
    let most = |count: &dyn Fn(&Value) -> i64| {
        let counts = operations.iter().map(|operation| &operation["impact"]);
        counts.map(count).max().unwrap_or_default().max(0)
    };
    let of_provider = truthy(&context.provider_key);
    let profiles = input.profiles.iter();
    let profiles = profiles
        .filter(|profile| of_provider.is_none_or(|key| text(profile, "providerKey") == Some(key)))
        .map(|profile| {
            let (provider, version) = (
                text(profile, "providerKey"),
                text(profile, "profileVersion"),
            );
            json!({
                "providerKey": provider,
                "profileKey": profile["profileKey"],
                "profileVersion": version,
                "displayName": profile["displayName"],
                "lifecycle": profile["lifecycle"],
                "active": profile["active"],
                "referenceCount": profile["referenceCount"],
                "href": provider_href(provider, version),
            })
        });
    Some(json!({
        "status": if profile.is_null() {
            "unavailable"
        } else if blockers.is_empty() {
            "ready"
        } else {
            "blocked"
        },
        "freshness": if !input.overview.is_null() {
            "fresh"
        } else if profile.is_null() {
            "unavailable"
        } else {
            "partial"
        },
        "generatedAt": generated_at,
        "selectedProviderKey": change.provider_key,
        "selectedProfileVersion": change.version,
        "returnToPrimaryHref": context.back_href(),
        "auditEvidenceUrl": context.supporting_href("audit-evidence"),
        "summary": {
            "activeJobs": core.active_jobs(),
            "affectedReferences": most(&|impact| whole(impact, "referencedObservationCount"))
                .max(whole(profile, "referenceCount")),
            "downstreamProfileReferences": most(&|impact| {
                whole(impact, "sourceProfileReferenceCount")
                    + whole(impact, "promotionProfileReferenceCount")
            }),
            "impactedCatalogItems": most(&|impact| whole(impact, "impactedCatalogItemCount")),
            "blockers": blockers.len(),
            "recentLifecycleEvents": events.len(),
        },
        "profiles": profiles.collect::<Vec<_>>(),
        "operations": operations,
        "recentAuditEvents": events,
        "strictRetirement": WORDS["strictRetirement"],
    }))
}

/// The latest changes of the provider's versions.
fn events(overview: &Value, provider_key: Option<&str>) -> Vec<Value> {
    let entries = list(&overview["auditLifecycle"], "entries").iter();
    let entries = entries
        .filter(|entry| {
            provider_key.is_none_or(|key| text(entry, "providerKey") == Some(key))
                && LIFECYCLE.contains(&plain(entry, "eventName"))
        })
        .take(8)
        .map(|entry| {
            json!({
                "eventId": entry["eventId"],
                "occurredAt": entry["occurredAt"],
                "eventName": entry["eventName"],
                "category": entry["category"],
                "providerKey": entry["providerKey"],
                "unitKey": entry["unitKey"],
                "profileVersion": entry["profileVersion"],
                "summary": entry["summary"],
            })
        });
    entries.collect()
}

impl Change<'_> {
    /// `lifecycleOperationFor`
    fn told(&self, operation: &str, given: &Value, validation: &Value) -> Option<Value> {
        let context = self.core.context();
        let own = whole(self.profile, "referenceCount");
        let impact = self.impact(given);
        let blockers = self.blockers(operation, &impact, validation)?;
        let is_allowed = given["allowed"]
            .as_bool()
            .unwrap_or(operation != "retire" || own == 0);
        let words = &WORDS["operations"][operation];
        let href = provider_href(self.provider_key, self.version);
        let is_allowed = is_allowed && blockers.is_empty();
        let next_steps = next_steps(operation, &blockers);
        let unblocked = if self.can_manage {
            "available"
        } else {
            "denied"
        };
        Some(json!({
            "operation": operation,
            "label": words["label"],
            "description": words["description"],
            "commandKey": words["commandKey"],
            "providerKey": self.provider_key,
            "profileVersion": self.version,
            "lifecycle": self.profile["lifecycle"],
            "active": is(self.profile, "active"),
            "state": action_state(&blockers, unblocked),
            "blockers": blockers.told(),
            "confirmationRequired": words["confirmationRequired"],
            "allowed": is_allowed,
            "submitHref": href,
            "supportHref": (operation == "activation").then_some(&href),
            "impact": impact,
            "auditConsequences": {
                "auditEvidenceUrl": context.supporting_href("audit-evidence"),
                "eventName": words["eventName"],
                "summary": words["summary"],
            },
            "nextSteps": next_steps,
        }))
    }

    /// `lifecycleImpactFor`
    fn impact(&self, given: &Value) -> Value {
        if given.is_null() {
            return json!({
                "generatedAt": null,
                "referencedObservationCount": whole(self.profile, "referenceCount"),
                "sourceProfileReferenceCount": 0,
                "promotionProfileReferenceCount": 0,
                "impactedCatalogItemCount": 0,
                "impactedCatalogItemIds": [],
                "externalReferenceCount": 0,
                "sampleObservationIds": [],
                "impactedJobCount": self.core.active_jobs(),
                "blockers": [],
            });
        }
        let members = IMPACT.iter();
        let members = members.map(|name| ((*name).to_owned(), given[*name].clone()));
        Value::Object(members.collect())
    }

    fn blockers(&self, operation: &str, impact: &Value, validation: &Value) -> Option<Names> {
        let mut blockers = Names::default();
        if self.profile.is_null() {
            blockers.add("profile-version-missing");
        }
        if !self.can_manage {
            blockers.add("permission-denied");
        }
        let jobs = usize::try_from(whole(impact, "impactedJobCount")).unwrap_or_default();
        add_jobs(&mut blockers, jobs.max(self.core.active_jobs()));
        for blocker in list(impact, "blockers") {
            blockers.add(match text(blocker, "code") {
                Some("profile-lifecycle-active-jobs") => "active-job-conflict",
                Some("profile-retirement-referenced-observations") => REFERENCED,
                _ => CONFLICT,
            });
        }
        let is_active = is(self.profile, "active");
        let lifecycle = text(self.profile, "lifecycle");
        let is_wrong = match operation {
            "activation" => {
                let decision = &validation["activationDecision"];
                for blocker in texts(decision, "blockers") {
                    blockers.add(blocker);
                }
                false
            }
            "rollback" => is_active,
            "deprecate" => !is_active || lifecycle != Some("active"),
            _ => is_active || lifecycle == Some("retired"),
        };
        if is_wrong {
            blockers.add(CONFLICT);
        }
        if operation == "retire" {
            let counts = [
                "referencedObservationCount",
                "sourceProfileReferenceCount",
                "promotionProfileReferenceCount",
            ];
            let references: i64 = counts.iter().map(|name| whole(impact, name)).sum();
            if references > 0 || whole(self.profile, "referenceCount") > 0 {
                blockers.add(REFERENCED);
            }
            // A page says how many references stand in the way, never that some do.
            if blockers.has(REFERENCED) && references == 0 {
                return None;
            }
        }
        Some(blockers)
    }
}

/// `lifecycleNextSteps`
fn next_steps(operation: &str, blockers: &Names) -> &'static [&'static str] {
    if blockers.has("permission-denied") {
        &[
            "Resolve catalog.manage permission in governance controls before running profile lifecycle actions.",
        ]
    } else if blockers.has("active-job-conflict") || blockers.has("concurrent-job") {
        &[
            "Let active import, reapply, replay, or review jobs finish before changing profile lifecycle state.",
        ]
    } else if blockers.has(REFERENCED) {
        &[
            "Remove active Source Observation references and downstream profile references before profile retirement.",
            "Do not keep compatibility routes, shims, fallback branches, old tests, fixtures, screenshots, or documentation.",
        ]
    } else if blockers.has(CONFLICT) {
        match operation {
            "rollback" => {
                &["Select a previous inactive validated profile version as the rollback target."]
            }
            "deprecate" => &["Select the current active profile before deprecation."],
            _ => &[
                "Select an inactive, referenced-by-nothing profile that has not already been retired.",
            ],
        }
    } else if operation == "activation" {
        &["Use validation readiness to resolve activation blockers and record migration evidence."]
    } else {
        &[
            "Review impact evidence, confirm the lifecycle action, and verify audit evidence after completion.",
        ]
    }
}
