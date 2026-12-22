use super::*;
use serde_json::{Value, json};

const AT: &str = "2026-12-01T00:00:00.123Z";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:channels.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Channels' worker graph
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
    assert_eq!(s["handlerKind"], json!("reaction"));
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
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Channels declares a replay-only reaction that owns no table, with no
/// revision of its own, and registers the erasure's handlers.
#[test]
fn the_context_declares_the_reaction_and_its_reset() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["handlerKind"], json!("reaction"));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sideEffectOnly"], json!(true));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let reactions: Vec<&Value> = context["eventReactions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["reactionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(reactions.len(), 1);
    assert!(reactions[0].get("subscriptionName").is_none());
    assert_eq!(reactions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(reactions[0]["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(reactions[0]["filterToEventTypes"], json!(true));
    assert!(reactions[0].get("streamPrefixes").is_none());
    let index = include_str!("../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"identity.channel-seller-market-evidence-erasure\": () => buildSellerMarketEvidenceErasureReactions(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's handler, and the functions it calls in the order this port
/// runs their statements.
#[test]
fn the_statements_are_the_incumbent_text() {
    let handler = include_str!("../../seller-market-evidence-erasure.ts");
    assert_eq!(handler.matches("async (event)").count(), 1);
    assert_eq!(
        handler
            .matches("      await eraseAccountSellerMarketEvidence(\n        db,\n        extractIdFromStreamId(event.streamId, \"identity.account-\"),\n        new Date(event.timing.recordedAt),\n      );\n")
            .count(),
        1
    );
    let evidence = include_str!("../../../read-model/seller-market-evidence.ts");
    let erase = format!(
        "export async function eraseAccountSellerMarketEvidence(db: PgQueryable, accountId: string, now: Date): Promise<void> {{
  await closeTcgplayerSellerAccount(db, accountId, now);
  await db.query(\"{REQUESTS_SQL}\", [accountId]);
  await db.query(\"{SUBJECTS_SQL}\", [accountId]);
  await deleteTcgplayerSellerBindings(db, {{ accountId }});
}}
"
    );
    assert_eq!(evidence.matches(&erase).count(), 1);
    let binding = include_str!("../../../../tcgplayer-orders/read-model/seller-binding.ts");
    for pinned in [
        format!(
            "  await db.query(\n    \"{ACCOUNT_SQL}\",\n    [accountId],\n  );\n  const [row] = (\n    await db.query<{{ closed: boolean }}>(\n      \"{LOCK_SQL}\",\n      [accountId],\n    )\n  ).rows;\n  if (!row) throw new Error(\"tcgplayer-seller-account-missing\");\n"
        ),
        format!(
            "  await lockTcgplayerSellerAccount(db, accountId);\n  await db.query(\n    \"{CLOSE_SQL}\",\n    [accountId, now],\n  );\n}}\n"
        ),
        format!(
            "  const params = [scope.accountId, scope.connectionId ?? null];\n  await db.query(\n    `{SCANS_SQL}`,\n    params,\n  );\n  const deleted = await db.query(\n    \"{BINDINGS_SQL}\",\n    params,\n  );\n"
        ),
    ] {
        assert_eq!(binding.matches(&pinned).count(), 1, "{pinned}");
    }
}

#[test]
fn a_closure_runs_every_statement_for_the_streams_account() {
    // The payload's own account is not read, and neither is `occurredAt`.
    let planned = plan(&fact(
        CLOSED,
        "identity.account-acc_1",
        json!({ "accountId": "acc_other" }),
    ))
    .unwrap()
    .unwrap();
    let account = || Some("acc_1".to_owned());
    let expected: Vec<(&str, Vec<Option<String>>)> = vec![
        (ACCOUNT_SQL, vec![account()]),
        (LOCK_SQL, vec![account()]),
        (CLOSE_SQL, vec![account(), Some(AT.to_owned())]),
        (REQUESTS_SQL, vec![account()]),
        (SUBJECTS_SQL, vec![account()]),
        (SCANS_SQL, vec![account(), None]),
        (BINDINGS_SQL, vec![account(), None]),
    ];
    assert_eq!(
        planned
            .into_iter()
            .map(|s| (s.sql, s.values))
            .collect::<Vec<_>>(),
        expected
    );
}

#[test]
fn another_stream_throws_and_a_non_object_payload_stalls() {
    for stream in ["identity.user-usr_1", "account-acc_1", ""] {
        assert_eq!(plan(&fact(CLOSED, stream, json!({}))), Err(Stop::Poison));
    }
    for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
        assert_eq!(
            plan(&fact(CLOSED, "identity.user-usr_1", payload)),
            Err(Stop::Data)
        );
    }
}

#[test]
fn other_types_pass_by() {
    for kind in ["identity.account.suspended", "identity.account.reactivated"] {
        assert_eq!(
            plan(&fact(kind, "identity.account-acc_1", json!(1))),
            Ok(None)
        );
    }
}
