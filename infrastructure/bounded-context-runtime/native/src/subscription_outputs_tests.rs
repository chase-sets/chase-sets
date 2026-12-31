//! `apply_to_outputs`: any number of events that append nothing share a transaction,
//! which ends with the first one that appends something.
use super::*;

fn reaction(outputs: &[i64], fails: &[(i64, &'static str)]) -> Target {
    Target {
        outputs: Some(outputs.to_vec()),
        fails: fails.iter().copied().collect(),
        ..Target::default()
    }
}

fn count(db: &Target, entry: &str) -> usize {
    db.log.iter().filter(|line| *line == entry).count()
}

/// The events each committed transaction applied, in order.
fn committed(db: &Target) -> Vec<Vec<i64>> {
    let mut all = Vec::new();
    let mut open = Vec::new();
    for line in &db.log {
        match line.split_once(' ') {
            Some(("applied", id)) => open.push(id.parse().unwrap()),
            _ if line == "commit" => all.push(std::mem::take(&mut open)),
            _ if line == "rollback" => open.clear(),
            _ => {}
        }
    }
    all.retain(|events| !events.is_empty());
    all
}

/// An event that appended is the last of its transaction.
fn outputs_end_theirs(db: &Target) -> bool {
    let outputs = db.outputs.as_ref().unwrap();
    committed(db).iter().all(|events| {
        let (_, before) = events.split_last().unwrap();
        !before.iter().any(|event| outputs.contains(event))
    })
}

const SIX: [&str; 6] = ["a", "b", "c", "d", "e", "f"];

#[test]
fn a_transaction_ends_right_after_the_first_event_that_appends() {
    let mut db = reaction(&[3, 4], &[]);
    let r = ready(run(&mut db, 0, rows(1, &SIX), 6)).unwrap();
    assert_eq!((r.processed, r.last_checkpointed_global_position), (6, 6));
    assert_eq!(committed(&db), [vec![1, 2, 3], vec![4], vec![5, 6]]);
    assert_eq!(db.cursors, [3, 4, 6]);
    let first = db.log.iter().take_while(|line| *line != "checkpoint 3");
    assert_eq!(
        first.collect::<Vec<_>>(),
        [
            "begin",
            "blocked?",
            "claim 1",
            "page 1",
            "applied 1",
            "claim 2",
            "page 2",
            "applied 2",
            "claim 3",
            "page 3",
            "applied 3",
            "commit"
        ]
    );
    assert_eq!(db.store.writes, [1, 2, 3, 4, 5, 6]);
}

#[test]
fn a_page_without_an_output_is_one_transaction_and_reads_past_what_it_does_not_handle() {
    let mut db = reaction(&[], &[]);
    db.blocked.insert("blocked".into());
    db.store.applied.insert("4".into());
    let page = rows(1, &["a", "unmatched", "blocked", "d", "e", "unmatched"]);
    let r = ready(run(&mut db, 0, page, 90)).unwrap();
    assert_eq!((r.processed, r.last_global_position), (6, 90));
    assert_eq!(count(&db, "begin"), 1);
    assert_eq!(
        (db.store.writes, db.store.deferred, db.cursors[0]),
        (vec![1, 5], vec![3], 6)
    );
}

#[test]
fn an_event_that_waits_is_tried_once_and_those_before_it_are_applied_without_it() {
    for at in [1, 3, 6] {
        let mut db = reaction(&[], &[(at, "wait")]);
        assert!(matches!(
            ready(run(&mut db, 0, rows(1, &SIX), 6)),
            Err(ApplySubscriptionPageError::Event(_))
        ));
        let before: Vec<_> = (1..at).collect();
        assert_eq!(db.store.writes, before);
        assert_eq!(count(&db, &format!("page {at}")), 1);
        assert_eq!(count(&db, &format!("individual {at}")), 0);
        assert_eq!(count(&db, &format!("transient {at}")), 1);
        // Together, not one by one.
        assert_eq!(committed(&db).len(), usize::from(at > 1));
        assert_eq!(db.cursors, Vec::from_iter((at > 1).then_some(at - 1)));
        // Once it need not wait, the next pass goes on from there.
        let rest = rows(at, &SIX[at as usize - 1..]);
        ready(run(&mut db, at - 1, rest, 6)).unwrap();
        assert_eq!(db.store.writes, [1, 2, 3, 4, 5, 6]);
    }
}

#[test]
fn a_failure_repeats_nothing_that_an_earlier_transaction_of_the_page_did() {
    let mut db = reaction(&[2], &[(4, "wait")]);
    ready(run(&mut db, 0, rows(1, &SIX), 6)).unwrap_err();
    let runs = |id: i64| count(&db, &format!("page {id}"));
    assert_eq!([runs(1), runs(2), runs(3), runs(4)], [1, 1, 2, 1]);
    assert_eq!(committed(&db), [vec![1, 2], vec![3]]);
    assert_eq!(db.cursors, [2, 3]);
}

#[test]
fn a_poison_event_quarantines_its_own_stream_and_the_rest_runs_one_by_one() {
    for at in [1, 3, 5] {
        let mut streams = SIX;
        streams[5] = streams[at as usize - 1];
        let mut db = reaction(&[], &[(at, "bad")]);
        let r = ready(run(&mut db, 0, rows(1, &streams), 6)).unwrap();
        assert_eq!((r.processed, r.last_checkpointed_global_position), (6, 6));
        let applied: Vec<_> = (1..6).filter(|event| *event != at).collect();
        assert_eq!(
            (db.store.writes.clone(), &db.store.deferred),
            (applied, &vec![6])
        );
        assert_eq!(count(&db, &format!("quarantine {at}")), 1);
        assert_eq!(count(&db, &format!("page {at}")), 1);
        for alone in at + 1..6 {
            assert_eq!(count(&db, &format!("individual {alone}")), 1);
        }
    }
}

/// As when another writer moved the stream it appends to, or a second event failed in the
/// repeat after a wait.
#[test]
fn a_failure_that_another_try_may_end_leaves_every_event_its_own_transaction() {
    for fails in [
        &[(3, "race")][..],
        &[(1, "race")],
        &[(3, "wait"), (1, "race")],
    ] {
        let mut db = reaction(&[], fails);
        ready(run(&mut db, 0, rows(1, &["a", "b", "c", "d"]), 4)).unwrap();
        assert_eq!(committed(&db), [vec![1], vec![2], vec![3], vec![4]]);
        assert_eq!(db.store.writes, [1, 2, 3, 4]);
        assert!(no_failure(&db));
    }
}

#[test]
fn what_stands_when_the_time_ends_is_kept_and_no_failure_is_recorded() {
    // Neither another event in the open transaction nor a third transaction.
    let mut db = reaction(&[], &[]);
    (db.page_starts, db.alone_starts) = (Some(0), Some(1));
    let r = ready(run(&mut db, 0, rows(1, &SIX), 90)).unwrap();
    assert_eq!((r.processed, r.last_global_position), (2, 2));
    assert_eq!(committed(&db), [vec![1], vec![2]]);
    // An event that the time ends, after an output and after none.
    for (outputs, at, stands) in [(&[1][..], 2, 1), (&[], 3, 2)] {
        let mut db = reaction(outputs, &[(at, "late"), (at, "late")]);
        let r = ready(run(&mut db, 0, rows(1, &SIX), 90)).unwrap();
        assert_eq!(
            (r.processed, r.last_global_position),
            (stands as u64, stands)
        );
        assert_eq!(db.cursors.last(), Some(&stands));
        assert!(no_failure(&db));
    }
    // With nothing before it there is nothing to keep.
    let mut db = reaction(&[], &[(1, "late"), (1, "late")]);
    ready(run(&mut db, 0, rows(1, &SIX), 90)).unwrap_err();
    assert!(db.cursors.is_empty() && db.store.writes.is_empty() && no_failure(&db));
}

#[test]
fn an_unanswered_commit_ends_the_pass_and_the_next_applies_nothing_twice() {
    let mut db = reaction(&[2], &[]);
    db.ambiguous = true;
    assert_eq!(
        ready(run(&mut db, 0, rows(1, &SIX), 6)),
        Err(ApplySubscriptionPageError::PageTransaction(
            PageTransactionError::CommitUnconfirmed("lost commit reply")
        ))
    );
    assert!(db.cursors.is_empty());
    db.ambiguous = false;
    ready(run(&mut db, 0, rows(1, &SIX), 6)).unwrap();
    assert_eq!(db.store.writes, [1, 2, 3, 4, 5, 6]);
}

/// The lease goes at every step there is, also after a wait and a poison event.
#[test]
fn a_lease_lost_anywhere_leaves_whole_transactions_and_the_next_pass_ends_the_same() {
    for fails in [&[][..], &[(4, "wait")], &[(4, "bad")]] {
        let mut lost = 0;
        for held in 0.. {
            let mut db = reaction(&[2, 5], fails);
            db.lease = Some(held);
            let result = ready(run(&mut db, 0, rows(1, &SIX), 6));
            assert!(outputs_end_theirs(&db), "{held}: {:?}", db.log);
            let checkpoint = db.cursors.last().copied().unwrap_or(0);
            let applied = |event: &i64| db.store.applied.contains(&event.to_string());
            assert!((1..=checkpoint).all(|event| applied(&event) || fails == [(event, "bad")]));
            if result.is_ok() || count(&db, "transient 4") == 1 && fails == [(4, "wait")] {
                break;
            }
            lost += 1;
            db.lease = None;
            db.fails.clear();
            let rest = rows(checkpoint + 1, &SIX[checkpoint as usize..]);
            if !rest.is_empty() {
                ready(run(&mut db, checkpoint, rest, 6)).unwrap();
            }
            let mut writes = db.store.writes.clone();
            writes.retain(|event| fails != [(*event, "bad")]);
            let every: Vec<_> = (1..=6).filter(|event| fails != [(*event, "bad")]).collect();
            assert_eq!(writes, every, "{held}: {:?}", db.log);
        }
        assert!(lost > 20, "{lost}");
    }
}
