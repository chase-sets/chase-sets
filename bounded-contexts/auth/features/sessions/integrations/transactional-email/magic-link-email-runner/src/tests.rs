use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-21T12:00:00.000Z";
const PROJECTOR_LENGTH: usize = 3262;
const PROJECTOR_FNV: u64 = 0xfc93_7772_8914_f6fc;
const INTENTS_LENGTH: usize = 904;
const INTENTS_FNV: u64 = 0x2dcc_6123_8209_59e0;
const PATHS_LENGTH: usize = 629;
const PATHS_FNV: u64 = 0x22d3_17dd_cb78_c98a;
const MESSAGE_LENGTH: usize = 1067;
const MESSAGE_FNV: u64 = 0xff3e_cfe1_ad89_caaa;
const DEFINE_LENGTH: usize = 3504;
const DEFINE_FNV: u64 = 0x16ff_80c0_2b43_cf87;
const ENQUEUE_LENGTH: usize = 2867;
const ENQUEUE_FNV: u64 = 0xa4a5_aef8_4545_4f7f;
const DELIVERY_ID_LENGTH: usize = 509;
const DELIVERY_ID_FNV: u64 = 0x8894_adbf_2da1_07b0;

fn fact(payload: Value, trace: Option<&str>) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "auth.magic-link-cmd_1".into(),
        version: 1,
        position: 9,
        kind: REQUESTED.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: trace.map(str::to_owned),
    }
}

/// The enqueue of a fact whose link still has a token waiting.
fn write(row: &Fact) -> Result<Statement, Stop> {
    let request = request(row)?.expect("the fact names a link");
    plan(row, &request, "waiting", NOW)
}

fn link(origin: Value, landing: Value, back: Value) -> Result<String, Stop> {
    let data = json!({ "origin": origin, "landingPath": landing, "returnTo": back });
    link::build("waiting", data.as_object().unwrap())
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:auth:v1"));
    assert_eq!(REPLAY.lease, format!("projection-group:auth.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Auth's worker graph declares it,
/// so a change there fails here.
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

/// Auth's context.json declares no group for this projection, so it runs as a
/// local group at revision 1 with no reset and no owned tables. The handlers
/// enqueue into Auth's own Postgres outbox, and read and clear its link tokens,
/// over one database handle, which the worker binds to the fact's transaction.
#[test]
fn the_context_declares_no_group_and_the_outbox_and_links_share_its_pool() {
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
    for once in [
        r"      createProjectionHandlerSet({
        projectionName: AUTH_SESSION_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildAuthSessionTransactionalEmailProjectionHandlers(
          notificationOutbox,
          magicLinkDeliveryTokens,
          AUTH_SESSION_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
      }),",
        "const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();",
        "const magicLinkDeliveryTokens = deps.magicLinkDeliveryTokens ?? {",
    ] {
        assert_eq!(runtime.matches(once).count(), 1, "{once}");
    }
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
    let sessions = slice(
        &services,
        "  const sessions = createSessionRuntime({",
        "\n  });",
    );
    assert!(sessions.contains("\n    notificationOutbox,\n"));
    assert!(sessions.contains(
        "    magicLinkDeliveryTokens: {
      getMagicLinkDeliveryToken: (tokenId) => getMagicLinkDeliveryToken(db, tokenId),
      clearMagicLinkDeliveryToken: (tokenId) => clearMagicLinkDeliveryToken(db, tokenId),
    },"
    ));
}

/// The statements are the incumbent's. The projector, the intent, the path rule,
/// the message builder, `defineTransactionalEmail`, the enqueue and the delivery
/// id are pinned whole, so a change to any of them fails until the port is
/// revisited.
#[test]
fn the_statements_and_message_are_the_incumbent_text() {
    let read = |text: &str| text.replace("\r\n", "\n");
    let projector = read(include_str!("../../transactional-email-projector.ts"));
    let intents = read(include_str!("../../transactional-email-intents.ts"));
    let paths = read(include_str!(
        "../../../../../../support/auth-support/same-site-path.ts"
    ));
    let store = read(include_str!(
        "../../../../../../support/auth-support/store.ts"
    ));
    let outbox = read(include_str!(
        "../../../../../../../../infrastructure/notification-outbox/index.ts"
    ));
    let contracts = read(include_str!(
        "../../../../../../../../contracts/outbound-messaging/index.ts"
    ));
    let define = read(include_str!(
        "../../../../../../../../contracts/outbound-messaging/transactional-email.ts"
    ));
    assert_eq!(
        slice(
            &store,
            "export async function getMagicLinkDeliveryToken(",
            "\n}\n"
        ),
        format!(
            "export async function getMagicLinkDeliveryToken(db: PgQueryable, tokenId: string) {{
  const result = await db.query<{{ delivery_token: string | null }}>(
    `{TOKEN_SQL}`,
    [tokenId],
  );

  return result.rows[0]?.delivery_token ?? null;
}}
"
        )
    );
    assert_eq!(
        slice(
            &store,
            "export async function clearMagicLinkDeliveryToken(",
            "\n}\n"
        ),
        format!(
            "export async function clearMagicLinkDeliveryToken(db: PgQueryable, tokenId: string) {{
  await db.query(
    `{CLEAR_SQL}`,
    [tokenId],
  );
}}
"
        )
    );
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
            (paths.len(), fnv(&paths)),
            (message.len(), fnv(message)),
            (define.len(), fnv(&define)),
            (enqueue.len(), fnv(enqueue)),
            (delivery.len(), fnv(delivery)),
        ],
        [
            (PROJECTOR_LENGTH, PROJECTOR_FNV),
            (INTENTS_LENGTH, INTENTS_FNV),
            (PATHS_LENGTH, PATHS_FNV),
            (MESSAGE_LENGTH, MESSAGE_FNV),
            (DEFINE_LENGTH, DEFINE_FNV),
            (ENQUEUE_LENGTH, ENQUEUE_FNV),
            (DELIVERY_ID_LENGTH, DELIVERY_ID_FNV),
        ],
        "the sign-in email handler, its message or the outbox changed: revisit the port"
    );
}

