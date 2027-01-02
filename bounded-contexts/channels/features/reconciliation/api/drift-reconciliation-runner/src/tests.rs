use crate::{
    Invalid,
    age::{self, Snapshot},
    generation::{self, Changes, Generation, Keeper, Kind, Member, Resolution, Settlement, retain},
    history::{self, Counts, Decided, Ending, Event, Run, State},
    material::{
        Change, Class, Evidence, Expected, InPlace, Material, Observed, Row, dropped, settled,
    },
    policy::{KillSwitch, Policy},
};
use chase_sets_channels_live_export_snapshot_runner::links::external;
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};
use std::collections::HashMap;

/// The generator the incumbent's own functions were run with.
struct Draw(u64);

impl Draw {
    fn below(&mut self, most: u64) -> usize {
        self.0 = (self.0 * 1_103_515_245 + 12_345) % 2_147_483_648;
        ((self.0 >> 8) % most) as usize
    }

    fn pick<T: Clone>(&mut self, of: &[T]) -> T {
        of[self.below(of.len() as u64)].clone()
    }

    fn filter<T: Clone>(&mut self, of: &[T], most: u64, least: usize) -> Vec<T> {
        let mut kept = Vec::new();
        for item in of {
            if self.below(most) < least {
                kept.push(item.clone());
            }
        }
        kept
    }
}

fn ms(text: &str) -> i64 {
    match time::parse(text) {
        time::Parsed::Ms(at) => at,
        _ => panic!("{text}"),
    }
}

const IDENTITIES: [&str; 11] = [
    "listing:b",
    "finding:snapshot-age",
    "listing:B",
    "listing:a_1",
    "listing:a-1",
    "listing:10",
    "listing:9",
    "source:state",
    "finding:state-1",
    "listing:Ab",
    "source:sales",
];

fn members(draw: &mut Draw, most: usize) -> Vec<Member> {
    let digests = [None, Some(sha256("0")), Some(sha256("1"))];
    let kinds = [
        Kind::ForeignEdit,
        Kind::ForeignEdit,
        Kind::Structural,
        Kind::Repairable,
        Kind::SourceUnavailable,
    ];
    let settlements = [
        Settlement::Open,
        Settlement::Accepted,
        Settlement::Recovered,
    ];
    let named = draw.filter(&IDENTITIES[..most], 3, 1);
    let member = |identity: &str| Member {
        identity: identity.to_owned(),
        kind: draw.pick(&kinds),
        expected_fingerprint: draw.pick(&digests),
        observed_fingerprint: draw.pick(&digests),
        settlement: draw.pick(&settlements),
        decision_revision: draw.below(3) as i64,
        recovery_requested: draw.below(4) == 0,
    };
    named.into_iter().map(member).collect()
}

/// What a run keeps of random differences, and which it keeps at once.
fn retained(draw: &mut Draw) -> String {
    let mut lines = Vec::new();
    for _ in 0..4_000 {
        let before = (draw.below(6) != 0).then(|| Generation {
            generation: 1 + draw.below(5) as i64,
            fingerprint: "f".repeat(64),
            members: members(draw, 11),
            resolution: draw.pick(&[
                None,
                None,
                Some(Resolution::HandledOnChannel),
                Some(Resolution::RecoveredAutomatically),
            ]),
        });
        let same = before.as_ref().filter(|_| draw.below(2) == 0);
        let observed: Vec<Member> = match same {
            None => members(draw, 10),
            Some(before) => {
                let listed = before
                    .members
                    .iter()
                    .filter(|m| m.identity != "source:sales");
                let again = |member: &Member| Member {
                    settlement: draw.pick(&[
                        Settlement::Accepted,
                        Settlement::Recovered,
                        Settlement::Accepted,
                        Settlement::Open,
                    ]),
                    recovery_requested: draw.below(8) == 0,
                    ..member.clone()
                };
                listed.map(again).collect()
            }
        };
        let settled = draw.below(2) == 0;
        let kept = retain(before.as_ref(), &observed, settled).unwrap();
        let mut keeper = Keeper::new(before.as_ref(), 2);
        let keeps: Vec<bool> = observed.iter().map(|m| keeper.keeps(&m.identity)).collect();
        lines.push(serde_json::to_string(&(kept, keeps)).unwrap());
    }
    lines.join("\n")
}

const CAPTURED: &str = "2026-12-24T10:00:00.000Z";

fn row(draw: &mut Draw) -> Row {
    let key: &str = draw.pick(&["product:1", "1", "product:2", "product:3"]);
    let condition: Option<&str> = draw.pick(&[None, Some("NM")]);
    let price = draw.pick(&[Some(100), Some(100), Some(200), None]);
    let quantity = draw.below(4) as i64;
    Row::new(key.into(), condition.map(Into::into), quantity, price)
}

fn rows(draw: &mut Draw) -> Vec<Row> {
    let mut rows: Vec<Row> = Vec::new();
    for _ in 0..draw.below(6) {
        let next = row(draw);
        if draw.below(20) == 0 || !rows.iter().any(|row| row.identity == next.identity) {
            rows.push(next);
        }
    }
    rows
}

