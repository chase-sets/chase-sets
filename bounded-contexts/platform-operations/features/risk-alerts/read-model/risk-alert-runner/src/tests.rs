use super::*;
use crate::policy::{
    ACTIVE_SQL, Candidate, INTEGERS, POLICY_KEY, Unread, currency_code, decode, resolve,
};

const INCUMBENT_LENGTH: usize = 19456;
const INCUMBENT_FNV: u64 = 0xca7f_be80_fd0a_a687;
const POLICY_LENGTH: usize = 8426;
const POLICY_FNV: u64 = 0xa265_e2a5_f6f5_e861;

const AT: &str = "2026-12-01T00:00:00.000Z";
const ACTED: &str = "2026-11-30T12:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../context.json");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.listing-lst_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: ACTED.into(),
        trace_id: None,
    }
}

fn steps(kind: &str, payload: Value) -> Result<Vec<Step>, Stop> {
    plan(&fact(kind, payload))
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn run(sql: &'static str, values: &[Option<&str>]) -> Step {
    Step::Run(Statement {
        sql,
        values: values.iter().map(|v| v.map(str::to_owned)).collect(),
    })
}

#[test]
fn an_account_seeds_its_age_and_recounts_the_accounts_it_touches() {
    let expected = |created: &str| {
        let values = [Some("acc_1"), Some(created), Some(AT)];
        Ok(vec![
            run(ACCOUNT_SQL, &values),
            run(REVIEWER_SQL, &values),
            Step::RefreshTouched(s("acc_1")),
        ])
    };
    assert_eq!(
        steps(
            ACCOUNT_CREATED,
            json!({ "accountId": "acc_1", "createdAt": ACTED })
        ),
        expected(ACTED)
    );
    for absent in [
        json!({ "accountId": "acc_1" }),
        json!({ "accountId": "acc_1", "createdAt": null }),
    ] {
        assert_eq!(steps(ACCOUNT_CREATED, absent), expected(AT));
    }
    assert_eq!(
        steps(ACCOUNT_CREATED, json!({ "accountId": ["acc_1"] })),
        Err(Stop::Coercion("accountId"))
    );
}

#[test]
fn a_listing_is_a_versioned_source_with_its_value_and_currency() {
    let listing = |price: Value, currency: Value| {
        steps(
            LISTING_CREATED,
            json!({
                "listingId": "lst_1",
                "accountId": "acc_1",
                "priceAmount": price,
                "priceCurrencyCode": currency,
            }),
        )
    };
    let source = |cents: &str, currency: Option<&str>| {
        Ok(vec![
            run(
                SOURCE_SQL,
                &[
                    Some("listing-created"),
                    Some("lst_1"),
                    Some("acc_1"),
                    Some(ACTED),
                    Some(cents),
                    currency,
                    Some("4"),
                    None,
                    Some(AT),
                ],
            ),
            Step::Refresh(s("acc_1")),
        ])
    };
    assert_eq!(
        listing(json!("2500.5"), json!(" usd ")),
        source("250050", Some("USD"))
    );
    // `ß` uppercases to two letters, as JavaScript's `toUpperCase` writes it.
    assert_eq!(listing(json!("0"), json!("uß")), source("0", Some("USS")));
    for other in [
        json!("USDC"),
        json!("U$D"),
        json!(""),
        json!(840),
        json!(null),
    ] {
        assert_eq!(listing(json!(null), other), source("0", None));
    }
    // The amount throws before any bind is refused.
    for refused in [json!("1.234"), json!("-1"), json!(""), json!(12), json!({})] {
        assert_eq!(
            steps(
                LISTING_CREATED,
                json!({ "listingId": [], "accountId": "acc_1", "priceAmount": refused }),
            ),
            Err(Stop::Poison),
            "{refused}"
        );
    }
    assert_eq!(
        steps(LISTING_CREATED, json!({ "listingId": [] })),
        Err(Stop::Coercion("listingId"))
    );
}

#[test]
fn a_review_counts_against_its_subject_and_names_its_author() {
    let review = |author: Option<&str>| {
        vec![
            run(
                SOURCE_SQL,
                &[
                    Some("review-received"),
                    Some("rev_1"),
                    Some("acc_s"),
                    Some("2026-11-29T00:00:00.000Z"),
                    Some("0"),
                    None,
                    None,
                    author,
                    Some(AT),
                ],
            ),
            Step::Refresh(s("acc_s")),
        ]
    };
    let mut payload = json!({
        "reviewId": "rev_1",
        "authorAccountId": "acc_a",
        "subjectAccountId": "acc_s",
        "submittedAt": "2026-11-29T00:00:00.000Z",
    });
    assert_eq!(
        steps(REVIEW_SUBMITTED, payload.clone()),
        Ok(review(Some("acc_a")))
    );
    payload["authorAccountId"] = Value::Null;
    assert_eq!(steps(REVIEW_SUBMITTED, payload), Ok(review(None)));
}

#[test]
fn a_payment_counts_its_buyer_then_each_seller() {
    let source = |kind: &str, id: &str, account: &str, at: &str, cents: &str| {
        [
            run(
                SOURCE_SQL,
                &[
                    Some(kind),
                    Some(id),
                    Some(account),
                    Some(at),
                    Some(cents),
                    None,
                    None,
                    None,
                    Some(AT),
                ],
            ),
            Step::Refresh(s(account)),
        ]
    };
    let payouts = json!([
        { "orderId": "ord_1", "sellerAccountId": "acc_1" },
        { "orderId": null, "sellerAccountId": 7 },
        { "sellerAccountId": true },
        { "orderId": 2.50, "sellerAccountId": "acc_2" },
        { "orderId": "ord_x", "sellerAccountId": "" },
        { "orderId": "ord_x", "sellerAccountId": 0 },
        { "orderId": "ord_x", "sellerAccountId": null },
        { "orderId": "ord_x" },
        null,
        "acc_3",
        ["acc_4"],
    ]);
    let paid = "2026-11-28T00:00:00.000Z";
    assert_eq!(
        steps(
            PAYMENT_CREATED,
            json!({
                "paymentId": "pay_1",
                "buyerAccountId": "acc_b",
                "amount": "12.3",
                "createdAt": paid,
                "sellerPayouts": payouts,
            })
        ),
        Ok([
            source("buyer-payment-created", "pay_1", "acc_b", paid, "1230"),
            source("seller-payment-created", "pay_1:ord_1", "acc_1", paid, "0"),
            source("seller-payment-created", "pay_1:", "7", paid, "0"),
            source("seller-payment-created", "pay_1:", "true", paid, "0"),
            source("seller-payment-created", "pay_1:2.5", "acc_2", paid, "0"),
        ]
        .concat())
    );
    // Without its own time a payment takes the fact's, and payouts that are
    // not an array are none.
    assert_eq!(
        steps(
            PAYMENT_CREATED,
            json!({ "paymentId": "pay_1", "buyerAccountId": "acc_b", "sellerPayouts": {} })
        ),
        Ok(source("buyer-payment-created", "pay_1", "acc_b", ACTED, "0").to_vec())
    );
    assert_eq!(
        steps(PAYMENT_CREATED, json!({ "amount": "x" })),
        Err(Stop::Poison)
    );
    assert_eq!(
        steps(
            PAYMENT_CREATED,
            json!({ "paymentId": "pay_1", "sellerPayouts": [{ "sellerAccountId": {} }] })
        ),
        Err(Stop::Coercion("sellerPayouts.sellerAccountId"))
    );

    let dispute = |payload: Value| steps(PAYMENT_DISPUTED, payload);
    let one = json!([{ "orderId": "ord_1", "sellerAccountId": "acc_1" }]);
    assert_eq!(
        dispute(json!({
            "providerDisputeId": "dp_1",
            "paymentId": "pay_1",
            "disputedAt": paid,
            "sellerPayouts": one,
        })),
        Ok(source("chargeback-received", "dp_1:ord_1", "acc_1", paid, "0").to_vec())
    );
    assert_eq!(
        dispute(json!({ "providerDisputeId": null, "paymentId": "pay_1", "sellerPayouts": one })),
        Ok(source("chargeback-received", "pay_1:ord_1", "acc_1", ACTED, "0").to_vec())
    );
    assert_eq!(
        dispute(json!({ "sellerPayouts": one })),
        Ok(source(
            "chargeback-received",
            "undefined:ord_1",
            "acc_1",
            ACTED,
            "0"
        )
        .to_vec())
    );
    // No payout, no bind: the time is never read.
    assert_eq!(dispute(json!({ "disputedAt": [] })), Ok(vec![]));
    assert_eq!(
        dispute(json!({ "disputedAt": [], "sellerPayouts": one })),
        Err(Stop::Coercion("disputedAt"))
    );
}

#[test]
fn an_action_moves_the_alert_it_names() {
    let action = |action: Value| {
        steps(
            ACTION_RECORDED,
            json!({
                "alertId": "risk_acc_1_chargeback-velocity",
                "action": action,
                "note": null,
                "operatorUserId": "usr_1",
                "recordedAt": ACTED,
            }),
        )
    };
    for (name, status) in [
        (
            "request-manual-payout-review",
            "manual-payout-review-requested",
        ),
        ("acknowledge", "acknowledged"),
    ] {
        assert_eq!(
            action(json!(name)),
            Ok(vec![run(
                ACTION_SQL,
                &[
                    Some("risk_acc_1_chargeback-velocity"),
                    Some(status),
                    Some(name),
                    Some(ACTED),
                    None,
                    Some("usr_1"),
                ]
            )])
        );
    }
    for other in [json!("dismiss"), json!(null), json!(["acknowledge"])] {
        assert_eq!(action(other), Ok(vec![]));
    }
}

#[test]
fn other_types_and_payloads_that_are_not_objects() {
    assert_eq!(steps("marketplace.listing.revised", json!([])), Ok(vec![]));
    for kind in [
        ACCOUNT_CREATED,
        LISTING_CREATED,
        REVIEW_SUBMITTED,
        PAYMENT_CREATED,
        PAYMENT_DISPUTED,
        ACTION_RECORDED,
    ] {
        for payload in [json!(null), json!([]), json!("x"), json!(1)] {
            assert_eq!(steps(kind, payload), Err(Stop::Data), "{kind}");
        }
    }
}

#[test]
fn money_reads_as_the_incumbent_parses_it() {
    for (text, cents) in [
        ("0", 0),
        ("\u{feff}0012.5\n", 1_250),
        ("9999999999.99", MONEY_AMOUNT_MAX_CENTS),
    ] {
        assert_eq!(money_to_cents(text), Some(cents), "{text}");
    }
    for text in [
        "",
        ".5",
        "1.",
        "1.234",
        "10000000000",
        "1,000",
        "1e3",
        "\u{0661}",
    ] {
        assert_eq!(money_to_cents(text), None, "{text}");
    }
    let money = include_str!("../../../../../../../contracts/primitives/money.ts");
    assert!(money.contains(r"const MONEY_DECIMAL_PATTERN = /^\d+(?:\.\d{1,2})?$/;"));
    assert!(money.contains("export const MONEY_AMOUNT_MAX_CENTS = 999_999_999_999n;"));
}

#[test]
fn an_alert_id_replaces_each_utf16_unit_outside_its_alphabet() {
    assert_eq!(
        alert_id("acc_1-A", "review-velocity"),
        "risk_acc_1-A_review-velocity"
    );
    assert_eq!(alert_id("a.é\u{1f600}", "k"), "risk_a_____k");
}

fn quiet() -> Counters {
    Counters {
        account_created_ms: None,
        chargeback_30d_count: 0.0,
        chargeback_30d_rate_bps: 0.0,
        listing_24h_count: 0.0,
        listing_24h_value_cents: 0.0,
        review_24h_count: 0.0,
        review_24h_median_reviewer_age_days: None,
        buyer_order_24h_count: 0.0,
        buyer_spend_24h_cents: 0.0,
    }
}

const NOW_MS: i64 = 1_796_083_200_000;
const DAY_MS: f64 = 86_400_000.0;

/// Each alert's kind, severity, review candidacy, evidence and threshold.
fn raised(policy: &Thresholds, counters: &Counters) -> Vec<(String, String, String, Value, Value)> {
    alerts("acc_1", AT, NOW_MS, policy, counters)
        .into_iter()
        .map(|statement| {
            assert_eq!(statement.sql, ALERT_SQL);
            let v: Vec<String> = statement.values.into_iter().map(Option::unwrap).collect();
            assert_eq!(v[0], alert_id("acc_1", &v[2]));
            assert_eq!([&v[1], &v[7], &v[8]], ["acc_1", AT, AT]);
            let parse = |text: &str| serde_json::from_str(text).unwrap();
            (
                v[2].clone(),
                v[3].clone(),
                v[4].clone(),
                parse(&v[5]),
                parse(&v[6]),
            )
        })
        .collect()
}

fn kinds(counters: &Counters) -> Vec<String> {
    raised(&Thresholds::default(), counters)
        .into_iter()
        .map(|alert| alert.0)
        .collect()
}

#[test]
fn each_alert_carries_its_evidence_and_thresholds_in_order() {
    let all = Counters {
        account_created_ms: Some(NOW_MS as f64 - 1.5 * DAY_MS),
        chargeback_30d_count: 2.0,
        chargeback_30d_rate_bps: 0.0,
        listing_24h_count: 3.0,
        listing_24h_value_cents: 250_000.0,
        review_24h_count: 5.0,
        review_24h_median_reviewer_age_days: Some(6.99),
        buyer_order_24h_count: 1.0,
        buyer_spend_24h_cents: 200_000.0,
    };
    let row = |kind: &str, severity: &str, review: &str, evidence: Value, threshold: Value| {
        (
            kind.to_owned(),
            severity.to_owned(),
            review.to_owned(),
            evidence,
            threshold,
        )
    };
    assert_eq!(
        raised(&Thresholds::default(), &all),
        [
            row(
                "chargeback-velocity",
                "high",
                "true",
                json!({ "chargeback30dCount": 2, "chargeback30dRateBps": 0 }),
                json!({ "chargeback30dCount": 2, "chargeback30dRateBps": 200 }),
            ),
            row(
                "new-seller-listing-velocity",
                "medium",
                "false",
                json!({ "accountAgeDays": 1, "listing24hCount": 3, "listing24hValueCents": 250_000 }),
                json!({ "accountAgeDaysLessThan": 30, "listing24hValueCents": 250_000 }),
            ),
            row(
                "review-velocity",
                "medium",
                "false",
                json!({ "review24hCount": 5, "medianReviewerAgeDays": 6.99 }),
                json!({ "review24hCount": 5, "medianReviewerAgeDaysLessThan": 7 }),
            ),
            row(
                "young-buyer-spend-velocity",
                "medium",
                "false",
                json!({ "accountAgeDays": 1, "buyerOrder24hCount": 1, "buyerSpend24hCents": 200_000 }),
                json!({ "accountAgeDaysLessThan": 7, "buyerSpend24hCents": 200_000 }),
            ),
        ]
    );
}

#[test]
fn the_thresholds_are_compared_as_javascript_compares_them() {
    assert_eq!(kinds(&quiet()), Vec::<String>::new());
    // Either the count or the rate flags chargebacks.
    let rate = |bps: f64| Counters {
        chargeback_30d_count: 1.0,
        chargeback_30d_rate_bps: bps,
        ..quiet()
    };
    assert_eq!(kinds(&rate(199.0)), Vec::<String>::new());
    assert_eq!(kinds(&rate(200.0)), ["chargeback-velocity"]);
    // An unknown, a non-date and a too-old account raise neither age alert;
    // one created after the fact has a negative age.
    let aged = |created: Option<f64>| Counters {
        account_created_ms: created,
        listing_24h_value_cents: 1e9,
        buyer_spend_24h_cents: 1e9,
        ..quiet()
    };
    let now = NOW_MS as f64;
    for (created, expected) in [
        (None, &[][..]),
        (Some(f64::NAN), &[][..]),
        (Some(now - 30.0 * DAY_MS), &[][..]),
        (
            Some(now - 7.0 * DAY_MS),
            &["new-seller-listing-velocity"][..],
        ),
        (
            Some(now + 1.0),
            &["new-seller-listing-velocity", "young-buyer-spend-velocity"][..],
        ),
    ] {
        assert_eq!(kinds(&aged(created)), expected, "{created:?}");
    }
    let early = raised(&Thresholds::default(), &aged(Some(now + 1.0)));
    assert_eq!(early[0].3["accountAgeDays"], json!(-1));
    // A median needs a reviewer age; one that is not finite stringifies null.
    let reviews = |median: Option<f64>| Counters {
        review_24h_count: 5.0,
        review_24h_median_reviewer_age_days: median,
        ..quiet()
    };
    assert_eq!(kinds(&reviews(None)), Vec::<String>::new());
    assert_eq!(kinds(&reviews(Some(7.0))), Vec::<String>::new());
    let infinite = raised(&Thresholds::default(), &reviews(Some(f64::NEG_INFINITY)));
    assert_eq!(infinite[0].3["medianReviewerAgeDays"], Value::Null);
}

fn launch() -> Value {
    json!({
        "chargebackLookbackDays": 30,
        "chargebackMinCount": 2,
        "chargebackMinRateBps": 200,
        "newSellerAgeDays": 30,
        "newSellerListingWindowHours": 24,
        "newSellerListingValue24hCents": 250_000,
        "newSellerListingValueCurrencyCode": "USD",
        "reviewWindowHours": 24,
        "review24hCount": 5,
        "medianReviewerAgeDays": 7,
        "youngBuyerAgeDays": 7,
        "youngBuyerSpendWindowHours": 24,
        "youngBuyerSpend24hCents": 200_000,
    })
}

#[test]
fn the_threshold_policy_decodes_like_the_incumbent() {
    assert_eq!(decode(&launch()), Ok(Some(Thresholds::default())));
    let with = |field: &str, value: Value| {
        let mut policy = launch();
        policy[field] = value;
        decode(&policy)
    };
    // Each field lands in its own threshold, at both ends of its range.
    for (index, (name, min, max)) in INTEGERS.into_iter().enumerate() {
        for edge in [min, max] {
            let decoded = with(name, json!(edge)).unwrap().unwrap();
            let fields = [
                decoded.chargeback_lookback_days,
                decoded.chargeback_min_count,
                decoded.chargeback_min_rate_bps,
                decoded.new_seller_age_days,
                decoded.new_seller_listing_window_hours,
                decoded.new_seller_listing_value_24h_cents,
                decoded.review_window_hours,
                decoded.review_24h_count,
                decoded.median_reviewer_age_days,
                decoded.young_buyer_age_days,
                decoded.young_buyer_spend_window_hours,
                decoded.young_buyer_spend_24h_cents,
            ];
            assert_eq!(fields[index], edge, "{name}");
        }
        for refused in [json!(min - 1), json!(max + 1), json!(1.5), json!({})] {
            assert_eq!(with(name, refused.clone()), Ok(None), "{name} {refused}");
        }
        for unread in [json!("2"), json!([2])] {
            assert_eq!(with(name, unread.clone()), Err(Unread), "{name} {unread}");
        }
        // `Number(null)` is 0, which only the cents fields allow.
        assert_eq!(with(name, Value::Null).unwrap().is_some(), min == 0);
        assert!(with(name, json!(true)).unwrap().is_some());
        let mut missing = launch();
        missing.as_object_mut().unwrap().remove(name);
        assert_eq!(decode(&missing), Ok(None), "{name}");
    }
    assert_eq!(
        with("newSellerListingValueCurrencyCode", json!(" eur "))
            .unwrap()
            .unwrap()
            .new_seller_listing_value_currency_code,
        "EUR"
    );
    for refused in [json!("EURO"), json!(978), json!(null)] {
        assert_eq!(with("newSellerListingValueCurrencyCode", refused), Ok(None));
    }
    assert_eq!(with("extra", json!(1)), Ok(None));
    for raw in [json!(null), json!([]), json!("x")] {
        assert_eq!(decode(&raw), Ok(None));
    }
    // A throw is the default whichever field raised it, so it decides over a
    // coercion this port does not do.
    let mut mixed = launch();
    mixed["chargebackLookbackDays"] = json!("30");
    mixed["youngBuyerSpend24hCents"] = json!(-1);
    assert_eq!(decode(&mixed), Ok(None));
    assert_eq!(currency_code("ﬀa"), s("FFA"));
}

#[test]
fn the_window_covering_now_decides_and_a_refused_value_is_the_default() {
    let window = |days: i64, from: i64, until: Option<i64>| {
        let mut value = launch();
        value["chargebackLookbackDays"] = json!(days);
        Candidate {
            value,
            from_ms: Some(from),
            until_ms: Some(until),
        }
    };
    let days = |candidates: &[Candidate], at: i64| {
        resolve(candidates, at).map(|policy| policy.chargeback_lookback_days)
    };
    assert_eq!(resolve(&[], 50), Ok(Thresholds::default()));
    let candidates = [window(3, 100, None), window(2, 10, Some(100))];
    assert_eq!(days(&candidates, 100), Ok(3));
    assert_eq!(days(&candidates, 99), Ok(2));
    assert_eq!(days(&candidates, 9), Ok(30));
    assert_eq!(days(&[window(0, 0, None), window(2, 0, None)], 9), Ok(30));
    let unread = Candidate {
        from_ms: None,
        ..window(3, 0, None)
    };
    assert_eq!(resolve(&[unread], 9), Err(Unread));
}

#[test]
fn the_counters_windows_bind_in_placeholder_order() {
    let policy = Thresholds {
        chargeback_lookback_days: 1,
        new_seller_listing_window_hours: 2,
        review_window_hours: 3,
        young_buyer_spend_window_hours: 4,
        ..Thresholds::default()
    };
    assert_eq!(windows(&policy), ["1", "2", "3", "4", "USD"]);
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Every statement is the incumbent's text, and both whole files are pinned,
/// so a change to any statement, bind, comparison, default or decode fails
/// until the port is revisited.
#[test]
fn the_statements_and_policy_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    for sql in [
        ACCOUNT_SQL,
        REVIEWER_SQL,
        TOUCHED_SQL,
        SOURCE_SQL,
        COUNTERS_SQL,
        ALERT_SQL,
        ACTION_SQL,
    ] {
        assert_eq!(projection.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    let policy =
        include_str!("../../../domain/risk-alert-threshold-policy.ts").replace("\r\n", "\n");
    assert!(policy.contains(&format!("policyKey: \"{POLICY_KEY}\",")));
    assert_eq!(
        (
            projection.len(),
            fnv(&projection),
            policy.len(),
            fnv(&policy)
        ),
        (INCUMBENT_LENGTH, INCUMBENT_FNV, POLICY_LENGTH, POLICY_FNV),
        "projection.ts or risk-alert-threshold-policy.ts changed: revisit the port"
    );
}

const MEMBERS: [(Replay, u32, Option<&str>, &str); 4] = [
    (
        ACCOUNTS,
        ACCOUNTS_ORDER,
        None,
        "buildIdentityRiskAlertProjectionHandlers(services.db, { policies: services.policies })",
    ),
    (
        MARKETPLACE,
        MARKETPLACE_ORDER,
        Some("when-mounted"),
        "buildMarketplaceRiskAlertProjectionHandlers(services.db, { policies: services.policies })",
    ),
    (
        PAYMENTS,
        PAYMENTS_ORDER,
        Some("when-mounted"),
        "buildPaymentsRiskAlertProjectionHandlers(services.db, { policies: services.policies })",
    ),
    (
        ACTIONS,
        ACTIONS_ORDER,
        None,
        "buildPlatformOperationsRiskAlertProjectionHandlers(services.db)",
    ),
];

/// The replays are the incumbent subscriptions as Platform Operations' worker
/// graph declares them, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let runners: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(runners.len(), MEMBERS.len());
    for (s, (replay, order, ..)) in runners.into_iter().zip(MEMBERS) {
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:platform-operations.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert_eq!(s["order"], json!(order));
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
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        assert_eq!(handlers, replay.event_types);
    }
}

/// Platform Operations declares a replay-only group over the three tables,
/// required during bootstrap, with Marketplace and Payments mounted only when
/// present, and registers each source's own handler set.
#[test]
fn the_context_declares_the_group_reset_and_tables() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |list: &str| -> Vec<Value> {
        manifest[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups");
    let [group] = groups.as_slice() else {
        panic!("one risk alert group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!(MEMBERS.map(|(replay, ..)| replay.source))
    );
    assert_eq!(
        group["optionalSourceContextNames"],
        json!([MARKETPLACE.source, PAYMENTS.source])
    );
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions = named("eventSubscriptions");
    assert_eq!(subscriptions.len(), MEMBERS.len());
    let index = include_str!("../../../../../index.ts")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for (s, (replay, order, mount, builder)) in subscriptions.iter().zip(MEMBERS) {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(s["order"], json!(order));
        assert_eq!(s.get("sourceContextMount").and_then(Value::as_str), mount);
        assert!(s.get("streamPrefixes").is_none());
        assert!(s.get("filterToEventTypes").is_none());
        assert_eq!(s["projectionHandlerSetNames"], json!([PROJECTION]));
        assert_eq!(
            index
                .matches(&format!(
                    "\"{}.{PROJECTION}\": () => {builder},",
                    replay.source
                ))
                .count(),
            1,
            "{}",
            replay.source
        );
    }
}

/// The candidates are `listActivePolicyDocuments`' rows in its order, and
/// the pick is `pickEffectiveCandidate`'s half-open window at now.
#[test]
fn the_policy_read_is_the_incumbent_resolver() {
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let queries = words(include_str!(
        "../../../../../../../infrastructure/platform-policy/queries.ts"
    ));
    let tail = "FROM platform_policy_documents WHERE policy_key = $1 AND status = 'active' ORDER BY effective_from DESC, updated_at DESC, document_id DESC";
    assert!(words(ACTIVE_SQL).ends_with(tail));
    let listed = queries
        .split(
            "export async function listActivePolicyDocuments(db: PgQueryable, policyKey: string)",
        )
        .nth(1)
        .unwrap();
    assert!(listed.split("export ").next().unwrap().contains(tail));
    let resolver = words(include_str!(
        "../../../../../../../infrastructure/platform-policy/resolver.ts"
    ));
    assert!(resolver.contains(&words(
        r#"const atMs = Date.parse(at);
  for (const candidate of candidates) {
    const fromMs = Date.parse(candidate.effectiveFrom);
    const untilMs = candidate.effectiveUntil === null ? null : Date.parse(candidate.effectiveUntil);
    if (fromMs <= atMs && (untilMs === null || atMs < untilMs)) {
      return candidate;
    }
  }"#
    )));
    assert!(resolver.contains("const at = params.at ?? now().toISOString();"));
}