/// Anyone may ask for a link, so what the route records must be nothing that
/// stalls the group: a new id, the email as text, checked paths and the origin
/// the request came in on.
#[test]
fn the_open_route_records_only_what_this_port_writes() {
    let route = include_str!("../../../../../../support/api-support/magic-link-routes.ts")
        .replace("\r\n", "\n");
    let request = slice(&route, "  app.post(\"/magic-link/request\",", "\n  });\n");
    for once in [
        "const email = services.identity.normalizeEmail(String(body.email ?? \"\"));",
        "const tokenId = createId(\"cmd\");",
        "          payload: {
            tokenId,
            userId: user?.user_id ?? null,
            email,
            expiresAt,
            origin: buildPublicOrigin(c.req.raw),
            landingPath: safeLandingPath(body.landingPath),
            returnTo: safeReturnTo(body.returnTo),
          },",
    ] {
        assert_eq!(request.matches(once).count(), 1, "{once}");
    }
    assert_eq!(route.matches("\"auth.magic-link.requested\"").count(), 1);
}

/// The lookup compares an absent or null link id with NULL, and takes a number
/// or boolean as its text.
#[test]
fn a_fact_names_the_link_the_incumbent_looks_up() {
    let mut other = fact(json!({ "tokenId": "cmd_1" }), None);
    other.kind = "auth.session.started".into();
    assert_eq!(request(&other), Ok(None));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(request(&fact(payload, None)), Err(Stop::Data));
    }
    for (id, looked_up) in [
        (json!(null), None),
        (json!("cmd_1"), Some("cmd_1")),
        (json!(""), Some("")),
        (json!(7), Some("7")),
        (json!(1e21), Some("1e+21")),
        (json!(true), Some("true")),
    ] {
        let found = request(&fact(json!({ "tokenId": id }), None)).unwrap();
        assert_eq!(found.map(|r| r.token_id).as_deref(), looked_up);
    }
    assert_eq!(request(&fact(json!({}), None)), Ok(None));
    for id in [json!({}), json!(["cmd_1"])] {
        assert_eq!(
            request(&fact(json!({ "tokenId": id }), None)),
            Err(Stop::Unported("tokenId"))
        );
    }
}

