//! What the rows of a file do to a stock, case by case as
//! domain/stock-plan.test.ts and domain/stock-refusals.test.ts have them.
use crate::{
    plan::{
        self, Current, Entry, Plan, Setting, Short, add, current, insufficient, plan, short,
        target, unclear,
    },
    snapshot::Mode,
};
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const RUNTIME: &str = include_str!("../../../runtime.ts");
const REFUSALS: &str = include_str!("../../../../domain/stock-refusals.ts");

fn row(number: i32, quantity: i64) -> Setting {
    Setting {
        id: format!("imr_{number}"),
        number,
        imported: false,
        quantity,
        card: false,
        certified: false,
    }
}

fn card(number: i32, quantity: i64) -> Setting {
    Setting {
        card: true,
        ..row(number, quantity)
    }
}

/// One whose certificate is kept.
fn certified(number: i32, quantity: i64) -> Setting {
    Setting {
        certified: true,
        ..card(number, quantity)
    }
}

fn imported(row: Setting) -> Setting {
    Setting {
        imported: true,
        ..row
    }
}

fn entry(id: &str, total: i64) -> Entry {
    Entry {
        item: id.into(),
        total,
        held: 0,
        card: false,
    }
}

fn named(id: &str, total: i64) -> Entry {
    Entry {
        card: true,
        ..entry(id, total)
    }
}

/// Each row's plan in short: what it does, and to which entries or in which words.
fn plans(rows: &[Setting], entries: &[Entry]) -> Vec<String> {
    let mut plans = plan(rows, entries);
    let said = rows.iter().map(|row| match plans.remove(&row.id).unwrap() {
        Plan::Refuse { message, .. } => message,
        Plan::Create => "create".into(),
        Plan::Keep(entry) => {
            let kept = entry.map_or("nothing".into(), |entry| entry.item);
            format!("keep {kept}")
        }
        Plan::Set { entries, .. } => {
            let items: Vec<_> = entries.iter().map(|entry| entry.item.as_str()).collect();
            format!("set {}", items.join(" "))
        }
    });
    said.collect()
}

/// What is wrong with a file is told in the file's order, and only of what is still to be imported.
#[test]
fn the_rows_to_refuse_are_in_the_order_the_file_names_their_stock() {
    let target = |item: &str| [item, "prd_1", "loc_1"].map(str::to_owned);
    let (first, second, clear) = (target("cat_9"), target("cat_1"), target("cat_5"));
    let file = [
        (first.clone(), row(2, 1)),
        (second.clone(), row(3, 5)),
        (clear.clone(), row(4, 7)),
        (first.clone(), row(5, 2)),
        (second.clone(), imported(row(6, 1))),
    ];
    let stock = HashMap::from([(clear, vec![entry("inv_1", 3)])]);
    let found = unclear(&file, &stock);
    let rows: Vec<_> = found.iter().map(|row| row.row.as_str()).collect();
    assert_eq!(rows, ["imr_2", "imr_5", "imr_3"]);
    assert!(found[0].message.starts_with("Rows 2 and 5 set the stock"));
    assert!(found[2].message.starts_with("Row 6 already set the stock"));

    // One of a graded card reads its own words, where it has some.
    let own = found[0].graded.clone().unwrap();
    let graded = HashSet::from(["imr_2", "imr_3"].map(str::to_owned));
    let mut said = found.into_iter().map(|row| row.said(&graded).1);
    assert_eq!(said.next(), Some(own));
    assert!(
        said.next()
            .unwrap()
            .starts_with("Rows 2 and 5 set the stock")
    );
    assert!(
        said.next()
            .unwrap()
            .starts_with("Row 6 already set the stock")
    );
    assert_eq!(unclear(&[], &stock), []);
}

/// That every row is refused in words that start and go on so.
fn refused(rows: &[Setting], entries: &[Entry], start: &str, rest: &str) {
    for said in plans(rows, entries) {
        assert!(said.starts_with(start) && said.contains(rest), "{said}");
    }
}

const SEVERAL: &str = "You have more than one stock entry";
const CERTIFICATES: &str = "not every row has a grader and a certificate number";
const ONE_ROW: &str = "Put the total in one row";

