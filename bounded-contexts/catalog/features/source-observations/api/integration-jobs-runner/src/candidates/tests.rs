use super::{
    matching::{Finishes, Mapping, Units, Unplaced, candidates, fingerprint, id_for},
    plan::{Evidence, Import, Linked, Loaded, Plan, Stop, TOGETHER, reason, without},
    stored::{CREATED, Candidate, REFRESHED, SUPERSEDED},
    *,
};
use serde_json::json;
use std::collections::{HashMap, HashSet};

const NOW: &str = "2026-12-28T00:00:00.000Z";

/// What a provider says of a card with this number.
fn row(id: &str, number: &str) -> Row {
    Row {
        id: id.into(),
        run: Some("run".into()),
        provider: "scryfall".into(),
        external: format!("card:{id}"),
        language: "en".into(),
        hash: format!("hash-{id}-{number}"),
        profile: "cards".into(),
        version: "1".into(),
        fingerprint: "mapping".into(),
        observed_at: NOW.into(),
        normalized: Arc::new(json!({
            "kind": "magic-card-print",
            "languageCode": "en",
            "name": id,
            "setCode": "TSP",
            "cardNumber": number,
        })),
        status: "observed".into(),
        item: None,
    }
}

fn mapping() -> Mapping {
    Mapping {
        provider: "Scryfall".into(),
        unit: "unit".into(),
        scope: "scope".into(),
        line: None,
        series: None,
        set: Some("tsp".into()),
        name: Some("Time Spiral".into()),
        language: Some("en".into()),
    }
}

fn proposed(rows: &[Row]) -> Vec<Proposed> {
    let mut units = Units::default();
    units.add("scryfall", "cards", "1", "unit");
    let rows: Vec<&Row> = rows.iter().collect();
    candidates(&rows, &units, &[mapping()], &Finishes::new(), NOW).0
}

/// What the import of these rows does to candidates with these histories.
fn planned(held: Vec<(&str, Candidate)>, batch: Vec<Proposed>, rows: &[Row]) -> Result<Plan, Stop> {
    let mut loaded = Loaded::default();
    for (id, candidate) in held {
        loaded.add(id.into(), candidate);
    }
    for one in &batch {
        if loaded.of(&one.id).is_none() {
            loaded.add(one.id.clone(), Candidate::default());
        }
    }
    let rows = rows.iter().map(|row| (row.id.clone(), row.clone()));
    let import = Import {
        loaded: &loaded,
        scopes: &HashSet::from(["scope".to_owned()]),
        rows: &rows.collect::<HashMap<_, _>>(),
        evidence: &Evidence::new(),
        finishes: &Finishes::new(),
        now: NOW,
    };
    import.plan(batch)
}

/// A candidate as an import first writes it.
fn created(of: &Proposed) -> Candidate {
    let mut candidate = Candidate::default();
    let (kind, event) = candidate.refreshed(of, NOW).unwrap().unwrap();
    assert_eq!(kind, CREATED);
    candidate.follow(kind, &event).unwrap();
    candidate
}

fn reviewed(mut candidate: Candidate, how: &str) -> Candidate {
    let event = json!({ "candidateId": candidate.id, "audit": { "reason": "Why." } });
    let kind = format!("catalog.merge-candidate.{how}");
    candidate.follow(&kind, &event).unwrap();
    candidate
}

#[test]
fn a_card_is_known_by_its_identity() {
    let identity = json!({
        "scopeRecordId": "scope_tsp",
        "collectorNumber": " 7A",
        "languageCode": "EN",
        "productForm": "Magic-Card-Print ",
        "variantKey": "standard",
        "barcode": null,
    });
    let card = "sha256:4a3cc164c40542198855e4e515e5bac035e033039edd2a9e675d983139df9be2";
    let named = "sha256:115c1ff5b35a324344bf5d849cdc872d48abaa3bf556bea6ac517eb1b1a7ca3f";
    assert_eq!(fingerprint(&identity, None), card);
    assert_eq!(fingerprint(&identity, Some(" Booster Box")), named);
    assert_eq!(id_for(card), "cand_4a3cc164c40542198855e4e5");
}

