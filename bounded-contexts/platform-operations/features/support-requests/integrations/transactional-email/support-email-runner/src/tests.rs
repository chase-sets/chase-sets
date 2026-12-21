use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-21T12:00:00.000Z";
const PROJECTOR_LENGTH: usize = 2928;
const PROJECTOR_FNV: u64 = 0xbd40_8dec_7d00_e96a;
const INTENTS_LENGTH: usize = 2764;
const INTENTS_FNV: u64 = 0xdfa8_0ebf_ea9e_1843;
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

fn fact(kind: &str, payload: Value, trace: Option<&str>) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "support.support-request-sup_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: trace.map(str::to_owned),
    }
}

fn request(order: Value) -> Value {
    json!({ "supportRequestId": "sup_1", "orderId": order, "flowType": "item-not-received" })
}

fn read(payload: Value) -> Result<Option<String>, Stop> {
    lookup(&fact(OPENED, payload, None))
}

fn template_data(kind: &str, payload: Value) -> Value {
    let statement = plan(&fact(kind, payload, None), "b@x.test", None, NOW).unwrap();
    let message: Value = serde_json::from_str(&statement.values[6]).unwrap();
    message["templateData"].clone()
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
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:platform-operations:v1")
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:platform-operations.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Platform Operations' worker
/// graph declares it, so a change there fails here.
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

/// Platform Operations' context.json declares no group for this projection,
/// so it runs as a local group at revision 1 with no reset and no owned
/// tables: its recovery replays without clearing anything. The handler set
/// reads the support order sources and enqueues into the context's own
/// Postgres outbox, both on the context pool, which the services pass to the
/// support request runtime.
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
        projectionName: SUPPORT_REQUEST_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildSupportRequestTransactionalEmailProjectionHandlers(
          deps.db,
          notificationOutbox,
          SUPPORT_REQUEST_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
        streamPrefixes: ["support."],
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
        "const notificationOutbox = ports.notificationOutbox ?? createPostgresNotificationOutbox({ db });",
    ] {
        assert_eq!(services.matches(line).count(), 1, "{line}");
    }
    let requests = slice(
        &services,
        "  const supportRequests = createSupportRequestRuntime({",
        "\n  });",
    );
    assert!(requests.contains("\n    db,\n"));
    assert!(requests.contains("\n    notificationOutbox,\n"));
}

/// The statement is the outbox's enqueue over its default table. The
/// projector, the intents, the message builder, `defineTransactionalEmail`, the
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
        "the support request email handlers, their messages or the outbox changed: revisit the port"
    );
}

#[test]
fn another_type_or_a_non_object_payload_is_not_read() {
    let row = fact(
        "support.support-request.escalated",
        request(json!("ord_1")),
        None,
    );
    assert_eq!(lookup(&row), Ok(None));
    for kind in [OPENED, RESOLVED] {
        for payload in [json!(null), json!([]), json!("x"), json!(1)] {
            assert_eq!(lookup(&fact(kind, payload, None)), Err(Stop::Data));
        }
    }
}

