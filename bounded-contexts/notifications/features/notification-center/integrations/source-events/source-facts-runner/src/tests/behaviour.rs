//! What each fact becomes. The parity test holds the whole rows to the
//! incumbent's; these name the choices.
use super::*;
use crate::message::Message;
use crate::operations::attention_link;
use crate::support::Case;
use crate::value::{Js, reference};

const ORDER: &str = "ord_01JABCDEFGHJKMNPQRSTVWXYZ0";
const ORDER_NAME: &str = "ORD-STVWXYZ0";
const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-21T12:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "source.fact-1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: Some("trace_1".into()),
    }
}

fn told(kind: &str, payload: Value) -> Result<Vec<Message>, Stop> {
    messages(&fact(kind, payload))
}

fn feedback(kind: &str, payload: Value) -> Result<Option<Message>, Stop> {
    operations::feedback(&fact(kind, payload), "tnt_1")
}

fn stored() -> Case {
    Case {
        id: Js::text("sup_1"),
        order: Js::text(ORDER),
        buyer: Js::text("acc_buyer"),
        seller: Js::text("acc_seller"),
    }
}

fn followed(kind: &str, payload: Value) -> Result<Vec<Message>, Stop> {
    support::followed(&fact(kind, payload), &stored())
}

/// Each message's type and whom it tells.
fn recipients(messages: &[Message]) -> Vec<(&str, String)> {
    messages
        .iter()
        .map(|m| (m.message_type, m.recipient.render()))
        .collect()
}

fn data(message: &Message) -> Value {
    serde_json::from_str(&message.template_data).unwrap()
}

#[test]
fn an_order_becomes_the_incumbents_rows() {
    let row = fact(
        ORDER_CREATED,
        json!({
            "orderId": ORDER,
            "buyerAccountId": "acc_buyer",
            "totalAmount": "12.50",
            "shippingDestinationSnapshot": { "email": " a\"@x.test " },
        }),
    );
    let all = messages(&row).unwrap();
    let [message] = all.as_slice() else {
        panic!("one message");
    };
    let key = format!("notifications:ordering:order_created:{ORDER}");
    let href = format!("/account/purchases/{ORDER}");
    let email = r#"{"channel":"email","to":[{"email":"a\"@x.test"}]}"#;
    let web = format!(
        r#"{{"channel":"web","recipient":{{"accountId":"acc_buyer"}},"actionHref":"{href}"}}"#
    );
    let json = format!(
        r#"{{"messageType":"ordering.order.created","criticality":"commerce","recipientAccountId":"acc_buyer","title":"Order {ORDER_NAME} confirmed","body":"Your order total is 12.50.","actionHref":"{href}","templateId":"order_confirmed","templateVersion":1,"locale":"en","templateData":{{"orderReference":"{ORDER_NAME}","orderTotal":"12.50"}},"channels":[{email},{web}],"idempotencyKey":"{key}","correlationId":"trace_1","actor":{{"userId":null,"accountId":"acc_buyer"}}}}"#
    );
    let delivery = |channel: &str, index: usize| {
        format!(
            "notification-delivery:v1:notifications%3Aordering%3Aorder_created%3A{ORDER}:{channel}:{index}"
        )
    };
    let expected = |channel: &str, index, channel_json: &str| {
        [
            delivery(channel, index),
            key.clone(),
            channel.into(),
            ORDER_CREATED.into(),
            "commerce".into(),
            "trace_1".into(),
            json.clone(),
            channel_json.into(),
            "evt_1".into(),
            "9".into(),
            AT.into(),
            PROJECTION.into(),
            "5".into(),
            NOW.into(),
            NOW.into(),
        ]
    };
    assert_eq!(
        message.enqueues(&row, PROJECTION, NOW),
        [expected("email", 1, email), expected("web", 2, &web)]
    );
    let mut untraced = row;
    untraced.trace_id = None;
    assert_eq!(message.enqueues(&untraced, PROJECTION, NOW)[0][5], "evt_1");
}