#[test]
fn records_of_one_card_are_one_candidate_in_the_order_of_their_ids() {
    let of = proposed(&[row("b", "1"), row("c", "2"), row("a", "1")]);
    let mut members: Vec<Vec<&str>> = { of.iter() }
        .map(|one| {
            let members = stored::members(&one.snapshot).iter();
            members.filter_map(stored::observation).collect()
        })
        .collect();
    members.sort();
    assert_eq!(members, [vec!["a", "b"], vec!["c"]]);
    let both = of
        .iter()
        .find(|one| stored::members(&one.snapshot).len() == 2);
    let snapshot = &both.unwrap().snapshot;
    assert_eq!(snapshot["proposedCatalogItemFacts"]["name"], "a");
    assert_eq!(snapshot["conflicts"][0]["code"], "name-mismatch");
}

#[test]
fn a_record_that_two_scopes_have_is_left_out() {
    let (one, mut units) = (row("a", "1"), Units::default());
    units.add("Scryfall", " cards ", "1", "Unit");
    let other = Mapping {
        scope: "other".into(),
        ..mapping()
    };
    let count = |mappings: &[Mapping]| {
        candidates(&[&one], &units, mappings, &Finishes::new(), NOW)
            .0
            .len()
    };
    assert_eq!(count(&[mapping(), mapping()]), 1);
    assert_eq!(count(&[mapping(), other]), 0);
    assert_eq!(count(&[]), 0);
}

#[test]
fn only_its_set_places_a_card() {
    let (mut one, mut units) = (row("a", "1"), Units::default());
    units.add("scryfall", "cards", "1", "unit");
    let facts = Arc::make_mut(&mut one.normalized);
    (facts["seriesId"], facts["productLineId"]) = ("s".into(), "3".into());
    let broader = Mapping {
        set: None,
        name: None,
        ..mapping()
    };
    let series = Mapping {
        scope: "series".into(),
        series: Some("S".into()),
        ..broader.clone()
    };
    let line = Mapping {
        scope: "line".into(),
        line: Some("3".into()),
        ..broader
    };
    let by_name = Mapping {
        set: None,
        name: Some("tsp".into()),
        ..mapping()
    };
    let other = Mapping {
        scope: "other".into(),
        ..by_name.clone()
    };
    let scope = |row: &Row, mappings: &[&Mapping]| {
        let mappings: Vec<Mapping> = mappings.iter().map(|one| (*one).clone()).collect();
        let (proposed, unplaced) = candidates(&[row], &units, &mappings, &Finishes::new(), NOW);
        match proposed.as_slice() {
            [one] => Ok(plan::scope_of(&one.snapshot).to_owned()),
            _ => Err(unplaced["a"]),
        }
    };
    let set = mapping();
    assert_eq!(scope(&one, &[&series, &line, &set]), Ok("scope".into()));
    assert_eq!(scope(&one, &[&by_name, &series]), Ok("scope".into()));
    let nowhere = Err(Unplaced::Unmapped);
    for broader in [&[&series][..], &[&line], &[&series, &line], &[]] {
        assert_eq!(scope(&one, broader), nowhere);
    }
    let twice = Err(Unplaced::Ambiguous);
    assert_eq!(scope(&one, &[&series, &set, &other]), twice);
    // A series or product line that differs rules its mapping out.
    for (series, line) in [(Some("t"), None), (None, Some("4"))] {
        let elsewhere = Mapping {
            series: series.map(str::to_owned),
            line: line.map(str::to_owned),
            ..mapping()
        };
        assert_eq!(scope(&one, &[&elsewhere]), nowhere);
    }
    // Nor does a mapping place a card that says nothing of its set.
    Arc::make_mut(&mut one.normalized)["setCode"] = json!(null);
    let of_both = Mapping {
        series: Some("s".into()),
        ..mapping()
    };
    assert_eq!(scope(&one, &[&series, &of_both]), nowhere);
}

