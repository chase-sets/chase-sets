use super::*;
use chase_sets_payments_payment_outcome_runner::CREATED;

const AT: &str = "2026-10-04T12:00:00.000Z";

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

fn with(mut data: Value, more: Value) -> Value {
    for (field, value) in more.as_object().unwrap() {
        data[field] = value.clone();
    }
    data
}

fn without(mut data: Value, field: &str) -> Value {
    data.as_object_mut().unwrap().remove(field).unwrap();
    data
}

fn data() -> Value {
    json!({
        "paymentId": "pay_1",
        "orderIds": ["ord_1"],
        "buyerAccountId": "acc_buyer",
        "processorName": "stripe",
        "processorPaymentReference": "pi_1",
        "providerDisputeId": "dp_1",
        "providerChargeReference": "ch_1",
        "disputeLifecycleState": "created",
        "disputeReason": "product_not_received",
        "disputeEvidenceDueAt": "2026-10-18T00:00:00.000Z",
        "sellerPayouts": [{ "orderId": "ord_1", "sellerPayoutAmount": "42.00" }],
        "disputedAt": AT,
    })
}

fn address() -> Value {
    json!({
        "name": "Buyer Example",
        "line1": "123 Test St",
        "line2": null,
        "city": "Chicago",
        "state": "IL",
        "postalCode": "60601",
        "country": "US",
        "email": " snapshot@example.test ",
    })
}

fn shipment() -> Shipment {
    let given = |text: &str| Some(text.to_owned());
    Shipment {
        order: "ord_1".into(),
        carrier: given("USPS"),
        tracking: given("9400"),
        address: Some(address()),
        lines: json!([{
            "itemTitle": "Test card",
            "itemSubtitle": "Near Mint",
            "productSummary": "Listing",
            "quantity": 1,
        }]),
        labelled_at: given("2026-10-01 10:00:00+00"),
        dispatched_at: given("2026-10-02 18:00:00+00"),
        delivered_at: given("2026-10-03 15:00:00+00"),
    }
}

/// What is made of a dispute, its emails and its shipments.
fn made(
    data: Value,
    emails: &[Option<&str>],
    shipments: &[Shipment],
) -> Result<Option<Assembled>, Stop> {
    let row = fact(DISPUTED, data);
    let emails: Vec<_> = emails.iter().map(|own| own.map(str::to_owned)).collect();
    assemble(&open(&row)?.unwrap(), &emails, shipments)
}

fn assembled(shipments: &[Shipment]) -> Assembled {
    made(data(), &[], shipments).unwrap().unwrap()
}

fn narrated(shipments: &[Shipment]) -> String {
    assembled(shipments).evidence.text.unwrap()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    let name = REPLAY.projection;
    assert_eq!(REPLAY.checkpoint, format!("{name}:{}:v1", REPLAY.source));
    assert_eq!(REPLAY.lease, format!("projection-group:payments.{name}"));
    let graph = include_str!("../../../../../../tests/worker-graph.contract.json");
    let graph: Value = serde_json::from_str(graph).unwrap();
    let named = |group: &&Value| group["checkpointKey"] == REPLAY.checkpoint;
    let runners = graph.as_object().unwrap().values();
    let groups: Vec<_> = runners
        .filter_map(Value::as_array)
        .flatten()
        .filter(named)
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one group: {groups:?}")
    };
    assert_eq!(group["subscriptionName"], REPLAY.subscription);
    assert_eq!(group["handlerKind"], "reaction");
    assert_eq!(group["checkpointBatchSize"], REPLAY.checkpoint_stride.get());
    assert_eq!(group["eventTypes"], json!(EVENT_TYPES));
}

#[test]
fn a_pass_outlasts_the_evidence_it_sends() {
    let idle = u64::from(REPLAY.idle_transaction_seconds.get());
    assert!(Duration::from_secs(idle) > SENDING);
    assert!(REPLAY.pass_timeout > SENDING * 2);
}

