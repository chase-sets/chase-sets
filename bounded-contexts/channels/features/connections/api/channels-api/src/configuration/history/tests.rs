use super::*;

fn settings() -> Value {
    json!({
        "titlePrefix": "",
        "titleSuffix": " NM",
        "descriptionFooter": "",
        "categoryAllowlist": null,
        "excludedListingIds": ["lst_1"],
    })
}

fn with(name: &str, value: Value) -> Value {
    let mut settings = settings();
    settings[name] = value;
    settings
}

#[test]
fn settings_hold_what_the_typescript_ones_may() {
    let whole = Settings::of(&with("publishQuantityCap", json!(3.0))).unwrap();
    assert_eq!(whole.told()["publishQuantityCap"], 3);
    assert_eq!(whole.told()["lowStockWithholdUnits"], Value::Null);
    for (name, value) in [
        ("titlePrefix", json!("\u{1f409}".repeat(1_000))),
        ("descriptionFooter", json!("a".repeat(5_000))),
        ("categoryAllowlist", json!([])),
        ("categoryAllowlist", json!(["1", "2"])),
        ("publishQuantityCap", json!(1_000)),
        ("lowStockWithholdUnits", json!(null)),
        ("priceIncreasePercent", json!(100)),
        ("minimumPriceAmountMinor", json!(1)),
        ("minimumPriceAmountMinor", json!(100_000_000)),
        ("unmatchedCondition", json!("state")),
        ("unmatchedCondition", json!("near-mint")),
        ("unmatchedCondition", json!("skip")),
    ] {
        assert!(Settings::of(&with(name, value)).is_some(), "{name}");
    }
    let many: Vec<String> = (0..1_001).map(|n| n.to_string()).collect();
    for (name, value) in [
        ("titlePrefix", json!("a".repeat(1_001))),
        ("titleSuffix", json!(null)),
        ("descriptionFooter", json!("a".repeat(5_001))),
        ("categoryAllowlist", json!("1")),
        ("categoryAllowlist", json!(["1", "1"])),
        ("excludedListingIds", json!(null)),
        ("excludedListingIds", json!([""])),
        ("excludedListingIds", json!([1])),
        ("excludedListingIds", json!(["a".repeat(129)])),
        ("excludedListingIds", json!(many)),
        ("publishQuantityCap", json!(0)),
        ("publishQuantityCap", json!(1.5)),
        ("publishQuantityCap", json!("3")),
        ("lowStockWithholdUnits", json!(1_001)),
        ("priceIncreasePercent", json!(101)),
        ("minimumPriceAmountMinor", json!(0)),
        ("minimumPriceAmountMinor", json!(1.5)),
        ("minimumPriceAmountMinor", json!("1")),
        ("minimumPriceAmountMinor", json!(100_000_001)),
        ("unmatchedCondition", json!("")),
        ("unmatchedCondition", json!("lp")),
        ("unmatchedCondition", json!(1)),
        ("more", json!(1)),
    ] {
        assert!(Settings::of(&with(name, value)).is_none(), "{name}");
    }
    let mut less = settings();
    less.as_object_mut().unwrap().remove("titleSuffix");
    assert!(Settings::of(&less).is_none());
}

#[test]
fn a_rule_is_told_only_while_it_is_set_and_no_request_sets_it() {
    for (name, on) in [
        ("minimumPriceAmountMinor", json!(75)),
        ("unmatchedCondition", json!("skip")),
    ] {
        let without = Settings::of(&settings()).unwrap();
        assert!(without.told().get(name).is_none(), "{name}");
        let off = Settings::of(&with(name, Value::Null)).unwrap();
        assert_eq!(off, without, "{name}");
        let set = Settings::of(&with(name, on.clone())).unwrap();
        assert_eq!(set.told()[name], on, "{name}");
        assert_ne!(set, without, "{name}");
        for asked in [on, Value::Null] {
            assert!(Settings::asked(&with(name, asked)).is_none(), "{name}");
        }
    }
    assert!(Settings::asked(&settings()).is_some());
    assert!(Settings::asked(&json!("text")).is_none());
}

