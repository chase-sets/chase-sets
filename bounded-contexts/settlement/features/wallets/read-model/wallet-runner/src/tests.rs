use super::*;
use crate::notice::{Adjustment, Notice, format_money};
use serde_json::json;

/// The incumbent handlers and the notices they enqueue, pinned whole so a change to
/// any bind or text fails here until it is mirrored.
const PINS: [(&str, usize, u64); 5] = [
    ("projection.ts", 20254, 0xf9e3_2b2a_00ff_814c),
    (
        "wallet-adjustment-projection.ts",
        14288,
        0x83f1_19cc_a17b_f24c,
    ),
    (
        "wallet-adjustment-display-reference.ts",
        2448,
        0x73e4_558b_ea4a_fc5d,
    ),
    (
        "wallet-adjustment-notification-intents.ts",
        9112,
        0xf938_ed17_1ca0_9f34,
    ),
    ("localization/money.ts", 3431, 0xfff4_cc7b_cb40_fe62),
];

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

const WALLETS: &str = include_str!("../../projection.ts");
const ADJUSTMENTS: &str = include_str!("../../wallet-adjustment-projection.ts");

#[test]
fn the_incumbent_is_pinned_whole() {
    let sources = [
        WALLETS,
        ADJUSTMENTS,
        include_str!("../../wallet-adjustment-display-reference.ts"),
        include_str!(
            "../../../integrations/transactional-notifications/wallet-adjustment-notification-intents.ts"
        ),
        include_str!("../../../../../../../contracts/localization/money.ts"),
    ];
    for ((name, length, hash), source) in PINS.into_iter().zip(sources) {
        let text = source.replace("\r\n", "\n");
        assert_eq!(
            (text.len(), fnv(&text)),
            (length, hash),
            "{name} changed: revisit the port"
        );
    }
    let prepaid = include_str!("../../../domain/prepaid.ts").replace("\r\n", "\n");
    assert!(prepaid.contains(
        r#"export function sumPrepaidPortions(portions: readonly WalletPrepaidPortion[] | undefined): string {
  return (portions ?? []).reduce((total, portion) => addMoney(total, portion.amount), ZERO);
}"#
    ));
}

const AT: &str = "2026-12-01T00:00:00.000Z";
const ID: &str = "wad_01JFXYZ8ABCDEFGHJKMNPQRSTV";
const LATER: &str = "wad_01JFXYZ8ABCDEFGHJKMNPQRST0";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "settlement.wallet-acc_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Vec<Statement> {
    plan(&fact(kind, payload)).unwrap_or_else(|stop| panic!("{kind}: {stop:?}"))
}

fn stop(kind: &str, payload: Value) -> Stop {
    plan(&fact(kind, payload)).expect_err(kind)
}

/// Binds as text, with `null` for SQL NULL.
fn shown(statement: &Statement) -> Vec<&str> {
    let values = statement.values.iter();
    values
        .map(|value| value.as_deref().unwrap_or("null"))
        .collect()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:settlement:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:settlement.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Settlement's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runners = contract["runners"].as_array().unwrap();
    let mut found = runners
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION));
    let s = found.next().unwrap();
    assert!(found.next().is_none());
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
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(s["handlers"].as_object().unwrap().len(), EVENT_TYPES.len());
}

/// Settlement declares no group for these pages, so a rebuild replays over them,
/// and it declares the route a notice links to.
#[test]
fn the_context_declares_no_reset() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups = context["projectionGroups"].as_array().unwrap();
    assert!(
        groups
            .iter()
            .all(|group| group["projectionName"] != json!(PROJECTION))
    );
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "settlement-wallet-projection",
        handlers: {
          ...buildWalletProjectionHandlers(deps.db),
          ...buildWalletAdjustmentProjectionHandlers(deps.db, deps.notificationOutbox),
        },
      }),"#
    ));
    let route = r#""routePath": "account/wallet/adjustments/:reference""#;
    assert!(include_str!("../../../../../context.json").contains(route));
}

