//! Streams that Settlement's own commands wrote, each cut where this port takes
//! over: what it decides has to be the rest of the stream.
use super::*;
use crate::{
    PURCHASE,
    tests::{fold, with},
    wallet::{
        AVAILABLE, Capture, Charge, ENTERED, HOLD_PLACED, HOLD_RELEASED, OPENED, POSTED, Proceeds,
    },
};

pub fn at(minute: u8) -> Value {
    format!("2026-12-01T00:0{minute}:00.000Z").into()
}

fn parts(portions: &[(&str, &str)]) -> Value {
    let part = |(funding, amount): &(&str, &str)| json!({ "fundingId": funding, "amount": amount });
    portions.iter().map(part).collect()
}

pub fn opened() -> Event {
    let data = json!({ "accountId": "acc_seller", "currencyCode": "usd", "openedAt": at(0) });
    (OPENED, data)
}

pub fn funded(funding: &str, requested: &str, minute: u8) -> Event {
    let data = json!({
        "accountId": "acc_seller", "fundingId": funding, "requestedAmount": requested,
        "feeAmount": "0.89", "currencyCode": "usd", "capturedAt": at(minute),
    });
    (FUNDED, data)
}

/// An entry of available funds, and what it says besides.
pub fn posted(entry: &str, direction: &str, amount: &str, minute: u8, extra: Value) -> Event {
    let data = json!({
        "accountId": "acc_seller", "ledgerEntryId": entry, "kind": PURCHASE,
        "direction": direction, "amount": amount, "currencyCode": "usd",
        "fundsStatus": "available", "orderId": null, "paymentId": null, "payoutId": null,
        "description": null, "postedAt": at(minute),
    });
    (POSTED, with(data, extra))
}

pub fn earned(amount: &str) -> Event {
    posted("led_earned", "credit", amount, 2, json!({ "kind": "sale" }))
}

fn hold(id: &str, amount: &str) -> Value {
    json!({ "accountId": "acc_seller", "holdId": id, "paymentId": "pay_1", "amount": amount })
}

pub fn placed(id: &str, amount: &str, portions: &[(&str, &str)]) -> Event {
    let said = json!({ "placedAt": at(3), "expiresAt": null, "prepaidPortions": parts(portions) });
    (HOLD_PLACED, with(hold(id, amount), said))
}

fn released(id: &str, amount: &str) -> Event {
    let said = json!({ "reason": "payment-captured", "releasedAt": at(5) });
    (HOLD_RELEASED, with(hold(id, amount), said))
}

/// A refund to the card: what sets its money aside, and how it ended.
pub fn refund(kind: &'static str, funding: &str, amount: &str) -> Event {
    let data = json!({
        "accountId": "acc_seller", "reservationId": format!("prr_{funding}_wfr_1"),
        "fundingId": funding, "refundId": "wfr_1", "amount": amount, "reservedAt": at(6),
        "committedAt": at(7), "releasedAt": at(7), "recordedAt": at(7), "creditedAt": at(9),
        "factId": "fact_1", "reason": "reservation-missing",
    });
    (kind, data)
}

/// The lost dispute `dp_1` of `wfp_1`.
pub fn lost(amount: &str, fee: &str) -> Event {
    let data = json!({
        "accountId": "acc_seller", "disputeId": "dp_1", "fundingId": "wfp_1",
        "disputeAmount": amount, "disputeFeeAmount": fee, "currencyCode": "usd",
        "recordedAt": at(8),
    });
    (DISPUTE_LOST, data)
}

/// The dispute taken back from the lots, and the rest from available balance.
pub fn clawed(lost: &Event, portions: &[(&str, &str)], available: &str, minute: u8) -> Event {
    let mut data = lost.1.clone();
    data.as_object_mut().unwrap().remove("recordedAt");
    let said = json!({
        "ledgerEntryId": "led_wallet_funding_clawback_dp_1", "prepaidPortions": parts(portions),
        "availableAmount": available, "appliedAt": at(minute),
    });
    (CLAWED_BACK, with(data, said))
}

fn uncovered(amount: &str, minute: u8) -> Event {
    let said = json!({
        "kind": "wallet-funding-clawback",
        "description": "Lost card dispute on added funds wfp_1",
    });
    let entry = "led_wallet_funding_clawback_dp_1_available";
    posted(entry, "debit", amount, minute, said)
}

fn fee(minute: u8) -> Event {
    let description = "Card dispute fee for added funds wfp_1";
    let said = json!({ "kind": "fee", "description": description });
    let entry = "led_wallet_funding_dispute_fee_dp_1";
    posted(entry, "debit", "15.00", minute, said)
}

fn entered(balance: &str, minute: u8) -> Event {
    let data =
        json!({ "accountId": "acc_seller", "balanceAmount": balance, "enteredAt": at(minute) });
    (ENTERED, data)
}

/// A rule at the end of the day: the money of each of these can be spent from then on.
pub fn rule(spendable: &[(&str, &str)]) -> Rule {
    let from = spendable.iter();
    let from = from.map(|(funding, from)| ((*funding).to_owned(), (*from).to_owned()));
    Rule::new(NOW, from)
}

pub const NOW: &str = "2026-12-01T12:00:00.000Z";

