use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-21T12:00:00.000Z";
const ORDER: &str = "ord_01JABCDEFGHJKMNPQRSTVWXYZ0";
/// The incumbent texts the port follows, each by its length and fingerprint:
/// the projector, the reveal mapper, its channel builder, the role parser, the
/// buyer email read, the link builder's checks, the display reference, the
/// enqueue and the delivery id.
const INCUMBENT: [(&str, usize, u64); 13] = [
    ("projector", 3989, 0x4cb4_6bfc_c57b_270a),
    ("mapper", 1312, 0x0278_ec34_0811_a05a),
    ("channels", 491, 0x2dbd_ef33_b11b_39e5),
    ("role", 264, 0x83bd_aa53_51e4_7065),
    ("email", 335, 0x3b85_6077_91c3_18ef),
    ("safe value", 269, 0x5c62_f57b_3948_e54e),
    ("parameters", 922, 0x2caf_3440_b8f7_c675),
    ("link", 872, 0x8fca_a30f_001c_3b08),
    ("route", 283, 0xd7db_f4e2_9591_c18a),
    ("display", 4085, 0xe2a1_ff92_cab8_46da),
    ("translate", 455, 0xa88b_13d4_6bf3_b881),
    ("enqueue", 2867, 0xa4a5_aef8_4545_4f7f),
    ("delivery", 509, 0x8894_adbf_2da1_07b0),
];

fn fact(kind: &str, payload: Value, trace: Option<&str>) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.review-rev_1".into(),
        version: 2,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: trace.map(str::to_owned),
    }
}

fn revealed(id: Value) -> Fact {
    fact(
        REVEALED,
        json!({ "reviewId": id, "revealedAt": AT, "reason": "window-expired" }),
        None,
    )
}

fn review(author: &str, name: Option<&str>) -> Review {
    Review {
        order_id: ORDER.into(),
        author_role: author.into(),
        subject_account_id: "acc_1".into(),
        author_display_name: name.map(str::to_owned),
    }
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:marketplace:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:marketplace.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Marketplace's worker graph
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
    let handlers: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Marketplace's context.json declares the group replay-only with no owned
/// tables. The handler set reads and enqueues on the context pool, which the
/// services pass to the review runtime.
#[test]
fn the_context_declares_a_replay_only_group_on_the_context_pool() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(
        groups,
        [&json!({
            "projectionName": PROJECTION,
            "sourceContextNames": [REPLAY.source],
            "ownedTables": [],
            "requiredDuringBootstrap": false,
            "resetStrategy": "replay-only",
            "sideEffectOnly": true
        })]
    );
    // No projectionRevision is the first.
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../../api/runtime.ts").replace("\r\n", "\n");
    for text in [
        r#"      createProjectionHandlerSet({
        projectionName: "marketplace-review-notification-projection",
        handlers: buildReviewNotificationProjectionHandlers(deps.db, notificationOutbox),
        streamPrefixes: ["marketplace.review-"],
      }),"#,
        "const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();",
    ] {
        assert_eq!(runtime.matches(text).count(), 1, "{text}");
    }
    let services =
        include_str!("../../../../../../support/runtime-support/services.ts").replace("\r\n", "\n");
    for text in [
        "const db = pool as PgQueryable;",
        "const notificationOutbox = options.notificationOutbox ?? createPostgresNotificationOutbox({ db });",
        "  const reviews = createReviewRuntime({\n    eventStore,\n    checkpointStore,\n    db,\n    notificationOutbox,\n  });",
    ] {
        assert_eq!(services.matches(text).count(), 1, "{text}");
    }
}

