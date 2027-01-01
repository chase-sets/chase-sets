use super::*;
use crate::{
    Event,
    tests::{AT, LATE, decided, listed, recorded, refund, refunding, turned_down, with},
};
use chase_sets_stripe::refunds::{Refund, Status};

const SAID: Said<'static> = Said {
    by: " usr_1 ",
    reason: " Seen. ",
};
const UNSAID: Said<'static> = Said {
    by: "usr_1",
    reason: " ",
};

/// The refund that Stripe refused to make and that is still on hold.
fn held() -> Funding {
    refunding("unknown", turned_down())
}

fn told(at: &str) -> Value {
    json!({ "by": "usr_1", "reason": "Seen.", "at": at })
}

fn matter(more: Value) -> Event {
    let mut matter = json!({
        "reason": "refund_terminal_outcome_conflict",
        "observation": {
            "refundId": "wfr_1", "processorRefundReference": "re_1", "amount": "5.00", "currencyCode": "usd",
            "status": "succeeded", "evidenceId": "list_1", "at": AT,
        },
    });
    matter.as_object_mut().unwrap().extend(object(more));
    (REFUND_ATTENTION_RECORDED, matter)
}

#[test]
fn a_matter_is_taken_on_once_by_the_first_who_does() {
    let mut funding = held();
    funding
        .apply(
            REFUND_ATTENTION_RECORDED,
            matter(json!({})).1.as_object().unwrap(),
        )
        .unwrap();
    let none = Err(Wrong::Rule("refund_attention_not_found"));
    assert_eq!(funding.acknowledge(1, SAID, AT), none);
    let wrong = Err(Wrong::Rule("refund_attention_acknowledgement_invalid"));
    assert_eq!(funding.acknowledge(0, UNSAID, AT), wrong);
    funding.acknowledge(0, SAID, AT).unwrap();
    assert_eq!(
        decided(&mut funding),
        [matter(json!({ "acknowledgement": told(AT) }))]
    );
    let other = Said {
        by: "usr_2",
        reason: "Me too.",
    };
    funding.acknowledge(0, other, LATE).unwrap();
    assert_eq!(decided(&mut funding), []);
    assert_eq!(funding.matter(0).unwrap()["acknowledgement"], told(AT));
    let mut unknown = Funding::of([]).unwrap();
    let nobody = Err(Wrong::Rule("funding_not_found"));
    assert_eq!(unknown.acknowledge(0, SAID, AT), nobody);
}

#[test]
fn a_refund_is_looked_at_again_only_if_stripe_refused_to_make_it() {
    let paid = json!({ "processorRefundReference": "re_1" });
    let not = Err(Wrong::Rule("refund_recheck_not_applicable"));
    let mut other = refunding("committed", paid.clone());
    assert_eq!(other.recheckable("wfr_1"), not);
    assert_eq!(other.rechecked("wfr_1", SAID, AT), not.map(|_: bool| ()));
    assert_eq!(other.recheckable("wfr_2"), Err(Wrong::Rule(NOT_FOUND)));
    let known = with(&turned_down(), paid);
    for (status, more, is_asked) in [
        ("unknown", turned_down(), true),
        ("unknown", known.clone(), false),
        ("released", turned_down(), false),
        ("committed", known, false),
    ] {
        assert_eq!(
            refunding(status, more).recheckable("wfr_1"),
            Ok(is_asked),
            "{status}"
        );
    }
    let mut funding = held();
    let unsaid = Err(Wrong::Rule("refund_recheck_reason_required"));
    assert_eq!(funding.rechecked("wfr_1", UNSAID, AT), unsaid);
    for at in [AT, LATE] {
        funding.rechecked("wfr_1", SAID, at).unwrap();
        let more = with(&turned_down(), json!({ "recheck": told(at) }));
        assert_eq!(decided(&mut funding), [recorded("unknown", more)]);
    }
}

#[test]
fn a_list_that_is_read_too_late_changes_nothing() {
    let absent = Lookup::Absent {
        evidence: "list_1".into(),
        refunds: vec![],
    };
    let mut funding = held();
    funding.reproved("wfr_1", &absent, AT).unwrap();
    let [(_, now)] = &decided(&mut funding)[..] else {
        panic!("it is not freed");
    };
    assert_eq!(
        (&now["status"], &now["absenceEvidenceId"]),
        (&json!("failure-awaiting-release"), &json!("list_1"))
    );
    funding.reproved("wfr_1", &absent, AT).unwrap();
    assert_eq!(decided(&mut funding), []);
    // It was found meanwhile.
    let going = with(
        &turned_down(),
        json!({ "processorRefundReference": "re_1", "exception": "refund-pending" }),
    );
    let mut funding = refunding("pending", going);
    funding.reproved("wfr_1", &absent, AT).unwrap();
    assert_eq!(decided(&mut funding), []);
    let found = Lookup::Found(Refund {
        reference: "re_1".into(),
        amount: 500,
        currency: Some("usd".into()),
        status: Status::Succeeded,
        failure_reason: None,
        failure_transaction: None,
    });
    funding.reproved("wfr_1", &found, AT).unwrap();
    assert_eq!(decided(&mut funding).len(), 2);
}

