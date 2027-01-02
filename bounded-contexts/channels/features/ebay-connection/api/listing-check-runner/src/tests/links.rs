//! Which listing sells which copy, as `listing-matches.test.ts` has it.
use crate::{
    Refusal,
    census::{Census, Listing},
    matching::{Action, Facts, Matched, Scan, Scope, Stock, matched},
    offers::{Observed, Offer},
    sha256,
};
use serde_json::{Value, json};
use std::slice::from_ref;

static NOTHING_ELSE: Census = Census::Complete(Vec::new());

pub fn scope() -> Scope {
    Scope {
        connection_id: "conn".into(),
        binding_id: "seller".into(),
        setup_generation: 2,
        writable: true,
    }
}

pub fn offer(change: impl FnOnce(&mut Offer)) -> Observed {
    let mut offer = Offer {
        listing_id: "123".into(),
        offer_id: "900".into(),
        variation: "a".repeat(64),
        title: Some("Dragonite".into()),
        product: Some("567".into()),
        location: Some("store".into()),
        quantity: Some(1),
        price_usd: Some("15.00".into()),
        condition: Some("LIKE_NEW".into()),
        certificate: None,
        supported: true,
    };
    change(&mut offer);
    Observed {
        offer,
        sold: None,
        sold_out: false,
        ended: false,
        undescribed: false,
        unknown_quantity: None,
        blockers: Vec::new(),
    }
}

fn copy(change: impl FnOnce(&mut Stock)) -> Stock {
    let mut item = Stock {
        listing_id: "listing".into(),
        item_id: "item".into(),
        product: Some("567".into()),
        revision: "2:1:1:1".into(),
        location: "store".into(),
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
    change(&mut item);
    item
}

fn same() -> Observed {
    offer(|_| {})
}

fn item() -> Stock {
    copy(|_| {})
}

fn other() -> Observed {
    offer(|it| {
        it.offer_id = "901".into();
        it.variation = "b".repeat(64);
    })
}

fn second() -> Stock {
    copy(|it| {
        it.listing_id = "listing-2".into();
        it.item_id = "item-2".into();
        it.price_usd = Some("16.00".into());
    })
}

/// What one check comes to.
pub struct Check<'a> {
    pub scope: Scope,
    pub offers: &'a [Observed],
    pub stock: &'a [Stock],
    pub previous: Option<&'a Scan>,
    pub census: &'a Census,
    pub open: Vec<String>,
}

impl Check<'_> {
    pub fn does(&self, action: &Action) -> Result<Matched, Refusal> {
        matched(&Facts {
            scope: &self.scope,
            observed: self.offers,
            stock: self.stock,
            previous: self.previous,
            action,
            census: self.census,
            open: &self.open,
        })
    }

    pub fn scan(&self) -> Matched {
        self.does(&Action::Scan).unwrap()
    }
}

fn check<'a>(offers: &'a [Observed], stock: &'a [Stock], previous: Option<&'a Scan>) -> Check<'a> {
    Check {
        scope: scope(),
        offers,
        stock,
        previous,
        census: &NOTHING_ELSE,
        open: Vec::new(),
    }
}

fn scan(offers: &[Observed], stock: &[Stock]) -> Matched {
    check(offers, stock, None).scan()
}

fn choosing(proof: &str, choices: &[&str], confirm_unknown: bool) -> Action {
    Action::Review {
        proof: proof.into(),
        choices: choices.iter().map(|key| (*key).into()).collect(),
        confirm_unknown,
    }
}

/// The seller answers a first check with these choices.
fn review(offers: &[Observed], stock: &[Stock], choices: &[&str]) -> Result<Matched, Refusal> {
    let first = scan(offers, stock).scan;
    let answer = choosing(&first.proof, choices, true);
    check(offers, stock, Some(&first)).does(&answer)
}

fn manage(prior: &Scan, offers: &[Observed], stock: &[Stock]) -> Result<Matched, Refusal> {
    let proof = prior.proof.clone();
    check(offers, stock, Some(prior)).does(&Action::Manage { proof })
}

fn statuses(found: &Matched) -> Vec<&'static str> {
    found.screen.rows.iter().map(|row| row.status).collect()
}

/// The offer and item of each link, and whether it is managed.
fn links(found: &Scan) -> Vec<(&str, &str, bool)> {
    let assigned = found.assigned.iter();
    assigned
        .map(|it| {
            (
                it.link.external_offer_id.as_str(),
                it.link.inventory_item_id.as_str(),
                it.managed,
            )
        })
        .collect()
}

