//! Moving listings into eBay's Inventory API, as `legacy-listings.test.ts` has it.
use super::{asking, replies, with, without};
use crate::{
    Refusal,
    moves::{Outcome, migrate},
};
use serde_json::{Value, json};

const PATH: &str = "POST /sell/inventory/v1/bulk_migrate_listing";

fn ids(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

fn moved(id: &str) -> Value {
    json!({
        "listingId": id,
        "marketplaceId": "EBAY_US",
        "statusCode": 200,
        "inventoryItems": [{ "sku": format!("item-{id}"), "offerId": format!("offer-{id}") }],
    })
}

fn refused(id: &str) -> Value {
    json!({
        "listingId": id,
        "statusCode": 400,
        "errors": [{ "errorId": 25002, "message": "Business policies are required" }],
        "inventoryItems": [{ "sku": format!("item-{id}") }],
    })
}

/// What moving comes to, and how often eBay was asked.
async fn after(
    answers: Vec<(u16, Value)>,
    listings: &[&str],
) -> (Result<Outcome, Refusal>, Vec<Value>) {
    let listings = ids(listings);
    let (came, asked) = asking(replies(answers), async |ebay| {
        migrate(ebay, "token", &listings).await
    })
    .await;
    assert!(asked.iter().all(|asked| asked.line == PATH));
    (came, asked.iter().map(super::Asked::json).collect())
}

const SEVEN: [&str; 7] = ["1", "2", "3", "4", "5", "6", "7"];

#[tokio::test]
async fn five_listings_are_moved_at_a_time_and_each_is_accounted_for() {
    let first = [moved("1"), refused("2"), moved("3"), moved("4"), moved("5")];
    let answers = vec![
        (207, json!({ "responses": first })),
        (200, json!({ "responses": [moved("6"), moved("7")] })),
    ];
    let (came, asked) = after(answers, &SEVEN).await;
    let outcome = Outcome {
        moved: ids(&["1", "3", "4", "5", "6", "7"]),
        refused: vec![("2".into(), Some(25002))],
    };
    assert_eq!(came, Ok(outcome));
    let named = |ids: &[&str]| {
        let rows: Vec<_> = ids.iter().map(|id| json!({ "listingId": id })).collect();
        json!({ "requests": rows })
    };
    assert_eq!(asked, [named(&SEVEN[..5]), named(&SEVEN[5..])]);
}

#[tokio::test]
async fn a_refused_request_moved_nothing() {
    let body = json!({ "errors": [{ "errorId": 25001 }] });
    let (came, _) = after(vec![(400, body)], &["1", "2"]).await;
    let why = Some(25001);
    let outcome = Outcome {
        moved: Vec::new(),
        refused: vec![("1".into(), why), ("2".into(), why)],
    };
    assert_eq!(came, Ok(outcome));
    // The number is the first of eBay's errors that has one.
    let body = json!({ "errors": [{ "errorId": "25001" }, { "errorId": 25002 }] });
    let (came, _) = after(vec![(400, body)], &["1"]).await;
    assert_eq!(came.unwrap().refused, [("1".into(), Some(25002))]);
    // Asked too much: the rest is not asked for either.
    let (came, asked) = after(vec![(429, json!({}))], &SEVEN).await;
    let outcome = Outcome {
        moved: Vec::new(),
        refused: SEVEN.map(|id| (id.to_owned(), None)).into(),
    };
    assert_eq!((came, asked.len()), (Ok(outcome), 1));
}

#[tokio::test]
async fn a_listing_with_an_offer_and_a_success_has_moved_however_ebay_says_so() {
    let warned = json!({ "warnings": [{ "errorId": 25401 }], "errors": [] });
    let numbered = json!({
        "listingId": 1,
        "inventoryItems": [{ "sku": "item-1" }, { "sku": "item-2", "offerId": 900 }],
    });
    let outcome = Outcome {
        moved: ids(&["1"]),
        refused: Vec::new(),
    };
    for (status, row) in [
        (201, moved("1")),
        (200, with(moved("1"), &json!({ "statusCode": 201 }))),
        (207, with(moved("1"), &warned)),
        (200, without(moved("1"), "statusCode")),
        (200, without(moved("1"), "listingId")),
        (200, with(moved("1"), &numbered)),
    ] {
        let what = format!("{status} {row}");
        let (came, _) = after(vec![(status, json!({ "responses": [row] }))], &["1"]).await;
        assert_eq!(came.as_ref(), Ok(&outcome), "{what}");
    }
}

#[tokio::test]
async fn a_refused_request_that_answers_for_each_listing_is_read_so() {
    let rows = json!({ "responses": [refused("1"), moved("2")] });
    let (came, asked) = after(vec![(400, rows)], &["1", "2"]).await;
    let outcome = Outcome {
        moved: ids(&["2"]),
        refused: vec![("1".into(), Some(25002))],
    };
    assert_eq!((came, asked.len()), (Ok(outcome), 1));
}

#[tokio::test]
async fn what_may_have_moved_something_is_never_asked_again() {
    let no_offer = json!([{ "sku": "x" }]);
    let no_offer = with(moved("2"), &json!({ "inventoryItems": no_offer }));
    let rows = |rows: Value| json!({ "responses": rows });
    let second = |change: Value| rows(json!([moved("1"), with(moved("2"), &change)]));
    let unsaid = |row: Value| without(row, "statusCode");
    let unnamed = without(moved("1"), "listingId");
    for (status, body) in [
        (500, json!({})),
        (500, rows(json!([moved("1"), moved("2")]))),
        (400, json!({ "responses": null })),
        // An offer beside an error, and one or none without a word on how it went, say neither.
        (200, second(json!({ "statusCode": 400 }))),
        (200, second(json!({ "statusCode": 500 }))),
        (200, second(json!({ "statusCode": null }))),
        (400, rows(json!([refused("1"), unsaid(moved("2"))]))),
        (200, rows(json!([moved("1"), unsaid(refused("2"))]))),
        // Without its number, an answer about two listings names neither.
        (200, rows(json!([unnamed, moved("2")]))),
        (200, second(json!({ "listingId": null }))),
        (200, json!({})),
        (200, rows(json!([moved("1")]))),
        (200, rows(json!([moved("1"), moved("1")]))),
        (200, rows(json!([moved("1"), moved("9")]))),
        (200, rows(json!([moved("1"), no_offer]))),
        (
            207,
            rows(json!([moved("1"), { "listingId": "2", "statusCode": 500 }])),
        ),
    ] {
        let what = body.to_string();
        let (came, asked) = after(vec![(status, body)], &["1", "2"]).await;
        assert_eq!(came, Err(Refusal::AdoptionUncertain), "{what}");
        assert_eq!(asked.len(), 1, "{what}");
    }
    let listings = ids(&["1"]);
    let (came, asked) = asking(
        |_| None,
        async |ebay| migrate(ebay, "token", &listings).await,
    )
    .await;
    assert_eq!(came, Err(Refusal::AdoptionUncertain));
    assert_eq!(asked.len(), 1);
}
