use crate::offer::{CHANGE, end_path, path};
use crate::refusal::{Asking, Called, line};
use chase_sets_channels_ebay::{Answered, Call};
use serde_json::{Value, json};

const ASKING: Asking<'static> = Asking {
    operation: "cop_1",
    connection: "chc_1",
    listing: "chl_1",
};

/// The words of a line, and what it says in numbers and eBay's own words.
fn told(call: &Call, path: &str, answered: Option<(u16, Value)>) -> Option<(String, Value)> {
    let answered = answered.map(|(status, answer)| Answered::read(status, answer));
    read(call, path, answered.as_ref().ok_or(None))
}

fn read(
    call: &Call,
    path: &str,
    answered: Result<&Answered, Option<u16>>,
) -> Option<(String, Value)> {
    let line = line(ASKING, &Called::of(call, path), answered)?;
    let (words, said) = line.split_once(" {").unwrap();
    let said: Value = serde_json::from_str(&format!("{{{said}")).unwrap();
    assert_eq!(said["operationId"], "cop_1");
    assert_eq!(said["connectionId"], "chc_1");
    assert_eq!(said["channelListingId"], "chl_1");
    assert!(!line.contains("offer-77"), "{line}");
    Some((words.to_owned(), said))
}

fn change(answered: Option<(u16, Value)>) -> Option<(String, Value)> {
    told(&Call::Post(Some(String::new())), CHANGE, answered)
}

const REFUSED: &str = "[channels] eBay refused a change to a listing";
const UNREAD: &str = "[channels] eBay's answer to a change of a listing could not be read";

#[test]
fn a_refusal_is_told_in_ebays_own_words() {
    let errors = json!([{
        "errorId": 25002,
        "message": "Invalid price.",
        "longMessage": "The price is invalid.",
        "domain": "API_INVENTORY",
        "parameters": [{ "name": "price", "value": 0 }, "odd"],
    }]);
    let (words, said) = change(Some((400, json!({ "errors": errors })))).unwrap();
    assert_eq!(words, REFUSED);
    assert_eq!(said["call"], "POST bulk_update_price_quantity");
    let expected = json!([{ "about": null, "status": 400, "errors": [{
        "errorId": 25002,
        "message": "Invalid price.",
        "longMessage": "The price is invalid.",
        "parameters": [{ "name": "price", "value": "0" }, { "name": null, "value": null }],
    }] }]);
    assert_eq!(
        said["refused"].to_string().replace(".0", ""),
        expected.to_string()
    );
    // One that says nothing is told all the same, also to a read.
    let (_, said) = told(&Call::Get, &path("offer-77"), Some((503, json!("down")))).unwrap();
    assert_eq!(said["call"], "GET offer/{id}");
    assert_eq!(said["refused"][0]["errors"], json!([]));
}

#[test]
fn each_refused_part_is_told() {
    let parts = json!({ "responses": [
        { "offerId": "offer-77", "statusCode": 200 },
        { "offerId": "offer-77", "statusCode": 400, "errors": [{ "errorId": 1, "message": "no" }] },
        { "sku": "a", "statusCode": "500" },
        { "sku": "b", "statusCode": 204 },
    ] });
    let (words, said) = change(Some((207, parts))).unwrap();
    assert_eq!(words, REFUSED);
    let refused = said["refused"].as_array().unwrap();
    let told = |at: usize| (&refused[at]["about"], refused[at]["status"].as_f64());
    assert_eq!(refused.len(), 2);
    assert_eq!(told(0), (&json!("offer"), Some(400.0)));
    assert_eq!(told(1), (&json!("item"), Some(500.0)));
}

#[test]
fn what_refused_nothing_is_not_told() {
    let done = json!({ "responses": [{ "offerId": "offer-77", "statusCode": 200 }] });
    assert!(change(Some((200, done))).is_none());
    let end = end_path("offer-77");
    let ended = Some((200, json!({ "listingId": "110" })));
    assert!(told(&Call::Post(None), &end, ended).is_none());
    // A listing that was read, or that could not be, was not changed.
    let offer = path("offer-77");
    assert!(told(&Call::Get, &offer, Some((200, json!({ "errors": [{}] })))).is_none());
    assert!(told(&Call::Get, &offer, None).is_none());
}

#[test]
fn an_answer_that_leaves_the_change_open_is_told() {
    let (words, said) = change(Some((200, json!({ "responses": [] })))).unwrap();
    assert_eq!(
        (words.as_str(), said["status"].as_u64()),
        (UNREAD, Some(200))
    );
    let unread = read(&Call::Post(None), CHANGE, Err(Some(200))).unwrap();
    assert_eq!(
        (unread.0.as_str(), &unread.1["status"]),
        (UNREAD, &json!(200))
    );
    assert!(read(&Call::Get, CHANGE, Err(Some(200))).is_none());
    let (words, said) = change(None).unwrap();
    assert_eq!(words, UNREAD);
    assert!(said.get("status").is_none() && said.get("refused").is_none());
    // Without a listing's number, a warning is the reason.
    let end = end_path("offer-77");
    let warned = json!({ "warnings": [{ "errorId": 5, "message": "held" }] });
    let (words, said) = told(&Call::Post(None), &end, Some((200, warned))).unwrap();
    assert_eq!(words, REFUSED);
    assert_eq!(said["call"], "POST offer/{id}/withdraw");
    assert_eq!(said["refused"][0]["errors"][0]["message"], "held");
}

#[test]
fn ebay_cannot_make_the_line_long() {
    let error = json!({ "message": "\u{e9}".repeat(400), "parameters": vec![json!({}); 9] });
    let (_, said) = change(Some((400, json!({ "errors": vec![error; 9] })))).unwrap();
    let errors = said["refused"][0]["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 5);
    assert_eq!(errors[0]["message"].as_str().unwrap().chars().count(), 300);
    assert_eq!(errors[0]["parameters"].as_array().unwrap().len(), 5);
}