#[test]
fn rows_that_say_what_there_is_change_that_much() {
    let two = || [entry("a", 1), entry("b", 2)];
    for (rows, entries, says) in [
        (vec![row(2, 3)], vec![], vec!["create"]),
        (vec![row(2, 3)], vec![entry("a", 1)], vec!["set a"]),
        (vec![row(2, 0)], vec![], vec!["keep nothing"]),
        // An export that nobody edited, each row on the entry it came from.
        (
            vec![row(3, 1), row(2, 2)],
            two().into(),
            vec!["keep a", "keep b"],
        ),
        // One total of several entries, on the fullest, and the first of those.
        (vec![row(2, 3)], two().into(), vec!["keep b"]),
        (
            vec![row(2, 4)],
            vec![entry("a", 2), entry("b", 2)],
            vec!["keep a"],
        ),
        (
            vec![row(2, 1), row(3, 2)],
            vec![entry("a", 3)],
            vec!["keep a", "keep a"],
        ),
        (vec![row(2, 0)], two().into(), vec!["set a b"]),
    ] {
        assert_eq!(plans(&rows, &entries), says, "{rows:?} {entries:?}");
    }
}

#[test]
fn rows_that_do_not_say_which_entry_they_mean_are_refused() {
    let two = [entry("a", 1), entry("b", 2)];
    refused(&[row(2, 4)], &two, SEVERAL, "");
    refused(&[row(2, 1), row(3, 1)], &two, SEVERAL, "");
    let one = [entry("a", 1)];
    for entries in [&[][..], &one] {
        let start = "Rows 2 and 3 set the stock ";
        refused(&[row(2, 3), row(3, 0)], entries, start, ONE_ROW);
    }
    let cards = "Rows 2 and 3 are graded cards ";
    let page = "Change the stock from the item's stock page";
    refused(&[card(2, 1), card(3, 1)], &one, cards, page);
    let same = "Rows 2 and 3 are for the same graded item ";
    refused(&[card(2, 1), row(3, 1)], &[], same, CERTIFICATES);
    let said = plans(&[imported(row(2, 3)), row(3, 2)], &[entry("a", 3)]);
    assert!(said[1].starts_with("Row 2 already set the stock "));
    assert!(said[1].contains("so this row was not imported"));
}

#[test]
fn empty_entries_are_restocked_unless_each_is_a_named_card() {
    let empty = [entry("a", 0), entry("b", 0), named("c", 0)];
    assert_eq!(plans(&[row(2, 3)], &empty), ["set b"]);
    let stocked = [entry("b", 3), entry("a", 0), named("c", 0)];
    assert_eq!(plans(&[row(2, 3)], &stocked), ["keep b"]);
    let cards = [named("a", 0), named("b", 0), named("c", 0)];
    for entries in [&cards[..], &cards[..1]] {
        assert_eq!(plans(&[row(2, 3)], entries), ["create"]);
        assert_eq!(plans(&[card(2, 1)], entries), ["create"]);
        assert_eq!(plans(&[row(2, 0)], entries), ["keep a"]);
    }
    assert_eq!(plans(&[row(2, 3)], &empty[..1]), ["set a"]);
    assert_eq!(plans(&[card(2, 1)], &empty[..1]), ["set a"]);
    assert_eq!(plans(&[card(2, 1)], &empty), ["create"]);
    // The empty one was another card than one whose certificate is kept.
    assert_eq!(plans(&[certified(2, 1)], &empty[..1]), ["create"]);
    let one = [entry("a", 0), entry("d", 1)];
    assert_eq!(plans(&[certified(2, 1)], &one), ["keep d"]);
    for before in [&empty[..], &empty[..1]] {
        let new = [card(2, 1), card(3, 1)];
        assert_eq!(plans(&new, before), ["create", "create"]);
        let after = [before, &[entry("inv_2", 1)]].concat();
        let half = [imported(card(2, 1)), card(3, 1)];
        assert_eq!(plans(&half, &after), ["set inv_2", "create"]);
    }
    refused(&[row(2, 1), row(3, 2)], &empty, "Rows 2 and 3 ", ONE_ROW);
    refused(&[card(2, 1), row(3, 1)], &empty, "", CERTIFICATES);
}

#[test]
fn rows_that_each_name_one_card_have_an_entry_each() {
    assert_eq!(plans(&[card(2, 1), card(3, 1)], &[]), ["create", "create"]);
    let half = [imported(card(2, 1)), card(3, 1)];
    let said = plans(&half, &[entry("inv_2", 1)]);
    assert_eq!(said, ["set inv_2", "create"]);
    let two = [entry("a", 1), entry("b", 1)];
    let said = plans(&[card(2, 1), card(3, 1)], &two);
    assert_eq!(said, ["keep a", "keep b"]);
    // Cards the file does not name are not cleared.
    refused(&[card(2, 0)], &two, SEVERAL, "");
    let said = plans(&[card(2, 0), card(3, 0)], &two);
    assert_eq!(said, ["set a b", "set a b"]);
    let one = "This row is one graded card, but your stock entry holds more than one";
    refused(&[card(2, 0)], &[entry("a", 3)], one, "");
    let cards = "Rows 2 and 3 are graded cards ";
    let more = "they don't add up to the stock you have";
    refused(&[card(2, 0), card(3, 0)], &[entry("a", 3)], cards, more);
    assert_eq!(plans(&[card(2, 0)], &[entry("a", 1)]), ["set a"]);
}