#[test]
fn a_match_is_only_kept_until_the_seller_accepts_what_they_saw() {
    let (offers, stock) = ([same()], [item()]);
    let first = scan(&offers, &stock);
    assert_eq!(first.approved, []);
    assert_eq!(links(&first.scan), [("900", "item", false)]);
    let link = &first.scan.assigned[0].link;
    assert_eq!(link.external_listing_id, "123");
    let screen = &first.screen;
    assert_eq!((screen.linked, screen.pending), (1, 1));
    assert_eq!((screen.price_changes, screen.quantity_changes), (1, 0));
    let other_terms = [copy(|it| {
        it.publish_quantity = 0;
        it.price_usd = Some("15.0".into());
    })];
    let screen = scan(&offers, &other_terms).screen;
    assert_eq!((screen.price_changes, screen.quantity_changes), (0, 1));

    let cheaper = [copy(|it| it.price_usd = Some("9.00".into()))];
    assert_eq!(
        manage(&first.scan, &offers, &cheaper),
        Err(Refusal::GenerationConflict)
    );
    let confirmed = manage(&first.scan, &offers, &stock).unwrap();
    assert_eq!(confirmed.approved, from_ref(link));
    assert_eq!(links(&confirmed.scan), [("900", "item", true)]);
    let next = check(&offers, &stock, Some(&confirmed.scan)).scan();
    assert_eq!((next.approved, next.ended), (Vec::new(), Vec::new()));
    let gone = check(&[], &stock, Some(&confirmed.scan)).scan();
    assert_eq!((links(&gone.scan), gone.scan.held_items.len()), (vec![], 0));
    assert_eq!(gone.ended, from_ref(link));
}

#[test]
fn a_managed_offer_stays_managed_after_a_sale() {
    let offers = [offer(|it| it.quantity = Some(2))];
    let two = [copy(|it| {
        it.quantity = 2;
        it.publish_quantity = 2;
    })];
    let approved = manage(&scan(&offers, &two).scan, &offers, &two).unwrap();
    let next = check(&offers, &[item()], Some(&approved.scan)).scan();
    assert_eq!(statuses(&next), ["managed"]);
    assert_eq!((next.screen.pending, next.screen.held), (0, false));
    assert_eq!(next.scan.assigned, approved.scan.assigned);
}

#[test]
fn a_listing_that_is_over_is_shown_as_such_and_undoes_nothing_the_seller_reviewed() {
    let up = [offer(|it| it.supported = false)];
    let over = [Observed {
        ended: true,
        ..up[0].clone()
    }];
    let (shown, before) = (scan(&over, &[item()]), scan(&up, &[item()]));
    assert_eq!(shown.scan, before.scan);
    assert_eq!(shown.screen.proof, before.screen.proof);
    let row = |found: &Matched| serde_json::to_value(&found.screen.rows[0]).unwrap();
    assert_eq!(row(&shown)["ended"], json!(true));
    assert_eq!(row(&before).get("ended"), None);
}

#[test]
fn a_managed_listing_that_sold_out_is_kept_and_a_new_one_never_matched() {
    let approved = manage(&scan(&[same()], &[item()]).scan, &[same()], &[item()]).unwrap();
    let empty = |sold_out| Observed {
        sold: Some(1),
        sold_out,
        ..offer(|it| {
            it.quantity = Some(0);
            it.supported = false;
        })
    };
    let none = [copy(|it| it.quantity = 0)];
    let sold_out = check(&[empty(true)], &none, Some(&approved.scan)).scan();
    assert_eq!(sold_out.ended, []);
    assert_eq!(sold_out.scan.assigned, approved.scan.assigned);
    let back = [Observed {
        sold: Some(1),
        ..same()
    }];
    let back = check(&back, &[item()], Some(&sold_out.scan)).scan();
    assert_eq!(back.scan.assigned, approved.scan.assigned);
    // The same listing with something else wrong is no longer one that can be kept current.
    let wrong = check(&[empty(false)], &[item()], Some(&approved.scan)).scan();
    assert_eq!(statuses(&wrong), ["unsupported"]);
    let new = scan(&[empty(true)], &[item()]);
    assert_eq!((new.screen.linked, new.screen.pending), (0, 0));
}

