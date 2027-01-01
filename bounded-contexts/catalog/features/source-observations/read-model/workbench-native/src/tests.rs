//! The TypeScript writes what it makes of each address (`ui/primary-workbench-native-cases.test.ts`).

use serde_json::{Value, json};
use url::Url;

use crate::{
    context::{self, Context},
    daily::{self, Asked, Listed, Reads},
    evidence::Reference,
    lists::List,
    options,
    page::Core,
    record,
    scope::{self, Row, Scope},
    selection::{self, Input},
    surface::{self, Filter, Named, Version},
};

fn context(line: &str) -> (Value, Value) {
    let wanted: Value = serde_json::from_str(line).unwrap();
    let location = wanted["location"].as_str().unwrap();
    let Some(url) = context::address(location) else {
        return (json!({ "location": location, "context": null }), wanted);
    };
    let context = Context::of(&url);
    let selected = Scope::of_context(&context);
    let own = context.scope.clone().unwrap_or_default();
    let unit = context.unit_key.as_deref();
    let import_scope = context.import_scope.as_deref();
    let provider = context.provider_key.as_deref();
    let rows: Vec<Row> =
        serde_json::from_str(include_str!("cases/rows.json")).expect("the scopes of the cases");
    let holds = |test: &dyn Fn(&Row) -> bool| -> Vec<bool> { rows.iter().map(test).collect() };
    let sections = [
        "health-triage",
        "audit-evidence",
        "governance-controls",
        "readiness",
        "nowhere",
    ];
    let supporting = sections.map(|section| context.supporting_href(section));
    let made = json!({
        "location": location,
        "context": context,
        "href": context.own_href(),
        "back": context.back_href(),
        "supporting": supporting,
        "selected": selected,
        "label": selected.label(),
        "job": own.job_scope(unit, &context),
        "reapply": own.reapply_scope(unit, &context),
        "promotion": context.promotion(),
        "key": scope::comparable_key(import_scope, provider),
        "set": scope::set_of(provider, import_scope),
        "holds": holds(&|row| selected.holds(row)),
        "holdsBySet": holds(&|row| selected.holds_by_set(row)),
        "holdsSetOf": holds(&|row| own.holds_set_of(row)),
        "importHolds": holds(&|row| scope::import_scope_holds(import_scope, row)),
        "namesSelection": holds(&|row| scope::names_selection(&scope::row_key(row), Some(&own))),
        "asks": [context::names_scope(&url), context::names_language(&url), context::asks_for_options(&url)],
        "evidence": context::evidence_href(location, &Reference {
            kind: "provider-profile".to_owned(),
            id: "a b/\u{e9}".to_owned(),
            provider_key: Some("tcgdex".to_owned()),
        }),
    });
    (made, wanted)
}

#[test]
fn an_address_selects_what_the_typescript_says() {
    let cases = include_str!("cases/context.ndjson");
    assert!(cases.lines().count() > 60);
    for (made, wanted) in cases.lines().map(context) {
        // As text, so that the order of members counts too.
        for (name, wanted_value) in wanted.as_object().unwrap() {
            assert_eq!(
                made[name].to_string(),
                wanted_value.to_string(),
                "{name} of {}",
                wanted["location"]
            );
        }
        assert_eq!(made.to_string(), wanted.to_string());
    }
}

#[test]
fn the_page_of_a_scope_record_has_the_address_the_typescript_gives_it() {
    let cases = include_str!("cases/records.ndjson");
    let mut count = 0;
    for line in cases.lines() {
        let case: Value = serde_json::from_str(line).unwrap();
        for (location, wanted) in case["addresses"].as_object().unwrap() {
            let url = context::address(location).unwrap();
            let id = record::named(&url);
            assert_eq!(json!(id), wanted["names"], "{location}");
            let made = record::address(&url, &case["record"]);
            let made = made.as_str().strip_prefix("https://admin.example");
            assert_eq!(json!(made), wanted["address"], "{location} of {line:.200}");
            count += 1;
        }
    }
    assert!(count > 150);
}

