//! A held refund of 6.00 of the first lot of 10.00, and refunds that somebody made at the processor.
use super::*;
use crate::{
    tests::fold,
    wallet::prepaid::{
        REFUND_COMMITTED, REFUND_RELEASED, REFUND_RESERVED,
        tests::{Stream, at, clawed, lost, placed, posted, refund},
    },
};

const HELD: Refund<'static> = Refund {
    funding: "wfp_1",
    refund: "wfr_1",
    cents: 600,
};
/// What `node:crypto` makes of `["wfr_1","re_9"]`.
const OUTSIDE: &str = "outside_f162c05ba03f86633138f846357ab349";

fn taken(reference: &str, cents: i64) -> Taken {
    Taken {
        reference: reference.into(),
        cents,
    }
}

fn asked<'a>(refunds: &'a [Taken], reviewed: &'a [String]) -> Settlement<'a> {
    Settlement {
        held: HELD,
        reservation: "prr_wfp_1_wfr_1",
        evidence: Evidence::CreateRejected {
            request: "req_1",
            code: "charge_already_refunded",
            absence: "list_1",
        },
        refunds,
        reviewed,
    }
}

fn plan(stream: &Stream, asked: &Settlement<'_>) -> Result<Plan, Stop> {
    let wallet = fold(&stream.0).unwrap();
    wallet.plan_outside(asked, Some(&at(8)))
}

fn held() -> Stream {
    Stream::new().and([refund(REFUND_RESERVED, "wfp_1", "6.00")])
}

fn refused(why: Refused) -> Result<Plan, Stop> {
    Ok(Plan::Refused(why))
}

#[test]
fn they_come_off_the_lot_and_the_held_refund_ends_in_one_commit() {
    let refunds = [taken(" re_9 ", 700)];
    let asked = asked(&refunds, &[]);
    let id = format!("prr_wfp_1_{OUTSIDE}");
    let own = json!({ "accountId": "acc_seller", "reservationId": id, "fundingId": "wfp_1", "refundId": OUTSIDE });
    let of = |more: Value| {
        let mut data = own.clone();
        data.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        data
    };
    let events = [
        (
            REFUND_RELEASED,
            json!({
                "accountId": "acc_seller", "reservationId": "prr_wfp_1_wfr_1", "fundingId": "wfp_1",
                "refundId": "wfr_1", "amount": "6.00", "releasedAt": at(8), "evidence": "create-rejected",
                "providerRequestId": "req_1", "rejectionCode": "charge_already_refunded", "absenceEvidenceId": "list_1",
            }),
        ),
        (
            REFUND_RESERVED,
            of(json!({ "amount": "7.00", "currencyCode": "usd", "reservedAt": at(8) })),
        ),
        (
            REFUND_COMMITTED,
            of(json!({
                "ledgerEntryId": format!("led_wallet_funding_refund_wfp_1_{OUTSIDE}"), "amount": "7.00",
                "currencyCode": "usd", "factId": "payments.wallet-funding-outside-refund:wfp_1:re_9",
                "committedAt": at(8), "processorRefundReference": "re_9",
            })),
        ),
    ];
    let settle = |wallet: &Wallet| wallet.settle_outside(&asked, Some(&at(8)));
    let stream = held().decides(settle, &events).decides(settle, &[]);
    stream.stands(
        [5_000, 0, 5_000, 0],
        &[("wfp_1", 300, 0), ("wfp_2", 2_000, 0)],
    );
    let settled = Ok(Plan::Settled(vec![taken("re_9", 700)]));
    assert_eq!(plan(&stream, &asked), settled);
    // Whoever asks with others is told of the ones that came off.
    let others = [taken("re_8", 100)];
    assert_eq!(plan(&stream, &super::tests::asked(&others, &[])), settled);
}

