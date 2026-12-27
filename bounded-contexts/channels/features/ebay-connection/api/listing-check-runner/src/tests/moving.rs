//! Moving listings into eBay's Inventory API, as `legacy-listings.test.ts` has it.
use super::{asking, replies};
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
    // Asked too much: the rest is not asked for either.
    let (came, asked) = after(vec![(429, json!({}))], &SEVEN).await;
    let outcome = Outcome {
        moved: Vec::new(),
        refused: SEVEN.map(|id| (id.to_owned(), None)).into(),
    };
    assert_eq!((came, asked.len()), (Ok(outcome), 1));
}

#[tokio::test]
async fn what_may_have_moved_something_is_never_asked_again() {
    let no_offer = json!([{ "sku": "x" }]);
    let no_offer = super::with(moved("2"), &json!({ "inventoryItems": no_offer }));
    let rows = |rows: Value| json!({ "responses": rows });
    for (status, body) in [
        (500, json!({})),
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
