//! What a sync of the page's scope would ask each provider for
//! (`primary-workbench-catalog-sync.ts`): as it was planned, or by the scope's units where nothing
//! was planned.

use serde_json::{Map, Value, json};

use crate::{
    context::Context,
    support::{self, Names, action_state, is, is_stop_blocker, list, plain, stop_blocker, text},
    truthy,
    workset::Workset,
};

/// What the sync is made from.
pub(crate) struct From<'a> {
    pub context: &'a Context,
    pub workset: &'a Workset,
    /// `CatalogSyncProviderParticipationPreview`, null where none was planned.
    pub planned: &'a Value,
    /// The units that only an operator who sets a limit can start.
    pub limited: &'a [String],
    /// The blockers of the page.
    pub blockers: &'a Names,
    pub controls: &'a [Value],
    pub can_manage: bool,
    pub generated_at: &'a Value,
}

/// `catalogSync` of a page.
pub(crate) struct Sync {
    pub blockers: Names,
    pub told: Value,
}

fn is_eligible(unit: &Value) -> bool {
    text(unit, "eligibility") == Some("eligible")
}

pub(crate) fn told(from: &From<'_>) -> Sync {
    let (planned, workset) = (from.planned, from.workset);
    let is_planned = !planned.is_null();
    let scope = scope(workset);
    let units: Vec<Value> = if is_planned {
        let units = list(planned, "units").iter();
        units.map(|unit| of_plan(unit, from.limited)).collect()
    } else {
        let units = workset.units.iter().enumerate();
        units.map(|(index, unit)| of_workset(unit, index)).collect()
    };
    // The plan does not ask the controls. The API refuses the import of a unit that is stopped and
    // runs the others, so the page does the same.
    let mut stops: Vec<Vec<&Value>> = Vec::new();
    let units: Vec<Value> = units
        .into_iter()
        .map(|unit| {
            let own = support::stops_for(
                from.controls,
                text(&unit, "providerKey"),
                text(&unit, "unitKey"),
            );
            let unit = stopped(unit, &own);
            stops.push(own);
            unit
        })
        .collect();
    let chosen: Vec<&Value> = units
        .iter()
        .filter(|unit| is(unit, "selected") && is_eligible(unit))
        .collect();

    let mut blockers = Names::default();
    if !from.can_manage {
        blockers.add("permission-denied");
    }
    let has_game = !plain(&scope, "productDomain").is_empty();
    if !(workset.is_concrete && has_game && truthy(&workset.scope.language_code).is_some()) {
        blockers.add("import-scope-required");
    }
    if chosen.is_empty() {
        blockers.add("unit-selection-required");
    }
    // Stops keep the whole sync from starting only where they leave no unit.
    if units.is_empty() {
        let own = from
            .blockers
            .iter()
            .filter(|blocker| is_stop_blocker(blocker));
        own.for_each(|blocker| blockers.add(blocker));
    } else {
        let is_stopped = if workset.is_concrete {
            !units.iter().any(is_eligible)
        } else {
            stops.iter().all(|stops| !stops.is_empty())
        };
        let stops = stops.iter().flatten().filter(|_| is_stopped);
        stops.for_each(|stop| blockers.add(stop_blocker(stop)));
    }
    if from.blockers.has("read-model-unavailable") {
        blockers.add("read-model-unavailable");
    }
    let may_start = !is_planned || is(planned, "startAllowed");
    if !may_start {
        blockers.add("import-scope-required");
    }

    let is_open = blockers.is_empty();
    let eligible = units.iter().filter(|unit| is_eligible(unit)).count();
    let status = if !workset.is_concrete {
        "scope-required"
    } else if is_planned {
        let has_stops = stops.iter().any(|stops| !stops.is_empty());
        match plain(planned, "status") {
            _ if chosen.is_empty() || !may_start => "blocked",
            "ready" if has_stops => "degraded",
            status => status,
        }
    } else if !is_open && eligible == 0 {
        "blocked"
    } else if !is_open || eligible < units.len() {
        "degraded"
    } else {
        "ready"
    };
    let explanation = if is_planned && !blockers.iter().any(is_stop_blocker) {
        planned["explanation"].clone()
    } else if is_open {
        json!("Selected provider units can pull Source Observations for this Catalog scope.")
    } else {
        json!(
            "Resolve the blocked scope or provider participation before starting the Catalog sync."
        )
    };
    let provider = from.context.provider_key.as_deref().unwrap_or("catalog");
    let of_page = |code: &Value, severity: &Value, message: &Value| {
        json!({
            "code": code,
            "severity": severity,
            "message": message,
            "providerKey": provider,
            "unitKey": from.context.unit_key,
        })
    };
    let refused: Vec<Value> = if is_planned {
        let refused = list(planned, "blockers").iter();
        refused
            .map(|of| of_page(&of["code"], &of["severity"], &of["message"]))
            .collect()
    } else {
        let error = json!("error");
        let blockers = blockers.iter().map(|blocker| json!(blocker));
        blockers
            .map(|blocker| of_page(&blocker, &error, &blocker))
            .collect()
    };
    let open = if from.can_manage {
        "available"
    } else {
        "denied"
    };
    let state = if is_open && is_planned && status == "degraded" {
        "degraded"
    } else {
        action_state(&blockers, open)
    };
    let told = json!({
        "status": status,
        "generatedAt": from.generated_at,
        "scope": scope,
        "preview": {
            "previewVersion": "catalog-sync-provider-participation-preview-v1",
            "status": if status == "scope-required" { "blocked" } else { status },
            "startAllowed": is_open && !chosen.is_empty(),
            "estimate": estimate(&chosen, list(&planned["estimate"], "creditConsumingProviders")),
            "explanation": explanation,
            "blockers": refused,
            "units": units,
        },
        "action": {
            "key": "scope.sync",
            "state": state,
            "blockers": blockers.clone().told(),
            "copyKey": (!is_open).then_some("catalog.primary.import.blocked"),
        },
    });
    Sync { blockers, told }
}

