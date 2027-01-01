//! How one profile unit takes part in the sync of a scope.
use serde_json::{Map, Value, json};

use crate::game;
use crate::gates::{Evidence, Gates};
use crate::import::{self, Asked, Planned};
use crate::mapping::Mapping;
use crate::profile::{Profile, Role};
use crate::scope::{ReferenceKind, Scope, trimmed};
use crate::scrydex::{self, Counts};

/// Why a unit cannot take part, and what to do about it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Blocker {
    pub code: &'static str,
    pub message: String,
    pub action: &'static str,
}

impl Blocker {
    pub fn new(code: &'static str, message: impl Into<String>, action: &'static str) -> Self {
        Self {
            code,
            message: message.into(),
            action,
        }
    }

    pub fn value(&self) -> Value {
        json!({
            "code": self.code,
            "severity": "error",
            "message": self.message,
            "action": self.action,
        })
    }
}

/// A unit's part in a plan.
#[derive(Clone, Debug)]
pub struct Unit {
    pub is_required: bool,
    pub is_selected: bool,
    pub blockers: Vec<Blocker>,
    pub estimate: Value,
    pub value: Value,
}

impl Unit {
    pub fn is_eligible(&self) -> bool {
        self.blockers.is_empty()
    }
}

/// What the plan of a unit starts from.
pub struct Wanted<'a> {
    pub scope: &'a Scope,
    pub profile: &'a Profile,
    pub mapping: Option<Mapping>,
    pub is_required: bool,
    pub is_named: bool,
    /// All versions, and what was counted: what an import at Scrydex is estimated with.
    pub profiles: &'a [Profile],
    pub counts: &'a Counts,
    pub gates: Option<&'a dyn Gates>,
}

/// Whether the profile can be asked for a record of this kind.
pub fn supports(profile: &Profile, kind: ReferenceKind) -> bool {
    match kind {
        ReferenceKind::Expansion | ReferenceKind::Set => {
            profile.supports("expansion") || profile.supports("set-name")
        }
        ReferenceKind::Series => profile.supports("series"),
        ReferenceKind::ProductLine => profile.supports("product-line/category"),
        ReferenceKind::CatalogItem => {
            profile.supports("product/card") || profile.supports("product")
        }
    }
}

/// The scope of a unit's import, with coordinates of the mapping only.
fn child(scope: &Scope, profile: &Profile, mapping: Option<&Mapping>) -> Map<String, Value> {
    let mut child = Map::new();
    let mut put = |name: &str, value: Option<String>| {
        if let Some(value) = value {
            child.insert(name.to_owned(), Value::String(value));
        }
    };
    put("provider", Some(profile.provider().to_owned()));
    put("profileKey", Some(profile.key().to_owned()));
    put("ingestionUnitKey", Some(profile.unit.clone()));
    let own = || trimmed(mapping?.language_code.as_deref());
    put("language", scope.language.clone().or_else(own));
    if let Some(mapping) = mapping {
        put("productLineId", mapping.product_line_id.clone());
        put("seriesId", mapping.series_id.clone());
        put("setId", mapping.set_id.clone());
        if profile.supports("set-name") {
            put("setName", mapping.set_name.clone());
        }
        let print = format!(
            "profile:{}|mapping:{}:{}",
            profile.version(),
            mapping.mapping_id,
            mapping.mapping_version
        );
        put("planningFingerprint", Some(print));
    }
    child
}

/// The coordinates a profile's own scopes need of a mapping, and what they are called.
fn needed(profile: &Profile) -> Vec<(&'static str, &'static str)> {
    let mut needed = Vec::new();
    let by_name = profile.supports("set-name");
    if by_name {
        needed.push(("setName", "set-name"));
    }
    if profile.supports("product-line/category") {
        needed.push(("productLineId", "product-line/category"));
    }
    if profile.supports("expansion") && !by_name {
        needed.push(("setId", "expansion"));
    }
    needed
}

