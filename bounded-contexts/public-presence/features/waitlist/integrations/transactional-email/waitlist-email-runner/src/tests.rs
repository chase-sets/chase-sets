use super::*;
use crate::emails::{Footer, Step, encode_component};
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
/// Not the default, so that no link can be right by accident.
const ORIGIN: &str = "https://public.example.test";
const NOW: &str = "2026-12-21T12:00:00.000Z";
/// Byte length and FNV-1a of each pinned incumbent source, in the order the
/// statement test lists them.
const PINS: [(usize, u64); 11] = [
    // projector
    (6247, 0x9fc7_e022_1152_26d5),
    // intents
    (11734, 0x7b9b_f35d_b19f_a667),
    // withholdWaitlistMail
    (383, 0x46ce_ce28_5610_3b7f),
    // readWaitlistMail
    (1876, 0x67ff_6bbd_2b96_6348),
    // normalizeEmail
    (202, 0x6758_77e2_3101_a0f3),
    // stableWaitlistSignupId
    (275, 0x481e_dafd_9efb_5e90),
    // message builder
    (1067, 0xff3e_cfe1_ad89_caaa),
    // defineTransactionalEmail
    (3504, 0x16ff_80c0_2b43_cf87),
    // enqueue
    (2867, 0xa4a5_aef8_4545_4f7f),
    // delivery id
    (509, 0x8894_adbf_2da1_07b0),
    // stream id
    (255, 0x550d_8799_6e62_3ed2),
];

fn fact(kind: &str, stream: &str, payload: Value, trace: Option<&str>) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: trace.map(str::to_owned),
    }
}

fn footer() -> Footer {
    Footer {
        public_origin: ORIGIN.into(),
        link_key: "ab12".into(),
        postal_address: "1 Example Street, Testville".into(),
    }
}

fn signup(kind: &str, payload: Value) -> Result<Vec<Statement>, Stop> {
    let row = fact(kind, "public-presence.waitlist-signup-wls_1", payload, None);
    match recipient(&row)? {
        Some(recipient) => signup_emails(&row, &recipient, &footer(), NOW),
        None => Ok(vec![]),
    }
}

fn account(payload: Value) -> Fact {
    fact(
        WINDOW_OPENED,
        "identity.account-acc_1",
        payload,
        Some("trace_1"),
    )
}

fn profile() -> Profile {
    Profile {
        role: "both".into(),
        games: json!([]),
        has_store_link: false,
        inventory_size: None,
    }
}

fn founders(payload: Value, profile: &Profile) -> Result<Statement, Stop> {
    let row = account(payload);
    let invitee = invitee(&row)?.expect("an invitee");
    founders_email(&row, &invitee, profile, &footer(), NOW)
}

fn message(statement: &Statement) -> Value {
    serde_json::from_str(&statement.values[6]).unwrap()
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

fn intents() -> String {
    include_str!("../../transactional-email-intents.ts").replace("\r\n", "\n")
}

#[test]
fn the_replays_name_the_incumbent_group() {
    for (replay, source) in [(&SIGNUPS, "public-presence"), (&ACCOUNTS, "identity")] {
        assert!(replay.valid());
        assert_eq!(replay.source, source);
        assert_eq!(replay.checkpoint, format!("{PROJECTION}:{source}:v1"));
        assert_eq!(
            replay.lease,
            format!("projection-group:public-presence.{PROJECTION}")
        );
    }
}

/// Each replay is the incumbent subscription as Public Presence's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let mut found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    found.sort_by_key(|s| s["order"].as_u64());
    assert_eq!(found.len(), 2);
    for (s, (replay, order, prefixes)) in found.iter().zip([
        (&SIGNUPS, SIGNUPS_ORDER, SIGNUP_STREAM_PREFIXES),
        (&ACCOUNTS, ACCOUNTS_ORDER, ACCOUNT_STREAM_PREFIXES),
    ]) {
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
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["streamPrefixes"], json!(prefixes));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(
            s["handlers"].as_object().unwrap().len(),
            replay.event_types.len()
        );
    }
}

