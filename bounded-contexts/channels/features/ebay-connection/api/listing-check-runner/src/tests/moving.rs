//! Moving listings into eBay's Inventory API, as `listing-move.test.ts` and
//! `legacy-listings.test.ts` have it.
use super::{Asked, Reply, asking, ok, with, without};
use crate::moves::{Answer, Chosen, Move, Refused, ask};
use serde_json::{Value, json};
use std::{collections::HashSet, time::Duration};

const PATH: &str = "POST /sell/inventory/v1/bulk_migrate_listing";
const LONG: Duration = Duration::from_secs(600);

fn ids(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

fn many(from: usize, to: usize) -> Vec<String> {
    (from..=to).map(|id| id.to_string()).collect()
}

fn titled(from: usize, to: usize) -> Vec<Value> {
    let ids = many(from, to).into_iter();
    ids.map(|id| json!({ "title": format!("Card {id}") }))
        .collect()
}

fn begun() -> Move {
    let listings = many(1, 26).into_iter().map(|id| Chosen {
        title: Some(format!("Card {id}")),
        id,
    });
    Move::start(listings.collect())
}

/// The move with its next request on its way.
fn sent(mut asked: Move) -> Move {
    asked.sent = asked.next(LONG);
    asked
}

fn why(id: &str, error_id: Option<usize>) -> Refused {
    Refused {
        listing_id: id.into(),
        error_id,
    }
}

fn nothing() -> Answer {
    Answer::default()
}

#[test]
fn twenty_six_listings_are_asked_for_five_at_a_time_and_each_once() {
    let mut asked = begun();
    let mut requests = Vec::new();
    loop {
        let moved = asked.next(LONG);
        if moved.is_empty() {
            break;
        }
        asked.sent.clone_from(&moved);
        requests.push(moved.clone());
        asked.record(Answer { moved, ..nothing() });
        assert!(asked.sent.is_empty());
    }
    let sizes: Vec<_> = requests.iter().map(Vec::len).collect();
    assert_eq!(sizes, [5, 5, 5, 5, 5, 1]);
    assert_eq!(requests.concat(), many(1, 26));
    let said = json!({ "moved": 26, "refused": [], "left": [], "unclear": [] });
    assert_eq!(asked.result(), said);
}

#[test]
fn what_nobody_heard_the_answer_to_is_not_asked_for_again() {
    let mut asked = sent(begun());
    asked.without_request();
    assert_eq!((&asked.unclear, asked.unclear_requests), (&many(1, 5), 1));
    assert!(asked.sent.is_empty());
    assert_eq!(asked.next(LONG), many(6, 10));
    let before = asked.clone();
    asked.without_request();
    assert_eq!(asked, before);
    // The second one ends it.
    let mut again = sent(asked);
    again.without_request();
    assert!(again.next(LONG).is_empty());
    let said = json!({
        "moved": 0,
        "refused": [],
        "left": titled(11, 26),
        "unclear": titled(1, 10),
    });
    assert_eq!(again.result(), said);
}

#[test]
fn it_stops_at_ebays_limit_and_in_time_to_read_ebay_again() {
    let mut limited = sent(begun());
    limited.record(Answer {
        limited: true,
        ..nothing()
    });
    assert!(limited.next(LONG).is_empty());
    let said = json!({ "moved": 0, "refused": [], "left": titled(1, 26), "unclear": [] });
    assert_eq!(limited.result(), said);
    let enough = Duration::from_secs(180);
    let short = enough - Duration::from_millis(1);
    assert!(begun().next(short).is_empty());
    assert_eq!(begun().next(enough).len(), 5);
}

#[test]
fn an_unclear_listing_has_moved_once_the_inventory_api_has_it() {
    let mut asked = sent(begun());
    asked.record(Answer {
        moved: ids(&["1"]),
        refused: vec![why("2", Some(25002))],
        unclear: ids(&["3", "4", "5"]),
        limited: false,
    });
    assert_eq!(asked.unseen(&HashSet::from(["4", "5"])), ["1", "3"]);
    let inside = HashSet::from(["1", "3"]);
    assert_eq!(asked.unseen(&inside), ["4", "5"]);
    asked.settle(&inside);
    assert_eq!(asked.moved, ["1", "3"]);
    assert_eq!(asked.unclear, ["4", "5"]);
    let said = json!({
        "moved": 2,
        "refused": [{ "title": "Card 2", "errorId": 25002 }],
        "left": titled(6, 26),
        "unclear": titled(4, 5),
    });
    assert_eq!(asked.result(), said);
    // eBay may still finish what it was asked and did not answer for.
    let left = many(6, 26);
    let mut surely: HashSet<_> = left.iter().map(String::as_str).collect();
    surely.insert("2");
    assert_eq!(asked.not_moved(), surely);
}

#[test]
fn a_request_on_its_way_when_the_move_ends_is_unclear() {
    let asked = sent(begun());
    let said = json!({
        "moved": 0,
        "refused": [],
        "left": titled(6, 26),
        "unclear": titled(1, 5),
    });
    assert_eq!(asked.result(), said);
    // The other runtime may go on with it.
    let stored = json!({
        "listings": many(1, 26)
            .into_iter()
            .map(|id| json!({ "title": format!("Card {id}"), "id": id }))
            .collect::<Vec<_>>(),
        "sent": many(1, 5),
        "moved": [],
        "refused": [],
        "unclear": [],
        "unclearRequests": 0,
        "stopped": false,
        "looks": 0,
    });
    assert_eq!(serde_json::to_value(&asked).unwrap(), stored);
    let refused = json!([{ "listingId": "1", "errorId": null }]);
    let stored = with(stored, &json!({ "refused": refused }));
    let read: Move = serde_json::from_value(stored).unwrap();
    assert_eq!(read.refused, [why("1", None)]);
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

/// What one request for these listings comes to.
async fn after(reply: Reply, listings: &[&str]) -> (Answer, Vec<Asked>) {
    let listings = ids(listings);
    let mut reply = Some(reply);
    let (came, asked) = asking(
        |_| reply.take().expect("one request"),
        async |ebay| ask(ebay, "token", &listings).await,
    )
    .await;
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].line, PATH);
    (came, asked)
}