/// The review page's route, and every other route of Marketplace's that a
/// three-segment path under it could take.
#[test]
fn the_link_is_the_review_pages_route() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let hosts: Vec<&Value> = context["deployableContributions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|h| h["deployable"] == json!("marketplace-web"))
        .collect();
    assert_eq!(hosts.len(), 1);
    let routes = hosts[0]["routes"].as_array().unwrap();
    let paths: Vec<&str> = routes
        .iter()
        .map(|route| route["routePath"].as_str().unwrap())
        .collect();
    assert!(paths.iter().all(|path| !path.contains('*')));
    let mut others = Vec::new();
    for path in &paths {
        let segments: Vec<&str> = path.split('/').collect();
        let [first, second, third] = segments.as_slice() else {
            continue;
        };
        let takes = |segment: &str, text: &str| {
            segment.starts_with(':') || segment.eq_ignore_ascii_case(text)
        };
        if takes(first, "account") && takes(second, "reviews") && *third != ":reviewId" {
            others.push(*third);
        }
    }
    others.sort_unstable();
    assert_eq!(others, OTHER_ROUTES);
    let own: Vec<&Value> = routes
        .iter()
        .filter(|route| route["routeId"] == json!("account-review"))
        .collect();
    assert_eq!(own.len(), 1);
    assert_eq!(own[0]["routePath"], json!("account/reviews/:reviewId"));
    assert_eq!(own[0]["canonicalLink"], json!({ "kind": "route-derived" }));
}

