use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const HANDLERS: &str = include_str!("../../supply-projection.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.listing-lst_1".into(),
        version: 4,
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

fn planned(kind: &str, data: Value) -> Plan {
    marketplace(&fact(kind, data)).unwrap().unwrap()
}

fn runs(statements: Vec<(&'static str, Vec<Option<String>>)>) -> Plan {
    Plan {
        statements: statements
            .into_iter()
            .map(|(sql, values)| Statement { sql, values })
            .collect(),
        reconcile: None,
    }
}

const MEMBERS: [(Replay, u32, &[&str]); 2] = [
    (MARKETPLACE, MARKETPLACE_ORDER, &MARKETPLACE_EVENT_TYPES),
    (CATALOG, CATALOG_ORDER, &CATALOG_EVENT_TYPES),
];

#[test]
fn the_replays_name_the_incumbent_group() {
    for (replay, _, _) in MEMBERS {
        assert!(replay.valid());
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        assert_eq!(replay.lease, LEASE);
        assert_eq!(replay.revision, 1);
    }
    assert_eq!(LEASE, format!("projection-group:ordering.{PROJECTION}"));
}

/// The members are the incumbent subscriptions as Ordering's worker graph
/// declares them, so a change there fails here.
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
    assert_eq!(found.len(), MEMBERS.len());
    for (replay, order, types) in MEMBERS {
        let s = found
            .iter()
            .find(|s| s["sourceContextName"] == json!(replay.source))
            .unwrap();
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

/// Ordering declares a replay-only group at revision 1 that owns the listing
/// table alone, and hands both sources one handler set whose capacity facts
/// reconcile the seller's signal.
#[test]
fn the_context_declares_the_group_and_index_wires_the_signal() {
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    // Revision 1 is the default of a group that declares none.
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!([MARKETPLACE.source, CATALOG.source])
    );
    let index = include_str!("../../../../../../index.ts");
    for wiring in [
        "    const marketplaceSupplyHandlers = buildOrderingMarketplaceSupplyProjectionHandlers(services.db, {\n      onSellerOrderCapacityChanged: ({ sellerAccountId, context }) =>\n        services.orders.reconcileSellerOrderCapacitySignal(sellerAccountId, context),\n    });\n",
        "          \"marketplace.ordering-marketplace-supply-input-projection\": () => marketplaceSupplyHandlers,\n",
        "          \"catalog.ordering-marketplace-supply-input-projection\": () => marketplaceSupplyHandlers,\n",
    ] {
        assert_eq!(index.matches(wiring).count(), 1, "{wiring}");
    }
}

const LISTING: &str = r#"event.streamId.replace("marketplace.listing-", "")"#;
const AT_JS: &str = "event.timing.recordedAt";
const FEE_LOCKS: &str = "JSON.stringify(Array.isArray(data.feeLocks) ? data.feeLocks : [])";

/// The incumbent's handler for a type, from its name to its end.
fn handler(kind: &str) -> &'static str {
    let start = HANDLERS
        .find(&format!("\n    \"{kind}\": async (event) => {{\n"))
        .unwrap();
    let end = HANDLERS[start..].find("\n    },\n").unwrap();
    &HANDLERS[start..start + end]
}

/// `db.query(sql, [binds])` as Prettier breaks it: on one line, or one bind a
/// line.
fn query(db: &str, sql: &str, binds: &[&str], one_line: bool) -> String {
    let binds = if one_line {
        format!("[{}]", binds.join(", "))
    } else {
        format!(
            "[\n          {},\n        ]",
            binds.join(",\n          ")
        )
    };
    format!("      await {db}.query(\n        `{sql}`,\n        {binds},\n      );")
}

/// Each statement, its binds and their order are the incumbent's text, in the
/// handler of the type this port runs it for, and no handler runs another.
#[test]
fn every_statement_and_bind_is_the_incumbent_text() {
    let terms = [
        "data.termsScheduleId",
        "data.termsAgreementId",
        "data.termsResolvedAt",
        FEE_LOCKS,
    ];
    let fees = [
        "data.marketplaceSalesFeeUnitAmount",
        "data.sellerNetUnitAmount",
        "data.shippingAllowancePercentageBps ?? 500",
    ];
    let limits = [
        "data.purchaseLimits?.maxUnitsPerOrder ?? null",
        "data.purchaseLimits?.maxUnitsPerDay ?? null",
        "data.purchaseLimits?.maxUnitsPerCustomerAccount ?? null",
    ];
    let price = [
        "data.priceAmount",
        "data.priceCurrencyCode ?? null",
        "event.streamVersion",
    ];
    let created: Vec<&str> = [
        "data.listingId",
        "data.accountId",
        "data.inventoryItemId",
        "data.catalogItemId",
        "data.productId",
        "data.itemTitle",
        "data.itemSubtitle",
        "JSON.stringify(Array.isArray(data.selectedOptions) ? data.selectedOptions : [])",
        "data.productSummary",
        "data.productMeasureSnapshot && typeof data.productMeasureSnapshot === \"object\"\n            ? JSON.stringify(data.productMeasureSnapshot)\n            : null",
        "data.gradedCard && typeof data.gradedCard === \"object\" ? JSON.stringify(data.gradedCard) : null",
        "data.storageLocationName",
        "data.shipFromCode",
        "JSON.stringify(data.shipFromAddress)",
    ]
    .into_iter()
    .chain(price)
    .chain(fees)
    .chain(terms)
    .chain(["data.quantityCap"])
    .chain(limits)
    .chain([AT_JS])
    .collect();
    let priced: Vec<&str> = [LISTING]
        .into_iter()
        .chain(price)
        .chain(fees)
        .chain(terms)
        .chain([AT_JS])
        .collect();
    let capped: Vec<&str> = [LISTING, "data.quantityCap"]
        .into_iter()
        .chain(fees)
        .chain(terms)
        .chain(["hasPurchaseLimits"])
        .chain(limits)
        .chain([AT_JS])
        .collect();
    let limited = [
        LISTING,
        "data.purchaseLimits.maxUnitsPerOrder",
        "data.purchaseLimits.maxUnitsPerDay",
        "data.purchaseLimits.maxUnitsPerCustomerAccount",
        AT_JS,
    ];
    let certified = [LISTING, "event.data.certificationNumber", AT_JS];
    let moved = [LISTING, AT_JS];
    let account = ["data.accountId", AT_JS];
    let capacity = ["data.accountId", "data.maxOpenOrders", AT_JS];
    type Expected<'a> = (&'a str, bool, Vec<(&'a str, &'a [&'a str])>);
    let expected: [Expected<'_>; 12] = [
        (CREATED, false, vec![(CREATED_SQL, &created)]),
        (PRICE_UPDATED, false, vec![(PRICE_SQL, &priced)]),
        (
            QUANTITY_CAP_UPDATED,
            false,
            vec![(QUANTITY_CAP_SQL, &capped)],
        ),
        (
            PURCHASE_LIMITS_UPDATED,
            false,
            vec![(PURCHASE_LIMITS_SQL, &limited)],
        ),
        (
            CERTIFICATION_SET,
            true,
            vec![(CERTIFICATION_SQL, &certified)],
        ),
        (PUBLISHED, true, vec![(PUBLISHED_SQL, &moved)]),
        (PAUSED, true, vec![(PAUSED_SQL, &moved)]),
        (WITHDRAWN, true, vec![(WITHDRAWN_SQL, &moved)]),
        (
            DISABLED,
            true,
            vec![(DISABLED_SQL, &account), (HIDE_SQL, &account)],
        ),
        (
            ENABLED,
            true,
            vec![(ENABLED_SQL, &account), (RESTORE_SQL, &account)],
        ),
        (CAPACITY_SET, true, vec![(CAPACITY_SET_SQL, &capacity)]),
        (
            CAPACITY_CLEARED,
            true,
            vec![(CAPACITY_CLEARED_SQL, &account)],
        ),
    ];
    for (kind, one_line, statements) in expected {
        let text = handler(kind);
        let queries: Vec<String> = statements
            .iter()
            .map(|(sql, binds)| query("db", sql, binds, one_line))
            .collect();
        assert!(text.contains(&queries.join("\n")), "{kind}");
        assert_eq!(text.matches(".query(").count(), statements.len(), "{kind}");
        // Only the capacity facts reconcile, after their row, with the fact's
        // own context.
        let signals = text.matches("options.").count();
        if [CAPACITY_SET, CAPACITY_CLEARED].contains(&kind) {
            assert!(text.ends_with(&format!(
                "{}\n      await options.onSellerOrderCapacityChanged?.({{\n        sellerAccountId: data.accountId,\n        context: {{ tenantId: event.tenantId, audit: event.audit, trace: event.trace }} as EventStoreContext,\n      }});",
                queries[0]
            )));
            assert_eq!(signals, 1, "{kind}");
        } else {
            assert_eq!(signals, 0, "{kind}");
        }
    }
    assert!(
        handler(QUANTITY_CAP_UPDATED)
            .contains("      const hasPurchaseLimits = data.purchaseLimits !== undefined;\n")
    );
    // The Catalog facts go through the shared staging, then this replacement.
    let replace = query(
        "projectionDb",
        REPLACE_SQL,
        &[
            "data.catalogItemId",
            "JSON.stringify(Array.isArray(data.products) ? data.products : [])",
            AT_JS,
        ],
        false,
    );
    assert_eq!(
        HANDLERS
            .matches(&format!(
                "    ...buildProductMeasurePublicationHandlers(db, measurePublicationCheckpointKey, async (event, context) => {{\n      const projectionDb = resolveProjectionDb(context, db);\n      const data = event.data as CatalogProductMeasuresResolvedProjectionPayload;\n\n{replace}\n    }}),\n"
            ))
            .count(),
        1
    );
}

fn listed(extra: Value) -> Value {
    let mut data = json!({
        "listingId": "lst_1",
        "accountId": "acc_1",
        "inventoryItemId": "itm_1",
        "catalogItemId": "cat_1",
        "productId": "prd_1",
        "itemTitle": "Card",
        "itemSubtitle": null,
        "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }],
        "productSummary": "Foil",
        "productMeasureSnapshot": { "productId": "prd_1", "weight": 1.0 },
        "gradedCard": { "certificationNumber": "1" },
        "storageLocationName": "Shelf",
        "shipFromCode": "ship",
        "shipFromAddress": { "name": "A", "line2": null },
        "priceAmount": "4.50",
        "priceCurrencyCode": "USD",
        "marketplaceSalesFeeUnitAmount": "0.45",
        "sellerNetUnitAmount": 4.05,
        "shippingAllowancePercentageBps": 0,
        "termsScheduleId": "sch_1",
        "termsAgreementId": "agr_1",
        "termsResolvedAt": AT,
        "feeLocks": [{ "kind": "founder" }],
        "quantityCap": 3,
        "purchaseLimits": { "maxUnitsPerOrder": 1, "maxUnitsPerDay": 2, "maxUnitsPerCustomerAccount": 3 }
    });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

#[test]
fn a_created_listing_binds_every_member() {
    assert_eq!(
        planned(CREATED, listed(json!({ "extra": [1] }))),
        runs(vec![(
            CREATED_SQL,
            vec![
                s("lst_1"),
                s("acc_1"),
                s("itm_1"),
                s("cat_1"),
                s("prd_1"),
                s("Card"),
                None,
                s(r#"[{"dimensionId":"d","optionId":"o"}]"#),
                s("Foil"),
                s(r#"{"productId":"prd_1","weight":1}"#),
                s(r#"{"certificationNumber":"1"}"#),
                s("Shelf"),
                s("ship"),
                s(r#"{"line2":null,"name":"A"}"#),
                s("4.50"),
                s("USD"),
                s("4"),
                s("0.45"),
                s("4.05"),
                s("0"),
                s("sch_1"),
                s("agr_1"),
                s(AT),
                s(r#"[{"kind":"founder"}]"#),
                s("3"),
                s("1"),
                s("2"),
                s("3"),
                s(AT),
            ]
        )])
    );
}

#[test]
fn a_created_listing_takes_each_fallback() {
    let mut bare = vec![None; 29];
    bare[7] = s("[]");
    bare[16] = s("4");
    bare[19] = s("500");
    bare[23] = s("[]");
    bare[28] = s(AT);
    // Nothing at all; the address, undefined, binds NULL.
    assert_eq!(
        planned(CREATED, json!({})),
        runs(vec![(CREATED_SQL, bare.clone())])
    );
    // A null address is JSON's null, and the other shapes are not what each
    // member keeps.
    bare[13] = s("null");
    for odd in [json!("x"), json!(7), json!(false), json!(null)] {
        assert_eq!(
            planned(
                CREATED,
                json!({
                    "shipFromAddress": null,
                    "selectedOptions": odd,
                    "productMeasureSnapshot": odd,
                    "gradedCard": odd,
                    "shippingAllowancePercentageBps": null,
                    "feeLocks": odd,
                    "purchaseLimits": odd,
                })
            ),
            runs(vec![(CREATED_SQL, bare.clone())]),
            "{odd}"
        );
    }
    // `typeof [] === "object"`; an object is no array.
    let Statement { values, .. } = &planned(
        CREATED,
        json!({ "productMeasureSnapshot": [1], "selectedOptions": { "0": 1 }, "purchaseLimits": [1] }),
    )
    .statements[0];
    assert_eq!(
        [&values[7], &values[9], &values[25]],
        [&s("[]"), &s("[1]"), &None]
    );
}

#[test]
fn a_listing_is_repriced_capped_limited_and_certified() {
    assert_eq!(
        planned(PRICE_UPDATED, listed(json!({}))),
        runs(vec![(
            PRICE_SQL,
            vec![
                s("lst_1"),
                s("4.50"),
                s("USD"),
                s("4"),
                s("0.45"),
                s("4.05"),
                s("0"),
                s("sch_1"),
                s("agr_1"),
                s(AT),
                s(r#"[{"kind":"founder"}]"#),
                s(AT),
            ]
        )])
    );
    let capped = |limits: [Option<String>; 4]| {
        let mut values = vec![
            s("lst_1"),
            s("3"),
            s("0.45"),
            s("4.05"),
            s("0"),
            s("sch_1"),
            s("agr_1"),
            s(AT),
            s(r#"[{"kind":"founder"}]"#),
        ];
        values.extend(limits);
        values.push(s(AT));
        runs(vec![(QUANTITY_CAP_SQL, values)])
    };
    assert_eq!(
        planned(QUANTITY_CAP_UPDATED, listed(json!({}))),
        capped([s("true"), s("1"), s("2"), s("3")])
    );
    // Limits stored as null are named, so they clear; absent ones are kept.
    assert_eq!(
        planned(
            QUANTITY_CAP_UPDATED,
            listed(json!({ "purchaseLimits": null }))
        ),
        capped([s("true"), None, None, None])
    );
    let mut absent = listed(json!({}));
    absent.as_object_mut().unwrap().remove("purchaseLimits");
    assert_eq!(
        planned(QUANTITY_CAP_UPDATED, absent),
        capped([s("false"), None, None, None])
    );
    assert_eq!(
        planned(
            PURCHASE_LIMITS_UPDATED,
            json!({ "purchaseLimits": { "maxUnitsPerOrder": 5, "maxUnitsPerDay": null } })
        ),
        runs(vec![(
            PURCHASE_LIMITS_SQL,
            vec![s("lst_1"), s("5"), None, None, s(AT)]
        )])
    );
    // A value with no such members has none; null and undefined throw.
    assert_eq!(
        planned(PURCHASE_LIMITS_UPDATED, json!({ "purchaseLimits": "x" })),
        runs(vec![(
            PURCHASE_LIMITS_SQL,
            vec![s("lst_1"), None, None, None, s(AT)]
        )])
    );
    for payload in [json!({}), json!({ "purchaseLimits": null })] {
        assert_eq!(
            marketplace(&fact(PURCHASE_LIMITS_UPDATED, payload)),
            Err(Stop::Poison)
        );
    }
    assert_eq!(
        planned(CERTIFICATION_SET, json!({ "certificationNumber": 42 })),
        runs(vec![(CERTIFICATION_SQL, vec![s("lst_1"), s("42"), s(AT)])])
    );
}

#[test]
fn a_listing_is_published_paused_and_withdrawn() {
    for (kind, sql) in [
        (PUBLISHED, PUBLISHED_SQL),
        (PAUSED, PAUSED_SQL),
        (WITHDRAWN, WITHDRAWN_SQL),
    ] {
        assert_eq!(
            planned(kind, json!({ "listingId": "lst_other" })),
            runs(vec![(sql, vec![s("lst_1"), s(AT)])])
        );
    }
}

/// `String.prototype.replace` with a string: the first occurrence, wherever it
/// is, and an unchanged id where there is none.
#[test]
fn a_listing_id_is_the_stream_without_its_first_prefix() {
    for (stream, listing) in [
        ("marketplace.listings-lst_1", "marketplace.listings-lst_1"),
        ("marketplace.listing-", ""),
        ("x-marketplace.listing-lst_1", "x-lst_1"),
        (
            "marketplace.listing-marketplace.listing-lst_1",
            "marketplace.listing-lst_1",
        ),
    ] {
        let row = Fact {
            stream: stream.into(),
            ..fact(PAUSED, json!({}))
        };
        assert_eq!(
            marketplace(&row),
            Ok(Some(runs(vec![(PAUSED_SQL, vec![s(listing), s(AT)])])))
        );
    }
}

#[test]
fn availability_latches_the_seller_then_its_listings() {
    for (kind, latch, listings) in [
        (DISABLED, DISABLED_SQL, HIDE_SQL),
        (ENABLED, ENABLED_SQL, RESTORE_SQL),
    ] {
        let values = vec![s("acc_1"), s(AT)];
        assert_eq!(
            planned(kind, json!({ "accountId": "acc_1" })),
            runs(vec![(latch, values.clone()), (listings, values)])
        );
    }
}

#[test]
fn a_capacity_fact_reconciles_its_seller() {
    for (kind, sql, values) in [
        (
            CAPACITY_SET,
            CAPACITY_SET_SQL,
            vec![s("acc_1"), s("0"), s(AT)],
        ),
        (
            CAPACITY_CLEARED,
            CAPACITY_CLEARED_SQL,
            vec![s("acc_1"), s(AT)],
        ),
    ] {
        assert_eq!(
            planned(kind, json!({ "accountId": "acc_1", "maxOpenOrders": 0 })),
            Plan {
                statements: vec![Statement {
                    sql,
                    values: values.clone()
                }],
                reconcile: s("acc_1"),
            }
        );
        // The row refuses an absent seller, before any signal.
        let absent = planned(kind, json!({ "maxOpenOrders": 0 }));
        assert_eq!(absent.reconcile, None);
        assert_eq!(absent.statements[0].values[0], None);
        // A blank one passes the row; the signal refuses it.
        assert_eq!(planned(kind, json!({ "accountId": " " })).reconcile, s(" "));
        // The signal's `trim` throws on anything else.
        for seller in [json!(7), json!(true), json!(["acc_1"]), json!({ "a": 1 })] {
            assert_eq!(
                marketplace(&fact(kind, json!({ "accountId": seller }))),
                Err(Stop::Poison)
            );
        }
    }
}

#[test]
fn a_measure_fact_replaces_its_items_snapshots() {
    let Value::Object(data) = json!({ "catalogItemId": "cat_1", "products": [{ "weight": 1.50 }] })
    else {
        unreachable!()
    };
    assert_eq!(
        resolved(&data, AT),
        Ok(Statement {
            sql: REPLACE_SQL,
            values: vec![s("cat_1"), s(r#"[{"weight":1.5}]"#), s(AT)],
        })
    );
    // Products that are no array replace with none.
    for products in [None, Some(&json!({ "0": 1 })), Some(&json!(null))] {
        assert_eq!(
            replacement(s("cat_1"), products, AT).values,
            vec![s("cat_1"), s("[]"), s(AT)]
        );
    }
    for kind in CATALOG_EVENT_TYPES {
        assert_eq!(catalog(&fact(kind, json!({}))), Ok(true));
        assert_eq!(catalog(&fact(kind, json!([]))), Err(Stop::Data));
    }
    assert_eq!(catalog(&fact(CREATED, json!(1))), Ok(false));
}

/// An array or object bound where the incumbent binds a scalar stalls the
/// group rather than bind a different text.
#[test]
fn a_member_with_no_scalar_text_stalls() {
    for (kind, data, key) in [
        (CREATED, json!({ "listingId": ["l"] }), "listingId"),
        (CREATED, json!({ "productSummary": {} }), "productSummary"),
        (
            CREATED,
            json!({ "purchaseLimits": { "maxUnitsPerDay": [1] } }),
            "maxUnitsPerDay",
        ),
        (PRICE_UPDATED, json!({ "priceAmount": [] }), "priceAmount"),
        (
            QUANTITY_CAP_UPDATED,
            json!({ "shippingAllowancePercentageBps": {} }),
            "shippingAllowancePercentageBps",
        ),
        (
            CERTIFICATION_SET,
            json!({ "certificationNumber": [1] }),
            "certificationNumber",
        ),
        (DISABLED, json!({ "accountId": {} }), "accountId"),
        (
            CAPACITY_SET,
            json!({ "accountId": "a", "maxOpenOrders": [1] }),
            "maxOpenOrders",
        ),
    ] {
        assert_eq!(
            marketplace(&fact(kind, data)),
            Err(Stop::Coercion(key)),
            "{kind}"
        );
    }
}

#[test]
fn other_types_pass_by_and_a_payload_must_be_an_object() {
    for kind in ["marketplace.offer.accepted", "marketplace.listing.archived"] {
        assert_eq!(marketplace(&fact(kind, json!(1))), Ok(None));
    }
    for kind in MARKETPLACE_EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(marketplace(&fact(kind, payload)), Err(Stop::Data));
        }
    }
}
