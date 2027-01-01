use super::*;
use crate::scopes::PRODUCT_DOMAINS;

#[test]
fn a_game_goes_by_each_of_its_names_and_by_no_other() {
    for (line, domain) in [
        ("magic: the gathering", Some("magic")),
        ("pokemon", Some("pokemon")),
        ("yu-gi-oh!", Some("yugioh")),
        ("opcg", Some("one-piece")),
        ("lorcana", Some("lorcana")),
        ("Magic", None),
        ("", None),
    ] {
        assert_eq!(game(line).map(|game| game.1), domain, "{line}");
    }
    let names: Vec<_> = GAMES.iter().flat_map(|(_, _, names)| *names).collect();
    assert_eq!(names.iter().collect::<BTreeSet<_>>().len(), names.len());
    assert!(names.iter().all(|name| folded(name) == **name));
    assert!(GAMES.iter().all(|game| PRODUCT_DOMAINS.contains(&game.1)));
}

#[test]
fn sets_are_told_by_name_and_counted() {
    let held = |line: &str, set: &str, rows| Held {
        line: line.into(),
        set: set.into(),
        rows,
    };
    let sets = sorted(File {
        sets: vec![
            held("Magic", "b", 1),
            held("magic", "A", 2),
            held("Else", "a", 3),
        ],
        rows: 6,
        text: 0,
    });
    let names: Vec<_> = sets.iter().map(|named| &*named.held.set).collect();
    assert_eq!(names, ["a", "A", "b"]);
    let mut told = Told::default();
    told.leaves(2, &sets[2], "set-unresolved", Some("magic"));
    told.leaves(0, &sets[0], "product-line-unresolved", None);
    let record = json!({ "scopeRecordId": "csr_1" });
    told.resolved.push((1, sets[1].told(record)));
    let set = |line, name, rows| json!({ "productLine": line, "setName": name, "rowCount": rows });
    let with = |mut set: Value, more: Value| {
        let more = more.as_object().unwrap().clone();
        set.as_object_mut().unwrap().extend(more);
        set
    };
    assert_eq!(
        told.answer(&sets, 6),
        json!({
            "resolved": [with(set("magic", "A", 2), json!({ "scopeRecordId": "csr_1" }))],
            "unresolved": [
                with(
                    set("Else", "a", 3),
                    json!({ "reason": "product-line-unresolved", "productDomain": null }),
                ),
                with(
                    set("Magic", "b", 1),
                    json!({ "reason": "set-unresolved", "productDomain": "magic" }),
                ),
            ],
            "totals": {
                "rows": 6, "distinctPairs": 3, "resolvedPairs": 1, "unresolvedPairs": 2,
                "resolvedRows": 2, "unresolvedRows": 4,
            },
        })
    );
}
