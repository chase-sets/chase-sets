use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-21T12:00:00.000Z";
// The TypeScript group is retired and writes nothing; this runner still writes
// the delivery nothing sends until it is removed.
const PROJECTION_LENGTH: usize = 979;
const PROJECTION_FNV: u64 = 0xe538_d1e5_b8a0_deb0;
const ENQUEUE_LENGTH: usize = 2867;
const ENQUEUE_FNV: u64 = 0xa4a5_aef8_4545_4f7f;
const DELIVERY_ID_LENGTH: usize = 509;
const DELIVERY_ID_FNV: u64 = 0x8894_adbf_2da1_07b0;

fn fact(kind: &str, payload: Value, trace: Option<&str>) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: trace.map(str::to_owned),
    }
}

fn write(row: &Fact) -> Statement {
    match plan(row, NOW) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn outcome(kind: &str, payload: Value) -> Result<Option<Statement>, Stop> {
    plan(&fact(kind, payload, None), NOW)
}

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The text from `start` to the first `end` after it, inclusive.
fn slice<'a>(text: &'a str, start: &str, end: &str) -> &'a str {
    let from = text.find(start).unwrap();
    let to = from + text[from..].find(end).unwrap() + end.len();
    &text[from..to]
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:payments:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:payments.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Payments' worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Payments declares a replay-only group over the outbox, with no revision
/// of its own. The handler set enqueues into Payments' own Postgres outbox on
/// the context pool.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../../api/runtime.ts").replace("\r\n", "\n");
    assert_eq!(
        runtime
            .matches(
                r#"      createProjectionHandlerSet({
        projectionName: PAYMENTS_FRAUD_ALERT_PROJECTION,
        handlers: buildPaymentFraudAlertProjectionHandlers(notificationOutbox, PAYMENTS_FRAUD_ALERT_PROJECTION),
      }),"#
            )
            .count(),
        1
    );
    let services =
        include_str!("../../../../../../support/runtime-support/services.ts").replace("\r\n", "\n");
    assert_eq!(
        services
            .matches(
                "const notificationOutbox = options.notificationOutbox ?? createPostgresNotificationOutbox({ db });"
            )
            .count(),
        1
    );
}