/// The statements are the incumbent's own text, and every incumbent text the
/// port follows is pinned, so a change to any of them fails until the port is
/// revisited.
#[test]
fn the_statements_and_message_are_the_incumbent_text() {
    let read = |text: &str| text.replace("\r\n", "\n");
    let projector = read(include_str!("../../notification-projector.ts"));
    let intents = read(include_str!("../../notification-intents.ts"));
    let common = read(include_str!("../../../../domain/common.ts"));
    let queries = read(include_str!("../../../../read-model/queries.ts"));
    let links = read(include_str!(
        "../../../../../../../../infrastructure/platform-runtime/link-intents.ts"
    ));
    let display = read(include_str!(
        "../../../../../../../../contracts/primitives/display-reference.ts"
    ));
    let outbox = read(include_str!(
        "../../../../../../../../infrastructure/notification-outbox/index.ts"
    ));
    let contracts = read(include_str!(
        "../../../../../../../../contracts/outbound-messaging/index.ts"
    ));
    let translate = read(include_str!(
        "../../../../../../../../contracts/localization/core.ts"
    ));
    let enqueue = slice(&outbox, "    async enqueueNotification(", "\n    },");
    let email = slice(
        &queries,
        "export async function getReviewOrderBuyerEmail(",
        "\n}\n",
    );
    let actual = [
        ("projector", projector.as_str()),
        (
            "mapper",
            slice(
                &intents,
                "export function mapReviewRevealedToNotification(",
                "\n}\n",
            ),
        ),
        (
            "channels",
            slice(&intents, "function recipientChannels(", "\n}\n"),
        ),
        (
            "role",
            slice(&common, "export function normalizeReviewRole(", "\n}\n"),
        ),
        ("email", email),
        (
            "safe value",
            slice(&links, "function safeValue(", "\n}\n"),
        ),
        (
            "parameters",
            slice(&links, "function validateParameters(", "\n}\n"),
        ),
        (
            "link",
            slice(&links, "export function buildCanonicalLink(", "\n}\n"),
        ),
        ("route", slice(&links, "function routeWinner(", "\n}\n")),
        ("display", display.as_str()),
        (
            "translate",
            slice(&translate, "  function t(key: string", "\n  }\n"),
        ),
        ("enqueue", enqueue),
        (
            "delivery",
            slice(
                &contracts,
                "export function createNotificationDeliveryId(",
                "\n}\n",
            ),
        ),
    ]
    .map(|(name, text)| (name, text.len(), fnv(text)));
    assert_eq!(
        actual, INCUMBENT,
        "the review notice, its link, its message or the outbox changed: revisit the port"
    );
    assert!(outbox.contains(r#"const DEFAULT_TABLE_NAME = "notification_outbox";"#));
    assert!(outbox.contains("const DEFAULT_MAX_ATTEMPTS = 5;"));
    let template = slice(enqueue, "`INSERT INTO", "updated_at = EXCLUDED.updated_at`");
    assert_eq!(
        template[1..template.len() - 1].replace("${tableName}", "notification_outbox"),
        ENQUEUE_SQL
    );
    let stored = slice(&projector, "`SELECT\n", "page.review_id = $1`");
    assert_eq!(&stored[1..stored.len() - 1], REVIEW_SQL);
    let stored = slice(email, "`SELECT buyer_email", "order_id = $1`");
    assert_eq!(&stored[1..stored.len() - 1], EMAIL_SQL);
    let locale = read(include_str!("../../../localization/locales/en.ts"));
    let catalog = read(include_str!(
        "../../../../../../../../contracts/localization/locales/en.ts"
    ));
    let key = "reputation.features.reviews.integrations.notifications.notificationIntents.reviewRevealed";
    for (name, text) in [("title", TITLE), ("body", BODY)] {
        assert_eq!(
            locale
                .matches(&format!("  \"{key}.{name}\":\n    {text:?},"))
                .count(),
            1,
            "{name}"
        );
        assert_eq!(catalog.matches(&format!("\"{key}.{name}\"")).count(), 1);
        assert_eq!(catalog.matches(&format!(" {text:?},")).count(), 1, "{name}");
    }
}

/// The read binds the id as node-postgres renders it: nothing for an absent or
/// null id, a primitive's text, and text this port does not build for the rest.
#[test]
fn the_review_id_follows_the_incumbent_read() {
    let other = fact("marketplace.review.submitted", json!([]), None);
    assert_eq!(lookup(&other), Ok(None));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(lookup(&fact(REVEALED, payload, None)), Err(Stop::Data));
    }
    assert_eq!(lookup(&fact(REVEALED, json!({}), None)), Ok(None));
    for (id, bound) in [
        (json!(null), None),
        (json!("rev_1"), Some("rev_1")),
        (json!(""), Some("")),
        (json!(7), Some("7")),
        (json!(1.50), Some("1.5")),
        (json!(true), Some("true")),
    ] {
        assert_eq!(lookup(&revealed(id)), Ok(bound.map(str::to_owned)));
    }
    for id in [json!({}), json!([]), json!(["rev_1"])] {
        assert_eq!(lookup(&revealed(id)), Err(Stop::Unrendered("reviewId")));
    }
}

#[test]
fn the_subject_is_the_authors_counterpart() {
    assert_eq!(subject_role("buyer"), Ok(Role::Seller));
    assert_eq!(subject_role(" \u{a0}seller\n"), Ok(Role::Buyer));
    for role in ["", "Buyer", "operator"] {
        assert_eq!(subject_role(role), Err(Stop::Poison("author_role")));
    }
}

/// A buyer with a stored email gets an email row and a web row.
#[test]
fn a_buyer_is_told_by_email_and_web() {
    let row = fact(REVEALED, json!({ "reviewId": "rev_\u{e9}" }), Some("trace_1"));
    let rows = plan(
        &row,
        &review("seller", Some("Shop \"S\"")),
        Role::Buyer,
        Some("\u{a0} b@x.test\n"),
        NOW,
    )
    .unwrap();
    let href = "/account/reviews/rev_%C3%A9";
    let email = r#"{"channel":"email","to":[{"email":"b@x.test"}]}"#;
    let web = format!(
        r#"{{"channel":"web","recipient":{{"accountId":"acc_1"}},"actionHref":"{href}"}}"#
    );
    let key = "notifications:marketplace:review_revealed:rev_\u{e9}";
    let encoded = "notifications%3Amarketplace%3Areview_revealed%3Arev_%C3%A9";
    let message = format!(
        r#"{{"messageType":"marketplace.review.revealed","criticality":"operational","title":"A review on order ORD-STVWXYZ0 is now visible","body":"Shop \"S\" left you a review. You can now view it and respond.","actionHref":"{href}","templateId":"review_revealed","templateVersion":1,"locale":"en","templateData":{{"reviewId":"rev_{e}","orderId":"{ORDER}","orderReference":"ORD-STVWXYZ0","actionHref":"{href}"}},"channels":[{email},{web}],"idempotencyKey":"{key}","correlationId":"trace_1","actor":{{"userId":null,"accountId":"acc_1"}}}}"#,
        e = '\u{e9}'
    );
    let enqueue = |id: String, channel: &str, json: &str| -> Enqueue {
        [
            id,
            key.into(),
            channel.into(),
            REVEALED.into(),
            "operational".into(),
            "trace_1".into(),
            message.clone(),
            json.into(),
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
        rows,
        [
            enqueue(
                format!("notification-delivery:v1:{encoded}:email:1"),
                "email",
                email
            ),
            enqueue(
                format!("notification-delivery:v1:{encoded}:web:2"),
                "web",
                &web
            ),
        ]
    );
}

/// A seller, or a buyer without an email, gets one web row; no stored author
/// name falls back to the author's side of the order; no trace falls back to
/// the event id.
#[test]
fn a_seller_or_a_buyer_without_an_email_is_told_on_the_web_only() {
    let row = revealed(json!("rev_1"));
    for (author, subject, email, by) in [
        ("buyer", Role::Seller, Some("b@x.test"), "the buyer"),
        ("seller", Role::Buyer, None, "the seller"),
        ("seller", Role::Buyer, Some(" \t\u{feff}"), "the seller"),
    ] {
        let rows = plan(&row, &review(author, None), subject, email, NOW).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0][0].ends_with("Arev_1:web:1"), "{}", rows[0][0]);
        assert_eq!(rows[0][2], "web");
        assert_eq!(rows[0][5], "evt_1");
        assert!(rows[0][6].contains(&format!(r#""body":"{by} left you a review."#)));
        assert!(rows[0][6].contains(&format!(r#""channels":[{}],"#, rows[0][7])));
    }
    // An empty stored name is a name, and a name is not a template.
    for name in ["", "{orderReference} $& {authorLabel}"] {
        let rows = plan(
            &row,
            &review("buyer", Some(name)),
            Role::Seller,
            None,
            NOW,
        )
        .unwrap();
        assert!(rows[0][6].contains(&format!(r#""body":"{name} left you a review."#)));
    }
}

/// The link builder throws for a review id that is not a safe string or that
/// names another of Marketplace's routes.
#[test]
fn a_review_id_the_link_builder_refuses_is_poison() {
    let unsafe_ids = [
        "", ".", "..", "a/b", "a b", "a%b", "a?b", "a#b", "a\\b", "a\u{7f}", "a\n", "received",
        "Written", "RECEIVED",
    ];
    let long = "a".repeat(257);
    for id in unsafe_ids
        .iter()
        .map(|id| json!(id))
        .chain([json!(long), json!(7), json!(true)])
    {
        assert_eq!(
            message(&revealed(id.clone()), &review("buyer", None), Role::Seller, None),
            Err(Stop::Poison("reviewId")),
            "{id}"
        );
    }
    for id in ["...", "a.b", "receiveds", "\u{a0}", "\u{1f600}"] {
        assert!(linkable(id), "{id}");
    }
    assert!(linkable(&"a".repeat(256)));
    // The limit counts UTF-16 units.
    assert!(linkable(&"\u{1f600}".repeat(128)));
    assert!(!linkable(&"\u{1f600}".repeat(129)));
}

/// `deriveDisplayReferenceOrRaw` results from the incumbent.
#[test]
fn display_references_match_the_incumbent() {
    for (id, expected) in [
        ("ord_1", "ord_1"),
        (ORDER, "ORD-STVWXYZ0"),
        (
            "ord_01jabcdefghjkmnpqrstvwxyzI",
            "ord_01jabcdefghjkmnpqrstvwxyzI",
        ),
        ("ord_01jabcdefghjkmnpqrstvwxyz\u{17f}", "ORD-STVWXYZS"),
        (
            "xyz_01JABCDEFGHJKMNPQRSTVWXYZ0",
            "xyz_01JABCDEFGHJKMNPQRSTVWXYZ0",
        ),
        ("ord_a_b", "ord_a_b"),
        ("_01JABCDEFGHJKMNPQRSTVWXYZ0", "_01JABCDEFGHJKMNPQRSTVWXYZ0"),
        (
            "shp_01JABCDEFGHJKMNPQRSTVWXYZ",
            "shp_01JABCDEFGHJKMNPQRSTVWXYZ",
        ),
    ] {
        assert_eq!(display_reference(id), expected, "{id}");
    }
}
