use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-21T12:00:00.000Z";
const PROJECTOR_LENGTH: usize = 1170;
const PROJECTOR_FNV: u64 = 0xcfba_4e4c_984f_4495;
const INTENTS_LENGTH: usize = 1325;
const INTENTS_FNV: u64 = 0xd33c_df73_1e64_98fa;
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
        stream: "fulfillment.shipment-shp_1".into(),
        version: 3,
        position: 9,
        kind: DELIVERED.into(),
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

fn outcome(payload: Value) -> Result<Option<Statement>, Stop> {
    plan(&fact(payload, None), NOW)
}

fn snapshot(email: Value) -> Value {
    json!({ "email": email, "name": "Buyer" })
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:fulfillment:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:fulfillment.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Fulfillment's worker graph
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

/// Fulfillment's context.json declares no group for this projection, so it
/// runs as a local group at revision 1 with no reset and no owned tables:
/// its recovery replays without clearing anything. The handler set enqueues
/// into Fulfillment's own Postgres outbox on the context pool.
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
        projectionName: FULFILLMENT_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildFulfillmentTransactionalEmailProjectionHandlers(
          notificationOutbox,
          FULFILLMENT_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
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
                "const notificationOutbox = ports?.notificationOutbox ?? createPostgresNotificationOutbox({ db });"
            )
            .count(),
        1
    );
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
        "the shipment email handler, its message or the outbox changed: revisit the port"
    );
}

#[test]
fn another_type_or_a_non_object_payload_is_not_written() {
    let mut row = fact(json!({}), None);
    row.kind = "fulfillment.shipment.shipped".into();
    assert_eq!(plan(&row, NOW), Ok(None));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(outcome(payload), Err(Stop::Data));
    }
}

