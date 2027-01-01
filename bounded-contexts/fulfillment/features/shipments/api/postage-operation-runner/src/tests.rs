use crate::*;
use chase_sets_projection_runner::Fact;
use chase_sets_settlement_fulfillment_source_runner::{Stop, wallet};
use serde_json::{Value, json};

const AT: &str = "2026-12-24T12:00:00.000Z";

fn asked() -> Value {
    json!({
        "batch": "cpb_1",
        "purchaseOperationId": "pop_1",
        "providerShipmentId": "shp_1",
        "recordIds": ["cfr_1", "cfr_2"],
        "orderReferences": ["A-1", "A-2"],
        "requestedBy": { "tenantId": "tnt_1", "userId": "usr_1" },
    })
}

#[test]
fn a_request_is_read_whole_or_not_at_all() {
    let request = Request::read(&asked()).unwrap();
    assert_eq!(request.records, ["cfr_1", "cfr_2"]);
    assert_eq!(
        [&request.purchase, &request.shipment, &request.batch],
        ["pop_1", "shp_1", "cpb_1"]
    );
    assert_eq!([&request.tenant, &request.user], ["tnt_1", "usr_1"]);
    // Only a plain yes gives a label up without its refund.
    assert!(!request.without_refund);
    for (said, agreed) in [
        (json!(true), true),
        (json!(false), false),
        (json!("true"), false),
    ] {
        let mut of = asked();
        of["withoutRefund"] = said;
        assert_eq!(Request::read(&of).unwrap().without_refund, agreed);
    }
    for field in asked().as_object().unwrap().keys() {
        for wrong in [Value::Null, json!(1), json!(""), json!([]), json!([1])] {
            let mut of = asked();
            of[field] = wrong;
            assert_eq!(Request::read(&of), None, "{field}");
        }
    }
    for field in ["tenantId", "userId"] {
        let mut of = asked();
        of["requestedBy"][field] = Value::Null;
        assert_eq!(Request::read(&of), None, "{field}");
    }
    assert_eq!(Request::read(&Value::Null), None);
}

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "settlement.wallet-acc_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn entry(id: &str, credit: bool, amount: &str) -> Fact {
    let direction = if credit { "credit" } else { "debit" };
    fact(
        wallet::POSTED,
        json!({
            "accountId": "acc_1", "ledgerEntryId": id, "kind": "platform-purchase",
            "direction": direction, "amount": amount, "currencyCode": "usd",
            "fundsStatus": "available", "orderId": null, "paymentId": null, "payoutId": null,
            "description": null, "postedAt": AT,
        }),
    )
}

fn opened() -> Fact {
    let payload = json!({ "accountId": "acc_1", "currencyCode": "usd", "openedAt": AT });
    fact(wallet::OPENED, payload)
}

#[test]
fn a_charge_is_given_back_once_and_only_when_there_was_one() {
    let request = Request::read(&asked()).unwrap();
    let charge = || entry("led_channel_label_pop_1", false, "4.63");
    let funds = || entry("led_other", true, "10.00");
    let refund = json!({
        "accountId": "acc_1",
        "ledgerEntryId": "led_channel_label_refund_pop_1",
        "kind": "platform-purchase",
        "direction": "credit",
        "amount": "4.63",
        "currencyCode": "usd",
        "fundsStatus": "available",
        "orderId": null,
        "paymentId": null,
        "payoutId": null,
        "description": "Refunded shipping label for order A-1, A-2",
        "postedAt": AT,
    });
    let given = request.give_back(&[opened(), funds(), charge()], AT);
    assert_eq!(given, Ok(vec![(wallet::POSTED, refund.clone())]));
    let again = [opened(), funds(), charge(), fact(wallet::POSTED, refund)];
    assert_eq!(request.give_back(&again, AT), Ok(vec![]));
    let another = entry("led_channel_label_pop_10", false, "4.63");
    for never in [vec![], vec![opened()], vec![opened(), funds(), another]] {
        assert_eq!(request.give_back(&never, AT), Ok(vec![]));
    }
    // A wallet it brings out of debt says so.
    let overdrawn = [
        opened(),
        charge(),
        fact(wallet::ENTERED, json!({ "accountId": "acc_1" })),
    ];
    let kinds = request.give_back(&overdrawn, AT).map(|events| {
        let kinds = events.iter().map(|(kind, _)| *kind);
        kinds.collect::<Vec<_>>()
    });
    assert_eq!(kinds, Ok(vec![wallet::POSTED, wallet::RECOVERED]));
    let unknown = [opened(), fact("settlement.wallet.unknown", json!({}))];
    assert_eq!(request.give_back(&unknown, AT), Err(Stop::Poison));
}

#[test]
fn what_a_label_took_from_added_funds_goes_back_to_them() {
    let request = Request::read(&asked()).unwrap();
    let lot = json!({
        "accountId": "acc_1", "fundingId": "wfp_1", "requestedAmount": "3.00",
        "feeAmount": "0.50", "currencyCode": "usd", "capturedAt": AT,
    });
    let portions = json!([{ "fundingId": "wfp_1", "amount": "3.00" }]);
    let mut charge = entry("led_channel_label_pop_1", false, "4.63");
    charge.payload["prepaidPortions"] = portions.clone();
    let history = [
        opened(),
        entry("led_other", true, "10.00"),
        fact(wallet::prepaid::FUNDED, lot),
        charge,
    ];
    let given = request.give_back(&history, AT).unwrap();
    let [(wallet::POSTED, refund)] = given.as_slice() else {
        panic!("{given:?}");
    };
    assert_eq!(refund["amount"], "4.63");
    assert_eq!(refund["prepaidPortions"], portions);
    assert_eq!(refund["refundOfLedgerEntryId"], "led_channel_label_pop_1");
}

#[test]
fn the_entries_and_words_are_the_incumbent_s() {
    let funding =
        include_str!("../../../../../../settlement/features/wallets/api/channel-label-funding.ts");
    for text in [
        "`led_channel_label_${purchase.operationId}`",
        "`led_channel_label_refund_${purchase.operationId}`",
        "ledgerDescription(\"Refunded shipping label\", purchase.orderReferences)",
        "`${what} for order ${orderReferences.join(\", \")}`",
        "kind: \"platform-purchase\",",
        "refundOfLedgerEntryId: charge.ledgerEntryId,",
    ] {
        assert!(funding.contains(text), "{text}");
    }
}

mod shipment {
    use super::{AT, fact};
    use crate::shipment::{ATTACHED, Halt, Kind, REFUND, Shipment, Sold, UNBOUGHT, VOIDED};
    use chase_sets_projection_runner::Fact;
    use serde_json::{Value, json};

    mod carrier;

    fn place(name: &str) -> Value {
        json!({
            "name": name, "company": null, "line1": "1 Main St", "line2": null, "city": "Austin",
            "state": "TX", "postalCode": "78701", "country": "US", "phone": null, "email": null,
            "verification": null,
        })
    }

    /// The same place as a request to the carrier has it.
    fn sent(name: &str) -> Value {
        json!({
            "name": name, "company": null, "street1": " 1 Main St ", "street2": "", "city": "Austin",
            "state": "TX", "postalCode": "78701", "country": "us", "phone": null, "email": null,
        })
    }

    fn created() -> Fact {
        let line = json!({
            "orderLineId": "oln_1", "catalogItemId": "cat_1", "productId": "cat_1::x",
            "itemTitle": "A card", "quantity": 1,
        });
        let payload = json!({
            "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "acc_2",
            "sellerAccountId": "acc_1", "lines": [line],
            "shippingOriginSnapshot": place("Seller"),
            "shippingDestinationSnapshot": place("Buyer"),
        });
        fact("fulfillment.shipment.created", payload)
    }