/// What keeps the profile from this scope.
fn blockers(wanted: &Wanted<'_>, names_sets: bool, names_products: bool) -> Vec<Blocker> {
    let Wanted { scope, profile, .. } = *wanted;
    let unit = &profile.unit;
    let mut blockers = Vec::new();
    if !profile.is_active() {
        blockers.push(Blocker::new(
            "inactive-profile-unit",
            format!("{unit} is not an active provider profile unit."),
            "Activate a provider profile unit for this scope or leave it unselected.",
        ));
    }
    if !game::is_of_domain(unit, &scope.domain) {
        blockers.push(Blocker::new(
            "scope-product-domain-mismatch",
            format!(
                "{unit} does not match the {} Catalog product domain.",
                scope.domain
            ),
            "Select a provider unit for the same Catalog product domain.",
        ));
    }
    if names_sets {
        return blockers;
    }
    if let Some(form) = &scope.form
        && !game::is_of_form(unit, form)
    {
        blockers.push(Blocker::new(
            "scope-product-form-mismatch",
            format!("{unit} does not match the {form} Catalog product form."),
            "Select a provider unit with the same Catalog product form.",
        ));
    }
    let is_supported = if names_products {
        scope.kind.names_a_set()
    } else {
        supports(profile, scope.kind)
    };
    if !is_supported {
        blockers.push(Blocker::new(
            "scope-reference-unsupported",
            format!(
                "{unit} does not support {} source-scope planning.",
                scope.kind.name()
            ),
            "Select a provider unit that supports Expansion or Set source scopes.",
        ));
    }
    if names_products {
        return blockers;
    }
    let child = child(scope, profile, wanted.mapping.as_ref());
    for (field, label) in needed(profile) {
        if child
            .get(field)
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
        {
            continue;
        }
        blockers.push(Blocker::new(
            "provider-scope-mapping-missing",
            format!(
                "{unit} has no accepted provider scope mapping supplying its {label} coordinate for this Catalog scope."
            ),
            "Resolve this scope in the unmapped-scope inbox before selecting this provider unit.",
        ));
    }
    blockers
}

fn not_requested() -> Value {
    json!({
        "targetCount": null,
        "requestStrategy": null,
        "estimatedRequestCount": null,
        "estimateState": "not-requested",
        "estimateReason": null,
        "usageCheckState": null,
        "creditDiagnostic": null,
        "degradedDiagnostic": null,
        "transportSteps": [],
    })
}