/// context.json gives the group an append-only outbox that a reset keeps, at
/// the default revision, over both sources. The module registers the pinned
/// handlers for both subscriptions over the context's own Postgres outbox.
#[test]
fn the_context_declares_the_group_and_the_outbox_is_the_context_pool() {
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
            "sourceContextNames": ["public-presence", "identity"],
            "ownedTables": ["notification_outbox"],
            "requiredDuringBootstrap": true,
            "resetStrategy": "append-only-no-reset"
        })]
    );
    assert_eq!((SIGNUPS.revision, ACCOUNTS.revision), (1, 1));
    let module = include_str!("../../../../../../index.ts").replace("\r\n", "\n");
    for source in ["public-presence", "identity"] {
        assert_eq!(
            module
                .matches(&format!(
                    r#"        "{source}.{PROJECTION}": (subscription) =>
          buildWaitlistTransactionalEmailProjectionHandlers(
            services.db,
            services.notificationOutbox,
            services.publicOrigin,
            subscription.projectionName,
          ),"#
                ))
                .count(),
            1,
            "{source}"
        );
    }
    let services =
        include_str!("../../../../../../support/runtime-support/services.ts").replace("\r\n", "\n");
    for line in [
        "  const db = pool as PgQueryable;\n",
        "  const notificationOutbox = ports.notificationOutbox ?? createPostgresNotificationOutbox({ db });\n",
        "    notificationOutbox,\n    notificationSendCheck: createWaitlistSendCheck(db),\n    publicOrigin,\n    rateLimitPolicyResolver:",
        "  const publicOrigin = publicSiteOrigin();\n",
    ] {
        assert_eq!(services.matches(line).count(), 1, "{line}");
    }
}

/// The statements are the incumbent's. The projector, the intents, the signup
/// id, the message builder, `defineTransactionalEmail`, the enqueue, the
/// delivery id and the account id are pinned whole, so a change to any of them
/// fails until the port is revisited.
#[test]
fn the_statements_and_messages_are_the_incumbent_text() {
    let projector = include_str!("../../transactional-email-projector.ts").replace("\r\n", "\n");
    let intents = intents();
    let common = include_str!("../../../../domain/common.ts").replace("\r\n", "\n");
    let outbox =
        include_str!("../../../../../../../../infrastructure/notification-outbox/index.ts")
            .replace("\r\n", "\n");
    let contracts = include_str!("../../../../../../../../contracts/outbound-messaging/index.ts")
        .replace("\r\n", "\n");
    let define =
        include_str!("../../../../../../../../contracts/outbound-messaging/transactional-email.ts")
            .replace("\r\n", "\n");
    let stream_id = include_str!("../../../../../../../../contracts/event-core/stream-id.ts")
        .replace("\r\n", "\n");
    let choices = include_str!("../../../../read-model/email-choices.ts").replace("\r\n", "\n");
    let mail = slice(&choices, "export async function readWaitlistMail(", "\n}\n");
    let withhold = slice(
        &choices,
        "export async function withholdWaitlistMail(",
        "\n}\n",
    );
    assert_eq!(withhold.matches(WITHHOLD_SQL).count(), 1);
    assert!(projector.contains(&format!(
        "withholdWaitlistMail(db, event.id, \"{NO_SIGNUP}\")"
    )));
    for sql in [WITHHELD_SQL, POSTAL_ADDRESS_SQL, LINK_KEY_SQL] {
        assert_eq!(mail.matches(sql).count(), 1);
    }
    for reason in [NO_POSTAL_ADDRESS, STOPPED] {
        assert!(mail.contains(&format!("withhold(\"{reason}\")")));
    }
    assert!(
        include_str!("../../../../domain/email-policy.ts")
            .contains(&format!("policyKey: \"{EMAIL_POLICY}\","))
    );
    let normalize = slice(&common, "export function normalizeEmail(", "\n}\n");
    let signup_id = slice(&common, "export function stableWaitlistSignupId(", "\n}\n");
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
    assert_eq!(projector.matches(PROFILE_SQL).count(), 1);
    assert_eq!(
        [
            (projector.len(), fnv(&projector)),
            (intents.len(), fnv(&intents)),
            (withhold.len(), fnv(withhold)),
            (mail.len(), fnv(mail)),
            (normalize.len(), fnv(normalize)),
            (signup_id.len(), fnv(signup_id)),
            (message.len(), fnv(message)),
            (define.len(), fnv(&define)),
            (enqueue.len(), fnv(enqueue)),
            (delivery.len(), fnv(delivery)),
            (stream_id.len(), fnv(&stream_id)),
        ],
        PINS,
        "the waitlist email handlers, their messages or the outbox changed: revisit the port"
    );
}

