use super::*;
use crate::promotion::{
    By, Entry,
    binding::Execution,
    discovery::{Reads, discover, shared},
    item::{
        self, Written,
        tests::{commands, entries},
    },
    session::{Plan, Session, Write},
    source,
    tests::{done, located},
};
use serde_json::json;
use std::collections::BTreeMap;

/// The streams of a store.
#[derive(Default, Clone)]
struct Store(BTreeMap<String, Vec<Entry>>);

impl Reads for Store {
    type Error = Refusal;

    async fn stream(&mut self, stream: &str) -> Result<Vec<Entry>, Refusal> {
        Ok(self.0.get(stream).cloned().unwrap_or_default())
    }

    async fn locate(&mut self, key: &Key) -> Result<Vec<String>, Refusal> {
        located(&self.0, key)
    }
}

impl Store {
    fn add(&mut self, stream: String, entries: impl IntoIterator<Item = Entry>) {
        self.0.entry(stream).or_default().extend(entries);
    }

    /// What a provider says of a card: its number and what it calls the card.
    fn record(&mut self, id: &str, number: &str, card: &str) {
        let stream = format!("{}{id}", source::STREAM);
        let kind = match self.0.contains_key(&stream) {
            true => "changed",
            false => "recorded",
        };
        let payload = json!({
            "observationId": id, "providerKey": "P", "externalKey": id, "languageCode": "en",
            "sourceRecordHash": "h", "observedAt": "t", "sourceProfileKey": "k",
            "sourceProfileVersion": "1", "sourceMappingFingerprint": "m", "sourcePayload": {},
            "normalized": {
                "kind": "card", "languageCode": "en", "cardNumber": number,
                "externalCatalogItemReferences": [{ "providerKey": "P", "externalKey": card }],
            },
        });
        let kind = format!("catalog.source-observation.{kind}");
        self.add(stream, [entry(kind, payload)]);
    }

    fn item(&mut self, id: &str, commands: &[Value]) {
        let written = Item::default().decide_all(commands).unwrap();
        self.add(format!("{}{id}", item::STREAM), entries(written));
    }

    fn store(&mut self, writes: &[Write]) {
        for write in writes {
            assert_eq!(
                self.0.get(&write.stream).map_or(0, Vec::len),
                write.expected
            );
            let events = write.events.iter().cloned();
            let events = events.map(Written::stored);
            self.add(write.stream.clone(), events);
        }
    }
}

fn entry(kind: String, payload: Value) -> Entry {
    Entry {
        kind,
        payload,
        by: None,
        at: None,
    }
}

/// A candidate of the records with these ids, for a card a provider has this id for.
fn snapshot(members: &[&str], card: &str) -> Value {
    let members = members.iter().map(|id| json!({ "observationId": id }));
    json!({
        "identity": { "languageCode": "en" },
        "membership": Value::from_iter(members),
        "proposedExternalCatalogItemReferences": [{ "providerKey": "p", "externalKey": card }],
        "proposedExternalProductReferences": [],
    })
}

fn wanted(snapshot: &Value) -> Wanted<'_> {
    Wanted {
        candidate: "c",
        snapshot,
        bound: None,
        reuse: &[],
        blueprint: "bpr_1",
    }
}

fn found(store: &Store, wanted: Wanted<'_>) -> Result<Evidence, Refusal> {
    let keys = wanted.keys().unwrap();
    done(discover(&mut store.clone(), keys, &wanted.targets()))
}

fn selected(store: &Store, wanted: Wanted<'_>) -> Result<String, String> {
    let evidence = found(store, wanted).map_err(|refusal| refusal.words)?;
    done(wanted.select(&mut store.clone(), &evidence)).map_err(|refusal| refusal.words)
}

fn held(store: &Store, wanted: Wanted<'_>) -> Session {
    let evidence = found(store, wanted).unwrap();
    let target = done(wanted.select(&mut store.clone(), &evidence)).unwrap();
    Session::open(evidence, target, "op".into()).unwrap()
}

