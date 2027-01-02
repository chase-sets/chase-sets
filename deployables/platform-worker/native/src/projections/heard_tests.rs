use super::*;
use crate::jobs::JOBS;

fn heard(lines: &[Value]) -> (Heard, Vec<Said>) {
    let mut heard = Heard::default();
    let said = lines.iter().filter_map(|line| {
        let now = || "2027-01-01T00:00:00.000Z".to_owned();
        let taken = heard.group(&line.to_string(), now);
        taken.unwrap_or_else(|| panic!("{line} is not known"))
    });
    let said = said.collect();
    (heard, said)
}

fn looked() -> Value {
    json!({ "event": "looked" })
}

fn unread(contexts: &[&str]) -> Value {
    json!({ "event": "unread", "contexts": contexts })
}

fn refused(contexts: &[&str], misfits: &[&str]) -> Value {
    json!({ "event": "refused", "contexts": contexts, "misconfigured": misfits })
}

fn unverified(contexts: &[&str], misfits: &[&str]) -> Option<Unverified> {
    let texts = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect();
    Some(Unverified {
        contexts: texts(contexts),
        misconfigured: texts(misfits),
    })
}

#[test]
fn a_database_counts_as_reached_once_it_has_answered_passes_and_looks() {
    let steps = [
        (refused(&["auth", "ordering"], &["auth"]), None),
        (unread(&["pricing"]), None),
        (
            looked(),
            unverified(&["auth", "ordering", "pricing"], &["auth"]),
        ),
        (
            refused(&["auth"], &["auth"]),
            unverified(&["auth", "pricing"], &["auth"]),
        ),
        (unread(&[]), unverified(&["auth"], &["auth"])),
        (refused(&[], &[]), unverified(&[], &[])),
        // One that answered before does not count again.
        (refused(&["auth"], &["auth"]), unverified(&[], &[])),
        (unread(&["pricing"]), unverified(&[], &[])),
        (looked(), unverified(&[], &[])),
    ];
    let mut lines = Vec::new();
    for (line, expected) in steps {
        lines.push(line);
        assert_eq!(heard(&lines).0.unverified(), expected, "{lines:?}");
    }
}

#[test]
fn what_refuses_or_stays_unread_is_said_until_it_ends() {
    let (_, said) = heard(&[
        refused(&[], &[]),
        unread(&["auth"]),
        unread(&[]),
        unread(&[]),
        refused(&["auth"], &[]),
        refused(&[], &[]),
    ]);
    let contexts = || vec!["auth".to_owned()];
    let misfits = Vec::new();
    assert_eq!(
        said,
        [
            Said::Unread {
                contexts: contexts()
            },
            Said::UnreadNoMore,
            Said::Refused {
                contexts: contexts(),
                misfits
            },
            Said::RefusedNoMore,
        ]
    );
}

#[test]
fn a_group_is_degraded_until_it_has_recovered() {
    let failed = json!({
        "event": "failed", "group": "cart", "stage": "run", "cause": "database", "code": "40001",
    });
    let recovery = |outcome: &str, reason: Value| json!({ "event": "recovery", "group": "cart", "outcome": outcome, "reason": reason });
    let (known, said) = heard(&[failed.clone(), recovery("contended", Value::Null)]);
    assert_eq!(
        said[0],
        Said::Unconfirmed {
            group: "cart".into(),
            stage: "run".into(),
            cause: "database".into(),
            code: Some("40001".into()),
        }
    );
    assert_eq!(known.health()["status"], "recovering");
    let host = json!({
        "host": "discovery-cart-host", "status": "recovering", "recoveryAttempts": 1,
        "passFailures": 1, "lastOutcome": "contended", "lastChangedAt": "2027-01-01T00:00:00.000Z",
    });
    assert_eq!(known.health()["hosts"], json!([host]));
    let lines = [failed, recovery("failed", json!("It did not answer."))];
    assert_eq!(heard(&lines).0.health()["status"], "degraded");
    let (known, said) = heard(&[recovery("recovered", Value::Null)]);
    assert_eq!(known.health()["status"], "healthy");
    let outcome = Outcome::Recovered;
    let (group, reason) = ("cart".into(), None);
    assert_eq!(
        said,
        [Said::Recovery {
            group,
            outcome,
            reason
        }]
    );
}

#[test]
fn what_goes_well_is_known_and_not_said() {
    let told = |event: &str| json!({ "event": event, "group": "cart" });
    let (known, said) = heard(&[told("recovering"), told("completed")]);
    assert_eq!(
        (known.health()["status"].as_str(), said),
        (Some("healthy"), Vec::new())
    );
}