/// The statements are the incumbent's text, and it has no other.
#[test]
fn the_statements_are_the_incumbents() {
    let wallets = [
        sql::OPEN_ITEM,
        sql::CLOSE_ITEM,
        sql::MOVEMENT,
        sql::MOVE_PREPAID,
        sql::OPENED,
        sql::ENTRY,
        sql::MOVE_BALANCES,
        sql::ENTRY_AVAILABLE,
        sql::RELEASE_PENDING,
        sql::NEGATIVE,
        sql::COLLECTIONS,
        sql::RECOVERED,
        sql::HOLD,
        sql::HOLD_RELEASED,
        sql::HOLD_RETIRED,
        sql::HOLD_EXPIRY,
    ];
    let adjustments = [
        sql::REQUESTED_PAGE,
        sql::FIRST_APPROVED_PAGE,
        sql::APPROVED_PAGE,
        sql::REJECTED_PAGE,
        sql::POSTED_PAGE,
        sql::REVERSED_PAGE,
        sql::BALANCE_AFTER,
    ];
    for (source, statements) in [(WALLETS, &wallets[..]), (ADJUSTMENTS, &adjustments[..])] {
        let source = source.replace("\r\n", "\n");
        let mut at = 0;
        for sql in statements {
            let found = source[at..].find(&format!("`{sql}`,")).expect(sql);
            at += found + sql.len();
        }
        assert_eq!(source.matches(".query").count(), statements.len());
    }
    let outbox = include_str!("../../../../../../../infrastructure/notification-outbox/index.ts")
        .replace("\r\n", "\n")
        .replace("${tableName}", "notification_outbox");
    assert!(outbox.contains(&format!("`{}`,", sql::ENQUEUE)));
    assert!(outbox.contains(&format!(
        "const DEFAULT_MAX_ATTEMPTS = {};",
        notice::MAX_ATTEMPTS
    )));
    let readiness =
        include_str!("../../../../payout-readiness/read-model/queries.ts").replace("\r\n", "\n");
    assert!(
        readiness.contains("  return {\n    ...row,\n    status: normalizeStatus(row.status),")
    );
}

fn entry_with(extra: Value) -> Value {
    let mut data = json!({
        "accountId": "acc_1",
        "ledgerEntryId": "led_1",
        "kind": "sale",
        "direction": "credit",
        "amount": "12.5",
        "currencyCode": "usd",
        "fundsStatus": "pending",
        "orderId": "ord_1",
        "paymentId": null,
        "description": "A sale",
        "postedAt": AT,
    });
    let own = data.as_object_mut().unwrap();
    own.extend(extra.as_object().unwrap().clone());
    data
}

#[test]
fn an_entry_writes_its_row_and_then_moves_the_wallet() {
    let statements = planned(ENTRY_POSTED, entry_with(json!({})));
    let [entry, moved] = statements.as_slice() else {
        panic!("{statements:?}")
    };
    assert_eq!((entry.sql, entry.once), (sql::ENTRY, true));
    assert_eq!(
        shown(entry),
        [
            "led_1", "acc_1", "sale", "credit", "12.5", "usd", "pending", "ord_1", "null", "null",
            "A sale", AT, "0.00",
        ]
    );
    assert_eq!((moved.sql, moved.once), (sql::MOVE_BALANCES, false));
    assert_eq!(
        shown(moved),
        ["acc_1", "12.50", "0.00", "12.50", "0.00", AT, "0.00"]
    );
}