#[test]
fn what_only_its_times_would_change_is_not_written() {
    let of = proposed(&[row("a", "1")]).remove(0);
    let held = created(&of);
    let mut again = of.clone();
    Arc::make_mut(&mut again.snapshot)["membership"][0]["addedAt"] =
        "2027-01-01T00:00:00.000Z".into();
    assert_eq!(held.refreshed(&again, NOW), Ok(None));
    // A later revision of the same record is something else.
    Arc::make_mut(&mut again.snapshot)["membership"][0]["observedAt"] =
        "2027-01-01T00:00:00.000Z".into();
    let (kind, _) = held.refreshed(&again, NOW).unwrap().unwrap();
    assert_eq!(kind, REFRESHED);
    // What a reviewer put off is written once more, and what one decided is not.
    let deferred = reviewed(held.clone(), "deferred");
    assert!(deferred.refreshed(&of, NOW).unwrap().is_some());
    let words = "Terminal Catalog Merge Candidates cannot be changed.";
    for how in ["promoted", "ignored"] {
        let decided = reviewed(held.clone(), how);
        assert_eq!(decided.refreshed(&of, NOW), Err(words.into()));
        assert_eq!(decided.superseded(&["b".into()], NOW), Err(words.into()));
    }
}

#[test]
fn a_candidate_that_an_import_emptied_can_be_filled_again() {
    let mut held = created(&proposed(&[row("a", "1")])[0]);
    assert!(!held.carries_review() && !held.refuses_members());
    let successors = ["cand_1".to_owned(), "cand_2".to_owned()];
    let (kind, event) = held.superseded(&successors, NOW).unwrap();
    assert_eq!(kind, SUPERSEDED);
    assert_eq!(event["releasedObservationIds"], json!(["a"]));
    let words =
        "Superseded after a repeat import re-keyed its Source Observations into cand_1, cand_2.";
    assert_eq!(event["reason"], words);
    held.follow(kind, &event).unwrap();
    assert!(held.members().is_empty() && !held.refuses_members());
    // One that a reviewer has worked on, or that was emptied by hand, cannot.
    let marked = reviewed(held.clone(), "marked-stale");
    assert!(marked.refuses_members());
    assert!(reviewed(held, "deferred").refuses_members());
}

#[test]
fn cards_that_trade_places_are_written_at_once() {
    let before = proposed(&[row("a", "1"), row("b", "2"), row("c", "3")]);
    let held = before.iter().map(|one| (one.id.as_str(), created(one)));
    let held: Vec<_> = held.collect();
    let now = [row("a", "2"), row("b", "3"), row("c", "3"), row("d", "4")];
    let plan = planned(held, proposed(&now), &now).unwrap();
    let kinds = |writes: &[plan::Write]| {
        let mut kinds: Vec<_> = writes.iter().map(|write| write.kind).collect();
        kinds.sort_unstable();
        kinds
    };
    let [together] = plan.together.as_slice() else {
        panic!("one exchange");
    };
    assert_eq!(kinds(together), [REFRESHED, REFRESHED, SUPERSEDED]);
    assert_eq!(kinds(&plan.apart), [CREATED]);
    assert!(together.iter().all(|write| write.version == 1));
}

/// Cards `0..count`, each with the number of the one `by` places on among those of its group.
fn shifted(count: usize, group: usize, by: usize) -> Vec<Row> {
    let number = |at: usize| at / group * group + (at % group + by) % group;
    let of = (0..count).map(|at| row(&format!("c{at}"), &format!("n{}", number(at))));
    of.collect()
}

#[test]
fn only_those_that_exchange_cards_wait_for_each_other() {
    let exchanged = |count, group| {
        let before = proposed(&shifted(count, group, 0));
        let held = before.iter().map(|one| (one.id.as_str(), created(one)));
        let now = shifted(count, group, 1);
        planned(held.collect(), proposed(&now), &now)
    };
    let plan = exchanged(12, 3).unwrap();
    let sizes: Vec<_> = plan.together.iter().map(Vec::len).collect();
    assert_eq!((sizes, plan.apart.len()), (vec![3; 4], 0));

    // Many small exchanges are as good as few. One that is too large is refused whole.
    assert!(exchanged(TOGETHER * 2, 2).is_ok());
    assert!(exchanged(TOGETHER, TOGETHER).is_ok());
    let most = TOGETHER + 1;
    let words = format!(
        "This import would hand Source Observations over between {most} Catalog Merge Candidates at once, and at most 125 can change together; import failed closed."
    );
    assert_eq!(exchanged(most, most), Err(Stop::Refused(words)));
}