    fn packed() -> Vec<Fact> {
        let step = |kind: &str| fact(&format!("fulfillment.shipment.{kind}"), json!({}));
        vec![created(), step("packing-started"), step("package-prepared")]
    }

    fn with(mut history: Vec<Fact>, kind: &str, payload: Value) -> Vec<Fact> {
        history.push(fact(kind, payload));
        history
    }

    fn labelled(label: &str) -> Vec<Fact> {
        let label = json!({
            "postageProviderLabelId": label, "trackingIdentifier": format!("track {label}"),
        });
        with(packed(), ATTACHED, label)
    }

    fn fold(history: &[Fact]) -> Shipment {
        Shipment::fold(history).unwrap()
    }

    fn bought() -> Value {
        json!({
            "providerName": "easypost", "providerMode": "test", "providerShipmentId": "shp_e",
            "providerLabelId": "pl_1", "providerRateId": "rate_1", "carrierName": "USPS",
            "serviceLevel": "GroundAdvantage", "labelReference": "pl_1",
            "labelDocumentUrl": "https://labels.test/1.pdf", "trackingIdentifier": "9400",
            "publicTrackingUrl": null, "postageAmountCents": 463, "postageCurrency": "USD",
            "purchasedAt": AT,
        })
    }

    fn attached(audit: Value) -> Value {
        json!({
            "shipmentId": "shp_1", "shippingMethod": "standard", "carrierName": "USPS",
            "labelReference": "pl_1", "labelDocumentUrl": "https://labels.test/1.pdf",
            "trackingIdentifier": "9400", "postageProviderName": "easypost",
            "postageProviderMode": "test", "postageProviderShipmentId": "shp_e",
            "postageProviderLabelId": "pl_1", "postageRateId": "rate_1",
            "postageServiceLevel": "GroundAdvantage", "postageAmountCents": 463,
            "postageCurrency": "USD", "addressOverrideAudit": audit, "attachedAt": AT,
        })
    }

    #[test]
    fn a_label_is_bought_only_for_a_packed_shipment_that_awaits_one() {
        let buys = |history: &[Fact]| fold(history).takes(Kind::Purchase, &json!({}), None);
        assert_eq!(buys(&packed()), Ok(()));
        // One whose order is cancelled is still its seller's to send or cancel.
        let conflict = json!({ "orderId": "ord_1", "origin": "order-cancelled" });
        let conflict = with(
            packed(),
            "fulfillment.shipment.cancellation-conflict-recorded",
            conflict,
        );
        assert_eq!(buys(&conflict), Ok(()));
        // A failed purchase may be tried again, and a voided label replaced.
        let failed = with(
            packed(),
            "fulfillment.shipment.label-purchase-failed",
            json!({}),
        );
        assert_eq!(buys(&failed), Ok(()));
        let voided = json!({ "refundStatus": "submitted", "refundReference": null });
        assert_eq!(buys(&with(labelled("pl_1"), VOIDED, voided)), Ok(()));
        let last = |history, kind| with(history, kind, json!({}));
        let cannot = "You can't buy a label for this shipment because";
        for (refused, why) in [
            (vec![], None),
            (vec![created()], Some("it isn't packed yet")),
            (
                last(vec![created()], "fulfillment.shipment.packing-started"),
                Some("it isn't packed yet"),
            ),
            (labelled("pl_1"), Some("it already has one")),
            (
                last(packed(), "fulfillment.shipment.cancelled"),
                Some("it's cancelled"),
            ),
            (
                last(labelled("pl_1"), "fulfillment.shipment.dispatched"),
                Some("it already shipped"),
            ),
            (
                last(packed(), "fulfillment.shipment.exception-raised"),
                Some("a problem with it was reported"),
            ),
        ] {
            let why = why.map_or("Shipment not found.".into(), |why| {
                format!("{cannot} {why}.")
            });
            let Err(Halt::Refused(said)) = buys(&refused) else {
                panic!("not refused: {why}");
            };
            assert_eq!(said, why);
        }
        assert!(Shipment::fold(&[fact("fulfillment.shipment.unknown", json!({}))]).is_err());
        assert!(fold(&packed()).sold_by("acc_1"));
        assert!(!fold(&packed()).sold_by("acc_2"));
        assert!(!fold(&[]).sold_by("null"));
    }

    #[test]
    fn a_bought_label_is_attached_as_it_was_bought_and_once() {
        let request = json!({ "addressOverride": null });
        let attach = |history: &[Fact], bought: &Value| fold(history).attach(&request, bought);
        let events = vec![(ATTACHED, attached(Value::Null))];
        let whole = Ok(Some((events, AT.to_owned())));
        assert_eq!(attach(&packed(), &bought()), whole);
        // A label it knows is no news, whatever became of the shipment.
        let own = json!({ "postageProviderLabelId": "pl_1", "trackingIdentifier": "9400" });
        let has = || with(packed(), ATTACHED, own.clone());
        let sent = with(has(), "fulfillment.shipment.dispatched", json!({}));
        for history in [has(), sent] {
            assert_eq!(
                attach(&history, &bought()),
                Ok(Some((vec![], AT.to_owned())))
            );
        }
        // One it does not know and no longer takes is not recorded at all.
        let cancelled = with(packed(), "fulfillment.shipment.cancelled", json!({}));
        for history in [labelled("pl_0"), cancelled] {
            assert_eq!(attach(&history, &bought()), Ok(None));
        }
        for field in [
            "providerLabelId",
            "providerShipmentId",
            "trackingIdentifier",
            "purchasedAt",
        ] {
            let mut lacks = bought();
            lacks[field] = Value::Null;
            assert_eq!(attach(&packed(), &lacks), Err(Halt::Poisoned), "{field}");
        }
        // What the shipment's own command refuses.
        let cents = "Postage amount must be a known non-negative whole number of cents.";
        for (field, value, why) in [
            (
                "postageAmountCents",
                Value::Null,
                "Postage amount must be known before a label can be attached.",
            ),
            ("postageAmountCents", json!(-1), cents),
            ("postageAmountCents", json!(4.5), cents),
            ("carrierName", json!(" "), "Carrier name is required."),
            (
                "postageCurrency",
                Value::Null,
                "Postage currency is required.",
            ),
            (
                "purchasedAt",
                json!("soon"),
                "Label attachment must record a timestamp.",
            ),
        ] {
            let mut wrong = bought();
            wrong[field] = value;
            let refused = Err(Halt::Refused(why));
            assert_eq!(attach(&packed(), &wrong), refused, "{field}");
        }
    }