/// What each kind of entry moves: pending, available, credited, debited and prepaid.
#[test]
fn an_entry_moves_what_the_incumbent_moves() {
    let portions = |amounts: &[&str]| {
        let portion = |amount| json!({ "fundingId": "wfn_1", "amount": amount });
        amounts.iter().map(portion).collect::<Value>()
    };
    for (extra, moved) in [
        (
            json!({ "fundsStatus": "available" }),
            ["0.00", "12.50", "12.50", "0.00", "0.00"],
        ),
        (
            json!({ "fundsStatus": "available", "direction": "debit" }),
            ["0.00", "-12.50", "0.00", "12.50", "0.00"],
        ),
        // Only the rest of a spend moves the other balances.
        (
            json!({
                "fundsStatus": "available",
                "direction": "debit",
                "prepaidPortions": portions(&["5.00", "2.25"]),
            }),
            ["0.00", "-5.25", "0.00", "5.25", "-7.25"],
        ),
        (
            json!({ "direction": "credit", "prepaidPortions": portions(&["12.50"]) }),
            ["0.00", "0.00", "0.00", "0.00", "12.50"],
        ),
        // A debit of nothing else writes the sign all the same.
        (
            json!({ "direction": "debit", "prepaidPortions": portions(&["12.50"]) }),
            ["-0.00", "0.00", "0.00", "0.00", "-12.50"],
        ),
        // PostgreSQL refuses two signs on both sides.
        (
            json!({ "direction": "debit", "amount": "-1" }),
            ["--1.00", "0.00", "0.00", "-1.00", "0.00"],
        ),
        // Anything but a credit is signed as a debit, but only a debit counts as one.
        (
            json!({ "direction": "other", "fundsStatus": "held" }),
            ["0.00", "0.00", "0.00", "0.00", "0.00"],
        ),
    ] {
        let statements = planned(ENTRY_POSTED, entry_with(extra.clone()));
        let shown = shown(&statements[1]);
        assert_eq!([&shown[1..5], &shown[6..]].concat(), moved, "{extra}");
    }
}

#[test]
fn an_amount_that_is_not_one_quarantines() {
    for (extra, name) in [
        (json!({ "amount": null }), "amount"),
        (json!({ "amount": 12 }), "amount"),
        (json!({ "amount": "1.005" }), "amount"),
        (json!({ "amount": "10000000000" }), "amount"),
        (json!({ "prepaidPortions": "x" }), "prepaidPortions"),
        (json!({ "prepaidPortions": [null] }), "prepaidPortions"),
        (
            json!({ "prepaidPortions": [{ "amount": 1 }] }),
            "prepaidPortions",
        ),
        // The sum is past what an amount can be.
        (
            json!({ "prepaidPortions": [{ "amount": "9999999999.99" }, { "amount": "0.01" }] }),
            "amount",
        ),
        (
            json!({ "amount": "9999999999.99", "prepaidPortions": [{ "amount": "-0.01" }] }),
            "amount",
        ),
    ] {
        assert_eq!(
            stop(ENTRY_POSTED, entry_with(extra.clone())),
            Stop::Poison(name),
            "{extra}"
        );
    }
    // The member itself is bound as it stands, and a list has no form here.
    assert_eq!(
        stop(ENTRY_POSTED, entry_with(json!({ "orderId": ["ord_1"] }))),
        Stop::Unrendered("orderId")
    );
}

