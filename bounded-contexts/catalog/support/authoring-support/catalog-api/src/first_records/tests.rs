use super::*;

fn stored(events: &[(&str, Value)]) -> Vec<Stored> {
    let stored = events
        .iter()
        .zip(1..)
        .map(|((kind, payload), version)| Stored {
            id: String::new(),
            version,
            position: version,
            kind: (*kind).into(),
            payload: payload.clone(),
            metadata: Value::Null,
            performed_by_user_id: String::new(),
            for_account_id: String::new(),
        });
    stored.collect()
}

fn firsts() -> impl Iterator<Item = &'static First> {
    IN_CODE.iter().filter_map(|line| match line {
        Line::One(first) => Some(first),
        Line::Twice(_) => None,
    })
}

fn first(one: &str, holds: impl Fn(&First) -> bool) -> &'static First {
    let mut all = firsts().filter(|first| first.one == one);
    all.find(|first| holds(first)).unwrap()
}

fn all_of(first: &'static First) -> Vec<Event> {
    let events = first.events.iter();
    events
        .map(|(kind, payload)| (kind.as_str(), payload.clone()))
        .collect()
}

/// What is written after these events.
fn then(first: &'static First, events: &[Event]) -> Vec<Event> {
    needed(first, &stored(events)).unwrap()
}

fn refusal(first: &'static First, events: &[Event]) -> String {
    match needed(first, &stored(events)) {
        Err(Stop::Failed(Failed(told))) => told,
        other => panic!("{other:?}"),
    }
}

#[test]
fn an_empty_database_gets_them_all_and_nothing_twice() {
    assert!(firsts().count() > 100);
    for first in firsts() {
        let all = all_of(first);
        // Wherever a run was cut off, the next one goes on from there.
        for had in 0..=all.len() {
            assert_eq!(then(first, &all[..had]), all[had..], "{}", first.stream);
        }
    }
}

/// The items whose names are put together anew.
#[test]
fn a_template_is_for_what_it_says_and_one_that_is_revised_for_what_it_said_too() {
    let of_blueprint = |first: &First| first.said("target")["kind"] == "blueprint";
    let template = first(TEMPLATE, of_blueprint);
    let all = all_of(template);
    let own = template.said("target")["id"].as_str().unwrap().to_owned();
    let of = |history: &[Event]| {
        let history = stored(history);
        let events = needed(template, &history).unwrap();
        assert!(!events.is_empty());
        blueprints(&targets(&history, &events))
    };
    assert_eq!(of(&[]), Some(vec![own.clone()]));
    assert_eq!(of(&all[..1]), Some(vec![own.clone()]));
    let mut other = all.clone();
    other[0].1["target"] = json!({ "kind": "blueprint", "id": "bpr_other" });
    for had in [1, 2] {
        let both = vec![own.clone(), "bpr_other".into()];
        assert_eq!(of(&other[..had]), Some(both));
    }
    other[0].1["target"] = json!({ "kind": "global" });
    assert_eq!(of(&other), None);
    let wider = first(TEMPLATE, |first| !of_blueprint(first));
    assert_eq!(blueprints(&targets(&[], &all_of(wider))), None);
}

#[test]
fn a_record_out_of_use_or_that_is_another_stops_the_run() {
    for first in firsts().filter(|first| first.one != "Alias") {
        let mut ended = all_of(first);
        let of = first.events[0].0.strip_suffix(".created").unwrap();
        let kind: &'static str = format!("{of}.deprecated").leak();
        ended.push((kind, json!({})));
        let told = refusal(first, &ended);
        assert!(told.ends_with("is no longer in use"), "{told}");
        let mut another = all_of(first);
        another[0].1["key"] = "another".into();
        let told = refusal(first, &another);
        assert!(told.ends_with("is another record by now"), "{told}");
    }
    let record = first("Reference Record", |_| true);
    let mut another = all_of(record);
    another[0].1["typeKey"] = "another".into();
    refusal(record, &another);
}

#[test]
fn a_draft_with_another_rule_stops_the_run() {
    let by = |kind: &str| {
        let has = |first: &First| first.events.iter().any(|event| event.0.ends_with(kind));
        firsts().find(|first| has(first)).unwrap()
    };
    for (kind, change, told) in [
        ("option-added", json!({ "code": "x" }), "option"),
        ("option-added", json!({ "optionId": "chc_x" }), "option"),
        (
            "component.field-rule-added",
            json!({ "required": null }),
            "rule of a field",
        ),
        (
            "dimension-rule-added",
            json!({ "allowedOptionIds": ["chc_x"] }),
            "rule of a dimension",
        ),
    ] {
        let first = by(kind);
        let mut events = all_of(first);
        let at = events.iter().position(|event| event.0.ends_with(kind));
        events.truncate(at.unwrap() + 1);
        let last = events.last_mut().unwrap().1.as_object_mut().unwrap();
        last.extend(change.as_object().unwrap().clone());
        let refused = refusal(first, &events);
        let told = format!("has another {told} than it begins with");
        assert!(refused.ends_with(&told), "{refused}");
    }
}