/// Nothing waits.
pub fn free() -> Rule {
    rule(&[("wfp_1", NOW), ("wfp_2", NOW), ("wfp_3", NOW)])
}

/// A purchase that `prepaid` names the source of, or a credit that returns one.
fn post(entry: &str, cents: i64, prepaid: Prepaid) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    post_by(entry, cents, prepaid, free())
}

fn post_by(
    entry: &str,
    cents: i64,
    prepaid: Prepaid,
    rule: Rule,
) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    let credit = matches!(prepaid, Prepaid::Returns(_));
    move |wallet| {
        let at = at(if credit { 6 } else { 5 });
        let posting = Posting {
            account: "acc_seller".into(),
            entry: entry.into(),
            kind: PURCHASE,
            credit,
            cents,
            pending: false,
            order: None,
            payment: None,
            description: String::new(),
            overdraw: prepaid == Prepaid::Spends,
            prepaid: prepaid.clone(),
            at: Some(&at),
        };
        wallet.post_by(&posting, &rule)
    }
}

fn capture(hold: &str, cents: i64) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    post("led_spend", cents, Prepaid::Hold(hold.into()))
}

fn release(hold: &str) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    move |wallet| wallet.release(hold, "payment-captured", Some(&at(5)))
}

/// A purchase's debit, and what it took of the lots.
fn spent(amount: &str, portions: &[(&str, &str)], extra: Value) -> Event {
    let said = json!({ "prepaidPortions": parts(portions) });
    posted("led_spend", "debit", amount, 5, with(said, extra))
}

/// A wallet's stream so far.
pub struct Stream(pub Vec<Event>);

impl Stream {
    /// 50.00 earned, and two lots that nothing has touched.
    pub fn new() -> Self {
        let lots = [funded("wfp_1", "10.00", 1), funded("wfp_2", "20.00", 2)];
        let [first, second] = lots;
        Self(vec![opened(), first, second, earned("50.00")])
    }

    pub fn and(mut self, events: impl IntoIterator<Item = Event>) -> Self {
        self.0.extend(events);
        self
    }

    /// The command decides exactly these events, and they join the stream.
    pub fn decides(
        mut self,
        command: impl Fn(&Wallet) -> Result<Vec<Event>, Stop>,
        next: &[Event],
    ) -> Self {
        let decided = command(&fold(&self.0).unwrap()).unwrap();
        assert_eq!(decided, next);
        self.0.extend(decided);
        self
    }

    /// Its available, held, credited and debited cents, and each lot with what is
    /// left of it and what was spent.
    pub fn stands(&self, money: [i64; 4], lots: &[(&str, i64, i64)]) {
        let wallet = fold(&self.0).unwrap();
        let Wallet {
            available,
            held,
            credited,
            debited,
            ..
        } = wallet;
        assert_eq!([available, held, credited, debited], money);
        let own = wallet.added.lots.iter();
        let own: Vec<_> = own
            .map(|lot| (lot.funding.as_str(), lot.left, lot.spent))
            .collect();
        assert_eq!(own, lots);
    }
}

#[test]
fn a_capture_spends_what_its_hold_reserved() {
    let both = [("wfp_1", "10.00"), ("wfp_2", "20.00")];
    let of = json!({ "spendHoldId": "hold_1" });
    let held = || Stream::new().and([placed("hold_1", "35.00", &both)]);
    held().stands(
        [5000, 500, 5000, 0],
        &[("wfp_1", 1000, 0), ("wfp_2", 2000, 0)],
    );
    let captured = held().decides(
        capture("hold_1", 3500),
        &[spent("35.00", &both, of.clone())],
    );
    captured.stands(
        [4500, 500, 5000, 500],
        &[("wfp_1", 0, 1000), ("wfp_2", 0, 2000)],
    );
    captured
        .decides(release("hold_1"), &[released("hold_1", "35.00")])
        .stands(
            [4500, 0, 5000, 500],
            &[("wfp_1", 0, 1000), ("wfp_2", 0, 2000)],
        );

    // A smaller capture takes the oldest lot first and leaves the rest held.
    let part = [("wfp_1", "10.00"), ("wfp_2", "2.00")];
    held()
        .decides(
            capture("hold_1", 1200),
            &[spent("12.00", &part, of.clone())],
        )
        .decides(release("hold_1"), &[released("hold_1", "35.00")])
        .stands(
            [5000, 0, 5000, 0],
            &[("wfp_1", 0, 1000), ("wfp_2", 1800, 200)],
        );

    // A larger one takes the excess from what no hold reserved.
    let some = [("wfp_1", "10.00"), ("wfp_2", "5.00")];
    let more = [("wfp_1", "10.00"), ("wfp_2", "12.00")];
    Stream::new()
        .and([placed("hold_1", "15.00", &some)])
        .decides(
            capture("hold_1", 2200),
            &[spent("22.00", &more, of.clone())],
        )
        .stands(
            [5000, 0, 5000, 0],
            &[("wfp_1", 0, 1000), ("wfp_2", 800, 1200)],
        );

    // It takes no more than the excess of what was added later: the hold's own
    // part of available balance stays a debit of that.
    let excess = [("wfp_1", "5.00"), ("wfp_2", "2.00")];
    let history = [
        opened(),
        funded("wfp_1", "5.00", 1),
        earned("20.00"),
        placed("hold_1", "10.00", &[("wfp_1", "5.00")]),
        funded("wfp_2", "10.00", 4),
    ];
    Stream(history.into())
        .decides(capture("hold_1", 1200), &[spent("12.00", &excess, of)])
        .stands(
            [1500, 500, 2000, 500],
            &[("wfp_1", 0, 500), ("wfp_2", 800, 200)],
        );

    // A hold that ended names nothing, and another one's money is not taken.
    held()
        .and([released("hold_1", "35.00")])
        .decides(capture("hold_1", 3500), &[spent("35.00", &both, json!({}))]);
    let bare = posted("led_spend", "debit", "20.00", 5, json!({}));
    Stream::new()
        .and([placed("hold_1", "30.00", &both)])
        .decides(capture("hold_2", 2000), &[bare]);
}