/// node-postgres binds a missing or null order id as NULL, which no row
/// matches; a primitive as its text; an object or array as text this port
/// does not build.
#[test]
fn the_order_id_follows_the_incumbent_bind() {
    assert_eq!(read(json!({ "supportRequestId": "sup_1" })), Ok(None));
    assert_eq!(read(request(json!(null))), Ok(None));
    assert_eq!(read(request(json!("ord_1"))), Ok(Some("ord_1".into())));
    assert_eq!(read(request(json!(""))), Ok(Some(String::new())));
    assert_eq!(read(request(json!(12.5))), Ok(Some("12.5".into())));
    assert_eq!(read(request(json!(1e21))), Ok(Some("1e+21".into())));
    assert_eq!(read(request(json!(true))), Ok(Some("true".into())));
    for value in [json!([]), json!(["ord_1"]), json!({}), json!({ "a": 1 })] {
        assert_eq!(read(request(value)), Err(Stop::Unrendered("orderId")));
    }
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
fn an_opened_request_borrows_its_reference() {
    let id = format!("sup_{ULID}");
    let row = fact(
        OPENED,
        json!({ "supportRequestId": id, "orderId": "ord_1", "flowType": "item-not-received" }),
        Some("trace_1"),
    );
    let statement = plan(&row, "buyer@example.test", Some("acc_1"), NOW).unwrap();
    let key = format!("support:support_request_opened:{id}");
    let data = format!(
        r#"{{"supportRequestId":"{id}","supportReference":"SUP-7R8S9T0W","orderId":"ord_1","flowType":"item-not-received"}}"#
    );
    let subject = "Support request SUP-7R8S9T0W opened for order ord_1";
    let channel = format!(
        r#"{{"channel":"email","to":[{{"email":"buyer@example.test"}}],"subject":"{subject}","templateId":"support_request_opened","templateVersion":1,"templateData":{data}}}"#
    );
    assert_eq!(statement.sql, ENQUEUE_SQL);
    assert_eq!(
        statement.values,
        [
            key.clone(),
            key.clone(),
            "email".into(),
            OPENED.into(),
            "operational".into(),
            "trace_1".into(),
            format!(
                r#"{{"messageType":"{OPENED}","criticality":"operational","recipientAccountId":"acc_1","title":"{subject}","body":"{subject}","templateId":"support_request_opened","templateVersion":1,"locale":"en","templateData":{data},"channels":[{channel}],"idempotencyKey":"{key}","correlationId":"trace_1","actor":{{"userId":null,"accountId":null}}}}"#
            ),
            channel,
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

/// A resolution's type defaults to `resolved` and its summary to the empty
/// string when the resolution, or the member, is missing or null, or the
/// resolution is not an object; other values are kept as they are.
#[test]
fn a_resolution_follows_the_incumbent_defaults() {
    let resolved = |resolution: Option<Value>| {
        let mut payload = request(json!("ord_1"));
        if let Some(resolution) = resolution {
            payload["resolution"] = resolution;
        }
        let data = template_data(RESOLVED, payload);
        (
            data["resolutionType"].clone(),
            data["resolutionSummary"].clone(),
        )
    };
    for resolution in [
        None,
        Some(json!(null)),
        Some(json!("refund")),
        Some(json!(["refund"])),
        Some(json!({})),
        Some(json!({ "resolutionType": null, "summary": null })),
    ] {
        assert_eq!(
            resolved(resolution.clone()),
            (json!("resolved"), json!("")),
            "{resolution:?}"
        );
    }
    assert_eq!(
        resolved(Some(
            json!({ "resolutionType": "refund", "summary": " Kept \"verbatim\" " })
        )),
        (json!("refund"), json!(" Kept \"verbatim\" "))
    );
    assert_eq!(
        resolved(Some(json!({ "resolutionType": 3, "summary": false }))),
        (json!(3), json!(false))
    );
    let statement = plan(
        &fact(RESOLVED, request(json!("ord_1")), None),
        "b@x.test",
        None,
        NOW,
    )
    .unwrap();
    assert_eq!(
        statement.values[0],
        "support:support_request_resolved:sup_1"
    );
    assert_eq!(statement.values[5], "evt_1");
    assert!(statement.values[6].contains(
        r#""recipientAccountId":null,"title":"Support request sup_1 resolved for order ord_1""#
    ));
    assert!(statement.values[6].contains(r#""templateData":{"supportRequestId":"sup_1","supportReference":"sup_1","orderId":"ord_1","flowType":"item-not-received","resolutionType":"resolved","resolutionSummary":""},"#));
}

/// A raw or non-string id is its own reference; a missing one is undefined in
/// the subject and key and omitted from the data, as is a missing flow type.
#[test]
fn references_and_absent_members_follow_the_incumbent() {
    let statement = plan(
        &fact(
            OPENED,
            json!({ "supportRequestId": 7, "orderId": 12.5 }),
            None,
        ),
        "b@x.test",
        None,
        NOW,
    )
    .unwrap();
    assert_eq!(statement.values[0], "support:support_request_opened:7");
    assert!(statement.values[6].contains(r#""title":"Support request 7 opened for order 12.5""#));
    assert!(
        statement.values[6].contains(
            r#""templateData":{"supportRequestId":7,"supportReference":7,"orderId":12.5},"#
        )
    );
    let statement = plan(
        &fact(OPENED, json!({ "orderId": "ord_1" }), None),
        "b@x.test",
        None,
        NOW,
    )
    .unwrap();
    assert_eq!(
        statement.values[1],
        "support:support_request_opened:undefined"
    );
    assert!(
        statement.values[6]
            .contains(r#""title":"Support request undefined opened for order ord_1""#)
    );
    assert!(statement.values[6].contains(r#""templateData":{"orderId":"ord_1"},"#));
    for (id, reference) in [
        (format!("sup_{}", ULID.to_lowercase()), "SUP-7R8S9T0W"),
        (format!("ord_{ULID}"), "ORD-7R8S9T0W"),
        (format!("acc_{ULID}"), "acc_01JZ8Q4V6X3K9M2N5P7R8S9T0W"),
        ("sup_seed".to_owned(), "sup_seed"),
    ] {
        let data = template_data(OPENED, json!({ "supportRequestId": id, "orderId": "o" }));
        assert_eq!(data["supportReference"], json!(reference), "{id}");
    }
}

/// An object, or an array holding one, that the incumbent renders stalls
/// instead of guessing JavaScript's text.
#[test]
fn objects_the_incumbent_renders_stall() {
    for (kind, payload, member) in [
        (
            OPENED,
            json!({ "supportRequestId": {}, "orderId": "o" }),
            "supportReference",
        ),
        (
            OPENED,
            json!({ "supportRequestId": ["a"], "orderId": "o" }),
            "supportReference",
        ),
        (
            OPENED,
            json!({ "supportRequestId": "s", "orderId": "o", "flowType": { "a": 1 } }),
            "flowType",
        ),
        (
            RESOLVED,
            json!({ "supportRequestId": "s", "orderId": "o", "resolution": { "resolutionType": { "a": 1 } } }),
            "resolutionType",
        ),
        (
            RESOLVED,
            json!({ "supportRequestId": "s", "orderId": "o", "resolution": { "summary": [{}] } }),
            "resolutionSummary",
        ),
    ] {
        assert_eq!(
            plan(&fact(kind, payload, None), "b@x.test", None, NOW),
            Err(Stop::Unrendered(member))
        );
    }
    let data = template_data(
        OPENED,
        json!({ "supportRequestId": "s", "orderId": "o", "flowType": ["1", 2, null] }),
    );
    assert_eq!(data["flowType"], json!(["1", 2, null]));
}
