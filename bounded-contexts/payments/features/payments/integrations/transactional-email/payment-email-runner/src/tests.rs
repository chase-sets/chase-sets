use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-21T12:00:00.000Z";
const PROJECTOR_LENGTH: usize = 2013;
const PROJECTOR_FNV: u64 = 0xf2e1_2831_700f_1bb6;
const INTENTS_LENGTH: usize = 1767;
const INTENTS_FNV: u64 = 0x084d_c76e_d03c_8837;
const MESSAGE_LENGTH: usize = 1067;
const MESSAGE_FNV: u64 = 0xff3e_cfe1_ad89_caaa;
const DEFINE_LENGTH: usize = 3504;
const DEFINE_FNV: u64 = 0x16ff_80c0_2b43_cf87;
const DISPLAY_LENGTH: usize = 4085;
const DISPLAY_FNV: u64 = 0xe2a1_ff92_cab8_46da;
const ENQUEUE_LENGTH: usize = 2867;
const ENQUEUE_FNV: u64 = 0xa4a5_aef8_4545_4f7f;
const DELIVERY_ID_LENGTH: usize = 509;
const DELIVERY_ID_FNV: u64 = 0x8894_adbf_2da1_07b0;
const ULID: &str = "01JZ8Q4V6X3K9M2N5P7R8S9T0W";

fn fact(payload: Value, trace: Option<&str>) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 3,
        position: 9,
        kind: CAPTURED.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: trace.map(str::to_owned),
    }
}

fn write(row: &Fact) -> Statement {
    plan(row, "buyer@example.test", Some("acc_1"), NOW).unwrap()
}

fn capture(orders: Value) -> Value {
    json!({ "paymentId": "pay_1", "orderIds": orders, "amount": "42.50", "currencyCode": "USD" })
}

fn read(payload: Value) -> Result<Option<String>, Stop> {
    lookup(&fact(payload, None))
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

/// Payments' context.json declares no group for this projection, so it runs
/// as a local group at revision 1 with no reset and no owned tables: its
/// recovery replays without clearing anything. The handler set reads the
/// order inputs and enqueues into Payments' own Postgres outbox, both on the
/// context pool, which the services pass to the payment runtime.
#[test]
fn the_context_declares_no_group_and_the_outbox_is_the_context_pool() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    assert!(
        context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["projectionName"] != json!(PROJECTION))
    );
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../../api/runtime.ts").replace("\r\n", "\n");
    assert_eq!(
        runtime
            .matches(
                r#"      createProjectionHandlerSet({
        projectionName: PAYMENTS_PAYMENT_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildPaymentTransactionalEmailProjectionHandlers(
          deps.db,
          notificationOutbox,
          PAYMENTS_PAYMENT_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
      }),"#
            )
            .count(),
        1
    );
    assert_eq!(
        runtime
            .matches(
                "const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();"
            )
            .count(),
        1
    );
    let services =
        include_str!("../../../../../../support/runtime-support/services.ts").replace("\r\n", "\n");
    for line in [
        "const db = pool as PgQueryable;",
        "const notificationOutbox = options.notificationOutbox ?? createPostgresNotificationOutbox({ db });",
    ] {
        assert_eq!(services.matches(line).count(), 1, "{line}");
    }
    let payments = slice(
        &services,
        "  const payments = createPaymentRuntime({",
        "\n  });",
    );
    assert!(payments.contains("\n    db,\n"));
    assert!(payments.contains("\n    notificationOutbox,\n"));
}

