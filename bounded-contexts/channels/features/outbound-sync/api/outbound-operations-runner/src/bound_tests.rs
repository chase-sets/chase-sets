use crate::bound::{
    Claimant, Expiry, Fence, Found, Held, Member, Outcome, RAISE_HELD, RECHECK, Run, end, expire,
    kept, proves,
};
use serde_json::json;

const UNTIL: i64 = 1_000_000;
const AT: i64 = UNTIL + 60_000;

fn fence(n: i64) -> Fence {
    Fence {
        operation: format!("cop_{n}"),
        attempt: format!("coa_{n}"),
        generation: 2,
        sequence: n,
    }
}

fn claimant(kind: &str) -> Claimant {
    Claimant::of(Some(kind), Some("clm_1")).unwrap()
}

fn member(n: i64, kind: &str) -> Member {
    Member {
        fence: fence(n),
        kind: kind.into(),
        key: (kind != "refused").then(|| format!("sku-{n}")),
        condition: Some("Near Mint".into()),
    }
}

/// A run of one member of each kind, from a file import.
fn run(claimed_by: &str, state: &str) -> Run {
    Run {
        id: "csr_1".into(),
        revision: 1,
        reservation: "res_1".into(),
        claimant: claimant(claimed_by),
        lease_expires: UNTIL,
        state: state.into(),
        basis: "snapshot".into(),
        uploaded: state.starts_with("awaiting").then_some(UNTIL - 5_000),
        moved: false,
        live: None,
        whole: true,
        members: vec![
            member(1, "composed"),
            member(2, "already-satisfied"),
            member(3, "refused"),
        ],
    }
}

/// A run the seller's extension made from its own reading of Staged.
fn readback(state: &str) -> Run {
    Run {
        basis: "connector-readback".into(),
        moved: state == "awaiting-live-verification",
        ..run("connector", state)
    }
}

/// The operations of `run`, as its members were claimed, in another order.
fn held(run: &Run) -> Vec<Held> {
    let members = run.members.iter().rev();
    members
        .map(|member| Held {
            fence: member.fence.clone(),
            reservation: run.reservation.clone(),
            claimant: run.claimant.clone(),
            until: UNTIL,
        })
        .collect()
}

fn at(run: &Run) -> Option<Expiry> {
    expire(run, &held(run), AT, AT)
}

fn ends(run: &Run) -> Option<(&'static str, Vec<Outcome>)> {
    match at(run)? {
        Expiry::Ended => None,
        Expiry::Settled { to, outcomes } => {
            let fences: Vec<_> = outcomes.iter().map(|(fence, _)| fence.clone()).collect();
            let members: Vec<_> = run.members.iter().map(|m| m.fence.clone()).collect();
            assert_eq!(fences, members);
            Some((
                to,
                outcomes.into_iter().map(|(_, outcome)| outcome).collect(),
            ))
        }
    }
}

fn satisfied() -> Outcome {
    Outcome::Applied("tcgplayer:5:sku-2:9:Near Mint".into())
}

#[test]
fn a_run_that_was_never_sent_is_abandoned_and_one_that_may_have_been_is_unknown() {
    for by in ["connector", "manual"] {
        for state in ["composed", "claimed"] {
            let outcomes = vec![Outcome::Abandoned, satisfied(), Outcome::Refused];
            assert_eq!(ends(&run(by, state)), Some(("abandoned", outcomes)));
        }
        let outcomes = vec![Outcome::Unknown, satisfied(), Outcome::Refused];
        let run = run(by, "awaiting-verification");
        assert_eq!(ends(&run), Some(("application-unknown", outcomes)));
    }
}

/// What the extension read never proves a listing on Live by itself.
#[test]
fn a_readback_run_leaves_every_listing_it_sent_unknown() {
    let outcomes = vec![Outcome::Unknown, Outcome::Unknown, Outcome::Refused];
    for state in ["awaiting-verification", "awaiting-live-verification"] {
        let ended = Some(("application-unknown", outcomes.clone()));
        assert_eq!(ends(&readback(state)), ended);
    }
    // It is never recorded before its upload.
    assert_eq!(at(&readback("claimed")), None);
    let mut proven = readback("awaiting-live-verification");
    proven.live = Some(true);
    assert_eq!(at(&proven), None);
    // Only such a run is ever moved to Live.
    assert_eq!(at(&run("connector", "awaiting-live-verification")), None);
}

