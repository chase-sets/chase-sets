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

fn lines(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    checkout(&fact(kind, "checkout.sell-list-acc_s", payload))
}

fn offers(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    marketplace(&fact(kind, "marketplace.offer-off_1", payload))
}

fn one(sql: &'static str, values: Vec<Option<String>>) -> Plan {
    Plan {
        statements: vec![Statement { sql, values }],
        then: Then::Nothing,
    }
}

#[test]
fn the_replays_name_the_incumbent_group() {
    for (replay, source, version) in [
        (CHECKOUT, "checkout", 1),
        (MARKETPLACE, "marketplace", 3),
        (SETTLEMENT, "settlement", 1),
    ] {
        assert!(replay.valid());
        assert_eq!(replay.source, source);
        assert_eq!(replay.version, version);
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{source}:v{version}")
        );
        assert_eq!(replay.lease, LEASE);
        assert_eq!(replay.revision, 1);
    }
    assert_eq!(LEASE, format!("projection-group:checkout.{PROJECTION}"));
    assert_eq!(
        [
            CHECKOUT.checkpoint,
            MARKETPLACE.checkpoint,
            SETTLEMENT.checkpoint
        ],
        [CHECKOUT_KEY, MARKETPLACE_KEY, SETTLEMENT_KEY]
    );
}

/// The members are the incumbent subscriptions as Checkout's worker graph
/// declares them, in its order, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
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
    assert_eq!(found.len(), 3);
    for (s, replay, order, types) in [
        (
            found[0],
            CHECKOUT,
            CHECKOUT_ORDER,
            &CHECKOUT_EVENT_TYPES[..],
        ),
        (
            found[1],
            MARKETPLACE,
            MARKETPLACE_ORDER,
            &MARKETPLACE_EVENT_TYPES[..],
        ),
        (
            found[2],
            SETTLEMENT,
            SETTLEMENT_ORDER,
            &SETTLEMENT_EVENT_TYPES[..],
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
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(types));
        // Every subscribed type has a handler, so none is read past unclaimed.
        let mut handled: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let mut subscribed = types.to_vec();
        handled.sort_unstable();
        subscribed.sort_unstable();
        assert_eq!(handled, subscribed);
    }
}

/// The incumbent group truncates its four tables at the default revision and
/// is not required during bootstrap.
#[test]
fn the_group_declares_a_truncating_reset() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!([CHECKOUT.source, MARKETPLACE.source, SETTLEMENT.source])
    );
    assert!(groups[0].get("projectionRevision").is_none());
}