/// `catalogSyncEstimateForSelection`, of the units that are chosen.
fn estimate(chosen: &[&Value], spending: &[Value]) -> Value {
    let chosen: Vec<&Value> = chosen
        .iter()
        .copied()
        .filter(|unit| !plain(unit, "unitKey").is_empty())
        .collect();
    let requests = |unit: &Value| unit["estimate"]["estimatedRequestCount"].as_i64();
    let unknown = chosen.iter().find(|unit| requests(unit).is_none());
    let total: i64 = chosen.iter().filter_map(|unit| requests(unit)).sum();
    let spending = spending.iter().filter_map(|provider| {
        let is_chosen = |key: &&Value| chosen.iter().any(|unit| unit["unitKey"] == **key);
        let keys = list(provider, "unitKeys").iter().filter(is_chosen);
        let keys: Vec<Value> = keys.cloned().collect();
        let mut provider = provider.clone();
        (!keys.is_empty()).then(|| {
            provider["unitKeys"] = json!(keys);
            provider
        })
    });
    json!({
        "totalEstimatedRequestCount": unknown.is_none().then_some(total),
        "estimateState": if unknown.is_some() { "estimate-unavailable" } else { "estimated" },
        "estimateReason": unknown.map(|unit| unit["estimate"]["estimateReason"].clone()),
        "creditConsumingProviders": spending.collect::<Vec<_>>(),
    })
}

/// `catalogSyncProductForm`: a plan refuses each unit of another form than its scope names. A unit of set data imports
/// no cards, and its form would hide those that do. Import units of several forms would hide each other.
fn form<'a>(units: &[Value], first: &'a Value) -> Option<&'a str> {
    let form = text(first, "productForm").filter(|form| *form != "set")?;
    let imports = units.iter().filter(|unit| {
        unit["productDomain"] == first["productDomain"]
            && plain(unit, "unitKey").split(':').nth(3) == Some("source-observation-import")
    });
    let mut forms = imports.map(|unit| &unit["productForm"]);
    let one = forms.next();
    forms.all(|form| Some(form) == one).then_some(form)
}