#[test]
fn an_order_tells_each_seller_once() {
    let line = |seller: &str, item: Value, quantity: Value| json!({ "sellerAccountId": seller, "inventoryItemId": item, "quantity": quantity });
    let all = told(
        ORDER_CREATED,
        json!({
            "orderId": "ord_1",
            "buyerAccountId": "acc_buyer",
            "shippingDestinationSnapshot": {},
            "reservationRequests": [
                line(" acc_b ", json!(null), json!(1)),
                line("acc_a", json!("inv_1"), json!(2)),
                line("acc_b", json!("inv_2"), json!(0.5)),
                line("acc_c", json!("inv_3"), json!(0)),
                line(" ", json!("inv_4"), json!(4)),
            ],
        }),
    )
    .unwrap();
    assert_eq!(
        recipients(&all),
        [
            (ORDER_CREATED, "acc_buyer".to_owned()),
            ("inventory.stock-committed", "acc_b".to_owned()),
            ("inventory.stock-committed", "acc_a".to_owned()),
        ]
    );
    // An absent total is rendered, and left out of the data.
    assert_eq!(all[0].body, "Your order total is undefined.");
    assert_eq!(data(&all[0]), json!({ "orderReference": "ord_1" }));
    assert_eq!(all[0].channels.len(), 1);
    assert_eq!(
        data(&all[1]),
        json!({
            "orderId": "ord_1",
            "lineCount": 2,
            "totalQuantity": 1.5,
            "itemId": "inv_2",
            "itemLedgerHref": "/account/inventory/items/inv_2?ledgerKind=hold-placed",
            "orderHref": "/account/sales/ord_1",
        })
    );
    // A line without a quantity is counted, and its sum is not a number.
    let absent = told(
        ORDER_CREATED,
        json!({
            "orderId": "ord_1",
            "shippingDestinationSnapshot": {},
            "reservationRequests": [{ "sellerAccountId": "acc_a" }],
        }),
    )
    .unwrap();
    assert!(absent[1].body.starts_with("NaN units across 1 lines"));
    assert_eq!(data(&absent[1])["totalQuantity"], json!(null));
}

#[test]
fn an_order_the_incumbent_cannot_read_throws_or_stalls() {
    let order = |name: &str, value: Value| {
        let mut payload = json!({ "orderId": "ord_1", "shippingDestinationSnapshot": {} });
        payload[name] = value;
        told(ORDER_CREATED, payload).map(|all| all.len())
    };
    assert_eq!(
        told(ORDER_CREATED, json!({ "orderId": "ord_1" })).map(|all| all.len()),
        Err(Stop::Poison("shippingDestinationSnapshot"))
    );
    for id in [
        json!(null),
        json!(""),
        json!("a/b"),
        json!(".."),
        json!(7),
        json!(["ord_1"]),
    ] {
        assert_eq!(order("orderId", id), Err(Stop::Poison("orderId")));
    }
    assert_eq!(
        order("shippingDestinationSnapshot", json!({ "email": 7 })),
        Err(Stop::Poison("email"))
    );
    assert_eq!(order("shippingDestinationSnapshot", json!("none")), Ok(1));
    assert_eq!(
        order("totalAmount", json!([1])),
        Err(Stop::Unported("totalAmount"))
    );
    for empty in [json!(null), json!(""), json!([])] {
        assert_eq!(order("reservationRequests", empty), Ok(1));
    }
    for (requests, stop) in [
        (json!({}), Stop::Poison("reservationRequests")),
        (json!("x"), Stop::Poison("reservationRequests")),
        (json!([null]), Stop::Poison("reservationRequests")),
        (json!([{}]), Stop::Poison("sellerAccountId")),
        (
            json!([{ "sellerAccountId": "acc_a", "quantity": "2" }]),
            Stop::Unported("quantity"),
        ),
        (
            json!([{ "sellerAccountId": "acc_a", "quantity": 1, "inventoryItemId": "a b" }]),
            Stop::Poison("itemId"),
        ),
    ] {
        assert_eq!(order("reservationRequests", requests), Err(stop));
    }
}

