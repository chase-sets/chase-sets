use crate::{ENDINGS, item, stream};
use chase_sets_auth_revocation_recovery_runner::{
    Refused,
    closing::{self, Home, MARKETPLACE, extend, lock_key, source},
    epoch::Source,
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Completion, Fault, Steps, Tally, run_steps_fenced},
};
use std::{
    num::NonZeroU32,
    sync::{Mutex, PoisonError},
    time::Duration,
};

const AUTH: &str = "auth";
/// Auth takes the name its store has, because a seeded database may hold several owners.
const HOME: Home = Home {
    context: AUTH,
    store: None,
};

/// The context a pass opens beside Auth, which the host names (`contexts::keep`) before the first.
pub const FURTHER: &[&str] = &[MARKETPLACE];

/// Closes what is left of sign-ins that have ended. Public so the host's registry reads its schedule.
pub struct ClosureRecovery;

impl ClosureRecovery {
    pub const SCHEDULE: Schedule = Schedule {
        name: "auth.session-closure-recovery",
        target: AUTH,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// `PAGE_KEYS`, `PASS_PAGES` and `PASS_FAILURES`.
pub(crate) const PAGE: usize = 2_000;
pub(crate) const PAGES: usize = 10;
pub(crate) const FAILURES: usize = 5;
/// No key is started later in a pass than this. One takes up to five transactions, each of which may wait.
const STARTING: Duration = Duration::from_secs(20);

/// `readPage`: the keys after `$1`, and whether each is still to be closed for a sign-in that has ended.
pub(crate) const KEYS: &str = "SELECT heads.key,
              history.record->>'kind' IN ('CLOSING', 'RECEIPT', 'BLOCKED')
                AND EXISTS (SELECT 1 FROM event_store_events AS events
                  WHERE events.stream_id = 'auth.session-' || substr(heads.key, 9)
                    AND events.event_type = ANY($2::text[])) AS open
       FROM event_configuration_journal_heads AS heads
       JOIN event_configuration_guard_history AS history USING (role, key, sequence)
       WHERE heads.role = 'source' AND heads.key > $1 AND heads.key LIKE 'session/%'
       ORDER BY heads.key
       LIMIT $3";
/// `readCanonicalCreation`: a sign-in is as old as its first event, and so is the first epoch of its key.
pub(crate) const FIRST: &str = "SELECT event_type, stream_version FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";
const STARTED: (&str, i64) = ("auth.session.started", 1);

/// The last key a pass of this process came to, so that the next one goes on from there and one key that keeps
/// failing holds back no other. Empty once all were looked at.
static AFTER: Mutex<String> = Mutex::new(String::new());

fn after() -> String {
    AFTER.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

fn go_on_from(key: &str) {
    key.clone_into(&mut AFTER.lock().unwrap_or_else(PoisonError::into_inner));
}

/// One leased pass of `auth.session-closure-recovery`.
///
/// Of the pass it returns, `due` counts the keys it was to close, `ran` those that are closed and `acted` those it
/// closed itself. `failed` names each other one by its digest.
pub async fn run_closure_recovery(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let recovery = async |steps: &mut Steps<'_>| recover(steps).await;
    run_steps_fenced(
        &ClosureRecovery::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        recovery,
    )
    .await
}

async fn recover(steps: &mut Steps<'_>) -> Result<Done, Error> {
    let mut closed = Vec::new();
    let mut failures = 0;
    'pass: for _ in 0..PAGES {
        let page = steps
            .on(AUTH, async |handler: &mut Handler<'_>| keys(handler).await)
            .await?;
        let is_last = page.len() < PAGE;
        for (key, is_open) in page {
            if failures == FAILURES || (is_open && steps.elapsed() >= STARTING) {
                break 'pass;
            }
            go_on_from(&key);
            if is_open {
                let ended = finish(steps, &key).await;
                failures += usize::from(matches!(ended, Err(Fault::Failed(_))));
                let is_over = matches!(ended, Err(Fault::Ends(_)));
                closed.push((item(&key), ended));
                if is_over {
                    break 'pass;
                }
            }
        }
        if is_last && failures < FAILURES {
            go_on_from("");
            break;
        }
    }
    let mut done = Tally::of(closed.len());
    for (item, ended) in closed {
        done.count(&item, ended)?;
    }
    if failures > 0 {
        // The incumbent goes on after one that failed, and says so at the end.
        steps.complete_as(Completion::Skip);
    }
    Ok(done.into())
}

/// The next page of keys.
async fn keys(handler: &mut Handler<'_>) -> Result<Vec<(String, bool)>, Error> {
    let keys = handler.prepare(KEYS).await?;
    let endings: &[&str] = &ENDINGS;
    let rows = handler
        .query(&keys, &[&after(), &endings, &(PAGE as i64)])
        .await?;
    rows.iter()
        .map(|row| {
            let key = row.try_get(0).map_err(|_| Error::State)?;
            // Nothing that is no kind of a record ever was open.
            let is_open: Option<bool> = row.try_get(1).map_err(|_| Error::State)?;
            Ok((key, is_open.unwrap_or(false)))
        })
        .collect()
}

/// `closeEndedSession`. Whether this pass closed it, or another worker had.
async fn finish(steps: &mut Steps<'_>, key: &str) -> Result<bool, Fault> {
    let pending = || Fault::Failed("closure-pending".into());
    let closing = steps
        .on(AUTH, async |handler: &mut Handler<'_>| {
            stands(handler, key).await
        })
        .await?;
    let Some(closing) = closing else {
        return Ok(false);
    };
    let may = |_: &Steps<'_>| Ok::<_, Fault>(());
    if !closing::close(steps, HOME, key, &closing, may).await? {
        return Err(pending());
    }
    let installed = steps
        .on(AUTH, async |handler: &mut Handler<'_>| {
            install(handler, key).await
        })
        .await?;
    installed.ok_or_else(pending)
}

/// How a key stands that is still closing.
async fn stands(handler: &mut Handler<'_>, key: &str) -> Result<Option<Source>, Error> {
    lock_key(handler, key).await?;
    let first = handler.prepare(FIRST).await?;
    let first = handler
        .query(&first, &[&stream(key).ok_or(Refused)?])
        .await?;
    let first = first.first().ok_or(Refused)?;
    let kind: &str = first.try_get(0).map_err(|_| Error::State)?;
    let version: i64 = first.try_get(1).map_err(|_| Error::State)?;
    if (kind, version) != STARTED {
        return Err(Refused.into());
    }
    let (_, source) = source(handler, HOME, key).await?;
    Ok(source.closing.then_some(source))
}

/// `installClosure`: the next epoch of the key begins. None while a store has yet to close it, and false where
/// another worker was first.
async fn install(handler: &mut Handler<'_>, key: &str) -> Result<Option<bool>, Error> {
    lock_key(handler, key).await?;
    let (mut journal, source) = source(handler, HOME, key).await?;
    if !source.closing {
        return Ok(Some(false));
    }
    if !source.pending().is_empty() {
        return Ok(None);
    }
    let record = source.applied_record();
    extend(handler, key, &mut journal, &source, record).await?;
    Ok(Some(true))
}
