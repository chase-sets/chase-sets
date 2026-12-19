use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-19T01:02:03.456Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "public-presence.waitlist-signup-sig_1".into(),
        version: 2,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn signup(over: Value) -> Value {
    let mut data = json!({
        "signupId": "sig_1",
        "email": "a@example.test",
        "role": "sell",
        "interests": ["singles", "graded"],
        "emailConsentAcceptedAt": "2026-12-01T10:00:00Z",
        "marketingConsentAcceptedAt": null,
        "source": {
            "pagePath": "/",
            "referrer": null,
            "utmSource": "news",
            "utmMedium": null,
            "utmCampaign": null,
            "utmContent": null,
            "utmTerm": null
        },
        "recordedAt": "2026-12-01T10:00:01Z",
    });
    for (k, v) in over.as_object().unwrap() {
        data[k] = v.clone();
    }
    data
}

fn values(kind: &str, data: Value) -> Vec<Option<String>> {
    plan(&fact(kind, data), NOW).unwrap().unwrap().values
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:public-presence:v1")
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:public-presence.{PROJECTION}")
    );
}

/// The replay is the incumbent manifest subscription as Public Presence's
/// worker graph declares it, so a change there fails here.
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
    let mut types = EVENT_TYPES;
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Public Presence declares a replay-only group over the one table, with no
/// revision of its own, and builds the subscription from its manifest with
/// the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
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
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(subscriptions[0]["streamPrefixes"], json!(STREAM_PREFIXES));
    let index = include_str!("../../../../../index.ts");
    assert!(index.contains(
        r#""public-presence.public-presence-waitlist-projection": () => buildWaitlistProjectionHandlers(services.db),"#
    ));
}

/// The statements and their binds are the incumbent's text.
#[test]
fn the_statements_and_binds_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        UPSERT_SQL,
        COHORT_QUALITY_SQL,
        ADMISSION_SQL,
        REFERRAL_CODE_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches(".query(").count(), 4);
    for pinned in [
        "  const cohortQuality = data.cohortQuality ?? { games: [], hasStoreLink: false, storeUrl: null, inventorySize: null };",
        "      data.signupId,\n      data.email,\n      data.role,\n      JSON.stringify(data.interests),\n      data.emailConsentAcceptedAt,\n      data.marketingConsentAcceptedAt ?? null,\n      data.referredBySignupId ?? null,\n      data.source.pagePath,\n      data.source.referrer,\n      data.source.utmSource,\n      data.source.utmMedium,\n      data.source.utmCampaign,\n      data.source.utmContent,\n      data.source.utmTerm,\n      JSON.stringify(cohortQuality.games),\n      cohortQuality.hasStoreLink,\n      cohortQuality.storeUrl,\n      cohortQuality.inventorySize,\n      timestamp,\n    ],",
        "      data.signupId,\n      JSON.stringify(data.cohortQuality.games),\n      data.cohortQuality.hasStoreLink,\n      data.cohortQuality.storeUrl,\n      data.cohortQuality.inventorySize,\n      data.providedAt,\n    ],",
        "    [data.signupId, data.waveNumber, data.invitationId, data.admittedAt],",
        "    [data.signupId, data.publicReferralCode, data.issuedAt],",
        "      await upsertWaitlistSignup(db, data, data.recordedAt ?? new Date().toISOString());",
        "      await upsertWaitlistSignup(db, data, data.updatedAt ?? new Date().toISOString());",
        "      await applyCohortQuality(db, event.data);",
        "      await applyAdmission(db, event.data);",
        "      await applyPublicReferralCode(db, event.data);",
    ] {
        assert!(incumbent.contains(pinned), "{pinned}");
    }
}

