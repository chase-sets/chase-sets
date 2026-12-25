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

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::{PROVIDER, postgres::*};

    fn authority() -> String {
        include_str!("../../../read-model/postage-operation-authority.ts").replace("\r\n", "\n")
    }

    fn from<'a>(sql: &'a str, word: &str) -> &'a str {
        &sql[sql.find(word).unwrap()..]
    }

    /// Each statement keeps the incumbent's conditions, but for the casts that carry a
    /// time as text and the numbers of its parameters.
    #[test]
    fn the_statements_are_the_incumbent_s() {
        let authority = authority();
        let open = from(OPEN_VOIDS, "WHERE");
        assert!(authority.contains(open), "{open}");
        assert!(authority.contains(RELEASE));
        let close = CLOSE_PURCHASE.replace("::text::timestamptz", "::timestamptz");
        assert!(authority.contains(&close), "{close}");
        let claim = from(CLAIM, "WHERE").replace("$5::text::timestamptz", "$6");
        let claim = claim
            .replace("claim_token\n", "")
            .replace("RETURNING claim_token", "RETURNING");
        for status in ["reserved", "provider-succeeded"] {
            let claim = claim.replace("status = $4", &format!("status = '{status}'"));
            assert!(authority.contains(&claim), "{claim}");
        }
        assert_eq!(authority.matches("leaseMs = 60_000,").count(), 3);
        assert!(CLAIM.contains("interval '60 seconds'"));
        let moved = from(TRANSITION, "WHERE")
            .replace("$5::text::timestamptz", "$5")
            .replace("$10", "$14");
        assert!(authority.contains(&moved), "{moved}");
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
        let longest = STARTING + chase_sets_easypost::LIMIT * chase_sets_easypost::REFUND_REQUESTS;
        assert!(longest < schedule.pass_timeout);
    }
}