/// How random listings compare with random exports and the changes since.
fn compared(draw: &mut Draw) -> String {
    let captured = ms(CAPTURED);
    let mut lines = Vec::new();
    for _ in 0..6_000 {
        let rows = rows(draw);
        let extra = draw.below(3) as i64;
        let total = rows.len() as i64 + extra - i64::from(draw.below(20) == 0);
        let changes: Vec<Change> = (0..draw.below(4))
            .map(|n| Change {
                listing: format!("l{n}"),
                identity: row(draw).identity,
                proven: draw.pick(&[
                    None,
                    Some(captured - 900_000),
                    Some(captured - 300_000),
                    Some(captured - 299_999),
                    Some(captured),
                ]),
                price: draw.pick(&[100, 200]),
                quantity: draw.below(4) as i64,
            })
            .collect();
        let mut listed = Vec::new();
        for id in ["l0", "l1", "l2"] {
            if draw.below(6) > 0 {
                listed.push(id);
            }
        }
        let mut applied = Vec::new();
        for (n, id) in listed.into_iter().enumerate() {
            let change = changes.get(n).filter(|change| change.listing == id);
            let identity = match (change, rows.get(n)) {
                (Some(change), _) => change.identity.clone(),
                (None, Some(row)) => row.identity.clone(),
                (None, None) => row(draw).identity,
            };
            applied.push((id.to_owned(), identity));
        }
        let evidence = Evidence {
            captured,
            rows,
            total,
            applied,
            changes,
            in_place: Vec::new(),
            previous: None,
        };
        let index = Material::new(&evidence);
        let shown = |item: &Option<Observed>| match item {
            Some(item) => json!([item.price, item.quantity, item.fingerprint]),
            None => Value::Null,
        };
        let mut said = vec![index.as_ref().map_or(Value::Null, |index| {
            let mut items: Vec<_> = index.items.iter().collect();
            items.sort_by_key(|(identity, _)| **identity);
            items
                .into_iter()
                .map(|(identity, item)| json!([identity, shown(item)]))
                .collect()
        })];
        for id in ["l0", "l1", "l2"] {
            let at = evidence.applied.iter().find(|(applied, _)| applied == id);
            let at = at.map_or("x", |(_, at)| at.as_str());
            let other = row(draw).identity;
            let external = draw.pick(&[Some(at), Some(at), Some(at), Some(at), None, Some(&other)]);
            let offer = (draw.below(12) == 0).then_some("o");
            let price = draw.pick(&[100, 200]);
            let currency = if draw.below(12) == 0 { "EUR" } else { "USD" };
            let listing = Expected {
                id,
                external,
                offer,
                currency,
                price,
                quantity: draw.below(4) as i64,
                fingerprint: "",
            };
            let shown = index.as_ref().and_then(|index| index.of(&listing));
            let accepted = draw.below(4) == 0;
            let class = match &index {
                Some(index) => index.compare(&listing, shown, accepted),
                None => Class::SourceUnavailable,
            };
            let class = match class {
                Class::InSync => "in-sync",
                Class::ForeignEdit => "foreign-edit",
                Class::SourceUnavailable => "source-unavailable",
            };
            let since = captured - draw.pick(&[0, 600_000]);
            let changed = index
                .as_ref()
                .is_some_and(|index| index.changed_since(at, since));
            said.push(json!([
                shown.map(|shown| &shown.fingerprint),
                class,
                changed
            ]));
        }
        lines.push(serde_json::to_string(&said).unwrap());
    }
    lines.join("\n")
}

/// What one random export has less of than another.
fn less(draw: &mut Draw) -> String {
    let mut lines = Vec::new();
    for _ in 0..6_000 {
        let (previous, current) = (rows(draw), rows(draw));
        let sold = draw.filter(&["1", "2", "3"], 3, 1);
        let sold: HashMap<String, i64> = sold
            .into_iter()
            .map(|sku| (sku.to_owned(), 1 + draw.below(2) as i64))
            .collect();
        let drops = dropped(&previous, &current, &sold).map(|drops| {
            let mut drops: Vec<_> = drops.into_iter().collect();
            drops.sort();
            drops
        });
        lines.push(serde_json::to_string(&drops).unwrap());
    }
    lines.join("\n")
}

/// Every expected digest here is of what the incumbent's own functions gave for
/// the same inputs.
#[test]
fn random_differences_are_told_and_kept_as_the_incumbent_does() {
    let mut draw = Draw(7);
    for (said, digest) in [
        (
            retained(&mut draw),
            "5aae1bef2ce6b2ded47055bb2ba6332b251aaf79c8b93236843e0f746724a77c",
        ),
        (
            compared(&mut draw),
            "9c01d790376936c1361d11c4f35b5414c1e269f5ba5ced824d16638e88b25fe8",
        ),
        (
            less(&mut draw),
            "0b4dc09fcb5b187965cabe067d6c1782b2fa2f984447dee3452b1832af427327",
        ),
    ] {
        if let Ok(kept) = std::env::var("DRIFT_LINES") {
            std::fs::write(format!("{kept}/{}.txt", &digest[..6]), &said).unwrap();
        }
        assert_eq!(sha256(&said), digest);
    }
}

/// What random runs changed, in parts of random sizes, and what those parts add up
/// to. The digest is of what the incumbent's own functions gave.
#[test]
fn what_a_run_changed_is_told_in_the_incumbents_parts() {
    let mut draw = Draw(11);
    let mut lines = Vec::new();
    for _ in 0..3_000 {
        let before = (draw.below(6) != 0).then(|| members(&mut draw, 11));
        let mut next = members(&mut draw, 11);
        if let Some(before) = &before
            && draw.below(2) == 0
        {
            let mut kept = Vec::new();
            for member in before {
                if draw.below(4) > 0 {
                    kept.push(member.clone());
                }
            }
            next = kept;
            for member in &mut next {
                if draw.below(3) == 0 {
                    member.recovery_requested = draw.below(2) == 0;
                }
            }
        }
        let most = draw.pick(&[1, 300, 600, 5_000]);
        let generation = |members: Vec<Member>| Generation {
            generation: 1,
            fingerprint: "f".repeat(64),
            members,
            resolution: None,
        };
        let previous = before.clone().map(generation);
        let parts = generation::changes(previous.as_ref(), &generation(next.clone()), most);
        let mut after = before.unwrap_or_default();
        for part in &parts {
            after = generation::apply(after, part.clone()).unwrap();
        }
        if !parts.is_empty() {
            assert_eq!(after, generation::in_identity_order(next));
        }
        let parts: Vec<_> = parts.iter().map(|p| (&p.members, &p.removed)).collect();
        lines.push(serde_json::to_string(&(parts, after)).unwrap());
    }
    assert_eq!(
        sha256(&lines.join("\n")),
        "dfc5220b2af6773a3bb1f7783c5bf320f79f850ea10a6e06a0bf611bef1687cf"
    );
}

#[test]
fn changes_that_do_not_fit_the_differences_before_them_are_refused() {
    let before = || vec![open("listing:b"), open("listing:a")];
    let apply = |members: Vec<Member>, removed: &[&str]| {
        let removed = removed
            .iter()
            .map(|identity| (*identity).to_owned())
            .collect();
        generation::apply(before(), Changes { members, removed })
    };
    let names = |members: Vec<Member>| -> Vec<String> {
        members.into_iter().map(|member| member.identity).collect()
    };
    let after = apply(vec![open("listing:B"), open("listing:a")], &["listing:b"]);
    assert_eq!(names(after.unwrap()), ["listing:B", "listing:a"]);
    let twice = Member {
        decision_revision: -1,
        ..open("listing:a")
    };
    for (members, removed) in [
        (vec![], &["listing:c"][..]),
        (vec![open("listing:c")], &["listing:c"]),
        (vec![], &["listing:a", "listing:a"]),
        (vec![open("")], &[]),
        (vec![twice, open("listing:a")], &[]),
    ] {
        assert_eq!(apply(members, removed), Err(Invalid));
    }
    // As JavaScript compares texts, by UTF-16 code units.
    let ordered = [open("\u{ffee}"), open("\u{1f600}"), open("a")].to_vec();
    let ordered = names(generation::in_identity_order(ordered));
    assert_eq!(ordered, ["a", "\u{1f600}", "\u{ffee}"]);
}

