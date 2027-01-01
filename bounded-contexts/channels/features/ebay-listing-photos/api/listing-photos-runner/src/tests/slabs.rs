//! Which draft a slab's certificate finds, as `slab-drafts.ts` has it.
use super::{SLABS_TS, flat};
use crate::postgres::{
    slabs::{Choice, HERE, Here, ROWS, matched},
    store::stock_draft,
};
use serde_json::json;
use std::collections::HashSet;

const STOCK_TS: &str = include_str!("../../../../../ebay-listing-stock/domain/listing-stock.ts");
const ROWS_TS: &str = include_str!("../../../../../ebay-listing-stock/read-model/store.ts");

#[test]
fn listings_here_are_read_with_the_incumbents_statements() {
    // A backslash is written twice in the incumbent's text.
    assert!(flat(SLABS_TS).contains(&flat(&HERE.replace('\\', "\\\\"))));
    for table in [
        "channels_ebay_stock_runs",
        "channels_ebay_listing_stock stock",
    ] {
        let of = format!("FROM {table} WHERE connection_id=$1 AND account_id=$2");
        assert!(flat(ROWS_TS).contains(&of), "{of}");
    }
    let draft = flat(stock_draft!());
    let defined = format!("export const stockDraftSql = `{draft}`;");
    assert!(flat(ROWS_TS).contains(&defined), "{defined}");
    assert!(flat(ROWS_TS).contains("${stockDraftSql} AS \"draftId\""));
    assert!(flat(ROWS).contains(&format!("{draft} AS draft_id")));
    assert!(flat(STOCK_TS).contains(
        "export const slabIdentity = (company: string, certificate: string) => \
         JSON.stringify([company.trim().toUpperCase(), ebayCertificate(certificate)]);"
    ));
}

fn choice(grades: &[&str]) -> Choice {
    let grades: Vec<_> = grades
        .iter()
        .map(|label| json!({ "label": label }))
        .collect();
    serde_json::from_value(json!({
        "key": "k", "listingId": "120", "title": null, "priceUsd": "15.00", "companyId": "c",
        "company": "PSA", "certificate": "81234567", "grades": grades,
    }))
    .unwrap()
}

fn here(change: impl FnOnce(&mut Here)) -> Here {
    let mut listing = Here {
        draft_id: "lst_1".into(),
        draft: true,
        company: "PSA".into(),
        grade: Some("Mint 9".into()),
        certificate: "81234567".into(),
    };
    change(&mut listing);
    listing
}

#[test]
fn a_slab_finds_the_one_draft_that_has_its_certificate_and_grade() {
    let found = |choice: Choice, listed: &[Here], own: &[&str]| {
        let own: HashSet<_> = own.iter().map(|id| (*id).to_owned()).collect();
        let cards = matched(&[choice], listed, &own);
        cards.get("120").cloned()
    };
    let nine = || choice(&["Mint 9"]);
    let first = Some("lst_1".to_owned());
    for listing in [
        here(|_| {}),
        here(|it| it.company = " psa ".into()),
        here(|it| it.grade = Some(" MINT 9 ".into())),
        here(|it| it.certificate = "# 8123 4567".into()),
        here(|it| it.certificate = "\u{ff18}1234567".into()),
    ] {
        let cards = [listing];
        assert_eq!(found(nine(), &cards, &["lst_2"]), first, "{cards:?}");
    }
    let ten = here(|it| it.grade = Some("Pristine 10".into()));
    assert_eq!(
        found(choice(&["Gem Mint 10", "Pristine 10"]), &[ten], &[]),
        first
    );
    for listing in [
        here(|it| it.draft = false),
        here(|it| it.company = "BGS".into()),
        here(|it| it.grade = Some("Mint 9.5".into())),
        here(|it| it.grade = None),
        here(|it| it.certificate = "81234568".into()),
    ] {
        let cards = [listing];
        assert_eq!(found(nine(), &cards, &[]), None, "{cards:?}");
    }
    assert_eq!(found(nine(), &[], &[]), None);
    assert_eq!(found(choice(&[]), &[here(|_| {})], &[]), None);
    // The list itself made that draft, for another listing.
    assert_eq!(found(nine(), &[here(|_| {})], &["lst_1"]), None);
    // Two of the same slab, whatever the other one is.
    let other = here(|it| {
        it.draft_id = "lst_2".into();
        it.draft = false;
        it.grade = None;
    });
    assert_eq!(found(nine(), &[here(|_| {}), other], &[]), None);
}
