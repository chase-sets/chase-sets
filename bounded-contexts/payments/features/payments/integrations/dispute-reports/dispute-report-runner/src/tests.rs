use super::*;
use serde_json::json;

fn fact(payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 3,
        position: 3,
        kind: DISPUTED.into(),
        payload,
        recorded_at: "2026-12-01T10:00:00.000Z".into(),
        occurred_at: "2026-12-01T10:00:00.000Z".into(),
        trace_id: None,
    }
}

const AT: &str = "2026-12-01T09:00:00.000Z";

fn reported(message: Value, lifecycle: Value) -> Report {
    let read = Report::read(&fact(json!({
        "paymentId": "pay_1",
        "orderIds": ["ord_2", "ord_1", "ord_2"],
        "amount": "12.50",
        "providerDisputeId": "dp_1",
        "disputeMessage": message,
        "disputeLifecycleState": lifecycle,
        "disputedAt": AT,
        "fundsWithdrawn": false,
    })));
    read.unwrap()
}

fn at() -> Bind {
    text(AT)
}

const NONE: Bind = Bind::Text(None);

/// The file and the statement of each group, and Marketplace's.
const INCUMBENTS: [(&str, &str); 4] = [
    (
        include_str!(
            "../../../../../../../fulfillment/features/shipments/integrations/source/payment-dispute-source.ts"
        ),
        FULFILLMENT_SQL,
    ),
    (
        include_str!(
            "../../../../../../../ordering/features/orders/integrations/payment-disputes/payment-dispute-projection.ts"
        ),
        ORDERING_SQL,
    ),
    (
        include_str!(
            "../../../../../../../platform-operations/features/support-requests/integrations/source/payment-dispute-source-projection.ts"
        ),
        SUPPORT_SQL,
    ),
    (
        include_str!(
            "../../../../../../../marketplace/features/seller-metrics/integrations/source/payment-dispute-source.ts"
        ),
        SELLER_METRICS_SQL,
    ),
];

