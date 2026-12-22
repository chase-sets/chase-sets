use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-21T12:00:00.000Z";
const PROJECTOR_LENGTH: usize = 1434;
const PROJECTOR_FNV: u64 = 0xc341_865c_8e20_4539;
const INTENTS_LENGTH: usize = 1438;
const INTENTS_FNV: u64 = 0x9084_7233_227d_50fb;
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
        stream: "settlement.payout-pyo_1".into(),
        version: 3,
        position: 9,
        kind: COMPLETED.into(),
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:settlement:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:settlement.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Settlement's worker graph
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

/// Settlement's context.json declares no group for this projection, so it
/// runs as a local group at revision 1 with no reset and no owned tables: its
/// recovery replays without clearing anything. The handler set enqueues into
/// Settlement's own Postgres outbox on the context pool, which the services
/// pass to the payout runtime.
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
        projectionName: SETTLEMENT_PAYOUT_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildSettlementPayoutTransactionalEmailProjectionHandlers(
          notificationOutbox,
          SETTLEMENT_PAYOUT_TRANSACTIONAL_EMAIL_PROJECTION,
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
    assert_eq!(
        services
            .matches(
                "const notificationOutbox = ports.notificationOutbox ?? createPostgresNotificationOutbox({ db });"
            )
            .count(),
        1
    );
    let payouts = slice(
        &services,
        "  const payouts = createPayoutRuntime({",
        "\n  });",
    );
    assert!(payouts.contains("\n    notificationOutbox,\n"));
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
        "the payout email handler, its message or the outbox changed: revisit the port"
    );
}

#[test]
fn another_type_or_a_non_object_payload_is_not_written() {
    let mut row = fact(json!({}), None);
    row.kind = "settlement.payout.requested".into();
    assert_eq!(plan(&row, NOW), Ok(None));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(outcome(payload), Err(Stop::Data));
    }
}

