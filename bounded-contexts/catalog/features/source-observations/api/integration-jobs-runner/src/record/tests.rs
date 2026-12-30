use super::*;

const SEEN: &str = "2026-01-02T00:00:00.000Z";

fn contract() -> Contract {
    let is = |value: &str| json!({ "selector": { "kind": "constant", "value": value }, "redaction": "none" });
    let contract = json!({
        "providerKey": " Made ", "profileKey": " Cards ", "profileVersion": " 1 ",
        "sourceObservation": {
            "observationId": is("o1"), "externalKey": is("k"), "sourceUrl": is("u"),
            "sourceUpdatedAt": is("t"), "sourcePayload": is("p"),
        },
        "normalizedObservation": {
            "outputKind": "provider-product", "languageCode": is("en"), "fields": {}, "hashMaterial": [],
        },
    });
    Contract::read(&contract).unwrap()
}

fn card() -> Observation {
    Observation {
        id: "o1".into(),
        external: "k".into(),
        url: " https://made.test/1 ".into(),
        language: "en".into(),
        hash: "h1".into(),
        updated_at: None,
        normalized: json!({ "kind": "provider-product", "name": "A" }),
        payload: json!({ "b": 1, "a": 2 }),
    }
}

fn after(events: &[(&str, Value)]) -> State {
    let mut state = State::default();
    for (kind, event) in events {
        state
            .follow(&format!("catalog.source-observation.{kind}"), event)
            .unwrap();
    }
    state
}

fn record(state: &State, of: &Observation) -> Result<Vec<Event>, String> {
    state.recorded(&contract(), of, Some("run"), SEEN)
}

/// The event that records a card the first time.
fn first(of: &Observation) -> Value {
    record(&State::default(), of).unwrap().remove(0).1
}

#[test]
fn a_new_record_is_told_in_the_order_of_the_incumbent() {
    let made = record(&State::default(), &card()).unwrap();
    let fingerprint = contract().fingerprint;
    let [(kind, event)] = made.as_slice() else {
        panic!("one event")
    };
    assert_eq!(*kind, "catalog.source-observation.recorded");
    assert_eq!(
        js::stringify(event),
        format!(
            r#"{{"observationId":"o1","syncRunId":"run","providerKey":"made","externalKey":"k","sourceUrl":"https://made.test/1","languageCode":"en","sourceRecordHash":"h1","sourceUpdatedAt":null,"observedAt":"{SEEN}","sourceProfileKey":"cards","sourceProfileVersion":"1","sourceMappingFingerprint":"{fingerprint}","normalized":{{"kind":"provider-product","name":"A"}},"sourcePayload":{{"b":1,"a":2}}}}"#
        )
    );
}

#[test]
fn the_same_revision_is_a_refresh_that_says_what_became_of_it() {
    let promoted = json!({
        "catalogItemId": "item", "promotedAt": "then", "promotionProfileKey": "Cards",
        "promotionProfileVersion": "3", "promotionPlanFingerprint": "p",
    });
    let state = after(&[("recorded", first(&card())), ("promoted", promoted)]);
    let made = record(&state, &card()).unwrap().remove(0);
    assert_eq!(made.0, "catalog.source-observation.refreshed");
    let told = js::stringify(&made.1);
    let kept = r#""sourcePayload":{"b":1,"a":2},"status":"promoted","statusReason":null,"promotedCatalogItemId":"item","promotedReferenceRecordId":null,"promotedAt":"then","promotionProfileKey":"cards","promotionProfileVersion":"3","promotionPlanFingerprint":"p"}"#;
    assert!(told.ends_with(kept), "{told}");
    // A refresh leaves the state as it was, but for the run and the time.
    let mut again = state.clone();
    again.follow(made.0, &made.1).unwrap();
    assert_eq!(again, state);

    let other = Observation {
        hash: "h2".into(),
        ..card()
    };
    assert_eq!(
        record(&state, &other).unwrap()[0].0,
        "catalog.source-observation.changed"
    );
}

#[test]
fn a_rejected_record_takes_its_own_revision_and_no_other() {
    let rejected = json!({ "reason": "no" });
    let state = after(&[("recorded", first(&card())), ("rejected", rejected)]);
    let made = record(&state, &card()).unwrap().remove(0).1;
    assert_eq!(
        (&made["status"], &made["statusReason"]),
        (&"rejected".into(), &"no".into())
    );
    for other in [
        Observation {
            hash: "h2".into(),
            ..card()
        },
        Observation {
            updated_at: Some("2020".into()),
            ..card()
        },
    ] {
        let words = "Only observed, changed, or promoted source observations can be refreshed.";
        assert_eq!(record(&state, &other), Err(words.into()));
    }
}