/// `catalogSyncScope`: the most specific of what is selected stands for the Scope Record.
fn scope(workset: &Workset) -> Value {
    let scope = &workset.scope;
    let is_whole = |unit: &&Value| {
        ["productDomain", "productForm"]
            .iter()
            .all(|of| !plain(unit, of).is_empty())
    };
    let unit = workset.units.iter().find(is_whole);
    let (kind, id) = if let Some(id) = truthy(&scope.expansion_id) {
        (Some("expansion"), Some(id))
    } else if let Some(id) = truthy(&scope.series_id) {
        (Some("series"), Some(id))
    } else {
        let line = truthy(&scope.product_line_id);
        (
            line.map(|_| "product-line"),
            scope.product_line_id.as_deref(),
        )
    };
    json!({
        "scopeVersion": "catalog-sync-scope-v2",
        "productDomain": unit.and_then(|unit| text(unit, "productDomain")),
        "productForm": unit.and_then(|unit| form(&workset.units, unit)),
        "languageCode": scope.language_code,
        "reference": { "kind": kind, "scopeRecordId": id },
        "label": workset.label,
        "hasConcreteScope": workset.is_concrete,
    })
}

/// `catalogSyncUnitsFromPreview`
fn of_plan(unit: &Value, limited: &[String]) -> Value {
    let key = plain(unit, "unitKey");
    let is_limited = limited.iter().any(|limited| limited == key);
    let role = match text(unit, "role") {
        Some("primary-source-observation") => "primary",
        Some("reference-data") => "reference",
        _ => "supplementary",
    };
    let own = &unit["estimate"];
    let is_estimated = text(own, "estimateState") == Some("estimated");
    let blockers = list(unit, "blockers").iter().map(|blocker| {
        json!({
            "code": blocker["code"],
            "severity": blocker["severity"],
            "message": blocker["message"],
        })
    });
    json!({
        "providerKey": unit["providerKey"],
        "unitKey": unit["unitKey"],
        "displayName": unit["displayName"],
        "profileVersion": unit["profileVersion"],
        "productDomain": key.split(':').nth(1),
        "productForm": key.split(':').nth(2),
        "role": role,
        "requirement": unit["requirement"],
        "selected": is(unit, "selected") && !is_limited,
        "needsCreditLimit": is_limited,
        "eligibility": if is_eligible(unit) { "eligible" } else { "blocked" },
        "childExecutionScope": compact(&unit["childExecutionScope"]),
        "estimate": {
            "estimateState": if is_estimated { "estimated" } else { "estimate-unavailable" },
            "estimatedRequestCount": own["estimatedRequestCount"],
            "estimateReason": own["estimateReason"],
        },
        "blockers": blockers.collect::<Vec<_>>(),
    })
}

/// `catalogSyncUnit`: the first of the scope's units leads.
fn of_workset(unit: &Value, index: usize) -> Value {
    let is_ready = is(unit, "profileReady");
    let has_key = !plain(unit, "unitKey").is_empty();
    let is_blocked = !is_ready
        || !has_key
        || text(unit, "state") == Some("blocked")
        || plain(unit, "importScope").is_empty();
    let own = &unit["commandContext"];
    let child = json!({
        "provider": unit["providerKey"],
        "ingestionUnitKey": unit["unitKey"],
        "language": own["languageCode"],
        "productLineId": own["productLineId"],
        "seriesId": own["seriesId"],
        "setId": own["expansionId"],
        "setName": own["expansionName"],
    });
    let (code, message) = if is_ready {
        (
            "catalog-sync-scope-unavailable",
            "Catalog sync scope is not available for this unit.",
        )
    } else {
        ("missing-active-profile", "Missing active profile.")
    };
    let blocker = json!({ "code": code, "severity": "error", "message": message });
    let blockers: Vec<Value> = [blocker].into_iter().filter(|_| is_blocked).collect();
    json!({
        "providerKey": unit["providerKey"],
        "unitKey": unit["unitKey"],
        "displayName": unit["displayName"],
        "profileVersion": unit["profileVersion"],
        "productDomain": unit["productDomain"],
        "productForm": unit["productForm"],
        "role": if index == 0 { "primary" } else { "supplementary" },
        "requirement": if index == 0 { "required" } else { "optional" },
        "selected": !is_blocked,
        "needsCreditLimit": false,
        "eligibility": if is_blocked { "blocked" } else { "eligible" },
        "childExecutionScope": if has_key { compact(&child) } else { Value::Null },
        "estimate": null,
        "blockers": blockers,
    })
}