#[test]
fn only_a_pass_that_is_slow_or_failed_is_said() {
    let ran = |outcome: &str, ms: u64| json!({ "event": "ran", "group": "cart", "outcome": outcome, "runMs": ms, "processed": 3 });
    let (_, said) = heard(&[
        ran("applied", 9_999),
        ran("applied", 10_000),
        ran("failed", 5),
    ]);
    let times: Vec<u64> = said
        .iter()
        .map(|said| match said {
            Said::Slow {
                ms, processed: 3, ..
            } => *ms,
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(times, [10_000, 5]);
}

#[test]
fn a_group_is_confirmed_by_what_its_own_host_did() {
    let ran = |outcome: &str| json!({ "event": "ran", "group": "cart", "outcome": outcome, "runMs": 1, "processed": 0 });
    let recovery = |outcome: &str| json!({ "event": "recovery", "group": "cart", "outcome": outcome, "reason": null });
    let told = |event: &str| json!({ "event": event, "group": "cart" });
    let not = [
        told("completed"),
        ran("contended"),
        ran("failed"),
        recovery("contended"),
        recovery("recovered"),
        recovery("failed"),
    ];
    assert!(!heard(&not).0.is_confirmed("cart"));
    for served in [ran("applied"), told("recovering"), recovery("blocked")] {
        // Nothing that follows takes it back.
        let known = heard(&[&[served][..], &not].concat()).0;
        assert!(known.is_confirmed("cart"));
        assert!(!known.is_confirmed("search"));
    }
}

#[test]
fn a_group_has_its_turn_until_that_is_over() {
    let turn = |group: &str, over: bool| json!({ "event": "turn", "group": group, "over": over });
    let (heard, said) = heard(&[
        turn("cart", false),
        turn("search", false),
        turn("cart", true),
    ]);
    assert!(said.is_empty());
    assert!(heard.turning().iter().eq(["search"]));
}

#[test]
fn a_line_nobody_knows_is_none() {
    let now = String::new;
    for line in [
        "",
        "[]",
        "{}",
        r#"{"event":"other"}"#,
        r#"{"event":"failed","group":"cart"}"#,
        r#"{"event":"turn","group":"cart"}"#,
    ] {
        assert!(Heard::default().group(line, now).is_none(), "{line}");
        assert!(job(line, |_| None).is_none(), "{line}");
    }
}

fn ended(name: &str, reply: &str) -> Vec<Said> {
    let line = json!({ "event": "ended", "job": name, "token": "7", "reply": reply, "runMs": 12 });
    let is_lane = |name: &str| {
        JOBS.iter()
            .any(|job| job.name() == name && job.schedule.is_lane())
    };
    let interval = |name: &str| Some(if is_lane(name) { 1_000 } else { 60_000 });
    job(&line.to_string(), interval).expect("a known line")
}

#[test]
fn a_job_says_what_it_did_and_what_failed() {
    let (name, lane) = ("ordering.payment-dispute-lost", crate::jobs::PROMOTING);
    for reply in ["not-due", "contended", "failed"] {
        assert_eq!(ended(name, reply), []);
    }
    let ran = |job: &str, counts, amounts: &str, alarms| Said::JobRan {
        job: job.into(),
        counts,
        ms: 12,
        amounts: amounts.into(),
        alarms,
    };
    // One that looks every second is quiet while it finds nothing.
    assert_eq!(ended(lane, "ran 0 0 0"), []);
    assert_eq!(ended(name, "ran 0 0 0"), [ran(name, [0; 3], "", false)]);
    let item = |item: &str, code: Option<&str>| Said::JobItemFailed {
        job: lane.into(),
        item: item.into(),
        code: code.map(Into::into),
    };
    assert_eq!(
        ended(lane, "ran 3 1 1 a.1=40001 b=-"),
        [
            item("a.1", Some("40001")),
            item("b", None),
            ran(lane, [3, 1, 1], "", false)
        ]
    );
}

#[test]
fn a_job_that_found_trouble_says_so() {
    let (liability, payouts) = (
        "settlement.liability-reconciliation",
        "settlement.payout-reconciliation",
    );
    let alarms = |said: &[Said]| matches!(said, [Said::JobRan { alarms: true, .. }]);
    assert!(alarms(&ended(liability, "ran 1 1 1 shortfallAmount:3.00")));
    assert!(!alarms(&ended(liability, "ran 1 1 0")));
    let warns = |reply: &str| match ended(payouts, reply).as_slice() {
        [Said::JobRan { .. }] => None,
        [Said::JobRan { .. }, Said::JobWarns { kind, amounts, .. }] => {
            Some((*kind, amounts.clone()))
        }
        other => panic!("{other:?}"),
    };
    assert_eq!(warns("ran 2 2 1 waitingAmount:0.00"), None);
    let kind = "settlement.payout-review-attention";
    let amounts = "waitingAmount:2.00 otherAmount:0.00";
    assert_eq!(
        warns(&format!("ran 2 2 1 {amounts}")),
        Some((kind, amounts.into()))
    );
}

#[test]
fn the_jobs_schedule_is_read_whole() {
    let said = |line: Value| job(&line.to_string(), |_| None).expect("a known line");
    assert_eq!(said(looked()), []);
    assert_eq!(said(json!({ "event": "began", "job": "a" })), []);
    assert_eq!(
        said(json!({ "event": "due", "read": false })),
        [Said::Due(false)]
    );
    assert_eq!(
        said(json!({ "event": "lost", "job": "a" })),
        [Said::JobLeaseLost { job: "a".into() }]
    );
    let failed = json!({ "event": "failed", "job": "a", "token": null, "message": "It failed." });
    let (job, words) = ("a".into(), "It failed.".into());
    assert_eq!(said(failed), [Said::JobFailed { job, words }]);
}