#[test]
fn graded_cards_without_a_certificate_read_how_each_can_be_its_own() {
    for (entries, words) in [
        (
            vec![],
            "Check that each row has a grader and a certificate number",
        ),
        (
            vec![entry("a", 1)],
            "Change the stock from the item's stock page",
        ),
    ] {
        for plan in plan(&[row(2, 1), row(3, 1)], &entries).values() {
            let Plan::Refuse { graded, .. } = plan else {
                panic!("{plan:?}");
            };
            assert!(graded.as_ref().unwrap().contains(words), "{graded:?}");
        }
    }
}

#[test]
fn a_row_adds_to_the_oldest_entry_or_makes_its_own() {
    let held = |id: &str, total, held| Entry {
        held,
        ..entry(id, total)
    };
    let two = [held("a", 5, 3), entry("b", 9)];
    let says = |entries: &[Entry], delta, card| match add(entries, delta, card) {
        Ok(Some(entry)) => entry.item.clone(),
        Ok(None) => "create".into(),
        Err(message) => message,
    };
    assert_eq!(says(&[], 2, false), "create");
    assert_eq!(says(&[], 0, false), "create");
    assert_eq!(says(&two, 2, false), "a");
    assert_eq!(says(&two, -2, false), "a");
    // A named card never joins an entry, but can be taken from one.
    assert_eq!(says(&two, 1, true), "create");
    assert_eq!(says(&two, -1, true), "a");
    assert!(says(&two, -3, false).contains("no single one has enough"));
    assert!(says(&two[..1], -3, false).starts_with("3 of this item are held"));
    assert!(says(&two[..1], -6, false).starts_with("This row takes away more"));
    assert!(says(&two, -12, false).starts_with("This row takes away more"));
    assert!(says(&[], -1, false).starts_with("This row takes away more"));
    // Held beyond what is there, it can only be added to or left as it is.
    let over = [held("a", 2, 3)];
    assert_eq!(says(&over, 0, false), "a");
    assert_eq!(says(&over, 1, false), "a");
    assert!(says(&over, -1, false).starts_with("3 of this item are held"));
}

#[test]
fn entries_give_up_no_more_than_they_have_free() {
    let of = |total, held| Entry {
        held,
        ..entry("a", total)
    };
    let two = [of(2, 1), of(3, 1)];
    assert_eq!(short(&two, -3), None);
    assert_eq!(short(&two, -4), Some(Short::Held(2)));
    assert_eq!(short(&two, -6), Some(Short::BelowZero));
    assert_eq!(short(&[of(1, 2)], 0), None);
    let most = [of(plan::MOST, 1)];
    assert_eq!(short(&most, 1), Some(Short::Above));
    assert_eq!(short(&[of(plan::MOST - 1, 0)], 1), None);
    // It has more than an item can, and can still be brought down.
    assert_eq!(short(&[of(plan::MOST + 5, 0)], -1), None);
    assert_eq!(
        short(&[of(plan::MOST, plan::MOST + 2)], 1),
        Some(Short::Held(plan::MOST as i128 + 2))
    );
    assert_eq!(short(&[], 0), None);
}

