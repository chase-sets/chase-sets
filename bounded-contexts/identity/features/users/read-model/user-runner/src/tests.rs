use super::*;
use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.user-usr_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Vec<Step> {
    match plan(&fact(kind, payload)) {
        Ok(Some(steps)) => steps,
        other => panic!("{other:?}"),
    }
}

fn refused(kind: &str, payload: Value) -> Stop {
    match plan(&fact(kind, payload)) {
        Err(stop) => stop,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn written(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Write(Statement { sql, values })
}

fn collate(left: &str, right: &str) -> Ordering {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .unwrap()
        .compare(left, right)
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(fields) => fields,
        other => panic!("{other:?}"),
    }
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:identity.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Identity's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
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

/// Identity declares a truncating group over the four tables, with no
/// revision of its own; its handler set is the users module's own.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "identity-user-projection",
        handlers: buildUserProjectionHandlers(deps.db),
      }),"#
    ));
}

/// Every statement is the incumbent's text, as often as the incumbent runs
/// it, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for (sql, count) in [
        (EMAIL_DELETE_SQL, 1),
        (EMAIL_SQL, 1),
        (PHONE_DELETE_SQL, 1),
        (PHONE_SQL, 1),
        (CREATED_SQL, 1),
        (PROFILE_SQL, 1),
        (CONTACT_METHODS_READ_SQL, 2),
        (CONTACT_METHODS_SQL, 2),
        (AUTH_METHODS_READ_SQL, 2),
        (AUTH_METHODS_SQL, 2),
        (PASSWORD_SQL, 1),
        (PASSKEYS_READ_SQL, 1),
        (PASSKEYS_SQL, 1),
        (LINKS_READ_SQL, 1),
        (LINKS_SQL, 1),
        (LINK_VIEW_SQL, 1),
        (LINK_OWNER_SQL, 1),
        (SUSPENDED_SQL, 1),
        (REACTIVATED_SQL, 1),
    ] {
        assert_eq!(
            incumbent.matches(&format!("`{sql}`")).count(),
            count,
            "{sql}"
        );
    }
    assert_eq!(incumbent.matches("db.query").count(), 23);
    assert_eq!(
        incumbent
            .matches(r#"const STREAM_PREFIX = "identity.user-";"#)
            .count(),
        1
    );
    for (binds, count) in [
        (
            "[normalizeEmail(method.value), userId, method.contactMethodId, method.verifiedAt !== null, updatedAt],",
            1,
        ),
        (
            "[normalizePhoneNumber(method.value), userId, method.contactMethodId, method.verifiedAt !== null, updatedAt],",
            1,
        ),
        (
            r#"for (const method of contactMethods.filter((value) => value.type === "email")) {"#,
            1,
        ),
        (
            r#"for (const method of contactMethods.filter((value) => value.type === "phone")) {"#,
            1,
        ),
        (
            "await syncUserEmailLookups(db, userId, contactMethods, updatedAt);\n  await syncUserPhoneLookups(db, userId, contactMethods, updatedAt);",
            1,
        ),
        ("contactMethodId: `${userId}-primary-email`,", 1),
        (
            "const contactMethods = primaryContactMethod\n        ? [primaryContactMethod]\n        : primaryEmail",
            1,
        ),
        (
            "JSON.stringify(contactMethods),\n          event.timing.recordedAt,",
            1,
        ),
        (
            "[userId, displayName, givenName, familyName, event.timing.recordedAt],",
            1,
        ),
        (
            "[userId, JSON.stringify(contactMethods), event.timing.recordedAt],",
            2,
        ),
        (
            "await syncContactMethodLookups(db, userId, contactMethods, event.timing.recordedAt);",
            3,
        ),
        (
            "[userId, JSON.stringify(authMethods), event.timing.recordedAt],",
            2,
        ),
        ("].sort((left, right) => left.localeCompare(right));", 2),
        (".sort((left, right) => left.localeCompare(right));", 3),
        (
            "method.contactMethodId === (event.data as { contactMethodId: string }).contactMethodId",
            1,
        ),
        (
            "verifiedAt: (event.data as { verifiedAt: string }).verifiedAt,",
            1,
        ),
        (
            ".filter((authMethod) => authMethod !== (event.data as { authMethod: string }).authMethod)",
            1,
        ),
        (
            "[userId, (event.data as { credentialId: string }).credentialId, event.timing.recordedAt],",
            1,
        ),
        (
            "[userId, JSON.stringify(passkeys), event.timing.recordedAt],",
            1,
        ),
        (
            "currentLink.providerName !== link.providerName || currentLink.providerSubject !== link.providerSubject,",
            1,
        ),
        (
            "`${left.providerName}:${left.providerSubject}`.localeCompare(`${right.providerName}:${right.providerSubject}`),",
            1,
        ),
        (
            "[userId, JSON.stringify(links), event.timing.recordedAt],",
            1,
        ),
        (
            "normalizeEmail(link.email),\n          link.linkedAt,\n          event.timing.recordedAt,",
            1,
        ),
        ("if (kept.rows.length === 0) {", 1),
        ("[link.providerName, link.providerSubject],", 1),
        (
            "userIds: [...owner.rows.map((row) => row.user_id), userId],",
            1,
        ),
        ("[userId, event.timing.recordedAt],", 2),
    ] {
        assert_eq!(incumbent.matches(binds).count(), count, "{binds}");
    }
}