#[test]
fn a_waiting_link_becomes_one_email_under_its_idempotency_key() {
    let row = fact(
        json!({
            "tokenId": "cmd_1",
            "userId": null,
            "email": "buyer@example.test",
            "expiresAt": NOW,
            "origin": "https://market.example.test",
            "landingPath": "/sign-in/magic",
            "returnTo": "/account?tab=orders"
        }),
        Some("trace_1"),
    );
    let data = r#"{"magicLink":"https://market.example.test/sign-in/magic?token=waiting&returnTo=%2Faccount%3Ftab%3Dorders"}"#;
    let channel = format!(
        r#"{{"channel":"email","to":[{{"email":"buyer@example.test"}}],"subject":"Your Chase Sets sign-in link","templateId":"auth_magic_link","templateVersion":1,"templateData":{data}}}"#
    );
    assert_eq!(
        write(&row).unwrap().values,
        [
            "auth:magic-link:cmd_1".into(),
            "auth:magic-link:cmd_1".into(),
            "email".into(),
            REQUESTED.into(),
            "security".into(),
            "trace_1".into(),
            format!(
                r#"{{"messageType":"auth.magic-link.requested","criticality":"security","title":"Your Chase Sets sign-in link","body":"Your Chase Sets sign-in link","templateId":"auth_magic_link","templateVersion":1,"locale":"en","templateData":{data},"channels":[{channel}],"idempotencyKey":"auth:magic-link:cmd_1","correlationId":"trace_1","actor":{{"userId":null,"accountId":null}}}}"#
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

/// No trace falls back to the event id. The recipient is the stored value as it
/// is, omitted when absent.
#[test]
fn the_recipient_is_the_stored_value() {
    for (payload, to) in [
        (json!({ "tokenId": "t" }), r#""to":[{}]"#),
        (
            json!({ "tokenId": "t", "email": null }),
            r#""to":[{"email":null}]"#,
        ),
        (
            json!({ "tokenId": "t", "email": " \"q\"\\é@x.test" }),
            r#""to":[{"email":" \"q\"\\é@x.test"}]"#,
        ),
        (
            json!({ "tokenId": "t", "email": [1.5, "a"] }),
            r#""to":[{"email":[1.5,"a"]}]"#,
        ),
    ] {
        let statement = write(&fact(payload, None)).unwrap();
        assert_eq!(statement.values[5], "evt_1");
        assert!(statement.values[7].contains(to), "{}", statement.values[7]);
        assert!(statement.values[6].contains(&statement.values[7]));
    }
    for email in [json!({ "a": 1 }), json!([{}])] {
        assert_eq!(
            write(&fact(json!({ "tokenId": "t", "email": email }), None)),
            Err(Stop::Unported("email"))
        );
    }
}

/// Each expected origin is what Node 24's URL gives the incumbent.
#[test]
fn the_origin_follows_the_incumbent() {
    let default = "https://chasesets.com";
    for (stored, origin) in [
        (json!(null), default),
        (json!(7), default),
        (json!(""), default),
        (json!(" \t"), default),
        (
            json!(" HTTPS://Market.Example.TEST:443/a?b#c "),
            "https://market.example.test",
        ),
        (
            json!("http://market.example.test"),
            "https://market.example.test",
        ),
        (
            json!("http://market.example.test:443"),
            "https://market.example.test",
        ),
        (
            json!("http://market.example.test:80"),
            "https://market.example.test",
        ),
        (
            json!("http://market.example.test:8080/x"),
            "https://market.example.test:8080",
        ),
        (json!("http://LOCALHOST:3000"), "http://localhost:3000"),
        (json!("http://127.1:4100"), "http://127.0.0.1:4100"),
        (json!("http://[::1]:3000"), "https://[::1]:3000"),
        (
            json!("https://user:pw@market.example.test"),
            "https://market.example.test",
        ),
        (
            json!("https:market.example.test"),
            "https://market.example.test",
        ),
        (json!("ftp://market.example.test"), default),
        (json!("javascript:alert(1)"), default),
        (json!("market.example.test"), default),
        (json!("https://"), default),
        (json!("https://a b.test"), default),
        (json!("https://market.example.test:99999"), default),
        (json!("https://0x7f.1/"), "https://127.0.0.1"),
        (
            json!("https://market_1.example.test."),
            "https://market_1.example.test.",
        ),
    ] {
        assert_eq!(
            link(stored.clone(), json!(null), json!(null)),
            Ok(format!("{origin}/sign-in/magic?token=waiting")),
            "{stored}"
        );
    }
    for host in [
        "https://bücher.example.test",
        "https://XN--bcher-kva.test",
        "https://b%C3%BCcher.test",
    ] {
        assert_eq!(
            link(json!(host), json!(null), json!(null)),
            Err(Stop::Unported("origin"))
        );
    }
}

/// Each expected link is what Node 24's URL gives the incumbent.
#[test]
fn the_path_and_query_follow_the_incumbent() {
    for (path, expected) in [
        ("/", "/?token=waiting"),
        ("/a/../b/./c//d", "/b/c//d?token=waiting"),
        ("/a/%2e%2e/b", "/b?token=waiting"),
        ("/.//x", "//x?token=waiting"),
        (
            "/a b\"<>`{}|^'[]~",
            "/a%20b%22%3C%3E%60%7B%7D|%5E'[]~?token=waiting",
        ),
        (
            "/é/ß/\u{1f600}",
            "/%C3%A9/%C3%9F/%F0%9F%98%80?token=waiting",
        ),
        (
            "/a?x=1&token=old&y=%zz&token=older&z=a+b%20c#frag ment\"<>`é",
            "/a?x=1&token=waiting&y=%25zz&z=a+b+c#frag%20ment%22%3C%3E%60%C3%A9",
        ),
        ("/a/..", "/?token=waiting"),
        ("/a/b/%2E.", "/a/?token=waiting"),
        ("/a/.", "/a/?token=waiting"),
        ("/../..//x/.%2E/", "//?token=waiting"),
        ("/c:/d|/../e", "/c:/e?token=waiting"),
        ("/c:/..", "/?token=waiting"),
        ("/C|/../d:?c:/..", "/d:?c%3A%2F..=&token=waiting"),
        ("/a?", "/a?token=waiting"),
        ("/a?=&&b", "/a?=&b=&token=waiting"),
        ("/a#", "/a?token=waiting#"),
        (
            "/a%5Cb?literal=%255C#f",
            "/a%5Cb?literal=%255C&token=waiting#f",
        ),
        ("\u{a0}/pad\u{2028}", "/pad?token=waiting"),
        (
            "/a;b=c,d@e:f$g!h*i(j)",
            "/a;b=c,d@e:f$g!h*i(j)?token=waiting",
        ),
        (
            "/a?q=%FF%C3é",
            "/a?q=%EF%BF%BD%EF%BF%BD%C3%A9&token=waiting",
        ),
    ] {
        assert_eq!(
            link(json!("https://m.test"), json!(path), json!(null)),
            Ok(format!("https://m.test{expected}")),
            "{path}"
        );
    }
    // Not a path of this site's: the default page, and no way back.
    for path in [
        json!(null),
        json!(1),
        json!(""),
        json!("account"),
        json!("//outside.example.test"),
        json!("/\\outside.example.test"),
        json!("https://outside.example.test"),
        json!("\t/account"),
        json!("/account\u{7f}"),
    ] {
        assert_eq!(
            link(json!("https://m.test"), path.clone(), path.clone()),
            Ok("https://m.test/sign-in/magic?token=waiting".to_owned()),
            "{path}"
        );
    }
    // The way back is the trimmed text as stored, and replaces the page's own.
    assert_eq!(
        link(
            json!("https://m.test"),
            json!("/a?returnTo=/x&q=1"),
            json!(" /after/../b?a=b&c=d#e f ")
        ),
        Ok(
            "https://m.test/a?returnTo=%2Fafter%2F..%2Fb%3Fa%3Db%26c%3Dd%23e+f&q=1&token=waiting"
                .to_owned()
        )
    );
}

/// The token is form-encoded as `URLSearchParams` writes it.
#[test]
fn the_token_is_form_encoded() {
    let data = json!({ "origin": "https://m.test", "landingPath": "/" });
    assert_eq!(
        link::build("t.-_~*+ &=é", data.as_object().unwrap()),
        Ok("https://m.test/?token=t.-_%7E*%2B+%26%3D%C3%A9".to_owned())
    );
}