#[test]
fn a_run_that_ended_is_left_alone_once_its_members_can_be_told() {
    for state in [
        "applied",
        "validation-rejected",
        "application-unknown",
        "superseded",
        "stale-basis",
        "abandoned",
    ] {
        assert_eq!(at(&run("manual", state)), Some(Expiry::Ended), "{state}");
    }
    for (state, live, told) in [
        ("applied", Some(true), true),
        ("applied", Some(false), false),
        ("applied", None, false),
        ("staged-applied", None, true),
        ("application-unknown", Some(false), true),
        ("abandoned", None, false),
    ] {
        let run = Run {
            live,
            ..readback(state)
        };
        assert_eq!(at(&run), told.then_some(Expiry::Ended), "{state} {live:?}");
    }
    assert_eq!(at(&run("connector", "staged-applied")), None);
    let torn = Run {
        whole: false,
        ..run("manual", "applied")
    };
    assert_eq!(at(&torn), None);
}

#[test]
fn a_reservation_that_is_not_the_runs_is_refused() {
    let run = run("connector", "claimed");
    let whole = held(&run);
    let refused = |held: &[Held]| expire(&run, held, AT, AT).is_none();
    assert!(!refused(&whole));
    assert!(refused(&[]));
    assert!(refused(&whole[1..]));
    type Change = fn(&mut Held);
    let changes: [Change; 7] = [
        |held| held.fence.operation = "cop_9".into(),
        |held| held.fence.attempt = "coa_9".into(),
        |held| held.fence.generation += 1,
        |held| held.fence.sequence += 1,
        |held| held.reservation = "res_9".into(),
        |held| held.claimant.id = "clm_9".into(),
        |held| held.claimant.kind = "manual".into(),
    ];
    for (index, change) in changes.iter().enumerate() {
        for place in 0..whole.len() {
            let mut held = whole.clone();
            change(&mut held[place]);
            assert!(refused(&held), "{index} of {place}");
        }
    }
}

#[test]
fn the_evidence_must_fit_the_state() {
    let sent = run("connector", "awaiting-verification");
    let refused = |run: &Run, at: i64, clock: i64| expire(run, &held(run), at, clock).is_none();
    // The claim must have run out by the pass's instant, to the millisecond.
    assert!(!refused(&sent, UNTIL, AT));
    assert!(refused(&sent, UNTIL - 1, AT));
    // The run's own lease is held against the clock, unless a person claimed.
    assert!(!refused(&sent, AT, UNTIL));
    assert!(refused(&sent, AT, UNTIL - 1));
    assert!(!refused(&run("manual", "awaiting-verification"), AT, 0));
    assert!(!refused(&run("connector", "claimed"), AT, 0));
    // An upload belongs to a run that awaits its result, and to its claim.
    for (state, uploaded, fits) in [
        ("awaiting-verification", None, false),
        ("awaiting-verification", Some(UNTIL), true),
        ("awaiting-verification", Some(UNTIL + 1), false),
        ("claimed", Some(UNTIL - 5_000), false),
        ("claimed", None, true),
    ] {
        let run = Run {
            uploaded,
            ..run("manual", state)
        };
        assert_eq!(!refused(&run, AT, AT), fits, "{state} {uploaded:?}");
    }
}

#[test]
fn a_claimant_is_a_connector_or_a_person() {
    assert_eq!(
        claimant("manual").json(),
        json!({ "claimantKind": "manual", "claimantId": "clm_1" })
    );
    for (kind, id) in [
        (Some("inline"), Some("clm_1")),
        (None, Some("clm_1")),
        (Some("manual"), Some("")),
        (Some("manual"), None),
    ] {
        assert_eq!(Claimant::of(kind, id), None);
    }
}

#[test]
fn an_outcome_reads_as_the_incumbent_writes_it() {
    let listing = "tcgplayer:5:sku-2:9:Near Mint";
    let applied = json!({ "kind": "succeeded", "externalListingId": listing });
    for (outcome, stored) in [
        (satisfied(), json!({ "kind": "applied", "result": applied })),
        (
            Outcome::Refused,
            json!({ "kind": "rejected", "code": "validation" }),
        ),
        (Outcome::Unknown, json!({ "kind": "outcome-unknown" })),
        (
            Outcome::Abandoned,
            json!({ "kind": "abandoned", "reason": "released" }),
        ),
    ] {
        assert_eq!(outcome.json(), stored);
    }
    assert_eq!(satisfied().result(), applied);
}

