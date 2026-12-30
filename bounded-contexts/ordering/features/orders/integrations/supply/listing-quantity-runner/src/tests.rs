use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const HANDLERS: &str = include_str!("../../listing-quantity-reaction.ts");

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

type Run = (&'static str, Vec<Option<String>>);

fn planned(kind: &str, data: Value) -> Vec<Run> {
    let plan = plan(&fact(kind, data)).unwrap();
    plan.into_iter().map(|s| (s.sql, s.values)).collect()
}

fn offers(quantity: Option<String>, follows: Option<String>) -> Run {
    (QUANTITY_SQL, vec![s("lst_1"), quantity, follows, s("4")])
}

fn counted(order: &str) -> Run {
    (COUNTED_SQL, vec![s(order), s("lst_1")])
}

fn ready() -> Run {
    (READY_SQL, vec![s(AT)])
}

const MEMBERS: [(Replay, u32, &[&str]); 2] = [
    (MARKETPLACE, MARKETPLACE_ORDER, &MARKETPLACE_EVENT_TYPES),
    (ORDERING, ORDERING_ORDER, &ORDERING_EVENT_TYPES),
];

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
        assert!(replay.valid());
        assert_eq!((replay.lease, replay.revision), (LEASE, 1));
        let s = found
            .iter()
            .find(|s| s["sourceContextName"] == json!(replay.source))
            .unwrap();
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("reaction"));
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
        let handled: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
        assert_eq!(handled.len(), types.len());
        assert!(handled.iter().all(|kind| types.contains(&kind.as_str())));
    }
}

/// Ordering declares a replay-only reaction at revision 1 that owns the three
/// tables, and hands both sources one handler set.
#[test]
fn the_context_declares_the_group_and_index_wires_it() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    // Revision 1 is the default of a group that declares none.
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!([MARKETPLACE.source, ORDERING.source])
    );
    let index = include_str!("../../../../../../index.ts");
    for wiring in [
        "          \"marketplace.ordering-listing-quantity-reaction\": () => listingQuantityHandlers,\n",
        "          \"ordering.ordering-listing-quantity-reaction\": () => listingQuantityHandlers,\n",
    ] {
        assert_eq!(index.matches(wiring).count(), 1, "{wiring}");
    }
}

/// The whole builder, whose decisions `plan` repeats, and each statement in it.
#[test]
fn the_rules_are_the_incumbents_text() {
    let text = HANDLERS.replace('\r', "");
    let start = text
        .find("export function buildOrderingListingQuantityReactionHandlers")
        .unwrap();
    let hash = text[start..]
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325, |hash: u64, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
    assert_eq!(hash, 0xdd03_62b1_d19d_cf81, "{hash:#x}");
    for sql in [QUANTITY_SQL, READY_SQL] {
        assert_eq!(text.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    for sql in [COUNTED_SQL, CANCELLED_SQL] {
        assert_eq!(text.matches(&format!("\"{sql}\"")).count(), 1, "{sql}");
    }
}

#[test]
fn a_created_listing_offers_its_cap() {
    for (data, follows) in [
        (json!({ "quantityCap": 3 }), "false"),
        (json!({ "quantityCap": 3, "followsStock": null }), "false"),
        (json!({ "quantityCap": 3, "followsStock": true }), "true"),
        // A creation has no order to count.
        (
            json!({ "quantityCap": 3, "quantityUse": { "change": "sold", "orderId": "ord_1" } }),
            "false",
        ),
    ] {
        assert_eq!(
            planned(CREATED, data),
            [offers(s("3"), s(follows)), ready()]
        );
    }
}

/// `undefined !== null`: a cap that is missing is bound, and refused by the row,
/// where one stored as null changes no quantity.
#[test]
fn a_missing_cap_is_refused_and_a_null_one_changes_nothing() {
    assert_eq!(
        planned(CREATED, json!({})),
        [offers(None, s("false")), ready()]
    );
    assert_eq!(
        planned(QUANTITY_CAP_UPDATED, json!({ "quantityCap": null })),
        [ready()]
    );
}

#[test]
fn a_new_cap_keeps_whether_the_listing_follows_stock_unless_it_says() {
    assert_eq!(
        planned(QUANTITY_CAP_UPDATED, json!({ "quantityCap": 2 })),
        [offers(s("2"), None), ready()]
    );
    assert_eq!(
        planned(
            QUANTITY_CAP_UPDATED,
            json!({ "quantityCap": 2, "followsStock": false })
        ),
        [offers(s("2"), s("false")), ready()]
    );
}

#[test]
fn a_counted_order_gives_back_its_claim_with_the_quantity() {
    let used = json!({ "change": "sold", "orderId": "ord_1", "units": 1 });
    assert_eq!(
        planned(
            QUANTITY_CAP_UPDATED,
            json!({ "quantityCap": 2, "quantityUse": used })
        ),
        [offers(s("2"), None), counted("ord_1"), ready()]
    );
    assert_eq!(
        planned(
            PAUSED,
            json!({ "reason": "quantity-sold", "quantityUse": used })
        ),
        [offers(s("0"), None), counted("ord_1"), ready()]
    );
    assert_eq!(
        planned(PAUSED, json!({ "reason": "seller", "quantityUse": used })),
        [counted("ord_1"), ready()]
    );
}

#[test]
fn a_returned_order_or_one_without_an_id_gives_nothing_back() {
    for used in [
        json!(null),
        json!("sold"),
        json!({ "change": "returned", "orderId": "ord_1" }),
        json!({ "change": "sold" }),
        json!({ "change": "sold", "orderId": null }),
        json!({ "change": "sold", "orderId": "" }),
        json!({ "change": "sold", "orderId": 0 }),
        json!({ "change": "sold", "orderId": false }),
    ] {
        assert_eq!(
            planned(PAUSED, json!({ "reason": "seller", "quantityUse": used })),
            [ready()]
        );
    }
}

#[test]
fn a_listing_is_named_by_its_stream_without_the_first_prefix() {
    for (stream, listing) in [
        (
            "marketplace.listing-marketplace.listing-a",
            "marketplace.listing-a",
        ),
        ("x-marketplace.listing-a", "x-a"),
        ("lst_1", "lst_1"),
    ] {
        let mut row = fact(CREATED, json!({ "quantityCap": 1 }));
        row.stream = stream.into();
        assert_eq!(plan(&row).unwrap()[0].values[0], s(listing));
    }
}

#[test]
fn a_cancelled_order_gives_back_every_claim() {
    assert_eq!(
        planned(CANCELLED, json!({ "orderId": "ord_1" })),
        [(CANCELLED_SQL, vec![s("ord_1")])]
    );
    assert_eq!(planned(CANCELLED, json!({})), [(CANCELLED_SQL, vec![None])]);
}

#[test]
fn a_fact_this_port_does_not_bind_stalls() {
    for (kind, data) in [
        (CREATED, json!([])),
        (CREATED, json!({ "quantityCap": [1] })),
        (
            QUANTITY_CAP_UPDATED,
            json!({ "quantityCap": 1, "followsStock": {} }),
        ),
        (
            PAUSED,
            json!({ "quantityUse": { "change": "sold", "orderId": {} } }),
        ),
        (CANCELLED, json!({ "orderId": ["ord_1"] })),
    ] {
        let stop = plan(&fact(kind, data)).unwrap_err();
        assert!(matches!(stop, Stop::Data | Stop::Coercion(_)), "{kind}");
    }
    assert_eq!(planned("marketplace.listing.published", json!({})), []);
}
