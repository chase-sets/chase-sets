use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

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

/// Whom the fact is about and the buyer it names, or nobody.
fn route(kind: &str, payload: Value) -> Result<Option<(About, Option<String>)>, Stop> {
    let update = update(&fact(kind, payload))?;
    Ok(update.map(|update| (update.about, update.buyer)))
}

fn of(orders: &[&str], buyer: Option<&str>) -> Option<(About, Option<String>)> {
    let orders = orders.iter().map(|order| (*order).to_owned()).collect();
    Some((About::Orders(orders), buyer.map(str::to_owned)))
}

/// The body of `order`'s update, without what every body starts and ends with.
fn told(kind: &str, payload: Value, order: &str) -> Result<String, Stop> {
    let row = fact(kind, payload);
    let body = update(&row)?.expect("tells somebody").body(&row, order)?;
    let start = r#"{"type":"order.updated","specVersion":"ucp.order-update.2026-04-17","order":"#;
    let end = r#","occurredAt":"2026-12-01T00:00:00.000Z","sourceEventId":"evt_1"}"#;
    let rest = body.strip_prefix(start).expect(&body);
    Ok(rest.strip_suffix(end).expect(&body).to_owned())
}

#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let mut found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    found.sort_by_key(|s| s["order"].as_u64());
    assert_eq!(found.len(), REPLAYS.len());
    for (s, (replay, order)) in found.into_iter().zip(REPLAYS) {
        assert!(replay.valid());
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["order"], json!(order));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
    }
}