#[test]
fn a_sale_asks_the_seller_nothing_again() {
    let sold = |sold| {
        [Observed {
            sold: Some(sold),
            ..same()
        }]
    };
    let first = scan(&sold(3), &[item()]);
    assert_eq!(first.screen.proof, scan(&[same()], &[item()]).screen.proof);
    let next = check(&sold(4), &[item()], Some(&first.scan)).scan();
    assert_eq!(next.screen.proof, first.screen.proof);
}

#[test]
fn an_older_answer_is_refused_though_a_later_check_saw_the_change() {
    let first = scan(&[same()], &[item()]);
    let changed = [offer(|it| it.price_usd = Some("19.00".into()))];
    let latest = check(&changed, &[item()], Some(&first.scan)).scan();
    let proof = first.screen.proof;
    let answer = check(&changed, &[item()], Some(&latest.scan)).does(&Action::Manage { proof });
    assert_eq!(answer, Err(Refusal::GenerationConflict));
}

#[test]
fn a_choice_outlives_a_reconnect_and_management_does_not() {
    let (offers, stock) = ([same()], [item(), second()]);
    let first = scan(&offers, &stock);
    let key = &first.screen.rows[0].choices[1].key;
    let linked = review(&offers, &stock, &[key]).unwrap();
    let managed = manage(&linked.scan, &offers, &stock).unwrap();
    let mut next = check(&offers, &stock, Some(&managed.scan));
    next.scope.connection_id = "new".into();
    let found = next.scan();
    assert_eq!(links(&found.scan), [("900", "item-2", false)]);
    assert_eq!(found.scan.assigned[0].link.connection_id, "new");
    let screen = &found.screen;
    assert_eq!(
        (screen.linked, screen.pending, screen.needs_review),
        (1, 1, 0)
    );
    assert_eq!((found.approved, found.ended), (vec![], vec![]));
    next.scope = Scope {
        binding_id: "someone else".into(),
        ..scope()
    };
    assert_eq!(next.scan().screen.needs_review, 1);
}

#[test]
fn a_listing_left_unmatched_stays_so() {
    let (offers, stock) = ([same()], [item(), second()]);
    let untouched = review(&offers, &stock, &[]).unwrap();
    assert_eq!(untouched.scan.held_items, ["item", "item-2"]);
    let leave = untouched.screen.rows[0].leave_key.as_deref().unwrap();
    let left = review(&offers, &stock, &[leave]).unwrap();
    assert_eq!((links(&left.scan), left.screen.held), (vec![], false));
    let mut next = check(&offers, &stock, Some(&left.scan));
    assert_eq!(next.scan().screen.needs_review, 0);
    next.scope = Scope {
        connection_id: "new".into(),
        setup_generation: 1,
        ..scope()
    };
    assert_eq!(next.scan().screen.needs_review, 0);
}

#[test]
fn the_seller_answers_for_one_unknown_listing_alone() {
    let offers = [same(), other()].map(|mut it| {
        it.offer.product = None;
        it
    });
    let asked = scan(&offers, &[]);
    assert_eq!(statuses(&asked), ["unknown", "unknown"]);
    let rows = &asked.screen.rows;
    assert!(rows.iter().all(|row| row.leave_key.is_none()));
    let keys: Vec<&str> = rows
        .iter()
        .filter_map(|row| row.dismiss_key.as_deref())
        .collect();
    assert!(keys.len() == 2 && keys[0] != keys[1]);
    let answer = choosing(&asked.screen.proof, &keys[1..], false);
    let one = check(&offers, &[], Some(&asked.scan))
        .does(&answer)
        .unwrap();
    assert_eq!(statuses(&one), ["unknown", "unmatched"]);
    assert_eq!(one.screen.rows[1].dismiss_key, None);
    assert!(one.scan.unidentified && one.screen.can_review);
    assert_eq!(one.scan.dismissed.len(), 1);
    // The next check still asks about the other, and both at once can be answered too.
    let next = check(&offers, &[], Some(&one.scan)).scan();
    assert_eq!(statuses(&next), ["unknown", "unmatched"]);
    let both = check(&offers, &[], Some(&asked.scan));
    let every = choosing(&asked.screen.proof, &keys, false);
    assert!(!both.does(&every).unwrap().scan.unidentified);
    // A key is taken beside the answer for all, and one that fits no listing is refused.
    let beside = choosing(&asked.screen.proof, &keys[..1], true);
    assert!(!both.does(&beside).unwrap().scan.unidentified);
    let none = sha256("another listing");
    for confirm_unknown in [false, true] {
        let none = choosing(&asked.screen.proof, &[&none], confirm_unknown);
        assert_eq!(both.does(&none), Err(Refusal::GenerationConflict));
    }
}

