use super::shipment::{Decision, Shipment, source_id};
use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");
const INDEX: &str = include_str!("../../../../../../index.ts");
const PROJECTION_TS: &str = include_str!("../../source-projection.ts");
const RUNTIME: &str = include_str!("../../../../api/runtime.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const COMMON: &str = include_str!("../../../../domain/common.ts");
const ATTEMPT: &str = include_str!("../../../../domain/mutation-attempt.ts");
const ORDER_GROUPS: &str = include_str!("../../../../../../../../contracts/order-groups/index.ts");
const TYPED_IDS: &str = include_str!("../../../../../../../../contracts/primitives/typed-ids.ts");
const ADDRESS: &str =
    include_str!("../../../../../../../../contracts/primitives/address-snapshot.ts");

const SHIPMENT: &str = "shp_01ARYZ6S41TSV4RRFFQ69G5FA1";
const ORDER: &str = "ord_01ARYZ6S41TSV4RRFFQ69G5FA1";
const MEMBER: &str = "ord_01ARYZ6S41TSV4RRFFQ69G5FA2";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "ordering.order-ord_1".into(),
        version: 1,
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

fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn line() -> Value {
    json!({
        "lineId": "spl_1", "orderLineId": "oln_1", "catalogItemId": "cat_1", "productId": "prd_1",
        "itemTitle": "Card", "itemSubtitle": null, "productSummary": null, "quantity": 2,
        "packingConfirmedQuantity": 0, "packingConfirmedAt": null,
    })
}

fn made(extra: Value) -> (&'static str, Value) {
    let data = json!({
        "shipmentId": SHIPMENT, "orderId": ORDER, "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s", "lines": [line()], "createdAt": AT,
    });
    (shipment::CREATED, with(data, extra))
}

/// A receipt of the request that would group the shipment's order with another.
fn admission(phase: &str, extra: Value) -> (&'static str, Value) {
    let base = json!({
        "contractVersion": "order-group-admission/v1", "sourceGeneration": 0, "requestId": "req",
        "draftKey": "draft", "anchorShipmentId": SHIPMENT, "anchorOrderId": ORDER,
        "proposedMemberOrderId": MEMBER, "groupId": "ogr_01ARYZ6S41TSV4RRFFQ69G5FA1",
        "quoteFingerprint": "print", "shipmentVersion": 1,
    });
    let (kind, own) = match phase {
        "reserved" => (admission::RESERVED, json!({ "reservedAt": AT })),
        "rejected" => (
            admission::REJECTED,
            json!({ "reason": "cancelled", "rejectedAt": AT }),
        ),
        "committed" => (
            admission::COMMITTED,
            json!({ "anchorOrderVersion": 1, "committedAt": AT }),
        ),
        reason => (
            admission::RELEASED,
            json!({ "reason": reason, "releasedAt": AT }),
        ),
    };
    (kind, with(with(base, own), extra))
}

fn fold(history: &[(&str, Value)]) -> Result<Shipment, Stop> {
    let history: Vec<_> = history
        .iter()
        .map(|(kind, payload)| fact(kind, payload.clone()))
        .collect();
    Shipment::fold(&history)
}

fn signal(origin: Origin, history: &[(&str, Value)]) -> Result<Option<Decision>, Stop> {
    let (order, at) = (json!(ORDER), json!(AT));
    fold(history)?.cancel(&Cancel {
        order: Some(&order),
        at: Some(&at),
        reason: &json!("Buyer asked"),
        origin,
    })
}

/// What an order's cancellation decides, by its type.
fn cancelled(history: &[(&str, Value)]) -> Result<Option<&'static str>, Stop> {
    Ok(signal(Origin::OrderCancelled, history)?.map(|decision| decision.kind))
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let context: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1);
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let runner = named(&contract, "runners");
    assert_eq!(runner["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(runner["handlerKind"], json!("projection"));
    assert_eq!(runner["sourceContextName"], json!(REPLAY.source));
    assert_eq!(runner["targetContextName"], json!(REPLAY.target));
    assert_eq!(runner["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(runner["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(runner["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        runner["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(runner[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(runner["inlineApply"], json!(false));
    assert_eq!(runner["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:{}.{}", REPLAY.target, REPLAY.projection)
    );
    let group = named(&context, "projectionGroups");
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    // Its handlers append, but it is not declared a reaction.
    assert!(group.get("handlerKind").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscription = named(&context, "eventSubscriptions");
    assert_eq!(subscription["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscription["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(subscription["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(subscription["filterToEventTypes"], json!(true));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            INDEX,
            "        \"ordering.fulfillment-order-source-projection\": () =>",
            "        \"payments.fulfillment-payment-fraud-source-projection\"",
            0xfc53_3dce_c65c_b7a0,
        ),
        (
            PROJECTION_TS,
            "    \"ordering.order.created\": async (event) => {",
            "    \"payments.payment-fraud-warning-received\"",
            0x9102_8231_c149_f989,
        ),
        (
            PROJECTION_TS,
            "    \"ordering.order.ready-for-fulfillment-recorded\": async",
            "",
            0x9dba_26bd_4dbb_2852,
        ),
        (
            RUNTIME,
            "async function findExistingShipmentIdForOrder(",
            "async function hasActivePaymentFraudReviewHold(",
            0xd12d_1b68_9d02_dd24,
        ),
        (
            RUNTIME,
            "function normalizePackagePlanSnapshot(",
            "function postagePackageFromShippingPlan(",
            0x143a_d42a_b854_d0e2,
        ),
        (
            RUNTIME,
            "    createShipmentForReadyOrder: async",
            "    cancelShipment: async",
            0x0509_88fd_83c6_af4e,
        ),
        (
            DOMAIN,
            "export const initialFulfillmentShipmentState",
            "export type CreateShipmentCommand",
            0x3ec6_5a91_3ce1_0363,
        ),
        (
            DOMAIN,
            "export function sameAdmissionIdentity(",
            "export type ShipmentAdmissionCommand",
            0xb604_4737_c5f3_b883,
        ),
        (
            DOMAIN,
            "function normalizeShipmentLines(",
            "    case \"PrepareShipmentPackage\":",
            0x18dc_46ab_8a75_c76e,
        ),
        (
            DOMAIN,
            "    case \"CancelShipment\":",
            "    case \"DispatchShipment\":",
            0x439c_33ef_2e25_8bcc,
        ),
        (
            DOMAIN,
            "export const evolveFulfillmentShipment:",
            "",
            0x5c5e_1770_ed95_cf21,
        ),
        (
            COMMON,
            "export function assert(",
            "export function normalizeShippingMethod(",
            0x1ccd_0c80_0b3a_ef5a,
        ),
        (
            ATTEMPT,
            "export function assertCompleteHistoryTenant(",
            "function stableFailureReason(",
            0x5b95_9fd8_c6ae_cc2e,
        ),
        (ORDER_GROUPS, "", "", 0xab2a_3f50_79b3_d2e4),
        (
            TYPED_IDS,
            "export function parseShipmentId(",
            "\n}\n",
            0xc16c_b059_7b21_15e7,
        ),
        (
            TYPED_IDS,
            "export function parseOrderId(",
            "\n}\n",
            0x6c2f_997d_0943_5d93,
        ),
        (
            ADDRESS,
            "function normalizeRequiredText(",
            "export function addressSnapshotsEqual(",
            0x75ef_073d_a69d_9309,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn every_statement_is_the_incumbent_text() {
    let (projection, runtime) = (PROJECTION_TS.replace('\r', ""), RUNTIME.replace('\r', ""));
    for (source, sql, times) in [
        (&projection, CREATED_SQL, 1),
        (&projection, DELETE_LINES_SQL, 1),
        (&projection, LINE_SQL, 1),
        (&projection, PENDING_PAYMENT_SQL, 1),
        (&projection, CANCELLED_SQL, 1),
        (&projection, READY_SQL, 1),
        // The incumbent's cancellation reads the order's shipments from the events;
        // this runner still finds one by its page.
        (&runtime, PAGE_SQL, 0),
        (&runtime, ORDER_SQL, 1),
        (&runtime, LINES_SQL, 1),
    ] {
        assert_eq!(source.matches(&format!("`{sql}`,")).count(), times, "{sql}");
    }
}

#[test]
fn a_created_order_replaces_its_row_and_lines() {
    let row = fact(
        CREATED,
        json!({
            "orderId": "ord_1", "buyerAccountId": "acc_b", "sellerAccountId": "acc_s",
            "shippingOption": "standard", "shippingDestinationSnapshot": { "name": "B" },
            "shippingOriginSnapshot": null,
            "lines": [
                { "lineId": "oln_1", "catalogItemId": "cat_1", "productId": "prd_1",
                  "itemTitle": "Card", "itemSubtitle": null, "productSummary": "NM", "quantity": 2 },
                5,
            ],
        }),
    );
    let planned = plan(&row).unwrap().unwrap();
    assert_eq!(planned.signal, None);
    let values: Vec<_> = planned
        .statements
        .iter()
        .map(|statement| (statement.sql, statement.values.clone()))
        .collect();
    assert_eq!(
        values,
        [
            (
                CREATED_SQL,
                vec![
                    s("ord_1"),
                    s("acc_b"),
                    s("acc_s"),
                    s("standard"),
                    s("{\"name\":\"B\"}"),
                    s("null"),
                    s("{}"),
                    s(AT),
                ]
            ),
            (DELETE_LINES_SQL, vec![s("ord_1")]),
            (
                LINE_SQL,
                vec![
                    s("ord_1"),
                    s("oln_1"),
                    s("0"),
                    s("cat_1"),
                    s("prd_1"),
                    s("Card"),
                    None,
                    s("NM"),
                    s("2"),
                    None,
                ]
            ),
            // A member of a scalar is undefined.
            (
                LINE_SQL,
                vec![
                    s("ord_1"),
                    None,
                    s("1"),
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                ]
            ),
        ]
    );
    // An absent snapshot is NULL, and an absent plan is an empty one.
    let row = fact(CREATED, json!({ "lines": [] }));
    let planned = plan(&row).unwrap().unwrap();
    assert_eq!(planned.statements.len(), 2);
    let expected = [None, None, None, None, None, None, s("{}"), s(AT)];
    assert_eq!(planned.statements[0].values, expected);
    for (lines, stop) in [
        (json!(null), Stop::Poison),
        (json!("ab"), Stop::Poison),
        (json!([null]), Stop::Poison),
        (json!([{ "lineId": {} }]), Stop::Coercion),
    ] {
        let row = fact(CREATED, json!({ "lines": lines }));
        assert_eq!(plan(&row), Err(stop), "{lines}");
    }
}

#[test]
fn the_other_facts_update_the_order_and_signal_its_shipment() {
    let data = json!({
        "orderId": "ord_1", "pendingPaymentAt": "at-1", "cancelledAt": "at-2",
        "readyForFulfillmentAt": "at-3", "reason": "Gone",
    });
    let order = Some(&data["orderId"]);
    let cancel = Cancel {
        order,
        at: Some(&data["cancelledAt"]),
        reason: &data["reason"],
        origin: Origin::OrderCancelled,
    };
    let at = Some(&data["readyForFulfillmentAt"]);
    for (kind, sql, bound, signal) in [
        (PENDING_PAYMENT, PENDING_PAYMENT_SQL, "at-1", None),
        (
            CANCELLED,
            CANCELLED_SQL,
            "at-2",
            Some(Signal::Cancelled(cancel)),
        ),
        (READY, READY_SQL, "at-3", Some(Signal::Ready { order, at })),
    ] {
        let row = fact(kind, data.clone());
        let values = vec![s("ord_1"), s(bound)];
        let statements = vec![Statement { sql, values }];
        assert_eq!(plan(&row), Ok(Some(Planned { statements, signal })));
        let row = fact(kind, json!({ "orderId": [] }));
        assert_eq!(plan(&row), Err(Stop::Coercion), "{kind}");
    }
    let row = fact(CANCELLED, json!({}));
    let Some(Signal::Cancelled(signal)) = plan(&row).unwrap().unwrap().signal else {
        panic!();
    };
    assert_eq!(
        (signal.order, signal.at, signal.reason),
        (None, None, &Value::Null)
    );
}

#[test]
fn another_type_passes_by_and_a_payload_that_is_no_object_stalls() {
    for kind in ["ordering.order.refunded", "ordering.order.created.v2"] {
        assert_eq!(plan(&fact(kind, json!(1))), Ok(None));
    }
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Data));
        }
    }
}

#[test]
fn a_shipment_is_named_by_its_fact_and_order() {
    // `deterministicShipmentId` of the same two texts.
    for (event, order, id) in [
        ("evt_1", "ord_1", "shp_ND911DZBDK9TRT89V904K92NDZ"),
        ("evt_2", "undefined", "shp_X36N9SWR6BZSD706EMKYABX3VK"),
    ] {
        assert_eq!(source_id(event, order), id);
    }
    assert_eq!(
        shipment::stream(SHIPMENT),
        format!("fulfillment.shipment-{SHIPMENT}")
    );
}

fn address(extra: Value) -> Value {
    let base = json!({
        "name": " Ada ", "company": " ", "line1": "1 Main", "city": "Provo", "state": "UT",
        "postalCode": "84601", "country": "us", "phone": 5,
    });
    with(base, extra)
}

#[test]
fn a_ready_order_becomes_a_shipment_with_normal_addresses() {
    let order = json!({
        "order_id": "ord_1", "buyer_account_id": "acc_b", "seller_account_id": "acc_s",
        "shipping_option": " standard ", "status": "ready-for-fulfillment",
        "shipping_destination_snapshot": address(json!({ "verification": {
            "status": "corrected", "source": " ", "buyerDecision": "kept-original",
            "suggestedAddress": address(json!({ "verification": { "status": "verified" } })),
            "messages": [" Unit missing ", "", 4],
        } })),
        "shipping_origin_snapshot": address(json!({ "verification": { "status": "maybe" } })),
        "shipping_plan_snapshot": { "packages": [] },
    });
    let stored = json!({
        "order_line_id": "oln_1", "catalog_catalog_item_id": "cat_1", "product_id": "prd_1",
        "item_title": " Card ", "item_subtitle": "", "product_summary": "NM", "quantity": 2,
    });
    let object = |value: &Value| value.as_object().unwrap().clone();
    let lines = [("spl_1".to_owned(), object(&stored))];
    let at = json!(" 2026-12-01T00:00:00Z ");
    let of = |order: &Value, lines: &[(String, _)], at: &Value| {
        creation::payload("shp_1", &object(order), lines, Some(at))
    };
    let plain = json!({
        "name": "Ada", "company": null, "line1": "1 Main", "line2": null, "city": "Provo",
        "state": "UT", "postalCode": "84601", "country": "US", "phone": null, "email": null,
    });
    let expected = json!({
        "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s", "shippingOption": "standard",
        "shippingDestinationSnapshot": with(plain.clone(), json!({ "verification": {
            "status": "corrected", "source": "unknown", "checkedAt": "1970-01-01T00:00:00.000Z",
            "buyerDecision": "kept-original", "suggestedAddress": plain,
            "messages": ["Unit missing"],
        } })),
        "shippingOriginSnapshot": with(plain.clone(), json!({ "verification": null })),
        "shippingPlanSnapshot": null,
        "lines": [{
            "lineId": "spl_1", "orderLineId": "oln_1", "catalogItemId": "cat_1",
            "productId": "prd_1", "itemTitle": "Card", "itemSubtitle": null,
            "productSummary": "NM", "quantity": 2, "packingConfirmedQuantity": 0,
            "packingConfirmedAt": null,
        }],
        "createdAt": "2026-12-01T00:00:00Z",
    });
    assert_eq!(of(&order, &lines, &at), Ok(expected));
    let plan = json!({ "packages": [{ "weight": 1.5 }] });
    let packed = with(order.clone(), json!({ "shipping_plan_snapshot": plan }));
    assert_eq!(
        of(&packed, &lines, &at).unwrap()["shippingPlanSnapshot"],
        plan
    );
    // What the domain refuses.
    for refused in [
        json!({ "shipping_option": " " }),
        json!({ "shipping_destination_snapshot": null }),
        json!({ "shipping_origin_snapshot": address(json!({ "country": 3 })) }),
        json!({ "shipping_origin_snapshot": address(json!({ "verification": {
            "status": "verified", "suggestedAddress": []
        } })) }),
    ] {
        let refused = with(order.clone(), refused);
        assert_eq!(of(&refused, &lines, &at), Err(Stop::Poison));
    }
    assert_eq!(of(&order, &[], &at), Err(Stop::Poison));
    for quantity in [json!(0), json!(-1), json!(null)] {
        let line = with(stored.clone(), json!({ "quantity": quantity }));
        let lines = [("spl_1".to_owned(), object(&line))];
        assert_eq!(of(&order, &lines, &at), Err(Stop::Poison));
    }
    for (at, stop) in [
        (json!(null), Stop::Poison),
        (json!("infinity"), Stop::Poison),
        (json!("1 December 2026"), Stop::Time),
    ] {
        assert_eq!(of(&order, &lines, &at), Err(stop));
    }
}

#[test]
fn an_untouched_shipment_is_cancelled() {
    for origin in [Origin::OrderCancelled, Origin::FraudWarning] {
        let decided = signal(origin, &[made(json!({}))]).unwrap().unwrap();
        assert_eq!(decided.kind, shipment::CANCELLED);
        assert_eq!(
            decided.payload,
            json!({
                "shipmentId": SHIPMENT, "orderId": ORDER, "buyerAccountId": "acc_b",
                "sellerAccountId": "acc_s", "cancelledAt": AT,
            })
        );
    }
    // An absent member is left out, and only null is missing.
    let mut bare = made(json!({}));
    bare.1.as_object_mut().unwrap().remove("buyerAccountId");
    let decided = signal(Origin::OrderCancelled, &[bare]).unwrap().unwrap();
    assert!(decided.payload.get("buyerAccountId").is_none());
    for member in ["buyerAccountId", "sellerAccountId"] {
        let history = [made(json!({ member: null }))];
        assert_eq!(cancelled(&history), Err(Stop::Poison), "{member}");
    }
    let already = [made(json!({})), (shipment::CANCELLED, json!({}))];
    assert_eq!(cancelled(&already), Ok(None));
    // One created without an id, or never created, has nothing to cancel.
    assert_eq!(cancelled(&[made(json!({ "shipmentId": null }))]), Ok(None));
    assert_eq!(cancelled(&[]), Ok(None));
}

#[test]
fn a_shipment_in_progress_keeps_one_conflict_for_each_origin() {
    let label = |kind: &'static str, data: Value| (kind, data);
    for (kind, data, status) in [
        ("packing-started", json!({}), "packing"),
        ("package-prepared", json!({}), "awaiting-label"),
        ("label-attached", json!({}), "label-attached"),
        ("label-voided", json!({}), "awaiting-label"),
        (
            "label-voided",
            json!({ "refundStatus": "rejected" }),
            "label-attached",
        ),
        ("label-refund-status-recorded", json!({}), "awaiting-label"),
        ("dispatched", json!({}), "dispatched"),
        ("delivered", json!({}), "delivered"),
        ("returned", json!({}), "returned"),
        ("exception-raised", json!({}), "exception"),
    ] {
        let kind = format!("fulfillment.shipment.{kind}");
        let history = [made(json!({})), (kind.as_str(), data)];
        let decided = signal(Origin::OrderCancelled, &history).unwrap().unwrap();
        assert_eq!(decided.kind, shipment::CONFLICT);
        assert_eq!(
            decided.payload,
            json!({
                "shipmentId": SHIPMENT, "orderId": ORDER, "reason": "Buyer asked",
                "shipmentStatus": status, "origin": "order-cancelled",
            }),
            "{kind}"
        );
    }
    // What leaves the shipment as it is.
    for kind in [
        "fulfillment.shipment.packing-line-confirmed",
        "fulfillment.shipment.packing-line-unconfirmed",
        "fulfillment.shipment.packing-line-quantity-set",
        "fulfillment.shipment.label-purchase-failed",
        "fulfillment.csat-outcome-fact.v1",
    ] {
        let history = [made(json!({})), (kind, json!({}))];
        assert_eq!(cancelled(&history), Ok(Some(shipment::CANCELLED)), "{kind}");
    }
    // A refund of an older label changes nothing.
    let refund = |id: &str| {
        label(
            "fulfillment.shipment.label-refund-status-recorded",
            json!({ "postageProviderLabelId": id }),
        )
    };
    let attached = label(
        "fulfillment.shipment.label-attached",
        json!({ "postageProviderLabelId": "lbl_2" }),
    );
    for (id, status) in [("lbl_1", "label-attached"), ("lbl_2", "awaiting-label")] {
        let history = [made(json!({})), attached.clone(), refund(id)];
        let decided = signal(Origin::OrderCancelled, &history).unwrap().unwrap();
        assert_eq!(decided.payload["shipmentStatus"], json!(status));
    }
    // One conflict for each origin and order.
    let conflict = |order: &str, origin: &str| {
        (
            shipment::CONFLICT,
            json!({ "orderId": order, "origin": origin }),
        )
    };
    let packing = ("fulfillment.shipment.packing-started", json!({}));
    for (known, decided) in [
        (conflict(ORDER, "order-cancelled"), None),
        (
            conflict(ORDER, "payment-fraud-warning"),
            Some(shipment::CONFLICT),
        ),
        (
            conflict(MEMBER, "order-cancelled"),
            Some(shipment::CONFLICT),
        ),
    ] {
        let history = [made(json!({})), packing.clone(), known];
        assert_eq!(cancelled(&history), Ok(decided));
    }
}

#[test]
fn an_order_group_holds_its_shipment() {
    let reserved = admission("reserved", json!({}));
    let committed = admission("committed", json!({}));
    let of = |receipts: &[&(&'static str, Value)], origin| {
        let mut history = vec![made(json!({}))];
        history.extend(receipts.iter().map(|receipt| (*receipt).clone()));
        signal(origin, &history).map(|decided| decided.map(|event| event.kind))
    };
    let (order, fraud) = (Origin::OrderCancelled, Origin::FraudWarning);
    // Transient for the order's cancellation, a conflict for a fraud warning.
    assert_eq!(of(&[&reserved], order), Err(Stop::Busy));
    assert_eq!(of(&[&reserved], fraud), Ok(Some(shipment::CONFLICT)));
    for origin in [order, fraud] {
        assert_eq!(
            of(&[&reserved, &committed], origin),
            Ok(Some(shipment::CONFLICT))
        );
        // Released, or never admitted.
        let dissolved = admission("group-dissolved", json!({}));
        let aborted = admission("aborted", json!({}));
        let rejected = admission("rejected", json!({}));
        for receipts in [
            vec![&reserved, &committed, &dissolved],
            vec![&reserved, &aborted],
            vec![&rejected],
        ] {
            assert_eq!(of(&receipts, origin), Ok(Some(shipment::CANCELLED)));
        }
        // Released, then asked for again.
        let again = admission("reserved", json!({ "sourceGeneration": 1 }));
        let decided = of(&[&reserved, &aborted, &again], origin);
        assert_eq!(decided.is_err(), origin == order);
        // What contradicts the history.
        let other = admission("committed", json!({ "requestId": "other" }));
        for receipts in [
            vec![&committed],
            vec![&aborted],
            vec![&reserved, &reserved],
            vec![&reserved, &again],
            vec![&reserved, &rejected],
            vec![&reserved, &other],
            vec![&reserved, &dissolved],
            vec![&reserved, &committed, &aborted],
            vec![&reserved, &committed, &committed],
            vec![&rejected, &reserved],
        ] {
            assert_eq!(of(&receipts, origin), Err(Stop::Poison));
        }
    }
    for extra in [
        json!({ "more": 1 }),
        json!({ "anchorOrderId": MEMBER, "proposedMemberOrderId": ORDER }),
        json!({ "anchorShipmentId": "shp_01ARYZ6S41TSV4RRFFQ69G5FA9" }),
        json!({ "shipmentVersion": 0 }),
        json!({ "contractVersion": "order-group-admission/v2" }),
        json!({ "reservedAt": "2026-12-01" }),
    ] {
        let bad = admission("reserved", extra.clone());
        assert_eq!(of(&[&bad], fraud), Err(Stop::Poison), "{extra}");
    }
    // A shipment that is not waiting for its package cannot be reserved.
    for before in [
        ("fulfillment.shipment.packing-started", json!({})),
        (
            shipment::CONFLICT,
            json!({ "orderId": MEMBER, "origin": "order-cancelled" }),
        ),
    ] {
        let decided = cancelled(&[made(json!({})), before, reserved.clone()]);
        assert_eq!(decided, Err(Stop::Poison));
    }
}

#[test]
fn a_shipment_belongs_to_one_order() {
    let owner = |order: Value| fold(&[made(json!({ "orderId": order }))]).unwrap();
    let named = json!(ORDER);
    assert_eq!(owner(json!(ORDER)).belongs_to(Some(&named)), Ok(()));
    assert_eq!(
        owner(json!(MEMBER)).belongs_to(Some(&named)),
        Err(Stop::Poison)
    );
    assert_eq!(owner(json!(ORDER)).belongs_to(None), Err(Stop::Poison));
    // `String` of both, then `===`.
    assert_eq!(owner(json!(7)).belongs_to(Some(&json!("7"))), Ok(()));
    assert_eq!(
        owner(json!(7)).belongs_to(Some(&json!(7))),
        Err(Stop::Poison)
    );
    let seven = json!("7");
    let cancel = Cancel {
        order: Some(&seven),
        at: None,
        reason: &Value::Null,
        origin: Origin::OrderCancelled,
    };
    assert_eq!(owner(json!(7)).cancel(&cancel), Err(Stop::Poison));
}

#[test]
fn a_history_the_aggregate_cannot_read_is_poison() {
    assert_eq!(
        cancelled(&[made(json!({})), ("fulfillment.shipment.other", json!({}))]),
        Err(Stop::Poison)
    );
    assert_eq!(
        cancelled(&[
            made(json!({})),
            ("fulfillment.shipment.dispatched", json!(1))
        ]),
        Err(Stop::Poison)
    );
    let of = |extra: Value| cancelled(&[made(json!({ "lines": [with(line(), extra)] }))]);
    for good in [
        json!({ "packingConfirmedAt": AT }),
        json!({ "packingConfirmedAt": "" }),
        json!({ "packingConfirmedQuantity": 2 }),
        json!({ "packingConfirmedQuantity": null }),
        json!({ "itemSubtitle": "Holo" }),
    ] {
        assert_eq!(of(good.clone()), Ok(Some(shipment::CANCELLED)), "{good}");
    }
    for bad in [
        json!({ "quantity": 0 }),
        json!({ "quantity": 1.5 }),
        json!({ "quantity": "2" }),
        json!({ "packingConfirmedAt": "infinity" }),
        json!({ "packingConfirmedAt": true }),
        json!({ "packingConfirmedQuantity": 3 }),
        json!({ "packingConfirmedQuantity": -1 }),
        json!({ "itemTitle": " " }),
        json!({ "orderLineId": null }),
        json!({ "productId": 5 }),
        json!({ "productSummary": 5 }),
    ] {
        assert_eq!(of(bad.clone()), Err(Stop::Poison), "{bad}");
    }
    assert_eq!(
        of(json!({ "packingConfirmedAt": "1 December 2026" })),
        Err(Stop::Time)
    );
    for lines in [json!(null), json!([]), json!([null]), json!("ab")] {
        assert_eq!(
            cancelled(&[made(json!({ "lines": lines }))]),
            Err(Stop::Poison)
        );
    }
}
