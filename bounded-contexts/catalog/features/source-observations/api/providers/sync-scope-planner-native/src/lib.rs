//! Which provider profiles take part in the sync of a Catalog scope, and with what import each.
//! A plan is only calculated: no provider is asked and nothing is stored.
use std::collections::HashSet;

use serde_json::{Value, json};

pub mod game;
pub mod gates;
pub mod import;
pub mod mapping;
pub mod profile;
pub mod scope;
pub mod scrydex;
#[cfg(test)]
mod tests;
mod unit;

use gates::Gates;
use mapping::Mapping;
use profile::{Profile, Role};
use scope::{ReferenceKind, Scope};
use scrydex::Counts;
pub use unit::Blocker;
use unit::Unit;

/// The profile versions a plan is made from: those that import, and of a unit without an active
/// version its other versions.
fn candidates(profiles: &[Profile]) -> Vec<&Profile> {
    let can_import = profiles.iter().filter(|profile| {
        profile.can("source-observation-import")
            && (!import::plans_none(profile.provider())
                || game::set_names_line(&profile.unit).is_some()
                || game::sealed_line(&profile.unit).is_some())
    });
    let can_import: Vec<_> = can_import.collect();
    let active: HashSet<_> = can_import
        .iter()
        .filter(|profile| profile.is_active())
        .map(|profile| profile.unit.as_str())
        .collect();
    let taken = can_import
        .iter()
        .filter(|profile| profile.is_active() || !active.contains(profile.unit.as_str()));
    taken.copied().collect()
}

fn is_of_form(unit: &str, scope: &Scope) -> bool {
    let form = scope.form.as_deref();
    form.is_none_or(|form| game::is_of_form(unit, form))
}

/// Whether the operator's extension can be asked for a set's cards by this unit, as the mapping for it and the
/// language says where they are. A mapping of another language names no set.
fn may_be_offered(profile: &Profile, scope: &Scope, mappings: &[&Mapping]) -> bool {
    let unit = &profile.unit;
    let has_coordinates = || {
        let language = scope.language.as_deref();
        let own = mapping::for_unit(mappings, profile.provider(), unit, language);
        own.is_some_and(|mapping| mapping.sealed_coordinates.is_some())
    };
    game::cards_line(unit).is_some()
        && scope.kind.names_a_set()
        && game::is_of_domain(unit, &scope.domain)
        && is_of_form(unit, scope)
        && has_coordinates()
}

/// Whether a unit takes part in a scope for which nobody named units.
fn takes_part(profile: &Profile, scope: &Scope, mappings: &[&Mapping]) -> bool {
    let unit = &profile.unit;
    let is_of_game = game::is_of_domain(unit, &scope.domain);
    let is_of_form = || is_of_form(unit, scope);
    if game::asks_for_products(unit, scope.kind) {
        let has_coordinates = || {
            let mut own = mappings.iter().filter(|mapping| mapping.unit_key == *unit);
            own.any(|mapping| mapping.sealed_coordinates.is_some())
        };
        return scope.kind.names_a_set() && is_of_game && is_of_form() && has_coordinates();
    }
    if game::set_names_line(unit).is_some() {
        return scope.kind == ReferenceKind::ProductLine && is_of_game;
    }
    is_of_game && is_of_form() && unit::supports(profile, scope.kind)
}

/// Plans a stored scope over the profile versions, in their order. The value is the plan as it is
/// kept with the run. `counts` are of the sets at Scrydex, which `scrydex::counts` of a plan without
/// them names. An error is what the scope itself does not say, for the operator.
pub fn plan(
    scope: &Value,
    mappings: &[Mapping],
    profiles: &[Profile],
    counts: &Counts,
) -> Result<Value, &'static str> {
    made(None, false, scope, mappings, profiles, counts)
}

/// The same for a set's own page, which names units before it knows the mappings of the set. Beside those, the plan
/// has the unit that asks the operator's extension for the set's cards: `offerExtensionCards`. The scope never needs
/// that one.
pub fn plan_for_page(
    scope: &Value,
    mappings: &[Mapping],
    profiles: &[Profile],
    counts: &Counts,
) -> Result<Value, &'static str> {
    made(None, true, scope, mappings, profiles, counts)
}

/// As `plan`, where `gates` may keep a unit out too: `includeOperationalGates`.
pub fn plan_behind(
    gates: Option<&dyn Gates>,
    scope: &Value,
    mappings: &[Mapping],
    profiles: &[Profile],
    counts: &Counts,
) -> Result<Value, &'static str> {
    made(gates, false, scope, mappings, profiles, counts)
}