/// A change found in place since keeps when it was made and takes the values it was found
/// with, and a listing nothing was sent for is known without being a change.
#[test]
fn a_listing_found_in_place_counts_for_what_was_sent_and_for_no_change() {
    let captured = ms(CAPTURED);
    let change = |listing: &str, key: &str, proven, price, quantity| Change {
        listing: listing.into(),
        identity: external(key, None),
        proven,
        price,
        quantity,
    };
    let (before, later) = (captured - 3_600_000, captured - 600_000);
    let sent = vec![
        change("proven", "1", Some(before), 100, 5),
        change("unproven", "2", None, 100, 5),
        change("moved", "3", Some(before), 100, 5),
        change("gone", "4", None, 100, 5),
        change("other", "5", Some(before), 100, 5),
    ];
    let found = |listing, key, written| InPlace {
        shown: change(listing, key, Some(later), 200, 3),
        written,
    };
    let found = [
        found("proven", "1", Some(before - 1)),
        found("unproven", "2", Some(before - 1)),
        found("moved", "33", Some(before)),
        found("gone", "4", None),
        found("only", "6", None),
    ];
    let changes = settled(sent, &found);
    assert_eq!(
        changes,
        [
            change("proven", "1", Some(before), 200, 3),
            change("unproven", "2", Some(before - 1), 200, 3),
            change("moved", "3", Some(before), 100, 5),
            change("gone", "4", None, 200, 3),
            change("other", "5", Some(before), 100, 5),
        ]
    );
    let in_place: Vec<Change> = found.into_iter().map(|found| found.shown).collect();
    let row = |key: &str, quantity| Row::new(key.into(), None, quantity, Some(200));
    let evidence = Evidence {
        captured,
        rows: vec![row("6", 3), row("33", 2)],
        total: 2,
        applied: [("only", "6"), ("moved", "33")]
            .map(|(id, key)| (id.to_owned(), external(key, None)))
            .to_vec(),
        changes,
        in_place,
        previous: None,
    };
    let index = Material::new(&evidence).unwrap();
    let class = |id, key: &str, price, quantity| {
        let identity = external(key, None);
        let listing = Expected {
            id,
            external: Some(&identity),
            offer: None,
            currency: "USD",
            price,
            quantity,
            fingerprint: "",
        };
        index.compare(&listing, index.of(&listing), false)
    };
    assert_eq!(class("only", "6", 200, 3), Class::InSync);
    // What was found in place still waits to be changed.
    assert_eq!(class("only", "6", 250, 4), Class::InSync);
    assert_eq!(class("moved", "33", 200, 2), Class::InSync);
    // Somebody changed the quantity after it was found in place.
    assert_eq!(class("moved", "33", 200, 3), Class::ForeignEdit);
    assert!(!index.changed_since(&external("6", None), 0));
}

#[test]
fn what_a_channel_shows_has_the_incumbents_digest() {
    for (key, condition, price, quantity, digest) in [
        (
            "product:1",
            Some("Near Mint \u{1f600}"),
            1_250,
            3,
            "69d82968016e681c92744e77645b3827b4064828ee7f510ae8bbf2c06e9f6e53",
        ),
        (
            "1",
            None,
            0,
            0,
            "01775012935915976b0aec9b5206b3fab88d99d3c13538e851e152d9ca3c904f",
        ),
    ] {
        let evidence = Evidence {
            rows: vec![Row::new(
                key.into(),
                condition.map(Into::into),
                quantity,
                Some(price),
            )],
            total: 1,
            ..Evidence::default()
        };
        let index = Material::new(&evidence).unwrap();
        let identity = external(key, condition);
        let shown = index.items[identity.as_str()].as_ref().unwrap();
        assert_eq!(shown.fingerprint, digest);
    }
}

#[test]
fn an_exports_age_is_read_as_the_incumbent_reads_it() {
    let (ten, nine) = (CAPTURED, "2026-12-24T09:00:00.000Z");
    let (late, yesterday) = ("2026-12-24T10:00:00.001Z", "2026-12-23T10:00:00.000Z");
    let older = "2026-12-23T09:59:59.999Z";
    let connector = "connector-captured";
    let at = |id: &str, captured: &str, ingested: &str, source: &str| Snapshot {
        id: id.into(),
        generation: 4,
        ingested: ms(ingested),
        captured: ms(captured),
        source: source.into(),
    };
    let b = |captured, ingested| at("b", captured, ingested, connector);
    let a = |captured, ingested| at("a", captured, ingested, connector);
    for (newest, said) in [
        (
            vec![],
            Some((
                "snapshot-missing",
                "0681bb574e322147da99ef559ad69da306572558b59a9d9e8a1f2b452f50d01b",
            )),
        ),
        (vec![b(ten, ten)], None),
        (
            vec![b(late, late)],
            Some((
                "snapshot-capture-future",
                "7bf8a80cacd4cc05da1e296f738344090934e26e478a3b82e8b093954a0f4cc4",
            )),
        ),
        (
            vec![b(ten, nine)],
            Some((
                "snapshot-capture-future",
                "cd6740795ee45ec387ab515c8b846f3c11aec3d01d66cc55a8e0ee3a8a85729d",
            )),
        ),
        (vec![b(yesterday, ten)], None),
        (
            vec![b(older, ten)],
            Some((
                "snapshot-capture-stale",
                "59d0512230ba2304bd0273887364e8e22e81f4179d9e9830e13de26d451cbe56",
            )),
        ),
        (
            vec![b(ten, ten), a(ten, ten)],
            Some((
                "snapshot-capture-not-increasing",
                "b1d67a2efef89488a2358343633723450dee38cdddcb854c662a7ab5acaa9c27",
            )),
        ),
        (vec![b(ten, ten), a(nine, ten)], None),
        (vec![at("b", nine, ten, "operator-declared")], None),
        (
            vec![at("b", nine, ten, "ingestion-time")],
            Some((
                "snapshot-capture-unattributed",
                "9bf6ed41a723bd6278ef2f84791cf3791bd0591a7ae6214f5a814b19d65c08c3",
            )),
        ),
        (
            vec![b(ten, ten), at("a", nine, ten, "ingestion-time")],
            Some((
                "snapshot-capture-unattributed",
                "3ea50910ad1a129dc310697da11824752baaeb9d5e089985c7fb014d17713f8d",
            )),
        ),
        (
            vec![b(ten, ten), a(late, late)],
            Some((
                "snapshot-capture-future",
                "b472c093084a45bbaa8738e9ff1a7073e20a41e210a1d888278e57caafa3a117",
            )),
        ),
    ] {
        let reason = age::refused(&newest, ms(ten), 86_400_000);
        let read = reason.map(|reason| (reason, age::fingerprint(reason, &newest).unwrap()));
        let read = read
            .as_ref()
            .map(|(reason, digest)| (*reason, digest.as_str()));
        assert_eq!(read, said, "{newest:?}");
    }
}