#[test]
fn only_a_staged_hold_outlives_an_abandoned_claim() {
    assert_eq!(kept(Some("staged-session")), Some("staged-session"));
    assert_eq!(kept(Some(RAISE_HELD)), Some(RAISE_HELD));
    assert_eq!(kept(Some(RECHECK)), None);
    assert_eq!(kept(Some("rate-limited")), None);
    assert_eq!(kept(None), None);
}

#[test]
fn a_person_ends_a_run_of_theirs_that_still_holds_what_it_was_made_of() {
    let ends = |run: &Run, held: &[Held], to: &str| end(run, held, to).is_some();
    for (state, to) in [
        ("claimed", "abandoned"),
        ("claimed", "validation-rejected"),
        ("awaiting-verification", "applied"),
        ("awaiting-verification", "application-unknown"),
    ] {
        let theirs = run("manual", state);
        assert!(ends(&theirs, &held(&theirs), to), "{state} {to}");
        assert!(!ends(&theirs, &held(&theirs)[1..], to), "{state} {to}");
        let extension = run("connector", state);
        assert!(!ends(&extension, &held(&extension), to), "{state} {to}");
        let torn = Run {
            whole: false,
            ..run("manual", state)
        };
        assert!(!ends(&torn, &held(&torn), to), "{state} {to}");
    }
    for state in ["applied", "abandoned", "awaiting-live-verification"] {
        let over = run("manual", state);
        assert!(!ends(&over, &held(&over), "abandoned"), "{state}");
    }
    let claimed = run("manual", "claimed");
    assert!(!ends(&claimed, &held(&claimed), "claimed"));
}

/// An extension's run of one line to write and one listing that was as wanted already.
fn uploaded(state: &str) -> Run {
    let mut run = readback(state);
    run.members.pop();
    run
}

#[test]
fn an_upload_ends_as_what_was_found_proves() {
    let found = |is_applied, members| {
        Some(Found {
            is_applied,
            members,
        })
    };
    let run = uploaded("awaiting-verification");
    // The Staged inventory holds the one that was written.
    for (to, staged, lapsed, is) in [
        ("staged-applied", found(true, 1), false, true),
        ("staged-applied", found(true, 1), true, true),
        ("staged-applied", found(true, 2), false, false),
        ("staged-applied", found(false, 1), false, false),
        ("application-unknown", found(false, 1), false, true),
        ("application-unknown", found(true, 1), false, false),
        ("applied", found(true, 1), false, false),
        ("application-unknown", None, true, true),
        ("application-unknown", None, false, false),
        ("staged-applied", None, true, false),
        ("abandoned", None, true, false),
    ] {
        assert_eq!(
            proves(&run, to, staged, None, lapsed),
            is,
            "{to} {staged:?}"
        );
    }
    assert!(!proves(&run, "applied", None, found(true, 2), false));
    assert!(!proves(
        &run,
        "staged-applied",
        found(true, 1),
        found(true, 2),
        false
    ));
    for other in [
        Run {
            uploaded: None,
            ..run.clone()
        },
        Run {
            whole: false,
            ..run.clone()
        },
        Run {
            claimant: claimant("manual"),
            ..run.clone()
        },
        Run {
            basis: "snapshot".into(),
            ..run.clone()
        },
        uploaded("claimed"),
        uploaded("application-unknown"),
    ] {
        assert!(!proves(
            &other,
            "staged-applied",
            found(true, 1),
            None,
            false
        ));
    }
}

#[test]
fn a_move_ends_as_what_is_on_sale_proves() {
    let found = |is_applied, members| {
        Some(Found {
            is_applied,
            members,
        })
    };
    let run = uploaded("awaiting-live-verification");
    // Both listings are looked for, not only the one that was written.
    for (to, live, lapsed, is) in [
        ("applied", found(true, 2), false, true),
        ("applied", found(true, 1), false, false),
        ("applied", found(false, 2), false, false),
        ("application-unknown", found(false, 2), false, true),
        ("application-unknown", found(true, 2), false, false),
        ("staged-applied", found(true, 2), false, false),
        ("application-unknown", None, true, true),
        ("application-unknown", None, false, false),
        ("applied", None, true, false),
    ] {
        assert_eq!(proves(&run, to, None, live, lapsed), is, "{to} {live:?}");
    }
    assert!(!proves(
        &run,
        "applied",
        found(true, 1),
        found(true, 2),
        false
    ));
    for other in [
        Run {
            moved: false,
            ..run.clone()
        },
        Run {
            live: Some(false),
            ..run.clone()
        },
    ] {
        assert!(!proves(&other, "applied", None, found(true, 2), false));
    }
}