#[test]
fn a_wallet_fact_binds_the_incumbents_values() {
    let data = json!({
        "accountId": "acc_1",
        "currencyCode": "usd",
        "openedAt": "t-opened",
        "enteredAt": "t-entered",
        "negativeSince": "t-since",
        "recoveredAt": "t-recovered",
        "holdId": "hold_1",
        "paymentId": "pay_1",
        "amount": "4.00",
        "placedAt": "t-placed",
        "expiresAt": null,
        "prepaidPortions": [{ "fundingId": "wfn_1", "amount": "1.5" }],
        "reason": "captured",
        "releasedAt": "t-released",
        "retiredAt": "t-retired",
        "setAt": "t-set",
        "ledgerEntryId": "led_1",
        "availableAt": "t-available",
    });
    let cases: [(&str, &str, &[&str]); 9] = [
        (OPENED, sql::OPENED, &["acc_1", "usd", "t-opened"]),
        (NEGATIVE_ENTERED, sql::NEGATIVE, &["acc_1", "t-entered"]),
        (
            COLLECTIONS_OPENED,
            sql::COLLECTIONS,
            &["acc_1", "t-since", "t-opened"],
        ),
        (
            NEGATIVE_RECOVERED,
            sql::RECOVERED,
            &["acc_1", "t-recovered"],
        ),
        (
            HOLD_PLACED,
            sql::HOLD,
            &[
                "hold_1", "acc_1", "pay_1", "4.00", "usd", "t-placed", "null", "1.50",
            ],
        ),
        (
            HOLD_RELEASED,
            sql::HOLD_RELEASED,
            &["hold_1", "captured", "t-released"],
        ),
        (
            HOLD_RETIRED,
            sql::HOLD_RETIRED,
            &["hold_1", "acc_1", "pay_1", "usd", "t-retired", "captured"],
        ),
        (
            HOLD_EXPIRY,
            sql::HOLD_EXPIRY,
            &["hold_1", "acc_1", "null", "t-set"],
        ),
        (PROOF_CREDIT, "", &[]),
    ];
    for (kind, sql, values) in cases {
        let statements = planned(kind, data.clone());
        if sql.is_empty() {
            assert!(statements.is_empty(), "{kind}");
            continue;
        }
        assert_eq!(statements.len(), 1, "{kind}");
        assert_eq!((statements[0].sql, statements[0].once), (sql, false));
        assert_eq!(shown(&statements[0]), values, "{kind}");
    }
    let released = planned(ENTRY_AVAILABLE, data);
    assert_eq!(
        (released[0].sql, released[0].once),
        (sql::ENTRY_AVAILABLE, true)
    );
    assert_eq!(shown(&released[0]), ["led_1", "t-available"]);
    assert_eq!(released[1].sql, sql::RELEASE_PENDING);
    assert_eq!(shown(&released[1]), ["acc_1", "4.00", "t-available"]);
    // Only a fact that says so is of a debit.
    for (direction, amount, told) in [
        (json!("debit"), json!("4.00"), "-4.00"),
        (json!("debit"), json!(4), "-4"),
        (json!("debit"), json!(null), "-null"),
        (json!("credit"), json!("4.00"), "4.00"),
        (json!(null), json!("4.00"), "4.00"),
    ] {
        let data = json!({ "accountId": "acc_1", "ledgerEntryId": "led_1", "amount": amount, "availableAt": "t", "direction": direction });
        let released = planned(ENTRY_AVAILABLE, data);
        assert_eq!(shown(&released[1]), ["acc_1", told, "t"], "{direction}");
    }
}

fn prepaid_fact() -> Value {
    json!({
        "accountId": "acc_1",
        "ledgerEntryId": "led_1",
        "fundingId": "wfn_1",
        "refundId": "ref_1",
        "reservationId": "res_1",
        "factId": "fact_1",
        "reason": "no-reservation",
        "disputeId": "dp_1",
        "requestedAmount": "25.00",
        "amount": "10.00",
        "disputeAmount": "20.00",
        "disputeFeeAmount": "15.00",
        "prepaidPortions": [{ "fundingId": "wfn_1", "amount": "8.00" }],
        "currencyCode": "usd",
        "capturedAt": "t-1",
        "committedAt": "t-2",
        "creditedAt": "t-3",
        "appliedAt": "t-4",
        "reservedAt": "t-5",
        "releasedAt": "t-6",
        "recordedAt": "t-7",
    })
}

#[test]
fn added_funds_move_only_the_prepaid_balance() {
    for (kind, item, entry, moved) in [
        (
            FUNDED,
            None,
            ["wallet-funding", "credit", "25.00", "Funds added by card"],
            ["25.00", "t-1"],
        ),
        (
            REFUND_COMMITTED,
            Some(["refund-reservation", "res_1", "committed"]),
            [
                "wallet-funding-refund",
                "debit",
                "10.00",
                "Added funds refunded to card",
            ],
            ["-10.00", "t-2"],
        ),
        (
            REFUND_FAILURE,
            None,
            [
                "wallet-funding-refund-failure",
                "credit",
                "10.00",
                "Refund to card did not go through",
            ],
            ["10.00", "t-3"],
        ),
        (
            CLAWED_BACK,
            Some(["dispute", "dp_1", "applied"]),
            [
                "wallet-funding-clawback",
                "debit",
                "8.00",
                "Added funds taken back after a lost card dispute",
            ],
            ["-8.00", "t-4"],
        ),
    ] {
        let statements = planned(kind, prepaid_fact());
        let mut own = statements.iter();
        let at = moved[1];
        if let Some([what, id, status]) = item {
            let closed = own.next().unwrap();
            assert_eq!((closed.sql, closed.once), (sql::CLOSE_ITEM, false));
            assert_eq!(shown(closed), ["acc_1", what, id, status, at]);
        }
        let row = own.next().unwrap();
        assert_eq!((row.sql, row.once), (sql::MOVEMENT, true));
        let [name, direction, amount, description] = entry;
        assert_eq!(
            shown(row),
            [
                "led_1",
                "acc_1",
                name,
                direction,
                amount,
                "usd",
                description,
                at
            ]
        );
        let wallet = own.next().unwrap();
        assert_eq!((wallet.sql, wallet.once), (sql::MOVE_PREPAID, false));
        assert_eq!(shown(wallet), ["acc_1", moved[0], at]);
        assert!(own.next().is_none());
    }
    // A dispute that Prepaid Balance covered none of only ends.
    let mut uncovered = prepaid_fact();
    uncovered["prepaidPortions"] = json!([]);
    let statements = planned(CLAWED_BACK, uncovered);
    assert_eq!(statements.len(), 1);
    assert_eq!(statements[0].sql, sql::CLOSE_ITEM);
}