#[test]
fn the_policies_are_read_as_the_incumbent_decodes_them() {
    let policy = json!({
        "cadenceMs": 60_000, "saleLookbackMs": 3_600_000, "backdatingAttentionAfterMs": 0,
        "gapPersistenceRuns": 1, "maxListingsPerRun": 7, "maxSaleLinesPerRun": 8,
        "attentionListingLimit": 1, "snapshotMaxAgeMs": 9,
    });
    let with = |changes: &[(&str, Option<Value>)]| {
        let mut policy = policy.clone();
        let members = policy.as_object_mut().unwrap();
        for (name, value) in changes {
            match value {
                Some(value) => members.insert((*name).into(), value.clone()),
                None => members.remove(*name),
            };
        }
        policy
    };
    let read = |policy: Option<&Value>| {
        let read = Policy::read(policy)?;
        Some((
            read.cadence_ms,
            read.listings,
            read.sale_lines,
            read.snapshot_max_age_ms,
        ))
    };
    assert_eq!(read(None), Some((900_000, 50_000, 5_000, 86_400_000)));
    assert_eq!(read(Some(&policy)), Some((60_000, 7, 8, 9)));
    let older = with(&[("snapshotMaxAgeMs", None)]);
    assert_eq!(read(Some(&older)), Some((60_000, 7, 8, 86_400_000)));
    for refused in [
        with(&[("cadenceMs", None)]),
        with(&[("snapshotMaxAgeMs", None), ("other", Some(json!(1)))]),
        with(&[("other", Some(json!(1)))]),
        with(&[("cadenceMs", Some(json!(59_999)))]),
        with(&[("cadenceMs", Some(json!(86_400_001)))]),
        with(&[("attentionListingLimit", Some(json!(1_001)))]),
        with(&[("maxListingsPerRun", Some(json!("7")))]),
        with(&[("snapshotMaxAgeMs", Some(Value::Null))]),
        with(&[("gapPersistenceRuns", Some(json!(1.5)))]),
        Value::Null,
        json!([]),
    ] {
        assert_eq!(read(Some(&refused)), None, "{refused}");
    }

    let held = |providers: Value, connections: Value| json!({ "heldProviderKeys": providers, "heldConnectionIds": connections });
    let numbers = |count: usize| -> Value { (0..count).map(|n| format!("{n:04}")).collect() };
    let long = "x".repeat(128);
    for (document, read) in [
        (held(json!(["a", "b"]), json!([])), true),
        (json!({ "heldProviderKeys": [] }), false),
        (held(json!(["b", "a"]), json!([])), false),
        (held(json!(["a", "a"]), json!([])), false),
        (held(json!([""]), json!([])), false),
        (held(json!([long]), json!([])), true),
        (held(json!([format!("{long}x")]), json!([])), false),
        (held(json!(["\u{1f600}", "\u{ffee}"]), json!([])), true),
        (held(json!(["\u{ffee}", "\u{1f600}"]), json!([])), false),
        (held(json!([]), json!([1])), false),
        (held(json!({}), json!([])), false),
        (
            json!({ "heldProviderKeys": [], "heldConnectionIds": [], "other": [] }),
            false,
        ),
        (held(json!([]), numbers(1_000)), true),
        (held(json!([]), numbers(1_001)), false),
    ] {
        assert_eq!(
            KillSwitch::read(Some(&document)).is_some(),
            read,
            "{document}"
        );
    }
    let switch = KillSwitch::read(Some(&held(json!(["a"]), json!(["c"])))).unwrap();
    assert!(switch.holds("a", "x") && switch.holds("x", "c") && !switch.holds("c", "a"));
    assert!(!KillSwitch::read(None).unwrap().holds("a", "c"));
}

fn open(identity: &str) -> Member {
    Member {
        identity: identity.into(),
        kind: Kind::ForeignEdit,
        expected_fingerprint: Some(sha256("0")),
        observed_fingerprint: Some(sha256("1")),
        settlement: Settlement::Open,
        decision_revision: 0,
        recovery_requested: false,
    }
}

#[test]
fn a_stored_generation_is_read_as_the_incumbent_decodes_it() {
    let stored = retain(None, &[open("listing:a"), open("listing:B")], false);
    let stored = stored.unwrap().unwrap().stored();
    assert_eq!(
        stored["fingerprint"],
        "918c8378c0460253d14134df9ea134717ce0c2ad3095ae002e692aa34183e128"
    );
    let with = |name: &str, value: Value| {
        let mut stored = stored.clone();
        stored[name] = value;
        stored
    };
    let first = |name: &str, value: Value| {
        let mut stored = stored.clone();
        stored["members"][0][name] = value;
        stored
    };
    let mut missing = stored.clone();
    missing["members"][0]
        .as_object_mut()
        .unwrap()
        .remove("expectedFingerprint");
    for (value, read) in [
        (stored.clone(), Ok(true)),
        (Value::Null, Ok(false)),
        (
            with("resolution", json!("recovered-automatically")),
            Err(Invalid),
        ),
        (with("generation", json!(2)), Err(Invalid)),
        (with("generation", json!(0)), Err(Invalid)),
        (with("other", json!(1)), Err(Invalid)),
        (first("other", json!(1)), Err(Invalid)),
        (first("expectedFingerprint", json!("0")), Err(Invalid)),
        (first("expectedFingerprint", Value::Null), Err(Invalid)),
        (missing, Err(Invalid)),
        (first("settlement", json!("recovered")), Ok(true)),
        (first("decisionRevision", json!(-1)), Err(Invalid)),
        (first("recoveryRequested", json!(true)), Ok(true)),
        (
            with(
                "members",
                json!([stored["members"][0], stored["members"][0]]),
            ),
            Err(Invalid),
        ),
        (with("members", json!([])), Err(Invalid)),
    ] {
        let said = Generation::read(&value).map(|read| read.is_some());
        assert_eq!(said, read, "{value}");
    }
}