#[test]
fn an_unknown_listing_is_asked_about_again_when_its_only_title_changes() {
    let offers = [offer(|it| {
        it.title = None;
        it.product = None;
    })];
    let run = |title: &str, previous: Option<&Scan>, action: &Action| {
        let census = searched(title);
        let mut reading = check(&offers, &[], previous);
        reading.census = &census;
        reading.does(action)
    };
    let asked = run("Card A", None, &Action::Scan).unwrap();
    let row = &asked.screen.rows[0];
    assert_eq!(
        (row.title.as_deref(), row.status),
        (Some("Card A"), "unknown")
    );
    let key = row.dismiss_key.as_deref().unwrap();
    let answer = choosing(&asked.scan.proof, &[key], false);
    let answered = run("Card A", Some(&asked.scan), &answer).unwrap();
    assert!(!answered.scan.unidentified);
    let next = run("Card A", Some(&answered.scan), &Action::Scan).unwrap();
    assert!(!next.scan.unidentified);
    // What was answered about the old title says nothing of the new one.
    let renamed = run("Card B", Some(&asked.scan), &Action::Scan).unwrap();
    let late = choosing(&renamed.scan.proof, &[key], false);
    let every = choosing(&asked.scan.proof, &[], true);
    for (previous, action) in [(&renamed, &answer), (&renamed, &late), (&asked, &every)] {
        let refused = run("Card B", Some(&previous.scan), action);
        assert_eq!(refused, Err(Refusal::GenerationConflict));
    }
    let again = run("Card B", Some(&answered.scan), &Action::Scan).unwrap();
    assert_eq!(statuses(&again), ["unknown"]);
}

#[test]
fn one_decision_covers_every_listing_that_names_nothing() {
    let (offers, stock) = ([offer(|it| it.product = None)], [item()]);
    let first = scan(&offers, &stock);
    assert!(first.scan.unidentified && first.screen.can_review);
    assert_eq!(statuses(&first), ["unknown"]);
    let unsaid = choosing(&first.scan.proof, &[], false);
    let unsaid = check(&offers, &stock, Some(&first.scan)).does(&unsaid);
    assert!(unsaid.unwrap().scan.unidentified);
    let resolved = review(&offers, &stock, &[]).unwrap();
    assert!(!resolved.scan.unidentified);
    let mut next = check(&offers, &stock, Some(&resolved.scan));
    assert!(!next.scan().scan.unidentified);
    next.scope.connection_id = "new".into();
    assert!(!next.scan().scan.unidentified);
    next.scope.binding_id = "other".into();
    assert!(next.scan().scan.unidentified);
    // Its SKU may name one of the seller's own items, in full or as eBay allows it.
    for sku in ["itm_01-A", "itm01A"] {
        let named = [offer(|it| {
            it.product = None;
            it.variation = sha256(sku);
        })];
        let own = [copy(|it| it.item_id = "itm_01-A".into())];
        assert_eq!(scan(&named, &own).screen.linked, 1);
    }
}

#[test]
fn anything_that_differs_is_no_match() {
    type Change = fn(&mut Stock);
    let changes: [Change; 6] = [
        |it| it.product = Some("568".into()),
        |it| it.condition = Some("NEW".into()),
        |it| it.location = "other".into(),
        |it| it.quantity = 2,
        |it| it.graded = true,
        |it| it.certificate = Some("1234".into()),
    ];
    for change in changes {
        let found = scan(&[same()], &[copy(change)]);
        assert_eq!(statuses(&found), ["unmatched"]);
        assert_eq!((found.approved.len(), found.screen.untouched), (0, 1));
    }
    let unsupported = [offer(|it| it.supported = false)];
    assert_eq!(statuses(&scan(&unsupported, &[item()])), ["unsupported"]);
    let (offers, stock) = ([same()], [item()]);
    let mut reading = check(&offers, &stock, None);
    reading.scope.writable = false;
    let screen = reading.scan().screen;
    assert_eq!((screen.needs_access, screen.untouched), (true, 1));
    assert_eq!(statuses(&scan(&[same()], &[])), ["unmatched"]);
}