fn said(status: u16, body: &Value) -> Reply {
    Some((status, body.to_string()))
}

fn rows(rows: &[Value]) -> Value {
    json!({ "responses": rows })
}

#[tokio::test]
async fn the_listings_are_named_in_one_request_and_each_is_accounted_for() {
    let five = ["1", "2", "3", "4", "5"];
    let answers = [moved("1"), refused("2"), moved("3"), moved("4"), moved("5")];
    let (came, asked) = after(said(207, &rows(&answers)), &five).await;
    let expected = Answer {
        moved: ids(&["1", "3", "4", "5"]),
        refused: vec![why("2", Some(25002))],
        ..nothing()
    };
    assert_eq!(came, expected);
    let named: Vec<_> = five.iter().map(|id| json!({ "listingId": id })).collect();
    assert_eq!(asked[0].json(), json!({ "requests": named }));
}

#[tokio::test]
async fn a_refused_request_moved_nothing() {
    let both = |error| Answer {
        refused: vec![why("1", error), why("2", error)],
        ..nothing()
    };
    // The number is the first of eBay's errors that has one.
    let second = json!({ "errors": [{ "errorId": "25001" }, { "errorId": 25002 }] });
    for (body, error) in [
        (json!({ "errors": [{ "errorId": 25001 }] }), Some(25001)),
        (second, Some(25002)),
        (json!({}), None),
        (json!(null), None),
    ] {
        let (came, _) = after(said(400, &body), &["1", "2"]).await;
        assert_eq!(came, both(error), "{body}");
    }
}

#[tokio::test]
async fn ebays_limit_counts_whatever_comes_with_it() {
    let limited = Answer {
        limited: true,
        ..nothing()
    };
    for body in ["", "slow down", "{\"errors\":[", "{}", "{\"responses\":[]}"] {
        let (came, _) = after(Some((429, body.to_owned())), &["1", "2"]).await;
        assert_eq!(came, limited, "{body}");
    }
}