/// Every text an email carries is in the incumbent's source, with the links
/// checked separately.
#[test]
fn every_email_text_is_the_incumbents() {
    let intents = intents();
    for (step, _) in emails::NURTURE {
        let email = emails::nurture(step, "wls_1", &footer());
        assert!(intents.contains(&format!("subject: \"{}\"", email.subject)));
        assert!(intents.contains(&format!("templateId: \"{}\"", email.template_id)));
        for (name, value) in &email.template_data {
            if !name.ends_with("Link") && *name != "postalAddress" {
                assert!(intents.contains(&format!("\"{value}\"")), "{value}");
            }
        }
    }
    for missing in [&[][..], &["x"]] {
        let email = emails::founders("wls_1", AT, "START", "END", missing, &footer());
        assert!(intents.contains(&format!("subject: \"{}\"", email.subject)));
        assert!(intents.contains(&format!("templateId: \"{}\"", email.template_id)));
        assert!(intents.contains(&format!("\"{}\"", email.template_data[0].1)));
        assert!(
            intents.contains(
                &email.template_data[1]
                    .1
                    .replace("START", "${formatDate(input.betaAccessStartedAt)}")
                    .replace("END", "${formatDate(input.foundersWindowEndsAt)}")
            )
        );
        let ask = email.template_data[2].1.replace(
            "add x so",
            "add ${formatNaturalList(input.missingCohortFields)} so",
        );
        assert!(intents.contains(&ask), "{ask}");
    }
    let email = emails::invitation("WAVE", "wls_1", &footer());
    assert!(intents.contains(&email.subject.replace("WAVE", "${input.waveNumber}")));
    assert!(
        intents.contains(
            &email.template_data[0]
                .1
                .replace("WAVE", "${input.waveNumber}")
        )
    );
    assert!(intents.contains(&format!("\"{}\"", email.template_data[1].1)));
}

/// Each email ends with the way to stop it and our postal address, as the renderer needs them.
#[test]
fn every_email_ends_with_its_unsubscribe_link_and_our_postal_address() {
    let mut all: Vec<_> = emails::NURTURE
        .iter()
        .map(|(step, _)| emails::nurture(*step, "s", &footer()))
        .collect();
    all.push(emails::invitation("1", "s", &footer()));
    all.push(emails::founders("s", AT, "a", "b", &[], &footer()));
    for email in all {
        assert_eq!(
            email.template_data[email.template_data.len() - 2..],
            [
                ("unsubscribeLink", format!("{ORIGIN}/unsubscribe?key=ab12")),
                ("postalAddress", "1 Example Street, Testville".to_owned()),
            ],
            "{}",
            email.template_id
        );
    }
}

#[test]
fn another_type_or_a_non_object_payload_is_not_written() {
    assert_eq!(
        signup("public-presence.waitlist-signup.updated", json!({})),
        Ok(vec![])
    );
    let mut other = account(json!({}));
    other.kind = "identity.account.created".into();
    assert_eq!(invitee(&other), Ok(None));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(signup(RECORDED, payload.clone()), Err(Stop::Data));
        assert_eq!(signup(ADMITTED, payload.clone()), Err(Stop::Data));
        assert_eq!(invitee(&account(payload)), Err(Stop::Data));
    }
}