fn own() -> String {
    keys::candidate_target("c")
}

#[test]
fn a_new_card_becomes_an_item_of_its_own() {
    let mut store = Store::default();
    store.record("o", "1", "Card-1");
    let snapshot = snapshot(&["o"], "card-1");
    assert_eq!(selected(&store, wanted(&snapshot)), Ok(own()));
    let session = held(&store, wanted(&snapshot));
    assert_eq!(session.target, own());
    // The record, what its provider calls it, and the card.
    assert_eq!(session.evidence.keys.len(), 3);
    let bindings = |store: &Store| {
        let streams = store
            .0
            .iter()
            .filter(|(of, _)| of.starts_with(keys::STREAM));
        let streams = streams.filter(|(_, history)| !history.is_empty());
        streams
            .map(|(_, history)| history.len())
            .collect::<Vec<_>>()
    };
    assert_eq!(bindings(&store), Vec::<usize>::new());
    store.store(&session.append(Vec::new()).unwrap());
    assert_eq!(bindings(&store), [1, 1, 1]);
    // Once more it is the same target, and its keys are bound already.
    let session = held(&store, wanted(&snapshot));
    assert_eq!(session.target, own());
    store.store(&session.append(Vec::new()).unwrap());
    assert_eq!(bindings(&store), [1, 1, 1]);
    // A binding that leads nowhere yet is another candidate's.
    let other = Wanted {
        candidate: "d",
        ..wanted(&snapshot)
    };
    let evidence = found(&store, other).unwrap();
    let target = done(other.select(&mut store, &evidence)).unwrap();
    let refused = Session::open(evidence, target, "op".into()).unwrap_err();
    assert_eq!(refused.words, "promotion-target-bound-elsewhere");
}

#[test]
fn a_card_that_is_an_item_already_is_joined() {
    let mut store = Store::default();
    store.record("o", "1", "card-1");
    store.item("cat_1", &commands("cat_1"));
    let snapshot = snapshot(&["o"], "card-1");
    assert_eq!(selected(&store, wanted(&snapshot)), Ok("cat_1".into()));
    let other = Wanted {
        blueprint: "bpr_2",
        ..wanted(&snapshot)
    };
    assert_eq!(
        selected(&store, other).unwrap_err(),
        "promotion-plan-blocked:incompatible-target: cat_1 (language en, blueprint bpr_1, draft) cannot take this candidate (language en, blueprint bpr_2); it holds p:card-1"
    );
    for id in ["bpr_1", "bpr_2"] {
        store.add(
            format!("catalog.blueprint-{id}"),
            [
                entry(
                    "catalog.blueprint.created".into(),
                    json!({"blueprintId":id}),
                ),
                entry(
                    "catalog.blueprint.dimensions-set".into(),
                    json!({"dimensionRules":[{"dimensionId":"form","allowedOptionIds":[id]}]}),
                ),
            ],
        );
    }
    assert_eq!(selected(&store, other), Ok("cat_1".into()));
    store.add(
        "catalog.blueprint-bpr_2".into(),
        [entry(
            "catalog.blueprint.fields-set".into(),
            json!({"fieldRules":[{"fieldId":"other"}]}),
        )],
    );
    assert!(selected(&store, other).is_err());
    store.item("cat_2", &commands("cat_2"));
    assert_eq!(
        selected(&store, wanted(&snapshot)).unwrap_err(),
        "promotion-plan-blocked:ambiguous-target: cat_1, cat_2"
    );
    let bound = Wanted {
        bound: Some("cat_1"),
        ..wanted(&snapshot)
    };
    assert_eq!(
        selected(&store, bound).unwrap_err(),
        "promotion-application-bound-elsewhere: cat_2"
    );
    store.add(
        format!("{}cat_2", item::STREAM),
        [entry("catalog.catalog-item.archived".into(), json!({}))],
    );
    let mut only = store.clone();
    only.0.remove(&format!("{}cat_1", item::STREAM));
    assert_eq!(
        selected(&only, wanted(&snapshot)).unwrap_err(),
        "promotion-plan-blocked:inactive-target: cat_2"
    );
}