#[test]
fn facts_that_were_mapped_another_way_are_not_the_same() {
    let state = after(&[("recorded", first(&card()))]);
    assert!(state.is_same(&contract(), &card()));
    let mapped = Observation {
        normalized: json!({ "name": "B" }),
        ..card()
    };
    assert!(!state.is_same(&contract(), &mapped));
    assert!(!State::default().is_same(&contract(), &card()));
}

#[test]
fn a_record_belongs_to_the_import_that_made_it_whatever_it_says_now() {
    let state = after(&[("recorded", first(&card()))]);
    let other = Observation {
        hash: "h2".into(),
        ..card()
    };
    // One set told the same card twice with other facts: neither is new to the next pass.
    assert!(!state.is_same(&contract(), &other));
    assert!(state.is_of(&contract(), Some("run"), "2027-01-01T00:00:00.000Z"));
    assert!(!state.is_of(&contract(), Some("another"), SEEN));
    assert!(!state.is_of(&contract(), None, SEEN));
    assert!(!State::default().is_of(&contract(), Some("run"), SEEN));
    assert!(!State::default().is_of(&contract(), None, SEEN));

    // Without a sync run it is the job's own if it was recorded since the job began.
    let made = State::default().recorded(&contract(), &card(), None, SEEN);
    let alone = after(&[("recorded", made.unwrap().remove(0).1)]);
    assert!(alone.is_of(&contract(), None, SEEN));
    assert!(!alone.is_of(&contract(), None, "2026-01-02T00:00:00.001Z"));
    assert!(!alone.is_of(&contract(), Some("run"), SEEN));

    // Made with another version of the profile, it is recorded anew.
    let mut other = contract();
    other.version = "another".into();
    assert!(!state.is_of(&other, Some("run"), SEEN));
}

#[test]
fn a_long_record_is_a_header_and_parts() {
    let of = |facts: usize, payload: usize| Observation {
        normalized: json!({ "long": "\u{e9}".repeat(facts / 2) }),
        payload: json!("p".repeat(payload)),
        ..card()
    };
    let told = |of: &Observation| {
        let made = record(&State::default(), of).unwrap();
        let kinds = made.iter().map(|(kind, _)| *kind);
        (kinds.collect::<Vec<_>>().join(" "), made)
    };
    assert_eq!(told(&of(0, 48_000)).0, RECORDED);
    let (kinds, made) = told(&of(0, 50_000));
    assert_eq!(
        kinds,
        format!("{RECORDED} {PAYLOAD_PART} {PAYLOAD_PART} {PAYLOAD_PART}")
    );
    assert_eq!(
        (
            &made[0].1["sourcePayloadChunkCount"],
            made[0].1.get("sourcePayload")
        ),
        (&3.into(), None)
    );
    assert_eq!(made[3].1["chunkIndex"], 2);

    let long = of(50_000, 10);
    let (kinds, mut made) = told(&long);
    assert_eq!(
        kinds,
        format!("{RECORDED} {FACTS_PART} {FACTS_PART} {FACTS_PART} {PAYLOAD_PART}")
    );
    // What the provider sent need not be read to know that all of it is there.
    made[4].1["encodedPayload"] = Value::Null;
    let mut state = State::default();
    for (kind, event) in &made {
        state.follow(kind, event).unwrap();
    }
    assert!(state.is_same(&contract(), &long));

    let mut swapped = State::default();
    swapped.follow(made[0].0, &made[0].1).unwrap();
    let words = "Source Observation normalized evidence chunks must replay in order.";
    assert_eq!(swapped.follow(made[2].0, &made[2].1), Err(words.into()));

    let wide = Observation {
        external: "k".repeat(50_000),
        ..card()
    };
    let words = "Source Observation normalized facts exceed the bounded event target.";
    assert_eq!(record(&State::default(), &wide), Err(words.into()));
}

#[test]
fn a_record_that_cannot_be_stored_or_named_is_refused() {
    let nul = Observation {
        payload: json!({ "a": ["\0"] }),
        ..card()
    };
    let words = "Source Observation facts hold a character that cannot be stored.";
    assert_eq!(record(&State::default(), &nul), Err(words.into()));

    let refused = |change: fn(&mut Contract), run| {
        let mut contract = contract();
        change(&mut contract);
        State::default()
            .recorded(&contract, &card(), run, SEEN)
            .unwrap_err()
    };
    assert_eq!(
        refused(|_| {}, Some("Legacy")),
        "Catalog sync run ID cannot use the retired legacy marker."
    );
    assert_eq!(
        refused(|of| of.version = " ".into(), None),
        "Source observations require a source profile version."
    );
    assert_eq!(
        refused(|of| of.profile = "legacy".into(), None),
        "Source observation source profile key cannot use the retired legacy marker."
    );
    let unknown = State::default().follow("catalog.source-observation.moved", &json!({}));
    assert!(unknown.is_err());
}