/// Every falsy email writes nothing. Another is written as it is, untrimmed,
/// and its link belongs to the normalized address; one that has none throws.
#[test]
fn falsy_emails_are_skipped_and_others_kept_as_they_are() {
    for email in [json!(null), json!(""), json!(0), json!(-0.0), json!(false)] {
        for kind in [RECORDED, ADMITTED] {
            assert_eq!(signup(kind, json!({ "email": email })), Ok(vec![]));
        }
        assert_eq!(
            invitee(&account(json!({ "recipientEmail": email }))),
            Ok(None)
        );
    }
    assert_eq!(signup(RECORDED, json!({ "signupId": {} })), Ok(vec![]));
    let payload = json!({ "email": " A@x.test ", "signupId": "s" });
    let row = fact(
        ADMITTED,
        "public-presence.waitlist-signup-s",
        payload.clone(),
        None,
    );
    assert_eq!(recipient(&row).unwrap().unwrap().address, "a@x.test");
    let all = signup(ADMITTED, payload).unwrap();
    assert_eq!(
        message(&all[0])["channels"][0]["to"][0]["email"],
        json!(" A@x.test ")
    );
    for kind in [RECORDED, ADMITTED] {
        for thrown in [
            json!(5),
            json!(true),
            json!(["a", 1]),
            json!({}),
            json!("a b"),
        ] {
            assert_eq!(
                signup(kind, json!({ "email": thrown, "signupId": "s" })),
                Err(Stop::Poison("email"))
            );
        }
        assert_eq!(
            signup(kind, json!({ "email": "É@x.test", "signupId": "s" })),
            Err(Stop::Unported("email"))
        );
    }
}

#[test]
fn a_recorded_signup_schedules_four_emails_from_its_recorded_time() {
    let payload = json!({
        "email": "a@x.test",
        "signupId": "wls a/ü",
        "recordedAt": "2026-12-20T10:00:00.123456Z"
    });
    let all = signup(RECORDED, payload).unwrap();
    let encoded = "wls%20a%2F%C3%BC";
    let expected = [
        ("welcome", "2026-12-20T10:00:00.123Z"),
        ("fee-lock", "2026-12-23T10:00:00.123Z"),
        ("open-offers", "2026-12-27T10:00:00.123Z"),
        ("wave-approaching", "2027-01-03T10:00:00.123Z"),
    ];
    assert_eq!(all.len(), 4);
    for (statement, (step, at)) in all.iter().zip(expected) {
        let key = format!("public-presence:waitlist-nurture:wls a/ü:{step}");
        assert_eq!(statement.sql, ENQUEUE_SQL);
        assert_eq!(statement.values[0], key);
        assert_eq!(statement.values[1], key);
        assert_eq!(
            statement.values[3],
            format!("public-presence.waitlist-nurture.{step}")
        );
        assert_eq!(statement.values[13], at);
        assert_eq!(statement.values[14], NOW);
        assert_eq!(
            message(statement)["templateData"]["referralLink"],
            json!(format!(
                "{ORIGIN}/?ref={encoded}&utm_source=referral&utm_medium=waitlist_email&utm_campaign=waitlist_nurture&utm_content={step}"
            ))
        );
    }
    let link = |i: usize, name: &str| message(&all[i])["templateData"][name].clone();
    let utm = "utm_source=waitlist_email&utm_medium=email&utm_campaign=waitlist_nurture";
    assert_eq!(
        link(0, "foundersTermsLink"),
        json!(format!(
            "{ORIGIN}/founders?{utm}&utm_content=founders_terms_welcome"
        ))
    );
    assert_eq!(
        link(0, "discordInviteLink"),
        json!(format!(
            "{ORIGIN}/welcome?signup={encoded}&{utm}&utm_content=discord_invite_welcome"
        ))
    );
    assert_eq!(
        link(1, "detailsLink"),
        json!(format!(
            "{ORIGIN}/sales-fees?{utm}&utm_content=sales_fees_fee-lock"
        ))
    );
    assert_eq!(
        link(2, "detailsLink"),
        json!(format!(
            "{ORIGIN}/?{utm}&utm_content=open_offers_preview_open-offers#open-offers"
        ))
    );
    assert_eq!(
        link(3, "detailsLink"),
        json!(format!(
            "{ORIGIN}/welcome?signup={encoded}&{utm}&utm_content=welcome_wave-approaching"
        ))
    );
}