#[test]
fn a_cancellation_returns_only_stock_that_was_held() {
    let cancelled = |more: Value| {
        let mut payload = json!({
            "orderId": "ord_1",
            "buyerAccountId": "acc_buyer",
            "buyerEmail": " b@x.test ",
            "statusBeforeCancellation": "pending-payment",
            "reservationRequests": [
                { "sellerAccountId": "acc_a", "quantity": 1, "holdId": "hld_1" },
                { "sellerAccountId": "acc_b", "quantity": 1, "status": "requested" },
                { "sellerAccountId": "acc_c", "quantity": 1, "status": "confirmed" },
            ],
        });
        for (name, value) in more.as_object().unwrap() {
            payload[name] = value.clone();
        }
        told(ORDER_CANCELLED, payload).unwrap()
    };
    let all = cancelled(json!({ "reason": "payment-deadline" }));
    assert_eq!(
        recipients(&all),
        [
            ("inventory.stock-returned", "acc_a".to_owned()),
            ("inventory.stock-returned", "acc_c".to_owned()),
            (ORDER_CANCELLED, "acc_buyer".to_owned()),
        ]
    );
    assert_eq!(data(&all[0])["releaseReason"], json!("payment-deadline"));
    assert!(all[0].body.ends_with("after the payment deadline passed."));
    let names = |m: &Message| m.channels.iter().map(|c| c.name).collect::<Vec<_>>();
    assert_eq!(names(&all[2]), ["web", "email"]);

    let own = cancelled(json!({ "reason": "buyer-cancelled" }));
    assert_eq!(data(&own[0])["releaseReason"], json!("order-cancelled"));
    assert_eq!(names(&own[2]), ["web"]);
    for (status, body) in [
        ("pending-reservation", "You have not been charged."),
        (
            "ready-for-fulfillment",
            "View your order for any payment or refund details.",
        ),
        (
            "shipped",
            "View your order for details about this cancellation.",
        ),
    ] {
        let all = cancelled(json!({ "statusBeforeCancellation": status }));
        assert_eq!(all[2].body, body);
    }
    for unknown in [
        json!({ "statusBeforeCancellation": null }),
        json!({ "buyerAccountId": " " }),
        json!({ "buyerAccountId": 7 }),
    ] {
        assert_eq!(cancelled(unknown).len(), 2);
    }
}

#[test]
fn a_dispatch_routes_only_on_its_four_values() {
    let whole = json!({
        "shipmentId": "shp_1",
        "orderId": "ord_1",
        "buyerAccountId": "acc_buyer",
        "sellerAccountId": "acc_seller",
        "trackingIdentifier": " 1Z ",
    });
    let all = told(DISPATCHED, whole.clone()).unwrap();
    assert_eq!(all[0].body, "Tracking identifier: 1Z.");
    for name in [
        "orderId",
        "buyerAccountId",
        "sellerAccountId",
        "trackingIdentifier",
    ] {
        let mut partial = whole.clone();
        partial.as_object_mut().unwrap().remove(name);
        assert!(told(DISPATCHED, partial).unwrap().is_empty(), "{name}");
        let mut wrong = whole.clone();
        wrong[name] = json!(7);
        assert!(told(DISPATCHED, wrong).unwrap().is_empty(), "{name}");
    }
    for none in [json!(null), json!(" ")] {
        let mut untracked = whole.clone();
        untracked["trackingIdentifier"] = none;
        let all = told(DISPATCHED, untracked).unwrap();
        assert_eq!(all[0].body, "Open the shipment for the latest details.");
        assert_eq!(data(&all[0])["trackingIdentifier"], json!(null));
    }
    let mut unlinked = whole;
    unlinked["shipmentId"] = json!(null);
    assert!(matches!(
        told(DISPATCHED, unlinked),
        Err(Stop::Poison("shipmentId"))
    ));
}

