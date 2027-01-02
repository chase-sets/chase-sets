//! The cases of `pokemon-card-product-matching.test.ts`, and what its patterns take and leave.
use super::*;

fn card(id: i32, name: &str, number: &str) -> Card {
    Card {
        id,
        name: name.into(),
        number: Some(number.to_owned()).filter(|number| !number.is_empty()),
        rarity: None,
    }
}

/// An Item named `<number>/<variant>`.
fn item(name: &str, number: &str, variant: &str) -> Printing {
    Printing {
        item: format!("{number}/{variant}"),
        name: name.into(),
        number: number.into(),
        variant: Some(variant.into()),
    }
}

fn mew(variant: &str) -> Printing {
    item("Mew", "7", variant)
}

type Links = Vec<(String, String)>;

/// The links, and what is left out by its id.
fn found(
    cards: &[Card],
    printings: &[Printing],
    references: &[(&str, &str)],
    waiting: &[(&str, &str)],
) -> (Links, Vec<(i32, &'static str)>) {
    let references = references.iter().map(|(item, key)| Reference {
        key: (*key).into(),
        item: (*item).into(),
    });
    let known = waiting.iter().map(|(number, variant)| Finish {
        number: (*number).into(),
        variant: Some((*variant).into()),
    });
    let (references, known): (Vec<_>, Vec<_>) = (references.collect(), known.collect());
    let found = matched(cards, printings, &known, &references);
    let links = found.matches.into_iter().map(|one| (one.item, one.key));
    let left = found.left_out.into_iter();
    (
        links.collect(),
        left.map(|(at, code)| (cards[at].id, code)).collect(),
    )
}

fn links(of: &[(&str, &str)]) -> Links {
    let of = of.iter();
    of.map(|(item, key)| ((*item).into(), (*key).into()))
        .collect()
}

#[test]
fn a_card_is_found_by_its_number_and_its_name() {
    for (name, number, item_name, item_number) in [
        ("Fearow (Delta Species)", "018/101", "Fearow \u{3b4}", "18"),
        (
            "Gardevoir ex (Delta Species)",
            "093/101",
            "Gardevoir ex \u{3b4}",
            "93",
        ),
        ("Chespin", "XY01", "Chespin", "XY01"),
        (
            "Ash-Greninja EX - XY133",
            "XY133",
            "Ash-Greninja-EX",
            "XY133",
        ),
        ("Dialga (Full Art Promo)", "XY77", "Dialga", "XY77"),
        (
            "Aether Foundation Employee",
            "SV81/SV94",
            "Aether Foundation Employee",
            "SV81",
        ),
        ("Bellsprout (45)", "045/147", "Bellsprout", "45"),
        ("Raikou EX (105 Full Art)", "105/108", "Raikou-EX", "105"),
        ("Blissey (H6)", "H06/H32", "Blissey", "H6"),
        (
            "Alolan Sandshrew - 19a/145",
            "019a/145",
            "Alolan Sandshrew",
            "19a",
        ),
        (
            "Professor's Research [Professor Oak]",
            "023/025",
            "Professor's Research (Professor Oak)",
            "23",
        ),
        ("Flabebe", "083/131", "Flab\u{e9}b\u{e9}", "83"),
        // A mark that says nothing leaves the name as it is.
        ("Altaria ()", "BW48", "Altaria", "BW48"),
    ] {
        let told = found(
            &[card(1, name, number)],
            &[item(item_name, item_number, "standard")],
            &[],
            &[],
        );
        let own = format!("{item_number}/standard");
        assert_eq!(told, (links(&[(&own, "product:1")]), vec![]), "{name}");
    }
}

#[test]
fn a_card_that_is_another_or_says_more_is_left_out() {
    let printings = [
        item("Altaria", "BW48", "holofoil"),
        item("Fearow \u{3b4}", "BW49", "holofoil"),
    ];
    for (name, number, code) in [
        (
            "Altaria - BW48 (Prerelease) [Staff]",
            "BW48",
            "card-version-unknown",
        ),
        (
            "Altaria (BW48/101 Staff)",
            "BW48/101",
            "card-version-unknown",
        ),
        (
            "Altaria - BW48 (Cosmos Holo)",
            "BW48",
            "card-version-unknown",
        ),
        ("Swablu - BW48", "BW48", "card-name-differs"),
        ("Fearow", "BW49", "card-name-differs"),
        ("Altaria (Delta Species)", "BW48", "card-name-differs"),
        ("Altaria - BW47", "BW48", "card-name-differs"),
        ("Altaria", "BW50", "catalog-item-missing"),
        (
            "Altaria (Poke Ball Pattern)",
            "BW48",
            "catalog-item-missing",
        ),
        ("Altaria", "", "card-number-missing"),
        ("Altaria", " /101", "card-number-missing"),
    ] {
        let told = found(&[card(1, name, number)], &printings, &[], &[]);
        assert_eq!(told, (vec![], vec![(1, code)]), "{name}");
    }
}

#[test]
fn each_finish_has_the_key_its_own_source_gives() {
    let cards = [
        card(1, "Fearow (Delta Species)", "018/101"),
        card(2, "Mew", "007/101"),
        card(3, "Ralts", "060/101"),
    ];
    let printings = [
        item("Fearow \u{3b4}", "18", "reverse-holo"),
        item("Fearow \u{3b4}", "18", "standard"),
        mew("reverse-holo"),
        mew("holofoil"),
        item("Ralts", "60", "1st-edition"),
        item("Ralts", "60", "holofoil"),
        item("Ralts", "60", "standard"),
    ];
    let expected = links(&[
        ("18/standard", "product:1"),
        ("18/reverse-holo", "product:1:reverse-holofoil"),
        ("7/holofoil", "product:2"),
        ("7/reverse-holo", "product:2:reverse-holofoil"),
        ("60/standard", "product:3"),
        ("60/holofoil", "product:3:foil"),
        ("60/1st-edition", "product:3:1st-edition"),
    ]);
    assert_eq!(found(&cards, &printings, &[], &[]), (expected, vec![]));
}

#[test]
fn a_ball_pattern_is_a_product_of_its_own() {
    let printings = ["standard", "reverse-holo", "poke-ball", "master-ball"];
    let printings = printings.map(|variant| item("Amoonguss", "11", variant));
    let cards = [
        card(1, "Amoonguss", "011/086"),
        card(2, "Amoonguss (Poke Ball Pattern)", "011/086"),
        card(3, "Amoonguss (Master Ball Pattern)", "011/086"),
        card(
            4,
            "Amoonguss (Poke Ball Pattern) (Master Ball Pattern)",
            "011/086",
        ),
    ];
    let expected = links(&[
        ("11/standard", "product:1"),
        ("11/reverse-holo", "product:1:reverse-holofoil"),
        ("11/poke-ball", "product:2"),
        ("11/master-ball", "product:3"),
    ]);
    let told = found(&cards, &printings, &[], &[]);
    assert_eq!(told, (expected, vec![(4, "card-version-unknown")]));
}

#[test]
fn a_first_edition_beside_a_shadowless_print_gets_no_key() {
    let printings = ["standard", "shadowless", "1st-edition"];
    let printings = printings.map(|variant| item("Abra", "43", variant));
    let told = found(&[card(1, "Abra", "043/102")], &printings, &[], &[]);
    assert_eq!(told, (links(&[("43/standard", "product:1")]), vec![]));
}

#[test]
fn an_item_keeps_its_product_and_its_other_finishes_follow() {
    let printings = [mew("standard"), mew("reverse-holo")];
    let card = [card(1, "Mew", "007/101")];
    let both = [
        ("7/standard", "product:1"),
        ("7/reverse-holo", "product:1:reverse-holofoil"),
    ];
    for held in [&both[..1], &both] {
        let told = found(&card, &printings, held, &[]);
        assert_eq!(told, (links(&both), vec![]));
    }
    for (held, code) in [
        (
            ("7/standard", "product:9"),
            "catalog-item-has-another-product",
        ),
        (("elsewhere", "product:1:foil"), ELSEWHERE),
    ] {
        let told = found(&card, &printings, &[held], &[]);
        assert_eq!(told, (vec![], vec![(1, code)]));
    }
    // An Item with another one beside it means that the finishes are not all this one's.
    let held = [both[0], ("7/standard", "product:9")];
    let told = found(&card, &printings, &held, &[]);
    assert_eq!(told, (links(&both[..1]), vec![]));
}

#[test]
fn a_product_gets_no_further_finish_while_a_name_or_a_key_is_not_free() {
    let standard = mew("standard");
    let kept = ("7/standard", "product:1");
    let (own, other) = (card(1, "Mew", "007/101"), card(1, "Mewtwo", "007/101"));
    let differs = (links(&[kept]), vec![(1, NAME_DIFFERS)]);
    let named = [standard.clone(), item("Mewtwo", "7", "reverse-holo")];
    let one = std::slice::from_ref::<Card>;
    assert_eq!(found(one(&own), &named, &[kept], &[]), differs);
    let printings = [standard.clone(), mew("reverse-holo")];
    assert_eq!(found(one(&other), &printings, &[kept], &[]), differs);
    let held = [kept, ("elsewhere", "product:1:reverse-holofoil")];
    let told = found(one(&own), &printings, &held, &[]);
    assert_eq!(told, (links(&[kept]), vec![(1, ELSEWHERE)]));
    // With nothing to add, one that is linked already is not told as left out.
    let told = found(one(&other), &[standard], &[kept], &[]);
    assert_eq!(told, (links(&[kept]), vec![]));
}

#[test]
fn no_key_is_shared_where_a_finish_is_sold_by_itself() {
    let printings = [mew("standard"), mew("reverse-holo")];
    let with = |mark: &str| {
        let other = card(2, &format!("Mew ({mark})"), "007/101");
        found(&[card(1, "Mew", "007/101"), other], &printings, &[], &[])
    };
    for mark in [
        "Reverse Holofoil",
        "Reverse Holo",
        "007/101 Reverse Holo",
        "007/101 - Reverse Holo",
        "7 - Non-Holo",
        "Holo",
    ] {
        let left = vec![(2, "card-version-unknown"), (1, AMBIGUOUS)];
        assert_eq!(with(mark), (vec![], left), "{mark}");
    }
    // A promo foil is another card, and says nothing of the set's own finishes.
    assert_eq!(with("Cosmos Holo").0.len(), 2);
}

#[test]
fn a_finish_that_waits_for_its_item_keeps_the_plain_key() {
    let card = [card(1, "Mew", "007/101")];
    let linked = ("7/reverse-holo", "product:1:reverse-holofoil");
    let told = found(&card, &[mew("reverse-holo")], &[], &[("007", "standard")]);
    assert_eq!(told, (links(&[linked]), vec![]));
    let printings = [mew("reverse-holo"), mew("standard")];
    let told = found(&card, &printings, &[linked], &[]);
    let expected = links(&[linked, ("7/standard", "product:1")]);
    assert_eq!(told, (expected, vec![]));
    let first = [item("Abra", "43", "1st-edition")];
    let abra = [self::card(1, "Abra", "043/102")];
    let told = found(&abra, &first, &[], &[("43", "shadowless")]);
    assert_eq!(told, (vec![], vec![(1, "catalog-item-missing")]));
}

#[test]
fn an_ordinary_finish_that_cannot_have_the_plain_key_is_told() {
    let kept = ("7/reverse-holo", "product:1");
    let printings = [mew("standard"), mew("reverse-holo")];
    let told = found(&[card(1, "Mew", "7")], &printings, &[kept], &[]);
    assert_eq!(told, (links(&[kept]), vec![(1, ELSEWHERE)]));
}

#[test]
fn nothing_is_chosen_between_two_products_or_two_items() {
    let printings = [mew("standard"), mew("reverse-holo")];
    let twins = [
        card(1, "Mew", "007/101"),
        card(2, "Mew (Secret)", "007/101"),
    ];
    let told = found(&twins, &printings, &[], &[]);
    assert_eq!(told, (vec![], vec![(1, AMBIGUOUS), (2, AMBIGUOUS)]));
    // The second may be the reverse holofoil's own, so that finish does not get the first one's.
    let kept = ("7/standard", "product:1");
    let told = found(&twins, &printings, &[kept], &[]);
    assert_eq!(told, (links(&[kept]), vec![(2, AMBIGUOUS)]));
    let [standard, reverse] = printings;
    let duplicate = Printing {
        item: "duplicate".into(),
        ..standard.clone()
    };
    let told = found(&twins[..1], &[standard, reverse, duplicate], &[], &[]);
    assert_eq!(told, (vec![], vec![(1, "catalog-item-ambiguous")]));
}

#[test]
fn numbers_and_marks_are_read_as_the_patterns_do() {
    for (text, read) in [
        ("018/113", "18"),
        (" xy01 ", "XY1"),
        ("SV1/SV94", "SV1"),
        ("000", "0"),
        ("10a05", "10A5"),
        ("100", "100"),
        ("/5", ""),
    ] {
        assert_eq!(number(text), read, "{text}");
    }
    for (text, end) in [
        ("H06/H32 x", Some(7)),
        ("12ab", Some(3)),
        ("12/x", Some(2)),
        ("12a/", Some(3)),
        ("abc", None),
        ("", None),
    ] {
        assert_eq!(printed(text), end, "{text}");
    }
    for (text, left) in [
        ("Mew - 007/101 (x)", "Mew (x)"),
        ("Mew - 7  [x]", "Mew  [x]"),
        ("Mew - 7 x", "Mew - 7 x"),
        ("Mew - 8 - 7", "Mew - 8"),
        ("Mew - 8 (x) - 7", "Mew - 8 (x) - 7"),
        ("Mew\u{85}- 7", "Mew\u{85}- 7"),
        ("Mew\u{feff}- 7", "Mew"),
        ("Mew -7", "Mew -7"),
    ] {
        assert_eq!(without_own_number(text, "7"), left, "{text}");
    }
    let known = |text: &str| (text == "a").then_some("!");
    assert_eq!(
        with_marks("x (a)[a](b [a])((a) [(a]", known),
        "x !!(b [a])(! [(a]"
    );
    for (text, is) in [
        ("holo", true),
        ("reverse holofoil", true),
        ("cosmos holo", false),
        ("cosmos non-holo", true),
        ("a b non-holo", false),
        (" non-holo", false),
        ("#30/a - unlimited", true),
        ("- holo", true),
        ("x y - holo", false),
        ("1st edition", true),
        ("30 - ", false),
    ] {
        assert_eq!(is_finish(text), is, "{text}");
    }
}