/// The whole message in JavaScript's member order.
#[test]
fn the_message_keeps_the_incumbent_member_order() {
    let all = signup(
        RECORDED,
        json!({ "email": "a\"@x.test", "signupId": "wls_1" }),
    )
    .unwrap();
    let statement = &all[2];
    let subject = "Open offers turn an ISO post into an order";
    let data: Vec<String> = emails::nurture(Step::OpenOffers, "wls_1", &footer())
        .template_data
        .iter()
        .map(|(k, v)| format!("\"{k}\":\"{v}\""))
        .collect();
    let data = format!("{{{}}}", data.join(","));
    let channel = format!(
        r#"{{"channel":"email","to":[{{"email":"a\"@x.test"}}],"subject":"{subject}","templateId":"waitlist_nurture_open_offers","templateVersion":1,"templateData":{data}}}"#
    );
    let key = "public-presence:waitlist-nurture:wls_1:open-offers";
    assert_eq!(
        statement.values,
        [
            key.into(),
            key.into(),
            "email".into(),
            "public-presence.waitlist-nurture.open-offers".into(),
            "operational".into(),
            "evt_1".into(),
            format!(
                r#"{{"messageType":"public-presence.waitlist-nurture.open-offers","criticality":"operational","category":"operational","title":"{subject}","body":"{subject}","templateId":"waitlist_nurture_open_offers","templateVersion":1,"locale":"en","templateData":{data},"channels":[{channel}],"idempotencyKey":"{key}","correlationId":"evt_1","actor":{{"userId":null,"accountId":null}}}}"#
            ),
            channel,
            "evt_1".into(),
            "9".into(),
            AT.into(),
            PROJECTION.into(),
            "5".into(),
            "2026-12-08T00:00:00.000Z".into(),
            NOW.into(),
        ]
    );
}

/// `recordedAt ?? occurredAt`: an invalid date throws before the signup id is
/// rendered; a form or type the port does not evaluate stalls.
#[test]
fn a_recorded_time_falls_back_throws_or_stalls() {
    for payload in [
        json!({ "email": "a@x.test", "signupId": null, "recordedAt": null }),
        json!({ "email": "a@x.test" }),
    ] {
        let all = signup(RECORDED, payload).unwrap();
        assert_eq!(all[0].values[13], AT);
    }
    for at in ["", " ", "infinity"] {
        assert_eq!(
            signup(
                RECORDED,
                json!({ "email": "a@x.test", "signupId": {}, "recordedAt": at })
            ),
            Err(Stop::Poison("recordedAt")),
            "{at:?}"
        );
    }
    for at in [
        json!("1 Dec 2026"),
        json!("9999-12-31T00:00:00Z"),
        json!(0),
        json!({}),
    ] {
        assert_eq!(
            signup(
                RECORDED,
                json!({ "email": "a@x.test", "signupId": "s", "recordedAt": at })
            ),
            Err(Stop::Unported("recordedAt")),
            "{at}"
        );
    }
}

#[test]
fn a_signup_id_is_rendered_as_a_template_does() {
    for (id, rendered) in [
        (json!(null), "null"),
        (json!(7), "7"),
        (json!(true), "true"),
        (json!("x y"), "x y"),
    ] {
        let all = signup(ADMITTED, json!({ "email": "a@x.test", "signupId": id })).unwrap();
        assert_eq!(
            all[0].values[0],
            format!("public-presence:beta-invitation:{rendered}")
        );
    }
    let all = signup(ADMITTED, json!({ "email": "a@x.test" })).unwrap();
    assert_eq!(
        all[0].values[0],
        "public-presence:beta-invitation:undefined"
    );
    for kind in [RECORDED, ADMITTED] {
        for id in [json!({}), json!([]), json!(["a"])] {
            assert_eq!(
                signup(kind, json!({ "email": "a@x.test", "signupId": id })),
                Err(Stop::Unported("signupId"))
            );
        }
    }
    assert_eq!(encode_component("aZ09-_.!~*'()"), "aZ09-_.!~*'()");
    assert_eq!(
        encode_component("&=#?+ é\u{1f600}"),
        "%26%3D%23%3F%2B%20%C3%A9%F0%9F%98%80"
    );
}