#[test]
fn a_request_selects_what_the_typescript_says() {
    let stored: Value = serde_json::from_str(include_str!("cases/stored.json")).unwrap();
    let cases = include_str!("cases/selection.ndjson");
    assert!(cases.lines().count() > 200);
    for line in cases.lines() {
        let wanted: Value = serde_json::from_str(line).unwrap();
        let stored = &stored[wanted["stored"].as_str().unwrap()];
        let url = context::address(wanted["location"].as_str().unwrap()).unwrap();
        let scopes: Vec<Row> = serde_json::from_value(stored["scopes"].clone()).unwrap();
        let input = Input {
            url: &url,
            scopes: &scopes,
            profiles: stored["profiles"].as_array().unwrap(),
            overview: &stored["overview"],
            overview_failed: false,
            can_manage: true,
        };
        let version =
            |profile: Option<&Value>| profile.map(|profile| profile["profileVersion"].clone());
        let selected = match selection::select(&input) {
            Err(selection::NoUnit) => Value::Null,
            Ok(selection) => {
                let own: Vec<&Row> = scopes.iter().collect();
                let scope = selection.context.scope.clone().unwrap_or_default();
                let rows = selection.rows(&own, &scope);
                json!({
                    "context": selection.context,
                    "isStructured": selection.is_structured,
                    "active": version(selection.active),
                    "profile": version(selection.profile),
                    "askedVersion": selection.asked_version,
                    "named": version(selection::named_profile(input.profiles, &selection.context)),
                    "rows": rows.iter().map(|row| scope::row_key(row)).collect::<Vec<_>>(),
                })
            }
        };
        let place = format!("{} of {}", wanted["location"], wanted["stored"]);
        assert_eq!(
            selected.to_string(),
            wanted["selected"].to_string(),
            "{place}"
        );
    }
}

#[test]
fn a_page_is_made_from_what_the_typescript_says() {
    let stored: Value = serde_json::from_str(include_str!("cases/pages.json")).unwrap();
    let cases = include_str!("cases/core.ndjson");
    assert!(cases.lines().count() > 60);
    for line in cases.lines() {
        let wanted: Value = serde_json::from_str(line).unwrap();
        let page = &stored[wanted["page"].as_str().unwrap()];
        let url = context::address(wanted["location"].as_str().unwrap()).unwrap();
        let scopes: Vec<Row> = serde_json::from_value(page["scopes"].clone()).unwrap();
        let input = Input {
            url: &url,
            scopes: &scopes,
            profiles: page["profiles"].as_array().unwrap(),
            overview: &page["overview"],
            overview_failed: page["overviewFailed"] == true,
            can_manage: page["canManage"] == true,
        };
        let core = Core::of(&input).unwrap();
        let place = format!("{} of {}", wanted["location"], wanted["page"]);
        let made = core.import_jobs(&input);
        assert_eq!(
            made.to_string(),
            wanted["importJobs"].to_string(),
            "{place}"
        );
        let blockers = core.blockers.told();
        assert_eq!(json!(blockers), wanted["blockers"], "{place}");
    }
}

/// Whether two documents are the same, the order of their members included.
fn is_same(one: &Value, other: &Value) -> bool {
    let (one, other) = (one.to_string(), other.to_string());
    one == other
}

/// `shorter` of the test that wrote the cases.
fn shorter(value: &Value, first: &Value, depth: usize) -> Value {
    if is_same(value, first) {
        return json!("=");
    }
    match (value, first) {
        (Value::Array(items), Value::Array(known)) if depth > 0 => {
            let told = items.iter().enumerate().map(|(at, item)| {
                let known = known.get(at).unwrap_or(&Value::Null);
                if is_same(item, known) {
                    return json!("=");
                }
                let before = at.checked_sub(1).map_or(known, |before| &items[before]);
                shorter(item, before, depth - 1)
            });
            told.collect()
        }
        (Value::Object(members), Value::Object(known)) if depth > 0 => {
            let told = members.iter().map(|(name, item)| {
                let known = known.get(name).unwrap_or(&Value::Null);
                (name.clone(), shorter(item, known, depth - 1))
            });
            Value::Object(told.collect())
        }
        _ => value.clone(),
    }
}

