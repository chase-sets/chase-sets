//! Listings made outside the Inventory API, as `legacy-listings.test.ts` has them.
use super::links::{Check, offer, scope};
use crate::{
    Refusal,
    census::{Census, Graded, Item, Listing},
    matching::{Action, LegacyRow, Matched, Scan, Stock},
    offers::Observed,
    sha256,
};
use std::slice::from_ref;

fn stock(item: &str, product: Option<&str>, change: impl FnOnce(&mut Stock)) -> Stock {
    let mut stock = Stock {
        listing_id: format!("listing-{item}"),
        item_id: item.into(),
        product: product.map(str::to_owned),
        revision: "1".into(),
        location: "store".into(),
        graded: false,
        certificate: None,
        quantity: 1,
        price_usd: Some("14.00".into()),
        title: format!("Card {item}"),
        subtitle: None,
        unnamed_grader: None,
        condition: Some("LIKE_NEW".into()),
        publish_quantity: 1,
    };
    change(&mut stock);
    stock
}

fn of(item: &str, product: &str) -> Stock {
    stock(item, Some(product), |_| {})
}

fn graded(item: &str, product: Option<&str>, certificate: &str) -> Stock {
    stock(item, product, |it| {
        it.graded = true;
        it.certificate = Some(certificate.into());
    })
}

pub fn listing(id: &str, change: impl FnOnce(&mut Listing)) -> Listing {
    let mut listing = Listing {
        listing_id: id.into(),
        title: Some(format!("Seller Hub {id}")),
        format: Some("FIXED_PRICE".into()),
        marketplace: Some("EBAY_US".into()),
        on_hold: false,
        lot_size: None,
        items: vec![Item {
            variation: Some(sha256(&format!("sku-{id}"))),
            product: Some(format!("epid-{id}")),
            quantity: Some(1),
            price_usd: Some("10.00".into()),
            condition: None,
            certificate: None,
            graded: Graded::None,
        }],
    };
    change(&mut listing);
    listing
}

fn selling(id: &str, change: impl FnOnce(&mut Item)) -> Listing {
    listing(id, |it| change(&mut it.items[0]))
}

fn plain(id: &str) -> Listing {
    listing(id, |_| {})
}

fn slab(id: &str, certificate: &str) -> Listing {
    selling(id, |it| {
        it.certificate = Some(certificate.into());
        it.graded = Graded::Complete;
    })
}

fn check<'a>(
    offers: &'a [Observed],
    stock: &'a [Stock],
    census: &'a Census,
    previous: Option<&'a Scan>,
) -> Check<'a> {
    Check {
        scope: scope(),
        offers,
        stock,
        previous,
        census,
        open: Vec::new(),
    }
}

fn scan(offers: &[Observed], stock: &[Stock], listings: &[Listing]) -> Matched {
    check(offers, stock, &Census::Complete(listings.into()), None).scan()
}

fn rows(found: &Matched) -> &[LegacyRow] {
    &found.screen.legacy.rows
}

fn blockers(found: &Matched) -> Vec<Option<&'static str>> {
    let rows = rows(found).iter();
    // Exactly what nothing stops can be chosen.
    rows.inspect(|row| assert_eq!(row.blocker.is_none(), row.adopt_key.is_some()))
        .map(|row| row.blocker)
        .collect()
}

