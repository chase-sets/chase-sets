use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const LISTING: &str = "marketplace.listing-lst_1";
const OFFER: &str = "marketplace.offer-off_1";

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

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn planned(kind: &str, stream: &str, data: Value) -> Statement {
    plan(&fact(kind, stream, data)).unwrap().unwrap()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:marketplace:v2"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:pricing.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Pricing's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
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

/// Pricing declares a replay-only group over the two tables, with no revision
/// of its own, and registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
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
    // No explicit name: the worker derives it from the target and projection.
    assert!(subscriptions[0].get("subscriptionName").is_none());
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(
        subscriptions[0]["subscriptionVersion"],
        json!(REPLAY.version)
    );
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("          \"marketplace.pricing-market-input-projection\": () =>\n            buildPricingMarketplaceInputProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// Each statement is the incumbent's template verbatim, bound from the values
/// array the incumbent builds, and the stream id is read as it reads it.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../source-projection.ts");
    let start = source
        .find("export function buildPricingMarketplaceInputProjectionHandlers")
        .unwrap();
    let end = source
        .find("export function buildPricingOrderingInputProjectionHandlers")
        .unwrap();
    let handlers = &source[start..end];
    for sql in [
        OFFER_STATUS_SQL,
        LISTING_CREATED_SQL,
        LISTING_PRICE_SQL,
        LISTING_CAP_SQL,
        LISTING_PUBLISHED_SQL,
        LISTING_PAUSED_SQL,
        LISTING_WITHDRAWN_SQL,
        OFFER_SUBMITTED_SQL,
        OFFER_PRICE_SQL,
        OFFER_ACCEPTED_SQL,
    ] {
        assert_eq!(handlers.matches(&format!("`{sql}`,")).count(), 1, "{sql}");
    }
    let listing = "extractIdFromStreamId(event.streamId, \"marketplace.listing-\")";
    let offer = "extractIdFromStreamId(event.streamId, \"marketplace.offer-\")";
    for (pinned, count) in [
        (
            "        [(event.data as { offerId: string }).offerId, status, event.streamVersion, event.timing.recordedAt],".to_owned(),
            1,
        ),
        ("    \"marketplace.offer.paused\": projectBuyerOfferStatus(\"paused\"),".to_owned(), 1),
        ("    \"marketplace.offer.resumed\": projectBuyerOfferStatus(\"submitted\"),".to_owned(), 1),
        ("    \"marketplace.offer.withdrawn\": projectBuyerOfferStatus(\"withdrawn\"),".to_owned(), 1),
        (
            "        [\n          data.listingId,\n          data.accountId,\n          data.inventoryItemId ?? null,\n          data.catalogItemId,\n          data.productId,\n          data.priceAmount,\n          data.priceCurrencyCode ?? null,\n          data.quantityCap,\n          productGrading(data.productId, data.gradedCard ? \"graded\" : \"raw\"),\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],".to_owned(),
            1,
        ),
        (
            format!("        [\n          {listing},\n          data.priceAmount,\n          data.priceCurrencyCode ?? null,\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],"),
            1,
        ),
        (
            format!("        [\n          {listing},\n          data.quantityCap,\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],"),
            1,
        ),
        (
            format!("        [{listing}, event.timing.recordedAt, event.streamVersion],"),
            2,
        ),
        (
            format!("      [\n        {listing},\n        event.timing.recordedAt,\n        event.streamVersion,\n        reason,\n      ],"),
            1,
        ),
        (
            "    const reason =\n      event.type === \"marketplace.listing.paused\" ? ((event.data as { reason?: string }).reason ?? \"seller\") : null;\n".to_owned(),
            1,
        ),
        ("    \"marketplace.listing.paused\": projectListingOffSale,".to_owned(), 1),
        ("    \"marketplace.listing.auto-unlisted\": projectListingOffSale,".to_owned(), 1),
        ("    \"marketplace.listing.operator-unlisted\": projectListingOffSale,".to_owned(), 1),
        (
            "        [\n          data.offerId,\n          data.buyerAccountId,\n          data.catalogItemId,\n          data.productId,\n          data.priceAmount,\n          data.priceCurrencyCode ?? null,\n          data.quantityRequested,\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],".to_owned(),
            1,
        ),
        (
            format!("        [\n          {offer},\n          data.priceAmount,\n          data.priceCurrencyCode ?? null,\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],"),
            1,
        ),
        (
            "        [\n          data.offerId,\n          data.buyerAccountId,\n          data.sellerAccountId,\n          data.catalogItemId,\n          data.productId,\n          data.priceAmount,\n          data.priceCurrencyCode ?? null,\n          data.quantityRequested,\n          data.acceptedAt,\n          event.streamVersion,\n        ],".to_owned(),
            1,
        ),
        ("db.query(".to_owned(), 10),
        ("await ".to_owned(), 10),
        ("extractIdFromStreamId(".to_owned(), 6),
    ] {
        assert_eq!(handlers.matches(pinned.as_str()).count(), count, "{pinned}");
    }
    let stream_id = include_str!("../../../../../../../../contracts/event-core/stream-id.ts");
    assert_eq!(
        stream_id
            .matches("  if (!streamId.startsWith(prefix)) {\n    throw new Error(")
            .count(),
        1
    );
    assert_eq!(
        stream_id
            .matches("  return streamId.slice(prefix.length);")
            .count(),
        1
    );
}

#[test]
fn a_listing_creation_binds_its_members_grading_time_and_version() {
    let statement = planned(
        LISTING_CREATED,
        "anything",
        json!({
            "listingId": "lst_1",
            "accountId": "acc_1",
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "priceAmount": "12.50",
            "quantityCap": 2,
            "gradedCard": { "grader": "psa" },
        }),
    );
    assert_eq!(statement.sql, LISTING_CREATED_SQL);
    assert_eq!(
        statement.values,
        vec![
            s("lst_1"),
            s("acc_1"),
            None,
            s("cat_1"),
            s("prd_1"),
            s("12.50"),
            None,
            s("2"),
            s("graded"),
            s(AT),
            s("3"),
        ]
    );
}

#[test]
fn grading_keeps_wrapped_products_apart_from_raw_cards() {
    for (id, expected) in [
        (
            "cat_1::dim_seed_form:chc_seed_form_wrapped|dim_seed_condition:-",
            "sealed-wrapper",
        ),
        ("cat_1::dim_seed_form:chc_seed_form_wrapped_other", "raw"),
    ] {
        let data = json!({ "listingId": "lst_1", "productId": id });
        assert_eq!(
            planned(LISTING_CREATED, LISTING, data).values[8],
            s(expected)
        );
    }
}

#[test]
fn grading_follows_javascript_truthiness() {
    let grading = |graded: Option<Value>| {
        let mut data = json!({ "listingId": "lst_1" });
        if let Some(graded) = graded {
            data["gradedCard"] = graded;
        }
        planned(LISTING_CREATED, LISTING, data).values[8].clone()
    };
    for raw in [
        None,
        Some(json!(null)),
        Some(json!(false)),
        Some(json!(0)),
        Some(json!(-0.0)),
        Some(json!("")),
    ] {
        assert_eq!(grading(raw.clone()), s("raw"), "{raw:?}");
    }
    for graded in [
        json!(true),
        json!(1),
        json!(0.5),
        json!("x"),
        json!([]),
        json!({}),
    ] {
        assert_eq!(grading(Some(graded.clone())), s("graded"), "{graded}");
    }
}

#[test]
fn listing_updates_bind_the_stream_listing_first() {
    assert_eq!(
        planned(
            LISTING_PRICE_UPDATED,
            LISTING,
            json!({ "priceAmount": 9.5, "priceCurrencyCode": "USD" })
        ),
        Statement {
            sql: LISTING_PRICE_SQL,
            values: vec![s("lst_1"), s("9.5"), s("USD"), s(AT), s("3")],
        }
    );
    assert_eq!(
        planned(LISTING_CAP_UPDATED, LISTING, json!({ "quantityCap": "4" })).values,
        vec![s("lst_1"), s("4"), s(AT), s("3")]
    );
    for (kind, sql) in [
        (LISTING_PUBLISHED, LISTING_PUBLISHED_SQL),
        (LISTING_WITHDRAWN, LISTING_WITHDRAWN_SQL),
    ] {
        assert_eq!(
            planned(kind, LISTING, json!({ "reason": [1] })),
            Statement {
                sql,
                values: vec![s("lst_1"), s(AT), s("3")],
            }
        );
    }
}

#[test]
fn a_pause_defaults_its_reason_only_when_nullish() {
    for data in [json!({}), json!({ "reason": null })] {
        assert_eq!(
            planned(LISTING_PAUSED, LISTING, data).values,
            vec![s("lst_1"), s(AT), s("3"), s("seller")]
        );
    }
    assert_eq!(
        planned(LISTING_PAUSED, LISTING, json!({ "reason": "" })).values[3],
        s("")
    );
    assert_eq!(
        planned(LISTING_PAUSED, LISTING, json!({ "reason": false })).values[3],
        s("false")
    );
}

#[test]
fn a_removed_listing_is_off_sale_without_a_pause_reason() {
    for kind in [LISTING_AUTO_UNLISTED, LISTING_OPERATOR_UNLISTED] {
        for data in [
            json!({}),
            json!({ "reason": "policy" }),
            json!({ "reason": {} }),
        ] {
            assert_eq!(
                planned(kind, LISTING, data),
                Statement {
                    sql: LISTING_PAUSED_SQL,
                    values: vec![s("lst_1"), s(AT), s("3"), None],
                },
                "{kind}"
            );
        }
    }
}

#[test]
fn offers_bind_in_the_incumbent_order() {
    let offer = json!({
        "offerId": "off_9",
        "buyerAccountId": "buy_1",
        "sellerAccountId": "sel_1",
        "catalogItemId": "cat_1",
        "productId": "prd_1",
        "priceAmount": "3.00",
        "priceCurrencyCode": null,
        "quantityRequested": 1,
        "acceptedAt": "2026-12-02T00:00:00Z",
    });
    assert_eq!(
        planned(OFFER_SUBMITTED, "other", offer.clone()),
        Statement {
            sql: OFFER_SUBMITTED_SQL,
            values: vec![
                s("off_9"),
                s("buy_1"),
                s("cat_1"),
                s("prd_1"),
                s("3.00"),
                None,
                s("1"),
                s(AT),
                s("3"),
            ],
        }
    );
    assert_eq!(
        planned(OFFER_ACCEPTED, "other", offer.clone()),
        Statement {
            sql: OFFER_ACCEPTED_SQL,
            values: vec![
                s("off_9"),
                s("buy_1"),
                s("sel_1"),
                s("cat_1"),
                s("prd_1"),
                s("3.00"),
                None,
                s("1"),
                s("2026-12-02T00:00:00Z"),
                s("3"),
            ],
        }
    );
    assert_eq!(
        planned(OFFER_PRICE_UPDATED, OFFER, offer.clone()).values,
        vec![s("off_1"), s("3.00"), None, s(AT), s("3")]
    );
    for (kind, status) in [
        (OFFER_PAUSED, "paused"),
        (OFFER_RESUMED, "submitted"),
        (OFFER_WITHDRAWN, "withdrawn"),
    ] {
        // The payload's offer, not the stream's.
        assert_eq!(
            planned(kind, "other", offer.clone()),
            Statement {
                sql: OFFER_STATUS_SQL,
                values: vec![s("off_9"), s(status), s("3"), s(AT)],
            }
        );
    }
}

#[test]
fn a_foreign_stream_throws_where_the_incumbent_reads_it() {
    for (kind, stream) in [
        (LISTING_PRICE_UPDATED, OFFER),
        (LISTING_CAP_UPDATED, "marketplace.listings-x"),
        (LISTING_PUBLISHED, ""),
        (LISTING_PAUSED, OFFER),
        (LISTING_AUTO_UNLISTED, OFFER),
        (LISTING_OPERATOR_UNLISTED, "other.listing-x"),
        (LISTING_WITHDRAWN, "other.listing-x"),
        (OFFER_PRICE_UPDATED, LISTING),
    ] {
        assert_eq!(
            plan(&fact(
                kind,
                stream,
                json!({ "priceAmount": [1], "reason": [1] })
            )),
            Err(Stop::Poison("streamId")),
            "{kind}"
        );
    }
    // The other handlers read no stream id.
    for kind in [
        LISTING_CREATED,
        OFFER_SUBMITTED,
        OFFER_ACCEPTED,
        OFFER_PAUSED,
    ] {
        assert!(plan(&fact(kind, "", json!({}))).is_ok(), "{kind}");
    }
}

#[test]
fn array_and_object_binds_and_non_object_payloads_stall() {
    assert_eq!(
        plan(&fact(
            LISTING_CREATED,
            LISTING,
            json!({ "priceAmount": ["1"] })
        )),
        Err(Stop::Bind("priceAmount"))
    );
    assert_eq!(
        plan(&fact(LISTING_PAUSED, LISTING, json!({ "reason": {} }))),
        Err(Stop::Bind("reason"))
    );
    assert_eq!(
        plan(&fact(OFFER_PAUSED, OFFER, json!({ "offerId": [] }))),
        Err(Stop::Bind("offerId"))
    );
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(
            plan(&fact(LISTING_CREATED, LISTING, payload)),
            Err(Stop::Data)
        );
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "marketplace.listing.photos-added",
        "marketplace.offer.expired",
        "",
    ] {
        assert_eq!(plan(&fact(kind, "other", json!(null))), Ok(None));
    }
}