#[test]
fn a_delivery_becomes_one_email_under_its_idempotency_key() {
    let order = format!("ord_{ULID}");
    let row = fact(
        json!({
            "shipmentId": "shp_1",
            "orderId": order,
            "buyerAccountId": "acc_1",
            "trackingIdentifier": "1Z999",
            "shippingDestinationSnapshot": snapshot(json!("  buyer@example.test\n"))
        }),
        Some("trace_1"),
    );
    let statement = write(&row);
    let key = format!("fulfillment:shipment_delivered:{order}:1Z999");
    let channel = r#"{"channel":"email","to":[{"email":"buyer@example.test"}],"subject":"Shipment delivered for order ORD-7R8S9T0W","templateId":"shipment_delivered","templateVersion":1,"templateData":{"orderReference":"ORD-7R8S9T0W","trackingNumber":"1Z999"}}"#;
    assert_eq!(statement.sql, ENQUEUE_SQL);
    assert_eq!(
        statement.values,
        [
            key.clone(),
            key.clone(),
            "email".into(),
            DELIVERED.into(),
            "operational".into(),
            "trace_1".into(),
            format!(
                r#"{{"messageType":"fulfillment.shipment.delivered","criticality":"operational","recipientAccountId":"acc_1","title":"Shipment delivered for order ORD-7R8S9T0W","body":"Shipment delivered for order ORD-7R8S9T0W","templateId":"shipment_delivered","templateVersion":1,"locale":"en","templateData":{{"orderReference":"ORD-7R8S9T0W","trackingNumber":"1Z999"}},"channels":[{channel}],"idempotencyKey":"{key}","correlationId":"trace_1","actor":{{"userId":null,"accountId":null}}}}"#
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

/// No trace falls back to the event id; an absent `buyerAccountId` is omitted,
/// a null one kept; `??` passes a null tracking identifier to the shipment id.
#[test]
fn absent_members_are_omitted_and_nullish_falls_through() {
    let statement = write(&fact(
        json!({
            "shipmentId": "shp_1",
            "orderId": "ord_seed_checkout",
            "trackingIdentifier": null,
            "shippingDestinationSnapshot": snapshot(json!("b@x.test"))
        }),
        None,
    ));
    assert_eq!(
        statement.values[0],
        "fulfillment:shipment_delivered:ord_seed_checkout:shp_1"
    );
    assert_eq!(statement.values[5], "evt_1");
    assert_eq!(
        statement.values[6],
        r#"{"messageType":"fulfillment.shipment.delivered","criticality":"operational","title":"Shipment delivered for order ord_seed_checkout","body":"Shipment delivered for order ord_seed_checkout","templateId":"shipment_delivered","templateVersion":1,"locale":"en","templateData":{"orderReference":"ord_seed_checkout","trackingNumber":"shp_1"},"channels":[{"channel":"email","to":[{"email":"b@x.test"}],"subject":"Shipment delivered for order ord_seed_checkout","templateId":"shipment_delivered","templateVersion":1,"templateData":{"orderReference":"ord_seed_checkout","trackingNumber":"shp_1"}}],"idempotencyKey":"fulfillment:shipment_delivered:ord_seed_checkout:shp_1","correlationId":"evt_1","actor":{"userId":null,"accountId":null}}"#
    );
    let statement = write(&fact(
        json!({
            "buyerAccountId": null,
            "orderId": 12.5,
            "shippingDestinationSnapshot": snapshot(json!("b@x.test"))
        }),
        None,
    ));
    assert_eq!(
        statement.values[1],
        "fulfillment:shipment_delivered:12.5:undefined"
    );
    assert_eq!(
        statement.values[6],
        r#"{"messageType":"fulfillment.shipment.delivered","criticality":"operational","recipientAccountId":null,"title":"Shipment delivered for order 12.5","body":"Shipment delivered for order 12.5","templateId":"shipment_delivered","templateVersion":1,"locale":"en","templateData":{"orderReference":12.5},"channels":[{"channel":"email","to":[{"email":"b@x.test"}],"subject":"Shipment delivered for order 12.5","templateId":"shipment_delivered","templateVersion":1,"templateData":{"orderReference":12.5}}],"idempotencyKey":"fulfillment:shipment_delivered:12.5:undefined","correlationId":"evt_1","actor":{"userId":null,"accountId":null}}"#
    );
    let statement = write(&fact(
        json!({
            "orderId": null,
            "trackingIdentifier": false,
            "shippingDestinationSnapshot": snapshot(json!("b@x.test"))
        }),
        None,
    ));
    assert_eq!(
        statement.values[1],
        "fulfillment:shipment_delivered:null:false"
    );
    assert!(
        statement.values[6].contains(r#""title":"Shipment delivered for order null""#),
        "{}",
        statement.values[6]
    );
    assert!(
        statement.values[6]
            .contains(r#""templateData":{"orderReference":null,"trackingNumber":false}"#)
    );
}

/// `email?.trim() || null`: a blank or absent email writes nothing; a snapshot
/// that is not an object has no `email`; reading a missing or null snapshot, or
/// trimming anything but a string, throws and quarantines the stream.
#[test]
fn the_recipient_follows_the_incumbent_read() {
    for email in [json!(""), json!(" \t\n\u{a0}\u{feff}\u{2028}"), json!(null)] {
        assert_eq!(
            outcome(json!({ "orderId": "o", "shippingDestinationSnapshot": snapshot(email) })),
            Ok(None)
        );
    }
    for snapshot in [json!({}), json!("x"), json!(1), json!(true), json!([])] {
        assert_eq!(
            outcome(json!({ "orderId": "o", "shippingDestinationSnapshot": snapshot })),
            Ok(None)
        );
    }
    for payload in [
        json!({ "orderId": "o" }),
        json!({ "orderId": "o", "shippingDestinationSnapshot": null }),
    ] {
        assert_eq!(
            outcome(payload),
            Err(Stop::Poison("shippingDestinationSnapshot"))
        );
    }
    for email in [json!(1), json!(true), json!({}), json!([])] {
        assert_eq!(
            outcome(json!({ "shippingDestinationSnapshot": snapshot(email) })),
            Err(Stop::Poison("email"))
        );
    }
}

/// `deriveDisplayReferenceOrRaw`: only a known prefix over one 26-character
/// Crockford ULID, in either case, derives a reference.
#[test]
fn display_references_follow_the_incumbent() {
    let derived = |id: &str| match display_reference(Some(&json!(id))) {
        Some(Reference::Derived(s)) => Some(s),
        _ => None,
    };
    assert_eq!(
        derived(&format!("ord_{ULID}")).as_deref(),
        Some("ORD-7R8S9T0W")
    );
    assert_eq!(
        derived(&format!("shp_{}", ULID.to_lowercase())).as_deref(),
        Some("SHP-7R8S9T0W")
    );
    for prefix in ["pyo", "sup", "wad"] {
        assert!(derived(&format!("{prefix}_{ULID}")).is_some());
    }
    for raw in [
        "ord_".to_owned(),
        "_x".to_owned(),
        ULID.to_owned(),
        format!("acc_{ULID}"),
        format!("ORD_{ULID}"),
        format!("ord_{ULID}_x"),
        format!("ord_{}", &ULID[1..]),
        format!("ord_{ULID}0"),
        // I, L, O and U are outside Crockford's alphabet.
        format!("ord_{}I", &ULID[1..]),
        format!("ord_{}U", &ULID[1..]),
    ] {
        assert_eq!(derived(&raw), None, "{raw}");
    }
    // `toUpperCase` maps "ſ" to "S" and "ß" to "SS" in both languages before
    // the 26-character check, so these derive.
    assert_eq!(
        derived(&format!("ord_{}ſ", &ULID[1..])).as_deref(),
        Some("ORD-R8S9T0WS")
    );
    assert_eq!(
        derived(&format!("ord_{}ß", &ULID[2..])).as_deref(),
        Some("ORD-8S9T0WSS")
    );
    // Kelvin sign stays itself when uppercased and is not Crockford.
    assert_eq!(derived(&format!("ord_{}\u{212a}", &ULID[1..])), None);
    assert_eq!(display_reference(None), None);
    assert_eq!(
        display_reference(Some(&json!(7))),
        Some(Reference::Raw(&json!(7)))
    );
}

/// An object, or an array holding one, that the incumbent renders stalls
/// instead of guessing JavaScript's text.
#[test]
fn objects_the_incumbent_renders_stall() {
    let email = snapshot(json!("b@x.test"));
    for (payload, member) in [
        (
            json!({ "orderId": {}, "shippingDestinationSnapshot": email }),
            "orderReference",
        ),
        (
            json!({ "orderId": [1], "shippingDestinationSnapshot": email }),
            "orderReference",
        ),
        (
            json!({ "orderId": "o", "trackingIdentifier": {}, "shippingDestinationSnapshot": email }),
            "trackingNumber",
        ),
        (
            json!({ "orderId": "o", "shipmentId": [], "shippingDestinationSnapshot": email }),
            "trackingNumber",
        ),
        (
            json!({ "orderId": "o", "trackingIdentifier": "t", "buyerAccountId": { "a": 1 }, "shippingDestinationSnapshot": email }),
            "recipientAccountId",
        ),
    ] {
        assert_eq!(outcome(payload), Err(Stop::Unrendered(member)));
    }
    let statement = write(&fact(
        json!({ "orderId": "o", "trackingIdentifier": "t", "buyerAccountId": ["a", 1, null], "shippingDestinationSnapshot": email }),
        None,
    ));
    assert!(statement.values[6].contains(r#""recipientAccountId":["a",1,null]"#));
}