    #[test]
    fn a_label_is_known_by_its_shipment_its_id_or_its_tracking_number() {
        let label = |shipment, label, tracking| {
            json!({
                "postageProviderShipmentId": shipment, "postageProviderLabelId": label,
                "trackingIdentifier": tracking,
            })
        };
        let sold = |shipment, label, tracking| Sold {
            shipment,
            label,
            tracking: Some(tracking),
        };
        let unnumbered = |shipment, label| Sold {
            shipment,
            label,
            tracking: None,
        };
        let has = with(packed(), ATTACHED, label("shp_1", "pl_1", " 94 00 ab"));
        let first = fold(&has);
        let voided = json!({ "refundStatus": "submitted", "refundReference": null });
        let has = with(has, VOIDED, voided);
        let second = fold(&with(has, ATTACHED, label("shp_2", "pl_2", "9500")));
        for known in [
            sold("shp_1", "pl_9", "9"),
            sold("shp_9", "pl_1", "9"),
            sold("shp_9", "pl_9", "9400\u{a0}AB"),
        ] {
            assert!(first.knows(&known), "{known:?}");
        }
        assert!(!first.knows(&sold("shp_9", "pl_9", "9")));
        // An earlier label is known by its own ID alone.
        assert!(second.knows(&sold("shp_1", "pl_1", "9400AB")));
        assert!(!second.knows(&sold("shp_1", "pl_9", "9400AB")));
        // No number is not the same number.
        let blank = fold(&with(packed(), ATTACHED, label("shp_1", "pl_1", " ")));
        assert!(!blank.knows(&sold("shp_9", "pl_9", " ")));
        assert!(!blank.knows(&unnumbered("shp_9", "pl_9")));
        assert!(!fold(&packed()).knows(&unnumbered("shp_9", "pl_9")));
        assert!(blank.knows(&unnumbered("shp_9", "pl_1")));
        assert!(!fold(&packed()).knows(&sold("shp_1", "pl_1", "9400AB")));

        let bought = bought();
        assert_eq!(Sold::read(&bought), Some(sold("shp_e", "pl_1", "9400")));
        for (field, read) in [
            ("providerShipmentId", None),
            ("providerLabelId", None),
            // One that is given back may have got no number.
            ("trackingIdentifier", Some(unnumbered("shp_e", "pl_1"))),
        ] {
            let mut lacks = bought.clone();
            lacks[field] = Value::Null;
            assert_eq!(Sold::read(&lacks), read, "{field}");
            lacks[field] = json!(9400);
            assert_eq!(Sold::read(&lacks), None, "{field}");
        }
    }

    #[test]
    fn a_purchase_that_bought_nothing_says_why_while_a_label_is_awaited() {
        let provider = ["easypost", "test"];
        let failed = |history: &[Fact], message| {
            fold(history).purchase_failed(provider, "postage_provider_error", message, AT)
        };
        let event = json!({
            "shipmentId": "shp_1", "postageProviderName": "easypost",
            "postageProviderMode": "test", "errorCode": "postage_provider_error",
            "errorMessage": "No such address.", "failedAt": AT,
        });
        let said = Ok((UNBOUGHT, event));
        assert_eq!(failed(&packed(), " No such address. "), said);
        let again = with(packed(), UNBOUGHT, json!({}));
        assert_eq!(failed(&again, "No such address."), said);
        for (history, message, why) in [
            (packed(), " ", "Label error message is required."),
            (
                vec![created()],
                "No.",
                "Shipments must be packed before a label can be purchased.",
            ),
            (
                labelled("pl_1"),
                "No.",
                "Only shipments awaiting a label can record label purchase errors.",
            ),
        ] {
            assert_eq!(failed(&history, message), Err(Halt::Refused(why)));
        }
    }

    #[test]
    fn a_label_bought_with_another_address_says_what_it_replaced() {
        let given = |side: &str| {
            json!({
                "sender": sent("Shop"), "recipient": sent("Friend"),
                "addressOverride": {
                    "changedSide": side, "reason": " moved ", "actor": "usr_1", "timestamp": AT,
                },
            })
        };
        let shipment = fold(&packed());
        for (side, sender, recipient) in [
            ("sender", "Shop", "Buyer"),
            ("recipient", "Seller", "Friend"),
            ("both", "Shop", "Friend"),
        ] {
            let audit = json!({
                "originalSenderSnapshot": place("Seller"),
                "submittedSenderAddress": place(sender),
                "originalRecipientSnapshot": place("Buyer"),
                "submittedRecipientAddress": place(recipient),
                "changedSide": side, "reason": "moved", "actor": "usr_1", "timestamp": AT,
            });
            let events = vec![(ATTACHED, attached(audit))];
            let attached = shipment.attach(&given(side), &bought());
            assert_eq!(attached, Ok(Some((events, AT.to_owned()))), "{side}");
        }
        let mut lacks = given("both");
        lacks["recipient"] = Value::Null;
        assert_eq!(shipment.attach(&lacks, &bought()), Err(Halt::Refused("")));
    }

    const SENT: &str = "Only attached labels can be voided before dispatch.";

    fn voided(status: &str) -> Value {
        json!({ "refundStatus": status, "refundReference": "rf_1", "voidedAt": AT })
    }

    fn given_up(status: &str) -> Value {
        json!({
            "shipmentId": "shp_1", "refundStatus": status, "refundReference": "rf_1",
            "voidedAt": AT,
        })
    }

    fn resolved(label: &str, status: &str) -> Value {
        json!({
            "shipmentId": "shp_1", "postageProviderLabelId": label, "refundStatus": status,
            "refundReference": "rf_1", "resolvedAt": AT,
        })
    }

    #[test]
    fn a_void_is_recorded_as_the_carrier_answered() {
        let request = json!({ "providerLabelId": "pl_1" });
        let void =
            |history: &[Fact], status: &str| fold(history).void(&request, None, &voided(status));
        let label = labelled("pl_1");
        assert_eq!(
            void(&label, "submitted"),
            Ok(vec![(VOIDED, given_up("submitted"))])
        );
        for status in ["refunded", "rejected"] {
            let events = vec![
                (VOIDED, given_up(status)),
                (REFUND, resolved("pl_1", status)),
            ];
            assert_eq!(void(&label, status), Ok(events), "{status}");
        }
        // Asked for before: only how it ended is news.
        let asked = || with(labelled("pl_1"), VOIDED, given_up("submitted"));
        assert_eq!(void(&asked(), "submitted"), Ok(vec![]));
        let ended = vec![(REFUND, resolved("pl_1", "refunded"))];
        assert_eq!(void(&asked(), "refunded"), Ok(ended));
        for undecided in [&packed(), &label, &asked()] {
            assert!(!fold(undecided).refund_decided());
        }
        // The carrier's own message can have said that first.
        for end in ["refunded", "rejected"] {
            let decided = with(asked(), REFUND, resolved("pl_1", end));
            assert!(fold(&decided).refund_decided(), "{end}");
            for status in ["submitted", "refunded", "rejected"] {
                assert_eq!(void(&decided, status), Ok(vec![]), "{end}, {status}");
            }
        }
        // An answer the incumbent does not know is no answer.
        assert_eq!(void(&label, "not_applicable"), Err(Halt::Poisoned));
        // One it knows by another word, its shipment's command does not take.
        let unknown = "Label refund status must be submitted, refunded, or rejected.";
        assert_eq!(
            void(&label, "refund_successful"),
            Err(Halt::Refused(unknown))
        );
        let sent = with(label, "fulfillment.shipment.dispatched", json!({}));
        assert_eq!(void(&sent, "submitted"), Err(Halt::Refused(SENT)));
    }

    #[test]
    fn an_earlier_label_s_void_leaves_the_present_label_alone() {
        let first = with(labelled("pl_1"), VOIDED, given_up("submitted"));
        let label = json!({ "postageProviderLabelId": "pl_2", "trackingIdentifier": "2" });
        let both = with(first, ATTACHED, label);
        let shipment = fold(&both);
        // The operation's own label comes before its request's.
        let request = json!({ "providerLabelId": "pl_2" });
        let void = |status: &str| shipment.void(&request, Some("pl_1"), &voided(status));
        assert_eq!(void("submitted"), Ok(vec![]));
        let ended = vec![(REFUND, resolved("pl_1", "refunded"))];
        assert_eq!(void("refunded"), Ok(ended));
        // The same end again is no news, and another contradicts it.
        let after = fold(&with(both, REFUND, resolved("pl_1", "refunded")));
        let void = |status: &str| after.void(&request, Some("pl_1"), &voided(status));
        assert_eq!(void("refunded"), Ok(vec![]));
        let other = "Shipment label refund already has a different terminal status.";
        assert_eq!(void("rejected"), Err(Halt::Refused(other)));
    }