fn slab(change: impl FnOnce(&mut Stock)) -> Stock {
    copy(|it| {
        it.product = None;
        it.certificate = Some("1234".into());
        it.condition = Some("slab".into());
        it.graded = true;
        change(it);
    })
}

fn listed_slab(change: impl FnOnce(&mut Offer)) -> Observed {
    offer(|it| {
        it.product = None;
        it.certificate = Some("1234".into());
        it.condition = Some("slab".into());
        change(it);
    })
}

#[test]
fn a_slab_is_known_by_its_certificate_and_the_rest_is_checked() {
    let named = |product: &'static str| listed_slab(|it| it.product = Some(product.into()));
    let known = |product: &'static str| slab(|it| it.product = Some(product.into()));
    let screen = scan(&[listed_slab(|_| {})], &[slab(|_| {})]).screen;
    assert_eq!((screen.linked, screen.pending, screen.unknown), (1, 1, 0));
    // eBay names the printing, which Catalog may not know or may know as another one.
    for copy in [slab(|_| {}), known("998")] {
        assert_eq!(scan(&[named("567")], &[copy]).screen.linked, 1);
    }
    // It is that one card wherever eBay says that it ships from.
    let moved = |it: &mut Offer| it.location = Some("made by eBay".into());
    let elsewhere = [listed_slab(moved)];
    assert_eq!(scan(&elsewhere, &[slab(|_| {})]).screen.linked, 1);
    for changed in [
        slab(|it| it.certificate = Some("5678".into())),
        slab(|it| it.condition = Some("NEW".into())),
        slab(|it| it.quantity = 2),
    ] {
        assert_eq!(scan(&elsewhere, &[changed]).screen.linked, 0);
    }
    // A text that is no number names no card.
    let nameless = listed_slab(|it| {
        moved(it);
        it.product = Some("567".into());
        it.certificate = Some("N/A".into());
    });
    let copy = slab(|it| {
        it.product = Some("567".into());
        it.certificate = Some("N/A".into());
    });
    assert_eq!(scan(&[nameless], &[copy]).screen.linked, 0);
    // Among copies of one printing, only the slab eBay names is held or linked.
    let another = Stock {
        certificate: Some("5678".into()),
        condition: Some("slab".into()),
        graded: true,
        ..second()
    };
    let pair = scan(&[named("567")], &[known("567"), another]).scan;
    assert_eq!(links(&pair), [("900", "item", false)]);
    assert!(pair.held_items.is_empty());
    // Stock that answers to two products is still one copy.
    let screen = scan(&[named("567")], &[known("567"), known("998")]).screen;
    assert_eq!((screen.linked, screen.needs_review), (1, 0));
    // Another grader or grade can share a number: the slab is held, and nothing linked.
    let grade = listed_slab(|it| it.condition = Some("another grade".into()));
    let mismatch = scan(&[grade], &[slab(|_| {})]);
    assert_eq!(statuses(&mismatch), ["unmatched"]);
    assert_eq!(mismatch.scan.held_items, ["item"]);
    assert!(!mismatch.scan.unidentified);
    let nameless = listed_slab(|it| it.certificate = Some("N/A".into()));
    let screen = scan(
        &[nameless],
        &[slab(|it| it.certificate = Some("N/A".into()))],
    );
    assert_eq!((screen.screen.linked, screen.screen.unknown), (0, 1));
}

const AGS: &str = "chc_seed_grading_company_ags";
const FCG: &str = "chc_seed_grading_company_fcg";

#[test]
fn a_slab_whose_grader_ebay_cannot_name_is_linked_only_by_a_title_that_does() {
    let titled = |title: Option<&str>| [listed_slab(|it| it.title = title.map(str::to_owned))];
    let of = |company| [slab(|it| it.unnamed_grader = Some(company))];
    for (title, company, linked) in [
        (Some("Dragonite AGS 9"), AGS, 1),
        (Some("Dragonite FCG 9"), AGS, 0),
        (Some("Dragonite FCG 9"), FCG, 1),
        (Some("Dragonite 9"), AGS, 0),
        (Some("Dragonite AGS FCG 9"), AGS, 0),
        (None, AGS, 0),
    ] {
        let found = scan(&titled(title), &of(company));
        assert_eq!(found.screen.linked, linked, "{title:?}");
        // A slab that could still be this one is not listed again.
        let held: &[&str] = if linked == 1 { &[] } else { &["item"] };
        assert_eq!(found.scan.held_items, held, "{title:?}");
    }
    // Stock without such a company says nothing of one, so its proof is what it was.
    let told = |copy: Stock| serde_json::to_value(copy).unwrap();
    assert_eq!(told(slab(|_| {})).get("unnamedGrader"), None);
    let [copy] = of(AGS);
    assert_eq!(told(copy)["unnamedGrader"], AGS);
}

