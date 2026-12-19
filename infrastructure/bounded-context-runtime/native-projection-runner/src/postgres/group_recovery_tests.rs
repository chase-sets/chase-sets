use super::{accumulate, spent};
use crate::postgres::MemberPass;
use std::time::Duration;

fn member(key: &'static str, checkpoint: i64, processed: u64, blocked: i64) -> MemberPass {
    MemberPass {
        checkpoint_key: key,
        checkpoint,
        processed,
        blocked,
    }
}

#[test]
fn rounds_add_up_per_member_and_keep_the_last_checkpoint() {
    let mut totals = Vec::new();
    accumulate(
        &mut totals,
        vec![member("a", 10, 4, 0), member("b", 7, 2, 1)],
    );
    accumulate(
        &mut totals,
        vec![member("a", 12, 2, 0), member("b", 9, 0, 0)],
    );
    assert_eq!(totals, vec![member("a", 12, 6, 0), member("b", 9, 2, 0)]);
}

#[test]
fn a_spent_budget_stops_after_the_round() {
    let s = Duration::from_secs;
    let timeout = s(40);
    assert!(!spent(s(5), s(5), timeout));
    assert!(spent(s(20), s(1), timeout));
    assert!(spent(s(15), s(13), timeout));
    assert!(!spent(s(15), s(12), timeout));
}
