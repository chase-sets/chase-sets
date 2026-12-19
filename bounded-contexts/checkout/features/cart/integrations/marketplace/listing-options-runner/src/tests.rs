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

fn listing(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    marketplace(&fact(kind, "marketplace.listing-lst_1", payload))
}

fn one(sql: &'static str, values: Vec<Option<String>>, then: Then) -> Plan {
    Plan::Write {
        statements: vec![Statement { sql, values }],
        then,
    }
}

fn edited(stored: Value, kind: &str, payload: Value) -> Result<Value, Stop> {
    let Some(Plan::Evidence {
        listing,
        at,
        edit: change,
    }) = listing(kind, payload)?
    else {
        panic!("not an evidence edit");
    };
    assert_eq!(listing, "lst_1");
    assert_eq!(at.as_deref(), Some(AT));
    Ok(serde_json::from_str(&edit(&stored, &change)?).unwrap())
}

#[test]
fn the_replays_name_the_incumbent_group() {
    for (replay, source, version) in [
        (CATALOG, "catalog", 1),
        (MARKETPLACE, "marketplace", 2),
        (ORDERING, "ordering", 1),
    ] {
        assert!(replay.valid());
        assert_eq!(replay.source, source);
        assert_eq!(replay.version, version);
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{source}:v{version}")
        );
        assert_eq!(replay.lease, LEASE);
        assert_eq!(replay.revision, 3);
    }
    assert_eq!(LEASE, format!("projection-group:checkout.{PROJECTION}"));
    assert_eq!(
        [
            CATALOG.checkpoint,
            MARKETPLACE.checkpoint,
            ORDERING.checkpoint
        ],
        [CATALOG_KEY, MARKETPLACE_KEY, ORDERING_KEY]
    );
}

/// The members are the incumbent subscriptions as Checkout's worker graph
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
    assert_eq!(found.len(), 3);
    for (s, replay, order, types) in [
        (found[0], CATALOG, CATALOG_ORDER, &CATALOG_EVENT_TYPES[..]),
        (
            found[1],
            MARKETPLACE,
            MARKETPLACE_ORDER,
            &MARKETPLACE_EVENT_TYPES[..],
        ),
        (
            found[2],
            ORDERING,
            ORDERING_ORDER,
            &ORDERING_EVENT_TYPES[..],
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

/// The incumbent group truncates its two tables at revision 3 and is
/// required during bootstrap: the reset is ported, bootstrap is not.
#[test]
fn the_group_declares_a_truncating_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    // The incumbent's reset (withCheckoutProductMeasurePublicationReset) clears
    // the Catalog checkpoint's staged parts before it truncates.
    let reset = include_str!("../../marketplace-projection.ts");
    let parts = reset
        .find("await resetProductMeasurePublicationParts(")
        .unwrap();
    let truncate = reset.find("await db.query(`TRUNCATE TABLE ").unwrap();
    assert!(parts < truncate);
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!([MARKETPLACE.source, CATALOG.source, ORDERING.source])
    );
    assert_eq!(groups[0]["projectionRevision"], json!(CATALOG.revision));
}