fn asked<'a>(named: &'a [String], listed: &'a [Listed]) -> Outside<'a> {
    Outside {
        named,
        listed,
        evidence: "list_1",
        said: SAID,
    }
}

fn settlement(refunds: &[(&str, &str)], at: &str, settled: Value) -> Value {
    let refund = |(reference, amount): &(&str, &str)| json!({ "processorRefundReference": reference, "amount": amount });
    json!({
        "refunds": refunds.iter().map(refund).collect::<Vec<_>>(), "by": "usr_1", "reason": "Seen.",
        "evidenceId": "list_1", "requestedAt": at, "settledAt": settled,
    })
}

#[test]
fn outside_refunds_are_the_whole_difference_and_paid() {
    let named = |names: &[&str]| {
        names
            .iter()
            .map(|name| (*name).to_owned())
            .collect::<Vec<_>>()
    };
    let refused = |funding: &mut Funding, asked: &Outside<'_>, code: &'static str| {
        let told = funding.request_outside("wfr_1", asked, AT);
        assert_eq!(told, Err(Wrong::Rule(code)));
        assert_eq!(decided(funding), []);
    };
    let one = named(&["re_9"]);
    let list = [listed("re_9", None, 700)];
    let mut funding = held();
    let unsaid = Outside {
        said: UNSAID,
        ..asked(&one, &list)
    };
    refused(
        &mut funding,
        &unsaid,
        "refund_outside_settlement_reason_required",
    );
    for wrong in [named(&[]), named(&["re_9", "re_9"])] {
        refused(
            &mut funding,
            &asked(&wrong, &list),
            "refund_outside_settlement_refunds_required",
        );
    }
    for ended in ["released", "failure-awaiting-release"] {
        refused(
            &mut refunding(ended, turned_down()),
            &asked(&one, &list),
            NOT_HELD,
        );
    }
    let unlisted = Outside {
        evidence: " ",
        ..asked(&one, &list)
    };
    refused(&mut funding, &unlisted, "refund_absence_evidence_required");

    let differs = "refund_outside_settlement_list_differs";
    let more = [listed("re_9", None, 700), listed("re_8", None, 100)];
    refused(&mut funding, &asked(&one, &more), differs);
    refused(&mut funding, &asked(&named(&["re_8"]), &list), differs);
    refused(&mut funding, &asked(&one, &[]), differs);
    let twice = [listed("re_9", None, 700), listed("re_9", None, 700)];
    refused(&mut funding, &asked(&one, &twice), differs);

    // One with an id of the refused refund, and one that is on record as something else.
    let unexplained = "refund_outside_settlement_list_unexplained";
    let own = [
        listed("re_9", None, 700),
        listed("re_1", Some("wfr_1"), 500),
    ];
    refused(&mut funding, &asked(&one, &own), unexplained);
    let with_other = |status: &str, cents: i64, is_explained: bool| {
        let mut funding = held();
        let other = refund(
            "wfr_2",
            status,
            json!({ "processorRefundReference": "re_2" }),
        );
        funding
            .apply(REFUND_OPERATION_RECORDED, other.as_object().unwrap())
            .unwrap();
        let list = [
            listed("re_2", Some("wfr_2"), cents),
            listed("re_9", None, 700),
        ];
        let told = funding.request_outside("wfr_1", &asked(&one, &list), AT);
        let right = if is_explained {
            Ok(())
        } else {
            Err(Wrong::Rule(unexplained))
        };
        assert_eq!(told, right, "{status}");
    };
    with_other("committed", 500, true);
    with_other("pending", 500, true);
    with_other("committed", 501, false);
    with_other("released", 500, false);
    with_other("credited", 500, false);

    let not_paid = "refund_outside_settlement_refund_not_paid";
    let odd = |change: fn(&mut Listed)| {
        let mut one = listed("re_9", None, 700);
        change(&mut one);
        [one]
    };
    for wrong in [
        odd(|it| it.status = "pending".into()),
        odd(|it| it.currency = Some("eur".into())),
        odd(|it| it.currency = None),
        odd(|it| it.amount = None),
        odd(|it| it.amount = Some(0)),
    ] {
        refused(&mut funding, &asked(&one, &wrong), not_paid);
    }
    // One that failed took nothing.
    let mut failed = listed("re_7", None, 100);
    failed.status = "failed".into();
    let list = [failed, listed("re_9", None, 700)];
    funding
        .request_outside("wfr_1", &asked(&one, &list), AT)
        .unwrap();
    let request = settlement(&[("re_9", "7.00")], AT, Value::Null);
    let more = with(&turned_down(), json!({ "outsideSettlement": request }));
    assert_eq!(decided(&mut funding), [recorded("unknown", more)]);
    let asking = funding
        .asking("wfr_1", funding.outside("wfr_1").unwrap().unwrap())
        .unwrap();
    let right = Asking {
        money: Money {
            account: "acc_1".into(),
            cents: 500,
        },
        reservation: "rsv_1".into(),
        request: "req_1".into(),
        code: "charge_already_refunded".into(),
        evidence: "list_1".into(),
        refunds: vec![Taken {
            reference: "re_9".into(),
            cents: 700,
        }],
    };
    assert_eq!(asking, right);
}