#[test]
fn stock_facts_fall_back_to_their_older_members() {
    let sale = told(
        HOLD_CONSUMED,
        json!({ "accountId": "acc_a", "sourceRef": { "orderId": ORDER }, "itemId": "" }),
    )
    .unwrap();
    assert_eq!(
        sale[0].title,
        format!("Sale recorded for order {ORDER_NAME}")
    );
    assert_eq!(
        sale[0].body,
        "1 units across 1 lines were recorded as sold."
    );
    assert_eq!(
        data(&sale[0]),
        json!({
            "orderId": ORDER,
            "shipmentId": null,
            "lineCount": 1,
            "totalQuantity": 1,
            "itemId": "",
            "itemLedgerHref": null,
            "orderHref": format!("/account/sales/{ORDER}"),
        })
    );
    for silent in [
        json!({ "accountId": "acc_a" }),
        json!({ "orderId": "ord_1" }),
        json!({ "sellerAccountId": "", "accountId": "acc_a", "orderId": "ord_1" }),
    ] {
        assert!(told(HOLD_CONSUMED, silent).unwrap().is_empty());
    }
    let pending = |decision: Value| {
        let payload = json!({ "sellerAccountId": "acc_a", "orderId": "ord_1", "itemId": "inv_1", "decisionId": decision });
        told(RESTOCK_PENDING, payload).unwrap().remove(0)
    };
    let prefix = "notifications:inventory:restock_decision_pending";
    assert_eq!(pending(json!("rsd_1")).key, format!("{prefix}:rsd_1:acc_a"));
    let older = pending(json!(null));
    assert_eq!(older.key, format!("{prefix}:ord_1:inv_1:acc_a"));
    assert_eq!(
        older.href.as_deref(),
        Some("/account/inventory/items/inv_1?ledgerKind=hold-consumed")
    );
    assert!(
        told(
            RESTOCK_PENDING,
            json!({ "accountId": "acc_a", "orderId": "ord_1" })
        )
        .unwrap()
        .is_empty()
    );
}

#[test]
fn only_a_regression_and_a_scheduled_restore_notify() {
    let readiness = |more: Value| {
        let mut payload =
            json!({ "accountId": "acc_a", "previousStatus": "ready", "status": "restricted" });
        for (name, value) in more.as_object().unwrap() {
            payload[name] = value.clone();
        }
        told(PAYOUT_READINESS, payload)
    };
    let missing =
        readiness(json!({ "missingRequirements": ["tax", "", null, "id"], "disabledReason": " " }))
            .unwrap();
    assert_eq!(
        missing[0].body,
        "Payouts are blocked until you resolve Required information: tax, id. Deadline: no deadline provided."
    );
    let named = readiness(json!({
        "disabledReason": " rejected ",
        "requirementsDeadline": AT,
        "contactEmail": " s@x.test ",
    }))
    .unwrap();
    assert_eq!(data(&named[0])["reason"], json!("rejected"));
    assert_eq!(
        named[0].channels[0].json,
        format!(
            r#"{{"channel":"email","to":[{{"email":"s@x.test"}}],"subject":"Action needed to keep payouts flowing","templateId":"seller_payout_readiness_regression","templateVersion":1,"templateData":{{"reason":"rejected","deadline":"{AT}"}}}}"#
        )
    );
    for silent in [
        json!({}),
        json!({ "missingRequirements": ["tax"], "status": "ready" }),
        json!({ "missingRequirements": ["tax"], "previousStatus": "restricted" }),
        json!({ "missingRequirements": [""] }),
    ] {
        assert!(readiness(silent).unwrap().is_empty());
    }
    assert!(matches!(
        readiness(json!({ "missingRequirements": "tax" })),
        Err(Stop::Poison("missingRequirements"))
    ));
    assert!(matches!(
        readiness(json!({ "disabledReason": 7 })),
        Err(Stop::Poison("disabledReason"))
    ));

    let enabled = |by: Value| {
        let payload = json!({ "accountId": "acc_a", "enabledAt": AT, "enabledBy": by });
        told(AVAILABILITY_ENABLED, payload).unwrap().len()
    };
    assert_eq!(enabled(json!("scheduled")), 1);
    assert_eq!((enabled(json!("seller")), enabled(json!(null))), (0, 0));
}