/// The statement is the outbox's enqueue over its default table. The
/// projector, the intent, the message builder, `defineTransactionalEmail`, the
/// display reference, the enqueue and the delivery id are pinned whole, so a
/// change to any of them fails until the port is revisited.
#[test]
fn the_statement_and_message_are_the_incumbent_text() {
    let projector = include_str!("../../transactional-email-projector.ts").replace("\r\n", "\n");
    let intents = include_str!("../../transactional-email-intents.ts").replace("\r\n", "\n");
    let outbox =
        include_str!("../../../../../../../../infrastructure/notification-outbox/index.ts")
            .replace("\r\n", "\n");
    let contracts = include_str!("../../../../../../../../contracts/outbound-messaging/index.ts")
        .replace("\r\n", "\n");
    let define =
        include_str!("../../../../../../../../contracts/outbound-messaging/transactional-email.ts")
            .replace("\r\n", "\n");
    let display = include_str!("../../../../../../../../contracts/primitives/display-reference.ts")
        .replace("\r\n", "\n");
    let enqueue = slice(&outbox, "    async enqueueNotification(", "\n    },");
    let delivery = slice(
        &contracts,
        "export function createNotificationDeliveryId(",
        "\n}\n",
    );
    let message = slice(
        &contracts,
        "export function createTransactionalEmailNotificationMessage(",
        "\n}\n",
    );
    assert!(outbox.contains(r#"const DEFAULT_TABLE_NAME = "notification_outbox";"#));
    assert!(outbox.contains("const DEFAULT_MAX_ATTEMPTS = 5;"));
    let template = slice(enqueue, "`INSERT INTO", "updated_at = EXCLUDED.updated_at`");
    assert_eq!(
        template[1..template.len() - 1].replace("${tableName}", "notification_outbox"),
        ENQUEUE_SQL
    );
    let read = slice(&projector, "`SELECT buyer_email", "LIMIT 1`");
    assert_eq!(&read[1..read.len() - 1], RECIPIENT_SQL);
    assert_eq!(
        [
            (projector.len(), fnv(&projector)),
            (intents.len(), fnv(&intents)),
            (message.len(), fnv(message)),
            (define.len(), fnv(&define)),
            (display.len(), fnv(&display)),
            (enqueue.len(), fnv(enqueue)),
            (delivery.len(), fnv(delivery)),
        ],
        [
            (PROJECTOR_LENGTH, PROJECTOR_FNV),
            (INTENTS_LENGTH, INTENTS_FNV),
            (MESSAGE_LENGTH, MESSAGE_FNV),
            (DEFINE_LENGTH, DEFINE_FNV),
            (DISPLAY_LENGTH, DISPLAY_FNV),
            (ENQUEUE_LENGTH, ENQUEUE_FNV),
            (DELIVERY_ID_LENGTH, DELIVERY_ID_FNV),
        ],
        "the payment email handler, its message or the outbox changed: revisit the port"
    );
}

#[test]
fn another_type_or_a_non_object_payload_is_not_read() {
    let mut row = fact(capture(json!(["ord_1"])), None);
    row.kind = "payments.payment-failed".into();
    assert_eq!(lookup(&row), Ok(None));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(read(payload), Err(Stop::Data));
    }
}

/// `orderIds.length === 0` reads nothing; reading the length of a missing or
/// null list throws; any other list the read would bind as node-postgres
/// renders it stalls; string lists become its array literal.
#[test]
fn the_order_ids_follow_the_incumbent_read() {
    for empty in [json!([]), json!("")] {
        assert_eq!(read(capture(empty)), Ok(None));
    }
    assert_eq!(
        read(json!({ "paymentId": "pay_1" })),
        Err(Stop::Poison("orderIds"))
    );
    assert_eq!(read(capture(json!(null))), Err(Stop::Poison("orderIds")));
    for list in [
        json!("ord_1"),
        json!(1),
        json!({}),
        json!(true),
        json!([1]),
        json!(["a", null]),
        json!([["a"]]),
        json!([{}]),
    ] {
        assert_eq!(read(capture(list)), Err(Stop::Unrendered("orderIds")));
    }
    assert_eq!(
        read(capture(json!(["ord_2", "ord_1"]))),
        Ok(Some(r#"{"ord_2","ord_1"}"#.into()))
    );
    assert_eq!(
        read(capture(json!(["a\"b", "c\\d", "", " é,}"]))),
        Ok(Some(r#"{"a\"b","c\\d",""," é,}"}"#.into()))
    );
}

/// `row?.buyer_email?.trim() ? row.buyer_email.trim() : null`.
#[test]
fn the_recipient_is_the_trimmed_buyer_email() {
    assert_eq!(recipient(None), None);
    for blank in ["", " \t\n\u{a0}\u{feff}\u{2028}"] {
        assert_eq!(recipient(Some(blank)), None);
    }
    assert_eq!(
        recipient(Some("\u{a0} b@x.test\n")).as_deref(),
        Some("b@x.test")
    );
}

#[test]
fn a_capture_over_one_order_borrows_its_reference() {
    let order = format!("ord_{ULID}");
    let row = fact(capture(json!([order])), Some("trace_1"));
    let statement = write(&row);
    let key = "payments:payment_captured:pay_1";
    let channel = r#"{"channel":"email","to":[{"email":"buyer@example.test"}],"subject":"Payment received for ORD-7R8S9T0W","templateId":"payment_captured","templateVersion":1,"templateData":{"paymentReference":"ORD-7R8S9T0W","amount":"42.50","currencyCode":"USD"}}"#;
    assert_eq!(statement.sql, ENQUEUE_SQL);
    assert_eq!(
        statement.values,
        [
            key.to_owned(),
            key.to_owned(),
            "email".into(),
            CAPTURED.into(),
            "commerce".into(),
            "trace_1".into(),
            format!(
                r#"{{"messageType":"payments.payment-captured","criticality":"commerce","recipientAccountId":"acc_1","title":"Payment received for ORD-7R8S9T0W","body":"Payment received for ORD-7R8S9T0W","templateId":"payment_captured","templateVersion":1,"locale":"en","templateData":{{"paymentReference":"ORD-7R8S9T0W","amount":"42.50","currencyCode":"USD"}},"channels":[{channel}],"idempotencyKey":"{key}","correlationId":"trace_1","actor":{{"userId":null,"accountId":null}}}}"#
            ),
            channel.into(),
            "evt_1".into(),
            "9".into(),
            AT.into(),
            PROJECTION.into(),
            "5".into(),
            NOW.into(),
            NOW.into(),
        ]
    );
}

/// Several orders keep the payment id; a raw order id stays raw; a null
/// account is kept; no trace falls back to the event id; absent members are
/// omitted and non-string ones rendered as the incumbent renders them.
#[test]
fn several_orders_keep_the_payment_id() {
    let statement = write(&fact(capture(json!(["ord_1", "ord_2"])), None));
    assert_eq!(statement.values[5], "evt_1");
    assert!(statement.values[6].contains(r#""title":"Payment received for pay_1""#));
    let statement = write(&fact(capture(json!(["ord_seed"])), None));
    assert!(statement.values[6].contains(r#""paymentReference":"ord_seed""#));
    let row = fact(
        json!({ "paymentId": 12.5, "orderIds": ["a", "b"], "amount": null }),
        None,
    );
    let statement = plan(&row, "b@x.test", None, NOW).unwrap();
    assert_eq!(statement.values[0], "payments:payment_captured:12.5");
    assert!(
        statement.values[6]
            .contains(r#""recipientAccountId":null,"title":"Payment received for 12.5""#)
    );
    assert!(
        statement.values[6].contains(r#""templateData":{"paymentReference":12.5,"amount":null}"#)
    );
    let row = fact(json!({ "orderIds": ["a", "b"] }), None);
    let statement = plan(&row, "b@x.test", None, NOW).unwrap();
    assert_eq!(statement.values[1], "payments:payment_captured:undefined");
    assert!(statement.values[6].contains(r#""templateData":{},"#));
}

#[test]
fn display_references_follow_the_incumbent() {
    let derived = |id: &str| match display_reference(Some(&json!(id))) {
        Some(Reference::Derived(s)) => Some(s),
        _ => None,
    };
    assert_eq!(
        derived(&format!("ord_{}", ULID.to_lowercase())).as_deref(),
        Some("ORD-7R8S9T0W")
    );
    for raw in [
        "ord_".to_owned(),
        format!("acc_{ULID}"),
        format!("ord_{ULID}_x"),
        format!("ord_{}L", &ULID[1..]),
    ] {
        assert_eq!(derived(&raw), None, "{raw}");
    }
}

/// An object, or an array holding one, that the incumbent renders stalls
/// instead of guessing JavaScript's text.
#[test]
fn objects_the_incumbent_renders_stall() {
    for (payload, member) in [
        (
            json!({ "paymentId": {}, "orderIds": ["a", "b"] }),
            "paymentReference",
        ),
        (json!({ "paymentId": [1], "orderIds": ["a"] }), "paymentId"),
        (
            json!({ "paymentId": "p", "orderIds": ["a"], "amount": { "a": 1 } }),
            "amount",
        ),
        (
            json!({ "paymentId": "p", "orderIds": ["a"], "currencyCode": [{}] }),
            "currencyCode",
        ),
    ] {
        assert_eq!(
            plan(&fact(payload, None), "b@x.test", None, NOW),
            Err(Stop::Unrendered(member))
        );
    }
    let statement = plan(
        &fact(
            json!({ "paymentId": "p", "orderIds": ["a"], "amount": ["1", 2, null] }),
            None,
        ),
        "b@x.test",
        None,
        NOW,
    )
    .unwrap();
    assert!(statement.values[6].contains(r#""amount":["1",2,null]"#));
}