/// The normalizers and the signal are the incumbent's.
#[test]
fn the_helpers_are_the_incumbent_text() {
    let common = include_str!("../../../../../support/runtime-support/common.ts");
    for text in [
        "export function normalizeEmail(value: string): string {\n  return value.trim().toLowerCase();\n}",
        r#"export function normalizePhoneNumber(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }

  const withoutSeparators = trimmed.replace(/[()\-\s.]/g, "");
  const digits = withoutSeparators.replace(/\D/g, "");
  if (withoutSeparators.startsWith("+")) {
    return `+${digits}`;
  }
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("1")) {
    return `+${digits}`;
  }

  return digits ? `+${digits}` : trimmed;
}"#,
        "export function normalizeLabel(value: string): string {\n  return value.trim();\n}",
    ] {
        assert_eq!(common.matches(text).count(), 1, "{text}");
    }
    let ownership = include_str!("../../../api/social-login-ownership.ts");
    for text in [
        "const SIGNAL_USER_ID_LIMIT = 10;",
        r#"  return createHash("sha256")
    .update(`${providerName}:${normalizeLabel(providerSubject)}`, "utf8")
    .digest("hex");"#,
        r#"  console.warn("social_login_link_conflict", {
    providerName: input.providerName,
    linkKey: socialLoginLinkKey(input.providerName, input.providerSubject),
    userIds: [...new Set(input.userIds)].sort().slice(0, SIGNAL_USER_ID_LIMIT),
  });"#,
    ] {
        assert_eq!(ownership.matches(text).count(), 1, "{text}");
    }
}

#[test]
fn normalizes_emails_and_phones_as_javascript_does() {
    assert_eq!(
        normalize_email("\u{feff} Ann@Example.COM\n"),
        "ann@example.com"
    );
    assert_eq!(normalize_email("\u{85}A"), "\u{85}a");
    assert_eq!(normalize_email("ΣΑΣ"), "σας");
    for (input, expected) in [
        ("", ""),
        ("   ", ""),
        ("(555) 123-4567", "+15551234567"),
        ("1.555.123.4567", "+15551234567"),
        ("+44 20 7946 0958", "+442079460958"),
        ("+", "+"),
        ("ext", "ext"),
        (" call ", "call"),
        ("12345", "+12345"),
        ("2555123456 x9", "+25551234569"),
        ("\u{3000}555\u{a0}123\u{2028}4567\u{feff}", "+15551234567"),
        ("555\u{85}1234567", "+15551234567"),
    ] {
        assert_eq!(normalize_phone(input), expected, "{input:?}");
    }
}