#[test]
fn a_message_says_once_where_the_link_goes() {
    let of = |template: String| Message::of(&json!({ "enabled": true, "template": template }));
    let link = "{trackingLink}";
    for good in [
        link.to_owned(),
        format!(" Sent: {link} "),
        format!("{}{link}", "\u{1f409}".repeat(193)),
    ] {
        assert!(of(good.clone()).is_some(), "{good}");
    }
    for bad in [
        String::new(),
        "Sent".into(),
        format!("{link}{link}"),
        format!("{{{link}"),
        format!("{link} }}"),
        format!("<b>{link}"),
        format!("{}{link}", "\u{1f409}".repeat(194)),
    ] {
        assert!(of(bad.clone()).is_none(), "{bad}");
    }
    let trimmed = of(format!(" {link} ")).unwrap().trimmed();
    assert_eq!(trimmed.template, link);
    assert!(Message::of(&json!({ "enabled": 1, "template": link })).is_none());
    assert!(Message::of(&json!({ "enabled": true })).is_none());
}

fn candidate(key: &str) -> Value {
    json!({
        "dimension": "category",
        "sourceKey": key,
        "proposedTargetKey": null,
        "confidenceTier": "low",
        "evidence": { "listingId": "lst_1", "derivedFrom": "title" },
    })
}

fn found(candidates: Value) -> Value {
    json!({ "connectionId": "chn_1", "provenance": "export-discovered", "candidates": candidates })
}

fn decided(status: &str, target: Value) -> Value {
    json!({
        "connectionId": "chn_1",
        "dimension": "category",
        "sourceKey": "a",
        "targetKey": target,
        "confidenceTier": "manual",
        "reviewStatus": status,
        "evidence": { "listingId": "lst_1", "derivedFrom": "title" },
    })
}

#[test]
fn the_last_word_on_a_mapping_stands() {
    let which = ("category".to_owned(), "a".to_owned());
    let found = found(json!([candidate("a"), candidate("b")]));
    let accepted = decided("accepted", json!("3"));
    let told = |events: &[(&str, &Value)]| {
        let kept = Configuration::of(events.iter().copied()).unwrap();
        (kept.mappings.len(), kept.mappings[&which].status.clone())
    };
    let once = [(CANDIDATES_FOUND, &found)];
    assert_eq!(told(&once), (2, "proposed".into()));
    let both = [(CANDIDATES_FOUND, &found), (MAPPING_DECIDED, &accepted)];
    assert_eq!(told(&both), (2, "accepted".into()));
    let again = [(MAPPING_DECIDED, &accepted), (CANDIDATES_FOUND, &found)];
    assert_eq!(told(&again), (2, "proposed".into()));
}

#[test]
fn what_no_such_event_says_is_refused() {
    let good = json!({ "connectionId": "chn_1", "settings": settings() });
    assert!(Configuration::of([(SETTINGS_SAID, &good)]).is_some());
    let mut evidence = candidate("a");
    evidence["evidence"]["more"] = json!(1);
    let nobodys = json!({ "connectionId": "", "settings": settings() });
    let renamed = "channels.channel-publication-configuration.renamed";
    for (kind, said) in [
        (renamed, good.clone()),
        (MESSAGE_SAID, good),
        (SETTINGS_SAID, nobodys),
        (
            CANDIDATES_FOUND,
            found(json!([candidate("a"), candidate("a")])),
        ),
        (CANDIDATES_FOUND, found(json!([evidence]))),
        (CANDIDATES_FOUND, found(json!({}))),
        (MAPPING_DECIDED, decided("accepted", json!(null))),
        (MAPPING_DECIDED, decided("undecided", json!("3"))),
        (MAPPING_DECIDED, json!(null)),
    ] {
        assert_eq!(Configuration::of([(kind, &said)]), None, "{kind} {said}");
    }
}