#[test]
fn refunds_and_disputes_get_a_row_an_operator_can_read() {
    for (kind, values) in [
        (
            REFUND_RESERVED,
            [
                "refund-reservation",
                "res_1",
                "ref_1",
                "10.00",
                "null",
                "active",
                "null",
                "t-5",
            ],
        ),
        (
            REFUND_EXCEPTION,
            [
                "refund-exception",
                "res_1:fact_1:no-reservation",
                "ref_1",
                "10.00",
                "null",
                "open",
                "no-reservation",
                "t-7",
            ],
        ),
        (
            DISPUTE_LOST,
            [
                "dispute", "dp_1", "null", "20.00", "15.00", "pending", "null", "t-7",
            ],
        ),
    ] {
        let statements = planned(kind, prepaid_fact());
        assert_eq!(statements.len(), 1);
        assert_eq!(statements[0].sql, sql::OPEN_ITEM);
        let mut shown = shown(&statements[0]);
        assert_eq!(shown.remove(0), "acc_1");
        assert_eq!(shown.remove(2), "wfn_1");
        assert_eq!(shown, values, "{kind}");
    }
    let released = planned(REFUND_RELEASED, prepaid_fact());
    assert_eq!(
        shown(&released[0]),
        ["acc_1", "refund-reservation", "res_1", "released", "t-6"]
    );
    // A template writes what is missing as JavaScript does.
    let bare = json!({ "accountId": "acc_1", "factId": null, "reason": 7 });
    let bare = planned(REFUND_EXCEPTION, bare);
    assert_eq!(shown(&bare[0])[2], "undefined:null:7");
}

fn adjustment_fact() -> Value {
    json!({
        "adjustmentId": ID,
        "targetAccountId": "acc_1",
        "direction": "credit",
        "amount": "1250.00",
        "currencyCode": "usd",
        "reasonCode": "support-resolution",
        "explanation": null,
        "evidenceReferences": ["case 1", { "b": 1, "a": 2 }],
        "requestedBy": "usr_1",
        "requestedAt": "t-1",
        "selfBenefiting": false,
        "approvedBy": "usr_2",
        "approvedAt": "t-2",
        "controls": {
            "highValueCreditThresholdAmount": "100.00",
            "highValueDebitThresholdAmount": "50.00",
            "recentAuthMaxAgeMinutes": 15,
        },
        "elevationRequired": true,
        "elevationApprovedBy": "usr_3",
        "createsOrIncreasesNegativeBalance": false,
        "reversalAfterFundsSettled": true,
        "rejectedBy": "usr_4",
        "rejectedAt": "t-3",
        "rejectionReason": "No",
        "ledgerEntryId": "led_1",
        "postedAt": "t-4",
        "availableBalanceBefore": "-3.00",
        "availableBalanceAfter": "1247.00",
        "reversalAdjustmentId": LATER,
        "reversedAt": "t-5",
    })
}

