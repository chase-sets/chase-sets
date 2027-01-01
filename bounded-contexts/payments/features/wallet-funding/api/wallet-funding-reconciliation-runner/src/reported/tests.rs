use super::*;
use crate::tests::{AT, about, refunding};

/// One that was paid, with a refund that was paid out.
fn paid() -> Funding {
    refunding(
        "committed",
        json!({ "processorRefundReference": "re_1", "outcomeEvidenceId": "evt_0" }),
    )
}

fn dispute<'a>(id: Option<&'a str>, lifecycle: &'static str) -> Dispute<'a> {
    Dispute {
        id,
        lifecycle: Some(lifecycle),
        amount: Some(2060),
        fee: Some(1500),
    }
}

#[test]
fn a_dispute_is_recorded_once_and_its_end_stands() {
    for (prior, told, right) in [
        (None, "created", Ok(Some("opened"))),
        (None, "updated", Ok(Some("opened"))),
        (None, "won", Ok(Some("won"))),
        (Some("opened"), "updated", Ok(None)),
        (Some("opened"), "lost", Ok(Some("lost"))),
        (Some("won"), "won", Ok(None)),
        (Some("won"), "updated", Ok(None)),
        (
            Some("won"),
            "lost",
            Err(Wrong::Rule("funding_dispute_outcome_conflict")),
        ),
    ] {
        let mut funding = paid();
        if let Some(prior) = prior {
            funding.disputed(&dispute(Some("dp_1"), prior), AT).unwrap();
        }
        funding.decided.clear();
        let decided = funding.disputed(&dispute(Some("dp_1"), told), AT);
        let is = decided.map(|()| {
            funding
                .decided
                .first()
                .map(|(_, fact)| fact["lifecycle"].clone())
        });
        assert_eq!(
            is,
            right.map(|one| one.map(Value::from)),
            "{prior:?} {told}"
        );
    }
}

#[test]
fn a_dispute_says_whose_money_it_is_of_and_stands_for_itself() {
    let mut funding = paid();
    funding
        .disputed(&dispute(Some("dp_2"), "lost"), AT)
        .unwrap();
    funding.decided.clear();
    funding
        .disputed(&dispute(Some("dp_1"), "created"), AT)
        .unwrap();
    let of = json!({
        "disputeId": "dp_1", "lifecycle": "opened", "disputeAmount": "20.60", "disputeFeeAmount": "15.00",
    });
    assert_eq!(funding.decided, [(DISPUTE_RECORDED, about("pi_1", AT, of))]);
}

#[test]
fn a_dispute_without_its_terms_is_refused() {
    let whole = dispute(Some("dp_1"), "created");
    for told in [
        dispute(None, "created"),
        Dispute {
            amount: None,
            ..whole
        },
        Dispute { fee: None, ..whole },
        Dispute {
            lifecycle: None,
            ..whole
        },
    ] {
        let right = Err(Wrong::Rule("funding_dispute_evidence_incomplete"));
        assert_eq!(paid().disputed(&told, AT), right);
    }
}

#[test]
fn a_warning_is_recorded_once() {
    let mut funding = paid();
    for warning in ["issfr_1", "issfr_1", "issfr_2"] {
        funding.warned(warning, AT).unwrap();
    }
    let told: Vec<_> = funding
        .decided
        .iter()
        .map(|(_, fact)| &fact["warningId"])
        .collect();
    assert_eq!(told, ["issfr_1", "issfr_2"]);
}

#[test]
fn a_report_without_our_refund_is_kept_for_an_operator_once() {
    let mut funding = paid();
    let whole = Refund {
        id: Some("wfr_nobody"),
        reference: Some("re_1"),
        amount: Some(100),
        is_usd: true,
        status: "succeeded",
        evidence: "evt_1",
        failure_reason: None,
        failure_transaction: None,
    };
    for told in [
        whole,
        whole,
        Refund {
            id: None,
            evidence: "evt_2",
            ..whole
        },
        Refund {
            amount: None,
            evidence: "evt_3",
            ..whole
        },
        Refund {
            is_usd: false,
            evidence: "evt_4",
            ..whole
        },
    ] {
        assert_eq!(funding.refund_reported(&told, AT), Ok(false));
    }
    let kept = funding.decided.iter().map(|(_, fact)| {
        assert_eq!(fact["reason"], "unknown-refund-identity");
        fact["observation"]["evidenceId"].as_str().unwrap()
    });
    assert_eq!(
        kept.collect::<Vec<_>>(),
        ["evt_1", "evt_2", "evt_3", "evt_4"]
    );
}

#[test]
fn a_report_is_of_the_payment_that_was_made() {
    let refused = |code| Err(Wrong::Rule(code));
    assert_eq!(
        Funding::of([]).unwrap().named("pi_1"),
        refused("funding_webhook_target_not_ready")
    );
    let mut funding = paid();
    assert_eq!(
        funding.named("pi_else"),
        refused("funding_provider_reference_conflict")
    );
    let own = funding.reference().unwrap().to_owned();
    assert_eq!(funding.named(&own), Ok(()));
    assert!(funding.decided.is_empty());
}