#[test]
fn reads_truthiness_as_javascript_does() {
    for value in [json!(""), json!(0), json!(0.0), json!(false), Value::Null] {
        assert!(!truthy(Some(&value)), "{value}");
    }
    assert!(!truthy(None));
    for value in [json!("x"), json!(-1), json!(true), json!([]), json!({})] {
        assert!(truthy(Some(&value)), "{value}");
    }
}

#[test]
fn sorts_as_the_worker_locale_compares() {
    let stored = json!([
        "passkey_B",
        "Passkey-a",
        "pass",
        "password",
        "Zeta",
        "alpha",
        "_x",
        "-y",
        "10"
    ]);
    let next = sorted_after(
        Some(&stored),
        "passkey_credential_ids",
        &Sorted::Add("9".into()),
        &collate,
    )
    .unwrap();
    // As Node 24 orders them with `localeCompare` in en-US.
    assert_eq!(
        next,
        [
            "_x",
            "-y",
            "10",
            "9",
            "alpha",
            "pass",
            "passkey_B",
            "Passkey-a",
            "password",
            "Zeta"
        ]
    );
    let enabled = sorted_after(
        Some(&json!(["sms-code", "password", "password"])),
        "auth_methods",
        &Sorted::Add("magic-link".into()),
        &collate,
    )
    .unwrap();
    assert_eq!(enabled, ["magic-link", "password", "sms-code"]);
    let disabled = sorted_after(
        Some(&json!(["sms-code", "password", "password"])),
        "auth_methods",
        &Sorted::Remove(Some("sms-code".into())),
        &collate,
    )
    .unwrap();
    assert_eq!(disabled, ["password", "password"]);
    let none = sorted_after(None, "auth_methods", &Sorted::Remove(None), &collate).unwrap();
    assert!(none.is_empty());
    assert_eq!(
        sorted_after(
            Some(&Value::Null),
            "auth_methods",
            &Sorted::Add("passkey".into()),
            &collate
        )
        .unwrap(),
        ["passkey"]
    );
    for stored in [json!({}), json!("password"), json!(["password", 1])] {
        assert_eq!(
            sorted_after(
                Some(&stored),
                "auth_methods",
                &Sorted::Add("passkey".into()),
                &collate
            ),
            Err(Stop::Stored("auth_methods"))
        );
    }
}

#[test]
fn changes_contact_methods_as_the_handlers_do() {
    let stored = json!([
        {"contactMethodId": "cm_1", "type": "email", "value": "a@x.co", "verifiedAt": null},
        {"contactMethodId": "cm_2", "type": "phone", "value": "5551234567", "verifiedAt": "2026-01-01T00:00:00.000Z"},
        "kept",
    ]);
    let added = contacts_after(
        Some(&stored),
        &Contact::Add(object(json!({"contactMethodId": "cm_3", "type": "email", "value": "B@x.co", "verifiedAt": null}))),
    )
    .unwrap();
    assert_eq!(added.len(), 4);
    let verified = contacts_after(
        Some(&stored),
        &Contact::Verify {
            id: "cm_1".into(),
            verified_at: Some(json!(AT)),
        },
    )
    .unwrap();
    assert_eq!(verified[0]["verifiedAt"], json!(AT));
    assert_eq!(verified[1], stored[1]);
    // A payload without verifiedAt leaves the key out, as JSON.stringify drops undefined.
    let unset = contacts_after(
        Some(&stored),
        &Contact::Verify {
            id: "cm_2".into(),
            verified_at: None,
        },
    )
    .unwrap();
    assert!(unset[1].get("verifiedAt").is_none());
    assert_eq!(
        contacts_after(Some(&json!([null])), &Contact::Add(Map::new())),
        Err(Stop::Stored("contact_methods"))
    );
    assert_eq!(
        contacts_after(Some(&json!({})), &Contact::Add(Map::new())),
        Err(Stop::Stored("contact_methods"))
    );
    assert_eq!(
        contacts_after(None, &Contact::Add(Map::new())).unwrap(),
        [json!({})]
    );
}