#[test]
fn a_listing_is_held_and_never_linked_and_says_why_it_stays() {
    let two = listing("multi", |it| {
        let [a, b] = [plain("a"), plain("b")].map(|mut it| it.items.remove(0));
        it.items = vec![a, b];
    });
    let listings = [
        plain("ok"),
        listing("auction", |it| it.format = Some("AUCTION".into())),
        listing("gb", |it| it.marketplace = Some("EBAY_GB".into())),
        listing("held", |it| it.on_hold = true),
        listing("lot", |it| it.lot_size = Some(4)),
        selling("label", |it| it.variation = None),
        two,
        selling("price", |it| it.price_usd = None),
        selling("slab", |it| {
            it.certificate = Some("9".into());
            it.graded = Graded::Partial;
        }),
        selling("count", |it| it.quantity = Some(0)),
    ];
    let stock = [of("mine", "epid-ok"), of("free", "other")];
    let found = scan(&[], &stock, &listings);
    assert_eq!(found.scan.held_items, ["mine"]);
    assert!(!found.scan.unidentified && found.screen.held);
    assert_eq!(found.scan.legacy.as_deref(), Some("complete"));
    assert_eq!((found.scan.assigned.len(), found.ended.len()), (0, 0));
    let held = [
        "a", "auction", "b", "count", "gb", "held", "label", "lot", "price", "slab",
    ];
    assert_eq!(
        found.scan.held_products,
        held.map(|id| format!("epid-{id}"))
    );
    assert_eq!(
        blockers(&found),
        [
            None,
            Some("format"),
            Some("marketplace"),
            Some("on-hold"),
            Some("lot"),
            Some("missing-sku"),
            Some("variations"),
            Some("price"),
            Some("grading"),
            Some("quantity"),
        ]
    );
    let first = &rows(&found)[0];
    assert_eq!(first.title.as_deref(), Some("Seller Hub ok"));
    assert_eq!((first.matches, first.items), (1, 1));
    assert_eq!((rows(&found)[6].items, rows(&found)[6].quantity), (2, None));
    assert_eq!(found.screen.legacy.adoptable, 1);
    // One that is gone is never read as a sale.
    let none = Census::Complete(Vec::new());
    let gone = check(&[], &stock, &none, Some(&found.scan)).scan();
    assert_eq!(gone.ended, []);
    assert!(gone.scan.held_items.is_empty() && gone.scan.held_products.is_empty());
}

#[test]
fn an_item_id_as_its_sku_names_a_copy_and_anything_unknown_is_asked_about() {
    let census = Census::Complete(vec![
        selling("own", |it| {
            it.product = None;
            it.variation = Some(sha256("item-x"));
        }),
        selling("unknown", |it| it.product = None),
    ]);
    let stock = [stock("item-x", None, |_| {})];
    let found = check(&[], &stock, &census, None).scan();
    let kinds = |found: &Matched| rows(found).iter().map(|row| row.found).collect::<Vec<_>>();
    assert_eq!(kinds(&found), ["matched", "unknown"]);
    assert_eq!(found.scan.held_items, ["item-x"]);
    assert!(found.scan.held_products.is_empty() && found.scan.unidentified);
    assert!(found.screen.unknown == 1 && found.screen.can_review);
    let answer = Action::Review {
        proof: found.scan.proof.clone(),
        choices: Vec::new(),
        confirm_unknown: true,
    };
    let confirmed = check(&[], &stock, &census, Some(&found.scan)).does(&answer);
    let confirmed = confirmed.unwrap();
    assert_eq!(kinds(&confirmed), ["matched", "unmatched"]);
    assert!(!confirmed.scan.unidentified);
    let next = check(&[], &stock, &census, Some(&confirmed.scan)).scan();
    assert!(!next.scan.unidentified);
}

#[test]
fn the_seller_answers_for_one_unknown_listing_outside_alone() {
    let unknown = |id| selling(id, |it| it.product = None);
    let census = Census::Complete(vec![unknown("first"), unknown("second")]);
    let stock = [stock("item-x", None, |_| {})];
    let asked = check(&[], &stock, &census, None).scan();
    let keys = |found: &Matched| -> Vec<Option<String>> {
        rows(found)
            .iter()
            .map(|row| row.dismiss_key.clone())
            .collect()
    };
    let kinds = |found: &Matched| rows(found).iter().map(|row| row.found).collect::<Vec<_>>();
    let asked_by = keys(&asked);
    let [Some(first), Some(second)] = &asked_by[..] else {
        panic!("{:?}", rows(&asked));
    };
    assert_ne!(first, second);
    let answer = |prior: &Matched, choices: &[&String], confirm_unknown| {
        let action = Action::Review {
            proof: prior.scan.proof.clone(),
            choices: choices.iter().map(|key| (*key).clone()).collect(),
            confirm_unknown,
        };
        check(&[], &stock, &census, Some(&prior.scan)).does(&action)
    };
    let one = answer(&asked, &[first], false).unwrap();
    assert_eq!(kinds(&one), ["unmatched", "unknown"]);
    assert_eq!(keys(&one), [None, Some(second.clone())]);
    assert!(one.scan.unidentified && one.screen.can_review && one.screen.held);
    assert_eq!(one.screen.unknown, 1);
    let next = check(&[], &stock, &census, Some(&one.scan)).scan();
    assert_eq!(next.screen.unknown, 1);
    assert!(!answer(&one, &[second], false).unwrap().scan.unidentified);
    assert!(!answer(&asked, &[first], true).unwrap().scan.unidentified);
    // The same answer sent twice changes nothing, and one that fits no listing is refused.
    assert_eq!(answer(&one, &[first], false).unwrap().scan, one.scan);
    let none = answer(&one, &[&sha256("another listing")], false);
    assert_eq!(none, Err(Refusal::GenerationConflict));
    // Without the right to change anything at eBay there is no answer to give.
    let mut reading = check(&[], &stock, &census, None);
    reading.scope.writable = false;
    assert_eq!(keys(&reading.scan()), [None, None]);
}