#[test]
fn an_id_that_two_cards_have_identifies_neither() {
    let mut store = Store::default();
    store.record("o", "1", "card-1");
    store.record("other", "2", "card-1");
    store.item("cat_1", &commands("cat_1"));
    let snapshot = snapshot(&["o"], "card-1");
    let evidence = found(&store, wanted(&snapshot)).unwrap();
    assert_eq!(evidence.keys.len(), 2);
    let (_, shared_one) = evidence.shared.first().unwrap();
    assert!(shared_one.current && shared_one.holders.contains("cat_1"));
    assert_eq!(selected(&store, wanted(&snapshot)), Ok(own()));
    let pair = Pair {
        provider: "p".into(),
        external: "CARD-1".into(),
    };
    let ids = done(shared(&mut store.clone(), [pair.clone()])).unwrap();
    assert!(ids.contains(&Key::Item(pair.clone()).identity().unwrap()));

    // The provider gave the other card another id since.
    store.record("other", "2", "card-2");
    let evidence = found(&store, wanted(&snapshot)).unwrap();
    assert!(!evidence.shared.first().unwrap().1.current);
    assert_eq!(
        selected(&store, wanted(&snapshot)).unwrap_err(),
        format!("promotion-plan-blocked:ambiguous-target: cat_1, {}", own())
    );
}

#[test]
fn an_item_that_is_only_begun_is_no_target() {
    let mut store = Store::default();
    store.record("o", "1", "card-1");
    let begun = keys::source_target("o");
    store.item(&begun, &commands(&begun)[..2]);
    let snapshot = snapshot(&["o"], "card-1");
    let told = format!("promotion-application-partial-target: {begun}");
    assert_eq!(selected(&store, wanted(&snapshot)), Err(told));
}

/// What the plan of a new card does.
fn plan<'a>(id: &'a str, commands: &'a [Value], fingerprint: &'a str) -> Plan<'a> {
    Plan {
        item: id,
        mode: "create",
        commands,
        fingerprint,
    }
}

#[test]
fn a_plan_goes_on_after_what_it_wrote() {
    let mut store = Store::default();
    store.record("o", "1", "card-1");
    let snapshot = snapshot(&["o"], "card-1");
    let (id, hash) = (own(), "a".repeat(64));
    let all = commands(&id);
    let stream = format!("{}{id}", item::STREAM);
    let mut session = held(&store, wanted(&snapshot));
    assert_eq!(
        session.command(&all[0], &[]).unwrap_err().words,
        "promotion-target-plan-not-bound"
    );
    let (completed, writes) = session.prepare(plan(&id, &all, &hash), &[]).unwrap();
    assert_eq!((completed, writes.len()), (0, 3));
    let writes = session.fenced(writes).unwrap();
    store.store(&writes);
    session.stored(&writes);
    for command in &all[..3] {
        let history = store.0.get(&stream).cloned().unwrap_or_default();
        let writes = session.command(command, &history).unwrap();
        let writes = session.fenced(writes).unwrap();
        store.store(&writes);
        session.stored(&writes);
    }

    // Another process takes it from there, as the candidate's plan names the Item.
    let bound = Wanted {
        bound: Some(&id),
        ..wanted(&snapshot)
    };
    let mut session = held(&store, bound);
    let history = store.0[&stream].clone();
    let (completed, writes) = session.prepare(plan(&id, &all, &hash), &history).unwrap();
    assert_eq!(completed, 3);
    let execution = writes[0].events[0].payload["execution"].clone();
    assert_eq!(execution["batches"].as_array().unwrap().len(), all.len());
    let other = "b".repeat(64);
    let mut session = held(&store, bound);
    let refused = session.prepare(plan(&id, &all, &other), &history);
    assert_eq!(
        refused.unwrap_err().words,
        "promotion-target-resume-conflict"
    );
    let mut foreign = history.clone();
    foreign.push(history[2].clone());
    let mut session = held(&store, bound);
    let refused = session.prepare(plan(&id, &all, &hash), &foreign);
    assert_eq!(
        refused.unwrap_err().words,
        "promotion-target-resume-conflict"
    );
    // Until it is whole, nothing else joins it.
    assert_eq!(
        selected(&store, wanted(&snapshot)).unwrap_err(),
        format!("promotion-application-partial-target: {id}")
    );
}