/// The statement is the outbox's enqueue over its default table. The handler,
/// the enqueue and the delivery id are pinned whole, so a change to any of
/// them fails until the port is revisited.
#[test]
fn the_statement_and_message_are_the_incumbent_text() {
    let projection = include_str!("../../fraud-alert-projection.ts").replace("\r\n", "\n");
    let outbox =
        include_str!("../../../../../../../../infrastructure/notification-outbox/index.ts")
            .replace("\r\n", "\n");
    let contracts = include_str!("../../../../../../../../contracts/outbound-messaging/index.ts")
        .replace("\r\n", "\n");
    let enqueue = slice(&outbox, "    async enqueueNotification(", "\n    },");
    let delivery = slice(
        &contracts,
        "export function createNotificationDeliveryId(",
        "\n}\n",
    );
    assert!(outbox.contains(r#"const DEFAULT_TABLE_NAME = "notification_outbox";"#));
    assert!(outbox.contains("const DEFAULT_MAX_ATTEMPTS = 5;"));
    let template = slice(enqueue, "`INSERT INTO", "updated_at = EXCLUDED.updated_at`");
    assert_eq!(
        template[1..template.len() - 1].replace("${tableName}", "notification_outbox"),
        ENQUEUE_SQL
    );
    assert_eq!(
        [
            (projection.len(), fnv(&projection)),
            (enqueue.len(), fnv(enqueue)),
            (delivery.len(), fnv(delivery)),
        ],
        [
            (PROJECTION_LENGTH, PROJECTION_FNV),
            (ENQUEUE_LENGTH, ENQUEUE_FNV),
            (DELIVERY_ID_LENGTH, DELIVERY_ID_FNV),
        ],
        "the fraud alert handler or the outbox changed: revisit the port"
    );
}

#[test]
fn another_type_or_a_non_object_payload_is_not_written() {
    assert_eq!(outcome("payments.payment-captured", json!({})), Ok(None));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(outcome(WARNING_RECEIVED, payload), Err(Stop::Data));
    }
}

#[test]
fn a_warning_becomes_one_ops_alert_delivery() {
    let row = fact(
        WARNING_RECEIVED,
        json!({
            "paymentId": "pay_1",
            "orderIds": ["ord_1", "ord_2"],
            "buyerAccountId": "acc_1",
            "providerEventId": "evt_stripe_1",
            "earlyFraudWarningId": "issfr_1",
            "providerChargeReference": "ch_1",
            "fraudType": "card_never_received",
            "chargeDisputed": false,
            "receivedAt": "2026-12-01T01:02:03.000Z"
        }),
        Some("trace_1"),
    );
    let statement = write(&row);
    assert_eq!(statement.sql, ENQUEUE_SQL);
    assert_eq!(
        statement.values,
        [
            r#"notification-delivery:v1:payments%3Afraud-alert%3Aevt_1:ops-alert:1"#,
            "payments:fraud-alert:evt_1",
            "ops-alert",
            r#"payments.early-fraud-warning"#,
            "operational",
            "trace_1",
            r#"{"messageType":"payments.early-fraud-warning","criticality":"operational","title":"Stripe fraud signal received","body":"Stripe early-fraud-warning for payment pay_1.","templateId":"payments-fraud-alert-v1","templateVersion":1,"locale":"en-US","templateData":{"kind":"early-fraud-warning","paymentId":"pay_1","buyerAccountId":"acc_1","orderIds":"ord_1,ord_2","providerEventId":"evt_stripe_1","signalId":"issfr_1","providerChargeReference":"ch_1","fraudType":"card_never_received","reason":null,"outcome":null,"chargeDisputed":false,"occurredAt":"2026-12-01T01:02:03.000Z"},"channels":[{"channel":"ops-alert","payload":{"context":"payments","kind":"early-fraud-warning","paymentId":"pay_1","buyerAccountId":"acc_1","orderIds":"ord_1,ord_2","signalId":"issfr_1"}}],"idempotencyKey":"payments:fraud-alert:evt_1","correlationId":"trace_1","actor":{"accountId":"acc_1"}}"#,
            r#"{"channel":"ops-alert","payload":{"context":"payments","kind":"early-fraud-warning","paymentId":"pay_1","buyerAccountId":"acc_1","orderIds":"ord_1,ord_2","signalId":"issfr_1"}}"#,
            "evt_1",
            "9",
            AT,
            PROJECTION,
            "5",
            NOW,
            NOW,
        ]
    );
}

/// Undefined members are omitted, null and other primitives join as
/// `Array.prototype.join` renders them, and the fact's own time fills in.
#[test]
fn absent_members_are_omitted_and_elements_join_as_javascript_does() {
    let statement = write(&fact(
        REVIEW_CLOSED,
        json!({ "orderIds": [null, 7, true, "o"] }),
        None,
    ));
    assert_eq!(
        statement.values[0],
        r#"notification-delivery:v1:payments%3Afraud-alert%3Aevt_1:ops-alert:1"#
    );
    assert_eq!(statement.values[3], r#"payments.fraud-review-closed"#);
    assert_eq!(statement.values[5], "evt_1");
    assert_eq!(
        statement.values[6],
        r#"{"messageType":"payments.fraud-review-closed","criticality":"operational","title":"Stripe fraud signal received","body":"Stripe fraud-review-closed for payment undefined.","templateId":"payments-fraud-alert-v1","templateVersion":1,"locale":"en-US","templateData":{"kind":"fraud-review-closed","orderIds":",7,true,o","providerChargeReference":null,"fraudType":null,"reason":null,"outcome":null,"chargeDisputed":null,"occurredAt":"2026-12-01T00:00:00.000Z"},"channels":[{"channel":"ops-alert","payload":{"context":"payments","kind":"fraud-review-closed","orderIds":",7,true,o"}}],"idempotencyKey":"payments:fraud-alert:evt_1","correlationId":"evt_1","actor":{}}"#
    );
    assert_eq!(
        statement.values[7],
        r#"{"channel":"ops-alert","payload":{"context":"payments","kind":"fraud-review-closed","orderIds":",7,true,o"}}"#
    );
}

/// `??` passes over undefined and null only: a null signal falls through to
/// the next, and the last operand is taken as it is. (An empty trace id is kept
/// here, but neither source passes one: both read a stored empty trace id as
/// absent, so it falls back to the event id.)
#[test]
fn nullish_chains_follow_javascript() {
    let mut row = fact(
        REVIEW_OPENED,
        json!({
            "paymentId": 12.5,
            "orderIds": [],
            "buyerAccountId": null,
            "providerEventId": null,
            "earlyFraudWarningId": null,
            "providerReviewId": "prv_1",
            "reason": "rule",
            "outcome": null,
            "openedAt": null,
            "closedAt": "2026-12-02T00:00:00.000Z"
        }),
        Some(""),
    );
    row.id = "evt é/1".into();
    let statement = write(&row);
    assert_eq!(
        statement.values[0],
        r#"notification-delivery:v1:payments%3Afraud-alert%3Aevt%20%C3%A9%2F1:ops-alert:1"#
    );
    assert_eq!(statement.values[1], "payments:fraud-alert:evt é/1");
    assert_eq!(statement.values[5], "");
    assert_eq!(
        statement.values[6],
        r#"{"messageType":"payments.fraud-review-opened","criticality":"operational","title":"Stripe fraud signal received","body":"Stripe fraud-review-opened for payment 12.5.","templateId":"payments-fraud-alert-v1","templateVersion":1,"locale":"en-US","templateData":{"kind":"fraud-review-opened","paymentId":12.5,"buyerAccountId":null,"orderIds":"","providerEventId":null,"signalId":"prv_1","providerChargeReference":null,"fraudType":null,"reason":"rule","outcome":null,"chargeDisputed":null,"occurredAt":"2026-12-02T00:00:00.000Z"},"channels":[{"channel":"ops-alert","payload":{"context":"payments","kind":"fraud-review-opened","paymentId":12.5,"buyerAccountId":null,"orderIds":"","signalId":"prv_1"}}],"idempotencyKey":"payments:fraud-alert:evt é/1","correlationId":"","actor":{"accountId":null}}"#
    );
    assert_eq!(
        statement.values[7],
        r#"{"channel":"ops-alert","payload":{"context":"payments","kind":"fraud-review-opened","paymentId":12.5,"buyerAccountId":null,"orderIds":"","signalId":"prv_1"}}"#
    );
    assert_eq!(statement.values[8], "evt é/1");
    let statement = write(&fact(
        REVIEW_OPENED,
        json!({ "orderIds": ["a"], "earlyFraudWarningId": null, "providerEventId": null }),
        None,
    ));
    assert_eq!(
        statement.values[6],
        r#"{"messageType":"payments.fraud-review-opened","criticality":"operational","title":"Stripe fraud signal received","body":"Stripe fraud-review-opened for payment undefined.","templateId":"payments-fraud-alert-v1","templateVersion":1,"locale":"en-US","templateData":{"kind":"fraud-review-opened","orderIds":"a","providerEventId":null,"signalId":null,"providerChargeReference":null,"fraudType":null,"reason":null,"outcome":null,"chargeDisputed":null,"occurredAt":"2026-12-01T00:00:00.000Z"},"channels":[{"channel":"ops-alert","payload":{"context":"payments","kind":"fraud-review-opened","orderIds":"a","signalId":null}}],"idempotencyKey":"payments:fraud-alert:evt_1","correlationId":"evt_1","actor":{}}"#
    );
}

/// `orderIds.join` throws for anything but an array, which quarantines the
/// stream whatever else the fact holds.
#[test]
fn order_ids_that_are_not_an_array_quarantine() {
    for order_ids in [json!(null), json!("ord_1"), json!(1), json!({ "join": 1 })] {
        assert_eq!(
            outcome(
                WARNING_RECEIVED,
                json!({ "paymentId": {}, "orderIds": order_ids })
            ),
            Err(Stop::Poison("orderIds"))
        );
    }
    assert_eq!(
        outcome(REVIEW_OPENED, json!({ "paymentId": "pay_1" })),
        Err(Stop::Poison("orderIds"))
    );
}

/// An object, or an array holding one, that the incumbent renders into the
/// message stalls instead of guessing JavaScript's text.
#[test]
fn objects_the_incumbent_renders_stall() {
    for (payload, member) in [
        (json!({ "orderIds": [[1]] }), "orderIds"),
        (json!({ "orderIds": [{}] }), "orderIds"),
        (json!({ "orderIds": [], "paymentId": [1] }), "paymentId"),
        (
            json!({ "orderIds": [], "paymentId": { "a": 1 } }),
            "paymentId",
        ),
        (
            json!({ "orderIds": [], "buyerAccountId": {} }),
            "buyerAccountId",
        ),
        (
            json!({ "orderIds": [], "providerEventId": { "b": 1, "a": 2 } }),
            "providerEventId",
        ),
        (
            json!({ "orderIds": [], "earlyFraudWarningId": {} }),
            "signalId",
        ),
        (json!({ "orderIds": [], "reason": { "a": 1 } }), "reason"),
        (json!({ "orderIds": [], "receivedAt": {} }), "occurredAt"),
    ] {
        assert_eq!(
            outcome(WARNING_RECEIVED, payload),
            Err(Stop::Unrendered(member))
        );
    }
    // An array of primitives keeps its order, so it is written.
    let statement = write(&fact(
        WARNING_RECEIVED,
        json!({ "orderIds": [], "paymentId": "p", "reason": ["a", 1, null] }),
        None,
    ));
    assert!(statement.values[6].contains(r#""reason":["a",1,null]"#));
}

#[test]
fn ids_are_uri_encoded_as_encode_uri_component() {
    assert_eq!(
        encode_component("a-z_A.Z!~*'()0 9:/?#[]@$&+,;=%é😀"),
        "a-z_A.Z!~*'()0%209%3A%2F%3F%23%5B%5D%40%24%26%2B%2C%3B%3D%25%C3%A9%F0%9F%98%80"
    );
}