/// Every statement is the incumbent's text, so an edit there fails here.
#[test]
fn every_statement_is_the_incumbent_text() {
    let handlers = include_str!("../../projection.ts");
    for sql in [
        STATUS,
        LINE_REPLACED,
        QUANTITY,
        REMOVE_FOR_SELLER,
        REMOVE,
        CONFIRMED,
        COMPLETED,
        ACCEPTED,
        ACCEPTED_EXISTING,
        ACCEPTED_LINE,
        SUBMITTED,
        PRICE,
        PAYOUT,
    ] {
        assert_eq!(handlers.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    // The quantity update is written twice, once per handler.
    assert_eq!(
        handlers
            .matches(&format!("`{QUANTITY_FOR_SELLER}`"))
            .count(),
        2
    );
    // The line upsert interpolates its conflict target, chosen by the offer.
    let start = handlers
        .find("`INSERT INTO checkout_sell_list_line_pages (")
        .unwrap();
    let end = start + 1 + handlers[start + 1..].find('`').unwrap();
    let template = &handlers[start + 1..end];
    assert!(handlers.contains(
        "const conflictTarget = data.offerId\n        ? \"(seller_account_id, offer_id) WHERE offer_id IS NOT NULL\"\n        : \"(seller_account_id, line_id)\";"
    ));
    assert_eq!(
        template.replace(
            "${conflictTarget}",
            "(seller_account_id, offer_id) WHERE offer_id IS NOT NULL"
        ),
        LINE_FOR_OFFER
    );
    assert_eq!(
        template.replace("${conflictTarget}", "(seller_account_id, line_id)"),
        LINE
    );
}

fn added(extra: Value) -> Value {
    let mut base = json!({
        "sellerAccountId": "acc_s",
        "lineId": "ln_1",
        "lineType": "selected-offer",
        "catalogItemId": "cat_1",
        "productId": "prd_1",
        "itemTitle": "Card",
        "quantity": 2,
        "fallbackMode": "create-listing",
        "selectedOptions": [{"dimensionId": "condition", "optionId": "nm"}]
    });
    base.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    base
}

#[test]
fn an_added_offer_line_replaces_the_offers_other_line_then_upserts_on_the_offer() {
    let Ok(Some(Plan { statements, then })) = lines(
        "checkout.sell-list.line-added",
        added(json!({"offerId": "off_1", "offerStreamVersion": 4})),
    ) else {
        panic!("no plan");
    };
    assert_eq!(then, Then::Nothing);
    assert_eq!(statements.len(), 2);
    assert_eq!(
        statements[0],
        Statement {
            sql: LINE_REPLACED,
            values: some(&["acc_s", "ln_1", "off_1"])
        }
    );
    assert_eq!(statements[1].sql, LINE_FOR_OFFER);
    let values = &statements[1].values;
    assert_eq!(values.len(), 23);
    assert_eq!(values[2].as_deref(), Some("selected-offer"));
    assert_eq!(values[3].as_deref(), Some("off_1"));
    assert_eq!(values[4], None);
    assert_eq!(values[9].as_deref(), Some("4"));
    assert_eq!(
        values[17].as_deref(),
        Some(r#"[{"dimensionId":"condition","optionId":"nm"}]"#)
    );
    assert_eq!(values[19].as_deref(), Some("2"));
    assert_eq!(values[20].as_deref(), Some("create-listing"));
    assert_eq!(values[22].as_deref(), Some(AT));
}

#[test]
fn an_added_product_line_normalizes_its_type_and_fallback() {
    for (offer, kind, fallback) in [
        (json!(""), json!("SELECTED-OFFER"), json!(null)),
        (json!(null), json!(null), json!("none")),
        (json!(0), json!(1), json!(["create-listing"])),
    ] {
        let Ok(Some(Plan { statements, .. })) = lines(
            "checkout.sell-list.line-added",
            added(
                json!({"offerId": offer, "lineType": kind, "fallbackMode": fallback, "selectedOptions": {"a": 1}}),
            ),
        ) else {
            panic!("no plan");
        };
        assert_eq!(statements.len(), 1);
        assert_eq!(statements[0].sql, LINE);
        assert_eq!(statements[0].values[2].as_deref(), Some("product"));
        assert_eq!(statements[0].values[17].as_deref(), Some("[]"));
        assert_eq!(statements[0].values[20].as_deref(), Some("none"));
    }
}

#[test]
fn quantity_and_removal_resolve_the_seller_from_the_payload_or_stream() {
    // A non-blank member as given, untrimmed.
    assert_eq!(
        lines(
            "checkout.sell-list.line-quantity-set",
            json!({"sellerAccountId": " acc_p ", "lineId": "ln_1", "quantity": 3})
        ),
        Ok(Some(one(
            QUANTITY_FOR_SELLER,
            some(&[" acc_p ", "ln_1", "3", AT])
        )))
    );
    // A blank or non-string member falls back to the stream.
    for seller in [json!("  "), json!(7), json!(null)] {
        assert_eq!(
            lines(
                "checkout.sell-list.line-removed",
                json!({"sellerAccountId": seller, "lineId": "ln_1"})
            ),
            Ok(Some(one(REMOVE_FOR_SELLER, some(&["acc_s", "ln_1"]))))
        );
    }
    // Another stream, or the bare prefix, has no seller.
    for stream in ["checkout.sell-lists-acc_s", "checkout.sell-list-"] {
        assert_eq!(
            checkout(&fact(
                "checkout.sell-list.line-quantity-set",
                stream,
                json!({"lineId": "ln_1", "quantity": 1})
            )),
            Ok(Some(one(QUANTITY, some(&["ln_1", "1", AT]))))
        );
        assert_eq!(
            checkout(&fact(
                "checkout.sell-list.line-removed",
                stream,
                json!({"lineId": "ln_1"})
            )),
            Ok(Some(one(REMOVE, some(&["ln_1"]))))
        );
    }
}

fn confirmed(extra: Value) -> Value {
    let mut base = json!({
        "sellerAccountId": "acc_s",
        "confirmationId": "cf_1",
        "confirmedAt": AT,
        "readinessEvidence": {"ready": true},
        "sellerEvidence": [1.0],
        "handoffSummary": null,
        "completedLineIds": ["ln_1", "q\"d"],
        "remainingLineQuantities": [{"lineId": "ln_2", "quantity": 1}, 5, "x", [], {"quantity": 2}]
    });
    base.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    base
}

#[test]
fn a_confirmation_records_evidence_deletes_completed_lines_and_sets_remaining_quantities() {
    assert_eq!(
        lines(
            "checkout.sell-list.checkout-confirmed",
            confirmed(json!({}))
        ),
        Ok(Some(Plan {
            statements: vec![
                Statement {
                    sql: CONFIRMED,
                    values: vec![
                        Some("acc_s".into()),
                        Some("cf_1".into()),
                        Some(AT.into()),
                        Some(r#"{"ready":true}"#.into()),
                        Some("[1]".into()),
                        Some("null".into()),
                        Some(AT.into()),
                    ]
                },
                Statement {
                    sql: COMPLETED,
                    values: some(&["acc_s", r#"{"ln_1","q\"d"}"#])
                },
                Statement {
                    sql: QUANTITY_FOR_SELLER,
                    values: some(&["acc_s", "ln_2", "1", AT])
                },
                // An object without a line id still updates, of no line.
                Statement {
                    sql: QUANTITY_FOR_SELLER,
                    values: vec![
                        Some("acc_s".into()),
                        None,
                        Some("2".into()),
                        Some(AT.into())
                    ]
                },
            ],
            then: Then::Nothing,
        }))
    );
    // Omitted evidence binds NULL; no completed lines, or a non-array, deletes none.
    for completed in [json!([]), json!("ln_1"), json!(null)] {
        let Ok(Some(Plan { statements, .. })) = lines(
            "checkout.sell-list.checkout-confirmed",
            json!({"completedLineIds": completed, "remainingLineQuantities": "ab"}),
        ) else {
            panic!("no plan");
        };
        assert_eq!(statements.len(), 1);
        assert_eq!(statements[0].values[3..6], [None::<String>, None, None]);
    }
}

#[test]
fn a_confirmation_throws_on_remaining_quantities_it_cannot_iterate_before_any_stall() {
    for remaining in [
        json!(null),
        json!(3),
        json!(true),
        json!({"lineId": "ln_1"}),
    ] {
        assert_eq!(
            lines(
                "checkout.sell-list.checkout-confirmed",
                confirmed(json!({"remainingLineQuantities": remaining}))
            ),
            Err(Stop::Poison("remainingLineQuantities"))
        );
    }
    assert_eq!(
        lines(
            "checkout.sell-list.checkout-confirmed",
            json!({"completedLineIds": [{"a": 1}]})
        ),
        Err(Stop::Poison("remainingLineQuantities"))
    );
    assert_eq!(
        lines(
            "checkout.sell-list.checkout-confirmed",
            confirmed(
                json!({"sellerAccountId": {"a": 1}, "remainingLineQuantities": [{"lineId": "x"}, null]})
            )
        ),
        Err(Stop::Poison("remainingLineQuantities"))
    );
    assert_eq!(
        lines(
            "checkout.sell-list.checkout-confirmed",
            confirmed(json!({"completedLineIds": ["a", ["b", {"c": 1}]]}))
        ),
        Err(Stop::ObjectBind("completedLineIds"))
    );
    assert_eq!(
        lines(
            "checkout.sell-list.checkout-confirmed",
            confirmed(json!({"remainingLineQuantities": [{"lineId": ["x"]}]}))
        ),
        Err(Stop::ArrayBind("lineId"))
    );
}

#[test]
fn completed_line_ids_bind_node_postgres_array_literals() {
    assert_eq!(
        array_string(&[
            json!("a"),
            json!(null),
            json!(1.50),
            json!(true),
            json!(["b", "c\\d"])
        ]),
        r#"{"a",NULL,"1.5","true",{"b","c\\d"}}"#
    );
}

fn offer(extra: Value) -> Value {
    let mut base = json!({
        "offerId": "off_1",
        "buyerAccountId": "acc_b",
        "catalogItemId": "cat_1",
        "productId": "prd_1",
        "itemTitle": "Card",
        "priceAmount": "5.00",
        "sellerAccountId": "acc_s"
    });
    base.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    base
}

#[test]
fn an_acceptance_carrying_the_offer_upserts_then_removes_the_sellers_selected_line() {
    let line = Statement {
        sql: ACCEPTED_LINE,
        values: some(&["acc_s", "off_1"]),
    };
    assert_eq!(
        offers(
            "marketplace.offer.accepted",
            offer(json!({"selectedOptions": "x"}))
        ),
        Ok(Some(Plan {
            statements: vec![Statement {
                sql: ACCEPTED,
                values: vec![
                    Some("off_1".into()),
                    Some("acc_b".into()),
                    Some("cat_1".into()),
                    Some("prd_1".into()),
                    Some("Card".into()),
                    None,
                    Some("[]".into()),
                    None,
                    Some("5.00".into()),
                    None,
                    Some("1".into()),
                    Some("acc_s".into()),
                    Some(AT.into()),
                    Some(AT.into()),
                    Some("3".into()),
                ]
            }],
            then: Then::IfReturned(Statement {
                sql: ACCEPTED_LINE,
                values: some(&["acc_s", "off_1"]),
            }),
        }))
    );
    // Any falsy carried field reads as a bare acceptance.
    for missing in [
        "buyerAccountId",
        "catalogItemId",
        "productId",
        "itemTitle",
        "priceAmount",
    ] {
        let mut payload =
            offer(json!({"acceptedAt": "2026-12-02T00:00:00Z", "quantityRequested": null}));
        payload[missing] = json!("");
        assert_eq!(
            offers("marketplace.offer.accepted", payload),
            Ok(Some(Plan {
                statements: vec![Statement {
                    sql: ACCEPTED_EXISTING,
                    values: some(&["off_1", "acc_s", "2026-12-02T00:00:00Z", "3"])
                }],
                then: Then::IfReturned(Statement {
                    sql: ACCEPTED_LINE,
                    values: line.values.clone(),
                }),
            })),
            "{missing}"
        );
    }
    let Ok(Some(Plan { statements, .. })) = offers(
        "marketplace.offer.accepted",
        offer(json!({"quantityRequested": 0, "priceAmount": 5})),
    ) else {
        panic!("no plan");
    };
    assert_eq!(statements[0].values[8].as_deref(), Some("5"));
    assert_eq!(statements[0].values[10].as_deref(), Some("0"));
}

#[test]
fn offer_writes_bind_as_written() {
    assert_eq!(
        offers(
            "marketplace.offer.submitted",
            offer(json!({"quantityRequested": 2, "itemSubtitle": "Sub"}))
        ),
        Ok(Some(one(
            SUBMITTED,
            vec![
                Some("off_1".into()),
                Some("acc_b".into()),
                Some("cat_1".into()),
                Some("prd_1".into()),
                Some("Card".into()),
                Some("Sub".into()),
                Some("[]".into()),
                None,
                Some("5.00".into()),
                None,
                Some("2".into()),
                Some(AT.into()),
                Some("3".into()),
            ]
        )))
    );
    assert_eq!(
        offers(
            "marketplace.offer.price-updated",
            json!({"offerId": "off_1", "priceAmount": 6.5})
        ),
        Ok(Some(one(
            PRICE,
            vec![
                Some("off_1".into()),
                Some("6.5".into()),
                None,
                Some(AT.into()),
                Some("3".into())
            ]
        )))
    );
    for (kind, status) in [
        ("marketplace.offer.paused", "paused"),
        ("marketplace.offer.resumed", "submitted"),
        ("marketplace.offer.withdrawn", "withdrawn"),
    ] {
        assert_eq!(
            offers(kind, json!({"offerId": "off_1"})),
            Ok(Some(one(STATUS, some(&["off_1", status, "3", AT]))))
        );
    }
}

#[test]
fn payout_readiness_keeps_its_own_time_when_given() {
    let payout = |payload| {
        settlement(&fact(
            "settlement.payout-readiness.recorded",
            "settlement.payout-readiness-acc_s",
            payload,
        ))
    };
    assert_eq!(
        payout(
            json!({"accountId": "acc_s", "status": "ready", "missingRequirements": ["tax"], "recordedAt": "2026-12-02T00:00:00Z"})
        ),
        Ok(Some(one(
            PAYOUT,
            some(&["acc_s", "ready", "[\"tax\"]", "2026-12-02T00:00:00Z", "3"])
        )))
    );
    assert_eq!(
        payout(
            json!({"accountId": "acc_s", "missingRequirements": {"tax": 1}, "recordedAt": null})
        ),
        Ok(Some(one(
            PAYOUT,
            vec![
                Some("acc_s".into()),
                None,
                Some("[]".into()),
                Some(AT.into()),
                Some("3".into())
            ]
        )))
    );
}

#[test]
fn a_payload_that_is_not_an_object_stalls_every_member() {
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(
            lines(CHECKOUT_EVENT_TYPES[0], payload.clone()),
            Err(Stop::Data)
        );
        assert_eq!(
            offers(MARKETPLACE_EVENT_TYPES[0], payload.clone()),
            Err(Stop::Data)
        );
        assert_eq!(
            settlement(&fact(SETTLEMENT_EVENT_TYPES[0], "x", payload.clone())),
            Err(Stop::Data)
        );
    }
    assert_eq!(lines("checkout.sell-list.created", json!(1)), Ok(None));
    assert_eq!(offers("marketplace.offer.expired", json!(1)), Ok(None));
    assert_eq!(
        settlement(&fact("settlement.payout.paid", "x", json!(1))),
        Ok(None)
    );
}

#[test]
fn text_binds_refuse_arrays_and_objects() {
    assert_eq!(
        lines(
            "checkout.sell-list.line-added",
            added(json!({"lineId": ["l"]}))
        ),
        Err(Stop::ArrayBind("lineId"))
    );
    assert_eq!(
        offers("marketplace.offer.paused", json!({"offerId": {"a": 1}})),
        Err(Stop::ObjectBind("offerId"))
    );
    assert_eq!(
        offers(
            "marketplace.offer.accepted",
            offer(json!({"acceptedAt": {"a": 1}}))
        ),
        Err(Stop::ObjectBind("acceptedAt"))
    );
}
