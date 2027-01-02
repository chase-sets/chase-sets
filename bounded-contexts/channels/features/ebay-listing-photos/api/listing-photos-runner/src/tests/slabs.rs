//! Which draft a slab's certificate finds, as `slab-drafts.ts` has it.
use super::{SLABS_TS, flat};
use crate::postgres::{
    slabs::{Choice, HERE, Here, ROWS, identity, is_of, matched},
    store::stock_draft,
};
use serde_json::{Value, json};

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
    let order = "ORDER BY asked_at DESC,position,listing_id";
    assert!(flat(ROWS_TS).contains(&format!(
        "{order}`, [target.connectionId, target.accountId]"
    )));
    assert!(flat(ROWS).ends_with(order));
    assert!(flat(STOCK_TS).contains(
        "export const slabIdentity = (company: string, certificate: string) => \
         JSON.stringify([company.trim().toUpperCase(), ebayCertificate(certificate)]);"
    ));
}

fn listing(id: &str, grades: &[&str]) -> Value {
    let grades: Vec<_> = grades
        .iter()
        .map(|label| json!({ "label": label }))
        .collect();
    json!({
        "key": "k", "listingId": id, "title": "A slab", "priceUsd": "15.00", "companyId": "c",
        "company": "PSA", "certificate": "81234567", "grades": grades,
    })
}

fn choice(grades: &[&str]) -> Choice {
    serde_json::from_value(listing("120", grades)).unwrap()
}

fn here(change: impl FnOnce(&mut Here)) -> Here {
    let mut listing = Here {
        draft_id: "lst_1".into(),
        status: "draft".into(),
        company: Some("PSA".into()),
        grade: Some("Mint 9".into()),
        certificate: Some("81234567".into()),
    };
    change(&mut listing);
    listing
}

/// The eBay listing of each card that is found, its draft, and whether it was added before.
fn found(open: &[Choice], added: &[(Value, &str)], here: &[Here]) -> Vec<(String, String, bool)> {
    let added = added
        .iter()
        .map(|(listing, draft)| (listing.clone(), (*draft).to_owned()));
    let cards = matched(open.to_vec(), added.collect(), here).unwrap();
    let cards = cards.into_iter();
    let told = cards.map(|card| (card.listing_id, card.draft_id, card.again));
    told.collect()
}

fn told(listing: &str, draft: &str, again: bool) -> (String, String, bool) {
    (listing.into(), draft.into(), again)
}

#[test]
fn a_slab_finds_the_one_draft_that_has_its_certificate_and_grade() {
    let nine = || [choice(&["Mint 9"])];
    let first = [told("120", "lst_1", false)];
    for listing in [
        here(|_| {}),
        here(|it| it.company = Some(" psa ".into())),
        here(|it| it.grade = Some(" MINT 9 ".into())),
        here(|it| it.certificate = Some("# 8123 4567".into())),
        here(|it| it.certificate = Some("\u{ff18}1234567".into())),
    ] {
        let cards = [listing];
        let other = (json!({}), "lst_2");
        assert_eq!(found(&nine(), &[other], &cards), first, "{cards:?}");
    }
    let ten = here(|it| it.grade = Some("Pristine 10".into()));
    let tens = [choice(&["Gem Mint 10", "Pristine 10"])];
    assert_eq!(found(&tens, &[], &[ten]), first);
    for listing in [
        here(|it| it.status = "active".into()),
        here(|it| it.status = "withdrawn".into()),
        here(|it| it.company = Some("BGS".into())),
        here(|it| it.company = None),
        here(|it| it.grade = Some("Mint 9.5".into())),
        here(|it| it.grade = None),
        here(|it| it.certificate = Some("81234568".into())),
        here(|it| it.certificate = None),
    ] {
        let cards = [listing];
        assert_eq!(found(&nine(), &[], &cards), [], "{cards:?}");
    }
    assert_eq!(found(&nine(), &[], &[]), []);
    assert_eq!(found(&[choice(&[])], &[], &[here(|_| {})]), []);
    // The list itself made that draft, for another listing.
    let own = (listing("121", &[]), "lst_1");
    assert_eq!(found(&nine(), &[own], &[here(|_| {})]), []);
    // Two of the same slab, whatever the other one is.
    let other = here(|it| {
        it.draft_id = "lst_2".into();
        it.status = "active".into();
        it.grade = None;
    });
    assert_eq!(found(&nine(), &[], &[here(|_| {}), other]), []);
    let card = matched(nine().to_vec(), Vec::new(), &[here(|_| {})]);
    let card = card.unwrap().remove(0);
    assert_eq!(
        (card.title, card.certificate),
        ("A slab".into(), "81234567".into())
    );
}

#[test]
fn a_card_is_free_for_a_new_draft_once_its_first_is_withdrawn() {
    let removed = || here(|it| it.status = "withdrawn".into());
    let second = || {
        here(|it| {
            it.draft_id = "lst_2".into();
            it.grade = Some("Mint 9.5".into());
        })
    };
    let added = |id: &str| (listing(id, &["Mint 9"]), "lst_1");
    let again = [told("119", "lst_2", true)];
    assert_eq!(found(&[], &[added("119")], &[removed(), second()]), again);
    // Not before, and not without a draft of the same slab.
    assert_eq!(found(&[], &[added("119")], &[here(|_| {}), second()]), []);
    assert_eq!(found(&[], &[added("119")], &[removed()]), []);
    // A removed listing here had eBay's grade, so one on eBay now finds the new one, before a card
    // that was added earlier. Of two of those the first has it.
    let cards = [removed(), second()];
    let open = [choice(&["Mint 9"])];
    let first = [told("120", "lst_2", false)];
    assert_eq!(found(&open, &[], &cards), first);
    assert_eq!(found(&open, &[added("119")], &cards), first);
    assert_eq!(found(&[], &[added("119"), added("118")], &cards), again);
    // Nor does one get the draft another card has.
    let held = (listing("118", &[]), "lst_2");
    assert_eq!(found(&open, &[added("119"), held], &cards), []);
}

#[test]
fn a_listing_nobody_can_read_matters_once_its_card_is_free() {
    let added = || vec![(json!({ "listingId": "119" }), "lst_1".to_owned())];
    assert_eq!(
        matched(Vec::new(), added(), &[here(|_| {})]),
        Ok(Vec::new())
    );
    let removed = here(|it| it.status = "withdrawn".into());
    assert!(matched(Vec::new(), added(), &[removed]).is_err());
}

#[test]
fn a_draft_is_still_of_the_slab_it_was_found_by() {
    let slab = identity("PSA", "81234567");
    let card = |company: Value, number: Value| json!({ "gradingCompany": company, "certificationNumber": number });
    assert!(is_of(&card("PSA".into(), "81234567".into()), &slab));
    assert!(is_of(&card(" psa ".into(), "#8123 4567".into()), &slab));
    for other in [
        card("PSA".into(), "81234568".into()),
        card("BGS".into(), "81234567".into()),
        card("PSA".into(), "".into()),
        card("PSA".into(), Value::Null),
        card(Value::Null, "81234567".into()),
        Value::Null,
    ] {
        assert!(!is_of(&other, &slab), "{other}");
    }
    // An empty number is no slab's, whatever the other one is.
    let none = identity("PSA", "");
    assert!(!is_of(&card("PSA".into(), "".into()), &none));
}