#[test]
fn what_settlement_says_is_recorded_for_the_request_it_answers() {
    let one = settlement(&[("re_9", "7.00")], AT, Value::Null);
    let other = settlement(&[("re_8", "1.00"), ("re_9", "7.00")], LATE, Value::Null);
    let map = |value: &Value| value.as_object().unwrap().clone();
    let with_one = |status: &str| {
        let more = json!({ "outsideSettlement": one, "otherRefunds": { "foreignRefunds": [] } });
        refunding(status, with(&turned_down(), more))
    };
    let taken = |refunds: &[(&str, i64)]| {
        let taken = |(reference, cents): &(&str, i64)| Taken {
            reference: (*reference).into(),
            cents: *cents,
        };
        refunds.iter().map(taken).collect::<Vec<_>>()
    };
    // Refused: the request goes, and one that somebody recorded since stays.
    let mut funding = with_one("unknown");
    funding.drop_outside("wfr_1", &map(&other)).unwrap();
    assert_eq!(decided(&mut funding), []);
    funding.drop_outside("wfr_1", &map(&one)).unwrap();
    let [(_, now)] = &decided(&mut funding)[..] else {
        panic!("it is not dropped");
    };
    assert_eq!(
        (&now["outsideSettlement"], &now["status"]),
        (&Value::Null, &json!("unknown"))
    );

    let settled = |request: &Value, refunds: &[(&str, i64)]| {
        let mut funding = with_one("unknown");
        funding
            .complete_outside("wfr_1", &map(request), &taken(refunds), LATE)
            .unwrap();
        let told = decided(&mut funding);
        funding
            .complete_outside("wfr_1", &map(request), &taken(refunds), LATE)
            .unwrap();
        assert_eq!(decided(&mut funding), []);
        told
    };
    let ended = |settlement: Value| {
        let more = json!({
            "otherRefunds": null, "exception": null, "updatedAt": LATE, "absenceEvidenceId": "list_1",
            "outsideSettlement": settlement,
        });
        [recorded("released", with(&turned_down(), more))]
    };
    let own = settlement(&[("re_9", "7.00")], AT, json!(LATE));
    assert_eq!(settled(&one, &[("re_9", 700)]), ended(own.clone()));
    // The refunds are those of the request on record, whose words are kept then.
    assert_eq!(settled(&other, &[("re_9", 700)]), ended(own));
    let both = settlement(&[("re_9", "7.00"), ("re_8", "1.00")], LATE, json!(LATE));
    assert_eq!(
        settled(&other, &[("re_9", 700), ("re_8", 100)]),
        ended(both)
    );

    for (mut funding, refunds) in [
        (with_one("unknown"), vec![]),
        (with_one("committed"), taken(&[("re_9", 700)])),
        (refunding("unknown", json!({})), taken(&[("re_9", 700)])),
    ] {
        let told = funding.complete_outside("wfr_1", &map(&one), &refunds, LATE);
        assert_eq!(told, Err(Wrong::Rule(CONFLICT)));
    }
}

#[test]
fn the_codes_are_the_incumbent_s() {
    let domain = include_str!("../../../../domain/domain.ts");
    let operation = include_str!("../../../../domain/refund-operation.ts");
    let source = include_str!("../reviewed.rs");
    let codes = source.split('"').filter(|text| text.starts_with("refund_"));
    let codes: HashSet<_> = codes.collect();
    assert!(codes.len() > 9, "{codes:?}");
    for code in codes {
        let code = format!("\"{code}\"");
        assert!(
            domain.contains(&code) || operation.contains(&code),
            "{code}"
        );
    }
}