/// `linked` of the test that wrote the cases.
fn linked(document: &Value) -> Value {
    let url = document["governanceControls"]["auditEvidenceUrl"].clone();
    let text = document.to_string().replace(&url.to_string(), "\"@\"");
    let mut told: Value = serde_json::from_str(&text).unwrap();
    told["evidence"] = url;
    told
}

/// Where two documents part, and what they say there.
fn parting(made: &Value, wanted: &Value, place: &str) -> Option<String> {
    if is_same(made, wanted) {
        return None;
    }
    let inner = match (made, wanted) {
        (Value::Array(made), Value::Array(wanted)) if made.len() == wanted.len() => {
            let mut pairs = made.iter().zip(wanted).enumerate();
            pairs.find_map(|(at, (made, wanted))| parting(made, wanted, &format!("{place}[{at}]")))
        }
        (Value::Object(made), Value::Object(wanted)) if made.keys().eq(wanted.keys()) => {
            let mut names = made.iter();
            names.find_map(|(name, own)| parting(own, &wanted[name], &format!("{place}.{name}")))
        }
        _ => None,
    };
    Some(inner.unwrap_or_else(|| format!("{place}: {made}, not {wanted}")))
}

const NOW: &str = "2027-01-06T07:08:09.010Z";

type Told = Result<(Value, Vec<&'static str>), surface::Unfit>;
type Page = fn(&Input<'_>, Named<'_>, &[&'static str], &str) -> Told;

/// Which scopes a page asks for.
fn filter_of(url: &Url) -> Value {
    let Filter {
        source,
        language,
        set_id,
    } = Filter::of(url);
    let names = [
        ("source", source),
        ("language", language),
        ("setId", set_id),
    ];
    let told = names
        .into_iter()
        .filter_map(|(name, value)| Some((name.to_owned(), json!(value?))));
    Value::Object(told.collect())
}

/// What a page asks of the store, and what each of these surfaces is told, of one written case.
fn read(wanted: &Value, stored: &Value, pages: &[Page]) -> (Value, Vec<Told>) {
    let of = &stored[wanted["stored"].as_str().unwrap()];
    let url = context::address(wanted["location"].as_str().unwrap()).unwrap();
    let empty = json!([]);
    let read = |name: &str| {
        if of[name].is_null() {
            &empty
        } else {
            &of[name]
        }
    };
    let scopes: Vec<Row> = serde_json::from_value(read("scopes").clone()).unwrap();
    let profiles = read("profiles").as_array().unwrap();
    let failures: Vec<&str> = [
        ("scopes", surface::SCOPES),
        ("overview", surface::OVERVIEW),
        ("profiles", surface::PROFILES),
    ]
    .into_iter()
    .filter(|(name, _)| of[name].is_null())
    .map(|(_, failure)| failure)
    .collect();

    let mut asks = vec![filter_of(&url)];

    asks.extend(Version::of(&url, profiles).map(|version| {
        let selector = match (version.profile_key, version.unit_key) {
            (Some(key), _) => json!({ "profileKey": key }),
            (None, Some(key)) => json!({ "ingestionUnitKey": key }),
            (None, None) => json!({}),
        };
        json!([version.provider_key, version.profile_version, selector])
    }));
    let is_asked = asks.len() == 2;

    let input = Input {
        url: &url,
        scopes: &scopes,
        profiles,
        overview: &of["overview"],
        overview_failed: of["overview"].is_null(),
        can_manage: of["canManage"] == true,
    };
    let nothing = Value::Null;
    let named = Named {
        model: if is_asked { &of["model"] } else { &nothing },
        impacts: if is_asked { &of["impacts"] } else { &nothing },
    };
    let told = pages.iter().map(|page| page(&input, named, &failures, NOW));
    (json!(asks), told.collect())
}

/// Where what was made of a case parts from what was written.
fn partings(wanted: &Value, made: &[(&str, &Value)]) -> Vec<String> {
    let place = format!("{} of {}", wanted["location"], wanted["stored"]);
    let made = made.iter();
    made.filter_map(|(name, made)| {
        parting(made, &wanted[*name], name).map(|fault| format!("{place}\n  {fault}"))
    })
    .collect()
}

#[test]
fn the_settings_page_is_told_what_the_typescript_says() {
    let stored: Value =
        serde_json::from_str(include_str!("cases/governance-sources.json")).unwrap();
    let cases = include_str!("cases/governance.ndjson");
    assert!(cases.lines().count() > 50);
    let mut first = Value::Null;
    let mut faults = Vec::new();
    for line in cases.lines() {
        let wanted: Value = serde_json::from_str(line).unwrap();
        let (asks, mut told) = read(&wanted, &stored, &[surface::governance]);
        let (document, failures) = match told.remove(0) {
            Ok((document, failures)) => (linked(&document), json!(failures)),
            Err(surface::Unfit) => (Value::Null, Value::Null),
        };
        let told = if first.is_null() {
            document.clone()
        } else {
            shorter(&document, &first, 5)
        };
        if first.is_null() {
            first = document;
        }
        let made = [
            ("asks", &asks),
            ("readModelFailures", &failures),
            ("readModel", &told),
        ];
        faults.extend(partings(&wanted, &made));
    }
    assert!(
        faults.is_empty(),
        "{} faults\n{}",
        faults.len(),
        faults.join("\n")
    );
}

/// `shorter` of the test that wrote the provider page's cases.
fn differing(value: &Value, first: Option<&Value>) -> Value {
    let Some(first) = first else {
        return value.clone();
    };
    if is_same(value, first) {
        return json!("=");
    }
    match (value, first) {
        (Value::Array(items), Value::Array(known)) => {
            let told = items.iter().enumerate();
            told.map(|(at, item)| differing(item, known.get(at)))
                .collect()
        }
        (Value::Object(members), Value::Object(known)) => {
            let told = members.iter();
            let told = told.map(|(name, item)| (name.clone(), differing(item, known.get(name))));
            Value::Object(told.collect())
        }
        _ => value.clone(),
    }
}

/// `ownParts` of that test: what the settings page is not told.
fn own_parts(document: &Value, settings: &Value) -> Value {
    let evidence = document["readiness"]["auditEvidenceUrl"].clone();
    let back = document["profileAuthoring"]["returnToPrimaryHref"].clone();
    let parts = document.as_object().unwrap().iter();
    let parts = parts.filter(|(name, _)| settings.get(name).is_none());
    let parts = parts.map(|(name, part)| (name.clone(), part.clone()));
    let text = Value::Object(parts.collect()).to_string();
    let text = text.replace(&evidence.to_string(), "\"@\"");
    let text = text.replace(&back.to_string(), "\"<\"");
    let mut told: Value = serde_json::from_str(&text).unwrap();
    told["evidence"] = evidence;
    told["back"] = back;
    told
}

#[test]
fn a_providers_page_is_told_what_the_typescript_says() {
    let mut stored: Value =
        serde_json::from_str(include_str!("cases/governance-sources.json")).unwrap();
    let own: Value = serde_json::from_str(include_str!("cases/health-sources.json")).unwrap();
    let known = stored.as_object_mut().unwrap();
    known.extend(own.as_object().unwrap().clone());
    let cases = include_str!("cases/health.ndjson");
    assert!(cases.lines().count() > 60);
    let mut first = None;
    let mut faults = Vec::new();
    for line in cases.lines() {
        let wanted: Value = serde_json::from_str(line).unwrap();
        let (_, told) = read(&wanted, &stored, &[surface::health, surface::governance]);
        let (document, failures) = match &told[..] {
            [Ok((page, failures)), Ok((settings, beside))] => {
                assert_eq!(failures, beside, "{line}");
                for (name, part) in settings.as_object().unwrap() {
                    assert!(is_same(part, &page[name]), "{name} of {}", wanted["stored"]);
                }
                (own_parts(page, settings), json!(failures))
            }
            [Err(surface::Unfit), Err(surface::Unfit)] => (Value::Null, Value::Null),
            _ => panic!("only one of the two is told of {}", wanted["stored"]),
        };
        let told = match &first {
            None => document.clone(),
            Some(first) if !document.is_null() => differing(&document, Some(first)),
            Some(_) => Value::Null,
        };
        first.get_or_insert(document);
        let made = [("readModelFailures", &failures), ("readModel", &told)];
        faults.extend(partings(&wanted, &made));
    }
    assert!(
        faults.is_empty(),
        "{} faults\n{}",
        faults.len(),
        faults.join("\n")
    );
}

/// What `once` of the test that wrote the daily cases stands for: a longer value is told in full the
/// first time, and by its number after that.
fn in_full(value: &Value, known: &mut Vec<Value>) -> Value {
    const LONGEST: usize = 60;
    let number = value.as_str().and_then(|text| text.strip_prefix('^'));
    if let Some(number) = number.and_then(|number| number.parse::<usize>().ok()) {
        return known[number].clone();
    }
    // It has its number before its parts have theirs. The parts of a short one are short as well.
    let own = known.len();
    known.push(Value::Null);
    let told = match value {
        Value::Array(items) => items.iter().map(|item| in_full(item, known)).collect(),
        Value::Object(members) => {
            let members = members.iter();
            let members = members.map(|(name, item)| (name.clone(), in_full(item, known)));
            Value::Object(members.collect())
        }
        value => value.clone(),
    };
    if told.to_string().encode_utf16().count() > LONGEST {
        known[own] = told.clone();
    } else {
        known.truncate(own);
    }
    told
}

/// What the daily page of a written case asks its sources, and what it is told.
fn daily_page(wanted: &Value, of: &Value) -> Value {
    let url = context::address(wanted["location"].as_str().unwrap()).unwrap();
    let own = &of["daily"];
    let nothing = Value::Null;
    let empty = json!([]);
    let or_empty = |value: &'_ Value| {
        if value.is_null() {
            empty.clone()
        } else {
            value.clone()
        }
    };
    let (scopes, profiles) = (or_empty(&of["scopes"]), or_empty(&of["profiles"]));
    let scopes: Vec<Row> = serde_json::from_value(scopes).unwrap();
    let mut failures = Vec::new();
    for (name, failure) in [
        ("scopes", surface::SCOPES),
        ("overview", surface::OVERVIEW),
        ("profiles", surface::PROFILES),
    ] {
        if of[name].is_null() {
            failures.push(failure);
        }
    }
    let input = Input {
        url: &url,
        scopes: &scopes,
        profiles: profiles.as_array().unwrap(),
        overview: &of["overview"],
        overview_failed: of["overview"].is_null(),
        can_manage: of["canManage"] == true,
    };
    let mut asks = vec![filter_of(&url)];
    let untold = |asks: Vec<Value>| {
        json!({
            "asks": asks,
            "readModel": null,
            "readModelFailures": null,
            "catalogSyncScope": null,
        })
    };
    let Ok(asked) = Asked::of(&input, &failures, NOW) else {
        return untold(asks);
    };

    // A source that is left out answers with nothing, and one that is null cannot be read.
    let mut ask = |name: &str, given: Value| asks.push(json!([name, given]));
    let listed = |stored: Option<&'_ Value>| match stored {
        None => Some((empty.clone(), 0)),
        Some(Value::Null) => None,
        Some(Value::Array(items)) => Some((json!(items), items.len() as i64)),
        Some(page) => Some((page["items"].clone(), page["total"].as_i64().unwrap())),
    };
    let observations = asked.observations.as_ref().map(|query| {
        ask("observations", json!(query));
        listed(own.get("observations"))
    });
    ask("candidates", json!(asked.candidates()));
    let candidates = Some(listed(own.get("candidates")));
    let as_listed = |read: &'_ Option<Option<(Value, i64)>>| -> Option<Option<(Vec<Value>, i64)>> {
        read.as_ref().map(|read| {
            let read = read.as_ref();
            read.map(|(items, total)| (items.as_array().unwrap().clone(), *total))
        })
    };
    let (observations, candidates) = (as_listed(&observations), as_listed(&candidates));
    fn of_read(read: &Option<Option<(Vec<Value>, i64)>>) -> Listed<'_> {
        match read {
            None => Listed::NotAsked,
            Some(None) => Listed::Unread,
            Some(Some((items, total))) => Listed::Read {
                items,
                total: *total,
            },
        }
    }
    let outcome = asked.job().map(|job| {
        ask("outcome", json!(job));
        &own["outcome"]
    });
    let promotion = asked.promotion(input.can_manage).map(|given| {
        ask("promotion", given);
        &own["promotion"]
    });
    let reads = Reads {
        observations: of_read(&observations),
        candidates: of_read(&candidates),
        outcome: outcome.unwrap_or(&nothing),
        promotion: promotion.unwrap_or(&nothing),
        planned: &nothing,
        limited: &[],
    };
    let Ok(mut told) = asked.told(&input, &reads, NOW) else {
        return untold(asks);
    };
    let scope = daily::sync_scope(&told.0);
    if !scope.is_null() {
        ask("sync", scope);
        let planned = &own["sync"];
        if !planned.is_null() {
            ask("limits", Value::Null);
            let limited = match own.get("limitedUnits") {
                None => Vec::new(),
                Some(Value::Null) => daily::spending(planned),
                Some(units) => serde_json::from_value(units.clone()).unwrap(),
            };
            let reads = Reads {
                planned,
                limited: &limited,
                ..reads
            };
            let Ok(again) = asked.told(&input, &reads, NOW) else {
                return untold(asks);
            };
            told = again;
        }
    }
    let (document, failures) = told;
    json!({
        "asks": asks,
        "readModelFailures": failures,
        "catalogSyncScope": daily::sync_scope(&document),
        "readModel": document,
    })
}