#[test]
fn syncs_lookups_for_email_and_phone_methods() {
    let methods = [
        json!({"contactMethodId": "cm_1", "type": "email", "value": " A@X.co ", "verifiedAt": null}),
        json!({"contactMethodId": 7, "type": "phone", "value": "(555) 123-4567"}),
        json!({"contactMethodId": "cm_3", "type": "fax", "value": 1}),
        json!("email"),
        json!(["email"]),
    ];
    assert_eq!(
        lookup_writes("usr_1", &methods, AT).unwrap(),
        [
            Statement {
                sql: EMAIL_DELETE_SQL,
                values: vec![s("usr_1")]
            },
            Statement {
                sql: EMAIL_SQL,
                values: vec![s("a@x.co"), s("usr_1"), s("cm_1"), s("false"), s(AT)],
            },
            Statement {
                sql: PHONE_DELETE_SQL,
                values: vec![s("usr_1")]
            },
            Statement {
                sql: PHONE_SQL,
                values: vec![s("+15551234567"), s("usr_1"), s("7"), s("true"), s(AT)],
            },
        ]
    );
    assert_eq!(
        lookup_writes("usr_1", &[json!({"type": "email", "value": 5})], AT),
        Err(Stop::Poison("value"))
    );
    assert_eq!(
        lookup_writes("usr_1", &[json!({"type": "phone"})], AT),
        Err(Stop::Poison("value"))
    );
    assert_eq!(
        lookup_writes(
            "usr_1",
            &[json!({"type": "email", "value": "a", "contactMethodId": ["x"]})],
            AT
        ),
        Err(Stop::ArrayBind("contactMethodId"))
    );
}

#[test]
fn plans_a_created_user_with_its_lookups() {
    let methods = r#"[{"contactMethodId":"usr_1-primary-email","type":"email","value":"Ann@X.co","verifiedAt":null}]"#;
    assert_eq!(
        planned(
            CREATED,
            json!({"userId": "usr_1", "displayName": "Ann", "givenName": "A", "familyName": "N", "primaryEmail": "Ann@X.co"})
        ),
        [
            written(
                CREATED_SQL,
                vec![
                    s("usr_1"),
                    s("Ann"),
                    s("A"),
                    s("N"),
                    s("Ann@X.co"),
                    s(methods),
                    s(AT)
                ]
            ),
            written(EMAIL_DELETE_SQL, vec![s("usr_1")]),
            written(
                EMAIL_SQL,
                vec![
                    s("ann@x.co"),
                    s("usr_1"),
                    s("usr_1-primary-email"),
                    s("false"),
                    s(AT)
                ]
            ),
            written(PHONE_DELETE_SQL, vec![s("usr_1")]),
        ]
    );
    // A primary contact method wins over the email; falsy members fall through.
    let steps = planned(
        CREATED,
        json!({"userId": "usr_1", "displayName": "Ann", "primaryEmail": "a@x.co",
               "primaryContactMethod": {"contactMethodId": "cm_p", "type": "phone", "value": "5551234567", "verifiedAt": AT}}),
    );
    assert_eq!(
        steps[0],
        written(
            CREATED_SQL,
            vec![
                s("usr_1"),
                s("Ann"),
                None,
                None,
                s("a@x.co"),
                s(
                    r#"[{"contactMethodId":"cm_p","type":"phone","value":"5551234567","verifiedAt":"2026-12-01T00:00:00.000Z"}]"#
                ),
                s(AT),
            ]
        )
    );
    assert_eq!(
        steps[3],
        written(
            PHONE_SQL,
            vec![s("+15551234567"), s("usr_1"), s("cm_p"), s("true"), s(AT)]
        )
    );
    let bare = planned(
        CREATED,
        json!({"userId": "usr_1", "displayName": "Ann", "primaryEmail": "", "primaryContactMethod": 0}),
    );
    assert_eq!(
        bare[0],
        written(
            CREATED_SQL,
            vec![s("usr_1"), s("Ann"), None, None, s(""), s("[]"), s(AT)]
        )
    );
    assert_eq!(bare.len(), 3);
    assert_eq!(
        refused(CREATED, json!({"userId": 7})),
        Stop::Shape("userId")
    );
    assert_eq!(
        refused(CREATED, json!({"userId": "usr_1", "primaryEmail": 5})),
        Stop::Poison("value")
    );
    assert_eq!(
        refused(
            CREATED,
            json!({"userId": "usr_1", "displayName": {"en": "x"}})
        ),
        Stop::ObjectBind("displayName")
    );
}