#[test]
fn the_context_declares_the_group_and_its_reset() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("append-only-no-reset"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!(REPLAYS.map(|(replay, _)| replay.source))
    );
    assert!(groups[0].get("projectionRevision").is_none());
    assert!(REPLAYS.iter().all(|(replay, _)| replay.revision == 1));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let mapping = include_str!("../../order-update-payload.ts");
    let outbox = include_str!("../../agent-webhook-outbox.ts");
    let registration = include_str!("../../agent-webhook-registration.ts");
    let grants = include_str!("../../../../../../identity/features/agent-grants/api/revocation.ts");
    let pins = [
        (
            include_str!("../../agent-webhook-projector.ts"),
            "export function buildAgentOrderWebhookProjectionHandlers(",
            "",
            0xf789_e259_1402_5ab5,
        ),
        (
            mapping,
            "export type AgentOrderUpdateStatus =",
            "",
            0xec47_14fe_91bd_acf7,
        ),
        (
            outbox,
            "    async enqueueDelivery(input) {",
            "    async excludeRevokedGrant(input) {",
            0xa4bd_ea0d_70f3_85f0,
        ),
        (
            registration,
            "export async function resolveAgentWebhookTargets(",
            "/** Resolve a client's plaintext signing secret",
            0xffb5_22e5_d9aa_2906,
        ),
        (
            include_str!("../../../../runtime-support/worker-jobs.ts"),
            "export function createAgentWebhookOrderResolvers({",
            "export function createAgentWebhookDispatchRunners({",
            0x0218_65b1_3821_f09a,
        ),
        (
            include_str!("../../../../../index.ts"),
            "function buildAgentWebhookHandlers(",
            "export const module =",
            0x92c8_4a7f_0b78_1138,
        ),
        (
            grants,
            "export function createActiveAgentGrantFence(",
            "export type RevocationBacklogAge =",
            0x56af_c4df_4c60_4fd8,
        ),
        (
            include_str!("../../../../../../ordering/features/orders/api/order-buyer.ts"),
            "export async function readOrderBuyer(",
            "",
            0x1104_8857_bcb7_03c3,
        ),
        (
            include_str!("../../../../../../fulfillment/features/shipments/api/shipment-order.ts"),
            "export async function readShipmentOrderId(",
            "",
            0xc41a_c196_3876_b169,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .filter(|b| *b != b'\r')
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
    for (text, constant) in [
        (
            mapping,
            format!("AGENT_ORDER_UPDATE_TYPE = \"{UPDATE_TYPE}\";"),
        ),
        (
            mapping,
            format!("AGENT_ORDER_UPDATE_SPEC_VERSION = \"{SPEC_VERSION}\";"),
        ),
        (
            registration,
            format!("AGENT_WEBHOOK_ORDER_SCOPE = \"{ORDER_SCOPE}\";"),
        ),
        (grants, format!("AgentOAuthScope = \"{ORDER_SCOPE}\";")),
        (grants, format!("grantIds.length > {GRANT_LIMIT} ")),
        (
            outbox,
            format!("DEFAULT_TABLE_NAME = \"{}\";", OWNED_TABLES[0]),
        ),
        (outbox, "DEFAULT_MAX_ATTEMPTS = 8;".to_owned()),
    ] {
        assert!(text.contains(&constant), "{constant}");
    }
    assert!(ENQUEUE.contains("'pending', 0, 8, "));
}

#[test]
fn a_created_or_delivered_order_names_its_buyer() {
    for kind in [ORDER_CREATED, DELIVERED] {
        for (payload, expected) in [
            (
                json!({ "orderId": "ord_1", "buyerAccountId": "acc_b" }),
                Ok(of(&["ord_1"], Some("acc_b"))),
            ),
            // One it does not name is looked up; a blank one is nobody.
            (json!({ "orderId": "ord_1" }), Ok(of(&["ord_1"], None))),
            (
                json!({ "orderId": "ord_1", "buyerAccountId": null }),
                Ok(of(&["ord_1"], None)),
            ),
            (
                json!({ "orderId": "ord_1", "buyerAccountId": "" }),
                Ok(None),
            ),
            (json!({ "orderId": "ord_1", "buyerAccountId": 0 }), Ok(None)),
            (
                json!({ "orderId": "ord_1", "buyerAccountId": 7 }),
                Err(Stop::Unported("buyerAccountId")),
            ),
            (json!({ "buyerAccountId": "acc_b" }), Ok(None)),
            (json!({ "orderId": null, "buyerAccountId": 7 }), Ok(None)),
            (json!({ "orderId": "" }), Ok(None)),
            (json!({ "orderId": false }), Ok(None)),
            (
                json!({ "orderId": ["ord_1"] }),
                Err(Stop::Unported("orderId")),
            ),
            (json!({ "orderId": true }), Err(Stop::Unported("orderId"))),
            (json!("ord_1"), Err(Stop::Data)),
            (json!(null), Err(Stop::Data)),
        ] {
            assert_eq!(route(kind, payload.clone()), expected, "{kind} {payload}");
        }
    }
}

#[test]
fn a_cancelled_order_s_buyer_is_looked_up() {
    let cancelled = json!({ "orderId": "ord_1", "buyerAccountId": "acc_b" });
    assert_eq!(route(ORDER_CANCELLED, cancelled), Ok(of(&["ord_1"], None)));
    let blank = json!({ "orderId": "ord_1", "buyerAccountId": "" });
    assert_eq!(route(ORDER_CANCELLED, blank), Ok(of(&["ord_1"], None)));
    assert_eq!(route(ORDER_CANCELLED, json!({})), Ok(None));
}

#[test]
fn a_dispatch_is_routed_by_all_four_members_or_by_its_shipment() {
    let whole = json!({
        "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s", "trackingIdentifier": "1Z",
    });
    let named = Ok(of(&["ord_1"], Some("acc_b")));
    assert_eq!(route(DISPATCHED, whole.clone()), named);
    let with = |name: &str, value: Value| {
        let mut data = whole.clone();
        data[name] = value;
        route(DISPATCHED, data)
    };
    assert_eq!(with("trackingIdentifier", json!(null)), named);
    assert_eq!(with("trackingIdentifier", json!("")), named);
    assert_eq!(with("trackingIdentifier", json!(7)), Ok(None));
    for name in ["orderId", "buyerAccountId", "sellerAccountId"] {
        for value in [json!(null), json!(""), json!(7), json!(["x"])] {
            assert_eq!(with(name, value), Ok(None), "{name}");
        }
    }
    for name in [
        "orderId",
        "buyerAccountId",
        "sellerAccountId",
        "trackingIdentifier",
    ] {
        let mut data = whole.clone();
        data.as_object_mut().unwrap().remove(name);
        assert_eq!(route(DISPATCHED, data), Ok(None), "{name}");
        // One member alone does not make an older dispatch either.
        let data = json!({ "shipmentId": "shp_1", name: null });
        assert_eq!(route(DISPATCHED, data), Ok(None), "{name}");
    }
    assert_eq!(
        route(DISPATCHED, json!({ "shipmentId": "shp_1" })),
        Ok(Some((About::Shipment("shp_1".into()), None)))
    );
    for shipment in [
        json!({}),
        json!({ "shipmentId": "" }),
        json!({ "shipmentId": 7 }),
    ] {
        assert_eq!(route(DISPATCHED, shipment), Ok(None));
    }
    assert_eq!(route(DISPATCHED, json!(["shp_1"])), Err(Stop::Data));
}

#[test]
fn a_refund_is_about_every_order_it_names() {
    for (orders, expected) in [
        (json!(["ord_1", "ord_2"]), Ok(of(&["ord_1", "ord_2"], None))),
        (
            json!([7, "", null, "ord_2", "ord_2"]),
            Ok(of(&["ord_2", "ord_2"], None)),
        ),
        (json!([]), Ok(None)),
        (json!([null]), Ok(None)),
        (json!(null), Ok(None)),
        (json!("ord_1"), Err(Stop::Poison("orderIds"))),
        (json!({}), Err(Stop::Poison("orderIds"))),
        (json!(0), Err(Stop::Poison("orderIds"))),
        (json!(false), Err(Stop::Poison("orderIds"))),
    ] {
        let refund = json!({ "refundId": "ref_1", "orderIds": orders });
        assert_eq!(route(REFUNDED, refund), expected, "{orders}");
    }
    assert_eq!(route(REFUNDED, json!({ "refundId": "ref_1" })), Ok(None));
    assert_eq!(route("payments.refund-settled", json!({})), Ok(None));
}

#[test]
fn each_body_is_the_text_json_stringify_gives() {
    for (kind, payload, expected) in [
        (
            ORDER_CREATED,
            json!({ "orderId": "ord_1", "totalAmount": "42.00", "sellerAccountId": "acc_s" }),
            r#"{"id":"ord_1","status":"created"},"data":{"totalAmount":"42.00","sellerAccountId":"acc_s"}"#,
        ),
        (
            ORDER_CREATED,
            json!({ "orderId": "ord_1", "totalAmount": null }),
            r#"{"id":"ord_1","status":"created"},"data":{"totalAmount":null,"sellerAccountId":null}"#,
        ),
        (
            ORDER_CANCELLED,
            json!({ "orderId": "ord_1", "reason": "line\n\"two\" \u{1f}\u{2028}\u{e9}" }),
            "{\"id\":\"ord_1\",\"status\":\"cancelled\"},\"data\":{\"reason\":\"line\\n\\\"two\\\" \\u001f\u{2028}\u{e9}\",\"cancelledAt\":null}",
        ),
        // An id the fact does not hold is left out; one it holds as null stays.
        (
            DISPATCHED,
            json!({
                "orderId": "ord_1", "buyerAccountId": "acc_b", "sellerAccountId": "acc_s",
                "trackingIdentifier": null, "dispatchedAt": AT,
            }),
            r#"{"id":"ord_1","status":"shipped"},"data":{"dispatchedAt":"2026-12-01T00:00:00.000Z"}"#,
        ),
        (
            DELIVERED,
            json!({ "shipmentId": null, "orderId": "ord_1" }),
            r#"{"id":"ord_1","status":"delivered"},"data":{"shipmentId":null,"trackingIdentifier":null,"deliveredAt":null}"#,
        ),
        (
            REFUNDED,
            json!({
                "refundId": "ref_1", "orderIds": ["ord_1"], "amount": "1.00",
                "currencyCode": "USD", "issuedAt": AT,
            }),
            r#"{"id":"ord_1","status":"refunded"},"data":{"refundId":"ref_1","amount":"1.00","currencyCode":"USD","issuedAt":"2026-12-01T00:00:00.000Z"}"#,
        ),
    ] {
        assert_eq!(told(kind, payload, "ord_1").as_deref(), Ok(expected));
    }
    for value in [json!(42), json!(true), json!(["42.00"]), json!({})] {
        let created = json!({ "orderId": "ord_1", "totalAmount": value });
        assert_eq!(
            told(ORDER_CREATED, created, "ord_1"),
            Err(Stop::Unported("totalAmount"))
        );
    }
}

#[test]
fn a_delivery_rests_on_the_account_s_grants_to_that_platform() {
    let grant = |account: &str, client: &str, id: usize| Grant {
        account: account.into(),
        client: client.into(),
        id: format!("lpa_{id}"),
    };
    let mut grants = vec![
        grant("acc_b", "client_1", 1),
        grant("acc_c", "client_1", 2),
        grant("acc_b", "client_2", 3),
        grant("acc_b", "client_1", 4),
    ];
    assert_eq!(
        resting_on(&grants, "acc_b", "client_1"),
        Some(vec!["lpa_1", "lpa_4"])
    );
    assert_eq!(resting_on(&grants, "acc_c", "client_2"), None);
    grants = (0..GRANT_LIMIT)
        .map(|id| grant("acc_b", "client_1", id))
        .collect();
    let held = resting_on(&grants, "acc_b", "client_1");
    assert_eq!(held.map(|ids| ids.len()), Some(GRANT_LIMIT));
    grants.push(grant("acc_b", "client_1", GRANT_LIMIT));
    assert_eq!(resting_on(&grants, "acc_b", "client_1"), None);
}

#[test]
fn a_delivery_is_named_by_its_platform_fact_and_order() {
    let row = fact(
        REFUNDED,
        json!({ "refundId": "ref_1", "orderIds": ["ord_1", "ord_2"] }),
    );
    let update = update(&row).unwrap().unwrap();
    let values = delivery(
        &row,
        &update,
        ("ord_2", "acc_b"),
        ("client_1", "https://agent.example.test/updates"),
        &["lpa_1", "lpa_4"],
        AT,
    )
    .unwrap();
    let body = update.body(&row, "ord_2").unwrap();
    assert_eq!(
        values.each_ref().map(String::as_str),
        [
            "client_1:evt_1:ord_2",
            "client_1",
            "acc_b",
            "https://agent.example.test/updates",
            "evt_1",
            REFUNDED,
            "ord_2",
            "refunded",
            &body,
            AT,
            r#"["lpa_1","lpa_4"]"#,
        ]
    );
}