const RUN_AT: &str = "2026-12-24T10:00:00.000Z";

fn event(version: i64, kind: &str, payload: Value) -> Event {
    Event {
        version,
        kind: kind.into(),
        payload,
    }
}

/// The events of one run, which left `drift`.
fn run_events(generation: i64, state: State, drift: Option<Value>) -> [Event; 3] {
    let fingerprint = history::fingerprint("c", generation, 2);
    let mut finished = json!({
        "clean": false, "completedAt": RUN_AT, "connectionId": "c", "counts": Counts::default(),
        "generation": generation, "runFingerprint": fingerprint, "state": state,
    });
    if let Some(drift) = drift {
        finished["driftGeneration"] = drift;
    }
    let version = generation * 3;
    [
        event(
            version - 2,
            history::DUE,
            json!({
                "cadencePolicyRevision": 2, "connectionId": "c", "dueAt": RUN_AT,
                "generation": generation, "runFingerprint": fingerprint,
            }),
        ),
        event(
            version - 1,
            history::STARTED,
            json!({
                "cadencePolicyRevision": 2, "connectionId": "c", "generation": generation,
                "leaseExpiresAt": "2026-12-24T10:30:00.000Z", "runFingerprint": fingerprint,
                "startedAt": RUN_AT,
            }),
        ),
        event(version, history::FINISHED, finished),
    ]
}

#[test]
fn a_runs_history_is_followed_and_kept_as_a_snapshot() {
    let replay = |events: &[Event]| Run::default().after("c", "tcgplayer", events);
    let first = retain(None, &[open("listing:a")], false).unwrap().unwrap();
    let mut events = run_events(1, State::Completed, Some(first.stored())).to_vec();
    let running = replay(&events[..2]).unwrap();
    assert_eq!((running.version, running.state), (2, State::Running));
    assert_eq!(running.lease, Some(ms("2026-12-24T10:30:00.000Z")));
    let ended = replay(&events).unwrap();
    assert_eq!(
        (ended.version, ended.state, ended.lease),
        (3, State::Completed, None)
    );
    assert_eq!(ended.drift.as_ref(), Some(&first));
    for run in [&running, &ended, &Run::default()] {
        let kept = run.snapshot().unwrap();
        assert_eq!(
            Run::from_snapshot("c", run.version, &kept).as_ref(),
            Some(run)
        );
    }
    // What a snapshot may not say.
    let kept = running.snapshot().unwrap();
    for (name, value) in [
        ("generation", json!(2)),
        ("generation", json!(-1)),
        ("policyRevision", json!(3)),
        ("leaseExpiresAt", Value::Null),
        ("leaseExpiresAt", json!("2026-12-24T10:30:00Z")),
        ("state", json!("completed")),
        ("runFingerprint", Value::Null),
        ("driftGeneration", json!({})),
        ("other", json!(1)),
    ] {
        let mut kept = kept.clone();
        kept[name] = value;
        assert_eq!(Run::from_snapshot("c", 2, &kept), None, "{kept}");
    }
    assert_eq!(Run::from_snapshot("d", 2, &kept), None);

    // The seller's difference ends without the run being clean.
    let again = Member {
        settlement: Settlement::Recovered,
        ..open("listing:a")
    };
    let second = retain(Some(&first), &[again], true).unwrap().unwrap();
    assert_eq!(second.resolution, Some(Resolution::RecoveredAutomatically));
    events.extend(run_events(2, State::Completed, Some(second.stored())));
    assert_eq!(replay(&events).unwrap().drift, Some(second.clone()));
    let settling = Run::default().after("c", "ebay", &events);
    assert_eq!(settling, Err(Invalid));
    events[5].payload["state"] = json!("bounded-unknown");
    assert_eq!(replay(&events), Err(Invalid));
    // Without a generation the event leaves the one before it.
    events[5]
        .payload
        .as_object_mut()
        .unwrap()
        .remove("driftGeneration");
    assert_eq!(replay(&events).unwrap().drift, Some(first.clone()));
    events[5].payload["driftGeneration"] = Value::Null;
    assert_eq!(replay(&events), Err(Invalid));

    // Out of order, or of another run.
    let ordered = run_events(1, State::Completed, None);
    assert!(replay(&ordered).is_ok());
    for bad in [
        vec![ordered[1].clone()],
        vec![ordered[0].clone(), ordered[2].clone()],
        vec![ordered[0].clone(), ordered[0].clone()],
        run_events(2, State::Completed, None).to_vec(),
        run_events(1, State::Running, None).to_vec(),
        vec![event(1, "channels.other", json!({}))],
    ] {
        assert_eq!(replay(&bad), Err(Invalid), "{bad:?}");
    }
    for (at, name, value) in [
        (0, "connectionId", json!("d")),
        (0, "dueAt", json!("2026-12-24")),
        (0, "other", json!(1)),
        (1, "leaseExpiresAt", json!(RUN_AT)),
        (1, "cadencePolicyRevision", json!(3)),
        (2, "counts", json!({})),
        (2, "runFingerprint", json!("x")),
        (2, "completedAt", Value::Null),
    ] {
        let mut events = ordered.clone();
        events[at].payload[name] = value;
        assert_eq!(replay(&events), Err(Invalid), "{at} {name}");
    }
}

/// The differences of a run that has more of them than one event holds.
fn many(open_ones: usize) -> Vec<Member> {
    (0..open_ones)
        .map(|n| open(&format!("listing:{n:04}")))
        .collect()
}

/// The events of a run that ended as `Ending` says.
fn ended(run: &Run, drift: Option<Generation>) -> (Vec<Event>, Ending) {
    let generation = run.generation + 1;
    let began = run_events(generation, State::Completed, None);
    let from = run.version;
    let mut events: Vec<Event> = began[..2].to_vec();
    let running = Run {
        generation,
        fingerprint: Some(history::fingerprint("c", generation, 2)),
        ..run.clone()
    };
    let counts = Counts::default();
    let ending = Ending::of("c", &running, State::Completed, &counts, RUN_AT, drift);
    for (kind, payload) in &ending.events {
        assert!(js::stringify(payload).len() <= history::PAYLOAD);
        events.push(event(0, kind, payload.clone()));
    }
    for (event, version) in events.iter_mut().zip(from + 1..) {
        event.version = version;
    }
    (events, ending)
}

fn kinds(events: &[Event]) -> Vec<&str> {
    events
        .iter()
        .skip(2)
        .map(|event| event.kind.as_str())
        .collect()
}