/// The listing of every offer here, as the search has it.
fn searched(title: &str) -> Census {
    Census::Complete(vec![Listing {
        listing_id: "123".into(),
        title: Some(title.into()),
        format: Some("FIXED_PRICE".into()),
        marketplace: Some("EBAY_US".into()),
        on_hold: false,
        lot_size: None,
        items: Vec::new(),
    }])
}

#[test]
fn a_title_the_search_has_counts_where_the_offer_has_none() {
    let offers = [listed_slab(|it| it.title = None)];
    let stock = [slab(|it| it.unnamed_grader = Some(AGS))];
    let run = |title: &str, previous: Option<&Scan>, action: &Action| {
        let census = searched(title);
        let mut reading = check(&offers, &stock, previous);
        reading.census = &census;
        reading.does(action).unwrap()
    };
    let linked = |title| run(title, None, &Action::Scan).screen.linked;
    assert_eq!(
        [linked("Dragonite AGS 9"), linked("Dragonite FCG 9")],
        [1, 0]
    );

    // Left unmatched once, it is looked at again when the seller corrects the title.
    let first = run("Dragonite 9", None, &Action::Scan);
    let leave = first.screen.rows[0].leave_key.as_deref().unwrap();
    let answer = choosing(&first.screen.proof, &[leave], false);
    let left = run("Dragonite 9", Some(&first.scan), &answer);
    assert_eq!(left.scan.dismissed.len(), 1);
    let same = run("Dragonite 9", Some(&left.scan), &Action::Scan);
    assert_eq!(same.scan.dismissed.len(), 1);
    let corrected = run("Dragonite AGS 9", Some(&left.scan), &Action::Scan);
    assert_eq!(corrected.screen.linked, 1);
    assert!(corrected.scan.dismissed.is_empty());
}

#[test]
fn a_copy_in_a_condition_ebay_does_not_have_is_held_and_never_matched() {
    for condition in [Some("LIKE_NEW".to_owned()), None] {
        let offers = [offer(|it| it.condition = condition)];
        let held = scan(&offers, &[copy(|it| it.condition = None)]);
        assert_eq!(statuses(&held), ["unmatched"]);
        assert_eq!(held.scan.held_items, ["item"]);
    }
}

#[test]
fn copies_and_offers_that_compete_are_asked_about_once() {
    let another = offer(|it| {
        it.offer_id = "901".into();
        it.variation = "b".repeat(64);
        it.product = Some("998".into());
    });
    let distinct = Stock {
        product: Some("998".into()),
        ..second()
    };
    let two = scan(&[same(), another], &[item(), distinct]);
    assert_eq!(
        links(&two.scan),
        [("900", "item", false), ("901", "item-2", false)]
    );

    let (offers, stock) = ([same(), other()], [item(), second()]);
    let first = review(&offers, &stock, &[]).unwrap();
    assert_eq!((first.screen.needs_review, first.screen.linked), (2, 0));
    let key = |row: usize, choice: usize| first.screen.rows[row].choices[choice].key.as_str();
    let saved = review(&offers, &stock, &[key(0, 0), key(1, 1)]).unwrap();
    assert_eq!(saved.screen.linked, 2);
    assert_eq!(
        check(&offers, &stock, Some(&saved.scan)).scan().approved,
        []
    );
    // One copy for two offers, and two copies for one offer.
    for choices in [[key(0, 0), key(1, 0)], [key(0, 0), key(0, 1)]] {
        let refused = review(&offers, &stock, &choices);
        assert_eq!(refused, Err(Refusal::InvalidSelection));
    }
    let partial = review(&offers, &stock, &[key(0, 0)]).unwrap();
    assert_eq!(partial.screen.needs_review, 1);
    assert!(partial.scan.held_items.contains(&"item-2".to_owned()));
    assert!(partial.scan.dismissed.is_empty());

    let one = scan(&offers, &[item()]);
    assert_eq!(one.screen.needs_review, 2);
    let key = &one.screen.rows[1].choices[0].key;
    let screen = review(&offers, &[item()], &[key]).unwrap().screen;
    assert_eq!((screen.linked, screen.needs_review), (1, 1));
}