#[test]
fn a_total_is_read_of_an_items_own_events() {
    let of = |events: &[(&str, Value)]| {
        let fact = |(kind, payload): &(&str, Value)| Fact {
            id: String::new(),
            stream: "inventory.item-inv_1".into(),
            version: 1,
            position: 1,
            kind: format!("inventory.item.{kind}"),
            payload: payload.clone(),
            recorded_at: String::new(),
            occurred_at: String::new(),
            trace_id: None,
        };
        let facts: Vec<_> = events.iter().map(fact).collect();
        current(&facts, "inv_1", "acc_1")
    };
    let made = |item, account| {
        let made = json!({ "itemId": item, "accountId": account, "totalQuantity": 5 });
        ("created", made)
    };
    let own = || made("inv_1", "acc_1");
    let changed = |delta: Value| ("adjusted", json!({ "quantityDelta": delta }));
    let now = |total| Some(Current { total, card: false });
    assert_eq!(of(&[own()]), now(5));
    assert_eq!(of(&[own(), changed(json!(-2)), changed(json!(4))]), now(7));
    let numbered = |number: Value| {
        let (kind, mut made) = own();
        made["gradedCard"] = json!({ "certificationNumber": number });
        of(&[(kind, made), changed(json!(-5))])
    };
    let sold = |card| Some(Current { total: 0, card });
    assert_eq!(numbered(json!("1001")), sold(true));
    assert_eq!(numbered(json!(null)), sold(false));
    let sold = ("offline-sale-recorded", json!({ "quantity": 1 }));
    let claimed = ("stock-authority-claimed", json!({ "quantity": 1 }));
    assert_eq!(of(&[own(), sold, claimed]), now(5));
    assert_eq!(of(&[]), None);
    assert_eq!(of(&[made("inv_2", "acc_1")]), None);
    assert_eq!(of(&[made("inv_1", "acc_2")]), None);
    assert_eq!(of(&[own(), changed(json!("2"))]), None);
    assert_eq!(of(&[own(), changed(json!(0.5))]), None);
    assert_eq!(of(&[own(), ("renamed", json!({}))]), None);
}

#[test]
fn a_stock_is_of_an_item_a_product_and_a_location() {
    let named = |id: &str| (!id.is_empty()).then(|| id.to_owned());
    let of = |ids: [&str; 3]| target(ids.map(Some));
    assert_eq!(
        of(["a", "b", "c"]),
        Some(["a", "b", "c"].map(|id| named(id).unwrap()))
    );
    assert_eq!(of(["", "b", "c"]), None);
    assert_eq!(target([Some("a"), None, Some("c")]), None);
}

#[test]
fn a_refusal_reads_as_the_incumbents() {
    let rows = |numbers: &[i32]| {
        let rows: Vec<_> = numbers.iter().map(|number| row(*number, 1)).collect();
        plans(&rows, &[]).remove(0)
    };
    let many = "Rows 2, 3, 4, 5, 7 and 2 more set the stock";
    assert!(rows(&[2, 3, 4, 5, 7, 10, 12]).starts_with(many));
    let five = "Rows 2, 3, 4, 5 and 7 set the stock";
    assert!(rows(&[2, 3, 4, 5, 7]).starts_with(five));
    assert_eq!(
        insufficient(Mode::Replace, &Short::Held(1)),
        "1 of this item is held, for example for an order, so stock can't go below 1. This row was not imported. Use a higher quantity, or upload this row again when the hold ends."
    );
    assert_eq!(
        insufficient(Mode::Add, &Short::Held(2)),
        "2 of this item are held, for example for an order, so stock can't go below 2. This row was not imported. Take away fewer, or upload this row again when the hold ends."
    );
    for fixed in [
        insufficient(Mode::Replace, &Short::BelowZero),
        insufficient(Mode::Add, &Short::BelowZero),
        insufficient(Mode::Add, &Short::Above),
        insufficient(Mode::Replace, &Short::Above),
        plan::UNREADABLE.to_owned(),
        plan::NOTHING_ADDED.to_owned(),
        plans(&[row(2, 4)], &[entry("a", 1), entry("b", 2)]).remove(0),
        plans(&[card(2, 0)], &[entry("a", 3)]).remove(0),
        add(&[entry("a", 1), entry("b", 2)], -2, false).unwrap_err(),
    ] {
        assert!(REFUSALS.contains(&format!("\"{fixed}\"")), "{fixed}");
    }
    // What follows the rows it names.
    let two = [row(2, 1), row(3, 1)];
    let one = [entry("a", 1)];
    let mut told = plans(&two, &[]);
    told.extend(plans(&[card(2, 1), row(3, 1)], &[]));
    told.extend(plans(&[card(2, 1), card(3, 1)], &one));
    told.push(plans(&[imported(row(2, 3)), row(3, 2)], &one).remove(1));
    for entries in [&[][..], &one] {
        for plan in plan(&two, entries).into_values() {
            let Plan::Refuse { graded, .. } = plan else {
                panic!("{plan:?}");
            };
            told.extend(graded);
        }
    }
    assert_eq!(told.len(), 11);
    for said in told {
        let rest = said.strip_prefix("Rows 2 and 3");
        let rest = rest.or_else(|| said.strip_prefix("Row 2")).unwrap();
        assert!(REFUSALS.contains(&format!("}}{rest}`")), "{said}");
    }
    assert!(RUNTIME.contains("planReplaceStock(sameStock, entries)"));
}