    #[test]
    fn a_void_is_asked_for_only_while_the_label_can_be_given_up() {
        let request = json!({ "providerLabelId": "pl_1" });
        let voids = |history: &[Fact], request: &Value, label: Option<&str>| {
            fold(history).takes(Kind::Void, request, label)
        };
        let label = labelled("pl_1");
        assert_eq!(voids(&label, &request, None), Ok(()));
        assert_eq!(voids(&label, &json!({}), Some("pl_1")), Ok(()));
        let foreign = Err(Halt::Refused(
            "Postage provider label identity was not attached to this shipment.",
        ));
        assert_eq!(voids(&label, &request, Some("pl_2")), foreign);
        assert_eq!(voids(&packed(), &request, None), foreign);
        let sent = with(
            labelled("pl_1"),
            "fulfillment.shipment.dispatched",
            json!({}),
        );
        assert_eq!(voids(&sent, &request, None), Err(Halt::Refused(SENT)));
        // A request that names no label contradicts what the incumbent writes.
        assert_eq!(voids(&label, &json!({}), None), Err(Halt::Poisoned));
        assert_eq!(voids(&label, &json!({}), Some(" ")), Err(Halt::Poisoned));
        let unread = Err(Halt::Refused("Postage operation request is invalid."));
        assert_eq!(voids(&label, &Value::Null, None), unread);
        assert_eq!(Kind::named("purchase-usps-label"), Some(Kind::Purchase));
        assert_eq!(Kind::named("void-label"), Some(Kind::Void));
        assert_eq!(Kind::named("orphan-label-void"), Some(Kind::Unused));
        assert_eq!(Kind::named("purchase-return-label"), None);
        assert_eq!(
            fold(&packed()).takes(Kind::Unused, &json!({}), None),
            Ok(())
        );
    }
}

mod purchases {
    use super::*;
    use crate::purchase::*;
    use chase_sets_settlement_fulfillment_source_runner::wallet::Wallet;

    fn package(record: &str) -> Value {
        json!({
            "recordId": record, "externalOrderReference": format!("A-{record}"), "version": 3,
            "tenantId": "tnt_1", "mailpiece": "letter", "amountCents": 74, "currency": "usd",
        })
    }

    fn part(kind: &str, payload: Value) -> (String, Value) {
        (kind.to_owned(), payload)
    }

    #[test]
    fn a_confirmation_is_read_whole_in_every_form_it_was_recorded_in() {
        let mut combined = package("r1");
        combined["others"] =
            json!([{ "recordId": "r9", "externalOrderReference": "A-r9", "version": 1 }]);
        let mut older = package("r2");
        older["mailpiece"] = "parcel".into();
        older["orders"] = json!([
            { "recordId": "r2", "externalOrderReference": "B-1", "version": 1 },
            { "recordId": "r8", "externalOrderReference": "B-2", "version": 1 },
        ]);
        let mut bare = package("r3");
        bare["orders"] = json!([]);
        let head = json!({ "batch": "b1", "packages": [combined, older, bare] });
        let events = [part(CONFIRMED, head.clone())];
        let (0, whole) = Confirmation::read(&events).unwrap() else {
            panic!("another event confirms it");
        };
        assert_eq!((whole.batch.as_str(), whole.is_another), ("b1", false));
        let orders: Vec<_> = whole
            .packages
            .iter()
            .map(|own| own.orders.join(","))
            .collect();
        assert_eq!(orders, ["A-r1,A-r9", "B-1,B-2", "A-r3"]);
        let first = &whole.packages[0];
        assert_eq!((first.cents, first.is_parcel), (74, false));
        assert!(whole.packages[1].is_parcel);

        let mut another = head.clone();
        another["another"] = json!({ "reason": "second-box" });
        let events = [part("other", json!({})), part(ANOTHER, another)];
        let (at, whole) = Confirmation::read(&events).unwrap();
        assert_eq!((at, whole.is_another), (1, true));

        // Its parts count by their numbers, whatever their order, and only its own.
        let more = |at: i64, batch: &str| {
            let packages = json!([package(&format!("p{at}"))]);
            part(
                PART,
                json!({ "batch": batch, "part": at, "packages": packages }),
            )
        };
        let mut start = head.clone();
        start["parts"] = 3.into();
        let parts = |rest: Vec<(String, Value)>| {
            let mut events = vec![part(IN_PARTS, start.clone())];
            events.extend(rest);
            Confirmation::read(&events).map(|(_, whole)| {
                let records = whole.packages.iter().map(|own| own.record.clone());
                records.collect::<Vec<_>>().join(",")
            })
        };
        assert_eq!(
            parts(vec![more(2, "b1"), more(7, "b2"), more(1, "b1")]),
            Ok("r1,r2,r3,p1,p2".into())
        );
        for damaged in [
            vec![more(1, "b1")],
            vec![more(1, "b1"), more(1, "b1")],
            vec![more(1, "b1"), more(3, "b1")],
            vec![more(1, "b1"), more(2, "b1"), more(3, "b1")],
        ] {
            assert_eq!(parts(damaged), Err(Unread::Incomplete));
        }
        let mut alone = start.clone();
        for kind in [CONFIRMED, ANOTHER] {
            let events = [part(kind, alone.clone()), more(1, "b1"), more(2, "b1")];
            assert_eq!(Confirmation::read(&events), Err(Unread::Incomplete));
        }
        alone.as_object_mut().unwrap().remove("parts");
        let events = [part(IN_PARTS, alone)];
        assert_eq!(Confirmation::read(&events), Err(Unread::Incomplete));

        for field in [
            "recordId",
            "tenantId",
            "externalOrderReference",
            "amountCents",
            "currency",
            "mailpiece",
        ] {
            let mut damaged = package("r1");
            damaged[field] = Value::Null;
            let events = [part(
                CONFIRMED,
                json!({ "batch": "b1", "packages": [damaged] }),
            )];
            assert_eq!(
                Confirmation::read(&events),
                Err(Unread::Unreadable),
                "{field}"
            );
        }
        for nothing in [
            vec![],
            vec![more(1, "b1")],
            vec![part(CONFIRMED, json!({}))],
        ] {
            assert_eq!(Confirmation::read(&nothing), Err(Unread::Unreadable));
        }
    }

    fn own() -> Package {
        Package {
            record: "r1".into(),
            tenant: "tnt_1".into(),
            orders: vec!["A-1".into(), "A-2".into()],
            cents: 450,
            currency: "usd".into(),
            is_parcel: true,
        }
    }

    fn held(id: &str) -> Fact {
        let payload = json!({
            "accountId": "acc_1", "holdId": id, "reason": "shipping-label", "amount": "4.50",
            "currencyCode": "usd", "placedAt": AT, "expiresAt": AT,
        });
        fact(wallet::HOLD_PLACED, payload)
    }

    fn label(of: Value) -> Label {
        let mut whole = json!({
            "providerMode": "production", "postageAmountCents": 463, "postageCurrency": "USD",
            "purchasedAt": AT,
        });
        whole
            .as_object_mut()
            .unwrap()
            .extend(of.as_object().unwrap().clone());
        Label::read(&whole).unwrap()
    }