#[test]
fn an_attention_request_tells_an_operator() {
    let payload = json!({
        "ownerId": "usr_1",
        "caseId": "case_1",
        "attentionId": "att_1",
        "reason": "low-rating",
        "ruleVersion": 2,
        "priority": "high",
        "rating": 1,
        "adminHref": "/support/customer-feedback/attention?caseId=case_1",
    });
    let message = feedback(ATTENTION_REQUESTED, payload).unwrap().unwrap();
    assert_eq!(
        message.body,
        "A high-priority CSAT response rated 1 needs review."
    );
    assert_eq!(
        message.channels[0].json,
        r#"{"channel":"web","recipient":{"userId":"usr_1"},"actionHref":"/support/customer-feedback/attention?caseId=case_1"}"#
    );
    assert_eq!(data(&message)["sourceTenantId"], json!("tnt_1"));
    let json: Value = serde_json::from_str(&message.json("c")).unwrap();
    assert_eq!(json["actor"], json!({ "userId": null }));
    assert!(json.get("recipientAccountId").is_none());
    assert!(
        feedback(ATTENTION_REQUESTED, json!({ "ownerId": "" }))
            .unwrap()
            .is_none()
    );
    assert!(
        feedback("customer-feedback.case.closed", json!([]))
            .unwrap()
            .is_none()
    );
}

#[test]
fn an_attention_link_is_the_queues_own_or_refused() {
    let queue = "/support/customer-feedback/attention";
    let link = |href: &str| attention_link(Some(&json!(href)));
    for (href, built) in [
        (queue.to_owned(), queue.to_owned()),
        (format!("{queue}?"), queue.to_owned()),
        (
            format!("{queue}?caseId=a:b"),
            format!("{queue}?caseId=a%3Ab"),
        ),
        (format!("{queue}?&caseId=x&"), format!("{queue}?caseId=x")),
        (format!("{queue}?caseId=x#"), format!("{queue}?caseId=x")),
        (format!("{queue}?#"), queue.to_owned()),
    ] {
        assert_eq!(link(&href), Ok(built));
    }
    for wrong in [
        String::new(),
        "/customer-feedback".to_owned(),
        format!("{queue}/x"),
        "/customer-feedback/attention".to_owned(),
        format!("{queue}?caseId="),
        format!("{queue}?caseId=a&caseId=b"),
        format!("{queue}?other=a"),
        format!("{queue}?caseId=a+b"),
        format!("{queue}?caseId={}", "x".repeat(257)),
        format!("{queue}#"),
        format!("{queue}#x"),
        format!("{queue}?caseId=x##"),
        format!("{queue}?caseId=x#y"),
        format!("https://admin.chasesets.com{queue}"),
    ] {
        assert_eq!(link(&wrong), Err(Stop::Poison("adminHref")), "{wrong}");
    }
    assert_eq!(
        link(&format!("{queue}?caseId=a%20")),
        Err(Stop::Unported("adminHref"))
    );
    assert_eq!(attention_link(None), Err(Stop::Poison("adminHref")));
    assert_eq!(
        attention_link(Some(&json!(7))),
        Err(Stop::Poison("adminHref"))
    );
    assert_eq!(
        attention_link(Some(&json!([queue]))),
        Err(Stop::Unported("adminHref"))
    );
}

#[test]
fn a_digest_counts_its_items_over_its_window() {
    let digest = |more: Value| {
        let mut payload = json!({
            "recipientUserId": "usr_1",
            "digestId": "dig_1",
            "items": [{}, {}],
            "windowStart": "2026-12-01T00:00:00Z",
            "windowEnd": "2026-12-01T19:00:00-05:00",
            "capped": false,
        });
        for (name, value) in more.as_object().unwrap() {
            payload[name] = value.clone();
        }
        feedback(ATTENTION_DIGEST, payload)
    };
    let message = digest(json!({})).unwrap().unwrap();
    assert_eq!(message.body, "2 feedback cases need attention.");
    assert_eq!(
        data(&message),
        json!({
            "sourceTenantId": "tnt_1",
            "digestId": "dig_1",
            "windowStart": AT,
            "windowEnd": "2026-12-02T00:00:00.000Z",
            "itemCount": 2,
            "capped": false,
        })
    );
    for silent in [json!({ "items": [] }), json!({ "recipientUserId": "" })] {
        assert!(digest(silent).unwrap().is_none());
    }
    for (more, stop) in [
        (json!({ "items": null }), Stop::Poison("items")),
        (json!({ "items": "ab" }), Stop::Unported("items")),
        (json!({ "windowStart": "" }), Stop::Poison("windowStart")),
        (
            json!({ "windowEnd": "Dec 2, 2026" }),
            Stop::Unported("windowEnd"),
        ),
        (
            json!({ "windowEnd": "2026-12-02" }),
            Stop::Unported("windowEnd"),
        ),
        (json!({ "windowEnd": 0 }), Stop::Unported("windowEnd")),
    ] {
        assert_eq!(digest(more).map(|_| ()), Err(stop));
    }

    let account = |id: Value| {
        let payload = json!({ "recipientAccountId": id, "caseId": "case_1", "consentVersion": 1 });
        feedback(FOLLOW_UP_REQUESTED, payload)
    };
    let follow_up = account(json!(" acc_1 ")).unwrap().unwrap();
    assert_eq!(
        follow_up.channels[0].json,
        r#"{"channel":"web","recipient":{"accountId":"acc_1"}}"#
    );
    assert!(account(json!(null)).unwrap().is_none());
    assert_eq!(
        account(json!(7)).map(|_| ()),
        Err(Stop::Poison("recipientAccountId"))
    );
}

