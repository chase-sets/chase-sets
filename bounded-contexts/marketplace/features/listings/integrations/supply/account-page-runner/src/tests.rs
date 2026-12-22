use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const INCUMBENT: &str = include_str!("../../supply-projection.ts");

fn some(values: &[&str]) -> Vec<Option<String>> {
    values.iter().map(|v| Some((*v).to_owned())).collect()
}

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn identity_of(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    identity(&fact(kind, "identity.account-acc_1", payload))
}

fn market(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    marketplace(&fact(kind, "marketplace.review-rev_1", payload))
}

fn contract() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap()
}

#[test]
fn the_replays_name_the_incumbent_group() {
    for (replay, source, version) in [(IDENTITY, "identity", 1), (MARKETPLACE, "marketplace", 3)] {
        assert!(replay.valid());
        assert_eq!((replay.source, replay.version), (source, version));
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{source}:v{version}")
        );
        assert_eq!(replay.lease, LEASE);
    }
    assert_eq!(LEASE, format!("projection-group:marketplace.{PROJECTION}"));
}

/// Both members are the incumbent subscriptions as Marketplace's worker graph
/// declares them, in the order the group runs them, so a change there fails
/// here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract = contract();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 2);
    for (s, replay, order, types, prefixes) in [
        (
            found[0],
            IDENTITY,
            IDENTITY_ORDER,
            &IDENTITY_EVENT_TYPES[..],
            json!("<undefined>"),
        ),
        (
            found[1],
            MARKETPLACE,
            MARKETPLACE_ORDER,
            &MARKETPLACE_EVENT_TYPES[..],
            json!(MARKETPLACE_STREAM_PREFIXES),
        ),
    ] {
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["order"], json!(order));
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
        assert_eq!(s["streamPrefixes"], prefixes);
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(types));
        // Every subscribed type has a handler, so none is read past unclaimed.
        let handled: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
        assert_eq!(handled, types);
    }
}

/// The incumbent group is replay-only over its two tables at revision 2.
#[test]
fn the_group_declares_a_replay_only_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!([IDENTITY.source, MARKETPLACE.source])
    );
    assert_eq!(groups[0]["projectionRevision"], json!(IDENTITY.revision));
    assert_eq!(MARKETPLACE.revision, IDENTITY.revision);
}

