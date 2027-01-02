//! Which listings can get a label, and what one read back says about it, as
//! `listing-labels.test.ts` has them.
use super::{LABELS_TS, flat};
use crate::labels::{
    Choice, FAILED_LOOK, List, MOST, Open, READ_BACK, READS_PER_DAY, Read, judge, settled, single,
};
use chase_sets_channels_ebay_listing_check_runner::{
    census::{Graded, Item, Listing},
    matching::{Scope, Stock},
    offers::{Observed, Offer},
    sha256,
};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};

fn scope() -> Scope {
    Scope {
        connection_id: "conn".into(),
        binding_id: "seller".into(),
        setup_generation: 2,
        writable: true,
    }
}

fn item() -> Item {
    Item {
        variation: None,
        product: Some("567".into()),
        quantity: Some(1),
        price_usd: Some("15.00".into()),
        condition: Some("LIKE_NEW".into()),
        certificate: None,
        graded: Graded::None,
    }
}

fn listing(change: impl FnOnce(&mut Listing)) -> Listing {
    let mut listing = Listing {
        listing_id: "110123456789".into(),
        title: Some("Dragonite".into()),
        format: Some("FIXED_PRICE".into()),
        marketplace: Some("EBAY_US".into()),
        on_hold: false,
        lot_size: None,
        items: vec![item()],
    };
    change(&mut listing);
    listing
}

fn stock(change: impl FnOnce(&mut Stock)) -> Stock {
    let mut stock = Stock {
        listing_id: "lst_a".into(),
        item_id: "itm_01-A".into(),
        product: Some("567".into()),
        revision: "2:1:1:1".into(),
        location: "storage-1".into(),
        graded: false,
        certificate: None,
        quantity: 1,
        price_usd: Some("14.00".into()),
        title: "Dragonite".into(),
        subtitle: Some("Fossil".into()),
        unnamed_grader: None,
        condition: Some("LIKE_NEW".into()),
        publish_quantity: 1,
    };
    change(&mut stock);
    stock
}

/// Another card, and its copy.
fn other() -> (Listing, Stock) {
    let listing = listing(|it| {
        it.listing_id = "110987654321".into();
        it.items[0].product = Some("568".into());
    });
    let stock = stock(|it| {
        it.product = Some("568".into());
        it.item_id = "itm_b".into();
        it.listing_id = "lst_b".into();
    });
    (listing, stock)
}

fn offer(variation: &str) -> Observed {
    Observed {
        offer: Offer {
            listing_id: "555".into(),
            offer_id: "900".into(),
            variation: variation.into(),
            title: Some("Other".into()),
            product: Some("999".into()),
            location: Some("store".into()),
            quantity: Some(1),
            price_usd: Some("15.00".into()),
            condition: Some("LIKE_NEW".into()),
            certificate: None,
            supported: true,
        },
        sold: None,
        sold_out: false,
        ended: false,
        undescribed: false,
        unknown_quantity: None,
        blockers: Vec::new(),
    }
}

/// What is judged, where eBay calls every listing single.
struct Case {
    scope: Scope,
    listings: Vec<Listing>,
    stock: Vec<Stock>,
    offers: Vec<Observed>,
    waiting: Vec<Open>,
    single: Option<Vec<&'static str>>,
}

fn case(listings: Vec<Listing>) -> Case {
    Case {
        scope: scope(),
        listings,
        stock: vec![stock(|_| {})],
        offers: Vec::new(),
        waiting: Vec::new(),
        single: None,
    }
}

impl Case {
    fn judge(&self) -> List {
        let every = self.listings.iter().map(|it| it.listing_id.clone());
        let single: BTreeSet<String> = match &self.single {
            Some(single) => single.iter().map(|id| (*id).to_owned()).collect(),
            None => every.collect(),
        };
        judge(&Read {
            scope: &self.scope,
            offers: &self.offers,
            stock: &self.stock,
            previous: None,
            listings: &self.listings,
            single: &single,
            waiting: &self.waiting,
        })
        .unwrap()
    }

    fn key(&self) -> String {
        self.judge().choices.remove(0).key
    }
}

fn skipped(list: &List) -> Value {
    serde_json::to_value(&list.skipped).unwrap()
}

#[test]
fn a_listing_without_a_label_is_offered_that_of_the_only_item_it_matches() {
    let list = case(vec![listing(|_| {})]).judge();
    // Both digests are the incumbent's of the same facts.
    let expected = List {
        proof: "48433df97339dc90a0ba837226b866111122a38a5013970735b45194ac7179d5".into(),
        total: 1,
        choices: vec![Choice {
            key: "fa60eaaef7df108d3686e73fc8678ab7a8addeb4f07891986d55aba9f40686ee".into(),
            listing_id: "110123456789".into(),
            title: Some("Dragonite".into()),
            quantity: Some(1),
            price_usd: Some("15.00".into()),
            item_id: "itm_01-A".into(),
            item_title: "Dragonite".into(),
            item_subtitle: Some("Fossil".into()),
            label: "itm01A".into(),
        }],
        skipped: Vec::new(),
    };
    assert_eq!(list, expected);
}

