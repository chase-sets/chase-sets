use super::liability::{Decision, Reservation, decide};
use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");
const INDEX: &str = include_str!("../../../../../../index.ts");
const PROJECTION_TS: &str = include_str!("../../payment-source-projection.ts");
const RISK_TS: &str =
    include_str!("../../../account-risk-source/account-risk-source-projection.ts");
const RUNTIME: &str = include_str!("../../../../api/runtime.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const LIABILITY_TS: &str =
    include_str!("../../../../../liability-allocation/domain/liability-allocation.ts");
const STORE_TS: &str =
    include_str!("../../../../../liability-allocation/read-model/liability-allocation-store.ts");
const COVERAGE_TS: &str =
    include_str!("../../../../../protection-coverage/read-model/protection-coverage-queries.ts");
const COMMON: &str = include_str!("../../../../../../support/runtime-support/common.ts");
const MONEY: &str = include_str!("../../../../../../../../contracts/primitives/money.ts");
const PLATFORM_COVERAGE: &str =
    include_str!("../../../../../../../../contracts/primitives/platform-coverage.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 7,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

/// `base` with members replaced; a member given as null is stored null.
fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

/// Two of a 50.00 card, for a fee of 9% and 0.50 each.
fn line() -> Value {
    json!({
        "quantity": 2, "unitPriceAmount": "50.00", "marketplaceSalesFeePercentageBps": 900,
        "marketplaceSalesFeeFixedAmount": "0.50", "marketplaceSalesFeeCapAmount": null,
        "marketplaceSalesFeeUnitAmount": "5.00", "marketplaceSalesFeeTotalAmount": "10.00",
    })
}

/// 90.00 less a 2.00 allowance, and 5.00 for shipping.
fn first_payout() -> Value {
    json!({
        "orderId": "ord_1", "sellerAccountId": "acc_a", "marketplaceSalesFeeAmount": "10.00",
        "marketplaceSalesFeeLines": [line()], "sellerItemNetAmount": "90.00",
        "sellerShippingPayoutAmount": "5.00", "shippingAllowanceAmount": "4.00",
        "protectionAmount": "3.00", "protectionAllowanceAmount": "2.00",
        "protectionOverageAmount": "1.00", "sellerPayoutAmount": "93.00",
    })
}

fn second_payout() -> Value {
    json!({
        "orderId": "ord_2", "sellerAccountId": "acc_b", "sellerItemNetAmount": "45.00",
        "sellerPayoutAmount": "45.00",
    })
}

fn both() -> Value {
    json!([first_payout(), second_payout()])
}

fn created_fact() -> Value {
    json!({
        "paymentId": "pay_1", "buyerAccountId": "acc_buyer", "orderIds": ["ord_1", "ord_2"],
        "sellerPayouts": both(), "amount": "150.00", "balanceCreditAmount": "20.00",
        "processorAmount": "130.00", "marketplaceSalesFeeAmount": "10.00", "currencyCode": "usd",
        "processorName": "stripe", "processorPaymentReference": "ref_1",
        "processorStatus": "requires_action", "createdAt": AT,
    })
}

fn captured_fact() -> Value {
    json!({
        "paymentId": "pay_1", "buyerAccountId": "acc_buyer", "sellerPayouts": both(),
        "balanceCreditAmount": "20.00", "authenticityFeeAmount": "1.25", "currencyCode": " USD ",
        "processorStatus": "succeeded", "capturedAt": AT,
    })
}

fn refunded_fact() -> Value {
    json!({
        "paymentId": "pay_1", "refundId": "rfd_1", "amount": "54.00", "currencyCode": "usd",
        "processorStatus": "refunded", "refundedAt": AT, "refundedAmount": "54.00",
        "orderRefundAmounts": [{ "orderId": "ord_1", "amount": "54.00" }],
        "refundedOrderAmounts": [{ "orderId": "ord_1", "amount": "54.00" }],
        "orderRefundCaps": [{ "orderId": "ord_1", "amount": "108.00" }],
    })
}

fn disputed_fact() -> Value {
    json!({
        "paymentId": "pay_1", "providerDisputeId": "dp-1/2 ", "amount": "10.00",
        "currencyCode": "usd", "processorStatus": "disputed", "disputeStatus": "needs_response",
        "disputeMessage": "fraudulent", "disputedAt": AT,
    })
}

/// The payment's row, as its reads render it.
fn stored() -> Value {
    json!({ "amount": "150.00", "seller_payouts": both() })
}

/// What `then` makes of the fact's money.
fn money<T>(
    kind: &str,
    data: Value,
    then: impl FnOnce(Payment<'_>) -> Result<T, Stop>,
) -> Result<T, Stop> {
    let row = fact(kind, data);
    match plan(&row)? {
        Some(Step::Payment(payment)) => then(payment),
        _ => panic!("{kind} moves no money"),
    }
}

/// A command as one line.
fn said(step: &Move<'_>) -> String {
    let at = |at: &Value| {
        assert_eq!(at, AT);
    };
    match step {
        Move::Post(posting) => {
            at(posting.at.unwrap());
            assert!(!posting.pending);
            format!(
                "{} {} {} {}{} {:?} {:?} {:?} overdraw={}{}",
                posting.account,
                posting.entry,
                posting.kind,
                if posting.credit { "+" } else { "-" },
                posting.cents,
                posting.order.as_deref(),
                posting.payment.as_deref(),
                posting.description,
                posting.overdraw,
                match &posting.prepaid {
                    Prepaid::Untouched => String::new(),
                    prepaid => format!(" {prepaid:?}"),
                },
            )
        }
        Move::Capture { account, capture } => {
            at(capture.at.unwrap());
            let Capture {
                proceeds,
                cents,
                order,
                payment,
                ..
            } = capture;
            format!("{account} {proceeds:?} {cents} {order} {payment}")
        }
        Move::Release {
            account,
            hold,
            reason,
            at: released,
        } => {
            at(released);
            format!("{account} {hold} {reason}")
        }
        Move::Return {
            account,
            payment,
            refund,
            cents,
            at: returned,
        } => {
            at(returned);
            format!("{account} {payment} {refund} {cents}")
        }
    }
}

fn captured(data: Value) -> Result<Vec<String>, Stop> {
    money(CAPTURED, with(captured_fact(), data), |payment| {
        let payouts = payment.payouts()?;
        let moves = payment.captured(&payouts)?;
        Ok(moves.iter().map(said).collect())
    })
}

fn disputed(data: Value, row: Option<Value>) -> Result<Vec<String>, Stop> {
    ended(data, row, [None, None])
}

/// The same, where the sellers' wallets say what each was debited and when.
fn ended(
    data: Value,
    row: Option<Value>,
    was: [Option<(i64, Value)>; 2],
) -> Result<Vec<String>, Stop> {
    money(DISPUTED, with(disputed_fact(), data), |payment| {
        let source = Source::read(&payment, row.as_ref().and_then(Value::as_object))?;
        let Some(mut dispute) = payment.dispute(&source)? else {
            return Ok(vec!["nothing".into()]);
        };
        if dispute.is_released {
            let debits = was.map(|debit| debit.map(|(cents, at)| Moved { cents, at }));
            let shares = dispute.shares.iter().zip(debits);
            let back = shares.map(|(share, debit)| dispute.given_back(*share, debit));
            dispute.shares = back.collect::<Result<_, _>>()?;
        }
        let moves = payment.disputed(&source.payouts, &dispute)?;
        Ok(moves.iter().map(said).collect())
    })
}

/// What `then` makes of the refund and its payment's row.
fn refunding<T>(
    data: Value,
    row: Option<Value>,
    then: impl FnOnce(Refund<'_>, &Source) -> Result<T, Stop>,
) -> Result<T, Stop> {
    money(REFUNDED, with(refunded_fact(), data), |payment| {
        let refund = Refund::read(payment)?;
        let source = Source::read(&payment, row.as_ref().and_then(Value::as_object))?;
        then(refund, &source)
    })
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
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            INDEX,
            "        \"payments.settlement-payment-input-projection\": () =>",
            "        \"platform-operations.settlement-support-hold-projection\"",
            0x394f_78e1_fbb7_cbc4,
        ),
        (
            PROJECTION_TS,
            "async function readCoverageReservationFromStream(",
            "async function debitAppliedBalanceCredit(",
            0xfa96_87bc_947c_2315,
        ),
        (
            PROJECTION_TS,
            "async function debitAppliedBalanceCredit(",
            "",
            0xe308_f82e_42d3_8764,
        ),
        (
            RISK_TS,
            "export async function refreshAccountReviews(",
            "\n}\n",
            0x4317_df15_a349_8b59,
        ),
        (
            LIABILITY_TS,
            "export const refundLiabilityQuarantineReasons",
            "",
            0xc8b6_6c92_5625_5e96,
        ),
        (
            STORE_TS,
            "export async function recordAuthorizedRefundAllocation(",
            "",
            0xca71_9385_8a56_358d,
        ),
        (
            COVERAGE_TS,
            "export async function getProtectionCoverage(",
            "\n}\n",
            0x61f6_1957_e239_29ce,
        ),
        (
            RUNTIME,
            "  async function ensureWallet(",
            "  async function commitSpendHoldChange(",
            0x34e3_1785_f347_faff,
        ),
        (
            RUNTIME,
            "    async creditSellerCapture(params, context) {",
            "Wallet ledger entry posting did not converge.",
            0x3763_f250_3121_88f7,
        ),
        (
            RUNTIME,
            "    releaseSpendHold: (params, context) =>",
            "\n",
            0xf8e0_c1a5_7b32_ff5e,
        ),
        (
            DOMAIN,
            "export function balanceCreditHoldId(",
            "\n}\n",
            0x5177_0cb8_4216_bfc6,
        ),
        (
            COMMON,
            "export function normalizeCurrencyCode(",
            "\n}\n",
            0x502f_d309_1830_cd94,
        ),
        (
            MONEY,
            "",
            "export function grossUpMoneyAmountByBasisPoints(",
            0xccca_4e71_6a97_be7e,
        ),
        (
            MONEY,
            "export function allocateMoneyByLargestRemainder(",
            "",
            0x2afa_6d5d_6789_41c7,
        ),
        (
            PLATFORM_COVERAGE,
            "export function normalizePlatformCoverageCurrencyCode(",
            "// ---",
            0x0ead_f3b4_2ee7_f1c3,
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
    let [projection, store, coverage, risk] =
        [PROJECTION_TS, STORE_TS, COVERAGE_TS, RISK_TS].map(|text| text.replace('\r', ""));
    for (source, statement, times) in [
        (&projection, sql::CONTRIBUTION, 1),
        (&projection, sql::CONTRIBUTED, 1),
        (&projection, sql::REVERSAL, 1),
        (&projection, sql::TRUST, 1),
        (&projection, sql::CREATED, 1),
        (&projection, sql::AUTHORIZED, 1),
        (&projection, sql::CAPTURED, 1),
        (&projection, sql::FAILED, 1),
        (&projection, sql::BUYER, 1),
        (&projection, sql::CANCELLED, 1),
        // A refund's read is indented once more than a dispute's.
        (&projection, sql::SOURCE, 2),
        (&projection, sql::REFUNDED, 1),
        (&projection, sql::DISPUTED, 1),
        (&projection, sql::COVERAGE_EVENTS, 1),
        (&projection, sql::REFUND_REQUESTED, 1),
        (&projection, sql::REFUND_ISSUED, 1),
        (&projection, sql::REFUND_FAILED, 1),
        (&store, sql::ALLOCATED, 1),
        (&store, sql::ALLOCATION, 1),
        (&store, sql::RECONCILED, 1),
        (&store, sql::QUARANTINED, 1),
        (&coverage, sql::COVERAGE, 1),
        (&risk, REVIEW_REFRESH, 1),
    ] {
        assert_eq!(
            source.matches(&format!("`{statement}`")).count(),
            times,
            "{statement}"
        );
    }
}

fn rows(kind: &str, data: Value) -> Result<Vec<Statement>, Stop> {
    let row = fact(kind, data);
    match plan(&row)? {
        Some(Step::Rows(statements)) => Ok(statements),
        _ => panic!("{kind} writes more than rows"),
    }
}

#[test]
fn a_created_payment_records_its_row_its_orders_and_its_sellers() {
    let again = with(second_payout(), json!({ "orderId": "ord_3" }));
    let sellers = json!([first_payout(), second_payout(), again]);
    let data = with(created_fact(), json!({ "sellerPayouts": sellers }));
    let statements = rows(CREATED, data).unwrap();
    let sql: Vec<_> = statements.iter().map(|statement| statement.sql).collect();
    let (trust, review) = (sql::TRUST, REVIEW_REFRESH);
    assert_eq!(sql, [sql::CREATED, trust, trust, trust, review, review]);
    let values = &statements[0].values;
    assert_eq!(
        values[..3],
        [s("pay_1"), s("acc_buyer"), s("[\"ord_1\",\"ord_2\"]")]
    );
    assert_eq!(
        values[4..],
        [
            s("150.00"),
            s("20.00"),
            s("130.00"),
            s("usd"),
            s("stripe"),
            s("ref_1"),
            s("requires_action"),
            s(AT),
            s("7")
        ]
    );
    let kept: Value = serde_json::from_str(values[3].as_ref().unwrap()).unwrap();
    assert_eq!(kept[0], first_payout());
    let zero = "0.00";
    assert_eq!(
        kept[1],
        json!({
            "orderId": "ord_2", "sellerAccountId": "acc_b", "marketplaceSalesFeeAmount": zero,
            "marketplaceSalesFeeLines": [], "sellerItemNetAmount": "45.00",
            "sellerShippingPayoutAmount": zero, "shippingAllowanceAmount": zero,
            "protectionAmount": zero, "protectionAllowanceAmount": zero,
            "protectionOverageAmount": zero, "sellerPayoutAmount": "45.00",
        })
    );
    assert_eq!(
        statements[1].values,
        [s("ord_1"), s("acc_a"), s("true"), s(AT)]
    );
    assert_eq!(statements[4].values, [s("acc_a"), s(AT)]);
    assert_eq!(statements[5].values, [s("acc_b"), s(AT)]);
}

#[test]
fn a_created_payment_falls_back_as_the_incumbent_does() {
    let made = |data: Value| {
        let statements = rows(CREATED, with(created_fact(), data))?;
        let eligible = statements
            .get(1)
            .map(|trust| trust.values[2].clone().unwrap());
        Ok((statements[0].values[4..7].to_vec(), eligible))
    };
    let missing = json!({ "balanceCreditAmount": null, "processorAmount": null });
    let expected = vec![s("150.00"), s("0.00"), s("150.00")];
    assert_eq!(made(missing), Ok((expected, Some("true".into()))));
    let eligible = |data: Value| made(data).map(|(_, eligible)| eligible.unwrap());
    for data in [
        json!({ "processorAmount": "0.00" }),
        json!({ "marketplaceSalesFeeAmount": null }),
        json!({ "marketplaceSalesFeeAmount": "0" }),
        json!({ "marketplaceSalesFeeAmount": "-1.00" }),
        // The fee is not read once nothing was processed.
        json!({ "processorAmount": "0", "marketplaceSalesFeeAmount": "free" }),
    ] {
        assert_eq!(eligible(data.clone()), Ok("false".into()), "{data}");
    }
    for data in [
        json!({ "processorAmount": 130 }),
        json!({ "marketplaceSalesFeeAmount": "free" }),
    ] {
        assert_eq!(eligible(data.clone()), Err(Stop::Poison), "{data}");
    }
    assert_eq!(
        eligible(json!({ "amount": ["150.00"] })),
        Err(Stop::Coercion)
    );
    // Without orders there is nothing to serialize.
    let mut bare = created_fact();
    bare.as_object_mut().unwrap().remove("orderIds");
    bare.as_object_mut().unwrap().remove("sellerPayouts");
    let statements = rows(CREATED, bare).unwrap();
    assert_eq!(statements.len(), 1);
    assert_eq!(statements[0].values[2..4], [None, s("[]")]);
}
#[test]
fn a_payout_is_normalized_and_has_to_reconcile() {
    let read = |value: Value| payouts(Some(&value));
    assert_eq!(payouts(None), Ok(vec![]));
    for none in [json!(null), json!({}), json!("text"), json!([])] {
        assert_eq!(read(none), Ok(vec![]));
    }
    // What names no order or seller is left out.
    let mixed = json!([null, 5, [], {}, { "orderId": "ord_1" }, first_payout()]);
    let kept = read(mixed).unwrap();
    assert_eq!(kept.len(), 1);
    let payout = &kept[0];
    assert_eq!(
        (payout.order.as_str(), payout.seller.as_str()),
        ("ord_1", "acc_a")
    );
    let funding = (payout.protection, payout.allowance, payout.overage);
    assert_eq!(funding, (300, 200, 100));
    assert_eq!(
        (payout.net, payout.shipping, payout.worth),
        (9000, 500, 9300)
    );
    // An older payout names its shipping only as an allowance, and may carry no
    // list of lines.
    let older = json!({
        "sellerShippingPayoutAmount": null, "shippingAllowanceAmount": "5.00",
        "marketplaceSalesFeeLines": "none",
    });
    let kept = read(json!([with(first_payout(), older)])).unwrap();
    assert_eq!(kept[0].shipping, 500);
    assert_eq!(kept[0].stored["marketplaceSalesFeeLines"], json!([]));
    for bad in [
        json!({ "protectionOverageAmount": "1.01" }),
        json!({ "protectionAllowanceAmount": "90.01", "protectionAmount": "91.01" }),
        json!({ "sellerPayoutAmount": "93.01" }),
        json!({ "sellerPayoutAmount": "-93.00" }),
        json!({ "sellerItemNetAmount": 90 }),
        json!({ "protectionAmount": "three" }),
    ] {
        let payout = json!([with(first_payout(), bad.clone())]);
        assert_eq!(read(payout), Err(Stop::Poison), "{bad}");
    }
}

/// The fee check of the first payout with these lines, fee, net and worth.
fn reproduced(lines: Value, fee: &str, net: &str, worth: &str) -> Result<(), Stop> {
    let members = json!({
        "marketplaceSalesFeeLines": lines, "marketplaceSalesFeeAmount": fee,
        "sellerItemNetAmount": net, "sellerPayoutAmount": worth,
    });
    payouts(Some(&json!([with(first_payout(), members)]))).unwrap()[0].fee_reproduced()
}

#[test]
fn a_payouts_fee_lines_have_to_reproduce_its_fee() {
    let check = |lines: Value, fee: &str| reproduced(lines, fee, "90.00", "93.00");
    assert_eq!(check(json!([line()]), "10.00"), Ok(()));
    // Without lines there is nothing to check.
    assert_eq!(check(json!([]), "11.00"), Ok(()));
    // 9% of 33.34 is 3.0006, which rounds up. A cap takes the rest.
    let odd = json!({
        "quantity": 3.0, "unitPriceAmount": "33.34", "marketplaceSalesFeeFixedAmount": "0.00",
        "marketplaceSalesFeeCapAmount": "9.00", "marketplaceSalesFeeUnitAmount": "3.01",
        "marketplaceSalesFeeTotalAmount": "9.03",
    });
    let odd = with(line(), odd);
    assert_eq!(reproduced(json!([odd]), "9.03", "90.99", "93.99"), Ok(()));
    let capped = json!({
        "marketplaceSalesFeeCapAmount": "3.00", "marketplaceSalesFeeUnitAmount": "3.00",
        "marketplaceSalesFeeTotalAmount": "9.00",
    });
    let capped = json!([with(odd, capped)]);
    assert_eq!(reproduced(capped, "9.00", "91.02", "94.02"), Ok(()));
    assert_eq!(check(json!([line()]), "10.01"), Err(Stop::Poison));
    let net = reproduced(json!([line()]), "10.00", "90.01", "93.01");
    assert_eq!(net, Err(Stop::Poison));
    let mut uncapped = line();
    let cap = "marketplaceSalesFeeCapAmount";
    uncapped.as_object_mut().unwrap().remove(cap);
    assert_eq!(check(json!([uncapped]), "10.00"), Err(Stop::Poison));
    for bad in [
        json!({ "quantity": 0 }),
        json!({ "quantity": 1.5 }),
        json!({ "quantity": "2" }),
        json!({ "quantity": 3 }),
        json!({ "quantity": 1e300 }),
        json!({ "marketplaceSalesFeePercentageBps": 10_001 }),
        json!({ "marketplaceSalesFeePercentageBps": -1 }),
        json!({ "marketplaceSalesFeePercentageBps": 901 }),
        json!({ "marketplaceSalesFeeFixedAmount": null }),
        json!({ "marketplaceSalesFeeFixedAmount": "9999999999.99" }),
        json!({ "marketplaceSalesFeeCapAmount": "4.99" }),
        json!({ "marketplaceSalesFeeUnitAmount": "5.01" }),
        json!({ "marketplaceSalesFeeTotalAmount": "10.01" }),
    ] {
        let lines = json!([with(line(), bad.clone())]);
        assert_eq!(check(lines, "10.00"), Err(Stop::Poison), "{bad}");
    }
    assert_eq!(check(json!([null]), "10.00"), Err(Stop::Poison));
}

#[test]
fn a_capture_spends_the_credit_and_credits_the_sellers_and_the_fee() {
    let fee = "acc_platform_authenticity_fee_revenue led_authenticity_fee_pay_1 authenticity-fee \
               +125 None Some(\"pay_1\") \"Authenticity check fee for payment pay_1\" overdraw=false";
    let spent = "acc_buyer led_balance_credit_pay_1 platform-purchase -2000 None Some(\"pay_1\") \
                 \"Applied wallet balance to payment pay_1\" overdraw=true \
                 Hold(\"hold_balance_credit_pay_1\")";
    let released = "acc_buyer hold_balance_credit_pay_1 payment-captured";
    let credited = [
        "acc_a Sale 8800 ord_1 pay_1",
        "acc_a Rebate 500 ord_1 pay_1",
        "acc_b Sale 4500 ord_2 pay_1",
        "acc_b Rebate 0 ord_2 pay_1",
    ];
    let mut every = vec![spent, released];
    every.extend(credited);
    every.push(fee);
    assert_eq!(captured(json!({})).unwrap(), every);
    // Without a credit or a fee, neither its account nor its amount is read.
    let bare = json!({
        "buyerAccountId": null, "balanceCreditAmount": "0.00", "authenticityFeeAmount": null,
        "currencyCode": null,
    });
    assert_eq!(captured(bare).unwrap(), credited);
    let nothing = json!({
        "sellerPayouts": null, "balanceCreditAmount": null, "authenticityFeeAmount": "0",
        "currencyCode": "eur", "capturedAt": null,
    });
    assert!(captured(nothing).unwrap().is_empty());
    let unreconciled = with(second_payout(), json!({ "sellerPayoutAmount": "1.00" }));
    for (data, stop) in [
        (json!({ "currencyCode": "eur" }), Stop::Poison),
        (json!({ "currencyCode": 840 }), Stop::Poison),
        (json!({ "balanceCreditAmount": "-1.00" }), Stop::Poison),
        (json!({ "balanceCreditAmount": 20 }), Stop::Poison),
        (json!({ "authenticityFeeAmount": "-1.25" }), Stop::Poison),
        (json!({ "sellerPayouts": [unreconciled] }), Stop::Poison),
        // The incumbent would stamp its own time on what it posts.
        (json!({ "capturedAt": null }), Stop::Data),
        (json!({ "buyerAccountId": null }), Stop::Data),
    ] {
        assert_eq!(captured(data.clone()), Err(stop), "{data}");
    }
}

#[test]
fn a_captured_contribution_is_recorded_once() {
    let checked = money(CAPTURED, captured_fact(), |payment| {
        let payouts = payment.payouts()?;
        let insert = payment.contribution(&payouts[0])?.unwrap();
        let id = "protection_contribution_pay_1_ord_1";
        assert_eq!(insert.sql, sql::CONTRIBUTION);
        let values = [id, "ord_1", "pay_1", "7", "3.00", "2.00", "1.00", AT];
        assert_eq!(insert.values, values.map(s));
        assert_eq!(payment.contribution(&payouts[1]), Ok(None));
        let kept = payment.contributed(&payouts[0]);
        assert_eq!(kept.sql, sql::CONTRIBUTED);
        assert_eq!(kept.values, [s(id), s("ord_1")]);
        let row = json!({
            "fact_id": id, "fact_kind": "contribution", "order_id": "ord_1", "payment_id": "pay_1",
            "payment_stream_version": 7, "protection_amount": "3.00", "allowance_amount": "2.00",
            "overage_amount": "1.00", "recorded_at": AT,
        });
        let same = |rows: &[&Value]| {
            let rows = rows.iter().map(|row| row.as_object().unwrap().clone());
            payment.same_contribution(&payouts[0], &rows.collect::<Vec<_>>())
        };
        assert_eq!(same(&[&row]), Ok(()));
        assert_eq!(same(&[]), Err(Stop::Poison));
        assert_eq!(same(&[&row, &row]), Err(Stop::Poison));
        for other in [
            json!({ "fact_id": "protection_contribution_pay_2_ord_1" }),
            json!({ "fact_kind": "reversal" }),
            json!({ "order_id": "ord_2" }),
            json!({ "payment_id": "pay_2" }),
            json!({ "payment_stream_version": 8 }),
            json!({ "protection_amount": "3.01" }),
            json!({ "allowance_amount": "2.01" }),
            json!({ "overage_amount": "1.01" }),
            json!({ "recorded_at": "2026-12-01T00:00:00.001Z" }),
        ] {
            let row = with(row.clone(), other);
            assert_eq!(same(&[&row]), Err(Stop::Poison), "{row}");
        }
        Ok(())
    });
    assert_eq!(checked, Ok(()));
}

#[test]
fn a_payment_that_ends_gives_its_reservation_back() {
    let failed = |data: Value| {
        let base = json!({
            "paymentId": "pay_1", "buyerAccountId": "acc_buyer", "balanceCreditAmount": "20.00",
            "processorStatus": "failed", "failureCode": "card_declined", "failureMessage": null,
            "failedAt": AT,
        });
        money(FAILED, with(base, data), |payment| {
            let row = payment.row()?;
            assert_eq!(row.sql, sql::FAILED);
            assert_eq!(row.values[1..4], [s("failed"), s("card_declined"), None]);
            assert_eq!(row.values[5], s("7"));
            Ok(payment.failed()?.as_ref().map(said))
        })
    };
    let released = "acc_buyer hold_balance_credit_pay_1 payment-failed";
    assert_eq!(failed(json!({})), Ok(s(released)));
    for none in [json!(null), json!("0.00"), json!("-1.00")] {
        let data = json!({ "balanceCreditAmount": none, "buyerAccountId": null });
        assert_eq!(failed(data), Ok(None));
    }
    assert_eq!(failed(json!({ "failedAt": null })), Err(Stop::Data));
    assert_eq!(failed(json!({ "buyerAccountId": 5 })), Err(Stop::Data));
    assert_eq!(
        failed(json!({ "balanceCreditAmount": "all" })),
        Err(Stop::Poison)
    );
    let cancelled = |row: Option<Value>| {
        let data = json!({ "paymentId": "pay_1", "cancelledAt": AT });
        money(CANCELLED, data, |payment| {
            let update = payment.row()?;
            assert_eq!(update.sql, sql::CANCELLED);
            assert_eq!(update.values, [s("pay_1"), s(AT), s("7")]);
            let released = payment.cancelled(row.as_ref().and_then(Value::as_object))?;
            Ok(released.as_ref().map(said))
        })
    };
    let row = json!({ "buyer_account_id": "acc_row", "balance_credit_amount": "20.00" });
    let released = "acc_row hold_balance_credit_pay_1 payment-cancelled";
    assert_eq!(cancelled(Some(row.clone())), Ok(s(released)));
    assert_eq!(cancelled(None), Ok(None));
    let none = with(row, json!({ "balance_credit_amount": "0.00" }));
    assert_eq!(cancelled(Some(none)), Ok(None));
}

/// What the two sellers' disputed cents post.
fn taken(cents: [i64; 2], release: bool) -> Vec<String> {
    let mut every = Vec::new();
    let sellers = [("acc_a", "ord_1"), ("acc_b", "ord_2")];
    for ((account, order), cents) in sellers.into_iter().zip(cents) {
        let of = format!("Some(\"{order}\") Some(\"pay_1\")");
        every.push(format!(
            "{account} led_chargeback_dp_1_2_{order} adjustment -{cents} {of} \
             \"Chargeback clawback for payment pay_1\" overdraw=true"
        ));
        if release {
            every.push(format!(
                "{account} led_chargeback_release_dp_1_2_{order} adjustment +{cents} {of} \
                 \"Chargeback hold released for payment pay_1\" overdraw=false"
            ));
        }
    }
    every
}

#[test]
fn a_dispute_takes_back_a_share_and_a_won_one_returns_it() {
    // 138.00 of 150.00 was the sellers', so 9.20 of 10.00 is.
    let shares = [620, 300];
    assert_eq!(
        disputed(json!({}), Some(stored())),
        Ok(taken(shares, false))
    );
    let ended = |lifecycle: Value, status: Value, message: Value| {
        let data = json!({
            "disputeLifecycleState": lifecycle, "disputeStatus": status, "disputeMessage": message,
        });
        disputed(data, Some(stored()))
    };
    let none = || json!(null);
    for (lifecycle, status, message, won) in [
        (json!("won"), none(), none(), true),
        (json!("open"), json!("closed"), json!("won"), true),
        (none(), json!("Charge.Dispute.CLOSED"), json!("WON"), true),
        (json!("lost"), json!("closed"), json!("won"), false),
        (none(), json!("closed"), json!("lost"), false),
        (none(), none(), json!("won"), false),
        (none(), json!("closed"), none(), false),
    ] {
        let case = format!("{lifecycle} {status} {message}");
        assert_eq!(
            ended(lifecycle, status, message),
            Ok(taken(shares, won)),
            "{case}"
        );
    }
    // Without a row, the fact's own amount and payouts are the payment's.
    let own = json!({ "sellerPayouts": both() });
    assert_eq!(disputed(own, None), Ok(taken([674, 326], false)));
    assert_eq!(disputed(json!({}), None), Ok(vec![]));
    // The payment names a dispute that has no id.
    let unnamed = disputed(json!({ "providerDisputeId": null }), Some(stored())).unwrap();
    assert!(unnamed[0].starts_with("acc_a led_chargeback_pay_1_ord_1 "));
    // Nothing is posted, so neither the currency nor the time is read.
    let nothing = json!({ "amount": "0.00", "currencyCode": "eur", "disputedAt": null });
    assert_eq!(disputed(nothing, Some(stored())), Ok(vec![]));
    for (data, stop) in [
        (json!({ "amount": null }), Stop::Poison),
        (json!({ "amount": "-1.00" }), Stop::Poison),
        (json!({ "currencyCode": "eur" }), Stop::Poison),
        (json!({ "providerDisputeId": 5 }), Stop::Poison),
        (json!({ "disputeMessage": 5 }), Stop::Poison),
        (
            json!({ "disputeMessage": 5, "disputeLifecycleState": "won" }),
            Stop::Poison,
        ),
        (json!({ "disputedAt": null }), Stop::Data),
    ] {
        assert_eq!(disputed(data.clone(), Some(stored())), Err(stop), "{data}");
    }
    let row = money(DISPUTED, disputed_fact(), |payment| {
        assert_eq!(payment.keyed(sql::SOURCE).values, [s("pay_1")]);
        payment.row()
    });
    let row = row.unwrap();
    assert_eq!(row.sql, sql::DISPUTED);
    let values = ["pay_1", "disputed", "needs_response", "fraudulent", AT, "7"];
    assert_eq!(row.values, values.map(s));
}

#[test]
fn an_inquiry_takes_nothing_and_gives_back_only_what_was_taken() {
    let told = |lifecycle: Value, status: &str, message: &str, was: [Option<i64>; 2]| {
        let data = json!({
            "disputeLifecycleState": lifecycle, "disputeStatus": status, "disputeMessage": message,
        });
        let was = was.map(|debit| debit.map(|cents| (cents, json!(AT))));
        ended(data, Some(stored()), was)
    };
    let nothing = || Ok(vec!["nothing".to_owned()]);
    let (created, updated, closed) = (
        "charge.dispute.created",
        "charge.dispute.updated",
        "charge.dispute.closed",
    );
    for (lifecycle, status, message) in [
        (json!(null), created, "warning_needs_response"),
        (json!("open"), updated, " Warning_Under_Review"),
        (json!("lost"), closed, "warning_closed"),
        // It is read as it stands for its end, and without what surrounds it for its kind.
        (json!(null), closed, " warning_closed"),
    ] {
        let told = told(lifecycle, status, message, [Some(620), Some(300)]);
        assert_eq!(told, nothing(), "{message}");
    }
    // An open one is not worked out, so an amount nobody can read stops nothing.
    let unread = json!({ "amount": null, "providerDisputeId": 5, "disputeMessage": "warning_" });
    assert_eq!(disputed(unread, Some(stored())), nothing());
    for (lifecycle, message) in [
        (json!(null), "warning_closed"),
        (json!("won"), "WARNING_x\n"),
    ] {
        let ended = |was| told(lifecycle.clone(), closed, message, was);
        assert_eq!(ended([None, None]), Ok(vec![]));
        let both = ended([Some(700), Some(301)]);
        assert_eq!(both, Ok(taken([700, 301], true)));
        let second = ended([None, Some(300)]);
        assert_eq!(second, Ok(taken([0, 300], true)[2..].to_vec()));
    }
}

#[test]
fn a_release_gives_back_what_was_taken_and_not_its_share() {
    let won = json!({ "disputeLifecycleState": "won" });
    let told = |was| ended(won.clone(), Some(stored()), was);
    // The time of a debit is not looked at for a real dispute.
    for at in [json!(AT), json!("9999-12-31T00:00:00.000Z"), json!([])] {
        let one = told([Some((100, at)), None]);
        assert_eq!(one, Ok(taken([100, 300], true)));
    }
    let lost = json!({ "disputeLifecycleState": "lost" });
    let kept = ended(lost, Some(stored()), [Some((100, json!(AT))), None]);
    assert_eq!(kept, Ok(taken([620, 300], false)));
}

#[test]
fn a_late_report_of_an_inquiry_does_not_end_its_dispute() {
    let told = |debited: Value, reported: Value| {
        let data = json!({
            "disputeLifecycleState": "won", "disputeMessage": "warning_closed", "disputedAt": reported,
        });
        ended(data, Some(stored()), [Some((620, debited)), None])
    };
    let (before, at) = (json!("2026-11-30T23:59:59Z"), json!(AT));
    let back = Ok(taken([620, 300], true)[..2].to_vec());
    assert_eq!(told(before.clone(), at.clone()), back);
    assert_eq!(told(at.clone(), at.clone()), back);
    assert_eq!(told(json!("2026-12-01T02:00:00+02:00"), at.clone()), back);
    assert_eq!(told(at.clone(), before.clone()), Ok(vec![]));
    // Nothing is later than a time nobody can read. The posting then refuses to be without one.
    assert_eq!(told(json!(null), at.clone()), back);
    assert_eq!(told(at.clone(), json!(null)), Err(Stop::Data));
    assert_eq!(told(json!("Dec 1, 2026"), at.clone()), Err(Stop::Time));
    assert_eq!(told(at, json!(5)), Err(Stop::Time));
}

#[test]
fn a_dispute_nothing_was_withdrawn_for_gives_back_what_was_taken() {
    let told = |lifecycle: &str, withdrawn: Value, was: [Option<(i64, Value)>; 2]| {
        let data = json!({
            "disputeLifecycleState": lifecycle, "disputeMessage": "needs_response",
            "fundsWithdrawn": withdrawn,
        });
        ended(data, Some(stored()), was)
    };
    let at = || json!(AT);
    let before = json!("2026-11-30T23:59:59Z");
    let after = json!("9999-12-31T00:00:00.000Z");
    for lifecycle in ["created", "open", "lost", "won"] {
        let nothing = |was| told(lifecycle, json!(false), was);
        assert_eq!(nothing([None, None]), Ok(vec![]), "{lifecycle}");
        let both = nothing([Some((700, before.clone())), Some((301, at()))]);
        assert_eq!(both, Ok(taken([700, 301], true)), "{lifecycle}");
        // One from after this report stays.
        let later = nothing([Some((700, after.clone())), Some((301, at()))]);
        let second = taken([0, 301], true)[2..].to_vec();
        assert_eq!(later, Ok(second), "{lifecycle}");
    }
    // Only the word that nothing was withdrawn says so.
    for unsaid in [json!(null), json!(true), json!("false"), json!(0)] {
        let debited = told("open", unsaid.clone(), [None, None]);
        assert_eq!(debited, Ok(taken([620, 300], false)), "{unsaid}");
    }
    // How the dispute stands is not read then, but its kind is.
    let odd = json!({ "fundsWithdrawn": false, "disputeStatus": 5 });
    assert_eq!(disputed(odd, Some(stored())), Ok(vec![]));
    let unread = json!({ "fundsWithdrawn": false, "disputeMessage": 5 });
    assert_eq!(disputed(unread, Some(stored())), Err(Stop::Poison));
}

#[test]
fn a_refunds_row_says_whether_all_of_it_came_back() {
    let status = |data: Value, row: Option<Value>| {
        refunding(data, row, |refund, source| {
            let row = refund.row(source)?;
            assert_eq!(row.sql, sql::REFUNDED);
            assert_eq!(row.values[..4], ["pay_1", "refunded", AT, "7"].map(s));
            Ok(row.values[4].clone().unwrap())
        })
    };
    let partial = Ok("partially-refunded".to_owned());
    let whole = Ok("refunded".to_owned());
    assert_eq!(status(json!({}), Some(stored())), partial);
    let all = json!({ "refundedAmount": "150" });
    assert_eq!(status(all, Some(stored())), whole);
    for unsaid in [json!(null), json!("")] {
        let data = json!({ "refundedAmount": unsaid });
        assert_eq!(status(data, Some(stored())), whole);
    }
    // Without a row the refund is compared with itself.
    assert_eq!(status(json!({}), None), whole);
    assert_eq!(status(json!({ "refundedAmount": "53.99" }), None), partial);
    for bad in [json!(54), json!("some")] {
        let data = json!({ "refundedAmount": bad });
        assert_eq!(status(data, Some(stored())), Err(Stop::Poison));
    }
}

/// The first order's entry in one of a refund's lists.
fn entry(amount: &str) -> Value {
    json!([{ "orderId": "ord_1", "amount": amount }])
}

fn owes(data: Value) -> Result<Vec<i64>, Stop> {
    refunding(data, Some(stored()), |refund, source| {
        refund.seller_funded(source)
    })
}

#[test]
fn a_refund_nobody_authorized_is_the_sellers() {
    // Half of the first order's 93.00, and nothing of the other's.
    assert_eq!(owes(json!({})), Ok(vec![4650, 0]));
    // The second half, one past the order's cap, and a total below its own part,
    // which starts from nothing.
    for (total, cents) in [("108.00", 4650), ("162.00", 0), ("27.00", 2325)] {
        let data = json!({ "refundedOrderAmounts": entry(total) });
        assert_eq!(owes(data), Ok(vec![cents, 0]), "{total}");
    }
    // Sevenths add up to the whole.
    let parts = (1..=7).map(|after| {
        let data = json!({
            "orderRefundAmounts": entry("1.00"), "orderRefundCaps": entry("7.00"),
            "refundedOrderAmounts": entry(&format!("{after}.00")),
        });
        owes(data).unwrap()[0]
    });
    let parts: Vec<_> = parts.collect();
    assert_eq!(parts, [1329, 1328, 1329, 1328, 1329, 1328, 1329]);
    assert_eq!(parts.iter().sum::<i64>(), 9300);
    // An older fact names no orders, so each payout gives back its share of
    // 138.00 * 54.00 / 150.00.
    for older in [
        json!({ "orderRefundCaps": null }),
        json!({ "orderRefundAmounts": [] }),
    ] {
        assert_eq!(owes(older), Ok(vec![3348, 1620]));
    }
    // An entry without an amount is zero, and an order's first is the one read.
    let caps = json!([
        { "orderId": "ord_9" }, { "orderId": "ord_1", "amount": null },
        { "orderId": "ord_1", "amount": "1.00" },
    ]);
    assert_eq!(owes(json!({ "orderRefundCaps": caps })), Ok(vec![0, 0]));
    for (data, stop) in [
        (json!({ "orderRefundCaps": [null] }), Stop::Poison),
        (json!({ "orderRefundCaps": entry("-1.00") }), Stop::Poison),
        (json!({ "orderRefundCaps": "all" }), Stop::Data),
        (json!({ "refundId": 5 }), Stop::Data),
    ] {
        assert_eq!(owes(data.clone()), Err(stop), "{data}");
    }
}

#[test]
fn a_sellers_share_of_a_refund_is_debited() {
    let posted = |data: Value, shares: [i64; 2]| {
        refunding(data, Some(stored()), |refund, source| {
            let debits = refund.debits(&source.payouts, &shares)?;
            Ok(debits.iter().map(said).collect::<Vec<_>>())
        })
    };
    let debit = "acc_a led_refund_pay_1_ord_1_7 refund -4650 Some(\"ord_1\") Some(\"pay_1\") \
                 \"Refund debit for payment pay_1\" overdraw=true";
    assert_eq!(posted(json!({}), [4650, 0]), Ok(vec![debit.to_owned()]));
    let unread = json!({ "currencyCode": "eur", "refundedAt": null });
    assert_eq!(posted(unread, [0, 0]), Ok(vec![]));
    let euros = json!({ "currencyCode": "eur" });
    assert_eq!(posted(euros, [1, 0]), Err(Stop::Poison));
    let untimed = json!({ "refundedAt": null });
    assert_eq!(posted(untimed, [1, 0]), Err(Stop::Data));
    let id = |data: Value| refunding(data, None, |refund, _| Ok(refund.id.map(str::to_owned)));
    assert_eq!(id(json!({})), Ok(s("rfd_1")));
    for absent in [json!(null), json!("")] {
        assert_eq!(id(json!({ "refundId": absent })), Ok(None));
    }
}

#[test]
fn a_refund_returns_its_part_of_the_applied_balance() {
    let returned = |data: Value| {
        let part = json!({ "buyerAccountId": "acc_buyer", "balanceCreditRefundAmount": "20.00" });
        refunding(with(part, data), None, |refund, _| {
            Ok(refund.returned()?.as_ref().map(said))
        })
    };
    assert_eq!(returned(json!({})), Ok(s("acc_buyer pay_1 rfd_1 2000")));
    // Nothing else of a refund without such a part is read for it.
    for none in [json!(null), json!(""), json!("0.00"), json!("-1.00")] {
        let data = json!({
            "balanceCreditRefundAmount": none, "refundId": null, "currencyCode": "eur",
            "buyerAccountId": null, "refundedAt": null,
        });
        assert_eq!(returned(data), Ok(None), "{none}");
    }
    let bare = refunding(json!({}), None, |refund, _| {
        Ok(refund.returned()?.is_none())
    });
    assert_eq!(bare, Ok(true));
    for (data, stop) in [
        (json!({ "refundId": null }), Stop::Poison),
        (json!({ "currencyCode": "eur" }), Stop::Poison),
        (json!({ "balanceCreditRefundAmount": 20 }), Stop::Poison),
        (json!({ "balanceCreditRefundAmount": "all" }), Stop::Poison),
        (json!({ "buyerAccountId": null }), Stop::Data),
        (json!({ "refundedAt": null }), Stop::Data),
    ] {
        assert_eq!(returned(data.clone()), Err(stop), "{data}");
    }
}

#[test]
fn a_refund_reverses_its_share_of_the_contribution() {
    let reversed = |data: Value| {
        refunding(data, Some(stored()), |refund, source| {
            refund.reversals(&source.payouts)
        })
    };
    let reversal = reversed(json!({})).unwrap();
    assert_eq!(reversal.len(), 1);
    assert_eq!(reversal[0].sql, sql::REVERSAL);
    let id = "protection_reversal_pay_1_ord_1_7";
    let values = [id, "ord_1", "pay_1", "7", "1.50", "1.00", "0.50", AT];
    assert_eq!(reversal[0].values, values.map(s));
    // The other order contributed nothing, so it gets nothing back.
    let other = json!([{ "orderId": "ord_2", "amount": "45.00" }]);
    let other = json!({
        "orderRefundAmounts": other, "refundedOrderAmounts": other, "orderRefundCaps": other,
    });
    assert_eq!(reversed(other), Ok(vec![]));
    assert_eq!(reversed(json!({ "orderRefundCaps": null })), Ok(vec![]));
}

fn authorized(seller: &str, platform: &str, coverage: Option<&str>) -> Allocation {
    Allocation {
        remedy: "rmd_1".into(),
        coverage: coverage.map(Into::into),
        seller: seller.into(),
        platform: platform.into(),
        currency: "usd".into(),
        funding: "split".into(),
    }
}

fn held(status: &str, refund: Option<&str>) -> Reservation {
    Reservation {
        reserved: "14.00".into(),
        status: status.into(),
        refund: refund.map(Into::into),
        policy: "policy-1".into(),
    }
}

/// The outcome of a completed 54.00 refund as one line.
/// The coverage stream fold used by the payment source projection.
#[test]
fn a_coverages_events_say_whether_it_was_reserved_or_refused() {
    let event = |name: &str, data: Value| {
        let kind = format!("settlement.protection-coverage.{name}.v1");
        (kind, with(json!({ "coverageId": "cov_1" }), data))
    };
    let reserved = event(
        "reserved",
        json!({ "reservedAmount": "40.00", "currencyCode": "usd", "policyVersion": "coverage-1" }),
    );
    let settled = event(
        "settled",
        json!({ "refundId": "ref_1", "allocation": { "platformFundedAmount": "40.00" } }),
    );
    let released = event("released", json!({}));
    let expired = event("expired", json!({}));
    let rejected = event("rejected", json!({}));
    let told = |events: &[&(String, Value)]| {
        let events: Vec<_> = events.iter().map(|event| (*event).clone()).collect();
        Reservation::told("cov_1", &events).unwrap()
    };
    let left = |status: &str, refund: Option<&str>| {
        Some(Some(Reservation {
            reserved: "40.00".into(),
            status: status.into(),
            refund: refund.map(Into::into),
            policy: "coverage-1".into(),
        }))
    };
    assert_eq!(told(&[]), None);
    assert_eq!(told(&[&rejected]), Some(None));
    assert_eq!(told(&[&reserved]), left("reserved", None));
    assert_eq!(told(&[&reserved, &rejected]), left("reserved", None));
    let consumed = left("settled", Some("ref_1"));
    assert_eq!(told(&[&reserved, &settled]), consumed);
    assert_eq!(told(&[&reserved, &settled, &released]), consumed);
    assert_eq!(told(&[&reserved, &released]), left("released", None));
    assert_eq!(told(&[&reserved, &expired]), left("expired", None));
    assert_eq!(told(&[&settled]), None);
    let damaged = event(
        "reserved",
        json!({ "reservedAmount": "forty", "currencyCode": "usd" }),
    );
    assert_eq!(
        Reservation::told("cov_1", &[damaged]),
        Err(chase_sets_settlement_coverage_command_runner::Stop::Poison)
    );
}

fn outcome(by: &Allocation, held: Option<&Reservation>) -> String {
    match decide("rfd_1", by, 5400, &json!(" USD "), held).unwrap() {
        Decision::Allocated {
            seller,
            platform,
            settled,
        } => format!("{seller} {platform} {settled}"),
        Decision::Quarantined { reason, detail } => format!("{reason}: {detail}"),
    }
}

#[test]
fn an_authorized_refund_follows_its_allocation_or_waits_for_an_operator() {
    let split = authorized("40.00", "14.00", Some("cov_1"));
    let reserved = held("reserved", None);
    assert_eq!(outcome(&split, Some(&reserved)), "4000 1400 false");
    let spent = held("settled", Some("rfd_1"));
    assert_eq!(outcome(&split, Some(&spent)), "4000 1400 true");
    // A seller who pays all of it needs no coverage.
    let whole = authorized("54.00", "0.00", None);
    assert_eq!(outcome(&whole, None), "5400 0 false");
    let euros = Allocation {
        currency: "EUR".into(),
        ..split.clone()
    };
    assert_eq!(
        outcome(&euros, None),
        "currency-mismatch: Authorized allocation currency eur does not match completed refund \
         currency usd."
    );
    assert_eq!(
        outcome(&authorized("40.00", "14.01", None), None),
        "amount-mismatch: Authorized allocation (40.00 + 14.01) does not sum to the completed \
         refund 54.00."
    );
    for coverage in [None, Some(" "), Some("")] {
        assert_eq!(
            outcome(&authorized("40.00", "14.00", coverage), Some(&reserved)),
            "coverage-missing: A platform-funded refund requires an approved coverage id."
        );
    }
    let short = Reservation {
        reserved: "13.99".into(),
        ..reserved
    };
    for (held, said) in [
        (
            None,
            "coverage-not-reserved: Coverage cov_1 has no protection reservation to consume.",
        ),
        (
            Some(held("settled", Some("rfd_2"))),
            "coverage-already-settled: Coverage cov_1 is already settled against refund rfd_2.",
        ),
        (
            Some(held("settled", None)),
            "coverage-already-settled: Coverage cov_1 is already settled against refund unknown.",
        ),
        (
            Some(held("released", None)),
            "coverage-not-reserved: Coverage cov_1 is released and cannot be consumed.",
        ),
        (
            Some(short),
            "reservation-mismatch: Platform-funded portion 14.00 does not equal the reserved \
             coverage amount 13.99.",
        ),
    ] {
        assert_eq!(outcome(&split, held.as_ref()), said);
    }
    let currency = |code: &str| Allocation {
        currency: code.into(),
        ..split.clone()
    };
    for (by, currency) in [
        (currency("us"), json!("usd")),
        (authorized("-40.00", "94.00", None), json!("usd")),
        (split.clone(), json!("us1")),
        (split.clone(), json!(null)),
    ] {
        let decided = decide("rfd_1", &by, 5400, &currency, None);
        assert_eq!(decided, Err(Stop::Poison));
    }
}

#[test]
fn an_authorized_sellers_part_is_never_more_than_a_cancellation_takes() {
    let shares = |data: Value, cents: i64| {
        refunding(data, Some(stored()), |refund, source| {
            refund.authorized(source, cents)
        })
    };
    // Half of the first order's 93.00 is the most this refund takes from its seller.
    assert_eq!(shares(json!({}), 4000), Ok(Some(vec![4000, 0])));
    assert_eq!(shares(json!({}), 4650), Ok(Some(vec![4650, 0])));
    assert_eq!(shares(json!({}), 5400), Ok(Some(vec![4650, 0])));
    assert_eq!(shares(json!({}), 0), Ok(Some(vec![0, 0])));
    // An older fact names no orders, so both give back by their shares of 33.48 and 16.20.
    let older = || json!({ "orderRefundCaps": null, "orderRefundAmounts": null });
    assert_eq!(shares(older(), 4000), Ok(Some(vec![2696, 1304])));
    assert_eq!(shares(older(), 5400), Ok(Some(vec![3348, 1620])));
    // An order the payment has no payout for has nobody to take it from, unless it is nothing.
    let other = || json!({ "orderRefundAmounts": [{ "orderId": "ord_9", "amount": "54.00" }] });
    assert_eq!(shares(other(), 4000), Ok(None));
    assert_eq!(shares(other(), 0), Ok(Some(vec![0, 0])));
    // One whose cap is used up has a seller, who gives back no more.
    let past = json!({ "refundedOrderAmounts": entry("162.00") });
    assert_eq!(shares(past, 4000), Ok(Some(vec![0, 0])));
    let unread = json!({ "orderRefundCaps": null, "orderRefundAmounts": [null] });
    assert_eq!(shares(unread, 0), Err(Stop::Poison));
    let nobody = refunding(json!({}), None, |refund, source| {
        refund.authorized(source, 1)
    });
    assert_eq!(nobody, Ok(None));
    assert_eq!(largest_remainder(100, &[1, 1, 1]), [34, 33, 33]);
    assert_eq!(largest_remainder(5, &[1, 2]), [2, 3]);
    assert_eq!(largest_remainder(7, &[0, 0]), [0, 0]);
    assert!(largest_remainder(7, &[]).is_empty());
}

#[test]
fn a_reconciled_or_quarantined_refund_keeps_its_authorization() {
    let row = json!({
        "refund_id": "rfd_1", "remedy_id": "rmd_1", "coverage_id": "cov_1",
        "seller_funded_amount": "40.00", "platform_funded_amount": "14.00",
        "currency_code": "usd", "funding_kind": "split", "reconciliation_status": "authorized",
        "completed_refund_amount": null, "last_stream_version": 3,
    });
    let read = |row: Value| Allocation::read(row.as_object().unwrap());
    let by = read(row.clone()).unwrap();
    assert_eq!(by, authorized("40.00", "14.00", Some("cov_1")));
    assert_eq!(by.named(), Some("cov_1"));
    assert_eq!(authorized("1", "1", Some("")).named(), None);
    let unnamed = with(row, json!({ "remedy_id": null }));
    assert_eq!(read(unnamed), Err(Stop::Data));
    let expected = |rest: [&str; 4]| -> Vec<_> {
        let kept = [
            "rfd_1", "pay_1", "rmd_1", "cov_1", "usd", "40.00", "14.00", "split", "54.00",
        ];
        kept.iter().chain(&rest).map(|text| s(text)).collect()
    };
    let checked = refunding(json!({}), None, |refund, _| {
        assert_eq!(refund.completed()?, (5400, &json!("usd")));
        assert_eq!(refund.at()?, AT);
        let kept = refund.reconciled("rfd_1", &by, 4000, 1400)?;
        assert_eq!(kept.sql, sql::RECONCILED);
        assert_eq!(kept.values, expected(["40.00", "14.00", AT, "7"]));
        let kept = refund.quarantined("rfd_1", &by, "coverage-missing", "why".into())?;
        assert_eq!(kept.sql, sql::QUARANTINED);
        assert_eq!(kept.values, expected(["coverage-missing", "why", AT, "7"]));
        let kept = refund.unexposed("rfd_1", &by, 4000)?;
        let why = "Seller-funded portion 40.00 has no seller exposure to post against.";
        assert_eq!(kept.values, expected(["no-seller-exposure", why, AT, "7"]));
        Ok(())
    });
    assert_eq!(checked, Ok(()));
}

#[test]
fn a_requested_refund_records_who_was_authorized_to_pay() {
    let requested = |causation: Value| {
        let data = json!({
            "refundId": "rfd_1", "paymentId": "pay_1", "orderIds": ["ord_1"], "amount": "54.00",
            "currencyCode": "usd", "reason": "late", "processorName": "stripe",
            "requestedAt": AT, "causation": causation,
        });
        rows(REFUND_REQUESTED, data).unwrap()
    };
    let causation = json!({
        "remedyId": "rmd_1", "coverageId": "cov_1",
        "allocation": {
            "fundingKind": "split", "sellerFundedAmount": "40.00", "platformFundedAmount": "14.00",
            "currencyCode": "eur",
        },
    });
    let statements = requested(causation.clone());
    assert_eq!(statements.len(), 2);
    assert_eq!(statements[0].sql, sql::ALLOCATED);
    let occurred = "2026-11-30T00:00:00.000Z";
    let values = [
        "rfd_1", "pay_1", "rmd_1", "cov_1", "eur", "40.00", "14.00", "split", occurred, "7",
    ];
    assert_eq!(statements[0].values, values.map(s));
    assert_eq!(statements[1].sql, sql::REFUND_REQUESTED);
    let orders = "[\"ord_1\"]";
    let values = [
        "rfd_1", "pay_1", orders, "54.00", "usd", "late", "stripe", AT, "7",
    ];
    assert_eq!(statements[1].values, values.map(s));
    // The least an authorization says, and what is none.
    let least = json!({ "remedyId": "rmd_1", "allocation": { "fundingKind": "seller-funded" } });
    let values = &requested(least)[0].values;
    assert_eq!(values[3..7], [None, s("usd"), s("0.00"), s("0.00")]);
    for none in [
        json!(null),
        json!("remedy"),
        json!({}),
        with(causation.clone(), json!({ "remedyId": "" })),
        with(causation.clone(), json!({ "allocation": null })),
        with(causation, json!({ "allocation": { "fundingKind": "" } })),
    ] {
        assert_eq!(requested(none.clone()).len(), 1, "{none}");
    }
}

#[test]
fn the_other_facts_update_a_row() {
    let authorized = json!({
        "paymentId": "pay_1", "processorStatus": "requires_capture", "authorizedAt": AT,
    });
    let issued = json!({
        "refundId": "rfd_1", "processorStatus": "succeeded", "processorRefundReference": "re_1",
        "issuedAt": AT,
    });
    let failed = json!({
        "refundId": "rfd_1", "processorStatus": "failed", "failureCode": "lost_card",
        "failureMessage": "no", "failedAt": AT,
    });
    for (kind, data, sql, values) in [
        (
            AUTHORIZED,
            authorized,
            sql::AUTHORIZED,
            &["pay_1", "requires_capture", AT, "7"][..],
        ),
        (
            REFUND_ISSUED,
            issued,
            sql::REFUND_ISSUED,
            &["rfd_1", "succeeded", "re_1", AT, "7"],
        ),
        (
            REFUND_FAILED,
            failed,
            sql::REFUND_FAILED,
            &["rfd_1", "failed", "lost_card", "no", AT, "7"],
        ),
    ] {
        let values = values.iter().map(|text| s(text)).collect();
        assert_eq!(rows(kind, data), Ok(vec![Statement { sql, values }]));
    }
    let row = money(CAPTURED, captured_fact(), |payment| payment.row()).unwrap();
    assert_eq!(row.sql, sql::CAPTURED);
    assert_eq!(row.values, ["pay_1", "succeeded", AT, "7"].map(s));
}

#[test]
fn another_type_passes_by_and_what_cannot_be_read_stalls() {
    let stop = |kind: &str, data: Value| plan(&fact(kind, data)).err();
    for kind in EVENT_TYPES {
        for payload in [json!([]), json!("text"), Value::Null] {
            assert_eq!(stop(kind, payload), Some(Stop::Data), "{kind}");
        }
    }
    let other = fact("payments.payment-noted", json!([]));
    assert!(plan(&other).unwrap().is_none());
    for kind in [CAPTURED, FAILED, CANCELLED, REFUNDED, DISPUTED] {
        for payment in [json!({}), json!({ "paymentId": 5 })] {
            assert_eq!(stop(kind, payment), Some(Stop::Data), "{kind}");
        }
    }
    let listed = json!({ "paymentId": ["pay_1"] });
    assert_eq!(stop(AUTHORIZED, listed), Some(Stop::Coercion));
}

#[test]
fn an_id_is_made_part_of_a_ledger_id_as_the_incumbent_does() {
    for (text, part) in [
        ("ord_1", "ord_1"),
        ("dp-1/2 ", "dp_1_2"),
        ("a_-b", "a__b"),
        ("--a//b--", "a_b"),
        ("__a__", "a"),
        ("\u{e9}t\u{e9}", "t"),
        ("--", ""),
    ] {
        assert_eq!(ledger_part(text), part, "{text}");
    }
}

#[test]
fn a_share_rounds_a_half_up() {
    for (numerator, denominator, cents) in [(1, 2, 1), (1, 3, 0), (2, 3, 1), (0, 7, 0), (15, 10, 2)]
    {
        assert_eq!(nearest(numerator, denominator), cents);
    }
    assert_eq!(nearest(i128::from(i64::MAX) * 4, 1), i64::MAX);
}