/// Every statement is the incumbent's text with its binds, in its order, so an
/// edit there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let to = INCUMBENT
        .find("export function buildMarketplaceCatalogProjectionHandlers(")
        .unwrap();
    let accounts = &INCUMBENT[..to];
    let mut from = 0;
    for (sql, binds) in [
        (REFRESH, "    [accountId, updatedAt],"),
        (
            BADGE,
            "    [params.accountId, params.badgeKey, params.assigned, params.updatedAt],",
        ),
        (
            ACCOUNT_STATUS,
            "    [accountId, status, event.streamVersion, event.timing.recordedAt],",
        ),
        (
            ACCOUNT_CREATED,
            "        [accountId, displayName, event.streamVersion, event.timing.recordedAt],",
        ),
        (
            PROFILE_UPDATED,
            "        [accountId, displayName, event.timing.recordedAt],",
        ),
        (
            REVIEW_SUBMITTED,
            "        [
          data.reviewId,
          data.orderId,
          data.subjectAccountId,
          data.authorRole,
          data.rating,
          data.submittedAt,
          scoring.scoringDisposition,
          scoring.reasonCode,
          scoring.policyVersion,
          JSON.stringify(scoring.sourceFactVersions),
          scoring.operationalSignal,
        ],",
        ),
        (
            REVIEW_UPDATED,
            "        [data.reviewId, data.rating, data.updatedAt],",
        ),
        (
            REVIEW_WITHDRAWN,
            "        [data.reviewId, data.withdrawnAt],",
        ),
        (REVIEW_REVEALED, "        [data.reviewId, data.revealedAt],"),
        (
            REVIEW_SCORED,
            "        [
          fact.orderId,
          fact.buyerToSeller.scoringDisposition,
          fact.buyerToSeller.reasonCode,
          fact.sellerToBuyer.scoringDisposition,
          fact.sellerToBuyer.reasonCode,
          fact.buyerToSeller.policyVersion,
          JSON.stringify(fact.buyerToSeller.sourceFactVersions),
          fact.buyerToSeller.operationalSignal ?? fact.sellerToBuyer.operationalSignal,
          event.streamVersion,
          fact.projectedAt,
        ],",
        ),
        (
            REVIEW_HELD,
            "            [data.orderId, data.heldDirections, data.lifecycleAt],",
        ),
    ] {
        let text = format!("`{sql}`,\n{binds}\n");
        let at = accounts[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    assert_eq!(accounts.matches("await db.query").count(), 11);
}

/// What follows each statement: the status patches and the refreshes.
#[test]
fn what_follows_a_write_is_the_incumbent_code() {
    for (status, event) in [
        ("suspended", "suspended"),
        ("active", "reactivated"),
        ("closed", "closed"),
    ] {
        assert!(INCUMBENT.contains(&format!(
            "    \"identity.account.{event}\": async (event) => {{
      const accountId = extractIdFromStreamId(event.streamId, \"identity.account-\");
      if (await projectMarketplaceAccountStatus(db, event, \"{status}\")) {{
        await options.onAccountStatusChanged?.(db, event, accountId);
      }}
    }},"
        )));
    }
    for (text, count) in [
        ("  return result.rows.length > 0;", 1),
        (
            "      const subjectAccountId = subjectResult.rows[0]?.subject_account_id;
      if (subjectAccountId) {",
            3,
        ),
        (
            "for (const subjectAccountId of new Set(affected.rows.map((row) => row.subject_account_id))) {",
            2,
        ),
        (
            "      await refreshMarketplaceAccountReputation(db, data.subjectAccountId, data.submittedAt);",
            1,
        ),
        ("await refreshMarketplaceAccountReputation(", 6),
    ] {
        assert_eq!(INCUMBENT.matches(text).count(), count, "{text}");
    }
    // The composition root gives the status callback no key suffix.
    let index = include_str!("../../../../../../index.ts");
    assert!(index.contains(
        "      onAccountStatusChanged: (db, event, accountId) => emitBuyerAccountOfferMatchPatches(db, event, accountId),"
    ));
}

#[test]
fn an_account_is_created_and_renamed() {
    let planned = identity_of(
        "identity.account.created",
        json!({"accountId": "acc_9", "displayName": 7}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.then, Then::Nothing);
    assert_eq!(planned.statement.sql, ACCOUNT_CREATED);
    // The incumbent binds the payload's account and does not check the name.
    assert_eq!(planned.statement.values, some(&["acc_9", "7", "3", AT]));
    let planned = identity_of(
        "identity.account.profile-updated",
        json!({"accountId": "ignored", "displayName": ""}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.statement.sql, PROFILE_UPDATED);
    assert_eq!(planned.statement.values, some(&["acc_1", "", AT]));
    assert_eq!(planned.then, Then::Nothing);
}

#[test]
fn a_status_event_patches_the_buyers_offers_when_it_moves() {
    for (kind, status) in [
        ("identity.account.suspended", "suspended"),
        ("identity.account.reactivated", "active"),
        ("identity.account.closed", "closed"),
    ] {
        let planned = identity_of(kind, json!({})).unwrap().unwrap();
        assert_eq!(planned.statement.sql, ACCOUNT_STATUS);
        assert_eq!(planned.statement.values, some(&["acc_1", status, "3", AT]));
        assert_eq!(
            planned.then,
            Then::PatchOffers {
                buyer: "acc_1".into()
            }
        );
    }
}

#[test]
fn a_badge_binds_whether_it_was_assigned() {
    for (kind, assigned) in [
        ("identity.account.badge-assigned", "true"),
        ("identity.account.badge-removed", "false"),
    ] {
        let planned = identity_of(kind, json!({"badgeKey": "founder"}))
            .unwrap()
            .unwrap();
        assert_eq!(planned.statement.sql, BADGE);
        assert_eq!(
            planned.statement.values,
            some(&["acc_1", "founder", assigned, AT])
        );
        assert_eq!(planned.then, Then::Nothing);
        // An absent badge key binds NULL.
        let planned = identity_of(kind, json!({})).unwrap().unwrap();
        assert_eq!(planned.statement.values[1], None);
    }
}

#[test]
fn a_throw_in_the_incumbent_quarantines() {
    for kind in &IDENTITY_EVENT_TYPES[1..] {
        for stream in ["identity.user-acc_1", "identity.accounts-acc_1"] {
            // The stream id throws before a bind this port refuses.
            assert_eq!(
                identity(&fact(
                    kind,
                    stream,
                    json!({"badgeKey": ["b"], "displayName": ["n"]})
                )),
                Err(Stop::Poison("streamId")),
                "{kind}"
            );
        }
    }
    // A creation reads its account from the payload, whatever its stream.
    assert!(
        identity(&fact(
            "identity.account.created",
            "identity.user-acc_1",
            json!({})
        ))
        .is_ok()
    );
    assert_eq!(
        market(
            "marketplace.review-scoring.disposition-projected.v1",
            json!({"orderId": 1})
        ),
        Err(Stop::Poison("scoring fact"))
    );
}

#[test]
fn an_unported_bind_or_payload_stalls() {
    for (stop, field) in [
        (
            identity_of(
                "identity.account.badge-assigned",
                json!({"badgeKey": ["b"]}),
            ),
            "badgeKey",
        ),
        (
            identity_of(
                "identity.account.created",
                json!({"accountId": "a", "displayName": {}}),
            ),
            "displayName",
        ),
        (
            market("marketplace.review.updated", json!({"reviewId": {"a": 1}})),
            "reviewId",
        ),
        (
            market("marketplace.review-hold.placed", json!({"orderId": []})),
            "orderId",
        ),
    ] {
        assert_eq!(stop, Err(Stop::Coercion(field)));
    }
    assert_eq!(
        identity_of("identity.account.closed", json!([])),
        Err(Stop::Data)
    );
    assert_eq!(
        market("marketplace.review.submitted", json!("x")),
        Err(Stop::Data)
    );
    assert_eq!(identity_of("identity.account.deleted", json!(1)), Ok(None));
    assert_eq!(market("marketplace.review.created", json!(1)), Ok(None));
}

#[test]
fn a_submitted_review_refreshes_its_subject() {
    let planned = market(
        "marketplace.review.submitted",
        json!({"reviewId": "rev_1", "orderId": "ord_1", "subjectAccountId": "acc_s",
            "authorRole": "buyer", "rating": 4, "submittedAt": "t"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.statement.sql, REVIEW_SUBMITTED);
    assert_eq!(
        planned.statement.values,
        vec![
            Some("rev_1".into()),
            Some("ord_1".into()),
            Some("acc_s".into()),
            Some("buyer".into()),
            Some("4".into()),
            Some("t".into()),
            Some("included".into()),
            Some("normal-completion".into()),
            Some(scoring::POLICY_VERSION.into()),
            Some("[]".into()),
            None,
        ]
    );
    assert_eq!(
        planned.then,
        Then::Refresh {
            account: Some("acc_s".into()),
            at: Some("t".into())
        }
    );
    // An absent subject still refreshes, binding NULL, as the incumbent does.
    let planned = market("marketplace.review.submitted", json!({"rating": 5}))
        .unwrap()
        .unwrap();
    assert_eq!(
        planned.then,
        Then::Refresh {
            account: None,
            at: None
        }
    );
}

#[test]
fn review_updates_refresh_the_returned_subject() {
    for (kind, sql, at, values) in [
        (
            "marketplace.review.updated",
            REVIEW_UPDATED,
            "updatedAt",
            vec!["rev_1", "2", "t"],
        ),
        (
            "marketplace.review.withdrawn",
            REVIEW_WITHDRAWN,
            "withdrawnAt",
            vec!["rev_1", "t"],
        ),
        (
            "marketplace.review.revealed",
            REVIEW_REVEALED,
            "revealedAt",
            vec!["rev_1", "t"],
        ),
    ] {
        let planned = market(kind, json!({"reviewId": "rev_1", "rating": 2, at: "t"}))
            .unwrap()
            .unwrap();
        assert_eq!(planned.statement.sql, sql);
        assert_eq!(planned.statement.values, some(&values), "{kind}");
        assert_eq!(
            planned.then,
            Then::RefreshReturned {
                at: Some("t".into())
            }
        );
    }
}

#[test]
fn a_scoring_fact_binds_both_directions() {
    let planned = market(
        "marketplace.review-scoring.disposition-projected.v1",
        json!({"orderId": "ord_1", "projectedAt": "t", "factSchemaVersion": 1,
            "policyVersion": scoring::POLICY_VERSION,
            "sourceFactVersions": [{"status": "open", "sourceStreamVersion": 2.0, "supportRequestId": "s"}],
            "buyerToSeller": {"scoringDisposition": "context-only", "reasonCode": "subject-responsible"},
            "sellerToBuyer": {"scoringDisposition": "included", "reasonCode": "normal-completion"},
            "operationalSignal": "responsibility-missing"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.statement.sql, REVIEW_SCORED);
    assert_eq!(
        planned.statement.values,
        some(&[
            "ord_1",
            "context-only",
            "subject-responsible",
            "included",
            "normal-completion",
            scoring::POLICY_VERSION,
            r#"[{"supportRequestId":"s","sourceStreamVersion":2,"status":"open"}]"#,
            "responsibility-missing",
            "3",
            "t",
        ])
    );
    assert_eq!(
        planned.then,
        Then::RefreshEach {
            at: Some("t".into())
        }
    );
}

#[test]
fn a_hold_binds_its_directions_as_an_array_literal() {
    for kind in &MARKETPLACE_EVENT_TYPES[5..] {
        let planned = market(
            kind,
            json!({"orderId": "ord_1", "heldDirections": ["buyer-to-seller", "a\"b"], "lifecycleAt": "t"}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(planned.statement.sql, REVIEW_HELD);
        assert_eq!(
            planned.statement.values,
            some(&["ord_1", r#"{"buyer-to-seller","a\"b"}"#, "t"])
        );
        assert_eq!(
            planned.then,
            Then::RefreshEach {
                at: Some("t".into())
            }
        );
    }
    // Other shapes bind as node-postgres binds them; PostgreSQL rejects or
    // reads them alike on both sides.
    for (directions, bound) in [
        (json!(null), None),
        (json!("buyer-to-seller"), Some("buyer-to-seller")),
        (json!(1.5), Some("1.5")),
        (json!({}), Some("{}")),
    ] {
        let planned = market(
            "marketplace.review-hold.placed",
            json!({"orderId": "ord_1", "heldDirections": directions}),
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            planned.statement.values[1].as_deref(),
            bound,
            "{directions}"
        );
    }
}

/// node-postgres 8.20's `prepareValue` of the same arrays.
#[test]
fn writes_arrays_as_node_postgres_does() {
    for (items, expected) in [
        (json!([]), r#"{}"#),
        (
            json!(["a", "b\"c", "d\\e", null]),
            r#"{"a","b\"c","d\\e",NULL}"#,
        ),
        (
            json!([1.5, 1e21, -0.0, true, false]),
            r#"{"1.5","1e+21","0","true","false"}"#,
        ),
        (json!([[1, 2], ["x", null]]), r#"{{"1","2"},{"x",NULL}}"#),
    ] {
        assert_eq!(array_string(items.as_array().unwrap()), expected, "{items}");
    }
}

#[test]
fn a_refresh_binds_as_given() {
    assert_eq!(
        refresh(Some("acc".into()), None),
        Statement {
            sql: REFRESH,
            values: vec![Some("acc".into()), None]
        }
    );
}