#[test]
fn the_daily_page_is_told_what_the_typescript_says() {
    let mut stored = serde_json::Map::new();
    for sources in [
        include_str!("cases/governance-sources.json"),
        include_str!("cases/health-sources.json"),
        include_str!("cases/daily-sources.json"),
    ] {
        let sources: Value = serde_json::from_str(sources).unwrap();
        stored.extend(sources.as_object().unwrap().clone());
    }
    let cases = include_str!("cases/daily.ndjson");
    assert!(cases.lines().count() > 150);
    let mut known = Vec::new();
    let mut faults = Vec::new();
    for line in cases.lines() {
        let mut wanted: Value = serde_json::from_str(line).unwrap();
        wanted["readModel"] = in_full(&wanted["readModel"], &mut known);
        let made = daily_page(&wanted, &stored[wanted["stored"].as_str().unwrap()]);
        let place = format!("{} of {}", wanted["location"], wanted["stored"]);
        for (name, made) in made.as_object().unwrap() {
            // By its parts, so that one fault does not hide another.
            let parts = made.as_object().filter(|_| wanted[name].is_object());
            let same_parts = parts.filter(|parts| {
                let wanted = wanted[name].as_object().unwrap();
                parts.keys().eq(wanted.keys())
            });
            match same_parts {
                Some(parts) => faults.extend(parts.iter().filter_map(|(part, made)| {
                    let fault = parting(made, &wanted[name][part], part)?;
                    Some(format!("{place}\n  {fault}"))
                })),
                None => {
                    let fault = parting(made, &wanted[name], name);
                    faults.extend(fault.map(|fault| format!("{place}\n  {fault}")));
                }
            }
        }
    }
    assert!(
        faults.is_empty(),
        "{} faults\n{}",
        faults.len(),
        faults.join("\n")
    );
}