fn made(
    gates: Option<&dyn Gates>,
    offers_cards: bool,
    scope: &Value,
    mappings: &[Mapping],
    profiles: &[Profile],
    counts: &Counts,
) -> Result<Value, &'static str> {
    let scope = Scope::read(scope)?;
    let mappings: Vec<_> = mappings
        .iter()
        .filter(|mapping| mapping.scope_record_id == scope.record)
        .collect();
    let without: HashSet<_> = mappings
        .iter()
        .filter(|mapping| mapping.is_without_equivalent())
        .map(|mapping| mapping.unit_key.as_str())
        .collect();
    let asked = &scope.participation;
    let is_named = |unit: &str| asked.selected.iter().any(|key| key == unit);
    let required: Vec<_> = asked
        .required
        .iter()
        .filter(|unit| !without.contains(unit.as_str()))
        .collect();
    let is_restricted = !asked.selected.is_empty() || !required.is_empty();
    let is_asked = |unit: &String| asked.required.contains(unit) || is_named(unit);
    let taking_part: Vec<_> = candidates(profiles)
        .into_iter()
        .filter(|profile| {
            let unit = &profile.unit;
            if asked.excluded.contains(unit) {
                return false;
            }
            is_asked(unit)
                || match is_restricted {
                    true => offers_cards && may_be_offered(profile, &scope, &mappings),
                    false => takes_part(profile, &scope, &mappings),
                }
        })
        .collect();

    let missing = required
        .iter()
        .filter(|unit| !taking_part.iter().any(|profile| profile.unit == ***unit));
    let mut blockers: Vec<Value> = missing
        .map(|unit| {
            json!({
                "code": "required-provider-unit-missing",
                "severity": "error",
                "message": format!(
                    "{unit} was required for this Catalog scope but no provider profile unit is available."
                ),
                "action": "Activate the provider profile unit or remove it from the required provider selection.",
            })
        })
        .collect();
    // Without a choice of the operator, the scope needs the units its Items come from.
    let needed: HashSet<&str> = if required.is_empty() {
        let own = taking_part.iter().filter(|profile| {
            let is_offered = is_restricted && !is_asked(&profile.unit);
            (is_named(&profile.unit) || profile.is_active())
                && !is_offered
                && !without.contains(profile.unit.as_str())
                && game::set_names_line(&profile.unit).is_none()
                && profile.role() == Role::Primary
        });
        own.map(|profile| profile.unit.as_str()).collect()
    } else {
        required.iter().map(|unit| unit.as_str()).collect()
    };

    let mut units = Vec::with_capacity(taking_part.len());
    for profile in taking_part {
        let wanted = unit::Wanted {
            scope: &scope,
            profile,
            mapping: mapping::for_unit(
                &mappings,
                profile.provider(),
                &profile.unit,
                scope.language.as_deref(),
            ),
            is_required: needed.contains(profile.unit.as_str()),
            is_named: is_named(&profile.unit),
            profiles,
            counts,
            gates,
        };
        units.push(unit::plan(&wanted));
    }
    let of_required = units.iter().filter(|unit| unit.is_required);
    blockers.extend(of_required.flat_map(|unit| unit.blockers.iter().map(unit::Blocker::value)));
    let (status, explanation) = if !blockers.is_empty() {
        (
            "blocked",
            "Required provider units must be eligible before this Catalog sync can start.",
        )
    } else if units
        .iter()
        .any(|unit| !unit.is_required && !unit.is_eligible())
    {
        (
            "degraded",
            "The required provider units are eligible, but at least one selected optional unit cannot participate.",
        )
    } else {
        (
            "ready",
            "Eligible provider units are ready to pull Source Observations for this Catalog scope.",
        )
    };
    Ok(json!({
        "previewVersion": "catalog-sync-provider-participation-preview-v1",
        "scope": scope.value,
        "status": status,
        "startAllowed": status != "blocked",
        "estimate": estimate(&units),
        "units": units.into_iter().map(|unit| unit.value).collect::<Vec<_>>(),
        "blockers": blockers,
        "explanation": explanation,
    }))
}

/// The requests of the units that go, together, and which of them are paid for.
fn estimate(units: &[Unit]) -> Value {
    let going = units
        .iter()
        .filter(|unit| unit.is_eligible() && unit.is_selected);
    // Each key that a profile may write the provider with stands for itself.
    let mut paid = Vec::<Value>::new();
    for Unit { value, .. } in going.clone() {
        let provider = &value["providerKey"];
        if provider.as_str().map(str::to_lowercase).as_deref() != Some(scrydex::PROVIDER) {
            continue;
        }
        let own = paid.iter_mut().find(|one| one["providerKey"] == *provider);
        match own.and_then(|own| own["unitKeys"].as_array_mut()) {
            Some(units) => units.push(value["unitKey"].clone()),
            None => paid.push(json!({
                "providerKey": provider,
                "displayName": value["displayName"],
                "unitKeys": [value["unitKey"]],
            })),
        }
    }
    let mut total = 0;
    for estimate in going.map(|unit| &unit.estimate) {
        let Some(count) = estimate["estimatedRequestCount"].as_u64() else {
            return json!({
                "totalEstimatedRequestCount": null,
                "estimateState": "estimate-unavailable",
                "estimateReason": estimate["estimateReason"],
                "creditConsumingProviders": paid,
            });
        };
        total += count;
    }
    json!({
        "totalEstimatedRequestCount": total,
        "estimateState": "estimated",
        "estimateReason": null,
        "creditConsumingProviders": paid,
    })
}