/// Plans one unit.
pub fn plan(wanted: &Wanted<'_>) -> Unit {
    let Wanted { scope, profile, .. } = *wanted;
    let mapping = wanted.mapping.as_ref();
    let coordinates = mapping.and_then(|mapping| mapping.sealed_coordinates.as_ref());
    // Without the set's own marketplace id its cards cannot be asked for, so the unit refreshes
    // the set names that hold it.
    let names_cards = coordinates.is_some()
        && scope.kind.names_a_set()
        && game::cards_line(&profile.unit).is_some();
    let names_products = names_cards || game::sealed_line(&profile.unit).is_some();
    let sets = game::set_names_line(&profile.unit).filter(|_| !names_products);
    let is_without = mapping.is_some_and(Mapping::is_without_equivalent);
    let is_ours = sets.is_none() && !names_products;

    let mut evidence = Evidence::default();
    let mut blockers = if is_without {
        Vec::new()
    } else {
        blockers(wanted, sets.is_some(), names_products)
    };
    if !is_without {
        if names_products && coordinates.is_none() {
            blockers.push(Blocker::new(
                "sealed-request-coordinates-unavailable",
                "The accepted mapping does not resolve to one qualified TCGplayer set.",
                "Refresh set names and review the accepted sealed Provider Scope Mapping.",
            ));
        }
        let mapped = mapping.and_then(|mapping| mapping.product_line_id.as_deref());
        if let (Some(line), Some(mapped)) = (sets, mapped.filter(|mapped| !mapped.is_empty()))
            && mapped != line.to_string()
        {
            blockers.push(Blocker::new(
                "provider-plan-unavailable",
                "The accepted mapping does not match the qualified TCGplayer product line.",
                "Review the accepted Provider Scope Mapping before refreshing set names.",
            ));
        }
        if let Some(gates) = wanted.gates {
            let (rollout, stops) = gates.rollout(profile);
            evidence.rollout = rollout;
            blockers.extend(stops);
        }
        if is_ours && !import::is_known(profile.provider()) {
            blockers.push(Blocker::new(
                "provider-adapter-missing",
                format!(
                    "No provider adapter is registered for {}.",
                    profile.provider()
                ),
                "Register and configure this provider adapter before selecting the unit.",
            ));
        } else if let Some(gates) = wanted.gates.filter(|_| is_ours) {
            let readiness = gates.readiness(profile);
            evidence.credentials = readiness.credentials;
            evidence.transport = readiness.transport;
            blockers.extend(readiness.blockers);
        }
    }

    let child = (!is_without && blockers.is_empty()).then(|| {
        if let Some(line) = sets {
            let mut child = Map::new();
            for (name, value) in [
                ("execution", "extension-set-names".to_owned()),
                ("provider", profile.provider().to_owned()),
                ("profileKey", profile.key().to_owned()),
                ("ingestionUnitKey", profile.unit.clone()),
                ("productLineId", line.to_string()),
                (
                    "planningFingerprint",
                    format!("profile:{}", profile.version()),
                ),
            ] {
                child.insert(name.to_owned(), Value::String(value));
            }
            return child;
        }
        let mut child = child(scope, profile, mapping);
        if let Some(found) = coordinates.filter(|_| names_products) {
            for (name, value) in [
                ("execution", "extension-sealed-products".to_owned()),
                ("productLineId", found.product_line_id.to_string()),
                ("setId", found.set_name_id.to_string()),
                ("setName", found.search_name.clone()),
                ("language", "en".to_owned()),
            ] {
                child.insert(name.to_owned(), Value::String(value));
            }
        }
        child
    });
    let is_selected = !is_without && (wanted.is_named || wanted.is_required || blockers.is_empty());

    let mut estimate = not_requested();
    if let Some(child) = &child {
        if sets.is_some() {
            estimate = json!({
                "targetCount": 1,
                "requestStrategy": null,
                "estimatedRequestCount": 1,
                "estimateState": "estimated",
                "estimateReason": null,
                "transportSteps": [],
            });
        } else if !names_products {
            let own = |name: &str| child.get(name).and_then(Value::as_str);
            let (id, name) = (trimmed(own("setId")), trimmed(own("setName")));
            let asked = Asked {
                set_id: id.as_deref(),
                set_name: name.as_deref(),
            };
            let planned = if import::normal(profile.provider()) == scrydex::PROVIDER {
                let language = trimmed(own("language"));
                let language = language.as_deref();
                let Wanted {
                    profiles, counts, ..
                } = *wanted;
                let planned = scrydex::plan(&profile.unit, asked, language, profiles, counts);
                planned.map(|mut estimate| {
                    if let Some(gates) = wanted.gates {
                        gates.usage().tell(&mut estimate);
                    }
                    Some(estimate)
                })
            } else {
                match import::plan(profile.provider(), &profile.unit, asked) {
                    Planned::Import(import) => Ok(Some(import.estimate())),
                    Planned::Refused(words) => Err(words),
                    Planned::Unknown => Ok(None),
                }
            };
            match planned {
                Ok(planned) => estimate = planned.unwrap_or(estimate),
                Err(words) => blockers.push(Blocker::new(
                    "provider-plan-unavailable",
                    words,
                    "Complete the provider source-scope inputs or deselect this provider unit.",
                )),
            }
        }
    }

    // A request for cards only names marketplace products for Items another provider supplies.
    let role = if names_cards {
        Role::Supplemental
    } else {
        profile.role()
    };
    let is_eligible = blockers.is_empty();
    let is_required = !is_without && wanted.is_required;
    let explanation = if is_without {
        let reason = mapping.and_then(|mapping| mapping.disposition_reason.as_deref());
        format!(
            "This provider unit has no equivalent for this Catalog scope: {}",
            reason.unwrap_or("No equivalent scope exists.")
        )
    } else {
        explain(profile, role, wanted.is_required, &blockers)
    };
    let mut value = json!({
        "providerKey": profile.provider(),
        "unitKey": profile.unit,
        "profileKey": profile.key(),
        "profileVersion": profile.version(),
        "displayName": if sets.is_some() { "TCGplayer Set Names" } else { profile.display_name() },
        "role": if sets.is_some() { Role::Reference } else { role }.name(),
        "requirement": if is_required { "required" } else { "optional" },
        "eligibility": if is_eligible { "eligible" } else { "ineligible" },
        "defaultSelected": !is_without && is_eligible,
        "selected": is_selected,
        "childExecutionScope": child,
        "planningEvidence": evidence.value(),
        "estimate": estimate,
        "blockers": blockers.iter().map(Blocker::value).collect::<Vec<_>>(),
        "explanation": explanation,
    });
    if child.is_some() {
        value["profileContentDigest"] = Value::String(profile.digest());
    }
    Unit {
        is_required,
        is_selected,
        blockers,
        estimate,
        value,
    }
}

fn explain(profile: &Profile, role: Role, is_required: bool, blockers: &[Blocker]) -> String {
    let name = profile.display_name();
    let Some(first) = blockers.first() else {
        let role = role.name().replace('-', " ");
        return format!("{name} can participate as a {role} unit.");
    };
    let impact = if is_required {
        "blocks this Catalog sync"
    } else {
        "will be skipped unless the operator fixes it"
    };
    format!("{name} is ineligible and {impact}: {}", first.message)
}