#[test]
fn a_run_with_hundreds_of_differences_records_what_it_changed() {
    let replay = |run: &Run, events: &[Event]| run.clone().after("c", "tcgplayer", events);
    let start = Run::default();
    let few = retain(None, &many(3), false).unwrap();
    let (events, ending) = ended(&start, few.clone());
    assert_eq!(kinds(&events), [history::FINISHED]);
    assert_eq!(events[2].payload["driftGeneration"], json!(few));
    assert_eq!(ending.drift, few);

    // The first of them records all.
    let observed = many(400);
    let drift = retain(None, &observed, false).unwrap();
    let (first, ending) = ended(&start, drift.clone());
    let changed = [history::CHANGED, history::CHANGED, history::FINISHED];
    assert_eq!(kinds(&first), changed);
    assert_eq!(first[4].payload.get("driftGeneration"), None);
    assert_eq!(first[4].payload["driftSummary"]["generation"], json!(1));
    assert_eq!(ending.drift, drift);
    let run = replay(&start, &first).unwrap();
    assert_eq!((run.version, &run.drift), (5, &drift));

    // One that finds the same again records nothing of them.
    let same = retain(run.drift.as_ref(), &observed, false).unwrap();
    let (events, ending) = ended(&run, same);
    assert_eq!(kinds(&events), [history::FINISHED]);
    for name in ["driftGeneration", "driftSummary"] {
        assert_eq!(events[2].payload.get(name), None);
    }
    assert_eq!(ending.drift, drift);
    assert_eq!(replay(&run, &events).unwrap().drift, drift);

    // One that finds a change records only that.
    let mut answered = observed.clone();
    answered[7].recovery_requested = true;
    answered[9].settlement = Settlement::Recovered;
    let kept = retain(run.drift.as_ref(), &answered, false).unwrap();
    let (events, _) = ended(&run, kept.clone());
    assert_eq!(kinds(&events), changed[1..]);
    let members = events[2].payload["members"].as_array().unwrap();
    let names: Vec<_> = members.iter().map(|member| &member["identity"]).collect();
    assert_eq!(names, ["listing:0007", "listing:0009"]);
    assert_eq!(replay(&run, &events).unwrap().drift, kept);

    // Every one of them ends, and a summary alone says so.
    let gone = retain(run.drift.as_ref(), &[], true).unwrap();
    let (events, _) = ended(&run, gone.clone());
    let settled = replay(&run, &events).unwrap();
    assert_eq!(settled.drift, gone);
    let resolved = json!("recovered-automatically");
    let summary = &events[events.len() - 1].payload["driftSummary"];
    assert_eq!(summary["resolution"], resolved);

    let last = first.len() - 1;
    let with = |at: usize, name: &str, value: Value| {
        let mut events = first.clone();
        events[at].payload[name] = value;
        events
    };
    let mut unsaid = first.clone();
    unsaid[last]
        .payload
        .as_object_mut()
        .unwrap()
        .remove("driftSummary");
    let mut early = first.clone();
    early.swap(1, 2);
    let one = || json!([open("listing:a")]);
    for bad in [
        unsaid,
        early,
        with(last, "driftGeneration", json!(drift)),
        with(last, "driftSummary", Value::Null),
        with(last, "driftSummary", json!({ "generation": 1 })),
        with(2, "connectionId", json!("d")),
        with(2, "generation", json!(2)),
        with(2, "runFingerprint", json!("x")),
        with(2, "removed", json!(["listing:a"])),
        with(2, "removed", json!([1])),
        with(2, "members", one()),
        with(2, "members", json!([{}])),
        with(2, "other", json!(1)),
        first[..last]
            .iter()
            .chain(&run_events(1, State::Completed, None)[..1])
            .cloned()
            .collect(),
    ] {
        assert_eq!(replay(&start, &bad), Err(Invalid), "{:?}", kinds(&bad));
    }
}

/// The run that can compare with the exports again may also be the one that finds
/// what was open settled.
#[test]
fn a_difference_may_end_as_the_exports_become_usable() {
    let aged = Member::plain(age::MEMBER.into(), Kind::SourceUnavailable, None, true);
    let first = retain(None, &[open("listing:a"), aged], false)
        .unwrap()
        .unwrap();
    let again = Member {
        settlement: Settlement::Recovered,
        ..open("listing:a")
    };
    let usable = Member::plain(age::MEMBER.into(), Kind::SourceUnavailable, None, false);
    let second = retain(Some(&first), &[again, usable], true)
        .unwrap()
        .unwrap();
    assert_eq!(second.members.len(), 1);
    let mut events = run_events(1, State::Completed, Some(first.stored())).to_vec();
    events.extend(run_events(2, State::Completed, Some(second.stored())));
    let replay = |events: &[Event]| Run::default().after("c", "tcgplayer", events);
    assert_eq!(replay(&events).unwrap().drift.as_ref(), Some(&second));
    // But it is still the same difference.
    let other = Member {
        observed_fingerprint: Some(sha256("2")),
        ..second.members[0].clone()
    };
    let other = retain(
        None,
        &[Member {
            settlement: Settlement::Open,
            ..other
        }],
        false,
    );
    events[5].payload["driftGeneration"] = other.unwrap().unwrap().stored();
    assert_eq!(replay(&events), Err(Invalid));
}