#[test]
fn an_opened_case_is_stored_and_told_to_both() {
    let payload = json!({
        "supportRequestId": "sup_1",
        "orderId": ORDER,
        "buyerAccountId": "acc_buyer",
        "sellerAccountId": "acc_seller",
        "flowType": "order-issue",
        "sellerResponseDueAt": null,
    });
    let (stored, told) = support::opened(&fact(CASE_OPENED, payload)).unwrap();
    let text = |value: &str| Some(value.to_owned());
    assert_eq!(
        stored,
        [
            text("sup_1"),
            text(ORDER),
            text("acc_buyer"),
            text("acc_seller"),
            text("order-issue"),
            None,
            text("3"),
        ]
    );
    assert_eq!(
        recipients(&told),
        [
            (CASE_OPENED, "acc_seller".to_owned()),
            (CASE_OPENED, "acc_buyer".to_owned()),
        ]
    );
    assert!(told[0].body.contains("Respond by as soon as possible"));
    assert_eq!(
        (told[0].criticality, told[1].criticality),
        ("commerce", "operational")
    );
    for id in [json!(null), json!("a b"), json!({})] {
        assert_eq!(
            support::opened(&fact(CASE_OPENED, json!({ "supportRequestId": id }))).map(|_| ()),
            Err(Stop::Poison("supportRequestId"))
        );
    }
}

#[test]
fn each_later_fact_tells_who_it_concerns() {
    let offer = |by: &str, with: &str| json!({ "offerId": "off_1", "offeredByRole": by, "pendingWithRole": with, "resolutionType": "partial-refund" });
    let (buyer, seller) = ("acc_buyer", "acc_seller");
    for (kind, payload, told) in [
        (
            CASE_RESPONSE,
            json!({ "offer": offer("seller", "buyer") }),
            vec![buyer],
        ),
        (
            CASE_RESPONSE,
            json!({ "offer": offer("buyer", "seller") }),
            vec![seller],
        ),
        (
            CASE_RESPONSE,
            json!({ "offer": offer("seller", "support") }),
            vec![],
        ),
        (
            CASE_RESPONSE,
            json!({ "response": { "submittedByRole": "buyer" } }),
            vec![seller],
        ),
        (
            CASE_RESPONSE,
            json!({ "response": { "submittedByRole": "seller" } }),
            vec![buyer],
        ),
        (
            CASE_RESPONSE,
            json!({ "response": { "submittedByRole": "support" } }),
            vec![],
        ),
        (
            CASE_OFFER_DECLINED,
            json!({ "offer": offer("buyer", "seller") }),
            vec![buyer],
        ),
        (
            CASE_OFFER_DECLINED,
            json!({ "offer": offer("support", "buyer") }),
            vec![],
        ),
        (CASE_ESCALATED, json!({}), vec![buyer, seller]),
        (CASE_CANCELLED, json!({}), vec![buyer, seller]),
        (CASE_REMINDER, json!({ "actingRole": "buyer" }), vec![buyer]),
        (
            CASE_REMINDER,
            json!({ "actingRole": "seller" }),
            vec![seller],
        ),
        (CASE_REMINDER, json!({ "actingRole": "support" }), vec![]),
        (CASE_RETURN_DELIVERED, json!({}), vec![seller]),
        (CASE_RETURN_DISPUTED, json!({}), vec![buyer]),
        (
            CASE_RETURN_DECIDED,
            json!({ "outcome": "full" }),
            vec![seller],
        ),
        (
            CASE_RETURN_DECIDED,
            json!({ "outcome": "part" }),
            vec![seller, buyer],
        ),
        (
            CASE_RETURN_DECIDED,
            json!({ "outcome": "none" }),
            vec![seller, buyer],
        ),
        (CASE_RETURN_DECIDED, json!({ "outcome": "half" }), vec![]),
        (CASE_RETURN_DECIDED, json!({}), vec![]),
        (CASE_RETURN_REFUNDED, json!({}), vec![buyer]),
    ] {
        let all = followed(kind, payload.clone()).unwrap();
        let expected: Vec<_> = told.iter().map(|who| (kind, (*who).to_owned())).collect();
        assert_eq!(recipients(&all), expected, "{kind} {payload}");
        for message in &all {
            assert!(message.title.contains(ORDER_NAME), "{}", message.title);
            assert_eq!(message.href.as_deref(), Some("/account/support/sup_1"));
        }
    }
    for (kind, name) in [(CASE_RESPONSE, "response"), (CASE_OFFER_DECLINED, "offer")] {
        assert_eq!(
            followed(kind, json!({})).map(|_| ()),
            Err(Stop::Poison(name))
        );
    }
    let answered = |payload: Value| data(&followed(CASE_RESPONSE, payload).unwrap()[0]);
    let by_buyer = json!({ "submittedByRole": "buyer" });
    assert_eq!(
        answered(json!({ "response": by_buyer }))["hasOffer"],
        json!(true)
    );
    assert_eq!(
        answered(json!({ "response": by_buyer, "offer": null }))["hasOffer"],
        json!(false)
    );
}