#[test]
fn plans_the_stream_handlers() {
    assert_eq!(
        planned(
            PROFILE_UPDATED,
            json!({"displayName": "B", "givenName": 1, "familyName": true})
        ),
        [written(
            PROFILE_SQL,
            vec![s("usr_1"), s("B"), s("1"), s("true"), s(AT)]
        )]
    );
    assert_eq!(
        planned(
            CONTACT_METHOD_ADDED,
            json!({"contactMethodId": "cm_2", "contactMethodType": "phone", "value": "555"})
        ),
        [Step::Contacts {
            user_id: "usr_1".into(),
            recorded_at: AT.into(),
            change: Contact::Add(object(
                json!({"contactMethodId": "cm_2", "type": "phone", "value": "555", "verifiedAt": null})
            )),
        }]
    );
    assert_eq!(
        planned(CONTACT_METHOD_ADDED, json!({})),
        [Step::Contacts {
            user_id: "usr_1".into(),
            recorded_at: AT.into(),
            change: Contact::Add(object(json!({"verifiedAt": null}))),
        }]
    );
    assert_eq!(
        planned(CONTACT_METHOD_VERIFIED, json!({"contactMethodId": "cm_2"})),
        [Step::Contacts {
            user_id: "usr_1".into(),
            recorded_at: AT.into(),
            change: Contact::Verify {
                id: "cm_2".into(),
                verified_at: None
            },
        }]
    );
    assert_eq!(
        refused(CONTACT_METHOD_VERIFIED, json!({"verifiedAt": AT})),
        Stop::Shape("contactMethodId")
    );
    assert_eq!(
        planned(AUTH_METHOD_DISABLED, json!({"authMethod": 4})),
        [Step::Sorted {
            list: List::AuthMethods,
            user_id: "usr_1".into(),
            recorded_at: AT.into(),
            change: Sorted::Remove(None),
        }]
    );
    assert_eq!(
        refused(AUTH_METHOD_ENABLED, json!({})),
        Stop::Shape("authMethod")
    );
    assert_eq!(
        planned(PASSKEY_REGISTERED, json!({"credentialId": "Cred-1"})),
        [Step::Sorted {
            list: List::Passkeys,
            user_id: "usr_1".into(),
            recorded_at: AT.into(),
            change: Sorted::Add("Cred-1".into()),
        }]
    );
    assert_eq!(
        planned(PASSWORD_CREDENTIAL_ATTACHED, json!({})),
        [written(PASSWORD_SQL, vec![s("usr_1"), None, s(AT)])]
    );
    assert_eq!(
        planned(SUSPENDED, json!({})),
        [written(SUSPENDED_SQL, vec![s("usr_1"), s(AT)])]
    );
    assert_eq!(
        planned(REACTIVATED, json!({"x": 1})),
        [written(REACTIVATED_SQL, vec![s("usr_1"), s(AT)])]
    );
    let mut outside = fact(SUSPENDED, json!({}));
    outside.stream = "identity.users-usr_1".into();
    assert_eq!(plan(&outside), Err(Stop::Poison("streamId")));
    assert_eq!(plan(&fact(SUSPENDED, json!([]))), Err(Stop::Data));
    assert_eq!(plan(&fact("identity.user.viewed", json!([]))), Ok(None));
}

