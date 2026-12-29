use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    fact_on("identity.user-usr_1", kind, payload)
}

fn fact_on(stream: &str, kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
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

fn stop(kind: &str, payload: Value) -> Stop {
    match plan(&fact(kind, payload)) {
        Err(stop) => stop,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn writes(steps: Vec<Step>) -> Vec<Statement> {
    steps
        .into_iter()
        .map(|step| match step {
            Step::Write(statement) => statement,
            other => panic!("{other:?}"),
        })
        .collect()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(REPLAY.lease, format!("projection-group:auth.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Auth's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value =
        serde_json::from_str(include_str!("../../../../tests/worker-graph.contract.json")).unwrap();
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    let mut types = EVENT_TYPES;
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Auth declares a replay-only group over the three tables, with no
/// revision of its own, and registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../context.json")).unwrap();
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert!(subscriptions[0].get("subscriptionName").is_none());
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../index.ts");
    assert_eq!(
        index
            .matches("\"identity.auth-identity-user-projection\": () => buildAuthIdentityUserProjectionHandlers(services.db),")
            .count(),
        1
    );
}

/// The incumbent's handlers still make the helper calls whose rendering
/// the statements above were taken from.
#[test]
fn the_incumbent_makes_the_rendered_helper_calls() {
    let source = include_str!("../../identity-projection.ts");
    let start = source
        .find("export function buildAuthIdentityUserProjectionHandlers")
        .unwrap();
    let end = source
        .find("export function buildAuthIdentityMembershipProjectionHandlers")
        .unwrap();
    let handlers = &source[start..end];
    for (call, count) in [
        ("await upsertRow(db, {", 1),
        ("await updateRow(db, {", 2),
        ("await appendJsonbArrayElement(db, {", 3),
        ("await patchJsonbArrayElement(db, {", 1),
        ("await replaceJsonbArrayElement(db, {", 1),
        ("await transitionStatus(db, {", 2),
        ("await syncContactMethodLookups(", 3),
        ("unique: true,", 2),
        ("orderBy: [{ kind: \"text\" }],", 2),
        ("returning: [\"contact_methods\"],", 2),
        ("reportSocialLoginLinkConflict(", 1),
    ] {
        assert_eq!(handlers.matches(call).count(), count, "{call}");
    }
    for sql in [LINK_VIEW_SQL, LINK_OWNER_SQL] {
        assert!(source.contains(sql), "{sql}");
    }
    // The incumbent renders one tuple of parameters for each row.
    for sql in [EMAIL_SQL, PHONE_SQL] {
        let (insert, conflict) = sql.split_once("($1, $2, $3, $4, $5)").unwrap();
        for text in [insert, conflict] {
            assert!(source.contains(text), "{text}");
        }
    }
    let sync = source
        .split_once("async function syncUserEmailLookups(")
        .and_then(|(_, rest)| rest.split_once("async function syncContactMethodLookups("))
        .unwrap()
        .0;
    assert_eq!(sync.matches("db.query(").count(), 2);
    assert_eq!(
        source
            .matches("SOCIAL_LOGIN_LINK_CONFLICT_USER_ID_LIMIT = 10;")
            .count(),
        1
    );
    let helpers =
        include_str!("../../../../../../infrastructure/event-core-postgres/projection-helpers.ts");
    for text in [
        "`${column} || jsonb_build_array($1::jsonb)`",
        "SELECT $${elementParameter}::jsonb AS value, 2147483647 AS ordinal",
        "WHEN ${match} THEN candidate.value || $${patchParameter}::jsonb",
        "return `projected.value #>> '{}' ${direction}`;",
        "(SELECT COALESCE(jsonb_agg(projected.value ORDER BY ${order}), '[]'::jsonb) FROM (${selectSql}) AS projected(value, ordinal))",
    ] {
        assert!(helpers.contains(text), "{text}");
    }
}

#[test]
fn created_upserts_the_user_and_syncs_the_primary_email() {
    let steps = writes(planned(
        CREATED,
        json!({"userId": "usr_1", "displayName": "D", "givenName": "G", "familyName": 7, "primaryEmail": " Ann@X.io "}),
    ));
    let methods = r#"[{"contactMethodId":"usr_1-primary-email","type":"email","value":" Ann@X.io ","verifiedAt":null}]"#;
    assert_eq!(
        steps,
        vec![
            Statement::new(
                CREATED_SQL,
                vec![
                    s("usr_1"),
                    s("D"),
                    s("G"),
                    s("7"),
                    s(" Ann@X.io "),
                    s("active"),
                    s(methods),
                    s("[]"),
                    None,
                    s("[]"),
                    s("[]"),
                    s(AT),
                ],
            ),
            Statement::new(
                EMAIL_SQL,
                vec![
                    s("ann@x.io"),
                    s("usr_1"),
                    s("usr_1-primary-email"),
                    s("false"),
                    s(AT)
                ],
            ),
        ]
    );
}

#[test]
fn created_prefers_the_primary_contact_method_and_skips_a_falsy_email() {
    let steps = writes(planned(
        CREATED,
        json!({"userId": "usr_1", "displayName": "D", "givenName": "G", "familyName": "F", "primaryEmail": "a@x.io",
               "primaryContactMethod": {"contactMethodId": "c1", "type": "phone", "value": "555.123.4567"}}),
    ));
    assert_eq!(
        steps[0].values[6],
        s(r#"[{"contactMethodId":"c1","type":"phone","value":"555.123.4567"}]"#)
    );
    // No verifiedAt member: `undefined !== null`.
    assert_eq!(
        steps[1],
        Statement::new(
            PHONE_SQL,
            vec![s("+15551234567"), s("usr_1"), s("c1"), s("true"), s(AT)]
        )
    );
    let steps = writes(planned(
        CREATED,
        json!({"userId": "usr_1", "displayName": "D", "givenName": "G", "familyName": "F", "primaryEmail": ""}),
    ));
    assert_eq!(steps[0].values[4], s(""));
    assert_eq!(steps[0].values[6], s("[]"));
    assert_eq!(steps.len(), 1);
}

#[test]
fn lookups_keep_the_last_method_for_a_value_in_its_order() {
    let methods = vec![
        json!({"contactMethodId": "c1", "type": "email", "value": "A@x.io", "verifiedAt": null}),
        json!("a string has no type"),
        json!([1]),
        json!({"contactMethodId": "c2", "type": "email", "value": "b@x.io", "verifiedAt": null}),
        json!({"contactMethodId": "c3", "type": "email", "value": " a@X.IO", "verifiedAt": "2026-01-01"}),
        json!({"contactMethodId": "c4", "type": "Email", "value": 5}),
    ];
    let out = lookup_writes("u", &methods, AT).unwrap();
    let keys: Vec<(Option<String>, Option<String>, Option<String>)> = out
        .iter()
        .filter(|st| st.sql == EMAIL_SQL)
        .map(|st| {
            (
                st.values[0].clone(),
                st.values[2].clone(),
                st.values[3].clone(),
            )
        })
        .collect();
    assert_eq!(
        keys,
        vec![
            (s("b@x.io"), s("c2"), s("false")),
            (s("a@x.io"), s("c3"), s("true"))
        ]
    );
    assert_eq!(out.len(), 2);
}

#[test]
fn lookups_throw_before_any_refused_bind() {
    let null = vec![
        json!({"type": "email", "value": "a@x.io", "contactMethodId": {"x": 1}}),
        Value::Null,
    ];
    assert_eq!(
        lookup_writes("u", &null, AT),
        Err(Stop::Poison("contactMethods"))
    );
    let number = vec![
        json!({"type": "email", "value": "a@x.io", "contactMethodId": [1]}),
        json!({"type": "phone", "value": 5551234567_u64}),
    ];
    assert_eq!(lookup_writes("u", &number, AT), Err(Stop::Poison("value")));
    let refused = vec![json!({"type": "email", "value": "a@x.io", "contactMethodId": [1]})];
    assert_eq!(
        lookup_writes("u", &refused, AT),
        Err(Stop::ArrayBind("contactMethodId"))
    );
    let numbered = vec![json!({"type": "email", "value": "a@x.io", "contactMethodId": 12})];
    assert_eq!(
        lookup_writes("u", &numbered, AT).unwrap()[0].values[2],
        s("12")
    );
}

#[test]
fn contact_methods_are_appended_and_patched_in_the_database() {
    let steps = planned(
        CONTACT_METHOD_ADDED,
        json!({"contactMethodId": "c9", "contactMethodType": "phone"}),
    );
    assert_eq!(
        steps,
        vec![Step::Contacts {
            update: Statement::new(
                CONTACT_ADDED_SQL,
                vec![
                    s(r#"{"contactMethodId":"c9","type":"phone","verifiedAt":null}"#),
                    s(AT),
                    s("usr_1")
                ],
            ),
            user_id: "usr_1".into(),
            recorded_at: AT.into(),
        }]
    );
    let steps = planned(CONTACT_METHOD_VERIFIED, json!({"contactMethodId": "c9"}));
    assert_eq!(
        steps,
        vec![Step::Contacts {
            update: Statement::new(
                CONTACT_VERIFIED_SQL,
                vec![s("c9"), s("{}"), s(AT), s("usr_1")]
            ),
            user_id: "usr_1".into(),
            recorded_at: AT.into(),
        }]
    );
    let steps = planned(
        CONTACT_METHOD_VERIFIED,
        json!({"contactMethodId": 3, "verifiedAt": "2026-02-02"}),
    );
    let Step::Contacts { update, .. } = &steps[0] else {
        panic!()
    };
    assert_eq!(
        update.values[..2],
        [s("3"), s(r#"{"verifiedAt":"2026-02-02"}"#)]
    );
}

#[test]
fn credentials_and_statuses_bind_as_the_helpers_do() {
    assert_eq!(
        writes(planned(
            AUTH_METHOD_ENABLED,
            json!({"authMethod": "passkey"})
        )),
        vec![Statement::new(
            AUTH_METHOD_SQL,
            vec![s("\"passkey\""), s(AT), s("usr_1")]
        )]
    );
    // JSON.stringify(undefined) binds SQL NULL, which appends a JSON null.
    assert_eq!(
        writes(planned(PASSKEY_REGISTERED, json!({}))),
        vec![Statement::new(PASSKEY_SQL, vec![None, s(AT), s("usr_1")])]
    );
    assert_eq!(
        writes(planned(
            PASSWORD_CREDENTIAL_ATTACHED,
            json!({"credentialId": true})
        )),
        vec![Statement::new(
            PASSWORD_SQL,
            vec![s("true"), s(AT), s("usr_1")]
        )]
    );
    assert_eq!(
        writes(planned(
            PROFILE_UPDATED,
            json!({"displayName": "D", "givenName": null})
        )),
        vec![Statement::new(
            PROFILE_SQL,
            vec![s("D"), None, None, s(AT), s("usr_1")]
        )]
    );
    assert_eq!(
        writes(planned(SUSPENDED, json!({}))),
        vec![Statement::new(
            STATUS_SQL,
            vec![s("suspended"), s(AT), s("usr_1")]
        )]
    );
    assert_eq!(
        writes(planned(REACTIVATED, json!({}))),
        vec![Statement::new(
            STATUS_SQL,
            vec![s("active"), s(AT), s("usr_1")]
        )]
    );
}

#[test]
fn a_social_login_replaces_the_link_and_upserts_the_view() {
    let data = json!({"providerName": "google", "providerSubject": "s1", "email": " E@x.io", "linkedAt": "2026-03-03"});
    let steps = planned(SOCIAL_LOGIN_LINKED, data.clone());
    assert_eq!(
        steps,
        vec![
            Step::Write(Statement::new(
                LINKS_SQL,
                vec![
                    s("google"),
                    s("s1"),
                    Some(js::stringify(&data)),
                    s(AT),
                    s("usr_1")
                ],
            )),
            Step::Link {
                view: Statement::new(
                    LINK_VIEW_SQL,
                    vec![
                        s("google"),
                        s("s1"),
                        s("usr_1"),
                        s("e@x.io"),
                        s("2026-03-03"),
                        s(AT)
                    ],
                ),
                user_id: "usr_1".into(),
                provider_name: "google".into(),
                provider_subject: "s1".into(),
            },
        ]
    );
    // The email's throw comes before the shape this port refuses.
    assert_eq!(
        stop(
            SOCIAL_LOGIN_LINKED,
            json!({"providerName": 1, "providerSubject": "s1", "email": 2})
        ),
        Stop::Poison("email")
    );
    assert_eq!(
        stop(
            SOCIAL_LOGIN_LINKED,
            json!({"providerName": 1, "providerSubject": "s1", "email": "e"})
        ),
        Stop::Shape("providerName")
    );
}

#[test]
fn the_conflict_signal_matches_the_incumbent() {
    // Printed by the incumbent's reportSocialLoginLinkConflict for this link.
    assert_eq!(
        conflict_signal("google", "s1", &[], "u1"),
        json!({
            "providerName": "google",
            "linkKey": "1565d6648e1f3fcf91a84bf7f85967870d82939db76e47dad8bb19ac02a57131",
            "userIds": ["u1"],
        })
    );
    let owners: Vec<String> = (0..12).rev().map(|i| format!("u{i}")).collect();
    let signal = conflict_signal("google", " s1\u{feff}", &owners, "u3");
    assert_eq!(signal["linkKey"], json!(link_key("google", "s1")));
    assert_eq!(
        signal["userIds"],
        json!(["u0", "u1", "u10", "u11", "u2", "u3", "u4", "u5", "u6", "u7"])
    );
}

#[test]
fn throws_stalls_and_other_types() {
    assert_eq!(
        plan(&fact_on("identity.users-usr_1", SUSPENDED, json!({}))),
        Err(Stop::Poison("streamId"))
    );
    assert_eq!(plan(&fact(CREATED, json!([1]))), Err(Stop::Data));
    assert_eq!(
        plan(&fact("identity.user.auth-method-disabled", json!({}))),
        Ok(None)
    );
    assert_eq!(stop(CREATED, json!({"userId": 5})), Stop::Shape("userId"));
    assert_eq!(
        stop(CREATED, json!({"userId": "u", "displayName": {"a": 1}})),
        Stop::ObjectBind("displayName")
    );
    // The lookup's throw comes before the upsert's refused bind.
    assert_eq!(
        stop(
            CREATED,
            json!({"userId": "u", "displayName": [1], "primaryEmail": 9})
        ),
        Stop::Poison("value")
    );
    assert_eq!(
        stop(PROFILE_UPDATED, json!({"displayName": [1]})),
        Stop::ArrayBind("displayName")
    );
}

#[test]
fn phone_numbers_normalize_as_the_incumbent_does() {
    for (input, expected) in [
        ("", ""),
        ("   ", ""),
        ("(555) 123-4567", "+15551234567"),
        ("1 555 123 4567", "+15551234567"),
        ("+44 20 7946 0958", "+442079460958"),
        ("12345", "+12345"),
        ("abc", "abc"),
        ("\u{feff} 555.123.4567\u{a0}", "+15551234567"),
    ] {
        assert_eq!(normalize_phone(input), expected, "{input:?}");
    }
    assert_eq!(normalize_email("\u{2028} MiXeD@X.IO "), "mixed@x.io");
}