#[test]
fn only_a_plan_that_nothing_keeps_is_bound_with_the_keys_of_a_new_item() {
    let mut store = Store::default();
    store.record("o", "1", "card-1");
    let snapshot = snapshot(&["o"], "card-1");
    let (id, hash) = (own(), "a".repeat(64));
    let all = commands(&id);
    let bindings = |writes: &[Write]| -> Vec<Value> {
        let writes = writes.iter();
        let of_keys = writes.filter(|write| write.stream.starts_with(keys::STREAM));
        let events = of_keys.flat_map(|write| &write.events);
        events.map(|event| event.payload.clone()).collect()
    };
    // Its keys were bound without a plan, as a correction of an Item binds them.
    let without = held(&store, wanted(&snapshot)).append(Vec::new()).unwrap();
    assert!(
        bindings(&without)
            .iter()
            .all(|of| of.get("execution").is_none())
    );
    // A candidate keeps the plan that makes the Item, so the keys it binds do not say it again.
    let kept = Write {
        stream: "catalog.merge-candidate-c".into(),
        expected: 3,
        events: Vec::new(),
    };
    let mut session = held(&store, wanted(&snapshot));
    let writes = session
        .apply(plan(&id, &all, &hash), Some(kept.clone()))
        .unwrap();
    let bound = bindings(&writes);
    assert!(bound.len() == 3 && bound.iter().all(|of| of.get("execution").is_none()));
    assert!(writes.contains(&kept));

    store.store(&without);
    let mut session = held(&store, wanted(&snapshot));
    let writes = session.apply(plan(&id, &all, &hash), None).unwrap();
    let bound = bindings(&writes);
    assert_eq!(bound.len(), 3);
    for of in &bound {
        assert_eq!(
            (&of["generation"], &of["execution"]["planFingerprint"]),
            (&json!(2), &json!(hash))
        );
    }
    store.store(&writes);
    assert!(
        store.0[&format!("{}{id}", item::STREAM)]
            .iter()
            .all(|entry| entry.by.is_none())
    );

    // A new record of the same card brings a key of its own, and a refresh binds only that.
    store.record("o2", "1", "card-1");
    let both = self::snapshot(&["o", "o2"], "card-1");
    let mut session = held(&store, wanted(&both));
    let another = "b".repeat(64);
    let refresh = Plan {
        mode: "refresh",
        ..plan(&id, &all[2..3], &another)
    };
    let writes = session.apply(refresh, None).unwrap();
    let bound = bindings(&writes);
    assert!(!bound.is_empty() && bound.len() < session.evidence.keys.len());
    assert!(
        bound
            .iter()
            .all(|of| of["generation"] == 1 && of.get("execution").is_none())
    );
}

/// Who wrote each event that this Item gets, and its kind.
fn written(writes: &[Write], id: &str) -> Vec<(String, Option<By>)> {
    let stream = format!("{}{id}", item::STREAM);
    let own = writes.iter().find(|write| write.stream == stream).unwrap();
    let told = own.events.iter();
    told.map(|event| {
        (
            event.kind.rsplit('.').next().unwrap().to_owned(),
            event.by.clone(),
        )
    })
    .collect()
}