#[test]
fn a_completed_payout_becomes_one_email_under_its_idempotency_key() {
    let payout = format!("pyo_{ULID}");
    let row = fact(
        json!({
            "notificationEmail": "  seller@example.test\n",
            "payoutId": payout,
            "accountId": "acc_1",
            "amount": "42.00",
            "requestedAmount": "42.00",
            "feeAmount": "0.36",
            "netAmount": "41.64"
        }),
        Some("trace_1"),
    );
    let statement = write(&row);
    let key = format!("settlement:payout_completed:{payout}");
    let data = r#"{"payoutReference":"PYO-7R8S9T0W","amount":"41.64","requestedAmount":"42.00","feeAmount":"0.36","netAmount":"41.64"}"#;
    let channel = format!(
        r#"{{"channel":"email","to":[{{"email":"seller@example.test"}}],"subject":"Payout PYO-7R8S9T0W completed","templateId":"payout_completed","templateVersion":1,"templateData":{data}}}"#
    );
    assert_eq!(statement.sql, ENQUEUE_SQL);
    assert_eq!(
        statement.values,
        [
            key.clone(),
            key.clone(),
            "email".into(),
            COMPLETED.into(),
            "commerce".into(),
            "trace_1".into(),
            format!(
                r#"{{"messageType":"settlement.payout.completed","criticality":"commerce","recipientAccountId":"acc_1","title":"Payout PYO-7R8S9T0W completed","body":"Payout PYO-7R8S9T0W completed","templateId":"payout_completed","templateVersion":1,"locale":"en","templateData":{data},"channels":[{channel}],"idempotencyKey":"{key}","correlationId":"trace_1","actor":{{"userId":null,"accountId":null}}}}"#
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

/// No trace falls back to the event id; an absent `accountId` is omitted;
/// requested and net amounts fall back to `amount` through `??`, and the fee
/// to "0.00"; the net amount is written twice.
#[test]
fn absent_amounts_fall_back_and_absent_members_are_omitted() {
    let statement = write(&fact(
        json!({
            "notificationEmail": "s@x.test",
            "payoutId": "pyo_seed_1",
            "amount": "10.00",
            "requestedAmount": null,
            "netAmount": null
        }),
        None,
    ));
    assert_eq!(
        statement.values[0],
        "settlement:payout_completed:pyo_seed_1"
    );
    assert_eq!(statement.values[5], "evt_1");
    assert_eq!(
        statement.values[6],
        r#"{"messageType":"settlement.payout.completed","criticality":"commerce","title":"Payout pyo_seed_1 completed","body":"Payout pyo_seed_1 completed","templateId":"payout_completed","templateVersion":1,"locale":"en","templateData":{"payoutReference":"pyo_seed_1","amount":"10.00","requestedAmount":"10.00","feeAmount":"0.00","netAmount":"10.00"},"channels":[{"channel":"email","to":[{"email":"s@x.test"}],"subject":"Payout pyo_seed_1 completed","templateId":"payout_completed","templateVersion":1,"templateData":{"payoutReference":"pyo_seed_1","amount":"10.00","requestedAmount":"10.00","feeAmount":"0.00","netAmount":"10.00"}}],"idempotencyKey":"settlement:payout_completed:pyo_seed_1","correlationId":"evt_1","actor":{"userId":null,"accountId":null}}"#
    );
    // Nothing to fall back to leaves the amounts undefined, so they are
    // omitted; a null account is kept and a null fee falls back to "0.00".
    let statement = write(&fact(
        json!({ "notificationEmail": "s@x.test", "accountId": null, "feeAmount": null, "payoutId": 7 }),
        None,
    ));
    assert_eq!(statement.values[1], "settlement:payout_completed:7");
    assert!(
        statement.values[6].contains(r#""recipientAccountId":null,"title":"Payout 7 completed","#),
        "{}",
        statement.values[6]
    );
    assert!(
        statement.values[6].contains(r#""templateData":{"payoutReference":7,"feeAmount":"0.00"}"#)
    );
    let statement = write(&fact(json!({ "notificationEmail": "s@x.test" }), None));
    assert_eq!(statement.values[1], "settlement:payout_completed:undefined");
    assert!(statement.values[6].contains(r#""title":"Payout undefined completed""#));
    assert!(statement.values[6].contains(r#""templateData":{"feeAmount":"0.00"}"#));
    let statement = write(&fact(
        json!({ "notificationEmail": "s@x.test", "payoutId": false, "amount": 12.5, "feeAmount": true }),
        None,
    ));
    assert!(statement.values[6].contains(
        r#""templateData":{"payoutReference":false,"amount":12.5,"requestedAmount":12.5,"feeAmount":true,"netAmount":12.5}"#
    ));
}

/// `notificationEmail?.trim() || null`: a blank, absent or null email writes
/// nothing; trimming anything but a string throws and quarantines the stream.
#[test]
fn the_recipient_follows_the_incumbent_read() {
    for payload in [
        json!({ "payoutId": "p" }),
        json!({ "payoutId": "p", "notificationEmail": null }),
        json!({ "payoutId": "p", "notificationEmail": "" }),
        json!({ "payoutId": "p", "notificationEmail": " \t\n\u{a0}\u{feff}\u{2028}" }),
    ] {
        assert_eq!(outcome(payload), Ok(None));
    }
    for email in [json!(1), json!(true), json!({}), json!([])] {
        assert_eq!(
            outcome(json!({ "payoutId": {}, "notificationEmail": email })),
            Err(Stop::Poison("notificationEmail"))
        );
    }
}

#[test]
fn display_references_follow_the_incumbent() {
    let derived = |id: &str| match display_reference(Some(&json!(id))) {
        Some(Reference::Derived(s)) => Some(s),
        _ => None,
    };
    assert_eq!(
        derived(&format!("pyo_{}", ULID.to_lowercase())).as_deref(),
        Some("PYO-7R8S9T0W")
    );
    for raw in [
        "pyo_".to_owned(),
        format!("po_{ULID}"),
        format!("pyo_{ULID}_x"),
        format!("pyo_{}I", &ULID[1..]),
    ] {
        assert_eq!(derived(&raw), None, "{raw}");
    }
    assert_eq!(
        derived(&format!("pyo_{}ß", &ULID[2..])).as_deref(),
        Some("PYO-8S9T0WSS")
    );
}

/// An object, or an array holding one, that the incumbent renders stalls
/// instead of guessing JavaScript's text.
#[test]
fn objects_the_incumbent_renders_stall() {
    for (payload, member) in [
        (
            json!({ "notificationEmail": "s@x.test", "payoutId": {} }),
            "payoutReference",
        ),
        (
            json!({ "notificationEmail": "s@x.test", "payoutId": [1] }),
            "payoutReference",
        ),
        (
            json!({ "notificationEmail": "s@x.test", "payoutId": "p", "netAmount": { "a": 1 } }),
            "netAmount",
        ),
        (
            json!({ "notificationEmail": "s@x.test", "payoutId": "p", "amount": [{}] }),
            "netAmount",
        ),
        (
            json!({ "notificationEmail": "s@x.test", "payoutId": "p", "netAmount": "1", "requestedAmount": {} }),
            "requestedAmount",
        ),
        (
            json!({ "notificationEmail": "s@x.test", "payoutId": "p", "feeAmount": {} }),
            "feeAmount",
        ),
        (
            json!({ "notificationEmail": "s@x.test", "payoutId": "p", "accountId": { "a": 1 } }),
            "recipientAccountId",
        ),
    ] {
        assert_eq!(outcome(payload), Err(Stop::Unrendered(member)));
    }
    let statement = write(&fact(
        json!({ "notificationEmail": "s@x.test", "payoutId": "p", "amount": ["1", 2, null] }),
        None,
    ));
    assert!(
        statement.values[6].contains(r#""amount":["1",2,null],"requestedAmount":["1",2,null]"#)
    );
}