#[test]
fn a_label_spends_added_funds_first() {
    let label = |cents| post("led_spend", cents, Prepaid::Spends);
    let both = [("wfp_1", "10.00"), ("wfp_2", "20.00")];
    Stream::new()
        .decides(label(3500), &[spent("35.00", &both, json!({}))])
        .stands(
            [4500, 0, 5000, 500],
            &[("wfp_1", 0, 1000), ("wfp_2", 0, 2000)],
        );
    // Not what a hold or a refund sets aside, nor a lot whose dispute was lost.
    let rest = [spent("35.00", &[("wfp_2", "5.00")], json!({}))];
    let refund = || refund(REFUND_RESERVED, "wfp_2", "15.00");
    let own = [("wfp_1", "10.00")];
    Stream::new()
        .and([placed("hold_1", "10.00", &own), refund()])
        .decides(label(3500), &rest);
    let little = placed("hold_1", "1.00", &[("wfp_1", "1.00")]);
    Stream::new()
        .and([little, refund(), lost("10.89", "15.00")])
        .decides(label(3500), &rest);
    // Any other debit spends only what was earned, and a refused one nothing.
    let other = post("led_spend", 3500, Prepaid::Untouched);
    Stream::new()
        .decides(
            &other,
            &[posted("led_spend", "debit", "35.00", 5, json!({}))],
        )
        .stands(
            [1500, 0, 5000, 3500],
            &[("wfp_1", 1000, 0), ("wfp_2", 2000, 0)],
        );
    let wallet = fold(&Stream::new().0).unwrap();
    let over = post("led_spend", 5001, Prepaid::Untouched);
    assert_eq!(over(&wallet), Err(Stop::Poison));
    assert_eq!(capture("hold_1", 8001)(&wallet), Err(Stop::Poison));
}

fn charge(hold: &str, cents: i64) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    charge_by(hold, cents, free())
}

fn charge_by(hold: &str, cents: i64, rule: Rule) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    move |wallet| {
        wallet.charge(&Charge {
            account: "acc_seller".into(),
            hold: hold.into(),
            entry: "led_spend".into(),
            cents,
            reason: "channel-label-purchased",
            description: String::new(),
            at: Some(&at(5)),
            rule: &rule,
        })
    }
}

#[test]
fn a_charge_ends_its_hold_and_spends_what_that_reserved_first() {
    let ended = |amount: &str| {
        let (kind, data) = released("hold_1", amount);
        (
            kind,
            with(data, json!({ "reason": "channel-label-purchased" })),
        )
    };
    // The hold took from the newer lot. What it reserved comes from there although it has
    // ended, and what the charge needs beyond it from the oldest lot.
    let some = [("wfp_2", "15.00")];
    let held = || Stream::new().and([placed("hold_1", "15.00", &some)]);
    held()
        .decides(
            charge("hold_1", 1500),
            &[ended("15.00"), spent("15.00", &some, json!({}))],
        )
        .stands(
            [5000, 0, 5000, 0],
            &[("wfp_1", 1000, 0), ("wfp_2", 500, 1500)],
        );
    let more = [("wfp_1", "10.00"), ("wfp_2", "17.00")];
    let charged = held().decides(
        charge("hold_1", 2700),
        &[ended("15.00"), spent("27.00", &more, json!({}))],
    );
    charged.stands(
        [5000, 0, 5000, 0],
        &[("wfp_1", 0, 1000), ("wfp_2", 300, 1700)],
    );
    // Once, and only for what it was.
    let charged = charged.decides(charge("hold_1", 2700), &[]);
    let wallet = fold(&charged.0).unwrap();
    assert_eq!(charge("hold_1", 2701)(&wallet), Err(Stop::Poison));
    assert_eq!(charge("hold_1", 0)(&wallet), Err(Stop::Poison));
    assert_eq!(charge("hold_1", 1)(&Wallet::default()), Err(Stop::Poison));

    // Another hold's money is not taken, and one that ended before pays nothing now: the
    // rest is earned money, below zero if need be.
    let both = [("wfp_1", "10.00"), ("wfp_2", "20.00")];
    let owed = posted("led_spend", "debit", "55.00", 5, json!({}));
    Stream::new()
        .and([placed("hold_2", "30.00", &both)])
        .decides(charge("hold_1", 5500), &[owed, entered("-5.00", 5)]);
}