#[test]
fn a_graded_card_is_found_by_its_certificate() {
    let graded = listing(|it| {
        it.items[0].product = None;
        it.items[0].certificate = Some("12345678".into());
        it.items[0].graded = Graded::Complete;
    });
    let mut case = case(vec![graded]);
    case.stock.push(stock(|it| {
        it.item_id = "itm_slab".into();
        it.listing_id = "lst_slab".into();
        it.graded = true;
        it.certificate = Some("12345678".into());
    }));
    assert_eq!(case.judge().choices[0].label, "itmslab");
}

#[test]
fn a_slab_ebay_files_under_other_is_found_only_by_a_title_that_names_its_company() {
    let titled = |title: &str| {
        let graded = listing(|it| {
            it.title = Some(title.into());
            it.items[0].product = None;
            it.items[0].certificate = Some("12345678".into());
            it.items[0].graded = Graded::Complete;
        });
        let mut case = case(vec![graded]);
        case.stock = vec![stock(|it| {
            it.item_id = "itm_slab".into();
            it.graded = true;
            it.certificate = Some("12345678".into());
            it.unnamed_grader = Some("chc_seed_grading_company_ags");
        })];
        serde_json::to_value(case.judge()).unwrap()
    };
    assert_eq!(
        titled("Dragonite AGS 9")["choices"][0]["itemId"],
        "itm_slab"
    );
    for title in ["Dragonite FCG 9", "Dragonite 9"] {
        let list = titled(title);
        assert_eq!(list["choices"], json!([]));
        assert_eq!(list["skipped"][0]["reason"], "stock");
    }
}

type Change = fn(&mut Case);

#[test]
fn every_other_listing_is_left_alone_and_says_why() {
    let cases: [(&str, Change); 19] = [
        ("labelled", |it| {
            it.listings[0].items[0].variation = Some(sha256("their-own"));
        }),
        ("variations", |it| {
            let mut second = item();
            second.product = Some("568".into());
            it.listings[0].items.push(second);
        }),
        ("variations", |it| {
            it.listings[0].items[0].variation = Some(sha256("one"));
            it.listings[0].items.push(item());
        }),
        ("format", |it| {
            it.listings[0].format = Some("AUCTION".into());
        }),
        ("marketplace", |it| {
            it.listings[0].marketplace = Some("EBAY_GB".into());
        }),
        ("on-hold", |it| it.listings[0].on_hold = true),
        ("lot", |it| it.listings[0].lot_size = Some(3)),
        ("quantity", |it| {
            it.listings[0].items[0].quantity = Some(0);
        }),
        ("quantity", |it| it.listings[0].items[0].quantity = None),
        ("grading", |it| {
            it.listings[0].items[0].graded = Graded::Partial;
        }),
        ("unmatched", |it| {
            it.listings[0].items[0].product = Some("568".into());
        }),
        ("unmatched", |it| it.listings[0].items[0].product = None),
        ("unmatched", |it| it.stock.clear()),
        ("stock", |it| it.listings[0].items[0].quantity = Some(2)),
        ("stock", |it| {
            it.listings[0].items[0].condition = Some("NEW_OTHER".into());
        }),
        ("several-items", |it| {
            it.stock.push(stock(|copy| {
                copy.item_id = "itm_b".into();
                copy.listing_id = "lst_b".into();
            }));
        }),
        ("listed-twice", |it| {
            it.offers.push(offer(&sha256("itm01A")));
        }),
        ("waiting", |it| it.waiting.push(sent(0))),
        ("unmatched", |it| {
            it.listings[0].listing_id = "legacy-1".into();
        }),
    ];
    for (at, (reason, change)) in cases.into_iter().enumerate() {
        let mut case = case(vec![listing(|_| {})]);
        change(&mut case);
        let list = case.judge();
        assert_eq!(list.choices, [], "{at} {reason}");
        let expected = json!([{ "reason": reason, "count": 1, "titles": ["Dragonite"] }]);
        assert_eq!(skipped(&list), expected, "{at} {reason}");
    }
}

#[test]
fn no_two_listings_get_the_same_item() {
    let second = listing(|it| it.listing_id = "110987654321".into());
    let list = case(vec![listing(|_| {}), second]).judge();
    assert_eq!(list.choices, []);
    let titles = ["Dragonite", "Dragonite"];
    let expected = json!([{ "reason": "listed-twice", "count": 2, "titles": titles }]);
    assert_eq!(skipped(&list), expected);
}

#[test]
fn a_listing_whose_kind_ebay_did_not_name_counts_as_one_with_variations() {
    let (listed, copy) = other();
    let mut case = case(vec![listing(|_| {}), listed]);
    case.stock.push(copy);
    case.single = Some(vec!["110987654321"]);
    let list = case.judge();
    assert_eq!(list.choices.len(), 1);
    assert_eq!(list.choices[0].label, "itmb");
    let variations = json!({ "reason": "variations", "count": 1, "titles": ["Dragonite"] });
    assert_eq!(skipped(&list), json!([variations]));
    // It still counts as a second listing of the same card.
    case.listings[1].items = vec![item()];
    let twice = json!({ "reason": "listed-twice", "count": 1, "titles": ["Dragonite"] });
    assert_eq!(skipped(&case.judge()), json!([variations, twice]));
}