#[test]
fn only_a_dispute_that_is_not_over_is_answered() {
    for state in ["created", "updated"] {
        let row = fact(
            DISPUTED,
            with(data(), json!({ "disputeLifecycleState": state })),
        );
        let dispute = open(&row).unwrap().unwrap();
        assert_eq!((dispute.payment, dispute.buyer), ("pay_1", "acc_buyer"));
        assert_eq!((dispute.id, dispute.processor), ("dp_1", "stripe"));
        assert_eq!(dispute.orders, ["ord_1"]);
        assert_eq!(dispute.operation(), "dispute:dp_1:evidence");
        assert_eq!(dispute.key(), "payments:dispute:dp_1:evidence");
    }
    for state in [
        json!("closed"),
        json!("funds-withdrawn"),
        json!(null),
        json!(1),
    ] {
        let row = fact(
            DISPUTED,
            with(data(), json!({ "disputeLifecycleState": state })),
        );
        assert_eq!(open(&row), Ok(None));
    }
    assert_eq!(open(&fact("payments.payment-captured", data())), Ok(None));
    assert_eq!(open(&fact(DISPUTED, json!([]))), Err(Stop::Shape));
    for field in [
        "paymentId",
        "orderIds",
        "buyerAccountId",
        "providerDisputeId",
        "disputedAt",
    ] {
        let row = fact(DISPUTED, without(data(), field));
        assert_eq!(open(&row), Err(Stop::Shape), "{field}");
    }
}

#[test]
fn evidence_is_made_of_the_shipments_that_can_be_tracked() {
    let Assembled { evidence, summary } = assembled(&[shipment()]);
    let given = |text: &str| Some(text.to_owned());
    let text = "Chase Sets automatically assembled this dispute evidence from platform order and fulfillment records for payment pay_1.\n\
        Dispute dp_1 reason product_not_received due 2026-10-18T00:00:00.000Z.\n\
        Order ord_1 shipped via USPS tracking 9400. Dispatched at 2026-10-02 18:00:00+00. Delivery confirmed at 2026-10-03 15:00:00+00.\n\
        Settlement exposure references: ord_1: seller payout 42.00.";
    let expected = Evidence {
        dispute: "dp_1".into(),
        payment_id: "pay_1".into(),
        payment: "pi_1".into(),
        charge: given("ch_1"),
        customer_email: given(" snapshot@example.test "),
        customer_name: given("Buyer Example"),
        product_description: given("Test card - Near Mint - Listing"),
        shipping_address: given("Buyer Example\n123 Test St\nChicago, IL 60601\nUS"),
        shipping_carrier: given("USPS"),
        shipping_date: given("2026-10-02"),
        tracking_number: given("9400"),
        text: given(text),
        idempotency_key: "payments:dispute:dp_1:evidence".into(),
    };
    assert_eq!(evidence, expected);
    let expected = json!({
        "trackingNumbers": ["9400"],
        "carriers": ["USPS"],
        "deliveredAt": "2026-10-03 15:00:00+00",
        "orderIds": ["ord_1"],
        "hasDeliveryProof": true,
    });
    assert_eq!(summary, expected);
}

#[test]
fn a_dispute_without_tracking_has_no_evidence() {
    let blank = |tracking: Option<&str>| Shipment {
        tracking: tracking.map(str::to_owned),
        ..shipment()
    };
    for shipments in [
        vec![],
        vec![blank(None), blank(Some("")), blank(Some(" \u{feff}"))],
    ] {
        assert_eq!(made(data(), &[], &shipments), Ok(None));
    }
    let row = fact(
        DISPUTED,
        with(data(), json!({ "orderIds": [" ord_2 ", "ord_1", "ord_2"] })),
    );
    let dispute = open(&row).unwrap().unwrap();
    let expected = json!({
        "trackingNumbers": [],
        "carriers": [],
        "deliveredAt": "2026-10-03 15:00:00+00",
        "orderIds": ["ord_2", "ord_1"],
        "hasDeliveryProof": false,
    });
    assert_eq!(nothing_to_send(&dispute, &[blank(None)]), Ok(expected));
    let row = fact(DISPUTED, with(data(), json!({ "orderIds": [" "] })));
    let dispute = open(&row).unwrap().unwrap();
    assert_eq!(nothing_to_send(&dispute, &[]), Err(Stop::Poison));
}

#[test]
fn the_buyer_s_own_email_goes_before_the_one_of_the_address() {
    let email = |emails: &[Option<&str>]| {
        let made = made(data(), emails, &[shipment()]).unwrap().unwrap();
        made.evidence.customer_email.unwrap()
    };
    let own = [
        None,
        Some(" "),
        Some(" buyer@example.test "),
        Some("later@example.test"),
    ];
    assert_eq!(email(&own), "buyer@example.test");
    assert_eq!(email(&[None, Some("")]), " snapshot@example.test ");
    let nowhere = Shipment {
        address: None,
        ..shipment()
    };
    let evidence = assembled(&[nowhere]).evidence;
    let from_address = (
        evidence.customer_email,
        evidence.customer_name,
        evidence.shipping_address,
    );
    assert_eq!(from_address, (None, None, None));
}

