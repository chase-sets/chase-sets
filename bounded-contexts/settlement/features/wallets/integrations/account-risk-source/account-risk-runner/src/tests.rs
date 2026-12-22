use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const INCUMBENT: &str = include_str!("../../account-risk-source-projection.ts");

fn some(values: &[&str]) -> Vec<Option<String>> {
    values.iter().map(|v| Some((*v).to_owned())).collect()
}

fn text(value: &str) -> Option<String> {
    Some(value.to_owned())
}

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.account-acc_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn plan(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    let row = fact(kind, payload);
    match kind.split('.').next().unwrap() {
        "identity" => identity(&row),
        "marketplace" => marketplace(&row),
        "payments" => payments(&row),
        _ => settlement(&row),
    }
}

fn steps(kind: &str, payload: Value) -> Plan {
    plan(kind, payload).unwrap().unwrap()
}

fn statement(sql: &'static str, values: &[&str]) -> Statement {
    Statement {
        sql,
        values: some(values),
    }
}

#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let declared = |source: &str| -> Value {
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 4);
        (*found
            .iter()
            .find(|s| s["sourceContextName"] == json!(source))
            .unwrap())
        .clone()
    };
    for (replay, order, types) in [
        (IDENTITY, IDENTITY_ORDER, &IDENTITY_EVENT_TYPES[..]),
        (MARKETPLACE, MARKETPLACE_ORDER, &MARKETPLACE_EVENT_TYPES[..]),
        (PAYMENTS, PAYMENTS_ORDER, &PAYMENTS_EVENT_TYPES[..]),
        (SETTLEMENT, SETTLEMENT_ORDER, &SETTLEMENT_EVENT_TYPES[..]),
    ] {
        assert!(replay.valid());
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:settlement.{PROJECTION}")
        );
        let s = declared(replay.source);
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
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
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(types));
        // Every subscribed type has a handler, so none is read past unclaimed.
        let handled: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
        assert_eq!(handled, types);
    }
}

/// The incumbent group is replay-only over its four tables at revision 3.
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
    let members = [IDENTITY, MARKETPLACE, PAYMENTS, SETTLEMENT];
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!(members.each_ref().map(|m| m.source))
    );
    for member in members {
        assert_eq!(groups[0]["projectionRevision"], json!(member.revision));
    }
}

