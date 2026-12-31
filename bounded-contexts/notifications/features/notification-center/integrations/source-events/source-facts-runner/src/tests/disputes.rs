//! The payment dispute group: its contract, the pinned incumbent and what each
//! report tells.
use super::*;
use crate::disputes::{DISPUTE_PROJECTION, DISPUTED, ORDER, QUEUED_SQL, Report};
use crate::message::Message;

const ORD: &str = "ord_01JABCDEFGHJKMNPQRSTVWXYZ0";
const AT: &str = "2026-12-01T00:00:00.000Z";

#[test]
fn the_group_is_the_one_notifications_declares() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runners = contract["runners"].as_array().unwrap().iter();
    let found: Vec<&Value> = runners
        .filter(|s| s["projectionName"] == json!(DISPUTE_PROJECTION))
        .collect();
    let [s] = found.as_slice() else {
        panic!("one subscription");
    };
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:notifications.{DISPUTE_PROJECTION}")
    );
    for (name, value) in [
        ("subscriptionName", json!(REPLAY.subscription)),
        ("handlerKind", json!("projection")),
        ("sourceContextName", json!(REPLAY.source)),
        ("targetContextName", json!(REPLAY.target)),
        ("subscriptionVersion", json!(REPLAY.version)),
        ("checkpointKey", json!(REPLAY.checkpoint)),
        ("order", json!(ORDER)),
        ("errorPolicy", json!("strict-per-stream")),
        ("checkpointBatchSize", json!(REPLAY.checkpoint_stride.get())),
        ("eventTypes", json!(REPLAY.event_types)),
        ("inlineApply", json!(false)),
        ("projectionCascadeChunkSize", json!("<undefined>")),
        ("projectionTransactionTimeoutMs", json!("<undefined>")),
        ("projectionStatementTimeoutMs", json!("<undefined>")),
        ("streamPrefixes", json!("<undefined>")),
        ("handlers", json!({ DISPUTED: "<function>" })),
    ] {
        assert_eq!(s[name], value, "{name}");
    }
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../../context.json")).unwrap();
    let groups = context["projectionGroups"].as_array().unwrap().iter();
    let declared: Vec<&Value> = groups
        .filter(|g| g["projectionName"] == json!(DISPUTE_PROJECTION))
        .collect();
    assert_eq!(
        declared,
        [&json!({
            "projectionName": DISPUTE_PROJECTION,
            "sourceContextNames": ["payments"],
            "ownedTables": [],
            "sideEffectOnly": true,
            "requiredDuringBootstrap": false,
            "resetStrategy": "replay-only",
        })]
    );
    assert_eq!(REPLAY.revision, 1);
}

#[test]
fn the_notices_are_the_incumbent_text() {
    let mapper = source(include_str!("../../../payment-dispute-notifications.ts"));
    assert_eq!((mapper.len(), fnv(&mapper)), (5309, 0x96d4_b40a_95dc_aebb));
    let services = source(include_str!("../../../../../api/services.ts"));
    let directory = slice(
        &services,
        "function createPostgresQueuedNotifications(",
        "\n}\n",
    );
    assert_eq!(directory.matches(&format!("\"{QUEUED_SQL}\"")).count(), 1);
}