#[test]
fn two_products_cannot_go_on_as_one() {
    // Both were one product before their names told them apart.
    let boxed = |id: &str, name: Option<&str>| {
        let mut row = row(id, "");
        row.normalized = Arc::new(json!({
            "kind": "box",
            "languageCode": "en",
            "name": name,
            "setCode": "tsp",
            "sealedProductForm": name.map(|_| "box"),
            "productForm": "box",
        }));
        row
    };
    let before = proposed(&[boxed("a", None)]);
    let held = vec![(before[0].id.as_str(), created(&before[0]))];
    let now = [boxed("a", Some("Box")), boxed("b", None)];
    let refused = planned(held, proposed(&now), &now);
    let words = format!(
        "Catalog Merge Candidate {} would receive two identities in one import; a supported review transition is needed; import failed closed.",
        before[0].id
    );
    assert_eq!(refused, Err(Stop::Refused(words)));
}

#[test]
fn an_outcome_says_what_is_in_no_candidate() {
    let of = |why: &[Unplaced]| {
        let of = why.iter().enumerate();
        without(5, &of.map(|(id, why)| (id.to_string(), *why)).collect())
    };
    use Unplaced::{Ambiguous, Held, Nameless, Unmapped};
    assert_eq!(of(&[]), None);
    assert_eq!(
        of(&[Ambiguous]).unwrap(),
        "1 of 5 imported products got no merge candidate: 1 matches more than one Catalog scope."
    );
    assert_eq!(
        of(&[Nameless, Unmapped, Ambiguous, Unmapped, Ambiguous]).unwrap(),
        "5 of 5 imported products got no merge candidate: 2 match no accepted scope mapping; 2 match more than one Catalog scope; 1 has no language."
    );
    assert_eq!(
        of(&[Held, Nameless]).unwrap(),
        "2 of 5 imported products got no merge candidate: 1 has no language; 1 has a finish that a reviewed card already holds."
    );
    assert_eq!(
        of(&[Held, Held]).unwrap(),
        "2 of 5 imported products got no merge candidate: 2 have a finish that a reviewed card already holds."
    );
}

/// What TCGdex says of card 7 in this finish, with the product it is sold as.
fn card(id: &str, finish: &str, label: &str, product: &str) -> Row {
    let mut row = row(id, "7");
    row.provider = "tcgdex".into();
    row.hash = format!("hash-{finish}");
    row.normalized = Arc::new(json!({
        "kind": "pokemon-card",
        "languageCode": "en",
        "name": "Pikachu",
        "expansionId": "TSP",
        "cardNumber": "7",
        "cardVariantKey": finish,
        "cardVariantLabel": label,
        "externalCatalogItemReferences": [{ "providerKey": "tcgplayer", "externalKey": product }],
    }));
    row
}

fn standard(id: &str) -> Row {
    card(id, "standard", "Standard Set", "product:1")
}

fn foil(id: &str) -> Row {
    card(id, "holofoil", "Standard Set Foil", "product:2")
}

fn of_tcgdex(rows: &[Row], finishes: &Finishes) -> (Vec<Proposed>, HashMap<String, Unplaced>) {
    let mut units = Units::default();
    units.add("tcgdex", "cards", "1", "unit");
    let rows: Vec<&Row> = rows.iter().collect();
    let of = Mapping {
        provider: "tcgdex".into(),
        ..mapping()
    };
    candidates(&rows, &units, &[of], finishes, NOW)
}