/// Every statement is the incumbent's text with its binds, in its order, so an
/// edit there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let mut from = 0;
    for (sql, binds) in [
        (sql::INSTRUMENT_REFRESH, "    [accountId, updatedAt],"),
        (sql::INSTRUMENT_ACCOUNTS, "    [instrumentClusterKey],"),
        (sql::ADDRESS_REFRESH, "    [accountId, updatedAt],"),
        (sql::ADDRESS_ACCOUNTS, "    [addressClusterKeyValue],"),
        (sql::REVIEW_REFRESH, "    [accountId, updatedAt],"),
        (
            sql::BADGE,
            "    [params.accountId, params.assigned, params.updatedAt],",
        ),
        (sql::ACCOUNT_CREATED, "        [data.accountId, createdAt],"),
        (
            sql::ADDRESS_WRITTEN,
            "        [data.accountId, data.shippingAddressId, clusterKey, data.addedAt],",
        ),
        (
            sql::ADDRESS_PREVIOUS,
            "        [data.accountId, data.shippingAddressId],",
        ),
        (
            sql::ADDRESS_WRITTEN,
            "        [data.accountId, data.shippingAddressId, clusterKey, data.updatedAt],",
        ),
        (
            sql::ADDRESS_PREVIOUS,
            "        [data.accountId, data.shippingAddressId],",
        ),
        (
            sql::ADDRESS_ARCHIVED,
            "        [data.accountId, data.shippingAddressId, data.archivedAt],",
        ),
        (
            sql::PAYOUT_HOLD,
            "      [data.accountId, active, version, event.timing.recordedAt],",
        ),
        (
            sql::REVIEW_SUBMITTED,
            "        [\n          data.reviewId,\n          data.orderId,\n          data.subjectAccountId,\n          data.authorRole,\n          data.rating,\n          data.submittedAt,\n          scoring.scoringDisposition,\n          scoring.reasonCode,\n          scoring.policyVersion,\n          JSON.stringify(scoring.sourceFactVersions),\n          scoring.operationalSignal,\n        ],",
        ),
        (
            sql::REVIEW_UPDATED,
            "        [data.reviewId, data.rating, data.updatedAt],",
        ),
        (
            sql::REVIEW_WITHDRAWN,
            "        [data.reviewId, data.withdrawnAt],",
        ),
        (
            sql::REVIEW_REVEALED,
            "        [data.reviewId, data.revealedAt],",
        ),
        (
            sql::REVIEW_SCORED,
            "        [\n          fact.orderId,\n          fact.buyerToSeller.scoringDisposition,\n          fact.buyerToSeller.reasonCode,\n          fact.sellerToBuyer.scoringDisposition,\n          fact.sellerToBuyer.reasonCode,\n          fact.buyerToSeller.policyVersion,\n          JSON.stringify(fact.buyerToSeller.sourceFactVersions),\n          fact.buyerToSeller.operationalSignal ?? fact.sellerToBuyer.operationalSignal,\n          event.streamVersion,\n          fact.projectedAt,\n        ],",
        ),
        (
            sql::REVIEW_HELD,
            "            [data.orderId, data.heldDirections, data.lifecycleAt],",
        ),
        (
            sql::FRAUD_WARNING,
            "        [data.buyerAccountId, data.receivedAt],",
        ),
        (
            sql::FRAUD_REVIEW_OPENED,
            "        [data.buyerAccountId, data.openedAt],",
        ),
        (
            sql::FRAUD_REVIEW_CLOSED,
            "        [data.buyerAccountId, data.outcome !== \"approved\", data.closedAt],",
        ),
        (
            sql::INSTRUMENT_PREVIOUS,
            "          [data.accountId, instrument.instrumentId],",
        ),
        (
            sql::INSTRUMENT_WRITTEN,
            "          [\n            data.accountId,\n            instrument.instrumentId,\n            instrument.instrumentRiskClusterKey,\n            instrument.readiness !== \"removed\" && instrument.instrumentRiskClusterKey !== null,\n            data.publishedAt,\n          ],",
        ),
    ] {
        let text = format!("`{sql}`,\n{binds}\n");
        let at = INCUMBENT[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    assert_eq!(INCUMBENT.matches("db.query").count(), 24);
}

/// What the handlers do around their statements: the guards, the refreshes and
/// their order.
#[test]
fn what_surrounds_the_statements_is_the_incumbent_code() {
    for (text, count) in [
        ("return (value ?? \"\").trim().replace(/\\s+/g, \" \").toLowerCase();", 1),
        ("  if (!instrumentClusterKey) {\n    return;", 1),
        ("  if (!addressClusterKeyValue) {\n    return;", 1),
        ("  if (params.badgeKey !== \"trusted-seller\") {\n    return;", 1),
        ("extractIdFromStreamId(event.streamId, \"identity.account-\")", 2),
        ("const createdAt = data.createdAt ?? event.timing.recordedAt;", 1),
        ("const version = Number(event.streamVersion ?? 0);", 1),
        ("      const clusterKey = addressClusterKey(data.address);\n", 2),
        (
            "      await refreshSharedAddressClusters(db, data.accountId, data.addedAt);
      await refreshAddressClusterAccounts(db, clusterKey, data.addedAt);\n",
            1,
        ),
        (
            "      await refreshSharedAddressClusters(db, data.accountId, data.updatedAt);
      await refreshAddressClusterAccounts(db, previousClusterKey, data.updatedAt);
      await refreshAddressClusterAccounts(db, clusterKey, data.updatedAt);\n",
            1,
        ),
        (
            "      await refreshSharedAddressClusters(db, data.accountId, data.archivedAt);
      await refreshAddressClusterAccounts(db, previousClusterKey, data.archivedAt);\n",
            1,
        ),
        (
            "      const accountId = result.rows[0]?.subject_account_id;
      if (accountId) {",
            3,
        ),
        ("of new Set(affected.rows.map((row) => row.subject_account_id))) {", 2),
        ("      await refreshAccountReviews(db, data.subjectAccountId, data.submittedAt);", 1),
        ("await refreshAccountReviews(", 6),
        ("      for (const instrument of data.savedCheckoutInstruments) {", 1),
        (
            "        await refreshInstrumentClusterAccounts(db, previousClusterKey, data.publishedAt);
        await refreshInstrumentClusterAccounts(db, instrument.instrumentRiskClusterKey, data.publishedAt);
      }
      await refreshSharedInstrumentClusters(db, data.accountId, data.publishedAt);",
            1,
        ),
    ] {
        assert_eq!(INCUMBENT.matches(text).count(), count, "{text}");
    }
}

#[test]
fn an_account_is_dated_by_its_creation_or_its_record() {
    for (payload, created) in [
        (json!({"accountId": "acc_9", "createdAt": "t"}), "t"),
        (json!({"accountId": "acc_9", "createdAt": ""}), ""),
        (json!({"accountId": "acc_9", "createdAt": null}), AT),
        (json!({"accountId": "acc_9"}), AT),
    ] {
        assert_eq!(
            steps("identity.account.created", payload),
            [Step::Run(statement(
                sql::ACCOUNT_CREATED,
                &["acc_9", created]
            ))]
        );
    }
}

#[test]
fn only_the_trusted_seller_badge_is_written() {
    for (kind, assigned) in [
        ("identity.account.badge-assigned", "true"),
        ("identity.account.badge-removed", "false"),
    ] {
        assert_eq!(
            steps(
                kind,
                json!({"badgeKey": "trusted-seller", "accountId": "ignored"})
            ),
            [Step::Run(statement(sql::BADGE, &["acc_1", assigned, AT]))]
        );
        for other in [
            json!("founding-account"),
            json!(null),
            json!(["trusted-seller"]),
        ] {
            assert_eq!(steps(kind, json!({ "badgeKey": other })), []);
        }
        assert_eq!(steps(kind, json!({})), []);
        // The stream is read before the badge.
        let mut row = fact(kind, json!({"badgeKey": "other"}));
        row.stream = "identity.user-usr_1".into();
        assert_eq!(identity(&row), Err(Stop::Poison("streamId")));
    }
}

/// The incumbent function's own output for the same addresses under Node 24.
#[test]
fn an_address_key_is_normalized_as_the_incumbent_does() {
    for (address, key) in [
        (
            json!({"line1": " 1  Main\t St ", "line2": null, "city": "San\u{a0}\n Jose", "state": "CA",
                "postalCode": "95112", "country": "US"}),
            "us|95112|ca|san jose|1 main st|",
        ),
        (
            json!({"line1": "\u{feff}ΟΔΟΣ \u{130}", "city": "\u{85}x"}),
            "|||\u{85}x|οδος i\u{307}|",
        ),
        // Any value but null and undefined can be read for its members.
        (json!({}), "|||||"),
        (json!("1 Main St"), "|||||"),
        (json!(["US"]), "|||||"),
        (json!(0), "|||||"),
    ] {
        assert_eq!(
            address_cluster_key(Some(&address)).unwrap(),
            key,
            "{address}"
        );
    }
    for address in [None, Some(json!(null))] {
        assert_eq!(
            address_cluster_key(address.as_ref()),
            Err(Stop::Poison("address"))
        );
    }
    for part in [json!(95112), json!(false), json!(["95112"]), json!({})] {
        assert_eq!(
            address_cluster_key(Some(&json!({ "postalCode": part }))),
            Err(Stop::Poison("address part"))
        );
    }
}

#[test]
fn an_address_refreshes_every_account_that_shares_it() {
    let payload = |at: &str| {
        json!({"accountId": "acc_9", "shippingAddressId": "adr_1", at: "t",
            "address": {"country": "US", "line1": "1 Main St"}})
    };
    let key = "us||||1 main st|";
    let written = Step::Run(statement(
        sql::ADDRESS_WRITTEN,
        &["acc_9", "adr_1", key, "t"],
    ));
    let read = Step::ReadPrevious(statement(sql::ADDRESS_PREVIOUS, &["acc_9", "adr_1"]));
    let own = Step::Run(statement(sql::ADDRESS_REFRESH, &["acc_9", "t"]));
    let earlier = Step::RefreshPrevious {
        cluster: Cluster::Address,
        at: text("t"),
    };
    let sharing = Step::RefreshSharing {
        cluster: Cluster::Address,
        key: key.into(),
        at: text("t"),
    };
    assert_eq!(
        steps("identity.shipping-address.added", payload("addedAt")),
        [written.clone(), own.clone(), sharing.clone()]
    );
    assert_eq!(
        steps("identity.shipping-address.updated", payload("updatedAt")),
        [read.clone(), written, own.clone(), earlier.clone(), sharing]
    );
    assert_eq!(
        steps("identity.shipping-address.archived", payload("archivedAt")),
        [
            read,
            Step::Run(statement(sql::ADDRESS_ARCHIVED, &["acc_9", "adr_1", "t"])),
            own,
            earlier
        ]
    );
    // An address the incumbent cannot read throws before a bind stalls.
    for kind in [
        "identity.shipping-address.added",
        "identity.shipping-address.updated",
    ] {
        assert_eq!(
            plan(kind, json!({"accountId": ["acc_9"]})),
            Err(Stop::Poison("address"))
        );
    }
}

#[test]
fn a_submitted_review_refreshes_its_subject() {
    let planned = steps(
        "marketplace.review.submitted",
        json!({"reviewId": "rev_1", "orderId": "ord_1", "subjectAccountId": "acc_s",
            "authorRole": "buyer", "rating": 4, "submittedAt": "t"}),
    );
    let mut values = some(&[
        "rev_1",
        "ord_1",
        "acc_s",
        "buyer",
        "4",
        "t",
        "included",
        "normal-completion",
        scoring::POLICY_VERSION,
        "[]",
    ]);
    values.push(None);
    assert_eq!(
        planned,
        [
            Step::Run(Statement {
                sql: sql::REVIEW_SUBMITTED,
                values
            }),
            Step::Run(statement(sql::REVIEW_REFRESH, &["acc_s", "t"]))
        ]
    );
    // An absent subject still refreshes, binding NULL, as the incumbent does.
    let planned = steps("marketplace.review.submitted", json!({"rating": 5}));
    assert_eq!(planned[1], Step::Run(refresh_reviews(None, None)));
}

#[test]
fn review_updates_refresh_the_returned_subject() {
    for (kind, sql, at, values) in [
        (
            "marketplace.review.updated",
            sql::REVIEW_UPDATED,
            "updatedAt",
            vec!["rev_1", "2", "t"],
        ),
        (
            "marketplace.review.withdrawn",
            sql::REVIEW_WITHDRAWN,
            "withdrawnAt",
            vec!["rev_1", "t"],
        ),
        (
            "marketplace.review.revealed",
            sql::REVIEW_REVEALED,
            "revealedAt",
            vec!["rev_1", "t"],
        ),
    ] {
        assert_eq!(
            steps(kind, json!({"reviewId": "rev_1", "rating": 2, at: "t"})),
            [Step::RefreshReturned {
                update: statement(sql, &values),
                at: text("t")
            }]
        );
    }
}

#[test]
fn scoring_and_hold_facts_refresh_each_returned_subject() {
    let scored = "marketplace.review-scoring.disposition-projected.v1";
    let planned = steps(
        scored,
        json!({"orderId": "ord_1", "projectedAt": "t", "factSchemaVersion": 1,
            "policyVersion": scoring::POLICY_VERSION,
            "sourceFactVersions": [{"status": "open", "sourceStreamVersion": 2.0, "supportRequestId": "s"}],
            "buyerToSeller": {"scoringDisposition": "context-only", "reasonCode": "subject-responsible"},
            "sellerToBuyer": {"scoringDisposition": "included", "reasonCode": "normal-completion"},
            "operationalSignal": "responsibility-missing"}),
    );
    assert_eq!(
        planned,
        [Step::RefreshEach {
            update: statement(
                sql::REVIEW_SCORED,
                &[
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
                ]
            ),
            at: text("t")
        }]
    );
    assert_eq!(
        plan(scored, json!({"orderId": 1})),
        Err(Stop::Poison("scoring fact"))
    );
    for kind in &MARKETPLACE_EVENT_TYPES[5..] {
        let planned = steps(
            kind,
            json!({"orderId": "ord_1", "heldDirections": ["buyer-to-seller", "a\"b\\", null, 1.0, true, ["n"]],
                "lifecycleAt": "t"}),
        );
        assert_eq!(
            planned,
            [Step::RefreshEach {
                update: statement(
                    sql::REVIEW_HELD,
                    &[
                        "ord_1",
                        r#"{"buyer-to-seller","a\"b\\",NULL,"1","true",{"n"}}"#,
                        "t"
                    ]
                ),
                at: text("t")
            }]
        );
    }
    // Other shapes bind as node-postgres binds them; PostgreSQL rejects or
    // reads them alike on both sides.
    for (directions, bound) in [
        (json!(null), None),
        (json!("buyer-to-seller"), Some("buyer-to-seller")),
        (json!({}), Some("{}")),
    ] {
        assert_eq!(text_array(Some(&directions)).as_deref(), bound);
    }
}

#[test]
fn fraud_facts_bind_the_buyer_and_their_time() {
    let of = |kind: &str, payload: Value| steps(kind, payload);
    assert_eq!(
        of(
            "payments.payment-fraud-warning-received",
            json!({"buyerAccountId": "acc_b", "receivedAt": "t"})
        ),
        [Step::Run(statement(sql::FRAUD_WARNING, &["acc_b", "t"]))]
    );
    assert_eq!(
        of(
            "payments.payment-fraud-review-opened",
            json!({"buyerAccountId": "acc_b", "openedAt": "t"})
        ),
        [Step::Run(statement(
            sql::FRAUD_REVIEW_OPENED,
            &["acc_b", "t"]
        ))]
    );
    // Only an approved review does not flag the account.
    for (outcome, flagged) in [
        (json!("approved"), "false"),
        (json!("refunded"), "true"),
        (json!(null), "true"),
        (json!(["approved"]), "true"),
    ] {
        assert_eq!(
            of(
                "payments.payment-fraud-review-closed",
                json!({"buyerAccountId": "acc_b", "closedAt": "t", "outcome": outcome})
            ),
            [Step::Run(statement(
                sql::FRAUD_REVIEW_CLOSED,
                &["acc_b", flagged, "t"]
            ))]
        );
    }
}

/// A published instrument's writes: its stored key, itself, the accounts
/// sharing the replaced key, then those sharing its own when it is truthy.
fn instrument(id: Option<&str>, key: Option<&str>, active: &str, shared: bool) -> Plan {
    let owned = |value: Option<&str>| value.map(str::to_owned);
    let mut steps = vec![
        Step::ReadPrevious(Statement {
            sql: sql::INSTRUMENT_PREVIOUS,
            values: vec![text("acc_b"), owned(id)],
        }),
        Step::Run(Statement {
            sql: sql::INSTRUMENT_WRITTEN,
            values: vec![
                text("acc_b"),
                owned(id),
                owned(key),
                text(active),
                text("t"),
            ],
        }),
        Step::RefreshPrevious {
            cluster: Cluster::Instrument,
            at: text("t"),
        },
    ];
    if shared {
        steps.push(Step::RefreshSharing {
            cluster: Cluster::Instrument,
            key: key.unwrap().to_owned(),
            at: text("t"),
        });
    }
    steps
}

#[test]
fn affordances_write_each_instrument_then_the_account() {
    let kind = "payments.checkout-affordances-published";
    let published = |instruments: Value| json!({"accountId": "acc_b", "publishedAt": "t", "savedCheckoutInstruments": instruments});
    let own = Step::Run(statement(sql::INSTRUMENT_REFRESH, &["acc_b", "t"]));
    assert_eq!(
        steps(kind, published(json!([]))),
        std::slice::from_ref(&own)
    );
    assert_eq!(
        steps(kind, published(json!(""))),
        std::slice::from_ref(&own)
    );
    for (item, expected) in [
        (
            json!({"instrumentId": "i", "instrumentRiskClusterKey": "k", "readiness": "ready"}),
            instrument(Some("i"), Some("k"), "true", true),
        ),
        (
            json!({"instrumentId": "i", "instrumentRiskClusterKey": "k", "readiness": "removed"}),
            instrument(Some("i"), Some("k"), "false", true),
        ),
        (
            json!({"instrumentId": "i", "instrumentRiskClusterKey": null, "readiness": "ready"}),
            instrument(Some("i"), None, "false", false),
        ),
        // An absent key is not null, so the instrument is active without one.
        (
            json!({"instrumentId": "i"}),
            instrument(Some("i"), None, "true", false),
        ),
        (
            json!({"instrumentId": "i", "instrumentRiskClusterKey": ""}),
            instrument(Some("i"), Some(""), "true", false),
        ),
        (
            json!({"instrumentId": 7, "instrumentRiskClusterKey": 0}),
            instrument(Some("7"), Some("0"), "true", false),
        ),
        (
            json!({"instrumentId": "i", "instrumentRiskClusterKey": 5}),
            instrument(Some("i"), Some("5"), "true", true),
        ),
        (
            json!({"instrumentId": "i", "instrumentRiskClusterKey": false}),
            instrument(Some("i"), Some("false"), "true", false),
        ),
        // No member to read: PostgreSQL refuses the missing instrument id.
        (json!("ab"), instrument(None, None, "true", false)),
    ] {
        let mut expected = expected;
        expected.push(own.clone());
        assert_eq!(steps(kind, published(json!([item]))), expected, "{item}");
    }
    assert_eq!(steps(kind, published(json!("ab"))).len(), 3 * 2 + 1);
    // A list `for...of` cannot walk and a null instrument throw, before a
    // bind elsewhere stalls.
    for (instruments, stop) in [
        (json!(null), "savedCheckoutInstruments"),
        (json!({}), "savedCheckoutInstruments"),
        (json!(1), "savedCheckoutInstruments"),
        (json!([{"instrumentId": []}, null]), "instrument"),
    ] {
        assert_eq!(plan(kind, published(instruments)), Err(Stop::Poison(stop)));
    }
    assert_eq!(
        plan(kind, json!({"accountId": "acc_b"})),
        Err(Stop::Poison("savedCheckoutInstruments"))
    );
}

#[test]
fn a_payout_hold_binds_its_stream_version() {
    for (kind, held) in [
        ("settlement.payout-review-hold.placed", "true"),
        ("settlement.payout-review-hold.released", "false"),
    ] {
        assert_eq!(
            // The account is bound as stored, not trimmed.
            steps(kind, json!({"accountId": " acc_9 "})),
            [Step::Run(statement(
                sql::PAYOUT_HOLD,
                &[" acc_9 ", held, "3", AT]
            ))]
        );
    }
}

#[test]
fn an_unported_bind_or_payload_stalls() {
    for (kind, payload, field) in [
        (
            "identity.account.created",
            json!({"accountId": {}}),
            "accountId",
        ),
        (
            "identity.shipping-address.archived",
            json!({"shippingAddressId": ["a"]}),
            "shippingAddressId",
        ),
        (
            "marketplace.review.updated",
            json!({"reviewId": {"a": 1}}),
            "reviewId",
        ),
        (
            "marketplace.review-hold.placed",
            json!({"orderId": []}),
            "orderId",
        ),
        (
            "payments.payment-fraud-warning-received",
            json!({"receivedAt": []}),
            "receivedAt",
        ),
        (
            "payments.checkout-affordances-published",
            json!({"savedCheckoutInstruments": [{"instrumentRiskClusterKey": ["k"]}]}),
            "instrumentRiskClusterKey",
        ),
        (
            "settlement.payout-review-hold.placed",
            json!({"accountId": ["a"]}),
            "accountId",
        ),
    ] {
        assert_eq!(plan(kind, payload), Err(Stop::Coercion(field)));
    }
    for kind in [
        IDENTITY_EVENT_TYPES[0],
        MARKETPLACE_EVENT_TYPES[0],
        PAYMENTS_EVENT_TYPES[0],
        SETTLEMENT_EVENT_TYPES[0],
    ] {
        assert_eq!(plan(kind, json!([])), Err(Stop::Data));
    }
    for kind in ["identity.x", "marketplace.x", "payments.x", "settlement.x"] {
        assert_eq!(plan(kind, json!(1)), Ok(None));
    }
}