#[test]
fn several_shipments_are_told_together() {
    let second = Shipment {
        order: "ord_2".into(),
        carrier: None,
        tracking: Some("1Z".into()),
        address: None,
        lines: json!([
            { "itemTitle": " Sleeves ", "itemSubtitle": " ", "quantity": 3 },
            { "itemTitle": "Test card", "itemSubtitle": "Near Mint", "productSummary": "Listing" },
            { "quantity": 0 },
            {},
        ]),
        dispatched_at: None,
        delivered_at: None,
        ..shipment()
    };
    let untracked = Shipment {
        tracking: None,
        carrier: Some("FedEx".into()),
        ..shipment()
    };
    let Assembled { evidence, summary } = assembled(&[second.clone(), untracked, shipment()]);
    assert_eq!(evidence.tracking_number.as_deref(), Some("1Z, 9400"));
    assert_eq!(evidence.shipping_carrier.as_deref(), Some("USPS"));
    // The first one's own: it has no address, and was only given a label.
    assert_eq!(evidence.shipping_address, None);
    assert_eq!(evidence.shipping_date.as_deref(), Some("2026-10-01"));
    let products = "3 x Sleeves\nTest card - Near Mint - Listing";
    assert_eq!(evidence.product_description.as_deref(), Some(products));
    assert!(
        evidence
            .text
            .unwrap()
            .contains("Order ord_2 shipped via carrier tracking 1Z.\n")
    );
    assert_eq!(summary["deliveredAt"], "2026-10-03 15:00:00+00");
    let only = assembled(&[second]).summary;
    assert_eq!(
        (&only["deliveredAt"], &only["hasDeliveryProof"]),
        (&json!(null), &json!(false))
    );
}

#[test]
fn a_verified_address_says_how() {
    let checked = |more: Value| Shipment {
        address: Some(with(
            address(),
            json!({ "verification": with(json!({
                "status": "unverified", "source": "easypost:test", "checkedAt": AT,
            }), more) }),
        )),
        ..shipment()
    };
    let told = format!(" Address verification status: unverified via easypost:test at {AT}.");
    for (decision, said) in [
        (
            "kept-original",
            " Buyer confirmed the original unverified shipping address.",
        ),
        (
            "accepted-suggested",
            " Buyer accepted the standardized shipping address.",
        ),
        (
            "provider-unavailable",
            " Address verification provider was unavailable at checkout, so the address was accepted as unverified.",
        ),
        ("other", ""),
    ] {
        let text = narrated(&[checked(json!({ "buyerDecision": decision }))]);
        assert!(text.contains(&format!("{told}{said}\n")), "{decision}");
    }
    assert!(narrated(&[checked(json!({}))]).contains(&told));
    let unnamed = checked(json!({ "source": null }));
    assert!(narrated(&[unnamed]).contains("unverified via null at"));
}

#[test]
fn a_long_text_is_cut_where_javascript_cuts_it() {
    let line = |title: String| Shipment {
        lines: json!([{ "itemTitle": title }]),
        ..shipment()
    };
    let described = |title: String| {
        assembled(&[line(title)])
            .evidence
            .product_description
            .unwrap()
    };
    assert_eq!(described("a".repeat(4001)), "a".repeat(4000));
    let split = format!("{}\u{1f600}", "a".repeat(3999));
    assert_eq!(described(split), format!("{}\u{fffd}", "a".repeat(3999)));
}