/// A kept list of a written case, as `keptPage` of the test that wrote it tells it, on one page.
fn kept(list: Option<&Value>, kind: &str) -> List {
    let unread = |message: &str| List::Unread {
        code: "catalog_provider_option_query_unavailable".into(),
        message: message.into(),
    };
    let Some(list) = list else {
        return unread("Provider option query cache is empty for cache-only mode.");
    };
    if list.is_null() {
        return unread("Provider source options are unavailable.");
    }
    let items = match list["items"].as_u64() {
        Some(count) => {
            let items = (0..count).map(|index| {
                json!({
                    "providerKey": "tcgdex",
                    "queryKind": kind,
                    "value": format!("v{index}"),
                    "label": format!("Option {index}"),
                    "description": null,
                    "parentValue": null,
                    "imageUrl": null,
                })
            });
            items.collect()
        }
        None => list["items"].clone(),
    };
    let is_old = list["isOld"] == true;
    let why = json!({
        "code": "provider-option-query-stale-cache-used",
        "severity": "warning",
        "message": "cache-only",
        "retryAfterSeconds": null,
    });
    let cache = json!({
        "status": if is_old { "stale" } else { "fresh" },
        "source": "cache",
        "cacheKey": format!("sha256:{kind}"),
        "fetchedAt": "2027-01-05T10:00:00.000Z",
        "expiresAt": "2027-01-05T11:00:00.000Z",
        "staleUntil": "2027-01-12T10:00:00.000Z",
        "cacheOnly": true,
        "forceRefresh": false,
        "degraded": is_old,
        "diagnostics": if is_old { json!([why]) } else { json!([]) },
    });
    List::of(kind, json!({ "items": items, "cache": cache }))
}

