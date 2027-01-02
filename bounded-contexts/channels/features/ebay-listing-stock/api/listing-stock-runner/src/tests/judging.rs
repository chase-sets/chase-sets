//! Which listings can become inventory, as `listing-stock.test.ts` has them.
use super::{STOCK_TS, flat};
use crate::stock::{COMPANIES, GRADES, List, READS_PER_DAY, awards, judge};
use chase_sets_channels_ebay_listing_check_runner::{
    census::{Graded, Item, Listing},
    condition,
    matching::Scope,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const IDS: &str = include_str!("../../../../../../../../contracts/catalog-seed/ids.ts");
const RECORDS: &str = include_str!(
    "../../../../../../../catalog/support/authoring-support/catalog-api/src/first/records.json"
);

/// eBay's words for a slab of this company and grade.
fn slab(company: &str, grade: &str) -> String {
    let options = [
        ("dim_seed_grading_company", company),
        ("dim_seed_grade", grade),
    ];
    let options = options.map(|(name, option)| (name.to_owned(), option.to_owned()));
    let stated = condition::of(&options, true).unwrap();
    condition::key(&stated.condition, &stated.descriptors)
}

const PSA: &str = "chc_seed_grading_company_psa";
const MINT_9: &str = "chc_seed_grade_mint_9";

fn item() -> Item {
    Item {
        variation: None,
        product: None,
        quantity: Some(1),
        price_usd: Some("120.00".into()),
        condition: Some(slab(PSA, MINT_9)),
        certificate: Some("12345678".into()),
        graded: Graded::Complete,
    }
}

fn listing(change: impl FnOnce(&mut Listing)) -> Listing {
    let mut listing = Listing {
        listing_id: "110123456789".into(),
        title: Some("Dragonite PSA 9".into()),
        format: Some("FIXED_PRICE".into()),
        marketplace: Some("EBAY_US".into()),
        on_hold: false,
        lot_size: None,
        items: vec![item()],
    };
    change(&mut listing);
    listing
}

fn judged(listings: &[Listing], single: &[&str]) -> List {
    let scope = Scope {
        connection_id: "conn".into(),
        binding_id: "seller".into(),
        setup_generation: 2,
        writable: false,
    };
    let single: BTreeSet<String> = single.iter().map(|id| (*id).to_owned()).collect();
    judge(&scope, listings, &single).unwrap()
}

/// What is judged where eBay calls every listing single.
fn every(listings: &[Listing]) -> List {
    let single: Vec<&str> = listings.iter().map(|it| it.listing_id.as_str()).collect();
    judged(listings, &single)
}

fn value(list: &List) -> Value {
    serde_json::to_value(list).unwrap()
}

#[test]
fn a_listing_of_one_slab_is_taken_with_what_ebay_says_about_it() {
    // Both digests are the incumbent's of the same facts.
    assert_eq!(
        serde_json::to_string(&every(&[listing(|_| {})])).unwrap(),
        concat!(
            r#"{"proof":"c73e2ac5b580d0a654628b7f29882c34675f8236f92b6ebfec4219d2ae92fcf2","#,
            r#""choices":[{"key":"be397c32b2b7d77399fbf370c4b9d5692ba7c74f05094b285b7d37942b574f26","#,
            r#""listingId":"110123456789","title":"Dragonite PSA 9","priceUsd":"120.00","#,
            r#""certificate":"12345678","companyId":"chc_seed_grading_company_psa","company":"PSA","#,
            r#""grades":[{"optionId":"chc_seed_grade_mint_9","label":"Mint 9"}]}],"skipped":[]}"#,
        )
    );
}

/// The key names what each side stores of a condition, so its text is the incumbent's.
#[test]
fn a_condition_is_written_as_the_incumbent_writes_it() {
    assert_eq!(
        slab(PSA, MINT_9),
        r#"["LIKE_NEW",["27501","275010"],["27502","275022"]]"#
    );
}

#[test]
fn a_ten_can_be_two_grades_because_ebay_has_one_word_for_both() {
    let ten = slab("chc_seed_grading_company_bgs", "chc_seed_grade_gem_mint_10");
    let list = every(&[listing(|it| it.items[0].condition = Some(ten))]);
    assert_eq!(
        value(&list)["choices"][0]["grades"],
        json!([
            { "optionId": "chc_seed_grade_gem_mint_10", "label": "Gem Mint 10" },
            { "optionId": "chc_seed_grade_pristine_10", "label": "Pristine 10" },
        ])
    );
}

#[test]
fn every_company_and_the_grades_it_awards_are_known() {
    let ids = flat(IDS);
    let stock = flat(STOCK_TS);
    let options = |prefix: &str| ids.matches(&format!("\"{prefix}")).count();
    assert_eq!(options("chc_seed_grading_company_"), COMPANIES.len());
    assert_eq!(options("chc_seed_grade_"), GRADES.len());
    let mut from = 0;
    for (id, label) in COMPANIES.iter().chain(&GRADES) {
        let named = ids.split_once(&format!(": \"{id}\"")).unwrap().0;
        let name = named.rsplit([' ', '{']).next().unwrap();
        // The order decides which of two grades comes first.
        let entry = format!(".optionIds.{name}, \"{label}\"]");
        let at = stock[from..].find(&entry);
        from += at.unwrap_or_else(|| panic!("{entry}"));
    }
    let mut awarded = Vec::new();
    for (company, name) in COMPANIES {
        awarded.push(
            GRADES
                .iter()
                .filter(|(grade, _)| awards(company, grade))
                .count(),
        );
        for (grade, _) in GRADES.iter().filter(|(grade, _)| awards(company, grade)) {
            let condition = slab(company, grade);
            let list = every(&[listing(|it| {
                it.title = Some(format!("Dragonite {name}"));
                it.items[0].condition = Some(condition);
            })]);
            let found = &list.choices[0].slab;
            assert_eq!(found.company_id, company);
            assert!(found.grades.iter().any(|it| it.option_id == *grade));
            assert!(found.grades.iter().all(|it| awards(company, it.option_id)));
        }
    }
    assert_eq!(awarded, [13, 13, 13, 13, 13, 13, 20, 10, 20, 19]);
}

/// The Catalog's first data says of each grade which companies award it.
#[test]
fn the_grades_a_company_awards_are_the_catalogs() {
    let records: Vec<Value> = serde_json::from_str(RECORDS).unwrap();
    let grade = records
        .iter()
        .find(|it| it["id"] == "dim_seed_grade")
        .unwrap();
    let mut read = 0;
    for event in grade["events"].as_array().unwrap() {
        let Some(option) = event[1]["optionId"].as_str() else {
            continue;
        };
        let companies = event[1]["appliesWhen"][0]["optionIds"].as_array().unwrap();
        for (company, _) in COMPANIES {
            let expected = companies.iter().any(|it| it == company);
            assert_eq!(awards(company, option), expected, "{company} {option}");
        }
        read += 1;
    }
    assert_eq!(read, GRADES.len());
}

/// A listing with this title and condition.
fn titled(id: &str, title: Option<&str>, condition: &str) -> Listing {
    listing(|it| {
        it.listing_id = id.into();
        it.title = title.map(str::to_owned);
        it.items[0].condition = Some(condition.into());
    })
}

#[test]
fn a_company_has_its_own_grades_and_is_asked_which_of_two_tens_it_is() {
    for (company, grade, name, labels) in [
        ("bccg", "9", "BCCG", vec!["9"]),
        ("bgs", "mint_9", "BGS", vec!["Mint 9"]),
        ("rcg", "10", "RCG", vec!["10", "Crown Jewel 10"]),
    ] {
        let condition = slab(
            &format!("chc_seed_grading_company_{company}"),
            &format!("chc_seed_grade_{grade}"),
        );
        let list = every(&[titled("1", Some("Dragonite"), &condition)]);
        let found = &list.choices[0].slab;
        let told: Vec<&str> = found.grades.iter().map(|it| it.label).collect();
        assert_eq!((found.company, told), (name, labels));
    }
}

/// eBay files these companies under "Other".
#[test]
fn a_company_ebay_has_no_name_for_is_taken_from_the_title() {
    let other = slab("chc_seed_grading_company_ags", "chc_seed_grade_9");
    for (title, company) in [
        ("Dragonite AGS 9", "AGS"),
        ("Dragonite ags9 holo", "AGS"),
        ("Dragonite Forensic Card Grading 9", "FCG"),
        ("FCG-9 Dragonite", "FCG"),
    ] {
        let list = every(&[titled("1", Some(title), &other)]);
        let found = &list.choices[0].slab;
        assert_eq!(
            (found.company, found.grades[0].label),
            (company, "9"),
            "{title}"
        );
        assert_eq!(found.grades.len(), 1);
    }
    for title in [
        Some("Dragonite 9"),
        Some("Dragonite bags 9"),
        Some("Dragonite AGS FCG 9"),
        Some("Dragonite AGSX 9"),
        None,
    ] {
        let list = value(&every(&[titled("1", title, &other)]));
        assert_eq!(list["choices"], json!([]), "{title:?}");
        assert_eq!(list["skipped"][0]["reason"], "grading", "{title:?}");
    }
}

#[test]
fn slabs_of_two_such_companies_with_one_number_are_told_apart_by_their_titles() {
    let other = slab("chc_seed_grading_company_ags", "chc_seed_grade_9");
    let of = |id: &str, title: &str| titled(id, Some(title), &other);
    let list = every(&[of("1", "AGS 9"), of("2", "FCG 9"), of("3", "FCG 9 again")]);
    assert_eq!(list.choices.len(), 1);
    assert_eq!(list.choices[0].listing_id, "1");
    let list = value(&list);
    assert_eq!(list["skipped"][0]["reason"], "duplicate");
    assert_eq!(list["skipped"][0]["count"], 2);
    // One whose title names no company could be any of them.
    let list = value(&every(&[of("1", "AGS 9"), of("2", "Dragonite 9")]));
    assert_eq!(list["choices"], json!([]));
    assert_eq!(list["skipped"][0]["reason"], "duplicate");
    assert_eq!(list["skipped"][1]["reason"], "grading");
}

#[test]
fn a_listing_that_cannot_become_one_item_is_left_out_with_the_reason() {
    type Change = fn(&mut Listing);
    let cases: [(&str, Change); 21] = [
        ("format", |it| it.format = Some("AUCTION".into())),
        ("format", |it| it.format = None),
        ("marketplace", |it| {
            it.marketplace = Some("EBAY_GB".into());
        }),
        ("on-hold", |it| it.on_hold = true),
        ("variations", |it| it.items.push(item())),
        ("variations", |it| it.items.clear()),
        ("lot", |it| it.lot_size = Some(3)),
        ("not-a-slab", |it| {
            it.items[0].graded = Graded::None;
            it.items[0].certificate = None;
            it.items[0].condition = Some("USED_VERY_GOOD".into());
        }),
        ("not-a-slab", |it| {
            it.items[0].graded = Graded::Partial;
        }),
        ("not-a-slab", |it| {
            it.items[0].certificate = Some("N/A".into());
        }),
        ("grading", |it| {
            it.items[0].condition = Some(r#"["LIKE_NEW",["27501","1"]]"#.into());
        }),
        ("grading", |it| it.items[0].condition = None),
        ("quantity", |it| it.items[0].quantity = Some(0)),
        ("quantity", |it| it.items[0].quantity = None),
        ("quantity", |it| it.items[0].quantity = Some(2)),
        ("price", |it| it.items[0].price_usd = None),
        ("price", |it| it.items[0].price_usd = Some("0.00".into())),
        ("price", |it| it.items[0].price_usd = Some("1.000".into())),
        ("price", |it| it.items[0].price_usd = Some("1.".into())),
        ("price", |it| it.items[0].price_usd = Some("-1".into())),
        ("price", |it| {
            it.items[0].price_usd = Some("12345678901".into());
        }),
    ];
    for (reason, change) in cases {
        let list = value(&every(&[listing(change)]));
        assert_eq!(list["choices"], json!([]), "{reason}");
        assert_eq!(
            list["skipped"],
            json!([{ "reason": reason, "count": 1, "titles": ["Dragonite PSA 9"] }])
        );
    }
    for price in ["1", "0.5", "1234567890.12"] {
        let list = every(&[listing(|it| it.items[0].price_usd = Some(price.into()))]);
        assert_eq!(list.choices[0].price_usd, price);
    }
    // A lot of one is one card.
    let list = every(&[listing(|it| it.lot_size = Some(1))]);
    assert_eq!(list.choices.len(), 1);
}

#[test]
fn a_listing_ebay_calls_a_variation_is_left_out_also_with_one_item() {
    let list = value(&judged(&[listing(|_| {})], &[]));
    assert_eq!(list["choices"], json!([]));
    assert_eq!(list["skipped"][0]["reason"], "variations");
}

#[test]
fn listings_of_one_certificate_are_left_out_but_not_another_companys_same_number() {
    let named = |id: &str| listing(|it| it.listing_id = id.into());
    let other = listing(|it| {
        it.listing_id = "3".into();
        it.items[0].condition = Some(slab("chc_seed_grading_company_cgc", MINT_9));
    });
    let list = every(&[named("1"), named("2"), other]);
    assert_eq!(list.choices.len(), 1);
    assert_eq!(list.choices[0].listing_id, "3");
    assert_eq!(
        value(&list)["skipped"],
        json!([{ "reason": "duplicate", "count": 2, "titles": ["Dragonite PSA 9", "Dragonite PSA 9"] }])
    );
    // One that can't be added counts against its certificate too.
    let auction = listing(|it| {
        it.listing_id = "2".into();
        it.format = Some("AUCTION".into());
    });
    let list = value(&every(&[named("1"), auction]));
    assert_eq!(list["choices"], json!([]));
    assert_eq!(list["skipped"][0]["reason"], "duplicate");
    assert_eq!(list["skipped"][1]["reason"], "format");
}

#[test]
fn a_listing_has_another_key_as_soon_as_anything_about_it_changes() {
    let before = every(&[listing(|_| {})]);
    let after = every(&[listing(|it| it.items[0].price_usd = Some("121.00".into()))]);
    assert_ne!(after.choices[0].key, before.choices[0].key);
    assert_ne!(after.proof, before.proof);
}

#[test]
fn a_seller_has_the_incumbents_reads_a_day() {
    let text = format!("export const stockReadsPerDay = {READS_PER_DAY};");
    assert!(STOCK_TS.contains(&text));
}
