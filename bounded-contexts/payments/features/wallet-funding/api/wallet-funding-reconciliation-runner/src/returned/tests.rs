use super::*;
use crate::{
    refund::TO_COMMIT,
    tests::{AT, decided, refunding},
};
use chase_sets_payments_wallet_funding_runner::{
    REFUND_ATTENTION_RECORDED, REFUND_FAILED, REFUND_OPERATION_RECORDED,
};
use serde_json::json;

/// One with the refund `wfr_1` of 5.00, which was paid out.
fn paid() -> Funding {
    let paid = json!({
        "processorRefundReference": "re_1", "outcomeEvidenceId": "evt_0", "processorStatus": "succeeded",
    });
    refunding(COMMITTED, paid)
}

fn held(change: impl FnOnce(&mut Held)) -> [Held; 1] {
    let mut held = Held {
        reference: "re_1".into(),
        refund_id: Some("wfr_1".into()),
        amount: 500,
        currency: Some("usd".into()),
        status: "succeeded".into(),
    };
    change(&mut held);
    [held]
}

fn found(status: Status, cents: i64) -> Refund {
    Refund {
        reference: "re_1".into(),
        amount: cents,
        currency: Some("usd".into()),
        status,
        failure_reason: Some("lost_or_stolen_card".into()),
        failure_transaction: Some("txn_1".into()),
    }
}

#[test]
fn only_a_refund_that_was_paid_out_is_asked_about_again() {
    assert_eq!(paid().paid_out(), Ok(vec!["wfr_1".into()]));
    for status in [TO_COMMIT, "pending", "released", "credited", "refused"] {
        let funding = refunding(status, json!({}));
        assert_eq!(funding.paid_out(), Ok(vec![]), "{status}");
    }
}

#[test]
fn one_that_is_listed_as_it_is_on_record_needs_no_asking() {
    for status in STANDING {
        let list = held(|held| held.status = status.into());
        assert_eq!(paid().in_doubt("wfr_1", &list), Ok(None), "{status}");
    }
    for list in [
        &[][..],
        &held(|held| held.status = "reversed".into()),
        &held(|held| held.reference = "re_2".into()),
        &held(|held| held.amount = 499),
        &held(|held| held.currency = Some("eur".into())),
        &held(|held| held.currency = None),
    ] {
        let doubt = paid().in_doubt("wfr_1", list);
        assert_eq!(doubt, Ok(Some("re_1".into())), "{list:?}");
    }
    let nameless = refunding(COMMITTED, json!({}));
    assert_eq!(nameless.in_doubt("wfr_1", &[]), Ok(None));
}

#[test]
fn a_paid_refund_that_came_back_is_recorded_once() {
    for status in [Status::Failed, Status::Cancelled] {
        let mut funding = paid();
        let refund = found(status, 500);
        let asked = funding.asked_again("wfr_1", &refund, AT);
        assert_eq!(asked, Ok(Some(Again::Ended)));
        let kinds: Vec<_> = decided(&mut funding)
            .into_iter()
            .map(|(kind, _)| kind)
            .collect();
        assert_eq!(kinds, [REFUND_OPERATION_RECORDED, REFUND_FAILED]);
        assert!(funding.owed("wfr_1").unwrap().is_some());
        let repeated = funding.asked_again("wfr_1", &refund, AT);
        assert_eq!(repeated, Ok(Some(Again::Ended)));
        assert_eq!(decided(&mut funding), []);
    }
}

#[test]
fn one_that_stands_or_that_nobody_can_tell_records_nothing() {
    for (status, is) in [
        (Status::Succeeded, Some(Again::Paid)),
        (Status::Pending, Some(Again::Paid)),
        (Status::Unknown, None),
    ] {
        let mut funding = paid();
        let asked = funding.asked_again("wfr_1", &found(status, 500), AT);
        assert_eq!(asked, Ok(is));
        assert_eq!(decided(&mut funding), []);
    }
}

#[test]
fn another_refund_than_the_one_on_record_moves_nothing() {
    for status in [Status::Succeeded, Status::Failed] {
        let mut funding = paid();
        let refund = found(status, 499);
        let contrary = Ok(Some(Again::Contrary("refund_observation_conflict")));
        assert_eq!(funding.asked_again("wfr_1", &refund, AT), contrary);
        let kept = decided(&mut funding);
        assert!(matches!(&kept[..], [(REFUND_ATTENTION_RECORDED, _)]));
        assert_eq!(funding.asked_again("wfr_1", &refund, AT), contrary);
        assert_eq!(decided(&mut funding), []);
        assert_eq!(funding.owed("wfr_1"), Ok(None));
    }
}

#[test]
fn the_words_are_the_incumbent_s() {
    let runtime = include_str!("../../../runtime.ts");
    let words = STANDING.map(|word| format!("\"{word}\"")).join(", ");
    let words = format!("STANDING_REFUND_STATUSES: ReadonlySet<string> = new Set([{words}]);");
    assert!(runtime.contains(&words));
}