/// Every statement is the incumbent's text, so an edit there fails here.
#[test]
fn every_statement_is_the_incumbent_text() {
    let handlers = include_str!("../../marketplace-projection.ts");
    for sql in [
        READ_EVIDENCE,
        WRITE_EVIDENCE,
        CREATED,
        PHOTOS_ADDED,
        REQUIREMENTS,
        REPLACE,
        PRICE,
        QUANTITY_CAP,
        PUBLISHED,
        PAUSED,
        WITHDRAWN,
        DISABLED,
        HIDE,
        ENABLED,
        RESTORE,
        CAPACITY_REACHED,
        CAPACITY_CLEARED,
    ] {
        assert_eq!(handlers.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    let supply = include_str!("../../../inventory/inventory-projection.ts");
    assert_eq!(supply.matches(&format!("`{RECOMPUTE}`")).count(), 1);
    // The handler set calls the shared recompute, not a copy of its own.
    assert!(handlers.contains(
        "import { recomputeCheckoutSellerOptionSupply } from \"../inventory/inventory-projection\";"
    ));
}

#[test]
fn a_created_listing_binds_each_member_and_recomputes_its_item() {
    let plan = listing(
        "marketplace.listing.created",
        json!({
            "listingId": "lst_1",
            "accountId": "acc_1",
            "inventoryItemId": "itm_1",
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "productSummary": null,
            "priceAmount": "12.50",
            "quantityCap": 3,
            "productMeasureSnapshot": {"productId": "prd_1", "weight": 1.0},
            "evidenceRequirements": {"evaluatedAt": AT},
            "evidence": [{"photoId": "ph_1"}]
        }),
    );
    assert_eq!(
        plan,
        Ok(Some(one(
            CREATED,
            vec![
                Some("lst_1".into()),
                Some("acc_1".into()),
                Some("prd_1".into()),
                Some("cat_1".into()),
                Some("12.50".into()),
                None,
                Some("3".into()),
                Some("3".into()),
                None,
                Some(r#"{"productId":"prd_1","weight":1}"#.into()),
                Some(AT.into()),
                Some("itm_1".into()),
                Some(format!(r#"{{"evaluatedAt":"{AT}"}}"#)),
                Some(r#"[{"photoId":"ph_1"}]"#.into()),
            ],
            Then::Recompute(Some("itm_1".into())),
        )))
    );
}

#[test]
fn a_created_listing_keeps_only_object_snapshots_and_an_evidence_array() {
    for (snapshot, requirements, evidence, item) in [
        (json!(null), json!("x"), json!({"photoId": 1}), json!("")),
        (json!(false), json!([]), json!("photos"), json!(0)),
        (json!("snapshot"), json!(0), json!(null), json!(null)),
    ] {
        let Ok(Some(Plan::Write { statements, then })) = listing(
            "marketplace.listing.created",
            json!({
                "listingId": "lst_1",
                "productMeasureSnapshot": snapshot,
                "evidenceRequirements": requirements,
                "evidence": evidence,
                "inventoryItemId": item,
            }),
        ) else {
            panic!("no plan");
        };
        let values = &statements[0].values;
        assert_eq!(values[9], None);
        // An empty array is still an object.
        assert_eq!(
            values[12],
            (requirements == json!([])).then(|| "[]".to_owned())
        );
        assert_eq!(values[13].as_deref(), Some("[]"));
        assert_eq!(then, Then::Nothing);
    }
    // A truthy item that is not a string recomputes with its text.
    let Ok(Some(Plan::Write { then, .. })) = listing(
        "marketplace.listing.created",
        json!({"inventoryItemId": 7, "productMeasureSnapshot": []}),
    ) else {
        panic!("no plan");
    };
    assert_eq!(then, Then::Recompute(Some("7".into())));
}

#[test]
fn listing_writes_read_the_listing_from_its_stream() {
    assert_eq!(
        listing(
            "marketplace.listing.price-updated",
            json!({"priceAmount": 4.5})
        ),
        Ok(Some(one(
            PRICE,
            vec![
                Some("lst_1".into()),
                Some("4.5".into()),
                None,
                Some("3".into()),
                Some(AT.into())
            ],
            Then::Nothing
        )))
    );
    assert_eq!(
        listing(
            "marketplace.listing.quantity-cap-updated",
            json!({"quantityCap": true})
        ),
        Ok(Some(one(
            QUANTITY_CAP,
            some(&["lst_1", "true", AT]),
            Then::Nothing
        )))
    );
    assert_eq!(
        listing("marketplace.listing.published", json!({})),
        Ok(Some(one(
            PUBLISHED,
            some(&["lst_1", AT]),
            Then::RecomputeReturned
        )))
    );
    assert_eq!(
        listing("marketplace.listing.paused", json!({})),
        Ok(Some(one(PAUSED, some(&["lst_1", AT]), Then::Nothing)))
    );
    assert_eq!(
        listing("marketplace.listing.withdrawn", json!({})),
        Ok(Some(one(WITHDRAWN, some(&["lst_1", AT]), Then::Nothing)))
    );
    assert_eq!(
        listing(
            "marketplace.listing.photos-added",
            json!({"evidence": [1, {"b": 2.50}]})
        ),
        Ok(Some(one(
            PHOTOS_ADDED,
            some(&["lst_1", "[1,{\"b\":2.5}]", AT]),
            Then::Nothing
        )))
    );
    for kind in MARKETPLACE_EVENT_TYPES
        .iter()
        .filter(|k| k.starts_with("marketplace.listing.") && **k != "marketplace.listing.created")
    {
        assert_eq!(
            marketplace(&fact(
                kind,
                "marketplace.listings-lst_1",
                json!({"orderedPhotoIds": []})
            )),
            Err(Stop::Poison("streamId")),
            "{kind}"
        );
    }
    // Created reads the listing id from its payload, whatever its stream.
    assert!(matches!(
        marketplace(&fact("marketplace.listing.created", "other-1", json!({}))),
        Ok(Some(Plan::Write { .. }))
    ));
}

#[test]
fn refreshed_requirements_bind_their_json_or_null_when_omitted() {
    for (payload, bound) in [
        (json!({}), None),
        (json!({"evidenceRequirements": null}), Some("null")),
        (json!({"evidenceRequirements": "x"}), Some("\"x\"")),
        (
            json!({"evidenceRequirements": {"a": [1.0]}}),
            Some("{\"a\":[1]}"),
        ),
    ] {
        assert_eq!(
            listing(
                "marketplace.listing.evidence-requirements-refreshed",
                payload
            ),
            Ok(Some(one(
                REQUIREMENTS,
                vec![
                    Some("lst_1".into()),
                    bound.map(str::to_owned),
                    Some(AT.into())
                ],
                Then::Nothing
            )))
        );
    }
}

#[test]
fn availability_latches_then_flips_the_sellers_options() {
    for (kind, latch, follow) in [
        (
            "marketplace.seller-listing-availability.disabled",
            DISABLED,
            HIDE,
        ),
        (
            "marketplace.seller-listing-availability.enabled",
            ENABLED,
            RESTORE,
        ),
    ] {
        assert_eq!(
            marketplace(&fact(
                kind,
                "marketplace.seller-listing-availability-acc_1",
                json!({"accountId": "acc_1"})
            )),
            Ok(Some(one(
                latch,
                some(&["acc_1", "3", AT]),
                Then::Latched(Statement {
                    sql: follow,
                    values: some(&["acc_1", AT])
                })
            )))
        );
    }
}

#[test]
fn ordering_capacity_marks_the_sellers_options() {
    for (kind, sql) in [
        ("ordering.seller-capacity.reached", CAPACITY_REACHED),
        ("ordering.seller-capacity.cleared", CAPACITY_CLEARED),
    ] {
        assert_eq!(
            ordering(&fact(
                kind,
                "ordering.seller-capacity-acc_1",
                json!({"accountId": "acc_1"})
            )),
            Ok(Some(one(sql, some(&["acc_1", AT]), Then::Nothing)))
        );
        assert_eq!(
            ordering(&fact(kind, "x", json!({"accountId": ["acc_1"]}))),
            Err(Stop::ArrayBind("accountId"))
        );
    }
    assert_eq!(
        ordering(&fact("ordering.order.placed", "x", json!(1))),
        Ok(None)
    );
}

#[test]
fn a_payload_that_is_not_an_object_stalls_every_member() {
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(
            listing(MARKETPLACE_EVENT_TYPES[0], payload.clone()),
            Err(Stop::Data)
        );
        assert_eq!(
            ordering(&fact(ORDERING_EVENT_TYPES[0], "x", payload.clone())),
            Err(Stop::Data)
        );
        for kind in CATALOG_EVENT_TYPES {
            assert_eq!(catalog(&fact(kind, "x", payload.clone())), Err(Stop::Data));
        }
    }
    assert_eq!(
        catalog(&fact(CATALOG_EVENT_TYPES[0], "x", json!({}))),
        Ok(true)
    );
    assert_eq!(
        catalog(&fact("catalog.catalog-item.created", "x", json!(1))),
        Ok(false)
    );
    assert_eq!(listing("marketplace.listing.relisted", json!(1)), Ok(None));
}

#[test]
fn text_binds_refuse_arrays_and_objects() {
    assert_eq!(
        listing("marketplace.listing.created", json!({"listingId": ["l"]})),
        Err(Stop::ArrayBind("listingId"))
    );
    assert_eq!(
        listing(
            "marketplace.listing.created",
            json!({"priceAmount": {"a": 1}})
        ),
        Err(Stop::ObjectBind("priceAmount"))
    );
    assert_eq!(
        listing(
            "marketplace.listing.created",
            json!({"inventoryItemId": {"a": 1}})
        ),
        Err(Stop::ObjectBind("inventoryItemId"))
    );
    assert_eq!(
        marketplace(&fact(
            "marketplace.seller-listing-availability.enabled",
            "x",
            json!({"accountId": {"a": 1}})
        )),
        Err(Stop::ObjectBind("accountId"))
    );
}

#[test]
fn a_resolved_fact_replaces_from_its_products_array() {
    let replace = resolved(
        json!({"catalogItemId": "cat_1", "products": [{"productId": "p", "g": 2.0}]})
            .as_object()
            .unwrap(),
        AT,
    )
    .unwrap();
    assert_eq!(replace.sql, REPLACE);
    assert_eq!(replace.values[0].as_deref(), Some("cat_1"));
    assert_eq!(replace.values[2].as_deref(), Some(AT));
    // jsonb ignores key order; the number is rendered as JavaScript does.
    let products = replace.values[1].as_deref().unwrap();
    assert!(products.contains("\"g\":2,") || products.contains("\"g\":2}"));
    assert_eq!(
        serde_json::from_str::<Value>(products).unwrap(),
        json!([{"productId": "p", "g": 2}])
    );
    assert_eq!(
        resolved(
            json!({"catalogItemId": 5, "products": {"productId": "p"}})
                .as_object()
                .unwrap(),
            AT
        ),
        Ok(Statement {
            sql: REPLACE,
            values: some(&["5", "[]", AT])
        })
    );
    assert_eq!(
        resolved(json!({"catalogItemId": ["c"]}).as_object().unwrap(), AT),
        Err(Stop::ArrayBind("catalogItemId"))
    );
}

#[test]
fn a_classified_photo_takes_the_members_and_loses_omitted_ones() {
    let stored = json!([
        {"photoId": "a", "slotId": "old", "viewKind": "front", "url": "u"},
        {"photoId": "b", "slotId": "keep"},
        "loose",
        7
    ]);
    assert_eq!(
        edited(
            stored,
            "marketplace.listing.photo-classified",
            json!({"photoId": "a", "slotId": null, "altText": {"t": 1}})
        ),
        Ok(json!([
            {"photoId": "a", "slotId": null, "altText": {"t": 1}, "url": "u"},
            {"photoId": "b", "slotId": "keep"},
            "loose",
            7
        ]))
    );
}

#[test]
fn photo_ids_compare_strictly() {
    let stored = json!([{"photoId": 1}, {"photoId": "1"}, {"photoId": null}, {"url": "none"}, {"photoId": {"x": 1}}]);
    // A number matches an equal number, never its string.
    assert_eq!(
        edited(
            stored.clone(),
            "marketplace.listing.photo-removed",
            json!({"photoId": 1.0})
        ),
        Ok(
            json!([{"photoId": 1, "status": "removed"}, {"photoId": "1"}, {"photoId": null}, {"url": "none"}, {"photoId": {"x": 1}}])
        )
    );
    // An omitted id is undefined, which a photo without an id matches; null only matches null.
    assert_eq!(
        edited(
            stored.clone(),
            "marketplace.listing.photo-removed",
            json!({})
        ),
        Ok(
            json!([{"photoId": 1}, {"photoId": "1"}, {"photoId": null}, {"url": "none", "status": "removed"}, {"photoId": {"x": 1}}])
        )
    );
    assert_eq!(
        edited(
            stored.clone(),
            "marketplace.listing.photo-removed",
            json!({"photoId": null})
        ),
        Ok(
            json!([{"photoId": 1}, {"photoId": "1"}, {"photoId": null, "status": "removed"}, {"url": "none"}, {"photoId": {"x": 1}}])
        )
    );
    // Separately parsed objects are never equal.
    assert_eq!(
        edited(
            stored.clone(),
            "marketplace.listing.photo-removed",
            json!({"photoId": {"x": 1}})
        ),
        Ok(stored)
    );
}

#[test]
fn a_replaced_photo_is_marked_and_its_replacement_appended() {
    assert_eq!(
        edited(
            json!([{"photoId": "a"}, {"photoId": "b"}]),
            "marketplace.listing.photo-replaced",
            json!({"replacedPhotoId": "a", "photo": {"photoId": "c"}})
        ),
        Ok(json!([{"photoId": "a", "status": "replaced"}, {"photoId": "b"}, {"photoId": "c"}]))
    );
    // An omitted photo is appended as null; nothing stored is still an edit of none.
    assert_eq!(
        edited(
            json!({"not": "an array"}),
            "marketplace.listing.photo-replaced",
            json!({"replacedPhotoId": "a"})
        ),
        Ok(json!([null]))
    );
}

#[test]
fn reordered_photos_take_the_last_index_of_their_string_id() {
    assert_eq!(
        edited(
            json!([{"photoId": "a"}, {"photoId": 2}, {"photoId": "c", "sortOrder": 9}, {"photoId": [1, null, [2, 3]]}, {"photoId": true}]),
            "marketplace.listing.photos-reordered",
            json!({"orderedPhotoIds": ["c", 2, "a", "2", "c", "1,,2,3", "true"]})
        ),
        Ok(json!([
            {"photoId": "a", "sortOrder": 2},
            {"photoId": 2, "sortOrder": 3},
            {"photoId": "c", "sortOrder": 4},
            {"photoId": [1, null, [2, 3]], "sortOrder": 5},
            {"photoId": true, "sortOrder": 6}
        ]))
    );
    for ids in [json!(null), json!("a"), json!({"0": "a"})] {
        assert_eq!(
            listing(
                "marketplace.listing.photos-reordered",
                json!({"orderedPhotoIds": ids})
            ),
            Err(Stop::Poison("orderedPhotoIds"))
        );
    }
    assert_eq!(
        listing("marketplace.listing.photos-reordered", json!({})),
        Err(Stop::Poison("orderedPhotoIds"))
    );
}

#[test]
fn a_null_photo_throws_and_a_matched_loose_photo_stalls() {
    for kind in [
        "marketplace.listing.photo-classified",
        "marketplace.listing.photo-replaced",
        "marketplace.listing.photo-removed",
    ] {
        assert_eq!(
            edited(
                json!([{"photoId": "a"}, null]),
                kind,
                json!({"photoId": "z", "replacedPhotoId": "z"})
            ),
            Err(Stop::Poison("evidence"))
        );
        // A loose photo has no id, so it matches an omitted one.
        assert_eq!(edited(json!(["loose"]), kind, json!({})), Err(Stop::Spread));
        assert_eq!(
            edited(
                json!(["loose", 0, [1]]),
                kind,
                json!({"photoId": "z", "replacedPhotoId": "z"})
            )
            .map(|v| v[0].clone()),
            Ok(json!("loose"))
        );
    }
    assert_eq!(
        edited(
            json!([null]),
            "marketplace.listing.photos-reordered",
            json!({"orderedPhotoIds": []})
        ),
        Err(Stop::Poison("evidence"))
    );
    // String(undefined) is "undefined".
    assert_eq!(
        edited(
            json!([3]),
            "marketplace.listing.photos-reordered",
            json!({"orderedPhotoIds": ["undefined"]})
        ),
        Err(Stop::Spread)
    );
}

#[test]
fn string_renders_as_javascript_does() {
    assert_eq!(string(None), "undefined");
    assert_eq!(string(Some(&json!(null))), "null");
    assert_eq!(string(Some(&json!(1e21))), "1e+21");
    assert_eq!(string(Some(&json!(0.1))), "0.1");
    assert_eq!(string(Some(&json!(-0.0))), "0");
    assert_eq!(string(Some(&json!(false))), "false");
    assert_eq!(string(Some(&json!("s"))), "s");
    assert_eq!(
        string(Some(&json!([1, null, "a", [2, [3]], {}]))),
        "1,,a,2,3,[object Object]"
    );
    assert_eq!(string(Some(&json!({"a": 1}))), "[object Object]");
}
