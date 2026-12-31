use super::*;
use crate::operations::ATTENTION_PAGE;
use crate::support::{CASE_SQL, RECORD_CASE_SQL};
use serde_json::{Value, json};

mod behaviour;
mod disputes;

/// Byte length and FNV-1a of each pinned incumbent source.
const PINS: [(&str, usize, u64); 18] = [
    ("projector", 13027, 0x1a55_6be0_1474_9bec),
    ("intents", 20308, 0x4a65_a941_0ec3_3a89),
    ("feedback", 7926, 0x6fc3_e350_5eab_4aa1),
    ("support", 47661, 0x78bd_c807_e67e_37da),
    ("pricing", 2949, 0xae87_371b_04f9_2daf),
    ("handlers", 2808, 0x7e98_8b69_8db6_6010),
    ("cases", 2185, 0x6ef5_06be_6d3a_02da),
    ("safe value", 269, 0x5c62_f57b_3948_e54e),
    ("query value", 392, 0x039b_5628_84ca_5193),
    ("parameters", 922, 0x2caf_3440_b8f7_c675),
    ("link", 872, 0x8fca_a30f_001c_3b08),
    ("route", 283, 0xd7db_f4e2_9591_c18a),
    ("parse", 3037, 0x4859_02fe_d973_2e82),
    ("builder", 1225, 0x03e3_216c_b4eb_525b),
    ("display", 4085, 0xe2a1_ff92_cab8_46da),
    ("translate", 455, 0xa88b_13d4_6bf3_b881),
    ("enqueue", 2867, 0xa4a5_aef8_4545_4f7f),
    ("delivery", 509, 0x8894_adbf_2da1_07b0),
];

/// An incumbent source, whatever its checkout's line endings.
fn source(text: &str) -> String {
    text.replace("\r\n", "\n")
}

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Notifications' worker graph.
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");

/// The text from `start` to the first `end` after it, inclusive.
fn slice<'a>(text: &'a str, start: &str, end: &str) -> &'a str {
    let from = text.find(start).unwrap_or_else(|| panic!("{start}"));
    let to = from + text[from..].find(end).unwrap() + end.len();
    &text[from..to]
}

/// Each replay is the incumbent subscription as Notifications' worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let mut found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    found.sort_by_key(|s| s["order"].as_u64());
    assert_eq!(found.len(), REPLAYS.len());
    for (s, (replay, order)) in found.into_iter().zip(REPLAYS) {
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:notifications.{PROJECTION}")
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["order"], json!(order));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        let handlers = s["handlers"].as_object().unwrap();
        assert_eq!(handlers.len(), replay.event_types.len());
        assert!(replay.event_types.iter().all(|t| handlers.contains_key(*t)));
    }
}

/// context.json gives the group an append-only outbox and case directory that
/// a reset keeps, at the default revision, over the eight sources.
#[test]
fn the_context_declares_the_group() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one source facts group");
    };
    let mut sources: Vec<&str> = group["sourceContextNames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap())
        .collect();
    sources.sort_unstable();
    let mut replayed = REPLAYS.map(|(replay, _)| replay.source);
    replayed.sort_unstable();
    assert_eq!(sources, replayed);
    assert_eq!(
        group["ownedTables"],
        json!(["notification_outbox", "notification_support_cases"])
    );
    assert_eq!(group["resetStrategy"], json!("append-only-no-reset"));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert!(group.get("projectionRevision").is_none());
    assert!(group.get("optionalSourceContextNames").is_none());
    assert!(REPLAYS.iter().all(|(replay, _)| replay.revision == 1));
}