#[test]
fn a_decided_return_says_what_it_means_for_each_party() {
    let decided = |outcome: &str| {
        let payload = json!({ "outcome": outcome, "refundAmount": "4.00", "decidedAt": NOW });
        followed(CASE_RETURN_DECIDED, payload).unwrap()
    };
    for (outcome, bodies) in [
        (
            "full",
            vec!["decided on a full refund for the buyer. The case shows why. No action"],
        ),
        (
            "part",
            vec![
                "reviewed the return and decided on a refund of part of the price.",
                "reviewed your return and decided on a refund of part of the price.",
            ],
        ),
        (
            "none",
            vec![
                "reviewed the return and decided against a refund.",
                "reviewed your return and decided against a refund.",
            ],
        ),
    ] {
        let all = decided(outcome);
        assert_eq!(all.len(), bodies.len(), "{outcome}");
        for ((message, body), who) in all.iter().zip(bodies).zip(["acc_seller", "acc_buyer"]) {
            assert!(message.body.contains(body), "{}", message.body);
            assert_eq!(message.template_id, "support_dispute_return_decided");
            assert_eq!(data(message)["outcome"], json!(outcome));
            assert_eq!(
                message.key,
                format!("notifications:support:return-decided:sup_1:{NOW}:{who}")
            );
        }
    }
}

#[test]
fn a_reminder_says_what_happens_at_its_deadline() {
    let reminder = |outcome: Value| {
        let payload = json!({ "actingRole": "seller", "dueAt": AT, "remindedAt": NOW, "deadlineOutcome": outcome });
        followed(CASE_REMINDER, payload).unwrap().remove(0)
    };
    let automatic =
        reminder(json!({ "type": "automatic-resolution", "resolutionType": "full-refund" }));
    assert_eq!(
        automatic.body,
        format!(
            "Your response is still needed. Respond by {AT}, or a full refund is applied automatically."
        )
    );
    assert_eq!(data(&automatic)["resolutionType"], json!("full-refund"));
    assert!(automatic.key.ends_with(&format!(":{AT}:acc_seller")));
    let review = reminder(json!({ "type": "support-review", "resolutionType": "full-refund" }));
    assert!(
        review
            .body
            .ends_with("moves to Chase Sets support review automatically.")
    );
    assert_eq!(data(&review)["resolutionType"], json!(null));
    let older = reminder(json!(null));
    assert!(older.body.ends_with("to keep the case out of review."));
    assert_eq!(data(&older)["deadlineOutcomeType"], json!(null));
    assert!(older.key.ends_with(&format!(":{NOW}:acc_seller")));
}

