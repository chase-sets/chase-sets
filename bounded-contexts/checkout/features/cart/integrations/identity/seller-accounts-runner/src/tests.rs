use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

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

#[test]
fn the_replays_name_the_incumbent_group() {
    for (replay, source) in [(IDENTITY, "identity"), (MARKETPLACE, "marketplace")] {
        assert!(replay.valid());
        assert_eq!(replay.source, source);
        assert_eq!(replay.checkpoint, format!("{PROJECTION}:{source}:v2"));
        assert_eq!(replay.lease, LEASE);
        assert_eq!(LEASE, format!("projection-group:checkout.{PROJECTION}"));
    }
}

/// Both members are the incumbent subscriptions as Checkout's worker graph
/// declares them, in its order, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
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
    assert_eq!(found.len(), 2);
    for (s, replay, types) in [
        (found[0], IDENTITY, &IDENTITY_EVENT_TYPES[..]),
        (found[1], MARKETPLACE, &MARKETPLACE_EVENT_TYPES[..]),
    ] {
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["order"], json!(ORDER));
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
        assert_eq!(s["eventTypes"], json!(types));
        // Every subscribed type has a handler, in the incumbent map's order,
        // so none is read past unclaimed.
        let handled: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
        assert_eq!(handled, types);
    }
}

/// The incumbent group is replay-only over its three tables at revision 2.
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

/// Every statement is the incumbent's text, so an edit there fails here.
#[test]
fn every_statement_is_the_incumbent_text() {
    let accounts = include_str!("../../identity-projection.ts");
    for sql in [
        ACCOUNT_UPSERT,
        ACCOUNT_STATUS,
        CLEAR_DEFAULTS,
        ADDRESS_UPSERT,
        DEFAULT_SET,
        ADDRESS_ARCHIVED,
        PROMOTED_DEFAULT,
    ] {
        assert!(accounts.contains(&format!("`{sql}`")), "{sql}");
    }
    assert_eq!(accounts.matches(&format!("`{ACCOUNT_UPSERT}`")).count(), 2);
    let reviews = include_str!("../../../reputation/reputation-projection.ts");
    for sql in [
        REFRESH,
        REVIEW_SUBMITTED,
        REVIEW_UPDATED,
        REVIEW_WITHDRAWN,
        REVIEW_REVEALED,
        REVIEW_SCORED,
        REVIEW_HELD,
    ] {
        assert!(reviews.contains(&format!("`{sql}`")), "{sql}");
    }
}