/// The statements are the incumbent's text. The mappers, the handler
/// registration, the case directory, the link builder, the display reference,
/// the translator, the enqueue and the delivery id are pinned whole, so a
/// change to any of them fails until the port is revisited.
#[test]
fn the_statements_and_mappers_are_the_incumbent_text() {
    let links = source(include_str!(
        "../../../../../../../../infrastructure/platform-runtime/link-intents.ts"
    ));
    let outbox = source(include_str!(
        "../../../../../../../../infrastructure/notification-outbox/index.ts"
    ));
    let module = source(include_str!("../../../../../../index.ts"));
    let services = source(include_str!("../../../../api/services.ts"));
    let translator = source(include_str!(
        "../../../../../../../../contracts/localization/core.ts"
    ));
    let contracts = source(include_str!(
        "../../../../../../../../contracts/outbound-messaging/index.ts"
    ));
    let function = |start: &str| slice(&links, start, "\n}\n").to_owned();
    let enqueue = slice(&outbox, "    async enqueueNotification(", "\n    },");
    let cases = slice(
        &services,
        "function createPostgresSupportCaseDirectory(",
        "\n}\n",
    );
    let sources = [
        source(include_str!("../../notification-projector.ts")),
        source(include_str!("../../notification-intents.ts")),
        source(include_str!("../../customer-feedback-notifications.ts")),
        source(include_str!("../../support-dispute-notifications.ts")),
        source(include_str!("../../pricing-repricing-notifications.ts")),
        slice(
            &module,
            "  buildSubscriptions: (services) =>",
            "\n    }),\n",
        )
        .to_owned(),
        cases.to_owned(),
        function("function safeValue("),
        function("function validQueryValue("),
        function("function validateParameters("),
        function("export function buildCanonicalLink("),
        function("function routeWinner("),
        function("export function parseCanonicalLink("),
        function("export function createContextLinkBuilder<"),
        source(include_str!(
            "../../../../../../../../contracts/primitives/display-reference.ts"
        )),
        slice(&translator, "  function t(key: string", "\n  }\n").to_owned(),
        enqueue.to_owned(),
        slice(
            &contracts,
            "export function createNotificationDeliveryId(",
            "\n}\n",
        )
        .to_owned(),
    ];
    for (text, (name, length, hash)) in sources.iter().zip(PINS) {
        assert_eq!(
            (text.len(), fnv(text)),
            (length, hash),
            "{name} changed: revisit the port"
        );
    }
    let template = slice(enqueue, "`INSERT INTO", "updated_at = EXCLUDED.updated_at`");
    assert_eq!(
        template[1..template.len() - 1].replace("${tableName}", "notification_outbox"),
        ENQUEUE_SQL
    );
    assert!(outbox.contains(r#"const DEFAULT_TABLE_NAME = "notification_outbox";"#));
    assert!(outbox.contains(&format!(
        "const DEFAULT_MAX_ATTEMPTS = {};",
        message::MAX_ATTEMPTS
    )));
    for sql in [RECORD_CASE_SQL, CASE_SQL] {
        assert_eq!(cases.matches(&format!("`{sql}`")).count(), 1);
    }
}

/// The copy is the whole of the locale's intents, in its order.
#[test]
fn the_copy_is_the_english_locale() {
    let locale = source(include_str!("../../../../ui/localization/locales/en.ts"));
    let entries: Vec<String> = locale
        .replace("\":\n    \"", "\": \"")
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("\"notifications.intents."))
        .map(str::to_owned)
        .collect();
    let copied = copy::ENGLISH.map(|(key, text)| format!("\"{key}\": {text:?},"));
    assert_eq!(entries, copied);
}

/// Every page a message links to is its owner's own route, takes only what the
/// port gives it, and outranks every other route of its owner such a link
/// matches: the router prefers literal segments over parameters.
#[test]
fn each_link_is_its_owners_one_route() {
    let none = json!({});
    let ledger = json!({
        "ledgerKind": {
            "kind": "value",
            "maxLength": 13,
            "values": ["hold-placed", "hold-released", "hold-consumed"]
        }
    });
    let case = json!({ "caseId": { "kind": "value", "maxLength": 256 } });
    for (manifest, path, query) in [
        (ORDERING_CONTEXT, "account/purchases/:purchaseId", &none),
        (ORDERING_CONTEXT, "account/sales/:orderId", &none),
        (FULFILLMENT_CONTEXT, "account/shipments/:shipmentId", &none),
        (
            INVENTORY_CONTEXT,
            "account/inventory/items/:itemId",
            &ledger,
        ),
        (MARKETPLACE_CONTEXT, "account/listings", &none),
        (SETTLEMENT_CONTEXT, "account/payouts/setup", &none),
        (SUPPORT_CONTEXT, "account/support/:id", &none),
        (FEEDBACK_CONTEXT, "customer-feedback/attention", &case),
        (PRICING_CONTEXT, "account/desk/repricing", &none),
    ] {
        let manifest: Value = serde_json::from_str(manifest).unwrap();
        let routes: Vec<&Value> = manifest["deployableContributions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["routes"].as_array())
            .flatten()
            .collect();
        let matching: Vec<&&Value> = routes
            .iter()
            .filter(|r| rivals(path, r["routePath"].as_str().unwrap_or("")))
            .collect();
        let [route] = matching.as_slice() else {
            panic!("{path}: {} routes", matching.len());
        };
        assert_eq!(route["routePath"], json!(path));
        assert_eq!(route["canonicalLink"]["kind"], json!("route-derived"));
        assert_eq!(&route["linkParameters"]["query"], query, "{path}");
        // Only the admin host prefixes a route, with its section.
        assert_eq!(
            route["section"]
                .as_str()
                .map(|section| format!("/{section}/{path}")),
            (path == "customer-feedback/attention").then(|| ATTENTION_PAGE.to_owned())
        );
    }
}

const ORDERING_CONTEXT: &str = include_str!("../../../../../../../ordering/context.json");
const FULFILLMENT_CONTEXT: &str = include_str!("../../../../../../../fulfillment/context.json");
const INVENTORY_CONTEXT: &str = include_str!("../../../../../../../inventory/context.json");
const MARKETPLACE_CONTEXT: &str = include_str!("../../../../../../../marketplace/context.json");
const SETTLEMENT_CONTEXT: &str = include_str!("../../../../../../../settlement/context.json");
const SUPPORT_CONTEXT: &str = include_str!("../../../../../../../platform-operations/context.json");
const FEEDBACK_CONTEXT: &str = include_str!("../../../../../../../customer-feedback/context.json");
const PRICING_CONTEXT: &str = include_str!("../../../../../../../pricing/context.json");

/// Whether some path matches both templates and `b` has no fewer literal
/// segments than `a`, so that `a` would not simply win.
fn rivals(a: &str, b: &str) -> bool {
    assert!(!b.contains(['*', '?']), "{b}");
    let (a, b): (Vec<&str>, Vec<&str>) = (a.split('/').collect(), b.split('/').collect());
    let literals = |path: &[&str]| path.iter().filter(|s| !s.starts_with(':')).count();
    a.len() == b.len()
        && literals(&b) >= literals(&a)
        && a.iter()
            .zip(&b)
            .all(|(a, b)| a == b || a.starts_with(':') || b.starts_with(':'))
}