    /// Each event's kind, with the amount and hold or entry it names.
    fn told(events: Vec<(&str, Value)>) -> Vec<String> {
        let events = events.iter().map(|(kind, data)| {
            let text = |field: &str| data.get(field).and_then(Value::as_str).unwrap_or("-");
            let named = if *kind == wallet::POSTED {
                "ledgerEntryId"
            } else {
                "holdId"
            };
            let kind = kind.rsplit('.').next().unwrap();
            format!(
                "{kind} {} {} {}",
                text(named),
                text("amount"),
                text("reason")
            )
        });
        events.collect()
    }

    #[test]
    fn a_label_is_charged_once_and_a_test_label_or_an_unbought_one_only_ends_its_hold() {
        let package = own();
        let funds = Funds {
            seller: "acc_1",
            operation: "pop_1",
            package: &package,
        };
        let fold = |more: Vec<Fact>| {
            let mut history = vec![opened(), entry("led_other", true, "10.00")];
            history.extend(more);
            Wallet::fold(&history).unwrap()
        };
        let hold = "hold_channel_label_pop_1";
        let settle = |wallet: &Wallet, of: Value| {
            let (events, unheld) = funds
                .settle(wallet, &label(of), AT, &Rule::default())
                .unwrap();
            (told(events), unheld)
        };
        let charged =
            |amount: &str| format!("ledger-entry-posted led_channel_label_pop_1 {amount} -");
        let ended = |id: &str, why: &str| format!("spend-hold-released {id} 4.50 {why}");
        let bought = "channel-label-purchased";
        let open = fold(vec![held(hold)]);
        assert_eq!(
            settle(&open, json!({})),
            (vec![ended(hold, bought), charged("4.63")], false)
        );
        // Without a price of its own it costs what was confirmed.
        assert_eq!(
            settle(
                &open,
                json!({ "postageAmountCents": null, "postageCurrency": null })
            ),
            (vec![ended(hold, bought), charged("4.50")], false)
        );
        // Its hold ran out before, or was placed again under another name.
        assert_eq!(
            settle(&fold(vec![]), json!({})),
            (vec![charged("4.63")], true)
        );
        let again = format!("{hold}_1");
        assert_eq!(
            settle(&fold(vec![held(&again)]), json!({})),
            (vec![ended(&again, bought), charged("4.63")], false)
        );
        let events = funds
            .settle(&open, &label(json!({})), AT, &Rule::default())
            .unwrap()
            .0;
        assert_eq!(
            events[1].1["description"],
            "Shipping label for order A-1, A-2"
        );
        let mut history = vec![held(hold)];
        history.extend(
            events
                .into_iter()
                .map(|(kind, payload)| fact(kind, payload)),
        );
        assert_eq!(settle(&fold(history), json!({})), (vec![], false));

        let failed = "label-purchase-failed";
        assert_eq!(
            settle(&open, json!({ "providerMode": "test" })),
            (vec![ended(hold, failed)], false)
        );
        let release = |wallet: &Wallet| funds.release(wallet, AT).map(told);
        assert_eq!(release(&open), Ok(vec![ended(hold, failed)]));
        for never in [fold(vec![]), Wallet::default()] {
            assert_eq!(release(&never), Ok(vec![]));
        }
        let foreign = label(json!({ "postageCurrency": "cad" }));
        assert_eq!(
            funds.settle(&open, &foreign, AT, &Rule::default()),
            Err(Stop::Poison)
        );
    }

    #[test]
    fn the_whole_price_is_held_once_and_again_only_when_that_hold_ran_out() {
        let package = own();
        let funds = Funds {
            seller: "acc_1",
            operation: "pop_1",
            package: &package,
        };
        let hold = "hold_channel_label_pop_1";
        let day = |of: &str| format!("2026-12-{of}.000Z");
        let holding = |id: &str, until: &str| {
            let payload = json!({
                "accountId": "acc_1", "holdId": id, "amount": "4.50", "currencyCode": "usd",
                "placedAt": day("20T10:00:00"), "expiresAt": until,
            });
            fact(wallet::HOLD_PLACED, payload)
        };
        let ended = |id: &str, why: &str| {
            let payload = json!({
                "accountId": "acc_1", "holdId": id, "amount": "4.50", "reason": why,
                "releasedAt": day("20T11:00:00"),
            });
            fact(wallet::HOLD_RELEASED, payload)
        };
        let fold = |more: Vec<Fact>| {
            let mut history = vec![opened(), entry("led_other", true, "4.50")];
            history.extend(more);
            Wallet::fold(&history).unwrap()
        };
        let at = day("20T12:00:00");
        let reserve = |wallet: &Wallet| {
            let (events, reserved) = funds.reserve(wallet, &at, &Rule::default()).unwrap();
            (told(events), reserved)
        };
        let placed = |id: &str| format!("spend-hold-placed {id} 4.50 -");
        let expired = |id: &str| format!("spend-hold-released {id} 4.50 expired");
        assert_eq!(reserve(&fold(vec![])), (vec![placed(hold)], Reserved::Held));
        let events = funds
            .reserve(&fold(vec![]), &at, &Rule::default())
            .unwrap()
            .0;
        assert_eq!(events[0].1["expiresAt"], day("21T12:00:00"));
        // What it has an hour more is still its own.
        let last = day("20T13:00:00");
        let own_hold = fold(vec![holding(hold, &last)]);
        assert_eq!(reserve(&own_hold), (vec![], Reserved::Held));
        let ending = fold(vec![holding(hold, &day("20T12:59:59"))]);
        let again = format!("{hold}_1");
        assert_eq!(
            reserve(&ending),
            (vec![expired(hold), placed(&again)], Reserved::Held)
        );
        let gone = fold(vec![holding(hold, &last), ended(hold, "expired")]);
        assert_eq!(reserve(&gone), (vec![placed(&again)], Reserved::Held));
        // Its money went back, or it was charged: it is never held again.
        for why in ["label-purchase-failed", "channel-label-purchased"] {
            let over = fold(vec![holding(hold, &last), ended(hold, why)]);
            assert_eq!(reserve(&over), (vec![], Reserved::Unavailable), "{why}");
        }
        let charged = fold(vec![entry("led_channel_label_pop_1", false, "1.00")]);
        assert_eq!(reserve(&charged), (vec![], Reserved::Unavailable));
        // Another purchase holds the money.
        let other = fold(vec![holding("hold_channel_label_pop_2", &last)]);
        assert_eq!(reserve(&other), (vec![], Reserved::Insufficient));
        // A seller without a wallet gets one, and nothing is held in it.
        let (events, reserved) = funds
            .reserve(&Wallet::default(), &at, &Rule::default())
            .unwrap();
        assert_eq!((events.len(), events[0].0), (1, wallet::OPENED));
        assert_eq!(reserved, Reserved::Insufficient);
        // Money added by card buys a label from the moment it stops waiting, and nobody who cannot say when spends it.
        let funded = fact(
            "settlement.wallet.prepaid-funded.v1",
            json!({
                "accountId": "acc_1", "fundingId": "wfp_1", "ledgerEntryId": "led_wallet_funding_wfp_1",
                "requestedAmount": "60.00", "feeAmount": "0.50", "grossAmount": "60.50", "currencyCode": "usd",
                "capturedAt": day("17T12:00:00"),
            }),
        );
        let added = Wallet::fold(&[opened(), funded]).unwrap();
        for (spendable, reserved) in [
            (Some(at.clone()), Reserved::Held),
            (
                Some("2026-12-20T12:00:00.001Z".into()),
                Reserved::Insufficient,
            ),
            (None, Reserved::Insufficient),
        ] {
            let known = spendable.map(|from| ("wfp_1".to_owned(), from));
            let rule = Rule::new(&at, known);
            assert_eq!(funds.reserve(&added, &at, &rule).unwrap().1, reserved);
        }
    }