#[test]
fn the_statements_and_the_state_are_the_incumbents() {
    let state = "): \"inquiry\" | \"open\" | \"won\" | \"lost\" {
  const state = data.disputeLifecycleState ?? data.disputeMessage;
  if (state === \"won\" || state === \"warning_closed\") return \"won\";
  if (state === \"lost\") return \"lost\";
  return data.disputeMessage?.startsWith(\"warning_\") ? \"inquiry\" : \"open\";
}";
    for (incumbent, sql) in INCUMBENTS {
        let incumbent = incumbent.replace("\r\n", "\n");
        let newer = format!("const newer = `{}`;", newer!());
        assert!(incumbent.contains(&newer), "{sql}");
        let incumbent = incumbent.replace("${newer}", newer!());
        assert!(incumbent.contains(&format!("`{sql}`")), "{sql}");
        assert!(incumbent.contains(state), "{sql}");
    }
}

#[test]
fn the_replays_are_the_worker_graphs() {
    let graphs = [
        (
            FULFILLMENT_REPLAY,
            include_str!("../../../../../../../fulfillment/tests/worker-graph.contract.json"),
        ),
        (
            ORDERING_REPLAY,
            include_str!("../../../../../../../ordering/tests/worker-graph.contract.json"),
        ),
        (
            SUPPORT_REPLAY,
            include_str!(
                "../../../../../../../platform-operations/tests/worker-graph.contract.json"
            ),
        ),
    ];
    for (replay, graph) in graphs {
        let graph: Value = serde_json::from_str(graph).unwrap();
        let mut runners = graph["runners"].as_array().unwrap().iter();
        let runner = runners.find(|runner| runner["projectionName"] == replay.projection);
        let runner = runner.unwrap();
        assert_eq!(runner["subscriptionName"], replay.subscription);
        assert_eq!(runner["sourceContextName"], replay.source);
        assert_eq!(runner["targetContextName"], replay.target);
        assert_eq!(runner["subscriptionVersion"], replay.version);
        assert_eq!(runner["checkpointKey"], replay.checkpoint);
        assert_eq!(runner["eventTypes"], json!(replay.event_types));
        assert_eq!(runner["checkpointBatchSize"], 100);
        assert_eq!(runner["streamPrefixes"], "<undefined>");
        let lease = format!("projection-group:{}.{}", replay.target, replay.projection);
        assert_eq!(replay.lease, lease);
    }
}

#[test]
fn a_report_is_in_the_state_the_provider_gives() {
    for (message, lifecycle, state, is_inquiry) in [
        (json!("needs_response"), json!(null), State::Open, false),
        (json!(null), json!(null), State::Open, false),
        (
            json!("warning_needs_response"),
            json!(null),
            State::Inquiry,
            true,
        ),
        (json!("warning_closed"), json!(null), State::Won, true),
        (json!("won"), json!(null), State::Won, false),
        (json!("lost"), json!(null), State::Lost, false),
        // The lifecycle counts first, but only the message tells an inquiry.
        (json!("lost"), json!("under_review"), State::Open, false),
        (
            json!("warning_under_review"),
            json!("open"),
            State::Inquiry,
            true,
        ),
        (
            json!("warning_under_review"),
            json!("lost"),
            State::Lost,
            true,
        ),
        (json!("needs_response"), json!("won"), State::Won, false),
        (json!(" warning_closed"), json!(null), State::Open, false),
    ] {
        let read = reported(message.clone(), lifecycle.clone());
        assert_eq!(
            (read.state, read.is_inquiry),
            (state, is_inquiry),
            "{message} {lifecycle}"
        );
    }
}

#[test]
fn each_order_is_written_once_and_an_inquiry_disputes_nothing() {
    let open = reported(json!("needs_response"), json!(null));
    assert_eq!(open.orders, ["ord_2", "ord_1"]);
    assert_eq!(open.held()[2..], [text("open"), at(), at(), NONE]);
    let asked = reported(json!("warning_needs_response"), json!(null));
    assert_eq!(asked.held()[2..], [text("inquiry"), NONE, at(), NONE]);
    let closed = reported(json!("warning_closed"), json!(null));
    assert_eq!(closed.held()[2..], [text("won"), NONE, at(), at()]);
}

#[test]
fn each_group_binds_what_its_table_keeps() {
    let data = json!({"paymentId": "pay_1", "orderIds": ["ord_1"], "amount": 5, "disputedAt": AT});
    let values = |group| {
        let planned = plan(group, &fact(data.clone())).unwrap().unwrap();
        planned.values
    };
    let orders = Bind::Texts(vec!["ord_1".into()]);
    // Without the provider's id the payment's stands for it.
    let dispute = text("pay_1-dispute");
    let (payment, open) = (text("pay_1"), text("open"));
    assert_eq!(
        values(Group::Fulfillment),
        [
            dispute.clone(),
            payment.clone(),
            orders.clone(),
            open.clone(),
            text("5"),
            at(),
            at(),
            NONE
        ]
    );
    assert_eq!(
        values(Group::Ordering),
        [orders.clone(), dispute.clone(), payment, open.clone(), at()]
    );
    assert_eq!(
        values(Group::Support),
        [orders, dispute, open, at(), at(), NONE]
    );
}

#[test]
fn a_payload_of_another_shape_is_refused() {
    let read = |payload| plan(Group::Support, &fact(payload)).unwrap_err();
    assert_eq!(read(json!([1])), Refusal::Data);
    for (payload, member) in [
        (json!({"orderIds": []}), "paymentId"),
        (json!({"paymentId": "pay_1"}), "orderIds"),
        (
            json!({"paymentId": "pay_1", "orderIds": "ord_1"}),
            "orderIds",
        ),
        (
            json!({"paymentId": "pay_1", "orderIds": [null]}),
            "orderIds",
        ),
        (
            json!({"paymentId": "pay_1", "orderIds": [], "disputeMessage": 1}),
            "disputeMessage",
        ),
        (json!({"paymentId": ["pay_1"], "orderIds": []}), "paymentId"),
    ] {
        assert_eq!(read(payload), Refusal::Member(member));
    }
    let other = Fact {
        kind: "payments.payment-refunded".into(),
        ..fact(json!(1))
    };
    assert_eq!(plan(Group::Support, &other), Ok(None));
}