#[test]
fn a_sellers_answers_add_up_as_the_incumbent_adds_them() {
    let said = |version: i64, kind: &str, operation: &str, over: Value| {
        let mut payload = json!({
            "channelListingId": "l", "connectionId": "c",
            "expectedDecisionRevision": version - 1, "operationId": operation,
        });
        for (name, value) in over.as_object().unwrap() {
            payload[name] = value.clone();
        }
        event(version, kind, payload)
    };
    let (shown, wanted) = (sha256("0"), sha256("1"));
    let accepted = json!({
        "acceptedAtRunGeneration": 4, "expectedMaterialFingerprint": wanted, "observedFingerprint": shown,
    });
    let accept = "channels.channel-drift.accepted";
    let repush = "channels.channel-drift.repush-requested";
    let events = [
        said(1, accept, "one", accepted.clone()),
        said(2, repush, "two", json!({})),
        said(3, history::ENQUEUED, "two", json!({})),
        said(4, accept, "three", accepted.clone()),
    ];
    let read = |events: &[Event]| Decided::of("c", "l", events);
    assert_eq!(read(&[]), Ok(Decided::default()));
    let kept = read(&events[..1]).unwrap();
    assert_eq!(
        (kept.decision.revision, kept.decision.found_by),
        (1, Some(4))
    );
    assert_eq!(kept.decision.observed.as_ref(), Some(&shown));
    let asked = read(&events[..2]).unwrap();
    assert!(asked.decision.repush && asked.requested == 2 && asked.decision.observed.is_none());
    let sent = read(&events[..3]).unwrap();
    assert!(!sent.decision.repush && sent.requested == 2 && sent.decision.revision == 3);
    let again = read(&events).unwrap();
    assert_eq!(
        (again.requested, again.decision.expected),
        (2, Some(wanted))
    );

    let long = "x".repeat(513);
    for bad in [
        vec![events[1].clone(), events[2].clone()],
        vec![
            events[0].clone(),
            said(2, history::ENQUEUED, "one", json!({})),
        ],
        vec![said(1, repush, "", json!({}))],
        vec![said(1, repush, &long, json!({}))],
        vec![said(1, repush, "one", accepted)],
        vec![said(1, accept, "one", json!({}))],
        vec![said(1, repush, "one", json!({ "channelListingId": "m" }))],
        vec![said(1, repush, "one", json!({ "other": 1 }))],
        vec![said(
            1,
            repush,
            "one",
            json!({ "observedFingerprint": null }),
        )],
        vec![events[0].clone(), said(2, repush, "one", json!({}))],
        vec![said(1, "channels.other", "one", json!({}))],
    ] {
        assert_eq!(read(&bad), Err(Invalid), "{bad:?}");
    }
}

const RUNTIME: &str = include_str!("../../runtime.ts");
const SOURCE: &str = include_str!("../../../read-model/source.ts");
const EXPORTS: &str = include_str!("../../../../tcgplayer-csv/read-model/queries.ts");
const PLACED: &str = include_str!("../../../../outbound-sync/api/listings-in-place.ts");
const SALES: &str = include_str!("../../../../tcgplayer-orders/read-model/recorded-facts.ts");
const JOBS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