#[test]
fn a_value_the_incumbent_throws_on_holds_the_payment() {
    let shaped = |address: Value, lines: Value| {
        let own = Shipment {
            address: Some(address),
            lines,
            ..shipment()
        };
        made(data(), &[], &[own]).err()
    };
    let lines = json!([]);
    for (wrong, stop) in [
        (json!({ "name": 1 }), Stop::Poison),
        (json!({ "country": {} }), Stop::Poison),
        (json!({ "city": {} }), Stop::Shape),
        (json!({ "verification": "yes" }), Stop::Shape),
    ] {
        assert_eq!(
            shaped(with(address(), wrong.clone()), lines.clone()),
            Some(stop),
            "{wrong}"
        );
    }
    assert_eq!(shaped(json!("Chicago"), lines), Some(Stop::Shape));
    for (wrong, stop) in [
        (json!([null]), Stop::Poison),
        (json!([{ "itemTitle": 1 }]), Stop::Poison),
        (json!([{ "quantity": "2" }]), Stop::Shape),
        (json!({}), Stop::Shape),
    ] {
        assert_eq!(shaped(address(), wrong.clone()), Some(stop), "{wrong}");
    }
    let payouts = |data| made(data, &[], &[shipment()]).err();
    assert_eq!(
        payouts(without(data(), "sellerPayouts")),
        Some(Stop::Poison)
    );
    assert_eq!(
        payouts(with(data(), json!({ "sellerPayouts": {} }))),
        Some(Stop::Shape)
    );
    let late = Shipment {
        delivered_at: Some("infinity".into()),
        ..shipment()
    };
    assert_eq!(made(data(), &[], &[late]).err(), Some(Stop::Shape));
}

fn created() -> Fact {
    let payment = json!({
        "paymentId": "pay_1",
        "buyerAccountId": "acc_buyer",
        "orderIds": ["ord_1"],
        "orderRefundCaps": [{ "orderId": "ord_1", "amount": "42.00" }],
        "amount": "42.00",
        "balanceCreditAmount": "0.00",
        "processorAmount": "42.00",
        "marketplaceSalesFeeAmount": "0.00",
        "marketplaceCheckoutFeeAmount": "0.00",
        "sellerNetAmount": "42.00",
        "sellerPayoutAmount": "42.00",
        "sellerPayouts": [],
        "currencyCode": "usd",
        "processorName": "stripe",
        "processorPaymentKind": "payment-intent",
        "processorPaymentReference": "pi_1",
        "processorClientSecret": null,
        "processorStatus": "succeeded",
        "sourceContext": null,
        "sourceReferenceId": null,
        "createdAt": AT,
    });
    fact(CREATED, payment)
}

fn history(more: &[(&str, &str)]) -> Vec<Fact> {
    let more = more.iter().map(|(kind, dispute)| {
        fact(
            kind,
            json!({ "paymentId": "pay_1", "providerDisputeId": dispute }),
        )
    });
    std::iter::once(created()).chain(more).collect()
}

#[test]
fn what_came_of_the_evidence_is_recorded_once() {
    let summary = || json!({ "carriers": [] });
    let sent = |history: &[Fact]| submitted(history, (" dp_1 ", "under_review"), summary(), AT);
    let none = |history: &[Fact]| unavailable(history, "dp_1", summary(), AT);
    let of_sent = json!({
        "paymentId": "pay_1",
        "orderIds": ["ord_1"],
        "providerDisputeId": "dp_1",
        "processorName": "stripe",
        "processorPaymentReference": "pi_1",
        "processorStatus": "under_review",
        "evidenceSummary": summary(),
        "submittedAt": AT,
    });
    let of_none = json!({
        "paymentId": "pay_1",
        "orderIds": ["ord_1"],
        "providerDisputeId": "dp_1",
        "reason": "tracking-unavailable",
        "evidenceSummary": summary(),
        "recordedAt": AT,
    });
    for own in [
        history(&[]),
        history(&[(SUBMITTED, "dp_0"), (UNAVAILABLE, "dp_0")]),
    ] {
        assert_eq!(sent(&own), Ok(Some(of_sent.clone())));
        assert_eq!(none(&own), Ok(Some(of_none.clone())));
    }
    // Evidence there was none of at first can still be sent.
    let own = history(&[(UNAVAILABLE, "dp_1")]);
    assert_eq!(sent(&own), Ok(Some(of_sent)));
    assert_eq!(none(&own), Ok(None));
    let own = history(&[(UNAVAILABLE, "dp_1"), (SUBMITTED, "dp_1")]);
    assert_eq!((sent(&own), none(&own)), (Ok(None), Ok(None)));

    let blank = |given| submitted(&history(&[]), given, summary(), AT);
    assert_eq!(blank((" ", "won")), Err(Stop::Poison));
    assert_eq!(blank(("dp_1", " ")), Err(Stop::Poison));
}

#[test]
fn a_payment_that_was_never_created_is_refused_and_one_that_cannot_be_read_stalls() {
    let stop = |history: &[Fact]| payment(history).err();
    assert_eq!(stop(&[]), Some(Stop::Poison));
    assert_eq!(stop(&history(&[])[..0]), Some(Stop::Poison));
    assert_eq!(stop(&history(&[])), None);
    assert_eq!(stop(&[fact(CREATED, json!([]))]), Some(Stop::Shape));
}