#[test]
fn a_signup_upserts_every_column_with_the_default_cohort_quality() {
    assert_eq!(
        values(RECORDED, signup(json!({}))),
        vec![
            s("sig_1"),
            s("a@example.test"),
            s("sell"),
            s(r#"["singles","graded"]"#),
            s("2026-12-01T10:00:00Z"),
            None,
            None,
            s("/"),
            None,
            s("news"),
            None,
            None,
            None,
            None,
            s("[]"),
            s("false"),
            None,
            None,
            s("2026-12-01T10:00:01Z"),
        ]
    );
    let quality = json!({"games": ["pokemon"], "hasStoreLink": true, "storeUrl": "https://shop.example", "inventorySize": "100-500"});
    let v = values(
        UPDATED,
        signup(
            json!({"cohortQuality": quality, "referredBySignupId": "sig_0", "updatedAt": "2026-12-02T00:00:00Z"}),
        ),
    );
    assert_eq!(v[6], s("sig_0"));
    assert_eq!(
        &v[14..],
        &[
            s(r#"["pokemon"]"#),
            s("true"),
            s("https://shop.example"),
            s("100-500"),
            s("2026-12-02T00:00:00Z")
        ]
    );
    // An update takes its own time, not the recorded time it may also carry.
    assert_eq!(values(UPDATED, signup(json!({})))[18], s(NOW));
}

#[test]
fn a_signup_without_its_own_time_records_now() {
    let mut data = signup(json!({}));
    data.as_object_mut().unwrap().remove("recordedAt");
    assert_eq!(values(RECORDED, data)[18], s(NOW));
    assert_eq!(
        values(RECORDED, signup(json!({"recordedAt": null})))[18],
        s(NOW)
    );
}

#[test]
fn cohort_quality_admission_and_referral_codes_bind_their_members() {
    let quality =
        json!({"games": [], "hasStoreLink": false, "storeUrl": null, "inventorySize": 250});
    assert_eq!(
        values(
            COHORT_QUALITY,
            json!({"signupId": "sig_1", "cohortQuality": quality, "providedAt": AT})
        ),
        vec![s("sig_1"), s("[]"), s("false"), None, s("250"), s(AT)]
    );
    assert_eq!(
        values(
            ADMITTED,
            json!({"signupId": "sig_1", "email": "a@example.test", "waveNumber": 2, "invitationId": "inv_1", "admittedAt": AT})
        ),
        vec![s("sig_1"), s("2"), s("inv_1"), s(AT)]
    );
    assert_eq!(
        values(
            CODE_ISSUED,
            json!({"signupId": "sig_1", "publicReferralCode": "ABCD", "issuedAt": AT})
        ),
        vec![s("sig_1"), s("ABCD"), s(AT)]
    );
}

#[test]
fn binds_follow_node_postgres_and_refusals_follow_the_incumbent() {
    assert_eq!(
        plan(
            &fact("public-presence.waitlist-referral-code.reserved", json!({})),
            NOW
        ),
        Ok(None)
    );
    // A non-object payload never reaches a handler: the group stalls.
    assert_eq!(plan(&fact(RECORDED, json!("x")), NOW), Err(Stop::Data));
    // Reading a member of an absent or null source or cohort quality throws.
    let mut data = signup(json!({}));
    data.as_object_mut().unwrap().remove("source");
    assert_eq!(
        plan(&fact(RECORDED, data), NOW),
        Err(Stop::Poison("source"))
    );
    assert_eq!(
        plan(&fact(UPDATED, signup(json!({"source": null}))), NOW),
        Err(Stop::Poison("source"))
    );
    assert_eq!(
        plan(
            &fact(
                COHORT_QUALITY,
                json!({"signupId": "sig_1", "providedAt": AT})
            ),
            NOW
        ),
        Err(Stop::Poison("cohortQuality"))
    );
    // A primitive source or cohort quality has none of these members.
    let v = values(RECORDED, signup(json!({"source": "x", "cohortQuality": 5})));
    assert!(v[7..18].iter().all(Option::is_none));
    // Absent interests bind SQL NULL; null interests the JSON text null.
    let mut data = signup(json!({}));
    data.as_object_mut().unwrap().remove("interests");
    assert_eq!(values(RECORDED, data)[3], None);
    assert_eq!(
        values(RECORDED, signup(json!({"interests": null})))[3],
        s("null")
    );
    // Numbers and booleans bind as their text; arrays and objects are refused.
    let v = values(
        RECORDED,
        signup(json!({"role": 1e21, "email": true, "signupId": 1.50})),
    );
    assert_eq!(&v[..3], &[s("1.5"), s("true"), s("1e+21")]);
    assert_eq!(
        plan(
            &fact(
                RECORDED,
                signup(json!({"signupId": {"id": 1, "kind": "x"}}))
            ),
            NOW
        ),
        Err(Stop::Bind("signupId"))
    );
    assert_eq!(
        plan(&fact(RECORDED, signup(json!({"role": ["a"]}))), NOW),
        Err(Stop::Bind("role"))
    );
    assert_eq!(
        plan(
            &fact(ADMITTED, json!({"signupId": "sig_1", "waveNumber": [1]})),
            NOW
        ),
        Err(Stop::Bind("waveNumber"))
    );
    assert_eq!(
        plan(&fact(RECORDED, signup(json!({"recordedAt": ["x"]}))), NOW),
        Err(Stop::Bind("recordedAt"))
    );
}