#[test]
fn an_answer_is_good_for_what_the_seller_saw_and_nothing_else() {
    let (offers, stock) = ([same()], [item(), second()]);
    let first = scan(&offers, &stock);
    let key = first.screen.rows[0].choices[0].key.as_str();
    let conflict = Err(Refusal::GenerationConflict);
    type Change = fn(&mut Scope);
    let changes: [Change; 4] = [
        |it| it.binding_id = "other".into(),
        |it| it.connection_id = "other".into(),
        |it| it.setup_generation = 3,
        |it| it.writable = false,
    ];
    for change in changes {
        let mut next = check(&offers, &stock, Some(&first.scan));
        change(&mut next.scope);
        let answer = choosing(&first.scan.proof, &[key], false);
        assert_eq!(next.does(&answer), conflict);
    }
    let revised = [copy(|it| it.revision = "3".into()), second()];
    assert_eq!(review(&offers, &revised, &[key]), conflict);
    assert_eq!(review(&[other()], &stock, &[key]), conflict);
    // There is no first check to answer.
    let answer = choosing(&first.scan.proof, &[key], false);
    assert_eq!(check(&offers, &stock, None).does(&answer), conflict);
    // And nothing to manage without a match.
    assert_eq!(manage(&first.scan, &offers, &stock), conflict);
}

#[test]
fn two_listings_of_one_slab_or_one_sku_are_never_chosen_between() {
    let graded = |change: fn(&mut Offer)| {
        offer(|it| {
            it.certificate = Some("123456".into());
            change(it);
        })
    };
    let slab = copy(|it| {
        it.certificate = Some("123456".into());
        it.graded = true;
    });
    let one = scan(&[graded(|_| {})], std::slice::from_ref(&slab));
    assert_eq!(one.screen.linked, 1);
    let elsewhere = graded(|it| {
        it.listing_id = "456".into();
        it.offer_id = "901".into();
        it.supported = false;
    });
    let again = offer(|it| it.offer_id = "901".into());
    for offers in [[graded(|_| {}), elsewhere], [same(), again]] {
        let found = scan(&offers, &[item(), slab.clone()]);
        assert_eq!(statuses(&found), ["duplicate", "duplicate"]);
        assert_eq!(found.approved, []);
    }
}

#[test]
fn only_the_copies_in_question_are_held() {
    let (offers, stock) = ([same()], [item(), second()]);
    let first = scan(&offers, &stock);
    assert_eq!(first.scan.held_items, ["item", "item-2"]);
    assert_eq!(first.scan.connection_id, "conn");
    let key = &first.screen.rows[0].choices[1].key;
    let chosen = review(&offers, &stock, &[key]).unwrap().scan;
    assert_eq!(links(&chosen), [("900", "item-2", false)]);
    assert!(chosen.held_items.is_empty() && chosen.held_products.is_empty());
    assert_eq!(scan(&[same()], &[]).scan.held_products, ["567"]);
    let nothing = scan(&[], &[item()]);
    assert_eq!(
        (nothing.scan.assigned.len(), nothing.screen.held),
        (0, false)
    );
}