#[test]
fn an_account_is_created_with_its_slug() {
    let planned = identity_of(
        "identity.account.created",
        json!({"accountId": "acc_9", "displayName": "Caf\u{e9} & Co"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.then, Then::Nothing);
    assert_eq!(planned.statements.len(), 1);
    assert_eq!(planned.statements[0].sql, ACCOUNT_UPSERT);
    let slug = slug::seller("Caf\u{e9} & Co", "acc_9");
    assert!(slug.starts_with("cafe-and-co-acc-9-"), "{slug}");
    assert_eq!(
        planned.statements[0].values,
        some(&["acc_9", "Caf\u{e9} & Co", &slug, "3", AT])
    );
}

#[test]
fn a_profile_update_reads_the_account_from_its_stream() {
    let planned = identity_of(
        "identity.account.profile-updated",
        json!({"displayName": "", "accountId": "ignored"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        planned.statements[0].values,
        some(&["acc_1", "", &slug::seller("", "acc_1"), "3", AT])
    );
    assert!(slug::seller("", "acc_1").starts_with("marketplace-acc-1-"));
}

#[test]
fn a_throw_in_the_incumbent_quarantines() {
    for (kind, stream, payload, field) in [
        (
            "identity.account.created",
            "identity.account-acc_1",
            json!({"accountId": "acc_1", "displayName": 7}),
            "displayName",
        ),
        (
            "identity.account.created",
            "identity.account-acc_1",
            json!({"displayName": "N"}),
            "accountId",
        ),
        (
            "identity.account.profile-updated",
            "identity.account-acc_1",
            json!({"displayName": ["N"]}),
            "displayName",
        ),
        (
            "identity.account.suspended",
            "identity.user-acc_1",
            json!({}),
            "streamId",
        ),
        (
            "identity.account.profile-updated",
            "identity.accounts-acc_1",
            json!({"displayName": "N"}),
            "streamId",
        ),
        // A missing address throws even after a bind this port refuses.
        (
            "identity.shipping-address.added",
            "identity.account-acc_1",
            json!({"accountId": ["a"], "isDefault": true}),
            "address",
        ),
        (
            "identity.shipping-address.updated",
            "identity.account-acc_1",
            json!({"address": null}),
            "address",
        ),
    ] {
        assert_eq!(
            identity(&fact(kind, stream, payload)),
            Err(Stop::Poison(field)),
            "{kind}"
        );
    }
    assert_eq!(
        market(
            "marketplace.review-scoring.disposition-projected.v1",
            json!({"orderId": 1})
        ),
        Err(Stop::Poison("scoring fact"))
    );
}

#[test]
fn a_status_event_upserts_the_account_status() {
    for (kind, status) in [
        ("identity.account.suspended", "suspended"),
        ("identity.account.reactivated", "active"),
        ("identity.account.closed", "closed"),
    ] {
        let planned = identity_of(kind, json!({})).unwrap().unwrap();
        assert_eq!(planned.statements[0].sql, ACCOUNT_STATUS);
        assert_eq!(
            planned.statements[0].values,
            some(&["acc_1", status, "3", AT])
        );
    }
}

fn address(extra: Value) -> Value {
    let mut base = json!({
        "accountId": "acc_1",
        "shippingAddressId": "adr_1",
        "label": "Home",
        "address": {"name": "N", "company": null, "line1": "1 Main", "city": "C",
            "state": "S", "postalCode": 12345, "country": "US", "phone": true},
        "isDefault": false,
        "addedAt": "t-added",
        "updatedAt": "t-updated"
    });
    for (k, v) in extra.as_object().unwrap() {
        base[k] = v.clone();
    }
    base
}

#[test]
fn an_address_upserts_after_clearing_other_defaults_when_truthy() {
    let upsert = |is_default: &str, at: &str| {
        vec![
            Some("adr_1".into()),
            Some("acc_1".into()),
            Some("Home".into()),
            Some("N".into()),
            None,
            Some("1 Main".into()),
            None,
            Some("C".into()),
            Some("S".into()),
            Some("12345".into()),
            Some("US".into()),
            Some("true".into()),
            None,
            Some(is_default.into()),
            Some("false".into()),
            Some("3".into()),
            Some(at.into()),
        ]
    };
    let planned = identity_of("identity.shipping-address.added", address(json!({})))
        .unwrap()
        .unwrap();
    assert_eq!(planned.statements.len(), 1);
    assert_eq!(planned.statements[0].sql, ADDRESS_UPSERT);
    assert_eq!(planned.statements[0].values, upsert("false", "t-added"));
    // JavaScript truthiness: a non-empty string or a non-zero number.
    for (flag, bound) in [
        (json!("yes"), "yes"),
        (json!(2), "2"),
        (json!(true), "true"),
    ] {
        let planned = identity_of(
            "identity.shipping-address.updated",
            address(json!({"isDefault": flag})),
        )
        .unwrap()
        .unwrap();
        assert_eq!(planned.statements.len(), 2, "{bound}");
        assert_eq!(planned.statements[0].sql, CLEAR_DEFAULTS);
        assert_eq!(planned.statements[0].values, some(&["acc_1", "adr_1", "3"]));
        assert_eq!(planned.statements[1].values, upsert(bound, "t-updated"));
    }
    for flag in [json!(""), json!(0), json!(null)] {
        let planned = identity_of(
            "identity.shipping-address.added",
            address(json!({"isDefault": flag})),
        )
        .unwrap()
        .unwrap();
        assert_eq!(planned.statements.len(), 1, "{flag}");
    }
    // An address that is not an object has none of the members.
    let planned = identity_of(
        "identity.shipping-address.added",
        address(json!({"address": "street"})),
    )
    .unwrap()
    .unwrap();
    assert!(
        planned.statements[0].values[3..13]
            .iter()
            .all(Option::is_none)
    );
}

#[test]
fn default_set_and_archive_follow_the_incumbent_order() {
    let planned = identity_of(
        "identity.shipping-address.default-set",
        json!({"accountId": "acc_1", "shippingAddressId": "adr_2", "setAt": "t"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        planned
            .statements
            .iter()
            .map(|s| (s.sql, s.values.clone()))
            .collect::<Vec<_>>(),
        vec![
            (CLEAR_DEFAULTS, some(&["acc_1", "adr_2", "3"])),
            (DEFAULT_SET, some(&["acc_1", "adr_2", "3", "t"])),
        ]
    );
    let archived = |promoted: Value| {
        identity_of(
            "identity.shipping-address.archived",
            json!({"accountId": "acc_1", "shippingAddressId": "adr_1",
                "promotedDefaultShippingAddressId": promoted, "archivedAt": "t"}),
        )
        .unwrap()
        .unwrap()
    };
    let planned = archived(json!(null));
    assert_eq!(planned.statements.len(), 1);
    assert_eq!(planned.statements[0].sql, ADDRESS_ARCHIVED);
    assert_eq!(planned.statements[0].values, some(&["adr_1", "3", "t"]));
    assert_eq!(archived(json!("")).statements.len(), 1);
    let planned = archived(json!("adr_2"));
    assert_eq!(
        planned
            .statements
            .iter()
            .map(|s| (s.sql, s.values.clone()))
            .collect::<Vec<_>>(),
        vec![
            (ADDRESS_ARCHIVED, some(&["adr_1", "3", "t"])),
            (CLEAR_DEFAULTS, some(&["acc_1", "adr_2", "3"])),
            (PROMOTED_DEFAULT, some(&["acc_1", "adr_2", "3", "t"])),
        ]
    );
}

#[test]
fn an_unported_bind_or_payload_stalls() {
    assert_eq!(
        identity_of(
            "identity.shipping-address.default-set",
            json!({"accountId": ["acc_1"]})
        ),
        Err(Stop::ArrayBind("accountId"))
    );
    assert_eq!(
        identity_of(
            "identity.shipping-address.added",
            address(json!({"label": {"b": 1}}))
        ),
        Err(Stop::ObjectBind("label"))
    );
    assert_eq!(
        market("marketplace.review.updated", json!({"reviewId": {"a": 1}})),
        Err(Stop::ObjectBind("reviewId"))
    );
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
            "authorRole": "buyer", "rating": 4.5, "submittedAt": "t"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.statements[0].sql, REVIEW_SUBMITTED);
    assert_eq!(
        planned.statements[0].values,
        vec![
            Some("rev_1".into()),
            Some("ord_1".into()),
            Some("acc_s".into()),
            Some("buyer".into()),
            Some("4.5".into()),
            Some("3".into()),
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
    for (kind, at, values) in [
        (
            "marketplace.review.updated",
            "updatedAt",
            vec!["rev_1", "2", "t", "3"],
        ),
        (
            "marketplace.review.withdrawn",
            "withdrawnAt",
            vec!["rev_1", "t", "3"],
        ),
        (
            "marketplace.review.revealed",
            "revealedAt",
            vec!["rev_1", "t", "3"],
        ),
    ] {
        let planned = market(kind, json!({"reviewId": "rev_1", "rating": 2, at: "t"}))
            .unwrap()
            .unwrap();
        assert_eq!(planned.statements[0].values, some(&values), "{kind}");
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
    assert_eq!(planned.statements[0].sql, REVIEW_SCORED);
    assert_eq!(
        planned.statements[0].values,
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
        assert_eq!(planned.statements[0].sql, REVIEW_HELD);
        assert_eq!(
            planned.statements[0].values,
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
            planned.statements[0].values[1].as_deref(),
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