#[test]
fn a_slab_is_known_by_its_certificate_whatever_else_ebay_says() {
    let listings = [slab("graded", "777")];
    let stock_of = |change: fn(&mut Stock)| {
        let mut first = graded("slab-777", None, "777");
        change(&mut first);
        [first, graded("slab-778", None, "778")]
    };
    let found = scan(&[], &stock_of(|_| {}), &listings);
    assert_eq!(found.scan.held_items, ["slab-777"]);
    assert!(found.scan.held_products.is_empty() && !found.scan.unidentified);
    assert_eq!((rows(&found)[0].matches, blockers(&found)), (1, vec![None]));
    // A move is one way: a grade eBay does not have could never be linked afterwards.
    let unknown = scan(&[], &stock_of(|it| it.condition = None), &listings);
    assert_eq!(rows(&unknown)[0].found, "matched");
    assert_eq!(blockers(&unknown), [Some("stock")]);
}

#[test]
fn a_listing_never_moves_onto_a_copy_in_another_condition() {
    let grade = |grader: &str, grade: &str| {
        format!(r#"["LIKE_NEW",["27501","{grader}"],["27502","{grade}"]]"#)
    };
    let [psa, bgs] = [grade("275010", "275020"), grade("275013", "275022")];
    let copy = |item: &str, condition: &str| Stock {
        condition: Some(condition.into()),
        ..graded(item, None, "777")
    };
    let mut listed = slab("bgs", "777");
    listed.items[0].condition = Some(bgs.clone());
    let listed = [listed];
    let only = scan(&[], &[copy("psa", &psa)], &listed);
    assert_eq!(blockers(&only), [Some("stock")]);
    // Either copy could be the one on eBay, so both are held while the exact one can move.
    let both = scan(&[], &[copy("psa", &psa), copy("bgs", &bgs)], &listed);
    assert_eq!(both.scan.held_items, ["bgs", "psa"]);
    assert_eq!((rows(&both)[0].matches, blockers(&both)), (2, vec![None]));

    let raw = |value: &str| format!(r#"["USED_VERY_GOOD",["40001","{value}"]]"#);
    let blocker = |stocked: &str, listed: Option<String>| {
        let copy = stock("raw", Some("epid-raw"), |it| {
            it.condition = Some(stocked.into());
        });
        let listing = selling("raw", |it| it.condition = listed);
        blockers(&scan(&[], &[copy], &[listing]))[0]
    };
    assert_eq!(blocker(&raw("400010"), Some(raw("400010"))), None);
    assert_eq!(blocker(&raw("400010"), Some(raw("400015"))), Some("stock"));
    assert_eq!(blocker(&raw("400010"), None), Some("stock"));
    assert_eq!(blocker("NEW", None), None);
}

#[test]
fn a_listing_moves_onto_a_slab_only_where_its_title_names_the_grader() {
    let copy = Stock {
        unnamed_grader: Some("chc_seed_grading_company_ags"),
        ..graded("ags", None, "777")
    };
    for (title, blocker) in [
        ("Dragonite AGS 9", None),
        ("Dragonite FCG 9", Some("stock")),
        ("Dragonite 9", Some("stock")),
    ] {
        let mut listed = slab("other", "777");
        listed.title = Some(title.into());
        listed.items[0].condition = Some("LIKE_NEW".into());
        let found = scan(&[], std::slice::from_ref(&copy), &[listed]);
        assert_eq!(blockers(&found), [blocker], "{title}");
    }
}

#[test]
fn one_slab_listed_in_both_places_is_a_duplicate() {
    let offers = [offer(|it| {
        it.certificate = Some("777".into());
        it.product = Some("epid-slab".into());
    })];
    let found = scan(&offers, &[], &[slab("dup", "777")]);
    assert_eq!(found.screen.rows[0].status, "duplicate");
    assert_eq!(blockers(&found), [Some("duplicate")]);
}

#[test]
fn what_the_inventory_api_shows_is_not_outside_it() {
    let (offers, stock) = ([offer(|_| {})], [of("item", "567")]);
    let none = scan(&offers, &stock, &[]);
    let shown = scan(&offers, &stock, &[plain("123")]);
    assert_eq!(
        (rows(&shown).len(), &shown.scan.proof),
        (0, &none.scan.proof)
    );
    let unasked = check(&offers, &stock, &Census::NeedsAccess, None).scan();
    assert_eq!(unasked.scan.proof, none.scan.proof);
    assert_eq!(unasked.scan.legacy.as_deref(), Some("needs-access"));
    assert!(unasked.screen.held);
}

#[test]
fn a_title_the_inventory_api_does_not_give_is_the_searchs() {
    let stock = [of("mine", "567")];
    let called = |title: Option<&str>| listing("123", |it| it.title = title.map(str::to_owned));
    let shown = |own: Option<&str>, census: &Census| {
        let offers = [offer(|it| it.title = own.map(str::to_owned))];
        let found = check(&offers, &stock, census, None).scan();
        (found.screen.rows[0].title.clone(), found.scan.proof)
    };
    let complete = |listing: Listing| Census::Complete(vec![listing]);
    let there = complete(called(Some("Dragonite 4/102")));
    for (own, census, title) in [
        (None, &there, Some("Dragonite 4/102")),
        (Some("Dragonite"), &there, Some("Dragonite")),
        (None, &complete(called(None)), None),
        (None, &complete(plain("124")), None),
        (None, &Census::Unreadable, None),
        (None, &Census::NeedsAccess, None),
    ] {
        assert_eq!(shown(own, census).0.as_deref(), title, "{own:?} {census:?}");
    }
    // What the seller reviewed does not depend on it.
    let renamed = complete(called(Some("Another")));
    assert_eq!(shown(None, &there).1, shown(None, &renamed).1);
}

#[test]
fn only_what_the_seller_chose_from_what_they_saw_moves() {
    let listings = [
        plain("ok"),
        listing("auction", |it| it.format = Some("AUCTION".into())),
    ];
    let census = Census::Complete(listings.into());
    let stock = [of("mine", "epid-ok")];
    let first = check(&[], &stock, &census, None).scan();
    let key = rows(&first)[0].adopt_key.clone().unwrap();
    let adopt = |proof: &str, choice: &str, census: &Census, writable: bool| {
        let mut next = check(&[], &stock, census, Some(&first.scan));
        next.scope.writable = writable;
        next.does(&Action::Adopt {
            proof: proof.into(),
            choices: vec![choice.into()],
        })
    };
    let proof = first.scan.proof.as_str();
    let chosen = adopt(proof, &key, &census, true).unwrap();
    assert_eq!((chosen.adopt, chosen.approved), (vec!["ok".into()], vec![]));
    assert_eq!(chosen.scan.proof, proof);
    let conflict = Err(Refusal::GenerationConflict);
    assert_eq!(adopt(&"f".repeat(64), &key, &census, true), conflict);
    assert_eq!(adopt(proof, &"e".repeat(64), &census, true), conflict);
    assert_eq!(adopt(proof, &key, &census, false), conflict);
    let changed = selling("ok", |it| it.price_usd = Some("11.00".into()));
    let changed = Census::Complete(vec![changed]);
    assert_eq!(adopt(proof, &key, &changed, true), conflict);
    let again = check(&[], &stock, &census, None).scan();
    assert_eq!(rows(&again)[0].adopt_key.as_ref(), Some(&key));
    let mut reading = check(&[], &stock, &census, None);
    reading.scope.writable = false;
    assert_eq!(rows(&reading.scan())[0].adopt_key, None);
}

/// eBay may still move it, so that comes before every other reason why it stays.
#[test]
fn a_listing_that_may_just_have_moved_is_held_and_not_offered_again() {
    let listings = [
        plain("ok"),
        listing("auction", |it| it.format = Some("AUCTION".into())),
        plain("other"),
    ];
    let census = Census::Complete(listings.into());
    let stock = [of("mine", "epid-ok"), of("theirs", "epid-other")];
    let before = check(&[], &stock, &census, None).scan();
    let mut next = check(&[], &stock, &census, None);
    next.open = vec!["ok".into(), "auction".into(), "gone".into()];
    let found = next.scan();
    let open = Some("move-open");
    assert_eq!(blockers(&before), [None, Some("format"), None]);
    assert_eq!(blockers(&found), [open, open, None]);
    // Nothing else about it changes, and the scan does not say it either.
    assert_eq!(found.scan, before.scan);
    assert_eq!(found.scan.held_items, ["mine", "theirs"]);
}

#[test]
fn a_moved_listing_links_despite_the_location_ebay_made_for_it() {
    let stock = [of("item", "567")];
    let moved = [offer(|it| it.location = Some("ebay-created".into()))];
    assert_eq!(scan(&moved, &stock, &[]).screen.linked, 0);
    let adopted = Scan {
        adopted: vec!["123".into()],
        ..scan(&[], &stock, &[plain("123")]).scan
    };
    let none = Census::Complete(Vec::new());
    let next = check(&moved, &stock, &none, Some(&adopted)).scan();
    assert_eq!(
        (next.screen.linked, &next.scan.adopted),
        (1, &adopted.adopted)
    );
    // What eBay is asked to move is known once, in the order the incumbent keeps it in.
    let asked = next
        .scan
        .moving(&["99".into(), "1000".into(), "123".into()]);
    assert_eq!(asked.adopted, ["1000", "123", "99"]);
    let unmoved = Scan {
        adopted: next.scan.adopted.clone(),
        ..asked
    };
    assert_eq!(unmoved, next.scan);
    // Once it is gone from both reads, so is the mark.
    let gone = check(&[], &stock, &none, Some(&next.scan)).scan();
    assert!(gone.scan.adopted.is_empty());
    let stored = serde_json::to_value(&gone.scan).unwrap();
    assert_eq!(stored.get("adopted"), None);
}

#[test]
fn nothing_that_is_live_elsewhere_moves() {
    let stock = [of("one", "epid-a"), of("two", "epid-b")];
    let twice = Some("listed-twice");
    // The same SKU, the same product under another listing, or the same copy by its item ID.
    for offer in [
        offer(|it| it.variation = sha256("sku-a")),
        offer(|it| it.product = Some("epid-a".into())),
        offer(|it| {
            it.product = None;
            it.variation = sha256("one");
        }),
    ] {
        assert_eq!(blockers(&scan(&[offer], &stock, &[plain("a")])), [twice]);
    }
    for second in [
        selling("b", |it| it.product = Some("epid-a".into())),
        selling("b", |it| it.variation = Some(sha256("sku-a"))),
    ] {
        let found = scan(&[], &stock, &[plain("a"), second]);
        assert_eq!(blockers(&found), [twice, twice]);
    }
    let found = scan(&[offer(|_| {})], &stock, &[plain("a"), plain("b")]);
    assert_eq!(blockers(&found), [None, None]);
}

#[test]
fn two_slabs_of_one_product_are_two_cards() {
    let stock = [
        graded("psa-1", Some("epid-a"), "111"),
        graded("psa-2", Some("epid-a"), "222"),
    ];
    let mut second = slab("b", "222");
    second.items[0].product = Some("epid-a".into());
    let found = scan(&[], &stock, &[slab("a", "111"), second.clone()]);
    assert_eq!(blockers(&found), [None, None]);
    // One that states no certificate could be either of them.
    second.items[0].certificate = None;
    let found = scan(&[], &stock, &[slab("a", "111"), second]);
    assert_eq!(blockers(&found)[0], Some("listed-twice"));
}

#[test]
fn a_product_the_seller_does_not_have_is_held() {
    let found = scan(&[], &[of("other", "epid-other")], &[plain("unknown")]);
    assert_eq!(
        (rows(&found)[0].found, rows(&found)[0].matches),
        ("missing", 0)
    );
    assert_eq!(blockers(&found), [Some("unmatched")]);
    assert_eq!(found.scan.held_products, ["epid-unknown"]);
    assert!(!found.scan.unidentified && found.screen.held);
    assert_eq!(found.screen.unknown, 0);
    let unnamed = scan(&[], &[], &[selling("x", |it| it.product = None)]);
    assert_eq!(rows(&unnamed)[0].found, "unknown");
    assert_eq!(blockers(&unnamed), [Some("unmatched")]);
}

#[test]
fn a_copy_in_another_number_or_grade_is_not_this_one() {
    let two = stock("one", Some("epid-a"), |it| it.quantity = 2);
    for (stock, listing) in [
        (two, plain("a")),
        (of("one", "epid-a"), slab("a", "55")),
        (graded("one", Some("epid-a"), "56"), slab("a", "55")),
    ] {
        let found = scan(&[], &[stock], &[listing]);
        assert_eq!(
            (rows(&found)[0].matches, blockers(&found)),
            (1, vec![Some("stock")])
        );
    }
}

#[test]
fn nothing_moves_when_the_list_was_not_read() {
    let stock = [of("one", "epid-a")];
    for (census, status) in [
        (Census::Unreadable, "unreadable"),
        (Census::Deferred, "deferred"),
    ] {
        let found = check(&[], &stock, &census, None).scan();
        assert_eq!((rows(&found).len(), found.screen.legacy.adoptable), (0, 0));
        assert_eq!(found.screen.legacy.census, status);
        assert_eq!(found.scan.legacy.as_deref(), Some(status));
        assert!(found.screen.held);
        let adopt = Action::Adopt {
            proof: found.scan.proof.clone(),
            choices: vec![sha256("x")],
        };
        let refused = check(&[], &stock, &census, Some(&found.scan)).does(&adopt);
        assert_eq!(refused, Err(Refusal::GenerationConflict));
    }
}

#[test]
fn what_is_outside_counts_in_the_incumbents_text() {
    let scope =
        r#"{"connectionId":"conn","bindingId":"seller","setupGeneration":2,"writable":true}"#;
    let sku = sha256("sku-ok");
    let listed = format!(
        r#"{{"listingId":"ok","title":"Seller Hub ok","format":"FIXED_PRICE","marketplace":"EBAY_US","onHold":false,"lotSize":null,"items":[{{"variation":"{sku}","product":"epid-ok","quantity":1,"priceUsd":"10.00","condition":null,"certificate":null,"graded":"none"}}]}}"#
    );
    let copy = r#"{"listingId":"listing-mine","itemId":"mine","product":"epid-ok","revision":"1","location":"store","graded":false,"certificate":null,"quantity":1,"priceUsd":"14.00","title":"Card mine","subtitle":null,"condition":"LIKE_NEW","publishQuantity":1}"#;
    let snapshot = sha256(&format!(r#"[{scope},[],[{copy}],[{listed}],[]]"#));
    let found = scan(&[], &[of("mine", "epid-ok")], &[plain("ok")]);
    let key = sha256(&format!(r#"["{snapshot}","adopt","ok"]"#));
    assert_eq!(rows(&found)[0].adopt_key, Some(key));
    assert_eq!(
        found.scan.proof,
        sha256(&format!(r#"["{snapshot}",[],[]]"#))
    );
    // What a listing that names nothing is left alone by.
    let unnamed = selling("ok", |it| it.product = None);
    let census = Census::Complete(vec![unnamed]);
    let first = check(&[], &[], &census, None).scan().scan;
    let answer = Action::Review {
        proof: first.proof.clone(),
        choices: Vec::new(),
        confirm_unknown: true,
    };
    let left = check(&[], &[], &census, Some(&first)).does(&answer);
    let listed = listed.replace(r#""epid-ok""#, "null");
    let dismissal = sha256(&format!(r#"["legacy",{listed}]"#));
    assert_eq!(left.unwrap().scan.dismissed, from_ref(&dismissal));
    // Beside an offer whose title only the search has, each is answered for by its own key.
    let titled = listing("123", |it| it.title = Some("Card A".into()));
    let unnamed = selling("ok", |it| it.product = None);
    let census = Census::Complete(vec![titled, unnamed]);
    let offers = [offer(|it| {
        it.title = None;
        it.product = None;
    })];
    let asked = check(&offers, &[], &census, None).scan();
    let nameless = serde_json::to_string(&offers[0].offer).unwrap();
    let snapshot = sha256(&format!(
        r#"[{scope},[{nameless}],[],[{listed}],[],{{"shownTitles":[["900","Card A"]]}}]"#
    ));
    let key = sha256(&format!(
        r#"["{snapshot}","dismiss-unknown","{dismissal}"]"#
    ));
    assert_eq!(rows(&asked)[0].dismiss_key, Some(key));
    let dismissal = sha256(&format!(r#"[{nameless},[],"Card A"]"#));
    let key = format!(r#"["{snapshot}","900","dismiss-unknown","{dismissal}"]"#);
    assert_eq!(asked.screen.rows[0].dismiss_key, Some(sha256(&key)));
}