#[test]
fn a_hold_is_found_by_its_name_or_one_made_after_it() {
    let reason = "channel-label-purchased";
    let find = |events: Vec<Event>| {
        let wallet = fold(&Stream::new().and(events).0).unwrap();
        wallet.active_hold("hold_1", reason)
    };
    let hold = |id: &str| placed(id, "1.00", &[]);
    let expired = || released("hold_1", "1.00");
    assert_eq!(find(vec![]), (None, false));
    assert_eq!(find(vec![hold("hold_12"), hold("hold_2")]), (None, false));
    assert_eq!(find(vec![hold("hold_1")]), (Some("hold_1".into()), false));
    assert_eq!(
        find(vec![hold("hold_1"), expired(), hold("hold_1_1")]),
        (Some("hold_1_1".into()), false)
    );
    let (kind, data) = released("hold_1_1", "1.00");
    let charged = (kind, with(data, json!({ "reason": reason })));
    assert_eq!(
        find(vec![hold("hold_1"), expired(), hold("hold_1_1"), charged]),
        (None, true)
    );
}

#[test]
fn a_credit_gives_back_what_a_spend_took() {
    let label = |portions: &[(&str, &str)]| {
        let said = json!({ "description": "Shipping label", "prepaidPortions": parts(portions) });
        posted("led_label", "debit", "4.50", 5, said)
    };
    let charged = || {
        let reserved = placed("hold_label", "4.50", &[("wfp_1", "3.00")]);
        let history = [
            opened(),
            funded("wfp_1", "3.00", 1),
            earned("10.00"),
            reserved,
        ];
        let charge = [released("hold_label", "4.50"), label(&[("wfp_1", "3.00")])];
        Stream(history.into()).and(charge)
    };
    let returns = |entry, cents| post(entry, cents, Prepaid::Returns("led_label".into()));
    let returned = |entry: &str, amount: &str, portion: &str| {
        let said = json!({
            "prepaidPortions": parts(&[("wfp_1", portion)]), "refundOfLedgerEntryId": "led_label",
        });
        posted(entry, "credit", amount, 6, said)
    };
    charged().stands([850, 0, 1000, 150], &[("wfp_1", 0, 300)]);
    // Three dollars went to the lot in two parts, and one is available again.
    charged()
        .decides(
            returns("led_r1", 200),
            &[returned("led_r1", "2.00", "2.00")],
        )
        .decides(
            returns("led_r2", 200),
            &[returned("led_r2", "2.00", "1.00")],
        )
        .stands([950, 0, 1100, 150], &[("wfp_1", 300, 0)]);
    // A spend that is whole again gives back nothing more.
    let bare = posted("led_r2", "credit", "1.00", 6, json!({}));
    charged()
        .decides(
            returns("led_r1", 450),
            &[returned("led_r1", "4.50", "3.00")],
        )
        .decides(returns("led_r2", 100), &[bare])
        .stands([1100, 0, 1250, 150], &[("wfp_1", 300, 0)]);
    // All of a bought label comes back once, and nothing of one never charged.
    let back = |charge| {
        move |wallet: &Wallet| wallet.give_back(charge, "led_r1", String::new(), Some(&at(6)))
    };
    charged()
        .decides(back("led_label"), &[returned("led_r1", "4.50", "3.00")])
        .decides(back("led_label"), &[])
        .stands([1000, 0, 1150, 150], &[("wfp_1", 300, 0)]);
    charged().decides(back("led_other"), &[]);
}

#[test]
fn a_refund_returns_the_balance_its_payment_applied_once() {
    let of = |payment: &str| json!({ "paymentId": payment });
    let capture = |portions: &[(&str, &str)]| {
        let said = with(of("pay_1"), json!({ "prepaidPortions": parts(portions) }));
        posted("led_balance_credit_pay_1", "debit", "4.50", 5, said)
    };
    let paid = || {
        let history = [opened(), funded("wfp_1", "3.00", 1), earned("10.00")];
        Stream(history.into()).and([capture(&[("wfp_1", "3.00")])])
    };
    let returns = |payment: &'static str, refund: &'static str, cents| {
        move |wallet: &Wallet| wallet.return_applied(payment, refund, cents, Some(&at(6)))
    };
    let credit = |refund: &str, amount: &str, extra: Value| {
        let entry = format!("led_balance_credit_refund_pay_1_{refund}");
        let text = "Refund of wallet balance applied to payment pay_1";
        let said = with(of("pay_1"), json!({ "description": text }));
        posted(&entry, "credit", amount, 6, with(said, extra))
    };
    let lot = |portion: &str| {
        json!({
            "prepaidPortions": parts(&[("wfp_1", portion)]),
            "refundOfLedgerEntryId": "led_balance_credit_pay_1",
        })
    };
    // Three dollars go back to the lot in two parts, and the rest is available.
    let twice = paid()
        .decides(
            returns("pay_1", "rfd_1", 200),
            &[credit("rfd_1", "2.00", lot("2.00"))],
        )
        .decides(returns("pay_1", "rfd_1", 200), &[])
        .decides(
            returns("pay_1", "rfd_2", 200),
            &[credit("rfd_2", "2.00", lot("1.00"))],
        );
    twice.stands([950, 0, 1100, 150], &[("wfp_1", 300, 0)]);
    let wallet = fold(&twice.0).unwrap();
    for (payment, refund, cents) in [
        // Another amount for a refund that is returned, and a cent too much.
        ("pay_1", "rfd_1", 201),
        ("pay_1", "rfd_3", 51),
        // A payment that applied nothing.
        ("pay_2", "rfd_3", 1),
    ] {
        let returned = returns(payment, refund, cents)(&wallet);
        assert_eq!(returned, Err(Stop::Poison), "{payment} {refund} {cents}");
    }
    twice
        .decides(
            returns("pay_1", "rfd_3", 50),
            &[credit("rfd_3", "0.50", json!({}))],
        )
        .stands([1000, 0, 1150, 150], &[("wfp_1", 300, 0)]);
    let closed = fold(&[]).unwrap();
    assert_eq!(returns("pay_1", "rfd_1", 200)(&closed), Err(Stop::Poison));
}