#[test]
fn nothing_changes_where_one_of_them_does_not_fit() {
    use Refusal::{IdentityConflict, InsufficientUnspent, Unavailable};
    let one = [taken("re_9", 700)];
    let more = [taken("re_9", 700), taken("re_8", 301)];
    let money = |why| refused(Refused::Money(why));
    assert_eq!(
        plan(&held(), &asked(&more, &[])),
        money(InsufficientUnspent)
    );
    let is_all = [taken("re_9", 700), taken("re_8", 300)];
    assert!(
        matches!(plan(&held(), &asked(&is_all, &[])), Ok(Plan::Apply(events)) if events.len() == 5)
    );
    assert_eq!(
        plan(&Stream::new(), &asked(&one, &[])),
        money(IdentityConflict)
    );
    let released = held().and([refund(REFUND_RELEASED, "wfp_1", "6.00")]);
    assert_eq!(
        plan(&released, &asked(&one, &[])),
        refused(Refused::NotHeld)
    );
    let other = Settlement {
        held: Refund { cents: 601, ..HELD },
        ..asked(&one, &[])
    };
    assert_eq!(plan(&held(), &other), money(IdentityConflict));
    // The held refund ended with another one, and this one was that.
    let mut paid = refund(REFUND_COMMITTED, "wfp_1", "1.00");
    let of = json!({ "reservationId": "prr_wfp_1_wfr_2", "refundId": "wfr_2", "processorRefundReference": "re_9" });
    let mut reserved = refund(REFUND_RESERVED, "wfp_1", "1.00");
    for (_, data) in [&mut paid, &mut reserved] {
        data.as_object_mut()
            .unwrap()
            .extend(of.as_object().unwrap().clone());
    }
    let used = held().and([reserved, paid]);
    assert_eq!(plan(&used, &asked(&one, &[])), money(IdentityConflict));
    // A purchase holds what they need.
    let spending = held().and([placed("hold_1", "4.00", &[("wfp_1", "4.00")])]);
    assert_eq!(
        plan(&spending, &asked(&one, &[])),
        money(InsufficientUnspent)
    );
    // A lost dispute waits for the held refund, and is not taken back by a request that is refused.
    let lost = lost("10.00", "0.00");
    let disputed = held().and([lost.clone()]);
    assert_eq!(plan(&disputed, &asked(&one, &[])), money(Unavailable));
    let settle = |wallet: &Wallet| wallet.settle_outside(&asked(&one, &[]), Some(&at(8)));
    let _ = disputed.decides(settle, &[]);
    let applied = Stream::new().and([
        lost.clone(),
        clawed(&lost, &[("wfp_1", "10.00")], "0.00", 8),
    ]);
    assert_eq!(plan(&applied, &asked(&one, &[])), money(IdentityConflict));
}

#[test]
fn a_debit_by_hand_since_the_money_came_is_looked_at_first() {
    let one = [taken("re_9", 700)];
    let by_hand = |entry: &str, minute: u8, more: Value| {
        let mut said = json!({ "kind": "adjustment" });
        said.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        posted(entry, "debit", "1.00", minute, said)
    };
    let stream = held().and([
        by_hand("led_before", 0, json!({})),
        by_hand("led_same", 1, json!({})),
        by_hand("led_order", 4, json!({ "orderId": "ord_1" })),
        by_hand("led_payment", 4, json!({ "paymentId": "pay_1" })),
        by_hand("led_later", 4, json!({})),
    ]);
    let wallet = fold(&stream.0).unwrap();
    let debits = wallet.debits_since("wfp_1").unwrap();
    let entries: Vec<_> = debits.iter().map(|debit| &*debit.entry).collect();
    assert_eq!(entries, ["led_same", "led_later"]);
    assert_eq!((&*debits[1].amount, &debits[1].at), ("1.00", &at(4)));
    assert_eq!(wallet.debits_since("wfp_9"), Ok(Vec::new()));
    let reviewed = ["led_same".to_owned(), "led_later".to_owned()];
    assert_eq!(plan(&stream, &asked(&one, &[])), refused(Refused::Review));
    assert_eq!(
        plan(&stream, &asked(&one, &reviewed[..1])),
        refused(Refused::Review)
    );
    assert!(matches!(
        plan(&stream, &asked(&one, &reviewed)),
        Ok(Plan::Apply(_))
    ));
}

#[test]
fn what_names_no_refund_or_one_twice_is_refused() {
    for wrong in [
        &[][..],
        &[taken(" ", 700)],
        &[taken("re_9", 0)],
        &[taken("re_9", 100), taken(" re_9", 100)],
    ] {
        assert_eq!(plan(&held(), &asked(wrong, &[])), Err(Stop::Poison));
    }
}