    #[test]
    fn a_stored_label_is_read_whole_or_not_at_all() {
        assert!(label(json!({ "providerMode": "test" })).is_test);
        for (field, wrong) in [
            ("providerMode", Value::Null),
            ("purchasedAt", Value::Null),
            ("postageAmountCents", json!("4.63")),
            ("postageCurrency", json!(1)),
        ] {
            let mut of = json!({ "providerMode": "production", "purchasedAt": AT });
            of[field] = wrong;
            assert_eq!(Label::read(&of), None, "{field}");
        }
        assert_eq!(Label::read(&Value::Null), None);
    }

    #[test]
    fn a_return_label_keeps_what_finishing_it_needs_and_a_void_names_who_asked() {
        let by = json!({ "tenantId": "tnt_2", "userId": "usr_1" });
        let mut request = json!({
            "recordId": "r1", "externalOrderReference": "A-1", "amountCents": 450,
            "currency": "usd", "requestedBy": by,
        });
        let returned = Package::of_return(&request, "tnt_1").unwrap();
        assert_eq!(
            returned,
            Package {
                orders: vec!["A-1".into()],
                ..own()
            }
        );
        let user = requested_by(&request).unwrap();
        assert_eq!(user, ("tnt_2".into(), "usr_1".into()));
        let void = void_request(Some("b1"), "pop_1", "shp_1", &own(), (&user.0, &user.1));
        let read = Request::read(&void).unwrap();
        assert_eq!((read.purchase.as_str(), read.records.len()), ("pop_1", 1));
        assert_eq!(read.orders, ["A-1", "A-2"]);
        assert!(!read.without_refund);
        for field in [
            "recordId",
            "externalOrderReference",
            "amountCents",
            "currency",
        ] {
            let kept = request[field].take();
            assert_eq!(Package::of_return(&request, "tnt_1"), None, "{field}");
            request[field] = kept;
        }
        request["requestedBy"]["userId"] = "".into();
        assert_eq!(requested_by(&request), None);
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::{
        PROVIDER,
        operation::*,
        postgres::{shipments::*, *},
    };
    use std::time::Duration;

    fn authority() -> String {
        include_str!("../../../read-model/postage-operation-authority.ts").replace("\r\n", "\n")
    }

    fn from<'a>(sql: &'a str, word: &str) -> &'a str {
        &sql[sql.find(word).unwrap()..]
    }

    /// The incumbent's statement writes the database's time, and this job its own.
    fn timed(sql: &str) -> String {
        let own = sql.matches("updated_at = $").count();
        assert_eq!((own, sql.contains("updated_at = now()")), (1, false));
        let at = sql.find("updated_at = $").unwrap();
        let end = at + sql[at..].find('\n').unwrap();
        format!("{}updated_at = now(){}", &sql[..at], &sql[end..])
    }

    /// Each statement keeps the incumbent's conditions, but for the casts that carry a
    /// time as text and the numbers of its parameters.
    #[test]
    fn the_statements_are_the_incumbent_s() {
        let authority = authority();
        let open = from(OPEN_VOIDS, "WHERE");
        assert!(authority.contains(open), "{open}");
        assert!(authority.contains(&timed(RELEASE)));
        let close = CLOSE_PURCHASE.replace("::text::timestamptz", "::timestamptz");
        assert!(authority.contains(&close), "{close}");
        let claim = from(CLAIM, "WHERE").replace("$5::text::timestamptz", "$6");
        let claim = claim
            .replace("claim_token\n", "")
            .replace("RETURNING claim_token", "RETURNING");
        for status in ["reserved", "provider-succeeded", "ambiguous"] {
            let claim = claim.replace("status = $4", &format!("status = '{status}'"));
            assert!(authority.contains(&claim), "{claim}");
        }
        assert_eq!(authority.matches("leaseMs = 60_000,").count(), 3);
        assert_eq!(crate::postgres::CLAIM_SECONDS, 60);
        let moved = from(TRANSITION, "WHERE")
            .replace("$5::text::timestamptz", "$5")
            .replace("$10", "$14");
        assert!(authority.contains(&moved), "{moved}");
    }

    #[test]
    fn the_shipment_statements_are_the_incumbent_s() {
        let authority = authority();
        // The authority both reads ask for, which the incumbent builds from two kinds.
        let bound = from(FIND, "SELECT 1 FROM");
        assert!(STALE.contains(bound), "{bound}");
        let shared = bound.replace("operation.", "${operationAlias}.");
        assert!(authority.contains(&shared), "{shared}");
        for (sql, conditions) in [
            (
                STALE,
                &[
                    "WHERE (operation.status IN ('reserved', 'invoking', 'provider-succeeded')",
                    "OR (operation.status = 'ambiguous'
             AND operation.operation_kind IN ('purchase-usps-label', 'void-label', 'orphan-label-void')",
                    "AND operation.subject_kind = 'shipment'",
                    "operation.updated_at ASC, operation.operation_id ASC",
                ][..],
            ),
            (
                FIND,
                &[
                    "WHERE operation.operation_id = $1",
                    "AND operation.tenant_id = $2",
                ],
            ),
        ] {
            for condition in conditions {
                assert!(sql.contains(condition), "{condition}");
                assert!(authority.contains(condition), "{condition}");
            }
        }
        assert!(authority.contains("AND operation.updated_at <= $1::timestamptz"));
        for own in [&timed(EXPIRE), QUARANTINE] {
            assert!(authority.contains(own), "{own}");
        }
        // The names in between are worked out in the statement, and compared by the
        // parity test.
        let void = VOID_UNUSED
            .replace("$5::text::timestamptz", "$5")
            .replace("status = $10", "status = $15")
            .replace("closed_reason = $11", "closed_reason = $16");
        let (closed, rest) = void.split_once(", digested AS (").unwrap();
        assert!(authority.contains(closed), "{closed}");
        let columns = from(rest, "INSERT INTO").split("SELECT").next().unwrap();
        assert!(authority.contains(columns), "{columns}");
        for text in [
            "'orphan-label-void', subject_kind, subject_id, tenant_id, seller_account_id,",
            "'reserved', 0, false, $5, $5",
            "ON CONFLICT DO NOTHING",
        ] {
            assert!(rest.contains(text), "{text}");
            assert!(authority.contains(text), "{text}");
        }
        for text in [
            "`unused-label-void/v1\\n${claim.provider_name}\\n${claim.provider_mode}\\n${request.providerShipmentId}`",
            "`cs_ful_${createHash(\"sha256\").update(`postage-provider/v1\\n${keyDigest}`).digest(\"base64url\")}`",
            "`postage-operation/v1:${claim.tenant_id}:${claim.seller_account_id}:${keyDigest}`",
            "`void:${request.providerShipmentId}`",
            "input.from ?? \"provider-succeeded\",",
            &format!("input.closedReason ?? \"{NOT_NEEDED}\","),
        ] {
            assert!(authority.contains(text), "{text}");
        }
        let moved = MOVE
            .replace("$5::text::timestamptz", "$5")
            .replace("$13::text::timestamptz", "$13")
            .replace("$11::text::jsonb", "$11::jsonb");
        assert!(authority.contains(&moved), "{moved}");
    }

    #[test]
    fn the_shipment_job_s_words_and_schedule_are_the_incumbent_s() {
        let runtime = include_str!("../../runtime.ts").replace("\r\n", "\n");
        for text in [
            format!("performedByUserId: \"{ACTOR}\" as never,"),
            format!("closedReason: \"{UNKNOWN}\","),
            format!("reasonCode: \"{MISMATCH}\","),
            format!("const postageAccountChanged = \"{ACCOUNT_CHANGED}\";"),
            format!("return closeUnasked(\"{IN_USE}\");"),
            format!("closedReason: refused ? \"{REJECTED}\" : null,"),
            "providerResult: { refundStatus: refund.status, refundReference: refund.refundReference, voidedAt },".into(),
            "const replacedAccountWaitMs = 48 * 60 * 60 * 1000;".into(),
            format!("return \"{NOT_TAKEN}\";"),
            format!("const paymentDisputed = \"{PAYMENT_DISPUTED}\";"),
            "const heldByDispute =\n      operation.operation_kind === \"purchase-usps-label\" &&\n      state.orderId !== null &&\n      (await readOrderPaymentHold(deps.db, state.orderId)) !== null;\n    const refusal = staleReservationRefusal(operation, state) ?? (heldByDispute ? paymentDisputed : null);".into(),
            format!("const refusedBeforeBuying = \"{BEFORE_BUYING}\";"),
            format!("const providerNotPurchased = \"{NOT_PURCHASED}\";"),
            format!("errorCode: \"{NOT_PURCHASED_CODE}\","),
            format!("message: \"{NOT_PURCHASED_WORDS}\","),
            "const unknownPurchaseWaitMs = 30 * 60 * 1000;".into(),
            "errorCode: unbought.name, message: unbought.message },".into(),
            format!("const labelUninsured = \"{UNINSURED}\";"),
            "closedReason: labelUninsured,".into(),
            format!("errorCode: \"{UNINSURED_CODE}\","),
            format!("const labelUninsuredMessage =\n  \"{UNINSURED_WORDS}\";"),
            "errorMessage: labelUninsuredMessage,".into(),
            "? settleUnknownVoid : settleUnknownPurchase;".into(),
            "const recorded = state.labelStatus === \"voided\" || state.labelStatus === \"void-rejected\";".into(),
            "recorded && !accountChanged ? null : staleReservationRefusal(claim, state);".into(),
            "closedReason: refusal ?? postageAccountChanged,".into(),
        ] {
            assert!(runtime.contains(&text), "{text}");
        }
        // Either void of another account waits as long.
        let waits = "accountChanged && Date.now() - new Date(operation.updated_at).getTime() < replacedAccountWaitMs";
        assert_eq!(runtime.matches(waits).count(), 2);
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts")
            .replace("\r\n", "\n");
        let schedule = PostageOperations::SCHEDULE;
        assert!(schedule.valid());
        let declared = format!("\"{}\",\n        5 * 60 * 1000,", schedule.name);
        assert!(worker.contains(&declared), "{declared}");
        assert!(worker.contains("const staleBefore = new Date(Date.now() - 5 * 60 * 1000)"));
        assert!(STALE.contains("now() - interval '5 minutes'"));
        assert!(FIND.contains("operation.updated_at <= now() - interval '30 minutes'"));
        assert!(FIND.contains("operation.updated_at <= now() - interval '48 hours'"));
        // An attempt to store the answer to the last purchase ends before the pass, the
        // host's limit and the claim do, when the carrier and each round trip on the way
        // take their longest. Network time comes on top of a round trip's.
        let statement = Duration::from_secs(schedule.statement_seconds.get().into());
        // MOVE is prepared, run and committed before the carrier is asked.
        let answered = shipments::ASKING + statement * 3 + chase_sets_easypost::PURCHASE_LIMIT;
        assert_eq!(answered, Duration::from_secs(56));
        // A transaction begins, and MOVE is prepared, run and committed, after.
        assert_eq!(shipments::STORING, statement * 4);
        let stored = answered + shipments::STORING;
        assert!(stored < schedule.pass_timeout);
        assert!(shipments::STARTING < shipments::ASKING);
        // The last look for a label ends in time as well, even when an operation and its
        // shipment are read before it with nine statements that take their longest.
        let looked = shipments::LOOKING
            + chase_sets_easypost::LIMIT * chase_sets_easypost::PURCHASED_REQUESTS;
        assert!(looked + statement * 9 < schedule.pass_timeout);
        // What it found is stored when the database was quick, with as long to store it
        // and record it as two answers may take.
        assert!(looked < shipments::LOOKED);
        assert!(shipments::LOOKED + shipments::STORING * 2 < schedule.pass_timeout);
        // The last label to be taken back is asked for and recorded in time when the
        // database is quick. A pass cut off before that is safe to repeat.
        let refunded =
            shipments::LOOKING + chase_sets_easypost::LIMIT * chase_sets_easypost::REFUND_REQUESTS;
        assert!(refunded + shipments::STORING < schedule.pass_timeout);
        // The host's own limit counts from before the pass opens its two sessions, for
        // each of which connecting alone may take five seconds.
        let connecting = Duration::from_secs(5) * 2;
        assert!(schedule.pass_timeout + connecting <= Duration::from_secs(75));
        let claimed = Duration::from_secs(shipments::CLAIM_SECONDS.unsigned_abs().into());
        assert!(schedule.pass_timeout < claimed);
    }

    #[test]
    fn the_purchase_statements_are_the_incumbent_s() {
        use crate::{operation::VOID_LABEL, postgres::purchases::*};
        let authority = authority();
        let returns = include_str!("../../../../channel-fulfillment/read-model/return-labels.ts")
            .replace("\r\n", "\n");
        for (sql, text) in [(OPEN, &authority), (OPEN_RETURNS, &returns)] {
            assert!(text.contains(from(sql, "WHERE")), "{sql}");
        }
        let columns = from(VOID_LABEL, "INSERT INTO")
            .split("SELECT")
            .next()
            .unwrap();
        assert!(authority.contains(columns), "{columns}");
        // The authority over the order that the incumbent asks for in the same statement.
        let bound = from(VOID_LABEL, "SELECT 1 FROM fulfillment_channel")
            .split(')')
            .next()
            .unwrap();
        for condition in bound.split("AND ").skip(1) {
            let condition = condition.trim().replace("named.", "${operationAlias}.");
            assert!(authority.contains(&condition), "{condition}");
        }
        for text in [
            "`channel-postage-void/v1\\n${purchaseOperationId}`",
            "`void:${purchaseOperationId}`",
            "`postage-operation/v1:${input.tenantId}:${input.sellerAccountId}:${input.keyDigest}`",
            "'reserved',0,false,$15,$15",
            "requestHash: keyDigest,",
            "operationKind: \"void-label\",",
        ] {
            assert!(authority.contains(text), "{text}");
        }
    }

    #[test]
    fn the_purchase_job_s_words_and_schedule_are_the_incumbent_s() {
        use crate::{postgres::purchases::*, purchase::*};
        let read = |text: &str| text.replace("\r\n", "\n");
        let postage = read(include_str!(
            "../../../../channel-fulfillment/api/postage.ts"
        ));
        for problem in [
            UNREADABLE,
            NO_LABEL,
            NOT_ASKABLE,
            UNKNOWN,
            UNDECIDED,
            UNHELD,
            UNFINISHED,
            GONE,
        ] {
            assert!(
                postage.contains(&format!("    | \"{problem}\"\n")),
                "{problem}"
            );
        }
        for (name, value) in [
            ("batchPrefix", CONFIRMATIONS),
            ("confirmedType", CONFIRMED),
            ("confirmedInPartsType", IN_PARTS),
            ("confirmedPartType", PART),
            ("confirmedAnotherType", ANOTHER),
            ("refundedBeforeCharge", REFUNDED),
            ("soldUninsured", UNINSURED),
        ] {
            let declared = format!("const {name} = \"{value}\";");
            assert!(postage.contains(&declared), "{declared}");
        }
        for text in [
            "const purchaseSweepLimit = 50;",
            "const quoteFreshMs = 15 * 60_000;",
            "const unknownPurchaseReportMs = 24 * 60 * 60_000;",
            &format!("(confirmed.expired ? \"{EXPIRED}\" : null)"),
        ] {
            assert!(postage.contains(text), "{text}");
        }
        let named = include_str!("../../../../channel-fulfillment/domain/postage.ts");
        assert!(named.contains("update(`channel-postage-package/v1\\n${batch}\\n${recordId}`)"));
        // What this job decides, in the incumbent's order. A change is read before its hash
        // is moved.
        let between = |from: &str, to: &str| {
            let rest = &postage[postage.find(from).unwrap()..];
            fnv(&rest[..rest.find(to).unwrap()])
        };
        let pinned = [
            between("function normalizedBatch(", "/** A combined order's fence"),
            between(
                "function joinedConfirmation(",
                "/** How many unfinished batches",
            ),
            between(
                "  async function finalize(",
                "  async function finishBought(",
            ),
            between(
                "  async function recordBought(",
                "  /**\n   * The package's label as",
            ),
            between(
                "  async function closeUnbought(",
                "  /**\n   * Closes a purchase that is recorded",
            ),
            between(
                "  async function labelOn(",
                "  /**\n   * Settles a purchase of unknown",
            ),
            between(
                "  async function settleFound(",
                "  /**\n   * Settles a purchase whose outcome",
            ),
            between(
                "  async function confirmedPurchase(",
                "  type PurchaseFollowUp",
            ),
            between(
                "  function closing(",
                "  /**\n   * Takes one purchase no request",
            ),
            between(
                "  async function followPurchase(",
                "  async function progress(",
            ),
            between(
                "    async settlePurchases() {",
                "    /**\n     * A confirmed batch's slips",
            ),
        ];
        assert_eq!(
            pinned,
            [
                0xa178_1991_e9a1_11ae,
                0xfaab_8819_1ee9_a534,
                0xcedb_8d04_2a1e_6016,
                0xc54f_3b84_b94f_8c74,
                0x26b2_b235_c692_e027,
                0xd655_01bf_8d35_08d6,
                0x7727_4c3f_9fad_0e15,
                0xecb1_a856_d2c7_eff0,
                0x7242_9e4e_8e47_fd5a,
                0x26ad_6bc1_582a_e151,
                0x1d25_63d7_dd2d_8d67,
            ],
            "{pinned:#x?}"
        );
        let returned = read(include_str!(
            "../../../../channel-fulfillment/api/return-label.ts"
        ));
        let (_, rest) = returned
            .split_once("export function returnLabelPackage(")
            .unwrap();
        let (own, _) = rest.split_once("/**\n * Return labels for").unwrap();
        assert_eq!(fnv(own), 0x87a4_0f81_7886_52db);
        let funding = include_str!(
            "../../../../../../settlement/features/wallets/api/channel-label-funding.ts"
        );
        assert_eq!(fnv(&read(funding)), 0x5d59_a35e_7753_c444);
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        let schedule = LabelPurchases::SCHEDULE;
        assert!(schedule.valid());
        assert!(worker.contains(&format!("const type = \"{}\";", schedule.name)));
        assert!(worker.contains("createScheduledJobRunner(type, 5 * 60 * 1000,"));
        // A purchase is asked about once, and a label given back is asked about only while
        // another purchase could still start.
        let limit = chase_sets_easypost::LIMIT;
        let refund = limit * chase_sets_easypost::REFUND_REQUESTS;
        assert!(crate::postgres::purchases::STARTING + limit.max(refund) < schedule.pass_timeout);
    }

    fn fnv(text: &str) -> u64 {
        text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        })
    }

    #[test]
    fn the_two_kinds_take_turns() {
        use crate::postgres::purchases::alternately;
        assert_eq!(
            alternately(vec![1, 3, 5, 6], vec![2, 4]),
            [1, 2, 3, 4, 5, 6]
        );
        assert_eq!(alternately(vec![], vec![1, 2]), [1, 2]);
    }

    #[test]
    fn a_purchase_that_asks_the_carrier_waits_for_the_others() {
        use crate::postgres::purchases::{asks, carrier_last};
        let open = vec!["ambiguous", "reserved", "invoking", "provider-succeeded"];
        assert_eq!(
            carrier_last(open, |status| asks(status)),
            ["reserved", "provider-succeeded", "ambiguous", "invoking"]
        );
    }

    #[test]
    fn the_words_and_limits_are_the_incumbent_s() {
        let postage = include_str!("../../../../channel-fulfillment/api/postage.ts");
        assert!(postage.contains(&format!("closedReason: \"{REJECTED}\",")));
        assert!(postage.contains("const voidSweepLimit = 100;"));
        let gives_up = "if (claim.status === \"reserved\" && givesUpRefusedLabel(claim.provider_mode, request)) {";
        assert!(postage.contains(gives_up));
        let agreed = "return providerMode !== \"production\" || request.withoutRefund === true;";
        assert!(authority().contains(agreed));
        let wallets = include_str!("../../../../../../settlement/features/wallets/api/runtime.ts");
        assert!(wallets.contains(&format!("WALLET_MAX_COMMIT_ATTEMPTS = {WALLET_TRIES};")));
        let easypost =
            include_str!("../../../../../../../infrastructure/easypost-postage/index.ts");
        assert!(easypost.contains(&format!("providerName: \"{PROVIDER}\",")));
    }

    #[test]
    fn the_schedule_is_the_incumbent_s_and_leaves_time_to_record_the_last_refund() {
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts")
            .replace("\r\n", "\n");
        let schedule = LabelVoids::SCHEDULE;
        assert!(schedule.valid());
        let declared = format!("\"{}\",\n        5 * 60 * 1000,", schedule.name);
        assert!(worker.contains(&declared), "{declared}");
        let longest = crate::postgres::STARTING
            + chase_sets_easypost::LIMIT * chase_sets_easypost::REFUND_REQUESTS;
        assert!(longest < schedule.pass_timeout);
        assert_eq!(crate::postgres::STARTING, Duration::from_secs(10));
    }

    #[test]
    fn a_void_nobody_can_tell_the_end_of_stores_what_is_known_of_it() {
        use chase_sets_easypost::{Error, Unclear};
        use serde_json::{Value, json};
        let stored = |error, status, code: Option<&str>| {
            let code = code.map(str::to_owned);
            let unanswered = crate::carrier::Unanswered::from(Unclear {
                error,
                status,
                code,
            });
            (unanswered.code, unanswered.result["failure"].clone())
        };
        let failure = |error: &str, status: Value, code: Value| json!({ "error": error, "httpStatus": status, "providerCode": code });
        let provider = "postage_provider_error";
        assert_eq!(
            stored(Error::Refused(503), Some(503), Some("DOWN")),
            (
                "carrier-refused-503".into(),
                failure(provider, json!(503), json!("DOWN"))
            )
        );
        assert_eq!(
            stored(Error::Unreadable, Some(200), None),
            (
                "carrier-unreadable".into(),
                failure(provider, json!(200), Value::Null)
            )
        );
        let none = "carrier-unreachable";
        assert_eq!(
            stored(Error::Unreachable, None, None),
            (none.into(), failure(none, Value::Null, Value::Null))
        );
    }
}