#[test]
fn a_refund_to_the_card_takes_only_what_was_paid() {
    let lots = |left| [("wfp_1", left, 0), ("wfp_2", 2000, 0)];
    let reserved = || Stream::new().and([refund(REFUND_RESERVED, "wfp_1", "6.00")]);
    for (kind, left) in [
        (REFUND_COMMITTED, 400),
        (REFUND_RELEASED, 1000),
        (REFUND_EXCEPTION, 1000),
    ] {
        let ended = reserved().and([refund(kind, "wfp_1", "6.00")]);
        ended.stands([5000, 0, 5000, 0], &lots(left));
        let wallet = fold(&ended.0).unwrap();
        let open = wallet.added.reservations[0].status == Status::Active;
        assert_eq!(open, kind == REFUND_EXCEPTION, "{kind}");
    }
}

#[test]
fn a_refund_that_fails_after_it_was_paid_is_back_in_its_lot() {
    let lots = |left| [("wfp_1", left, 0), ("wfp_2", 2000, 0)];
    let part = |kind| refund(kind, "wfp_1", "6.00");
    let paid = || Stream::new().and([part(REFUND_RESERVED), part(REFUND_COMMITTED)]);
    let failed = paid().and([part(REFUND_FAILURE_CREDITED)]);
    failed.stands([5000, 0, 5000, 0], &lots(1000));
    let wallet = fold(&failed.0).unwrap();
    assert_eq!(wallet.spendable(&free()), "80.00");
    assert_eq!(wallet.updated, Some(at(9)));
    assert_eq!(wallet.added.reservations[0].status, Status::Credited);
    // A purchase takes the whole lot again.
    let both = [("wfp_1", "10.00"), ("wfp_2", "2.00")];
    failed.decides(
        post("led_spend", 1200, Prepaid::Spends),
        &[spent("12.00", &both, json!({}))],
    );
    // What a lost dispute took meanwhile stays taken.
    let whole = lost("10.00", "0.00");
    let taken = clawed(&whole, &[("wfp_1", "4.00"), ("wfp_2", "6.00")], "0.00", 8);
    paid()
        .and([whole.clone()])
        .decides(|wallet| wallet.open("acc_seller", Some(&at(9))), &[taken])
        .and([part(REFUND_FAILURE_CREDITED)])
        .stands([5000, 0, 5000, 0], &[("wfp_1", 600, 0), ("wfp_2", 1400, 0)]);
    // One for a funding this wallet never had moves nothing.
    Stream::new()
        .and([refund(REFUND_FAILURE_CREDITED, "wfp_9", "6.00")])
        .stands([5000, 0, 5000, 0], &lots(1000));
}

#[test]
fn a_lost_dispute_is_taken_back_when_nothing_waits_on_its_lot() {
    // From its own lot, then available balance, which the fee comes from too.
    let whole = lost("25.89", "15.00");
    let alone = || Stream(vec![opened(), funded("wfp_1", "25.00", 1), whole.clone()]);
    let taken = [
        clawed(&whole, &[("wfp_1", "25.00")], "0.89", 8),
        uncovered("0.89", 8),
        entered("-0.89", 8),
        fee(8),
    ];
    let open = |wallet: &Wallet| wallet.open("acc_seller", Some(&at(9)));
    alone()
        .decides(open, &taken)
        .decides(open, &[])
        .stands([-1589, 0, 0, 1589], &[("wfp_1", 0, 0)]);
    // Every command takes it back, even one that decides nothing of its own.
    alone().decides(release("hold_1"), &taken);
    alone().decides(
        |wallet| {
            wallet.capture(&Capture {
                proceeds: Proceeds::Sale,
                cents: 0,
                order: "ord_1",
                payment: "pay_1",
                at: Some(&at(9)),
            })
        },
        &taken,
    );
    let ready = posted("led_earned", "credit", "0.89", 2, json!({ "kind": "sale" }));
    let due = |funds: &str| {
        (
            POSTED,
            with(ready.1.clone(), json!({ "fundsStatus": funds })),
        )
    };
    let clear = |wallet: &Wallet| wallet.clear("led_earned", Some(&at(9)));
    let covered = |minute| {
        let whole = clawed(&whole, &[("wfp_1", "25.00")], "0.89", minute);
        let owed = entered("-15.00", minute);
        [whole, uncovered("0.89", minute), fee(minute), owed]
    };
    alone().and([due("available")]).decides(clear, &covered(2));
    let cleared = json!({
        "accountId": "acc_seller", "ledgerEntryId": "led_earned", "amount": "0.89",
        "availableAt": at(9),
    });
    let mut both = vec![(AVAILABLE, cleared)];
    both.extend(covered(9));
    alone().and([due("pending")]).decides(clear, &both);
    // An entry that is posted already is no command on the wallet at all.
    alone()
        .and([due("available")])
        .decides(post("led_earned", 89, Prepaid::Untouched), &[]);
}