#[test]
fn a_listing_the_inventory_api_manages_is_not_in_the_list() {
    let mut case = case(vec![listing(|it| it.listing_id = "555".into())]);
    case.offers.push(offer("other"));
    let list = case.judge();
    assert_eq!(
        (list.total, list.choices, list.skipped),
        (0, vec![], vec![])
    );
}

#[test]
fn titles_of_a_reason_are_shown_up_to_a_number() {
    let listings = (0..25).map(|at| {
        listing(|it| {
            it.listing_id = format!("1{at:02}");
            it.title = (at != 3).then(|| format!("Card {at}"));
        })
    });
    let list = case(listings.collect()).judge();
    let titles: Vec<_> = (0..21)
        .filter(|at| *at != 3)
        .map(|at| format!("Card {at}"))
        .collect();
    let expected = json!([{ "reason": "listed-twice", "count": 25, "titles": titles }]);
    assert_eq!(skipped(&list), expected);
}

#[test]
fn any_change_to_a_choice_or_the_setup_names_another() {
    let before = case(vec![listing(|_| {})]);
    assert_eq!(before.judge(), case(vec![listing(|_| {})]).judge());
    let changes: [Change; 7] = [
        |it| it.listings[0].title = Some("Dragonite holo".into()),
        |it| it.listings[0].items[0].price_usd = Some("16.00".into()),
        |it| {
            it.listings[0].items[0].quantity = Some(2);
            it.stock[0].quantity = 2;
        },
        |it| it.stock[0].item_id = "itm_other".into(),
        |it| it.stock[0].title = "Dragonite, renamed".into(),
        |it| it.scope.setup_generation = 3,
        |it| it.scope.binding_id = "another-seller".into(),
    ];
    let mut keys = HashSet::from([before.key()]);
    for change in changes {
        let mut case = case(vec![listing(|_| {})]);
        change(&mut case);
        assert!(keys.insert(case.key()));
    }
    // The proof covers the whole list.
    let (listed, copy) = other();
    let mut more = case(vec![listing(|_| {}), listed]);
    more.stock.push(copy);
    assert_ne!(more.judge().proof, before.judge().proof);
}

#[test]
fn only_the_listings_ebay_calls_single_are() {
    let page = |listings: Value| json!({ "data": { "sellerListingSearch": { "activeListings": { "listings": listings } } } });
    let entry =
        |kind: &str, id: Value| json!({ "listing": { "__typename": kind, "listingId": id } });
    let one = page(json!([
        entry("SingleSkuListing", json!("1")),
        entry("VariationListing", json!("2")),
        entry("Other", json!("3")),
        entry("SingleSkuListing", json!(4)),
        null,
        {},
        { "listing": null },
    ]));
    let single = |body: &Value| single(body).collect::<Vec<_>>();
    assert_eq!(single(&one), ["1"]);
    let nobody: [&str; 0] = [];
    for body in [
        Value::Null,
        json!("text"),
        json!({}),
        json!({ "data": null }),
        page(Value::Null),
        page(json!("text")),
    ] {
        assert_eq!(single(&body), nobody);
    }
}

fn sent(looks: i32) -> Open {
    Open {
        listing_id: "110123456789".into(),
        label: "itm01A".into(),
        looks,
    }
}

#[test]
fn a_label_is_settled_only_by_what_its_listing_shows() {
    let shows = |looks, variation: Option<&str>| {
        let shown = listing(|it| it.items[0].variation = variation.map(sha256));
        settled(&sent(looks), &HashMap::from([("110123456789", &shown)]))
    };
    assert_eq!(shows(1, Some("itm01A")), Some("set"));
    assert_eq!(shows(1, Some("their-own")), Some("replaced"));
    assert_eq!(shows(3, None), None);
    assert_eq!(shows(4, None), Some("not-set"));
    assert_eq!(settled(&sent(1), &HashMap::new()), Some("ended"));
    // One that has variations now shows no label of its own.
    let more = listing(|it| it.items = vec![item(), item()]);
    let listed = HashMap::from([("110123456789", &more)]);
    assert_eq!(settled(&sent(1), &listed), None);
}

#[test]
fn the_limits_are_the_incumbents() {
    let labels = flat(LABELS_TS);
    for limit in [
        "export const maximumLabels = 200;",
        "export const labelReadsPerDay = 12;",
        "export const readBackDelays = [120, 600, 3600, 6 * 3600] as const;",
        "export const failedLookDelays = [3600, 2 * 3600, 4 * 3600, 24 * 3600] as const;",
    ] {
        assert!(labels.contains(limit), "{limit}");
    }
    assert_eq!((MOST, READS_PER_DAY), (200, 12));
    assert_eq!(READ_BACK, [120, 600, 3600, 21_600]);
    assert_eq!(FAILED_LOOK, [3600, 7200, 14_400, 86_400]);
}