fn report(more: Value) -> Fact {
    let mut payload = json!({
        "paymentId": "pay_1",
        "providerDisputeId": "dp_1",
        "sellerPayouts": [{ "orderId": ORD, "sellerAccountId": "acc_s" }],
    });
    for (name, value) in more.as_object().unwrap() {
        payload[name] = value.clone();
    }
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 3,
        position: 9,
        kind: DISPUTED.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// An order's later keys, and its message or why it has none.
type Told = (Vec<String>, Result<Message, Stop>);

fn told(more: Value) -> Result<Vec<Told>, Stop> {
    let row = report(more);
    let report = Report::read(&row)?;
    let each = report.payouts().map(|payout| {
        let payout = payout?;
        Ok((report.later(&payout), report.message(&payout)))
    });
    each.collect()
}

#[test]
fn a_report_says_where_the_dispute_stands() {
    let stage = |stage: &str| format!("notifications:payments:dispute_{stage}:dp_1:{ORD}");
    for (message, lifecycle, notice, later) in [
        (None, None, "opened", &["won", "lost"][..]),
        (Some("needs_response"), None, "opened", &["won", "lost"]),
        (Some("won"), None, "won", &[]),
        (Some("needs_response"), Some("lost"), "lost", &[]),
        (
            Some("won"),
            Some("under_review"),
            "opened",
            &["won", "lost"],
        ),
        (
            Some("warning_needs_response"),
            None,
            "inquiry",
            &["inquiryClosed", "opened", "won", "lost"],
        ),
        (Some("warning_under_review"), Some("won"), "won", &[]),
        (
            Some("warning_closed"),
            Some("won"),
            "inquiryClosed",
            &["opened", "won", "lost"],
        ),
        (None, Some("warning_closed"), "opened", &["won", "lost"]),
    ] {
        let told = told(json!({ "disputeMessage": message, "disputeLifecycleState": lifecycle }));
        let [(keys, Ok(message))] = &told.unwrap()[..] else {
            panic!("one message");
        };
        assert_eq!(message.key, stage(notice));
        assert_eq!(
            message.message_type,
            format!("payments.payment-dispute.{notice}")
        );
        assert_eq!(
            message.template_id,
            format!("seller_payment_dispute_{notice}")
        );
        assert!(!message.title.contains("[missing"), "{}", message.title);
        assert!(!message.body.contains("[missing"), "{}", message.body);
        assert_eq!(
            keys,
            &later.iter().map(|name| stage(name)).collect::<Vec<_>>()
        );
    }
}

#[test]
fn each_seller_is_told_of_their_own_order() {
    let row = report(json!({
        "providerDisputeId": null,
        "sellerPayouts": [
            { "orderId": ORD, "sellerAccountId": "acc_a" },
            { "orderId": "ord_2" },
        ],
    }));
    let read = Report::read(&row).unwrap();
    let messages: Vec<Message> = read
        .payouts()
        .map(|payout| read.message(&payout.unwrap()).unwrap())
        .collect();
    let href = format!("/account/sales/{ORD}");
    assert_eq!(
        messages[0].enqueues(&row, DISPUTE_PROJECTION, AT)[0][1..8],
        [
            format!("notifications:payments:dispute_opened:pay_1-dispute:{ORD}"),
            "web".into(),
            "payments.payment-dispute.opened".into(),
            "commerce".into(),
            "evt_1".into(),
            json_of(&messages[0]),
            format!(
                r#"{{"channel":"web","recipient":{{"accountId":"acc_a"}},"actionHref":"{href}"}}"#
            ),
        ]
    );
    assert_eq!(
        messages[0].enqueues(&row, DISPUTE_PROJECTION, AT)[0][11],
        DISPUTE_PROJECTION
    );
    assert_eq!(
        messages[0].template_data,
        format!(r#"{{"orderId":"{ORD}","orderHref":"{href}"}}"#)
    );
    assert_eq!(messages[0].title, "Payment dispute on order ORD-STVWXYZ0");
    assert_eq!(
        messages[1].channels[0].json,
        r#"{"channel":"web","recipient":{},"actionHref":"/account/sales/ord_2"}"#
    );
}

fn json_of(message: &Message) -> String {
    message.json("evt_1")
}

#[test]
fn a_report_nobody_can_be_told_of() {
    for nobody in [json!(null), json!([])] {
        assert!(told(json!({ "sellerPayouts": nobody })).unwrap().is_empty());
    }
    let payout = |order: Value| {
        let told =
            told(json!({ "sellerPayouts": [{ "orderId": order, "sellerAccountId": "acc_s" }] }));
        told.and_then(|mut all| all.remove(0).1).map(|_| ())
    };
    for unsafe_id in [json!(null), json!(""), json!("a/b"), json!(7), json!([ORD])] {
        assert_eq!(payout(unsafe_id), Err(Stop::Poison("orderId")));
    }
    for (more, stop) in [
        (
            json!({ "sellerPayouts": [null] }),
            Stop::Poison("sellerPayouts"),
        ),
        (
            json!({ "sellerPayouts": "ab" }),
            Stop::Unported("sellerPayouts"),
        ),
        (
            json!({ "disputeMessage": 7 }),
            Stop::Unported("disputeMessage"),
        ),
        (
            json!({ "disputeLifecycleState": {} }),
            Stop::Unported("disputeLifecycleState"),
        ),
        (
            json!({ "sellerPayouts": [{ "orderId": ORD, "sellerAccountId": [] }] }),
            Stop::Unported("sellerAccountId"),
        ),
    ] {
        assert_eq!(told(more).map(|_| ()), Err(stop));
    }
    let mut row = report(json!({}));
    row.payload = json!([]);
    assert!(matches!(Report::read(&row), Err(Stop::Data)));
}