#[test]
fn a_lost_dispute_waits_for_what_was_reserved_before_it() {
    // The purchase keeps its money, and the other lot covers the dispute.
    let first = lost("10.89", "15.00");
    let part = [("wfp_1", "10.00"), ("wfp_2", "2.00")];
    let said = spent("12.00", &part, json!({ "spendHoldId": "hold_1" }));
    Stream::new()
        .and([placed("hold_1", "12.00", &part), first.clone()])
        .decides(|wallet| wallet.open("acc_seller", Some(&at(9))), &[])
        .decides(
            capture("hold_1", 1200),
            &[
                said,
                clawed(&first, &[("wfp_2", "10.89")], "0.00", 5),
                fee(5),
            ],
        )
        .decides(release("hold_1"), &[released("hold_1", "12.00")])
        .stands(
            [3500, 0, 5000, 1500],
            &[("wfp_1", 0, 1000), ("wfp_2", 711, 200)],
        );
    // A hold that is given up leaves its lot to the dispute.
    let free = lost("10.00", "0.00");
    let four = placed("hold_1", "4.00", &[("wfp_1", "4.00")]);
    let own = clawed(&free, &[("wfp_1", "10.00")], "0.00", 5);
    Stream::new()
        .and([four, free.clone()])
        .decides(release("hold_1"), &[released("hold_1", "4.00"), own])
        .stands([5000, 0, 5000, 0], &[("wfp_1", 0, 0), ("wfp_2", 2000, 0)]);
    // What a refund set aside in the other lot is not taken for it.
    let large = lost("25.00", "0.00");
    let part = [("wfp_1", "10.00"), ("wfp_2", "5.00")];
    let whole = placed("hold_1", "10.00", &[("wfp_1", "10.00")]);
    let taken = [
        released("hold_1", "10.00"),
        clawed(&large, &part, "10.00", 5),
        uncovered("10.00", 5),
    ];
    Stream::new()
        .and([refund(REFUND_RESERVED, "wfp_2", "15.00"), whole, large])
        .decides(release("hold_1"), &taken)
        .stands(
            [4000, 0, 5000, 1000],
            &[("wfp_1", 0, 0), ("wfp_2", 1500, 0)],
        );
    // It waits for a refund of its own lot, and for a funding nobody credited.
    let kept = refund(REFUND_RESERVED, "wfp_1", "6.00");
    Stream::new()
        .and([kept, free.clone()])
        .decides(release("hold_1"), &[]);
    Stream(vec![opened(), free]).decides(release("hold_1"), &[]);
}

#[test]
fn a_wallet_without_added_funds_writes_what_it_always_did() {
    let held = json!({ "placedAt": at(3), "expiresAt": null });
    let history = [
        opened(),
        earned("50.00"),
        (HOLD_PLACED, with(hold("hold_1", "35.00"), held)),
    ];
    let debit = posted("led_spend", "debit", "35.00", 5, json!({}));
    let returned = posted("led_r1", "credit", "35.00", 6, json!({}));
    Stream(history.into())
        .decides(capture("hold_1", 3500), &[debit])
        .decides(release("hold_1"), &[released("hold_1", "35.00")])
        .decides(
            post("led_r1", 3500, Prepaid::Returns("led_spend".into())),
            &[returned],
        )
        .stands([5000, 0, 8500, 3500], &[]);
}

/// Of 30.00 added and 50.00 earned.
#[test]
fn a_purchase_can_take_what_nothing_set_aside() {
    let both = [("wfp_1", "10.00"), ("wfp_2", "20.00")];
    let withdrawn = |amount| posted("led_out", "debit", amount, 4, json!({ "kind": "payout" }));
    for (since, left) in [
        (vec![], "80.00"),
        (vec![placed("hold_1", "35.00", &both)], "45.00"),
        (
            vec![
                placed("hold_1", "35.00", &both),
                released("hold_1", "35.00"),
            ],
            "80.00",
        ),
        (vec![refund(REFUND_RESERVED, "wfp_1", "6.00")], "74.00"),
        // A lot that a dispute waits on buys nothing.
        (vec![lost("4.00", "15.00")], "70.00"),
        // Money owed comes off what was added.
        (vec![withdrawn("60.00")], "20.00"),
        (vec![withdrawn("90.00")], "0.00"),
    ] {
        let stream = Stream::new().and(since);
        assert_eq!(
            fold(&stream.0).unwrap().spendable(&free()),
            left,
            "{:?}",
            stream.0
        );
    }
}