#[test]
fn an_adjustment_binds_the_incumbents_values() {
    let cases: [(&str, &str, &[&str]); 6] = [
        (
            FIRST_APPROVED,
            sql::FIRST_APPROVED_PAGE,
            &[
                ID, "usr_2", "t-2", "null", "false", "true", "100.00", "50.00", "15",
            ],
        ),
        (
            REQUESTED,
            sql::REQUESTED_PAGE,
            &[
                ID,
                "acc_1",
                "WAD-MNPQRSTV",
                "credit",
                "1250.00",
                "usd",
                "support-resolution",
                "null",
                r#"["case 1",{"a":2,"b":1}]"#,
                "null",
                "usr_1",
                "t-1",
                "false",
            ],
        ),
        (
            APPROVED,
            sql::APPROVED_PAGE,
            &[
                ID, "usr_2", "t-2", "true", "[]", "usr_3", "false", "true", "100.00", "50.00", "15",
            ],
        ),
        (REJECTED, sql::REJECTED_PAGE, &[ID, "usr_4", "t-3", "No"]),
        (
            POSTED,
            sql::POSTED_PAGE,
            &[ID, "led_1", "t-4", "-3.00", "1247.00"],
        ),
        (REVERSED, sql::REVERSED_PAGE, &[ID, LATER, "t-5"]),
    ];
    for (kind, sql, values) in cases {
        let statements = planned(kind, adjustment_fact());
        assert_eq!(statements.len(), 1, "{kind}");
        assert_eq!((statements[0].sql, statements[0].once), (sql, false));
        assert_eq!(shown(&statements[0]), values, "{kind}");
    }
    // Two ids that end alike collide on the unique index, and neither side retries.
    let mut alike = adjustment_fact();
    alike["adjustmentId"] = json!("wad_01JFXYZ8AAAAAAAAAAMNPQRSTV");
    assert_eq!(shown(&planned(REQUESTED, alike)[0])[2], "WAD-MNPQRSTV");
}

#[test]
fn an_approval_without_its_controls_quarantines() {
    for (kind, limits) in [(FIRST_APPROVED, 6), (APPROVED, 8)] {
        let mut data = adjustment_fact();
        data["controls"] = json!(null);
        assert_eq!(stop(kind, data.clone()), Stop::Poison("controls"));
        let mut listed = data.clone();
        listed["approvedBy"] = json!(["usr_2"]);
        assert_eq!(stop(kind, listed), Stop::Poison("controls"));
        // A member of a text is undefined, which binds NULL.
        data["controls"] = json!("none");
        assert_eq!(shown(&planned(kind, data)[0])[limits..], ["null"; 3]);
    }
}