/// The seller's page answers with these, and a check may be read by the other runtime: each
/// is the digest of exactly this text.
#[test]
fn proofs_and_keys_are_of_the_incumbents_text() {
    let scope =
        r#"{"connectionId":"conn","bindingId":"seller","setupGeneration":2,"writable":true}"#;
    let variation = "a".repeat(64);
    let offer = format!(
        r#"{{"listingId":"123","offerId":"900","variation":"{variation}","title":"Dragonite","product":"567","location":"store","quantity":1,"priceUsd":"15.00","condition":"LIKE_NEW","certificate":null,"supported":true}}"#
    );
    let copies = [("listing", "item", "14.00"), ("listing-2", "item-2", "16.00")].map(
        |(listing, item, price)| {
            format!(
                r#"{{"listingId":"{listing}","itemId":"{item}","product":"567","revision":"2:1:1:1","location":"store","graded":false,"certificate":null,"quantity":1,"priceUsd":"{price}","title":"Dragonite","subtitle":"Fossil","condition":"LIKE_NEW","publishQuantity":1}}"#
            )
        },
    );
    let [first, second_copy] = &copies;
    let snapshot = sha256(&format!("[{scope},[{offer}],[{first}]]"));
    let one = scan(&[same()], &[item()]);
    let proof = format!(r#"["{snapshot}",[["900","listing",false]],[]]"#);
    assert_eq!(one.screen.proof, sha256(&proof));

    let snapshot = sha256(&format!("[{scope},[{offer}],[{first},{second_copy}]]"));
    let two = scan(&[same()], &[item(), second()]);
    let row = &two.screen.rows[0];
    assert_eq!(
        row.choices[1].key,
        sha256(&format!(r#"["{snapshot}","900","listing-2"]"#))
    );
    let dismissal = sha256(&format!(
        r#"[{offer},[["listing","item"],["listing-2","item-2"]]]"#
    ));
    let leave = format!(r#"["{snapshot}","900","leave-unmatched","{dismissal}"]"#);
    assert_eq!(row.leave_key, Some(sha256(&leave)));
    let left = review(&[same()], &[item(), second()], &[&sha256(&leave)]).unwrap();
    assert_eq!(left.scan.dismissed, from_ref(&dismissal));
    let proof = format!(r#"["{snapshot}",[],["{dismissal}"]]"#);
    assert_eq!(left.scan.proof, sha256(&proof));

    // An unknown one is told of with the title that only the search has.
    let nameless = offer
        .replace(r#""Dragonite""#, "null")
        .replace(r#""567""#, "null");
    let offers = [super::links::offer(|it| {
        it.title = None;
        it.product = None;
    })];
    let untitled = scan(&offers, &[]);
    let snapshot = sha256(&format!("[{scope},[{nameless}],[]]"));
    let dismissal = sha256(&format!("[{nameless},[]]"));
    let key = |snapshot: &str, dismissal: &str| {
        let key = format!(r#"["{snapshot}","900","dismiss-unknown","{dismissal}"]"#);
        Some(sha256(&key))
    };
    assert_eq!(
        untitled.screen.rows[0].dismiss_key,
        key(&snapshot, &dismissal)
    );
    let census = searched("Card A");
    let mut titled = check(&offers, &[], None);
    titled.census = &census;
    let snapshot = r#"{"shownTitles":[["900","Card A"]]}"#;
    let snapshot = sha256(&format!("[{scope},[{nameless}],[],{snapshot}]"));
    let dismissal = sha256(&format!(r#"[{nameless},[],"Card A"]"#));
    assert_eq!(
        titled.scan().screen.rows[0].dismiss_key,
        key(&snapshot, &dismissal)
    );
}

#[test]
fn what_was_asked_is_read_as_it_was_stored() {
    let read = |stored: Value| serde_json::from_value::<Action>(stored).ok();
    let proof = "a".repeat(64);
    let choices = vec!["b".repeat(64)];
    assert_eq!(read(json!({ "intent": "scan" })), Some(Action::Scan));
    let review = json!({ "intent": "review", "proof": proof, "choices": choices });
    let asked = |confirm_unknown| Action::Review {
        proof: proof.clone(),
        choices: choices.clone(),
        confirm_unknown,
    };
    assert_eq!(read(review.clone()), Some(asked(false)));
    let sure = super::with(review, &json!({ "confirmUnknown": true }));
    assert_eq!(read(sure), Some(asked(true)));
    let stored = json!({ "intent": "manage", "proof": proof, "choices": [] });
    let manage = Action::Manage {
        proof: proof.clone(),
    };
    assert_eq!(read(stored), Some(manage));
    let stored = json!({ "intent": "adopt", "proof": proof, "choices": choices, "confirm": true });
    let adopt = Action::Adopt {
        proof: proof.clone(),
        choices: choices.clone(),
    };
    assert_eq!(read(stored), Some(adopt));
    assert_eq!(read(json!({ "intent": "other" })), None);
    assert_eq!(read(Value::Null), None);
}

#[test]
fn a_check_committed_before_others_were_read_is_still_read() {
    let older = json!({
        "connectionId": "conn", "bindingId": "seller", "setupGeneration": 2,
        "heldItems": [], "heldProducts": [], "unidentified": false,
        "assigned": [], "dismissed": [], "proof": "p",
    });
    let read: Scan = serde_json::from_value(older.clone()).unwrap();
    assert_eq!((&read.legacy, read.adopted.len()), (&None, 0));
    assert_eq!(serde_json::to_value(&read).unwrap(), older);
}