/// An admitted signup's one email names `Number(waveNumber)`, carries no
/// category and is available when the fact occurred.
#[test]
fn an_admitted_signup_becomes_one_invitation() {
    for (wave, rendered) in [
        (json!(2), "2"),
        (json!("3"), "3"),
        (json!(" 007 "), "7"),
        (json!(" \n"), "0"),
        (json!(null), "0"),
        (json!(false), "0"),
        (json!(true), "1"),
        (json!(1.5), "1.5"),
        (json!(-0.0), "0"),
    ] {
        let all = signup(
            ADMITTED,
            json!({ "email": "a@x.test", "signupId": "s", "waveNumber": wave }),
        )
        .unwrap();
        assert_eq!(all.len(), 1);
        let written = message(&all[0]);
        assert_eq!(
            written["title"],
            json!(format!("Your Chase Sets beta wave {rendered} invite"))
        );
        assert_eq!(
            written["templateData"]["headline"],
            json!(format!("You are invited to beta wave {rendered}."))
        );
        assert!(written.get("category").is_none());
        assert_eq!(all[0].values[13], AT);
    }
    let all = signup(ADMITTED, json!({ "email": "a@x.test", "signupId": "s" })).unwrap();
    assert_eq!(
        message(&all[0])["title"],
        json!("Your Chase Sets beta wave NaN invite")
    );
    for wave in [
        json!("0x10"),
        json!("1.5"),
        json!("two"),
        json!([]),
        json!({}),
    ] {
        assert_eq!(
            signup(
                ADMITTED,
                json!({ "email": "a@x.test", "signupId": "s", "waveNumber": wave })
            ),
            Err(Stop::Unported("waveNumber")),
            "{wave}"
        );
    }
}

/// Each id from `stableWaitlistSignupId` under Node 24.
#[test]
fn signup_ids_follow_the_incumbent() {
    for (email, id) in [
        ("a@x.test", "wls_p59ij0"),
        (" Seller@Example.TEST\n", "wls_3y4bl2"),
        ("\u{1f600}\u{e9}@x.test", "wls_5tvr75"),
        (
            "very.long+address.with-many_parts@sub.domain.example.test",
            "wls_1ecmohz",
        ),
    ] {
        let address = normalize_email(email, "email").unwrap();
        assert_eq!(stable_signup_id(&address), id, "{email}");
    }
    for refused in [
        "a",
        "@x.test",
        "a@",
        "a@x",
        "a@.t",
        "a@x.",
        "a@b@x.test",
        "a b@x.test",
        "a@x .test",
        " ",
        "a@\u{feff}x.test",
    ] {
        assert_eq!(
            normalize_email(refused, "recipientEmail"),
            Err(Stop::Poison("recipientEmail")),
            "{refused:?}"
        );
    }
    // Shape first, then the case table; an uncased or lowercase letter is kept.
    assert_eq!(
        normalize_email("É@x.test", "recipientEmail"),
        Err(Stop::Unported("recipientEmail"))
    );
    assert_eq!(
        normalize_email("É@x", "recipientEmail"),
        Err(Stop::Poison("recipientEmail"))
    );
    assert_eq!(base36(0), "0");
    assert_eq!(base36(u32::MAX), "1z141z3");
    for email in [json!(5), json!(true), json!({}), json!([])] {
        assert_eq!(
            invitee(&account(json!({ "recipientEmail": email }))),
            Err(Stop::Poison("recipientEmail"))
        );
    }
}