/// `catalogSyncUnitWithStops`
fn stopped(mut unit: Value, stops: &[&Value]) -> Value {
    if stops.is_empty() {
        return unit;
    }
    let own = stops.iter().map(|stop| {
        json!({
            "code": "provider-rollout-blocked",
            "severity": "error",
            "message": stop["message"],
        })
    });
    let blockers: Vec<Value> = own.chain(list(&unit, "blockers").iter().cloned()).collect();
    unit["selected"] = json!(false);
    unit["eligibility"] = json!("blocked");
    unit["blockers"] = json!(blockers);
    unit
}

/// `compactRecord`: the members that say something. Null of nothing.
fn compact(record: &Value) -> Value {
    let Some(members) = record.as_object() else {
        return Value::Null;
    };
    let told = members.iter().filter(|(_, value)| {
        let is_empty = value.as_str().is_some_and(str::is_empty);
        !value.is_null() && !is_empty
    });
    let told = told.map(|(name, value)| (name.clone(), value.clone()));
    Value::Object(told.collect::<Map<_, _>>())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(units: &[&str]) -> Option<String> {
        let of = |key: &&str| {
            let parts: Vec<_> = key.split(':').collect();
            json!({ "unitKey": key, "productDomain": parts[1], "productForm": parts[2] })
        };
        let units: Vec<_> = units.iter().map(of).collect();
        form(&units, &units[0]).map(str::to_owned)
    }

    fn both_ways(units: &[&str]) -> [Option<String>; 2] {
        let back: Vec<_> = units.iter().rev().copied().collect();
        [named(units), named(&back)]
    }

    #[test]
    fn a_page_names_a_form_only_where_it_hides_no_import() {
        let one_piece = [
            "scrydex:one-piece:sealed-product:source-observation-import",
            "scrydex:one-piece:single-card:source-observation-import",
            "tcgplayer:one-piece:single-card:source-observation-import",
        ];
        assert_eq!(both_ways(&one_piece), [None, None]);
        let pokemon = [
            "tcgdex:pokemon:single-card:source-observation-import",
            "tcgplayer:pokemon:sealed-product:source-observation-import",
        ];
        assert_eq!(both_ways(&pokemon), [None, None]);
        let cards = || Some("single-card".to_owned());
        assert_eq!(both_ways(&one_piece[1..]), [cards(), cards()]);
        // What only describes sealed products and sets hides nothing.
        let duels = [
            "tcgplayer:yugioh:single-card:source-observation-import",
            "ygojson:yugioh:sealed-product:reference-data",
            "ygojson:yugioh:set:reference-data",
            "ygoprodeck:yugioh:single-card:reference-data",
        ];
        assert_eq!(both_ways(&duels), [cards(), cards()]);
        // Nor does a unit of another game.
        assert_eq!(named(&[one_piece[1], pokemon[1]]), cards());
        for first in [
            "mtgjson:mtg:set:reference-data",
            "lorcast:lorcana:set:reference-data",
        ] {
            assert_eq!(
                named(&[first, "other:mtg:single-card:source-observation-import"]),
                None
            );
        }
    }
}