#[test]
fn a_reviewed_card_keeps_its_finish_when_tcgdex_learns_another() {
    let before = standard("a");
    let (first, _) = of_tcgdex(std::slice::from_ref(&before), &Finishes::new());
    let id = first[0].id.clone();
    let scopes = HashSet::from(["scope".to_owned()]);
    // The old print is recorded anew, and so waits for the reviewed card to have its new finish.
    let now = [foil("a"), standard("b")];
    let rows = now.iter().map(|row| (row.id.clone(), row.clone()));
    let rows: HashMap<_, _> = rows.collect();
    let import = |held: Candidate| {
        let mut loaded = Loaded::default();
        loaded.add(id.clone(), held);
        let finishes = loaded.held_finishes(&scopes, &rows);
        let (batch, unplaced) = of_tcgdex(&now, &finishes);
        for one in &batch {
            if loaded.of(&one.id).is_none() {
                loaded.add(one.id.clone(), Candidate::default());
            }
        }
        let said = Some(vec![before.normalized.clone()]);
        let import = Import {
            loaded: &loaded,
            scopes: &scopes,
            rows: &rows,
            evidence: &Evidence::from([((id.clone(), "a".to_owned()), said)]),
            finishes: &finishes,
            now: NOW,
        };
        (import.plan(batch).unwrap(), unplaced)
    };

    let mut applied = reviewed(created(&first[0]), "promoted");
    let event = json!({ "catalogItemId": "item" });
    let kind = "catalog.merge-candidate.promotion-applied";
    applied.follow(kind, &event).unwrap();
    // One that a reviewer put off holds its finish as well.
    let deferred = reviewed(created(&first[0]), "deferred");
    for (held, items) in [(applied, vec!["item"]), (deferred, vec![])] {
        let (plan, unplaced) = import(held);
        assert_eq!(unplaced, HashMap::from([("b".into(), Unplaced::Held)]));
        assert!(plan.together.is_empty() && plan.apart.is_empty());
        assert_eq!((plan.changed, plan.pending), (1, 0));
        let of: Vec<&str> = plan.refreshes.iter().map(|of| of.item.as_str()).collect();
        assert_eq!(of, items);
    }

    // Nobody looked at this one yet, so both prints are as TCGdex says.
    let (plan, unplaced) = import(created(&first[0]));
    assert_eq!((unplaced.len(), plan.changed), (0, 0));
    let writes: Vec<_> = plan
        .together
        .concat()
        .into_iter()
        .chain(plan.apart)
        .collect();
    assert_eq!(writes.len(), 2);
}

#[test]
fn a_card_whose_finish_nobody_knows_waits() {
    let unknown = card(
        "a",
        "unknown-finish",
        "Unclassified Variant - Unknown Finish",
        "product:1",
    );
    for (row, codes) in [(foil("a"), json!([])), (unknown, json!(["unknown-finish"]))] {
        let (of, _) = of_tcgdex(&[row], &Finishes::new());
        let conflicts = of[0].snapshot["conflicts"].as_array().unwrap().iter();
        let told: Value = conflicts.map(|of| of["code"].clone()).collect();
        assert_eq!(told, codes);
    }
}

#[test]
fn an_outcome_says_what_became_of_reviewed_candidates() {
    let of = |linked, already, refused| Linked {
        linked,
        already,
        refused,
    };
    assert_eq!(reason(0, of(1, 1, 1), 1), None);
    assert_eq!(
        reason(1, of(0, 3, 0), 0).unwrap(),
        "1 reviewed Catalog Merge Candidate kept its decision although provider evidence changed. No reviewed Catalog Item facts or identity were rewritten; non-additive evidence remains preserved under the reviewed decision."
    );
    assert_eq!(
        reason(2, of(1, 2, 1), 2).unwrap(),
        "2 reviewed Catalog Merge Candidates kept their decisions although provider evidence changed. 1 additive external Catalog Item reference was linked to its promoted Catalog Item; 2 external Catalog Item references were already linked to promoted Catalog Items; 2 new external Catalog Item references will be linked on the next import after their candidate promotions are applied; 1 external Catalog Item reference could not be linked because its Catalog Item cannot be modified; reviewed Catalog Item facts and identity were not rewritten."
    );
}