#[test]
fn plans_and_sorts_social_links() {
    let link = json!({"providerName": "google", "providerSubject": "Sub-1", "email": " A@X.co", "linkedAt": AT, "extra": 1.50});
    assert_eq!(
        planned(SOCIAL_LOGIN_LINKED, link.clone()),
        [Step::Link {
            user_id: "usr_1".into(),
            recorded_at: AT.into(),
            link: object(link.clone()),
            provider_name: "google".into(),
            provider_subject: "Sub-1".into(),
            email: "a@x.co".into(),
            linked_at: s(AT),
        }]
    );
    assert_eq!(
        refused(
            SOCIAL_LOGIN_LINKED,
            json!({"providerName": "google", "providerSubject": "s"})
        ),
        Stop::Poison("email")
    );
    assert_eq!(
        refused(
            SOCIAL_LOGIN_LINKED,
            json!({"providerName": "google", "providerSubject": 1, "email": "a"})
        ),
        Stop::Shape("providerSubject")
    );
    let stored = json!([
        {"providerName": "google", "providerSubject": "B", "email": "b"},
        {"providerName": "google", "providerSubject": "Sub-1", "email": "old"},
        {"providerName": "facebook", "providerSubject": "z", "email": "z"},
        {"providerName": "google", "providerSubject": "a", "email": "a"},
    ]);
    let links = links_after(
        Some(&stored),
        &object(link.clone()),
        "google",
        "Sub-1",
        &collate,
    )
    .unwrap();
    let keys: Vec<String> = links
        .iter()
        .map(|l| {
            format!(
                "{}:{}",
                l["providerName"].as_str().unwrap(),
                l["providerSubject"].as_str().unwrap()
            )
        })
        .collect();
    assert_eq!(keys, ["facebook:z", "google:a", "google:B", "google:Sub-1"]);
    assert_eq!(links[3], link);
    assert_eq!(
        js::stringify(&links[3]).matches(r#""extra":1.5"#).count(),
        1
    );
    for stored in [
        json!([null]),
        json!([{"providerName": "google"}]),
        json!("x"),
    ] {
        assert_eq!(
            links_after(
                Some(&stored),
                &object(link.clone()),
                "google",
                "Sub-1",
                &collate
            ),
            Err(Stop::Stored("social_login_links"))
        );
    }
}

#[test]
fn signals_a_conflict_without_the_subject() {
    assert_eq!(
        link_key("google", " Sub-1\u{feff}"),
        "8644dff58cc0e0b766100802b89ef56caaec89cca497b7a4a1d37a9877132fd6"
    );
    let owners: Vec<String> = ["usr_b", "usr_a", "usr_b"].map(String::from).into();
    let signal = conflict_signal("google", "Sub-1", &owners, "usr_c");
    assert_eq!(
        signal,
        json!({
            "providerName": "google",
            "linkKey": "8644dff58cc0e0b766100802b89ef56caaec89cca497b7a4a1d37a9877132fd6",
            "userIds": ["usr_a", "usr_b", "usr_c"],
        })
    );
    assert!(!signal.to_string().contains("Sub-1"));
    let many: Vec<String> = (0..12).map(|i| format!("usr_{i:02}")).collect();
    assert_eq!(
        conflict_signal("google", "s", &many, "usr_00")["userIds"]
            .as_array()
            .unwrap()
            .len(),
        SIGNAL_USER_ID_LIMIT
    );
}