/// A fact repeats the amounts it takes from another one, so a form this port
/// would not write again stalls the group.
#[test]
fn added_funds_have_one_form() {
    let stop = |event: Event| fold(&[opened(), funded("wfp_1", "10.00", 1), event]).err();
    assert_eq!(stop(funded("wfp_2", "20.00", 2)), None);
    for event in [
        funded("wfp_1", "10.00", 1),
        funded("wfp_2", "20", 2),
        funded("wfp_2", "-20.00", 2),
        refund(REFUND_RESERVED, "wfp_1", "6.0"),
        refund(REFUND_COMMITTED, "wfp_1", ""),
        refund(REFUND_FAILURE_CREDITED, "wfp_1", "-6.00"),
        lost("10.890", "15.00"),
        lost("10.89", "-15.00"),
        placed("hold_1", "4.00", &[("wfp_1", " 4.00")]),
        spent("4.00", &[("wfp_1", "04.00")], json!({})),
        spent("4.00", &[], json!({ "prepaidPortions": {} })),
        spent("4.00", &[], json!({ "prepaidPortions": ["wfp_1"] })),
    ] {
        assert_eq!(stop(event.clone()), Some(Stop::Data), "{event:?}");
    }
    let unknown = ("settlement.wallet.prepaid-moved.v1", json!({}));
    assert_eq!(stop(unknown), Some(Stop::Poison));
}

/// One millisecond after `NOW`.
const LATER: &str = "2026-12-01T12:00:00.001Z";

/// What was earned, and added money of which `wfp_old` can be spent and `wfp_new` waits.
fn mixed(earned: &str, old: Option<&str>, new: &str) -> Stream {
    let old = old.map(|amount| funded("wfp_old", amount, 1));
    let first = [Some(opened()), old, Some(funded("wfp_new", new, 2))];
    let earned = (earned != "0.00").then(|| self::earned(earned));
    Stream(first.into_iter().chain([earned]).flatten().collect())
}

fn waits() -> Rule {
    rule(&[("wfp_old", NOW), ("wfp_new", LATER)])
}

/// What of a purchase's debit came from each lot, and the available balance after it.
fn took(stream: &Stream, command: impl Fn(&Wallet) -> Result<Vec<Event>, Stop>) -> (Value, String) {
    let mut wallet = fold(&stream.0).unwrap();
    let events = command(&wallet).unwrap();
    wallet.record(&events).unwrap();
    let debit = events.iter().find(|(kind, _)| *kind == POSTED).unwrap();
    let portions = debit.1.get("prepaidPortions").cloned();
    (
        portions.unwrap_or_else(|| json!([])),
        format_cents(wallet.available),
    )
}

#[test]
fn money_that_waits_pays_after_what_was_earned() {
    let new = |amount| [("wfp_new", amount)];
    let both = |old, new| [("wfp_old", old), ("wfp_new", new)];
    // The hold took 10.00 of what was earned, and so does the charge.
    let held = || mixed("10.00", None, "50.00").and([placed("hold_1", "10.00", &[])]);
    let whole = charge_by("hold_1", 1_000, waits());
    assert_eq!(took(&held(), whole), (json!([]), "0.00".into()));
    // A hold of 5.00 that was added long ago and 7.00 that was earned.
    let old = [("wfp_old", "5.00")];
    let held = || mixed("10.00", Some("5.00"), "50.00").and([placed("hold_1", "12.00", &old)]);
    for (cents, portions, left) in [
        (1_100, parts(&old), "4.00"),
        (1_200, parts(&old), "3.00"),
        (1_400, parts(&old), "1.00"),
        (1_700, parts(&both("5.00", "2.00")), "0.00"),
    ] {
        let expected = (portions, left.to_owned());
        assert_eq!(took(&held(), charge_by("hold_1", cents, waits())), expected);
        // A captured payment names its hold, and takes the same.
        let captured = post_by("led_spend", cents, Prepaid::Hold("hold_1".into()), waits());
        assert_eq!(took(&held(), captured), expected, "{cents}");
    }
    // What another hold reserves is not there for one whose own has ended.
    let other = || mixed("3.00", None, "50.00").and([placed("hold_2", "2.00", &[])]);
    let expected = (parts(&new("4.00")), "2.00".to_owned());
    assert_eq!(took(&other(), charge_by("hold_1", 500, waits())), expected);
    let captured = post_by("led_spend", 500, Prepaid::Hold("hold_1".into()), waits());
    assert_eq!(took(&other(), captured), expected);
    // A label without a hold.
    let label = |cents| post_by("led_spend", cents, Prepaid::Spends, waits());
    let all = mixed("3.00", Some("1.00"), "50.00");
    let expected = (parts(&both("1.00", "2.00")), "0.00".to_owned());
    assert_eq!(took(&all, label(600)), expected);
    // Nobody owes while there is money that waits, and then the rest is owed.
    let only = mixed("0.00", None, "50.00");
    assert_eq!(
        took(&only, label(400)),
        (parts(&new("4.00")), "0.00".into())
    );
    let expected = (parts(&new("50.00")), "-1.00".to_owned());
    assert_eq!(took(&only, label(5_100)), expected);
    // Money owed already is no reason to take less of it.
    let owed = posted("led_out", "debit", "5.00", 4, json!({ "kind": "fee" }));
    let owing = mixed("3.00", None, "50.00").and([owed]);
    assert_eq!(
        took(&owing, label(400)),
        (parts(&new("4.00")), "-2.00".into())
    );
}