fn after(text: &'static str, from: &str) -> &'static str {
    text.split_once(from).unwrap_or_else(|| panic!("{from}")).1
}

fn between(text: &'static str, from: &str, to: &str) -> &'static str {
    let rest = after(text, from);
    rest.split_once(to).unwrap_or_else(|| panic!("{to}")).0
}

/// Every statement is the incumbent's, but for two that read a row in one go which
/// the incumbent reads in several, and for where the one that writes findings has
/// them from.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::*;
    let plain = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let linked = between(SOURCE, "const comparedLinkSql = `", "`;");
    let source = SOURCE.replace("${comparedLinkSql}", linked);
    let kept = include_str!(
        "../../../../../../../infrastructure/event-core-postgres/aggregate-snapshot-store.ts"
    );
    let kept = kept.replace("${tableName}", "event_store_aggregate_snapshots");
    let written = between(PLACED, "const writtenAtSql = \"", "\";");
    let placed = PLACED.replace("${writtenAtSql}", written);
    for (source, statements) in [
        (
            RUNTIME,
            &[
                BEGIN, HELD, TAKE, LOST, FINISH, RESOLVE, RESOLVED, OBSERVE, OBSERVED, MEASURE,
                FENCE, CLOSE, UNMANAGED, OPEN, FINDINGS, DECISION, REVISIONS, ANSWERED, COMPARED,
            ][..],
        ),
        (&source, &[DUE, LINKS]),
        (EXPORTS, &[NEWEST, IMPORTED, SENT]),
        (&placed, &[IN_PLACE]),
        (SALES, &[ORDERS, RECORDED]),
        (&kept, &[KEEP]),
    ] {
        let source = plain(source);
        for sql in statements {
            assert!(source.contains(&plain(sql)), "{sql}");
        }
    }
    let found = plain(FOUND);
    let (into, found) = found.split_once(" SELECT ").unwrap();
    let (_, unless) = found.split_once(" ON CONFLICT ").unwrap();
    let write = plain(after(RUNTIME, "async function writeFinding("));
    let write = write.split_once(into).unwrap().1;
    let (values, write) = write.split_once(" ON CONFLICT ").unwrap();
    assert_eq!(values, " VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8,1)");
    assert!(write.starts_with(unless), "{unless}");
    for limit in [
        "HEALTH_OBSERVATIONS_PER_DELIVERY = 100;",
        "HEALTH_FAILURES_PER_DELIVERY = 100;",
        "DRIFT_CHANGES_MAX_BYTES = EVENT_STORE_MAX_PAYLOAD_BYTES - 1_024;",
    ] {
        assert!(RUNTIME.contains(limit), "{limit}");
    }
    let (_, pending) = PENDING.split_once(" FROM ").unwrap();
    let queries = include_str!("../../../read-model/queries.ts");
    assert!(plain(queries).contains(&plain(pending)), "{pending}");
}

/// The job's schedule is the one Channels declares.
#[cfg(feature = "native-postgres")]
#[test]
fn the_job_is_the_incumbents() {
    let schedule = crate::postgres::DriftReconciliation::SCHEDULE;
    assert!(schedule.valid());
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let jobs = manifest["scheduledJobs"].as_array().unwrap();
    let job = jobs.iter().find(|job| job["id"] == json!(schedule.name));
    let job = job.unwrap();
    assert_eq!(manifest["contextName"], json!(schedule.target));
    assert_eq!(
        job["schedule"],
        json!({ "kind": "interval", "intervalMs": 60_000 })
    );
    assert_eq!(job["lockScope"], json!(format!("job:{}", schedule.name)));
}

/// The pass's timeout stops the whole host, so a pass must have ended before it
/// even when two statements at its end take all the time they may.
#[cfg(feature = "native-postgres")]
#[test]
fn a_pass_ends_before_its_timeout() {
    use crate::postgres::{DriftReconciliation, STARTING, WORKING};
    let schedule = DriftReconciliation::SCHEDULE;
    let statement = std::time::Duration::from_secs(schedule.statement_seconds.get().into());
    assert!(STARTING < WORKING);
    assert!(WORKING + 2 * statement < schedule.pass_timeout);
}

/// The decisions this crate translates. A changed one is read again before its
/// pin is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let section = |from: &str, to: &str| between(RUNTIME, from, to);
    let ends = "\n}\n";
    for (name, text, pin) in [
        (
            "reconcileConnection",
            section(
                "const RECONCILIATION_RUN_LEASE_MS",
                "  return {\n    reconcileConnection,",
            ),
            "1afcc126ec39d3781eab9e75485d2047350a24eb06e5e789a710f826d52001c0",
        ),
        (
            "reconcileDueConnections",
            section(
                "    reconcileDueConnections: async (input, contextForAccount) => {",
                "    acceptChannelDrift: ",
            ),
            "4414fa4968d53560ebc57e515783482351b4a456612f2664172b9a8dbc6d5b9a",
        ),
        (
            "deliverHealthObservations",
            section(
                "    deliverHealthObservations: async (health, contextForAccount) => {",
                "    acknowledgeHealthObservations: ",
            ),
            "634203a77cc1e68035aebc52a771a0859d577c30a082ec101ddda37bb25533d2",
        ),
        (
            "claimRun and finishRun",
            section(
                "export async function readChannelOutboundHold(",
                "/** Another change to the listing is already waiting",
            ),
            "fddb82db671b005e7fe522841bc59ae18c7d7e6d7f3fd98efa2e99e46688d315",
        ),
        (
            "writeReconciliationItems",
            section(
                "type ReconciliationItem = ",
                "async function recordSaleLine(",
            ),
            "2d2612b03fbea67ba77466082b10f8b8f8316f95961712d9b6c357edc8454796",
        ),
        (
            "the findings",
            section(
                "async function writeFinding(",
                "async function readPersistentGapFingerprints(",
            ),
            "923c1d272dda700c9813bcc014b24c8fd07be5a7238e02a6bb7438a0a89f28fb",
        ),
        (
            "the histories",
            section(
                "async function writeHealthObservation(",
                "function decisionInputFingerprint(",
            ),
            "b3dea51b5bc3de3265ea4b47a2f97fdd8265674930bb8ae23cddb18c8c9d72bb",
        ),
        (
            "enqueueDecisionRepush",
            section(
                "async function assertDecisionProjection(",
                "function assertDecisionInput(",
            ),
            "4e4a0dbee91d543c23a2ae73b6b513cff3cd0907cca7852e12b744c30ccc0258",
        ),
        (
            "safeKillSwitch",
            section("async function safeKillSwitch(", "function assertPositive("),
            "cc0cc52ea6e102ec2a40eec43f0c2f8c68caec41f8c2e0943c59f84de4408761",
        ),
        (
            "what it is given",
            between(
                include_str!("../../../../../index.ts"),
                "const reconciliation = createChannelReconciliationRuntime({",
                "const tcgplayerCsv = ",
            ),
            "2073f82a2c1f8ee6cd6aac2c8e91e88708aeeaffd83c2bd8c0543e4854273088",
        ),
        (
            "source.ts",
            SOURCE,
            "02c4f42c1181c30bae98fca48b4978c432d6ddcdd19e2edf3eac6e73e22a2b5e",
        ),
        (
            "claimed.ts",
            include_str!("../../../read-model/claimed.ts"),
            "fb2fb964dccd5c13d645d0268b266b7c131ebf63d897b1bcc9652ae2fe8cc2a6",
        ),
        (
            "readListingsInPlace",
            after(PLACED, "export async function readListingsInPlace("),
            "9c331df5dbff44e5ee29e9be56b702db14b3009f0a1ce0d069fb6fe1d8a3d6fd",
        ),
        (
            "classification.ts",
            include_str!("../../../domain/classification.ts"),
            "38b33ba9bdd3b7f312b8a394d6ad5d9cb0b97c203bbb4e991958ecfbf02b20fb",
        ),
        (
            "generation.ts",
            include_str!("../../../domain/generation.ts"),
            "932c411100dafca96502d1ce771205e78d880ce792b47ad870cb3b3469801d62",
        ),
        (
            "health.ts",
            include_str!("../../../domain/health.ts"),
            "7e6635f5db45d69cc8aa5c61d84585e1964cf584a0401062a2ad9af7935acc11",
        ),
        (
            "pair-accounting.ts",
            include_str!("../../../domain/pair-accounting.ts"),
            "df5cefe7908b9cd9a894bf6002eba9d141ee1d45a91086e932c7080a9bde8b61",
        ),
        (
            "policy.ts",
            include_str!("../../../domain/policy.ts"),
            "39a697e7a9c2d85b4aca5bebdd8aed232060d16f163726561baabbd046bbd9e2",
        ),
        (
            "settlement.ts",
            include_str!("../../../domain/settlement.ts"),
            "ebfb9758b5a32bb731766cd9313c9055d9a461e9a7f7700bfa7bef33f5eda7d7",
        ),
        (
            "snapshot-age.ts",
            include_str!("../../../domain/snapshot-age.ts"),
            "683a56db3ceb616d438b1d8e158cda01a80f1a8a28f7c0a6eba0d15fda7ac5f1",
        ),
        (
            "readAppliedListingMembership and readExtensionLiveChanges",
            between(
                EXPORTS,
                "export async function readAppliedListingMembership(",
                "export async function readStagedUploads(",
            ),
            "df9ce5ecae7bf54d6c7c96559f1e041c284841f4798f326f0ef5952c2739a72b",
        ),
        (
            "readLatestLiveSnapshotMetadata",
            between(
                EXPORTS,
                "export async function readLatestLiveSnapshotMetadata(",
                ends,
            ),
            "3c7905a707a42526f16f24388b8b688fa8429c9df767c5a7f519f3e8a39b8c78",
        ),
        (
            "readSnapshotRowsById",
            between(
                EXPORTS,
                "export async function readSnapshotRowsById(",
                "export async function readRun(",
            ),
            "58456dfecb6e33c47ccf0a0b3ca9888abe147138753fdc3c6a6cb971ed0f435e",
        ),
        (
            "mapRun and mapMember",
            between(EXPORTS, "async function mapRun(", "function basisKind("),
            "c03a60cb201ffb501cf27bed33ac5fc6d7b295033061da14f2cb9d20b370a57e",
        ),
        (
            "recorded-facts.ts",
            SALES,
            "be192090fb29b743779a32786851905af2dcac28378350125582707b26e03740",
        ),
        (
            "the job",
            between(
                JOBS,
                "channels-drift-reconciliation",
                "// TCGplayer connection housekeeping.",
            ),
            "276ec3d3cd9bcc17b2a99391cc1477d50c6466b7ab2b38fa22d50da47232b3be",
        ),
        (
            "accountScopedWorkerContext",
            between(JOBS, "export function accountScopedWorkerContext(", ends),
            "8599e906068c73d9928486a2d26f56a88a9cadea50f2c207d058fa57012b3674",
        ),
    ] {
        assert_eq!(sha256(text), pin, "{name}");
    }
}
