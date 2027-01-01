//! `ordering.interrupted-order-release` as the worker's host runs it: gives back what a confirm had claimed that stopped
//! before it made orders, where its buyer never asked again. It does what such a buyer's next confirm does, by the same
//! code, and makes no orders.

use crate::{
    NAME,
    changes::{Maker, Stop},
    checkout::{Came, Source, abandoned},
};
use chase_sets_api_mounts::{Caller, Commits, Failed as Broken};
use chase_sets_event_store::{Limits, Param, Pool, Type, column};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::{Done, Failed},
};
use chase_sets_projection_runner::postgres::{
    append::wakes,
    steps::{Completion, Steps, run_steps_fenced},
};
use std::{
    num::NonZeroU32,
    sync::{Mutex, PoisonError},
    time::Duration,
};

/// `abandonedAfterSeconds`: nobody waits here, so a confirm that is only slow has time for all of its sellers.
pub(crate) const ABANDONED_SECONDS: f64 = 1_800.0;
/// The `limit` the incumbent's pass has.
const BATCH: i64 = 100;
/// No claim is begun later than this.
const STARTING: Duration = Duration::from_secs(20);

/// One connection besides the job's own two.
const LIMITS: Limits = Limits {
    connections: 1,
    idle: Duration::from_secs(30),
    wait: Duration::from_secs(5),
    idle_transaction: Some(Duration::from_secs(8)),
};

pub(crate) const LIST: &str = "\
SELECT source_type, source_reference_id
       FROM ordering_order_source_claims
       WHERE status IN ('pending', 'compensating')
         AND updated_at <= clock_timestamp() - make_interval(secs => $1)
         AND ($2::text IS NULL OR (source_type, source_reference_id) > ($2::text, $3::text))
       ORDER BY source_type, source_reference_id
       LIMIT $4";

/// Public so the host's registry reads its schedule.
pub struct InterruptedOrders;

impl InterruptedOrders {
    pub const SCHEDULE: Schedule = Schedule {
        name: "ordering.interrupted-order-release",
        target: NAME,
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// A claim's kind of checkout and its name.
type Place = (String, String);

/// After which claim the next pass goes on, unless the last one came to the end. One that has to stay is found again,
/// and must not keep those after it from their turn.
static AFTER: Mutex<Option<Place>> = Mutex::new(None);

fn go_on_after(place: Option<Place>) {
    *AFTER.lock().unwrap_or_else(PoisonError::into_inner) = place;
}

/// One leased pass.
///
/// Of the pass it returns, `due` counts the claims it looked at, `ran` those that are gone or whose orders are made, and
/// `acted` those it gave back. `failed` names the others that could not be: what is missing from both is of a confirm
/// that still runs, or whose orders are there although its claim does not say so.
pub async fn run_interrupted_orders(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let url = target.url;
    let sweep = async |steps: &mut Steps<'_>| sweep(steps, url).await;
    let schedule = &InterruptedOrders::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, sweep).await
}

/// `createInterruptedOrderRelease`. Each claim is given back behind its own lock, so a second worker or a buyer who asks
/// again finds it gone or waits for it.
async fn sweep(steps: &mut Steps<'_>, url: &str) -> Result<Done, Error> {
    let mut db = Pool::new(url, LIMITS);
    if wakes(NAME) {
        db = db.waking(NAME);
    }
    let maker = system();
    let after = AFTER.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let claims = listed(&db, after).await.map_err(|_| Error::Database)?;
    let is_full = claims.len() as i64 == BATCH;
    let (mut due, mut ran, mut acted) = (0, 0, 0);
    let mut failed = Vec::new();
    for (kind, reference) in claims {
        if !steps.active() {
            return Err(Error::Lease);
        }
        if steps.elapsed() >= STARTING {
            return Ok(done([due, ran, acted], failed));
        }
        go_on_after(Some((kind.clone(), reference.clone())));
        due += 1;
        let source = Source {
            kind,
            reference,
            buyer: String::new(),
        };
        let came = match db.session().await {
            Ok(mut session) => abandoned(&mut session, &source, ABANDONED_SECONDS, &maker).await,
            Err(error) => Err(Broken::from(error).into()),
        };
        match came {
            Ok(Came::Gone) => ran += 1,
            Ok(Came::Released) => {
                ran += 1;
                acted += 1;
            }
            Ok(Came::Kept) => {}
            Err(stop) => {
                // The incumbent goes on with the others and throws at the end.
                steps.complete_as(Completion::Skip);
                failed.push(Failed {
                    item: named(&source.reference),
                    code: Some(why(&stop).into()),
                });
            }
        }
    }
    if !is_full {
        go_on_after(None);
    }
    Ok(done([due, ran, acted], failed))
}

fn done([due, ran, acted]: [u64; 3], failed: Vec<Failed>) -> Done {
    Done {
        pass: JobPass::Ran { due, ran, acted },
        failed,
        amounts: Vec::new(),
    }
}

async fn listed(db: &Pool, after: Option<Place>) -> Result<Vec<Place>, Broken> {
    let (kind, reference) = after.unzip();
    let of: [Param<'_>; 4] = [
        (&ABANDONED_SECONDS, Type::FLOAT8),
        (&kind, Type::TEXT),
        (&reference, Type::TEXT),
        (&BATCH, Type::INT8),
    ];
    let rows = db.session().await?.query(LIST, &of).await?;
    let claims = rows
        .iter()
        .map(|row| Ok((column(row, 0)?, column(row, 1)?)));
    claims.collect()
}

/// Who the incumbent's job says it is.
fn system() -> Maker {
    let caller = Caller {
        tenant_id: "tnt_identity".into(),
        user_id: "usr_identity_system".into(),
        account_id: "acc_identity_system".into(),
        permissions: Vec::new(),
    };
    Maker::new(&caller, None, Commits::default())
}

/// A short reason that is safe to log: nothing of what was stored is in it.
fn why(stop: &Stop) -> &'static str {
    match stop {
        Stop::Overtaken => "overtaken",
        Stop::Failed(_) => "not-stored",
        _ => "claim-unreadable",
    }
}

/// A checkout's name as the worker can read it in a job's reply.
fn named(reference: &str) -> String {
    let is_read = |of: char| of.is_ascii_alphanumeric() || matches!(of, '.' | '_' | '-');
    let name = reference.chars().take(128);
    name.map(|of| if is_read(of) { of } else { '.' }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_is_named_without_what_was_stored() {
        assert_eq!(named("chk_01HX-a.b"), "chk_01HX-a.b");
        assert_eq!(named("a b:\u{e9}"), "a.b..");
        for (stop, code) in [
            (Stop::Overtaken, "overtaken"),
            (Stop::Failed(Broken("secret".into())), "not-stored"),
            (Stop::threw("secret"), "claim-unreadable"),
        ] {
            assert_eq!(why(&stop), code);
        }
    }

    #[test]
    fn the_next_pass_goes_on_after_the_last_claim() {
        let place = || AFTER.lock().unwrap().clone();
        go_on_after(Some(("buy-now".into(), "chk_1".into())));
        assert_eq!(place(), Some(("buy-now".into(), "chk_1".into())));
        go_on_after(None);
        assert_eq!(place(), None);
    }
}
