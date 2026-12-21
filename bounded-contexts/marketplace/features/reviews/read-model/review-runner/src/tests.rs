use super::*;
use serde_json::json;

/// The incumbent handler files, pinned whole so a change to any bind or branch
/// fails here until it is mirrored.
const PROJECTION_PIN: (usize, u64) = (14508, 0xb98d_b976_348a_438a);
const SCORING_PIN: (usize, u64) = (3960, 0x695e_4678_5d46_b503);

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_incumbent_is_pinned_whole() {
    for (file, pin) in [
        (include_str!("../../projection.ts"), PROJECTION_PIN),
        (include_str!("../../scoring-projection.ts"), SCORING_PIN),
    ] {
        let text = file.replace("\r\n", "\n");
        assert_eq!(
            (text.len(), fnv(&text)),
            pin,
            "a review handler changed: revisit the port"
        );
    }
}

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.review-rv_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Plan {
    match plan(&fact(kind, payload)) {
        Ok(Some(plan)) => plan,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Bind {
    Some(text.to_owned())
}

fn submission() -> Value {
    json!({
        "reviewId": "rv_1", "orderId": "ord_1", "authorAccountId": "acc_b", "subjectAccountId": "acc_s",
        "authorRole": "buyer", "rating": 5, "feedback": "Good", "submittedAt": AT
    })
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

/// Marketplace declares a truncating group over its three pages at revision 2.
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
    assert_eq!(groups[0]["projectionRevision"], json!(REPLAY.revision));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
}

/// The statements are the incumbent's text, so an edit there fails here.
#[test]
fn the_statements_are_the_incumbents() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    let scoring = include_str!("../../scoring-projection.ts").replace("\r\n", "\n");
    for (file, statements) in [
        (
            &projection,
            vec![
                SUMMARY_SQL,
                sql::SUBMITTED_SQL,
                sql::UPDATED_SQL,
                sql::WITHDRAWN_SQL,
                sql::REDACTED_SQL,
                sql::REPLIED_SQL,
                sql::REPLY_WITHDRAWN_SQL,
                sql::REVEALED_SQL,
            ],
        ),
        (&scoring, vec![sql::SCORING_SQL, sql::SCORED_REVIEWS_SQL]),
    ] {
        assert_eq!(file.matches("db.query").count(), statements.len());
        for sql in statements {
            assert_eq!(file.matches(&format!("`{sql}`,")).count(), 1, "{sql}");
        }
    }
}

#[test]
fn a_submission_binds_its_row_scoring_and_position() {
    let row = |feedback, window| {
        vec![
            s("rv_1"),
            s("ord_1"),
            s("acc_b"),
            s("acc_s"),
            s("buyer"),
            s("5"),
            feedback,
            s(AT),
            window,
            s("included"),
            s("normal-completion"),
            s("resolution-aware-v1"),
            s("[]"),
            None,
            s("9"),
        ]
    };
    let plan = planned(SUBMITTED, submission());
    assert_eq!(plan.first.sql, sql::SUBMITTED_SQL);
    assert_eq!(plan.first.values, row(s("Good"), None));
    assert_eq!(
        plan.then,
        Then::Refresh {
            subject: s("acc_s"),
            at: s(AT)
        }
    );
    let mut hidden = submission();
    hidden["feedback"] = json!(null);
    hidden["reviewWindowExpiresAt"] = json!("2026-12-20");
    assert_eq!(
        planned(SUBMITTED, hidden).first.values,
        row(None, s("2026-12-20"))
    );
    let mut unknown = submission();
    unknown["scoringPolicyVersion"] = json!("v0");
    assert_eq!(
        planned(SUBMITTED, unknown).first.values[9..14],
        [
            s("context-only"),
            s("responsibility-unrecognized"),
            s("unrecognized"),
            s("[]"),
            s("policy-version-unrecognized"),
        ]
    );
}

#[test]
fn the_other_review_facts_bind_in_placeholder_order() {
    let returned = || Then::RefreshReturned { at: s(AT) };
    for (kind, payload, sql, values, then) in [
        (
            UPDATED,
            json!({ "reviewId": "r", "rating": 2, "feedback": null, "updatedAt": AT }),
            sql::UPDATED_SQL,
            vec![s("r"), s("2"), None, s(AT), s("9")],
            returned(),
        ),
        (
            WITHDRAWN,
            json!({ "reviewId": "r", "withdrawnAt": AT, "actorType": null }),
            sql::WITHDRAWN_SQL,
            vec![s("r"), s(AT), s("author"), None, None, s("9")],
            returned(),
        ),
        (
            WITHDRAWN,
            json!({ "reviewId": "r", "withdrawnAt": AT, "actorType": "operator", "operatorUserId": "u", "reason": "x" }),
            sql::WITHDRAWN_SQL,
            vec![s("r"), s(AT), s("operator"), s("u"), s("x"), s("9")],
            returned(),
        ),
        (
            REDACTED,
            json!({ "reviewId": "r", "redactedAt": AT, "operatorUserId": "u", "reason": "x" }),
            sql::REDACTED_SQL,
            vec![s("r"), s(AT), s("u"), s("x")],
            Then::Nothing,
        ),
        (
            REPLIED,
            json!({ "reviewId": "r", "replyId": "p", "feedback": "f", "submittedAt": AT }),
            sql::REPLIED_SQL,
            vec![s("r"), s("p"), s("f"), s(AT)],
            Then::Nothing,
        ),
        (
            REPLY_WITHDRAWN,
            json!({ "reviewId": "r", "withdrawnAt": AT }),
            sql::REPLY_WITHDRAWN_SQL,
            vec![s("r"), s(AT)],
            Then::Nothing,
        ),
        (
            REVEALED,
            json!({ "reviewId": "r", "revealedAt": AT, "reason": "window-expired" }),
            sql::REVEALED_SQL,
            vec![s("r"), s(AT), s("window-expired"), s("9")],
            returned(),
        ),
    ] {
        assert_eq!(
            planned(kind, payload),
            Plan {
                first: Statement { sql, values },
                then
            },
            "{kind}"
        );
    }
}

#[test]
fn a_scoring_fact_binds_its_stream_version_then_the_position() {
    let plan = planned(
        SCORED,
        json!({
            "orderId": "ord_1", "projectedAt": AT, "factSchemaVersion": 1, "policyVersion": "resolution-aware-v1",
            "sourceFactVersions": [{ "status": "open", "supportRequestId": "sr", "sourceStreamVersion": 2 }],
            "buyerToSeller": { "scoringDisposition": "included", "reasonCode": "normal-completion" },
            // Its own unknown policy's signal applies when the buyer's has none.
            "sellerToBuyer": null
        }),
    );
    let values = |version| {
        vec![
            s("ord_1"),
            s("included"),
            s("normal-completion"),
            s("context-only"),
            s("responsibility-unrecognized"),
            s("resolution-aware-v1"),
            s(r#"[{"supportRequestId":"sr","sourceStreamVersion":2,"status":"open"}]"#),
            s("policy-version-unrecognized"),
            s(version),
            s(AT),
        ]
    };
    assert_eq!(
        plan,
        Plan {
            first: Statement {
                sql: sql::SCORING_SQL,
                values: values("3")
            },
            then: Then::Score {
                reviews: Statement {
                    sql: sql::SCORED_REVIEWS_SQL,
                    values: values("9")
                },
                at: s(AT)
            }
        }
    );
    for refused in [
        json!({}),
        json!({ "orderId": 1, "projectedAt": AT }),
        json!({ "orderId": "o", "projectedAt": null }),
    ] {
        assert_eq!(plan_of(SCORED, refused), Err(Stop::Poison));
    }
}

fn plan_of(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    super::plan(&fact(kind, payload))
}

#[test]
fn an_object_value_or_payload_stalls_before_any_write() {
    for (kind, names) in [
        (
            SUBMITTED,
            &[
                "reviewId",
                "orderId",
                "authorAccountId",
                "subjectAccountId",
                "authorRole",
                "rating",
                "feedback",
                "submittedAt",
                "reviewWindowExpiresAt",
            ][..],
        ),
        (UPDATED, &["reviewId", "rating", "feedback", "updatedAt"]),
        (
            WITHDRAWN,
            &[
                "reviewId",
                "withdrawnAt",
                "actorType",
                "operatorUserId",
                "reason",
            ],
        ),
        (
            REDACTED,
            &["reviewId", "redactedAt", "operatorUserId", "reason"],
        ),
        (REPLIED, &["reviewId", "replyId", "feedback", "submittedAt"]),
        (REPLY_WITHDRAWN, &["reviewId", "withdrawnAt"]),
        (REVEALED, &["reviewId", "revealedAt", "reason"]),
    ] {
        for name in names {
            assert_eq!(
                plan_of(kind, json!({ *name: { "a": 1 } })),
                Err(Stop::Unrendered(name)),
                "{kind} {name}"
            );
        }
    }
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan_of(kind, payload), Err(Stop::Data), "{kind}");
        }
    }
    // The hold group's facts share the stream prefix.
    assert_eq!(
        plan_of("marketplace.review-hold.placed", json!(null)),
        Ok(None)
    );
}
