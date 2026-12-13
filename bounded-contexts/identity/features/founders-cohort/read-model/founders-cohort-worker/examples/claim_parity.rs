use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_bounded_context_runtime::ApplicationEvent;
use chase_sets_identity_founders_cohort_worker::{
    FounderClaim, FounderCohortEvent, upsert_founder_claim,
};

#[path = "claim_parity/handback.rs"]
mod handback;

/// The probe never writes the account identifier. It checks that the native
/// binding is exactly the input account and reports this fixed token instead;
/// the parent binds its own copy of the account when it executes the statement.
const ACCOUNT_IS_INPUT: &str = "account:input";

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args == ["--hand-back"] {
        let Poll::Ready(Ok(())) =
            pin!(handback::replay_one_claim()).poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("fixture did not commit both transactions");
        };
        println!("outcome\tapplied-and-checkpointed");
        return;
    }
    let [
        id,
        stream,
        version,
        position,
        ty,
        account,
        number,
        act_type,
        act_id,
        at,
    ] = args.as_slice()
    else {
        panic!("expected one synthetic founder claim");
    };
    assert!(
        args.iter()
            .all(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control)),
        "invalid fixture field"
    );
    let event = FounderCohortEvent {
        envelope: ApplicationEvent {
            id,
            stream_id: stream,
            stream_version: version.parse().expect("stream version"),
            global_position: position.parse().expect("global position"),
            event_type: ty,
        },
        claim: Some(FounderClaim {
            account_id: account,
            founder_number: number.parse().expect("founder number"),
            qualifying_act_type: act_type,
            qualifying_act_id: act_id,
            claimed_at: at,
        }),
    };
    let future = upsert_founder_claim(&event, async |sql, bindings| {
        let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        let claim = bindings.claim;
        if claim.account_id != account.as_str() {
            return Err(());
        }
        println!(
            "{sql}\t{}\t{}\t{}\t{}\t{}\t{}",
            ACCOUNT_IS_INPUT,
            claim.founder_number,
            claim.qualifying_act_type,
            claim.qualifying_act_id,
            claim.claimed_at,
            bindings.last_stream_version,
        );
        Ok::<_, ()>(())
    });
    let Poll::Ready(Ok(())) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("fixture refused claim");
    };
}