#[test]
fn a_draft_keeps_an_option_of_somebody_else_and_gets_the_others_after_it() {
    let first = first("Dimension", |first| first.events.len() > 4);
    let all = all_of(first);
    let mut other = all[1].clone();
    other.1["optionId"] = "chc_other".into();
    other.1["code"] = "other".into();
    let more = then(first, &[all[0].clone(), other]);
    assert_eq!(more.len(), all.len() - 1);
    for ((kind, payload), at) in more.iter().zip(1..) {
        if kind.ends_with("option-added") {
            assert_eq!(payload["displayOrder"], at);
        }
    }
}

#[test]
fn a_dimension_is_told_once_how_a_want_is_satisfied() {
    let dimension = first("Dimension", |first| {
        first.said("optionMatching") == "or-better"
    });
    let mut old = all_of(dimension);
    let said = old[0].1.as_object_mut().unwrap();
    said.shift_remove("optionMatching");
    said["name"] = "Renamed".into();
    let more = then(dimension, &old);
    assert_eq!(more.len(), 1);
    assert_eq!(more[0].0, "catalog.dimension.revised");
    assert_eq!(more[0].1["optionMatching"], "or-better");
    assert_eq!(more[0].1["name"]["values"]["en"], "Renamed");
    let mut told = old.clone();
    told.extend(more);
    assert_eq!(then(dimension, &told), []);
    // Somebody's choice.
    old[0].1["optionMatching"] = "exact".into();
    assert_eq!(then(dimension, &old), []);
    // One whose Options have no order has no better one.
    let said = old[0].1.as_object_mut().unwrap();
    said.shift_remove("optionMatching");
    said["valueKind"] = "unordered".into();
    assert_eq!(then(dimension, &old), []);
}

#[test]
fn reference_data_gets_what_the_code_says_more_and_keeps_the_rest() {
    let kind = first("Reference Type", |first| {
        !items(first.said("attributeKeys")).is_empty()
    });
    let mut old = all_of(kind);
    old[0].1["attributeKeys"] = json!(["zz-own"]);
    old[0].1["description"]["values"]["en"] = "Own".into();
    let more = then(kind, &old);
    assert_eq!(more.len(), 1);
    assert_eq!(more[0].0, "catalog.reference-type.revised");
    assert_eq!(more[0].1["description"]["values"]["en"], "Own");
    let keys = items(&more[0].1["attributeKeys"]);
    assert_eq!(keys.len(), items(kind.said("attributeKeys")).len() + 1);
    // A draft is published after it.
    assert_eq!(then(kind, &old[..1]).len(), 2);

    let record = first("Reference Record", |first| !first.superseded.is_empty());
    let (name, was) = record.superseded.iter().next().unwrap();
    let is = &record.said("attributes")[name];
    let mut old = all_of(record);
    old[0].1["attributes"][name] = was.clone();
    old[0].1["attributes"]["own"] = "x".into();
    let more = then(record, &old);
    assert_eq!(more.len(), 1);
    assert_eq!(more[0].1["attributes"][name], *is);
    assert_eq!(more[0].1["attributes"]["own"], "x");
    // A value nobody wrote but an operator.
    old[0].1["attributes"][name] = "y".into();
    assert_eq!(then(record, &old), []);
    let said = old[0].1["attributes"].as_object_mut().unwrap();
    said.shift_remove(name);
    assert_eq!(then(record, &old)[0].1["attributes"][name], *is);
}

#[test]
fn a_blueprint_in_use_only_takes_a_field_that_becomes_optional() {
    let is_optional = |rule: &Value| rule["required"] == false;
    let fields = |first: &First| {
        first
            .events
            .iter()
            .position(|event| event.0.ends_with("fields-set"))
    };
    let blueprint = first("Blueprint", |first| {
        let rules = &first.events[fields(first).unwrap()].1["fieldRules"];
        items(rules).iter().any(is_optional)
    });
    let at = fields(blueprint).unwrap();
    let mut old = all_of(blueprint);
    let rules = old[at].1["fieldRules"].as_array_mut().unwrap();
    let optional = rules.iter().position(is_optional).unwrap();
    rules[optional]["required"] = true.into();
    assert_eq!(then(blueprint, &old), [all_of(blueprint)[at].clone()]);
    // What would ask more of its items stays as it is.
    let rules = old[at].1["fieldRules"].as_array_mut().unwrap();
    rules.pop();
    assert_eq!(then(blueprint, &old), []);
}

#[test]
fn another_name_is_proposed_again_only_for_another_reason() {
    let alias = first("Alias", |_| true);
    let proposed = all_of(alias);
    let revoked = (
        "catalog.alias.revoked",
        json!({ "reviewStatus": "revoked" }),
    );
    let mut events = vec![proposed[0].clone(), revoked];
    assert_eq!(then(alias, &events), []);
    events[0].1["evidence"] = json!({});
    let again = then(alias, &events);
    assert_eq!(again[0].1["reviewStatus"], "pending");
    events.pop();
    assert_eq!(then(alias, &events), []);
    events[0].1["aliasHash"] = "x".into();
    refusal(alias, &events);
}