#[test]
fn an_observation_repeats_only_what_somebody_else_said_last() {
    let mut store = Store::default();
    store.record("o", "1", "card-1");
    let snapshot = snapshot(&["o"], "card-1");
    let (id, hash) = (own(), "a".repeat(64));
    let all = commands(&id);
    let own = || By::Observation("o".into());
    let mut session = held(&store, wanted(&snapshot)).of("o");
    let writes = session.apply(plan(&id, &all, &hash), None).unwrap();
    assert!(
        written(&writes, &id)
            .iter()
            .all(|(_, by)| *by == Some(own()))
    );
    store.store(&writes);

    let hash = "b".repeat(64);
    let asked = |store: &Store, commands: &[Value], observation: &str| {
        let mut session = held(store, wanted(&snapshot)).of(observation);
        let plan = Plan {
            mode: "refresh",
            ..plan(&id, commands, &hash)
        };
        written(&session.apply(plan, None).unwrap(), &id)
    };
    let again = [&all[2..3], &all[4..6]].concat();
    assert_eq!(asked(&store, &again, "o"), []);
    // Another observation did not say any of it yet.
    let kinds = |told: Vec<(String, Option<By>)>| -> Vec<String> {
        told.into_iter().map(|(kind, _)| kind).collect()
    };
    let whole = [
        "field-value-set",
        "image-urls-set",
        "product-asset-sets-set",
    ];
    assert_eq!(kinds(asked(&store, &again, "other")), whole);
    // A picture is written with its address and its sizes, whichever of them changes.
    let mut resized = again.clone();
    resized[2]["productAssetSets"] = json!([{ "a": 2 }]);
    assert_eq!(kinds(asked(&store, &resized, "o")), whole[1..]);
    // The texts an Item is made with are those a revision replaces.
    let mut revised = all[0].clone();
    revised["type"] = "ReviseCatalogItemMetadata".into();
    assert_eq!(asked(&store, &[revised.clone()], "o"), []);
    assert_eq!(
        kinds(asked(&store, &[revised], "other")),
        ["metadata-revised"]
    );
    // An operator, a candidate or a correction says the same: so does the observation, once more.
    let same = json!({ "fieldId": "fld_1", "value": "Rare" });
    store.add(
        format!("{}{id}", item::STREAM),
        [entry(item::FIELD_SET.into(), same)],
    );
    assert_eq!(
        asked(&store, &again, "o"),
        [("field-value-set".to_owned(), Some(own()))]
    );
}

#[test]
fn a_version_that_moved_and_a_stream_that_was_not_read_are_refused() {
    let mut store = Store::default();
    store.record("o", "1", "card-1");
    let snapshot = snapshot(&["o"], "card-1");
    let mut session = held(&store, wanted(&snapshot));
    let record = format!("{}o", source::STREAM);
    session.guard(&record, 1).unwrap();
    assert_eq!(
        session.guard(&record, 2).unwrap_err().words,
        "promotion-target-material-version-changed"
    );
    assert_eq!(
        session.guard("catalog.blueprint-1", 1).unwrap_err().words,
        "promotion-target-outside-material-set:catalog.blueprint-1"
    );
    session.guard("catalog.reference-record-r", 4).unwrap();
    let fenced = session.fenced(Vec::new()).unwrap();
    assert!(fenced.is_sorted_by_key(|write| write.stream.clone()));
    assert!(fenced.iter().any(|write| write.expected == 4));
    let unread = Write {
        stream: record,
        expected: 2,
        events: Vec::new(),
    };
    assert_eq!(
        session.fenced(vec![unread]).unwrap_err().words,
        "promotion-target-unfenced-write"
    );
    let execution = Execution::new(&"a".repeat(64), 0, Vec::new());
    assert!(execution.is_complete(&[]));
}
