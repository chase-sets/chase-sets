use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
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

fn steps(kind: &str, data: Value) -> Result<Vec<Statement>, Stop> {
    plan(&fact(kind, data)).unwrap()
}

fn runner<'a>(contract: &'a Value, replay: &Replay) -> &'a Value {
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| {
            r["projectionName"] == json!(replay.projection)
                && r["sourceContextName"] == json!(replay.source)
        })
        .collect();
    let [s] = found.as_slice() else {
        panic!("one {} runner", replay.source);
    };
    s
}

/// The replays are the incumbent subscriptions as Settlement's worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_all_three_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (PAYMENTS, &PAYMENTS_EVENT_TYPES[..], PAYMENTS_ORDER),
        (SETTLEMENT, &SETTLEMENT_EVENT_TYPES[..], SETTLEMENT_ORDER),
        (SUPPORT, &SUPPORT_EVENT_TYPES[..], SUPPORT_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:settlement.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["checkpointBatchSize"], json!(100));
        assert_eq!(s["order"], json!(order));
        assert_eq!(replay.checkpoint_stride.get(), 100);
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
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(replay.event_types, events);
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut expected = events.to_vec();
        expected.sort_unstable();
        assert_eq!(handlers, expected);
    }
    const { assert!(PAYMENTS_ORDER < SETTLEMENT_ORDER && SETTLEMENT_ORDER < SUPPORT_ORDER) };
}

/// Settlement declares a replay-only group over its four tables, not required
/// during bootstrap and with no revision of its own, and registers each
/// subscription's own handlers.
#[test]
fn the_context_declares_the_group_reset_and_table() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one support hold release group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([SUPPORT.source, PAYMENTS.source, SETTLEMENT.source])
    );
    assert!(group.get("optionalSourceContextNames").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(false));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions: Vec<&Value> = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 3);
    for replay in [PAYMENTS, SETTLEMENT, SUPPORT] {
        let found: Vec<&&Value> = subscriptions
            .iter()
            .filter(|s| s["sourceContextName"] == json!(replay.source))
            .collect();
        let [s] = found.as_slice() else {
            panic!("one {} subscription", replay.source);
        };
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(s["filterToEventTypes"], json!(true));
        assert!(s.get("sourceContextMount").is_none());
        assert!(s.get("streamPrefixes").is_none());
    }
    let index = include_str!("../../../../../../index.ts");
    for source in ["platform-operations", "payments", "settlement"] {
        let registration = format!(
            "        \"{source}.{PROJECTION}\": () =>\n          buildSettlementSupportHoldReleaseProjectionHandlers(services.db),\n"
        );
        assert_eq!(index.matches(&registration).count(), 1, "{source}");
    }
}