/// The reasons are written as they stand. Only the approval has a list for none.
#[test]
fn a_first_approval_binds_its_reasons() {
    let reasons = json!(["high-value-credit", "reversal \"é\""]);
    for (reasons, first, both) in [
        (
            Some(reasons),
            Some(r#"["high-value-credit","reversal \"é\""]"#),
            r#"["high-value-credit","reversal \"é\""]"#,
        ),
        (Some(json!([])), Some("[]"), "[]"),
        (Some(json!(null)), Some("null"), "[]"),
        (None, None, "[]"),
    ] {
        let mut data = adjustment_fact();
        if let Some(reasons) = reasons {
            data["elevationReasons"] = reasons;
        }
        let bound = |kind, at: usize| planned(kind, data.clone())[0].values[at].clone();
        assert_eq!(bound(FIRST_APPROVED, 3).as_deref(), first);
        assert_eq!(bound(APPROVED, 4).as_deref(), Some(both));
    }
}

#[test]
fn other_facts_are_skipped_and_a_payload_that_is_no_object_stalls() {
    assert_eq!(
        plan(&fact("settlement.payout.requested", json!({}))),
        Ok(vec![])
    );
    assert_eq!(stop(OPENED, json!("x")), Stop::Data);
}

fn adjustment(direction: &str) -> Adjustment {
    Adjustment {
        account: "acc_1".into(),
        direction: direction.into(),
        amount: "1250.00".into(),
        currency: "usd".into(),
    }
}

fn written(notice: &Notice) -> Value {
    serde_json::from_str(&notice.message_json).unwrap()
}

#[test]
fn a_posted_adjustment_tells_its_account() {
    let row = fact(POSTED, adjustment_fact());
    let email = Some(" seller@example.test ");
    let own = notice::posted(&row, &adjustment("credit"), "support-resolution", email).unwrap();
    let key = format!("settlement:wallet_adjustment_posted:{ID}");
    assert_eq!(own.idempotency_key, key);
    assert_eq!(own.correlation_id, "evt_1");
    let title = "You received a $1,250.00 wallet credit";
    let body = "Support case resolution. Your resulting wallet balance is $1,247.00. \
                Reference: WAD-MNPQRSTV.";
    let href = "/account/wallet/adjustments/WAD-MNPQRSTV";
    let data = format!(
        r#"{{"reasonCategory":"Support case resolution","signedAmount":"$1,250.00","resultingBalance":"$1,247.00","reference":"WAD-MNPQRSTV","actionHref":"{href}"}}"#
    );
    let email = format!(
        r#"{{"channel":"email","to":[{{"email":"seller@example.test"}}],"subject":"{title}","templateId":"wallet_adjustment_posted","templateVersion":1,"templateData":{data}}}"#
    );
    let web = format!(
        r#"{{"channel":"web","recipient":{{"accountId":"acc_1"}},"title":"{title}","body":"{body}","actionHref":"{href}"}}"#
    );
    assert_eq!(
        own.message_json,
        format!(
            r#"{{"messageType":"{POSTED}","criticality":"commerce","category":"order-critical","recipientAccountId":"acc_1","title":"{title}","body":"{body}","actionHref":"{href}","templateId":"wallet_adjustment_posted","templateVersion":1,"locale":"en","templateData":{data},"channels":[{email},{web}],"idempotencyKey":"{key}","correlationId":"evt_1","actor":{{"userId":null,"accountId":"acc_1"}}}}"#
        )
    );
    let encoded = key.replace(':', "%3A");
    let deliveries: Vec<_> = own
        .deliveries
        .iter()
        .map(|own| (own.id.clone(), own.channel, own.channel_json.clone()))
        .collect();
    assert_eq!(
        deliveries,
        [
            (
                format!("notification-delivery:v1:{encoded}:email:1"),
                "email",
                email
            ),
            (
                format!("notification-delivery:v1:{encoded}:web:2"),
                "web",
                web
            ),
        ]
    );
    let values = own.values(&own.deliveries[1], &row, "t-now");
    let values: Vec<&str> = values.iter().map(|v| v.as_deref().unwrap()).collect();
    assert_eq!(values[1..6], [&key, "web", POSTED, "commerce", "evt_1"]);
    assert_eq!(
        values[8..],
        ["evt_1", "9", AT, PROJECTION, "5", "t-now", "t-now"]
    );
}

/// An account without an address, or with an empty one, is told in its notification
/// center alone, as that message's first delivery.
#[test]
fn a_notice_without_an_address_is_only_shown() {
    let mut row = fact(POSTED, adjustment_fact());
    row.trace_id = Some("trace_1".into());
    for email in [None, Some(""), Some("  ")] {
        let own = notice::posted(&row, &adjustment("debit"), "fee-correction", email).unwrap();
        assert_eq!(own.correlation_id, "trace_1");
        assert_eq!(own.deliveries.len(), 1);
        assert!(own.deliveries[0].id.ends_with(":web:1"));
        let message = written(&own);
        assert_eq!(
            message["title"],
            json!("A $1,250.00 wallet debit was applied to your account")
        );
        assert_eq!(message["channels"].as_array().unwrap().len(), 1);
    }
}

#[test]
fn a_reversed_adjustment_names_both() {
    let row = fact(REVERSED, adjustment_fact());
    for (balance, text) in [(Some("-3.00"), "-$3.00"), (None, "$0.00")] {
        let own = notice::reversed(&row, &adjustment("credit"), balance, None).unwrap();
        assert_eq!(
            own.idempotency_key,
            format!("settlement:wallet_adjustment_reversed:{ID}")
        );
        let message = written(&own);
        assert_eq!(
            message["title"],
            json!("Wallet adjustment WAD-MNPQRSTV was reversed")
        );
        assert_eq!(
            message["body"],
            json!(format!(
                "The adjustment WAD-MNPQRSTV was reversed by a new correcting entry, \
                 WAD-MNPQRST0. Your resulting wallet balance is {text}."
            ))
        );
        assert!(own.message_json.contains(&format!(
            r#""templateData":{{"originalReference":"WAD-MNPQRSTV","reversalReference":"WAD-MNPQRST0","resultingBalance":"{text}","actionHref":"/account/wallet/adjustments/WAD-MNPQRSTV"}}"#
        )));
    }
}

#[test]
fn a_notice_that_cannot_be_written_stops() {
    let posted = |data: Value, own: &Adjustment, reason: &str| {
        notice::posted(&fact(POSTED, data), own, reason, None).unwrap_err()
    };
    let fee = "fee-correction";
    let credit = adjustment("credit");
    let with = |name: &str, value: Value| {
        let mut data = adjustment_fact();
        data[name] = value;
        data
    };
    // The link builder throws on an id that is not safe in a path, and formatting a
    // balance that is not text throws.
    for id in [json!("wad 1"), json!("a/b"), json!(".."), json!(7)] {
        assert_eq!(
            posted(with("adjustmentId", id), &credit, fee),
            Stop::Poison("adjustmentId")
        );
    }
    let balance = with("availableBalanceAfter", json!(12));
    assert_eq!(
        posted(balance, &credit, fee),
        Stop::Poison("availableBalanceAfter")
    );
    assert_eq!(
        posted(adjustment_fact(), &credit, "new"),
        Stop::Unrendered("reasonCode")
    );
    let euros = Adjustment {
        currency: "eur".into(),
        ..credit.clone()
    };
    assert_eq!(
        posted(adjustment_fact(), &euros, fee),
        Stop::Unrendered("currencyCode")
    );
    let reversed = fact(REVERSED, with("reversalAdjustmentId", json!(null)));
    assert_eq!(
        notice::reversed(&reversed, &credit, None, None),
        Err(Stop::Unrendered("reversalAdjustmentId"))
    );
}

#[test]
fn an_amount_is_shown_as_the_incumbent_shows_it() {
    for (amount, shown) in [
        ("0", "$0.00"),
        ("999.9", "$999.90"),
        ("1000", "$1,000.00"),
        ("-1234567.05", "-$1,234,567.05"),
        ("1e3", "1e3 USD"),
    ] {
        assert_eq!(format_money(amount, " usd ").unwrap(), shown);
    }
}

/// The notices' words are the English catalog's.
#[test]
fn the_words_are_the_catalogs() {
    let catalog =
        include_str!("../../../../../../../contracts/localization/locales/en/settlement.ts")
            .replace("\r\n", "\n");
    let path = "settlement.features.wallets.integrations.transactionalNotifications.walletAdjustmentNotificationIntents";
    for (key, text) in [
        (
            "reason.transaction.correction",
            "General transaction correction",
        ),
        ("reason.refund.correction", "Refund correction"),
        ("reason.fee.correction", "Fee correction"),
        ("reason.dispute.resolution", "Dispute resolution"),
        ("reason.fraud.recovery", "Fraud recovery"),
        ("reason.support.resolution", "Support case resolution"),
        ("reason.legal.obligation", "Legal correction"),
        ("reason.goodwill.cash.credit", "Goodwill credit"),
        ("reason.operational.error", "Operational correction"),
        ("reason.other", "Other correction"),
        (
            "posted.credit.title",
            "You received a {amount} wallet credit",
        ),
        (
            "posted.debit.title",
            "A {amount} wallet debit was applied to your account",
        ),
        (
            "posted.body",
            "{reasonCategory}. Your resulting wallet balance is {resultingBalance}. Reference: {reference}.",
        ),
        (
            "reversed.title",
            "Wallet adjustment {reference} was reversed",
        ),
        (
            "reversed.body",
            "The adjustment {originalReference} was reversed by a new correcting entry, {reversalReference}. Your resulting wallet balance is {resultingBalance}.",
        ),
    ] {
        let entry = format!("\"{path}.{key}\":\n    \"{text}\",");
        assert!(catalog.contains(&entry), "{key}");
    }
}
