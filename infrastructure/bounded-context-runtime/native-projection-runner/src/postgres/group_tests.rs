use super::{MemberPass, Members, declared, deferred, halted, valid};
use crate::{
    Cascades, Fact, Replay,
    postgres::{Error, Handler, Projection},
};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

const fn member(source: &'static str, checkpoint: &'static str) -> Replay {
    Replay {
        subscription: "target.items",
        projection: "items",
        source,
        target: "target",
        version: 1,
        revision: 1,
        checkpoint,
        lease: "projection-group:target.items",
        event_types: &["a.b.c"],
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "rejected",
        interrupted: "interrupted",
    }
}

const ORDERING: Replay = member("ordering", "items:ordering:v1");
const PAYMENTS: Replay = member("payments", "items:payments:v1");

fn passed(blocked: i64) -> MemberPass {
    MemberPass {
        checkpoint_key: "items:ordering:v1",
        checkpoint: 0,
        processed: 0,
        blocked,
    }
}

#[test]
fn members_share_one_group_with_their_own_checkpoints() {
    assert!(valid(&[ORDERING, PAYMENTS], &[71, 72]));
    assert!(valid(&[ORDERING, PAYMENTS], &[71, 71]));
    assert!(!valid(&[], &[]));
    assert!(!valid(&[ORDERING, PAYMENTS], &[72, 71]), "manifest order");
    assert!(!valid(&[ORDERING, PAYMENTS], &[71]), "one order each");
    assert!(
        !valid(&[ORDERING, ORDERING], &[71, 72]),
        "one checkpoint each"
    );
    let other_lease = Replay {
        projection: "other",
        checkpoint: "other:payments:v1",
        lease: "projection-group:target.other",
        ..PAYMENTS
    };
    assert!(other_lease.valid());
    assert!(!valid(&[ORDERING, other_lease], &[71, 72]), "one group");
    let other_revision = Replay {
        revision: 2,
        ..PAYMENTS
    };
    assert!(
        !valid(&[ORDERING, other_revision], &[71, 72]),
        "one revision"
    );
    let other_deadline = Replay {
        pass_timeout: Duration::from_secs(41),
        ..PAYMENTS
    };
    assert!(
        !valid(&[ORDERING, other_deadline], &[71, 72]),
        "one deadline"
    );
    let invalid = Replay {
        checkpoint: "items:payments:v2",
        ..PAYMENTS
    };
    assert!(!valid(&[ORDERING, invalid], &[71, 72]), "each valid");
}

#[test]
fn a_blocked_order_stops_only_later_orders() {
    let orders = [20, 21, 21, 30];
    assert!(!halted(&orders, &[], 0));
    assert!(!halted(&orders, &[passed(0)], 1));
    assert!(halted(&orders, &[passed(1)], 1));
    // A blocked member does not stop the rest of its own order.
    assert!(!halted(&orders, &[passed(0), passed(2)], 2));
    assert!(halted(&orders, &[passed(0), passed(2), passed(0)], 3));
    assert!(!halted(&orders, &[passed(0), passed(0), passed(0)], 3));
}

/// One member, in a group whose sources are independent or not.
struct Of<const ORDER: u32, const INDEPENDENT: bool>;

impl<const ORDER: u32, const INDEPENDENT: bool> Projection for Of<ORDER, INDEPENDENT> {
    const REPLAY: Replay = if ORDER == 71 { ORDERING } else { PAYMENTS };
    const ORDER: u32 = ORDER;
    const INDEPENDENT: bool = INDEPENDENT;
    async fn apply(&self, _: &mut Handler<'_>, _: &Fact) -> Result<(), Error> {
        Ok(())
    }
}

#[test]
fn the_members_of_a_group_agree_on_whether_its_sources_are_independent() {
    type Pair<const A: bool, const B: bool> = (Of<71, A>, Of<72, B>);
    assert!(declared::<Pair<true, true>>() && declared::<Pair<false, false>>());
    assert!(!declared::<Pair<true, false>>() && !declared::<Pair<false, true>>());
    let independent = (Of::<71, true>, Of::<72, true>);
    assert!(independent.members().iter().all(|m| m.independent));
    let ordered = (Of::<71, false>, Of::<72, false>);
    assert!(ordered.members().iter().all(|m| !m.independent));
}

#[test]
fn a_spent_budget_defers_the_remaining_members() {
    let s = Duration::from_secs;
    let timeout = s(40);
    assert!(!deferred(s(5), s(5), timeout));
    // Half the deadline is spent.
    assert!(deferred(s(20), s(1), timeout));
    // Another member as long as the longest so far would not fit.
    assert!(deferred(s(15), s(13), timeout));
    assert!(!deferred(s(15), s(12), timeout));
}