#[test]
fn the_lists_of_the_daily_page_are_told_as_the_typescript_tells_them() {
    let stored: Value = serde_json::from_str(include_str!("cases/options-sources.json")).unwrap();
    let cases = include_str!("cases/options.ndjson");
    assert!(cases.lines().count() > 70);
    let mut known = Vec::new();
    let mut faults = Vec::new();
    let mut left = 0;
    for line in cases.lines() {
        let wanted: Value = serde_json::from_str(line).unwrap();
        let told = in_full(&wanted["told"], &mut known);
        let place = format!("{} of {}", wanted["location"], wanted["stored"]);
        let of = &stored[wanted["stored"].as_str().unwrap()];
        let or_empty = |name: &str| of[name].as_array().cloned().unwrap_or_default();
        let scopes: Vec<Row> = serde_json::from_value(or_empty("scopes").into()).unwrap();
        let profiles = or_empty("profiles");
        let url = context::address(wanted["location"].as_str().unwrap()).unwrap();
        let input = Input {
            url: &url,
            scopes: &scopes,
            profiles: &profiles,
            overview: &of["overview"],
            overview_failed: of["overview"].is_null(),
            can_manage: of["canManage"] == true,
        };
        let failures = [
            ("scopes", surface::SCOPES),
            ("overview", surface::OVERVIEW),
            ("profiles", surface::PROFILES),
        ];
        let failures = failures.iter().filter(|(name, _)| of[*name].is_null());
        let failures: Vec<&'static str> = failures.map(|(_, failure)| *failure).collect();
        let asked = Asked::of(&input, &failures, NOW).unwrap();
        let asks: Vec<&str> = wanted["asks"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let Some(lists) = options::wanted(&input, &asked.context) else {
            left += 1;
            let is_new = asks.iter().any(|query| query.contains("forceRefresh=true"));
            assert!(is_new, "{place} is left to the TypeScript");
            continue;
        };
        let own: Vec<&str> = lists.iter().map(|list| list.query.as_str()).collect();
        if own != asks {
            faults.push(format!("{place}\n  asks {own:?}, not {asks:?}"));
        }
        let lists = lists.into_iter().map(|list| {
            let kept = kept(of["lists"].get(&list.kind), &list.kind);
            (list, kept)
        });
        let lists: Vec<_> = lists.collect();
        let made = options::listed(&input, &asked.context, &lists, NOW);
        let made = made.unwrap_or(Value::Null);
        faults.extend(parting(&made, &told, "").map(|fault| format!("{place}\n  {fault}")));
    }
    assert_eq!(left, 4);
    let told: Vec<&str> = faults
        .iter()
        .map(|fault| fault.get(..900).unwrap_or(fault))
        .collect();
    assert!(
        faults.is_empty(),
        "{} faults\n{}",
        faults.len(),
        told.join("\n")
    );
}