#[tokio::test]
async fn an_unclear_answer_leaves_only_the_listings_it_does_not_settle() {
    let first = || Answer {
        moved: ids(&["1"]),
        unclear: ids(&["2"]),
        ..nothing()
    };
    let other = || Answer {
        moved: ids(&["2"]),
        unclear: ids(&["1"]),
        ..nothing()
    };
    let none = || Answer {
        unclear: ids(&["1", "2"]),
        ..nothing()
    };
    let not_second = || Answer {
        refused: vec![why("1", Some(25002))],
        unclear: ids(&["2"]),
        ..nothing()
    };
    let change = |change: Value| rows(&[moved("1"), with(moved("2"), &change)]);
    let unsaid = |row: Value| without(row, "statusCode");
    let unnamed = without(moved("1"), "listingId");
    for (status, body, expected) in [
        (500, json!({}), none()),
        (500, rows(&[moved("1"), moved("2")]), none()),
        (200, json!({}), none()),
        (200, json!(null), none()),
        (400, json!({ "responses": null }), none()),
        (200, json!({ "responses": "1" }), none()),
        (200, rows(&[]), none()),
        (200, rows(&[moved("1")]), first()),
        // Answered twice, so neither answer counts.
        (200, rows(&[moved("1"), refused("1")]), none()),
        (200, rows(&[moved("1"), moved("1"), moved("2")]), other()),
        (200, rows(&[moved("1"), moved("9")]), first()),
        (200, rows(&[json!("1"), moved("2")]), other()),
        (200, rows(&[json!(null), json!([]), moved("2")]), other()),
        (200, change(json!({ "listingId": null })), first()),
        (200, change(json!({ "listingId": " " })), first()),
        // Without its number, an answer about two listings names neither.
        (200, rows(&[unnamed.clone(), moved("2")]), other()),
        (200, rows(&[unnamed]), none()),
        // An offer beside an error, and one or none without a word on how it went, say neither.
        (200, change(json!({ "statusCode": 400 })), first()),
        (200, change(json!({ "statusCode": 500 })), first()),
        (200, change(json!({ "statusCode": null })), first()),
        (
            200,
            change(json!({ "inventoryItems": [{ "sku": "x" }] })),
            first(),
        ),
        (200, rows(&[moved("1"), unsaid(refused("2"))]), first()),
        (400, rows(&[refused("1"), unsaid(moved("2"))]), not_second()),
        (
            207,
            rows(&[refused("1"), json!({ "listingId": "2", "statusCode": 500 })]),
            not_second(),
        ),
    ] {
        let (came, _) = after(said(status, &body), &["1", "2"]).await;
        assert_eq!(came, expected, "{status} {body}");
    }
    // No answer, one that is not JSON and one to a token eBay does not take.
    let token = Some((401, "{}".to_owned()));
    for reply in [None, Some((200, "<html>".to_owned())), token] {
        assert_eq!(after(reply, &["1", "2"]).await.0, none());
    }
}

#[tokio::test]
async fn a_listing_with_an_offer_and_a_success_has_moved_however_ebay_says_so() {
    let warned = json!({ "warnings": [{ "errorId": 25401 }], "errors": [] });
    let numbered = json!({
        "listingId": 1,
        "inventoryItems": [{ "sku": "item-1" }, { "sku": "item-2", "offerId": 900 }],
    });
    let expected = Answer {
        moved: ids(&["1"]),
        ..nothing()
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
        let (came, _) = after(said(status, &rows(&[row])), &["1"]).await;
        assert_eq!(came, expected, "{what}");
    }
    // Beside another answer, one without a number could be about anything.
    let unnamed = without(moved("1"), "listingId");
    let (came, _) = after(ok(&rows(&[unnamed, moved("9")])), &["1"]).await;
    assert_eq!(came.unclear, ["1"]);
}

#[tokio::test]
async fn a_refused_request_that_answers_for_each_listing_is_read_so() {
    let (came, _) = after(said(400, &rows(&[refused("1"), moved("2")])), &["1", "2"]).await;
    let expected = Answer {
        moved: ids(&["2"]),
        refused: vec![why("1", Some(25002))],
        ..nothing()
    };
    assert_eq!(came, expected);
}