#[test]
fn evidence_is_sent_again_for_an_hour_unless_the_answer_stands() {
    let Parsed::Ms(recorded) = time::parse(AT) else {
        panic!("a time")
    };
    let after = |error, minutes: i64| stands(error, AT, recorded + minutes * 60_000);
    let passing = [
        Error::Unreachable,
        Error::Unreadable,
        Error::Refused(409),
        Error::Refused(429),
        Error::Refused(503),
        Error::Refused(302),
    ];
    for error in passing {
        assert_eq!(after(error, 0), Ok(false), "{error:?}");
        assert_eq!(after(error, 59), Ok(false), "{error:?}");
        assert_eq!(after(error, 60), Ok(true), "{error:?}");
    }
    for status in [400, 401, 404, 500] {
        assert_eq!(after(Error::Refused(status), 0), Ok(true));
    }
    assert_eq!(stands(Error::Unreachable, "soon", 0), Err(Stop::Shape));
}

#[test]
fn a_dispute_that_ended_first_says_how() {
    let expected = "The dispute closed (lost) before the processor had any evidence.";
    assert_eq!(closed("lost"), expected);
}

/// FNV-1a, to notice when a text this port was written from changes.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn part<'a>(text: &'a str, from: &str, until: &str) -> &'a str {
    let start = text.find(from).unwrap_or_else(|| panic!("{from}"));
    let end = text[start..]
        .find(until)
        .unwrap_or_else(|| panic!("{until}"));
    &text[start..start + end]
}

#[test]
fn the_rules_are_the_incumbent_s() {
    let read = |text: &str| text.replace("\r\n", "\n");
    let submission = read(include_str!("../../dispute-evidence-submission.ts"));
    let queries = read(include_str!("../../dispute-evidence-queries.ts"));
    let index = read(include_str!("../../../../../../index.ts"));
    let domain = read(include_str!("../../../../domain/domain.ts"));
    let reaction = "\"payments.payments-dispute-evidence-submission\": () => ({";
    let pins = [
        fnv(&submission),
        fnv(&queries),
        fnv(part(&index, reaction, "\n        }),\n")),
        fnv(part(
            &domain,
            "    case \"RecordPaymentDisputeEvidenceSubmitted\":",
            "    case \"RecordPaymentEarlyFraudWarning\":",
        )),
        fnv(part(
            &domain,
            "    case \"payments.payment-dispute-evidence-submitted\":",
            "    case \"payments.payment-fraud-warning-received\":",
        )),
        fnv(part(
            &domain,
            "function normalizePaymentDisputeEvidenceSummary(",
            "\n}\n",
        )),
    ];
    assert_eq!(
        pins,
        [
            0x757f_b9b3_0aa5_5756,
            0x2688_3e7c_8f90_2772,
            0x4c76_a315_beb0_de91,
            0x9597_4a98_11ed_8327,
            0x6d5c_4b73_cc2a_2d84,
            0x80dc_927f_2535_a2be,
        ]
    );
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbent_s() {
    use crate::postgres::{EMAILS, FAIL, PENDING, RECORD_KEY, SENT, SHIPMENTS, SUCCEED};
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let read = |text: &str| words(&text.replace("\r\n", "\n"));
    let after = |statement: &str| {
        let own = words(statement);
        own[own.find("FROM").unwrap()..].to_owned()
    };
    let shipments = read(include_str!("../../dispute-evidence-queries.ts"));
    assert!(shipments.contains(&after(SHIPMENTS)));
    let orders = read(include_str!("../../../order-input/order-input-queries.ts"));
    assert!(orders.contains(&after(EMAILS)));
    let rows = read(include_str!("../../../../read-model/queries.ts"));
    assert!(rows.contains(&after(SENT)));
    let untyped = |statement: &str| words(statement).replace("::text::timestamptz", "");
    assert!(rows.contains(&untyped(FAIL)));
    // What is a literal here is bound there, so the parameters are numbered apart.
    for statement in [SUCCEED, RECORD_KEY, PENDING] {
        let own = untyped(statement);
        let (into, conflict) = match own.split_once(" VALUES ") {
            Some((into, values)) => (into, values.split_once(" ON CONFLICT").unwrap().1),
            None => (own.as_str(), ""),
        };
        assert!(rows.contains(into) && rows.contains(conflict), "{own}");
    }
}