/// The handlers this crate was read from: a change to any of them, or to a
/// statement, fails here.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../support-hold-release-projection.ts").replace("\r\n", "\n");
    for sql in [
        AWAIT_SQL,
        FACT_SQL,
        RELEASE_SQL,
        AWAIT_REFUND_SQL,
        OPERATOR_SQL,
    ] {
        assert_eq!(source.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    let hash = source
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
    assert_eq!(hash, 0xcaa8_7ce0_55b5_2f92, "{hash:#x}");
}

fn waits(request: &str, order: Option<&str>, awaits: &str) -> Statement {
    run(
        AWAIT_SQL,
        vec![s(request), order.map(str::to_owned), s(awaits)],
    )
}

fn ended(
    id: &str,
    order: Option<&str>,
    ends: Option<&str>,
    why: &str,
    at: Option<&str>,
) -> Vec<Statement> {
    let own = |text: Option<&str>| text.map(str::to_owned);
    vec![
        run(
            FACT_SQL,
            vec![s(id), own(order), own(ends), s(why), own(at)],
        ),
        run(RELEASE_SQL, vec![None, s(id)]),
    ]
}

fn sale(order: Value, seller: Value) -> Value {
    json!({ "orderId": order, "sellerAccountId": seller })
}

#[test]
fn a_warning_waits_for_each_sellers_dispute() {
    assert_eq!(
        steps(
            FRAUD_WARNING,
            json!({
                "earlyFraudWarningId": "issfr 1",
                "orderIds": ["ord a", 2],
                "sellerPayouts": [
                    sale(json!("ord a"), json!("acc.s1")),
                    sale(json!("ord_z"), json!("acc_s1")),
                    "ord a",
                    sale(json!(2.0), json!("acc_s2")),
                ],
            })
        ),
        Ok(vec![
            waits(
                "fraud_issfr_1_ord_a_acc_s1",
                Some("ord a"),
                "dispute-won:acc.s1"
            ),
            run(RELEASE_SQL, vec![s("fraud_issfr_1_ord_a_acc_s1"), None]),
            waits("fraud_issfr_1_2_acc_s2", Some("2"), "dispute-won:acc_s2"),
            run(RELEASE_SQL, vec![s("fraud_issfr_1_2_acc_s2"), None]),
        ])
    );
}

#[test]
fn only_a_dispute_the_seller_won_ends_a_hold() {
    let dispute = |state: Value, message: Value| {
        steps(
            DISPUTED,
            json!({
                "disputeLifecycleState": state, "disputeMessage": message, "disputedAt": AT,
                "orderIds": ["ord_1"], "sellerPayouts": [sale(json!("ord_1"), json!("acc_1"))],
            }),
        )
    };
    assert_eq!(
        dispute(json!("won"), json!("won")),
        Ok(ended(
            "dispute-won:ord_1:acc_1",
            Some("ord_1"),
            Some("dispute-won:acc_1"),
            "stripe-dispute-won",
            Some(AT)
        ))
    );
    for (state, message) in [
        (json!("won"), json!("warning_closed")),
        (json!("won"), json!(null)),
        (json!("lost"), json!("won")),
        (json!(["won"]), json!("won")),
    ] {
        assert_eq!(dispute(state, message), Ok(vec![]));
    }
    // Nothing else of a dispute that was not won is read.
    assert_eq!(steps(DISPUTED, json!({})), Ok(vec![]));
}

#[test]
fn sales_are_read_as_the_incumbent_reads_them() {
    let read = |orders: Value, payouts: Value| {
        steps(
            FRAUD_WARNING,
            json!({ "earlyFraudWarningId": "w", "orderIds": orders, "sellerPayouts": payouts }),
        )
    };
    // The orders are read for a payout only.
    assert_eq!(read(json!(null), json!([])), Ok(vec![]));
    assert_eq!(read(json!("ord_1"), json!([])), Ok(vec![]));
    let one = json!([sale(json!("o"), json!("s"))]);
    assert_eq!(read(json!(null), one.clone()), Err(Stop::Throw("orderIds")));
    assert_eq!(read(json!({}), one.clone()), Err(Stop::Throw("orderIds")));
    assert_eq!(read(json!("o"), one), Err(Stop::Stall("orderIds")));
    for payouts in [json!(null), json!("x"), json!({}), json!([null])] {
        assert_eq!(
            read(json!(["o"]), payouts),
            Err(Stop::Throw("sellerPayouts"))
        );
    }
    assert_eq!(
        read(json!([null]), json!([{ "orderId": null }])),
        Ok(vec![
            waits("fraud_w_null_undefined", None, "dispute-won:undefined"),
            run(RELEASE_SQL, vec![s("fraud_w_null_undefined"), None]),
        ])
    );
    assert_eq!(
        read(json!(["o"]), json!([sale(json!("o"), json!(["s"]))])),
        Err(Stop::Stall("sellerAccountId"))
    );
}

#[test]
fn a_refund_resolution_waits_for_its_refund_or_its_coverage() {
    let resolution = |kind: &str, order: Value| {
        steps(
            RESOLVED,
            json!({ "supportRequestId": "sup_sup_1", "orderId": order, "resolution": { "resolutionType": kind } }),
        )
    };
    let settled = || {
        [
            waits("sup_sup_1", Some("ord_ord_1"), "coverage-settled:sup_sup_1"),
            run(RELEASE_SQL, vec![s("sup_sup_1"), None]),
        ]
    };
    let refund = || waits("sup_sup_1", Some("ord_ord_1"), "rfd_support_sup_1");
    for kind in ["full-refund", "partial-refund", "return-for-refund"] {
        let mut expected = vec![refund()];
        expected.extend(settled());
        assert_eq!(resolution(kind, json!("ord_ord_1")), Ok(expected));
    }
    let mut expected = vec![
        refund(),
        waits("sup_sup_1", Some("ord_ord_1"), "rfd_cancelled_ord_1"),
    ];
    expected.extend(settled());
    assert_eq!(resolution("cancel-order", json!("ord_ord_1")), Ok(expected));
    for kind in ["replacement", "Full-refund", "no-action"] {
        assert_eq!(resolution(kind, json!(["ord_1"])), Ok(vec![]));
    }
    // Only a cancelled order's id has to be a string.
    assert_eq!(
        resolution("full-refund", json!(7)).unwrap()[0],
        waits("sup_sup_1", Some("7"), "rfd_support_sup_1")
    );
    assert_eq!(
        resolution("cancel-order", json!(7)),
        Err(Stop::Throw("orderId"))
    );
    assert_eq!(
        resolution("full-refund", json!(["o"])),
        Err(Stop::Stall("orderId"))
    );
    assert_eq!(
        steps(
            RESOLVED,
            json!({ "supportRequestId": 7, "resolution": { "resolutionType": "full-refund" } })
        ),
        Err(Stop::Throw("supportRequestId"))
    );
    assert_eq!(
        steps(
            RESOLVED,
            json!({ "supportRequestId": 7, "resolution": "full-refund" })
        ),
        Ok(vec![])
    );
    for data in [json!({}), json!({ "resolution": null })] {
        assert_eq!(steps(RESOLVED, data), Err(Stop::Throw("resolution")));
    }
}

#[test]
fn a_remedy_without_coverage_waits_for_its_own_refund() {
    let remedy = |coverage: Value, id: Value| {
        steps(
            REFUND_RELEASED,
            json!({ "supportRequestId": "sup_1", "remedyId": id, "coverageId": coverage }),
        )
    };
    for coverage in [json!(null), json!(""), json!(0), json!(false)] {
        assert_eq!(
            remedy(coverage, json!("rmd_rmd_1")),
            Ok(vec![
                run(AWAIT_REFUND_SQL, vec![s("sup_1"), s("rfd_rmd_1")]),
                run(RELEASE_SQL, vec![s("sup_1"), None]),
            ])
        );
    }
    for coverage in [json!("cov_1"), json!(1), json!(true), json!([])] {
        assert_eq!(remedy(coverage, json!(null)), Ok(vec![]));
    }
    assert_eq!(remedy(json!(null), json!(3)), Err(Stop::Throw("remedyId")));
}

#[test]
fn a_settled_coverage_ends_its_requests_hold() {
    assert_eq!(
        steps(
            COVERAGE_SETTLED,
            json!({ "coverageId": "cov_1", "supportRequestId": "sup_1", "occurredAt": AT })
        ),
        Ok(ended(
            "cov_1",
            None,
            Some("coverage-settled:sup_1"),
            "coverage-reconciled",
            Some(AT)
        ))
    );
}

#[test]
fn a_refund_is_named_for_each_of_its_possible_debits() {
    let refund = |refund: Value, orders: Value| {
        steps(
            REFUNDED,
            json!({ "paymentId": "pay_1", "refundId": refund, "orderIds": orders }),
        )
    };
    let mut expected = ended(
        "led_refund_pay_1_ord_1_3",
        Some("ord_1"),
        Some("rfd_1"),
        "support-refund-posted",
        None,
    );
    expected.extend(ended(
        "led_refund_pay_1_null_3",
        None,
        Some("rfd_1"),
        "support-refund-posted",
        None,
    ));
    assert_eq!(refund(json!("rfd_1"), json!(["ord_1", null])), Ok(expected));
    for none in [json!(null), json!(""), json!(0)] {
        assert_eq!(refund(none, json!(null)), Ok(vec![]));
    }
    for orders in [json!([]), json!("")] {
        assert_eq!(refund(json!("rfd_1"), orders), Ok(vec![]));
    }
    for orders in [json!(null), json!({}), json!(1)] {
        assert_eq!(refund(json!("rfd_1"), orders), Err(Stop::Throw("orderIds")));
    }
    assert_eq!(
        refund(json!("rfd_1"), json!("ord_1")),
        Err(Stop::Stall("orderIds"))
    );
}

#[test]
fn a_refund_debit_is_in_the_wallet() {
    let entry = |kind: &str, direction: &str| {
        steps(
            LEDGER_POSTED,
            json!({ "ledgerEntryId": "led_1", "kind": kind, "direction": direction, "orderId": "ord_1", "postedAt": AT }),
        )
    };
    assert_eq!(
        entry("refund", "debit"),
        Ok(ended(
            "led_1",
            Some("ord_1"),
            None,
            "support-refund-posted",
            Some(AT)
        ))
    );
    for (kind, direction) in [("refund", "credit"), ("sale", "debit")] {
        assert_eq!(entry(kind, direction), Ok(vec![]));
    }
}

/// Added money moves through a wallet as events of its own and as parts of entries. None of it ends a hold, and a
/// refund's debit is read the same whatever it drew on.
#[test]
fn added_money_ends_no_hold() {
    let source = include_str!("../../../../domain/domain.ts");
    let wallet: std::collections::BTreeSet<&str> = source
        .split('"')
        .filter(|text| text.starts_with("settlement.wallet."))
        .collect();
    let added = wallet
        .iter()
        .filter(|kind| kind.contains(".prepaid-"))
        .count();
    assert_eq!(added, 8, "{wallet:?}");
    for kind in wallet.into_iter().chain(["settlement.wallet.not-known.v9"]) {
        let handled = SETTLEMENT_EVENT_TYPES.contains(&kind);
        assert_eq!(handled, kind == LEDGER_POSTED, "{kind}");
        // The pass steps over a type that is not handled, whatever its payload holds.
        let planned = plan(&fact(kind, json!(["-1.00"])));
        assert_eq!(planned.is_some(), handled, "{kind}");
    }
    let entry = |kind: &str, direction: &str, extra: Value| {
        let mut entry = json!({
            "ledgerEntryId": "led_1", "kind": kind, "direction": direction, "amount": "30.00", "orderId": "ord_1",
            "fundsStatus": "available", "postedAt": AT,
        });
        let more = extra.as_object().unwrap().clone();
        entry.as_object_mut().unwrap().extend(more);
        steps(LEDGER_POSTED, entry)
    };
    let split = json!({ "prepaidPortions": [{ "fundingId": "wfp_1", "amount": "12.50" }, { "fundingId": "wfp_2", "amount": "7.50" }] });
    for (kind, direction) in [
        ("wallet-funding-clawback", "debit"),
        ("platform-purchase", "debit"),
        ("fee", "debit"),
        ("refund", "credit"),
        ("not-known", "debit"),
    ] {
        assert_eq!(entry(kind, direction, split.clone()), Ok(vec![]), "{kind}");
    }
    let plain = entry("refund", "debit", json!({}));
    assert_eq!(plain.as_ref().unwrap().len(), 2);
    for extra in [
        split,
        json!({ "amount": "-30.00" }),
        json!({ "amount": null, "fundsStatus": "pending" }),
        json!({ "spendHoldId": "wsh_1", "prepaidPortions": "-1" }),
    ] {
        assert_eq!(entry("refund", "debit", extra), plain);
    }
}

#[test]
fn an_operators_release_keeps_the_version_it_was_for() {
    assert_eq!(
        steps(
            OPERATOR_RELEASED,
            json!({ "supportRequestId": "sup_1", "holdVersion": 4, "reason": "operator-released", "releasedAt": AT })
        ),
        Ok(vec![run(
            OPERATOR_SQL,
            vec![s("sup_1"), s("4"), s("operator-released"), s(AT)]
        )])
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_pass_by() {
    for payload in [json!(null), json!("sup_1"), json!(3), json!([])] {
        for kind in [RESOLVED, DISPUTED, LEDGER_POSTED] {
            assert_eq!(steps(kind, payload.clone()), Err(Stop::Stall("payload")));
        }
    }
    assert_eq!(plan(&fact("payments.payment-created", json!({}))), None);
}
