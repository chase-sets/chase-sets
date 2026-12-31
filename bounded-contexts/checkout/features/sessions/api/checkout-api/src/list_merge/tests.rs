use super::*;
use crate::list_lines::NOT_YOURS;

fn line(id: &str, more: &Value) -> Row {
    let mut line = json!({
        "sellerAccountId": "anon_1", "lineId": id, "lineType": "product", "offerId": null,
        "catalogItemId": "cat_1", "productId": "cat_1::", "itemTitle": "Weedle", "itemSubtitle": " ",
        "selectedOptions": [{ "dimensionId": "form", "optionId": "raw" }], "quantity": 2,
        "fallbackMode": "create-listing", "minimumListingPriceAmount": "4.00",
    });
    let line = line.as_object_mut().unwrap();
    line.extend(more.as_object().unwrap().clone());
    line.clone()
}

fn for_an_offer(id: &str) -> Row {
    let more = json!({
        "lineType": "selected-offer", "offerId": "ofr_1", "listingId": "lst_1", "offerPriceAmount": "7.50",
        "offerPriceCurrencyCode": "usd", "offerStreamVersion": 3, "listingPriceAmount": "9.99",
        "listingPriceCurrencyCode": "USD", "listingStreamVersion": 4, "fallbackMode": "none",
    });
    line(id, &more)
}

fn list(seller: &str, lines: Vec<Row>) -> List {
    List {
        seller: Some(seller.into()),
        lines,
    }
}

fn kinds(events: &[NewEvent]) -> Vec<&str> {
    events
        .iter()
        .map(|event| event.kind.rsplit_once('.').unwrap().1)
        .collect()
}

#[test]
fn every_line_moves_with_what_its_offer_is_for_now() {
    let guest = list(
        "anon_1",
        vec![line("sll_1", &json!({})), for_an_offer("sll_2")],
    );
    let now = HashMap::from([("sll_2", 5.0), ("sll_9", 1.0)]);
    let merged = decide(&guest, List::default(), "acc_1", &now).unwrap();
    assert_eq!(kinds(&merged.gained), ["line-added", "line-added"]);
    assert_eq!(kinds(&merged.lost), ["line-removed", "line-removed"]);
    let [product, offer] = [&merged.gained[0].payload, &merged.gained[1].payload];
    assert_eq!(
        [
            &product["sellerAccountId"],
            &product["lineId"],
            &product["quantity"]
        ],
        [&json!("acc_1"), &json!("sll_1"), &json!(2)]
    );
    assert_eq!(product["fallbackMode"], "create-listing");
    assert_eq!(product["minimumListingPriceAmount"], "4.00");
    assert_eq!(product["itemSubtitle"], Value::Null);
    assert_eq!(product["listingStreamVersion"], Value::Null);
    assert_eq!([&offer["quantity"], &offer["offerStreamVersion"]], [5, 3]);
    assert_eq!(offer["offerPriceCurrencyCode"], "USD");
    let lost = &merged.lost[1].payload;
    assert_eq!(
        *lost,
        json!({ "sellerAccountId": "anon_1", "lineId": "sll_2" })
    );
}

#[test]
fn a_line_the_account_has_stays_as_it_is_there() {
    let guest = list("anon_1", vec![line("sll_1", &json!({ "quantity": 9 }))]);
    let account = list("acc_1", vec![line("sll_1", &json!({}))]);
    let merged = decide(&guest, account, "acc_1", &HashMap::new()).unwrap();
    assert!(merged.gained.is_empty());
    assert_eq!(kinds(&merged.lost), ["line-removed"]);
}

#[test]
fn one_line_nobody_can_take_stops_all_of_it() {
    let mut old = for_an_offer("sll_2");
    old.insert("offerStreamVersion".into(), Value::Null);
    for (odd, is_unread) in [
        (old, false),
        (line("sll_2", &json!({ "itemTitle": " " })), false),
        (line("sll_2", &json!({ "quantity": 0 })), false),
        (line("sll_2", &json!({ "itemTitle": 5 })), true),
        (line("sll_2", &json!({ "selectedOptions": null })), true),
        (line("sll_2", &json!({ "offerStreamVersion": 1.5 })), true),
    ] {
        let guest = list("anon_1", vec![line("sll_1", &json!({})), odd]);
        let merged = decide(&guest, List::default(), "acc_1", &HashMap::new());
        let stop = merged.unwrap_err();
        assert_eq!(stop == Stop::Unread, is_unread, "{:?}", guest.lines[1]);
    }
    let guest = list("anon_1", vec![line("sll_1", &json!({}))]);
    let merged = decide(&guest, list("acc_2", vec![]), "acc_1", &HashMap::new());
    assert_eq!(merged.unwrap_err(), Stop::Refused(NOT_YOURS.into()));
}

#[test]
fn the_receipt_is_of_the_first_event_that_ever_added_one_of_the_lines() {
    let event = |id: &str, kind: &str, line: &str| Stored {
        id: id.into(),
        version: 1,
        position: 7,
        kind: kind.into(),
        payload: json!({ "lineId": line }),
        metadata: Value::Null,
        performed_by_user_id: "usr_1".into(),
        for_account_id: "acc_1".into(),
    };
    let guest = list("anon_1", vec![line("sll_1", &json!({}))]);
    let history = [
        event("evt_1", ADDED, "sll_9"),
        event("evt_2", "checkout.sell-list.line-removed", "sll_1"),
        event("evt_3", ADDED, "sll_1"),
        event("evt_4", ADDED, "sll_1"),
    ];
    let found = first(&guest, &history);
    assert_eq!(found.map(|event| event.id.as_str()), Some("evt_3"));
    let told = told(1, found).body;
    assert_eq!(told["mergedLineCount"], 1);
    assert_eq!(told["commandReceipt"]["commitPosition"], "7");
    assert_eq!(first(&guest, &history[..2]), None);
    assert_eq!(super::told(0, None).body, json!({ "mergedLineCount": 0 }));
}

#[test]
fn a_guests_list_has_a_name_of_its_own_kind() {
    let longest = format!("anon_{}", "x".repeat(155));
    for name in ["anon_1", "anon_a-B_9", &longest] {
        assert!(is_guests(name), "{name}");
    }
    for name in [
        "anon_",
        "acc_1",
        "anon_a.b",
        "anon_a b",
        &format!("{longest}x"),
    ] {
        assert!(!is_guests(name), "{name}");
    }
}

#[test]
fn only_an_offer_has_a_quantity_of_its_own() {
    let shown = |kind: &str, quantity: Value| {
        let row = json!({ "line_id": "sll_1", "line_type": kind, "quantity": quantity });
        [row.as_object().unwrap().clone()]
    };
    let offer = shown("selected-offer", 3.into());
    assert_eq!(offered(&offer), HashMap::from([("sll_1", 3.0)]));
    assert!(offered(&shown("product", 3.into())).is_empty());
}