#[test]
fn a_hold_takes_nothing_that_waits() {
    let place = |stream: &Stream, cents, rule: &Rule| {
        let wallet = fold(&stream.0).unwrap();
        let events = wallet
            .place_whole("hold_1", cents, NOW, LATER, rule)
            .unwrap();
        events.first().map(|(_, data)| {
            let portions = data.get("prepaidPortions").cloned();
            portions.unwrap_or_else(|| json!([]))
        })
    };
    let stream = mixed("10.00", Some("5.00"), "50.00");
    assert_eq!(place(&stream, 1_501, &waits()), None);
    let old = [("wfp_old", "5.00")];
    assert_eq!(place(&stream, 1_500, &waits()), Some(parts(&old)));
    // Under the default rule nobody can say, and only what was earned is there.
    assert_eq!(place(&stream, 1_001, &Rule::default()), None);
    assert_eq!(place(&stream, 1_000, &Rule::default()), Some(json!([])));
    // A moment later it does not wait any more.
    let over = Rule::new(LATER, waits().spendable);
    let both = [("wfp_old", "5.00"), ("wfp_new", "50.00")];
    assert_eq!(place(&stream, 6_500, &over), Some(parts(&both)));
    assert_eq!(place(&stream, 6_501, &over), None);
    // One that was placed on money that waits now is charged as it was placed.
    let placed = stream.and([placed("hold_1", "20.00", &[("wfp_new", "20.00")])]);
    let charged = (parts(&[("wfp_new", "20.00")]), "10.00".to_owned());
    let charge = charge_by("hold_1", 2_000, Rule::default());
    assert_eq!(took(&placed, charge), charged);
}

#[test]
fn what_waits_is_told_for_each_lot() {
    let told = |wallet: &Wallet, rule: &Rule| -> Vec<_> {
        let waiting = wallet.waiting(rule).into_iter();
        waiting
            .map(|lot| (lot.funding, lot.amount, lot.spendable))
            .collect()
    };
    let lot = |funding: &str, amount: &str, from: Option<&str>| {
        (
            funding.to_owned(),
            amount.to_owned(),
            from.map(str::to_owned),
        )
    };
    let stream = mixed("10.00", Some("5.00"), "50.00");
    let wallet = fold(&stream.0).unwrap();
    assert_eq!(wallet.spendable(&waits()), "15.00");
    let new = lot("wfp_new", "50.00", Some(LATER));
    assert_eq!(told(&wallet, &waits()), [new]);
    let unknown = [lot("wfp_old", "5.00", None), lot("wfp_new", "50.00", None)];
    assert_eq!(told(&wallet, &Rule::default()), unknown);
    assert_eq!(wallet.spendable(&Rule::default()), "10.00");
    // A time nobody can read waits, and is told as it was given.
    let unread = rule(&[("wfp_old", NOW), ("wfp_new", "soon")]);
    assert_eq!(
        told(&wallet, &unread),
        [lot("wfp_new", "50.00", Some("soon"))]
    );
    let timeless = Rule::new("now", waits().spendable);
    assert_eq!(told(&wallet, &timeless).len(), 2);
    // What a hold or a refund set aside is not told, nor a lot a lost dispute closed.
    let less = stream.and([placed("hold_1", "20.00", &[("wfp_new", "20.00")])]);
    let wallet = fold(&less.0).unwrap();
    assert_eq!(
        told(&wallet, &waits()),
        [lot("wfp_new", "30.00", Some(LATER))]
    );
    let none = less.and([refund(REFUND_RESERVED, "wfp_new", "30.00")]);
    assert_eq!(told(&fold(&none.0).unwrap(), &waits()), []);
    let closed = Stream(vec![
        opened(),
        funded("wfp_1", "10.00", 1),
        lost("10.00", "15.00"),
    ]);
    let wallet = fold(&closed.0).unwrap();
    assert_eq!(told(&wallet, &Rule::default()), []);
    let label = post_by("led_spend", 400, Prepaid::Spends, Rule::default());
    let taken = label(&wallet).unwrap();
    assert_eq!(taken[0].1.get("prepaidPortions"), None);
}

#[test]
fn payments_is_asked_only_about_what_is_left_and_not_covered() {
    let ids = |fundings: Vec<Funding>| -> Vec<_> {
        let ids = fundings.into_iter();
        ids.map(|funding| (funding.id, funding.captured)).collect()
    };
    let first = ("wfp_old".to_owned(), at(1).as_str().unwrap().to_owned());
    let second = ("wfp_new".to_owned(), at(2).as_str().unwrap().to_owned());
    let held = mixed("10.00", Some("5.00"), "50.00").and([placed("hold_1", "10.00", &[])]);
    let wallet = fold(&held.0).unwrap();
    let all = [first, second.clone()];
    assert_eq!(ids(wallet.fundings()), all);
    let past = |hold, cents| ids(wallet.fundings_past(hold, cents).unwrap());
    assert_eq!(past(Some("hold_1"), 1_000), []);
    assert_eq!(past(Some("hold_1"), 1_001), all);
    assert_eq!(past(Some("hold_2"), 1), all);
    assert_eq!(past(None, 1), all);
    let ended = held.and([
        released("hold_1", "10.00"),
        spent("5.00", &[("wfp_old", "5.00")], json!({})),
    ]);
    let wallet = fold(&ended.0).unwrap();
    assert_eq!(
        ids(wallet.fundings_past(Some("hold_1"), 1_000).unwrap()),
        [second]
    );
    assert_eq!(Wallet::default().fundings(), []);
}