#[test]
fn a_founders_window_becomes_one_email_to_the_account() {
    let payload = json!({
        "recipientEmail": " Seller@Example.TEST ",
        "betaAccessStartedAt": "2026-07-31T23:30:00-01:00",
        "foundersWindowEndsAt": "2026-09-29T00:00:00.000Z"
    });
    let statement = founders(payload.clone(), &profile()).unwrap();
    let id = stable_signup_id("seller@example.test");
    let key =
        format!("public-presence:waitlist-nurture:{id}:wave-admitted:2026-07-31T23:30:00-01:00");
    assert_eq!(statement.values[0], key);
    assert_eq!(statement.values[5], "trace_1");
    // Available at the fact's own text, which PostgreSQL reads on both sides.
    assert_eq!(statement.values[13], "2026-07-31T23:30:00-01:00");
    assert!(
        statement.values[6].starts_with(
            r#"{"messageType":"public-presence.waitlist-nurture.wave-admitted","criticality":"operational","category":"operational","recipientAccountId":"acc_1","title":"Your Chase Sets beta access is open""#
        ),
        "{}",
        statement.values[6]
    );
    assert!(
        statement.values[6]
            .ends_with(r#""correlationId":"trace_1","actor":{"userId":null,"accountId":"acc_1"}}"#)
    );
    let written = message(&statement);
    assert_eq!(
        written["channels"][0]["to"][0]["email"],
        json!(" Seller@Example.TEST ")
    );
    let data = &written["templateData"];
    assert_eq!(
        data["intro"],
        json!(
            "Your window starts August 1, 2026 and ends September 29, 2026. Listings confirmed before it ends lock a 0% marketplace sales fee."
        )
    );
    let utm = "utm_source=waitlist_email&utm_medium=email&utm_campaign=waitlist_nurture";
    assert_eq!(
        data["detailsLink"],
        json!(format!(
            "{ORIGIN}/welcome?signup={id}&{utm}&utm_content=complete_wave_profile_wave-admitted"
        ))
    );
    assert_eq!(
        data["preferencesLink"],
        json!(format!(
            "https://marketplace.chasesets.com/?notifications=settings&{utm}&utm_content=email_preferences_wave-admitted"
        ))
    );
    let complete = Profile {
        role: "buy".into(),
        ..profile()
    };
    let written = message(&founders(payload, &complete).unwrap());
    assert_eq!(
        written["templateData"]["detailsLink"],
        json!(format!(
            "https://marketplace.chasesets.com/account/sell-list?{utm}&utm_content=first_listing_walkthrough_wave-admitted"
        ))
    );
}

#[test]
fn the_missing_fields_follow_the_profile() {
    let window = json!({
        "recipientEmail": "s@x.test",
        "betaAccessStartedAt": AT,
        "foundersWindowEndsAt": AT
    });
    let ask = |profile: Profile| {
        message(&founders(window.clone(), &profile).unwrap())["templateData"]["missingAsk"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let add = |fields: &str| {
        format!(
            "One quick ask before you start: add {fields} so we can finish your wave-placement profile."
        )
    };
    assert_eq!(
        ask(profile()),
        add(
            "the games you sell, your inventory-size range, and an optional TCGplayer or eBay store link"
        )
    );
    assert_eq!(
        ask(Profile {
            games: json!(["pokemon"]),
            inventory_size: Some(String::new()),
            ..profile()
        }),
        add("your inventory-size range and an optional TCGplayer or eBay store link")
    );
    assert_eq!(
        ask(Profile {
            games: json!({ "a": 1 }),
            has_store_link: true,
            inventory_size: Some("under_100".into()),
            role: "sell".into(),
        }),
        add("the games you sell")
    );
    let done = "Your wave-placement profile is complete.";
    assert!(
        ask(Profile {
            games: json!(["pokemon"]),
            has_store_link: true,
            inventory_size: Some("under_100".into()),
            role: "sell".into(),
        })
        .starts_with(done)
    );
    assert!(
        ask(Profile {
            role: "buy".into(),
            ..profile()
        })
        .starts_with(done)
    );
}

/// `formatDate` throws on an invalid date, start before end; a null or a
/// number is a date the incumbent renders and this port does not.
#[test]
fn window_dates_throw_or_stall_in_the_incumbent_order() {
    for (start, end, stop) in [
        (None, Some(json!(null)), Stop::Poison("betaAccessStartedAt")),
        (Some(json!("")), None, Stop::Poison("betaAccessStartedAt")),
        (Some(json!(AT)), None, Stop::Poison("foundersWindowEndsAt")),
        (
            Some(json!(null)),
            None,
            Stop::Unported("betaAccessStartedAt"),
        ),
        (Some(json!(5)), None, Stop::Unported("betaAccessStartedAt")),
        (
            Some(json!("1 Dec 2026")),
            None,
            Stop::Unported("betaAccessStartedAt"),
        ),
        (
            Some(json!(AT)),
            Some(json!({})),
            Stop::Unported("foundersWindowEndsAt"),
        ),
    ] {
        let mut payload = json!({ "recipientEmail": "s@x.test" });
        let fields = payload.as_object_mut().unwrap();
        for (name, value) in [
            ("betaAccessStartedAt", start),
            ("foundersWindowEndsAt", end),
        ] {
            if let Some(value) = value {
                fields.insert(name.to_owned(), value);
            }
        }
        assert_eq!(founders(payload, &profile()), Err(stop));
    }
    for (ms, rendered) in [
        (0, "January 1, 1970"),
        (-1, "December 31, 1969"),
        (1_709_200_800_000, "February 29, 2024"),
    ] {
        assert_eq!(long_date(ms), rendered);
    }
}