#[test]
fn a_resolution_names_who_decided_it() {
    let resolve = |resolution: Value| {
        support::resolved(&fact(
            CASE_RESOLVED,
            json!({
                "supportRequestId": "sup_1",
                "orderId": "ord_1",
                "buyerAccountId": "acc_buyer",
                "sellerAccountId": "acc_seller",
                "resolution": resolution,
            }),
        ))
    };
    for (basis, body, binding) in [
        (
            "operator-finding",
            "Chase Sets support decided this case: replacement.",
            true,
        ),
        (
            "party-accepted-resolution",
            "Both parties agreed on replacement.",
            false,
        ),
        (
            "deterministic-policy",
            "This case was resolved automatically with replacement.",
            false,
        ),
        ("other", "This case was resolved with replacement.", false),
    ] {
        let all = resolve(json!({
            "resolutionType": "replacement",
            "evidenceBasis": { "type": basis },
            "resolvedAt": AT,
        }))
        .unwrap();
        assert_eq!(
            recipients(&all),
            [
                (CASE_RESOLVED, "acc_buyer".to_owned()),
                (CASE_RESOLVED, "acc_seller".to_owned()),
            ]
        );
        assert!(all[0].body.starts_with(body), "{}", all[0].body);
        assert_eq!(data(&all[0])["binding"], json!(binding));
        assert_eq!(
            all[0].key,
            format!("notifications:support:resolved:sup_1:{AT}:acc_buyer")
        );
    }
    let unnamed = resolve(json!({ "resolutionType": "swap", "evidenceBasis": {} })).unwrap();
    assert!(
        unnamed[0]
            .body
            .contains("[missing:en:notifications.intents.supportDispute.resolution.swap]")
    );
    assert_eq!(
        resolve(json!(null)).map(|_| ()),
        Err(Stop::Poison("resolution"))
    );
    assert_eq!(
        resolve(json!({})).map(|_| ()),
        Err(Stop::Poison("evidenceBasis"))
    );
}

#[test]
fn only_a_typed_ulid_has_a_display_reference() {
    for (id, shown) in [
        (ORDER, ORDER_NAME),
        ("sup_01jabcdefghjkmnpqrstvwxyz0", "SUP-STVWXYZ0"),
        (
            "acc_01JABCDEFGHJKMNPQRSTVWXYZ0",
            "acc_01JABCDEFGHJKMNPQRSTVWXYZ0",
        ),
        (
            "ord_01JABCDEFGHJKMNPQRSTVWXYZU",
            "ord_01JABCDEFGHJKMNPQRSTVWXYZU",
        ),
        ("ord_seed_checkout_pending", "ord_seed_checkout_pending"),
        ("ord", "ord"),
    ] {
        assert_eq!(reference(&Js::text(id)), Js::text(shown));
    }
    assert_eq!(reference(&Js::count(7)), Js::count(7));
    assert_eq!(reference(&Js::Undefined), Js::Undefined);
}

/// The incumbent's page read refuses such a row before any handler runs.
#[test]
fn a_payload_that_is_no_object_stalls_every_type() {
    for kind in REPLAYS.iter().flat_map(|(replay, _)| replay.event_types) {
        for payload in [json!(null), json!([]), json!("x"), json!(7)] {
            let row = fact(kind, payload);
            let read = match *kind {
                ATTENTION_REQUESTED | FOLLOW_UP_REQUESTED | ATTENTION_DIGEST => {
                    operations::feedback(&row, "tnt_1").map(|_| ())
                }
                CASE_OPENED => support::opened(&row).map(|_| ()),
                CASE_RESOLVED => support::resolved(&row).map(|_| ()),
                kind if PLATFORM_OPERATIONS.event_types.contains(&kind) => {
                    assert_eq!(support::case_id(&row), Err(Stop::Data));
                    support::followed(&row, &stored()).map(|_| ())
                }
                _ => messages(&row).map(|_| ()),
            };
            assert_eq!(read, Err(Stop::Data), "{kind}");
        }
    }
    assert!(told("ordering.order.paid", json!([])).unwrap().is_empty());
}
