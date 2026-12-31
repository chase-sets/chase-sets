use super::{
    Applied, Endpoint, Endpoints, Error, Projection, Receipt, Session,
    clock::Clock,
    member::{Boxed, Member},
    source::Source,
    target::Target,
};
use crate::{
    Replay,
    pass::{Left, pass},
};
use chase_sets_platform_runtime::{
    WorkerLeaseRelease, WorkerLeaseRequest, WorkerLeaseRow, WorkerLeaseSession, WorkerLeaseStop,
    WorkerLeaseStore, WorkerLeaseWork, run_worker_lease_session,
};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::{
    future::poll_fn,
    task::Poll,
    time::{Duration, Instant},
};

struct Control(Session);
impl WorkerLeaseStore for Control {
    type Error = Error;
    async fn acquire(
        &self,
        s: &'static str,
        ids: [&str; 3],
        v: &Value,
    ) -> Result<Option<WorkerLeaseRow>, Error> {
        self.0
            .db
            .client()
            .query_opt(s, &[&ids[0], &ids[1], &ids[2], v])
            .await
            .map_err(|_| Error::Lease)?
            .map(|r| {
                Ok(WorkerLeaseRow {
                    lease_name: r.try_get(0)?,
                    owner_id: r.try_get(1)?,
                    fencing_token: r.try_get(2)?,
                    expires_at_ms: r.try_get::<_, DateTime<Utc>>(3)?.timestamp_millis(),
                })
            })
            .transpose()
            .map_err(|_: tokio_postgres::Error| Error::Lease)
    }
    async fn renew(
        &self,
        s: &'static str,
        ids: [&str; 2],
        f: i64,
        ttl: &str,
    ) -> Result<u64, Error> {
        self.0
            .db
            .client()
            .execute(s, &[&ids[0], &ids[1], &f, &ttl])
            .await
            .map_err(|_| Error::Lease)
    }
    async fn release(&self, s: &'static str, ids: [&str; 2], f: i64) -> Result<(), Error> {
        // Clean up only our exact token. Check wall time at deletion, not at
        // statement start: waiting on a row lock can consume the remaining TTL.
        let sql = format!("{s} RETURNING expires_at > clock_timestamp()");
        let row = self
            .0
            .db
            .client()
            .query_one(&sql, &[&ids[0], &ids[1], &f])
            .await
            .map_err(|_| Error::Lease)?;
        match row.try_get::<_, bool>(0) {
            Ok(true) => Ok(()),
            _ => Err(Error::Lease),
        }
    }
}

pub async fn run_once<P: Projection>(
    projection: P,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    Ok(match run_fenced(projection, endpoints, owner).await? {
        None => Receipt::Contended,
        Some(pass) => Receipt::Applied {
            checkpoint: pass.checkpoint,
            processed: pass.processed,
        },
    })
}

/// None means contention. Capture the actual acquisition before release,
/// but only return the receipt once both drain and release are confirmed.
pub async fn run_fenced<P: Projection>(
    projection: P,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Option<Applied>, Error> {
    run(Member::of(&projection), endpoints, owner).await
}

fn run<'a>(
    member: Member<'a>,
    endpoints: Endpoints<'a>,
    owner: &'a str,
) -> Boxed<'a, Option<Applied>> {
    let config = member.replay;
    Box::pin(fenced(
        config,
        endpoints,
        owner,
        async move |source, target, active, owner_id, token| {
            let clock = Clock::new(config.pass_timeout);
            let mut target = match Target::new(target, active, member, &clock).await {
                Ok(t) => t.with_source(source),
                Err(e) => return WorkerLeaseWork::Drained(Err(e)),
            };
            let r = tokio::time::timeout_at(
                clock.backstop(),
                pass(source, &mut target, owner_id, token, active),
            )
            .await;
            match r {
                Ok(out) if target.drained() => {
                    WorkerLeaseWork::Drained(out.and_then(|(receipt, left)| {
                        if left == Left::Waits {
                            return Err(Error::Waiting);
                        }
                        let Receipt::Applied {
                            checkpoint,
                            processed,
                        } = receipt
                        else {
                            return Err(Error::State);
                        };
                        Ok(Applied {
                            owner_id: owner_id.to_owned(),
                            fencing_token: token,
                            checkpoint,
                            processed,
                        })
                    }))
                }
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    ))
}

/// Opens the three sessions and runs `work` while this owner holds the group
/// lease, with the acquired owner and fencing token. None means contention.
/// The result is returned only once both drain and release are confirmed.
pub(super) async fn fenced<T>(
    config: Replay,
    endpoints: Endpoints<'_>,
    owner: &str,
    work: impl AsyncFnOnce(
        &Source,
        Session,
        &dyn Fn() -> bool,
        &str,
        i64,
    ) -> WorkerLeaseWork<Result<T, Error>>,
) -> Result<Option<T>, Error> {
    fenced_sources(
        config,
        &[endpoints.source],
        endpoints.target,
        endpoints.control,
        owner,
        async move |sources: &[Source], session, active, owner_id, token| match sources {
            [source] => work(source, session, active, owner_id, token).await,
            _ => WorkerLeaseWork::Drained(Err(Error::Identity)),
        },
    )
    .await
}

/// `fenced` over one source session per endpoint, in order: a group's
/// subscriptions each read their own source context. Every role must differ
/// from the control role, and a source role from the target's, unless that
/// source is the target endpoint itself: a projection of its own context
/// reads and writes it under one role, as the incumbent does.
pub(super) async fn fenced_sources<T>(
    config: Replay,
    sources: &[Endpoint<'_>],
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    work: impl AsyncFnOnce(
        &[Source],
        Session,
        &dyn Fn() -> bool,
        &str,
        i64,
    ) -> WorkerLeaseWork<Result<T, Error>>,
) -> Result<Option<T>, Error> {
    if !config.valid() || sources.is_empty() || !separated(sources, target, control) {
        return Err(Error::Identity);
    }
    let read = sources.iter().map(|endpoint| async {
        let session = Session::open(*endpoint).await?;
        if super::sources_read_only() {
            session.read_only().await?;
        }
        Ok::<_, Error>(Source(session))
    });
    // At the same time, because the host's one turn waits for them. A pass holds them all
    // anyway, so this opens no more than it did one after another.
    let (source, target, control) = tokio::join!(
        together(read),
        Session::open(target),
        Session::open(control)
    );
    let source = source.into_iter().collect::<Result<Vec<_>, Error>>()?;
    let (target, control) = (target?, control?);
    held(
        config.lease,
        config.pass_timeout,
        control,
        owner,
        async move |_, active, owner_id, token| {
            work(source.as_slice(), target, active, owner_id, token).await
        },
    )
    .await
}

/// What each future gives, in their order, once all have ended. Those that succeeded are
/// dropped with the answer when another failed, so a failed open leaves no session.
async fn together<F: Future>(futures: impl IntoIterator<Item = F>) -> Vec<F::Output> {
    let mut running: Vec<_> = futures
        .into_iter()
        .map(|future| (Box::pin(future), None))
        .collect();
    poll_fn(|cx| {
        let mut ended = true;
        for (future, output) in &mut running {
            if output.is_none() {
                match future.as_mut().poll(cx) {
                    Poll::Ready(value) => *output = Some(value),
                    Poll::Pending => ended = false,
                }
            }
        }
        if ended {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
    running
        .into_iter()
        .filter_map(|(_, output)| output)
        .collect()
}

/// Runs `work` while this owner holds `lease` on the control session, which
/// `work` may also use. None means contention. The result is returned only
/// once both drain and release are confirmed.
pub(super) async fn held<T>(
    lease: &str,
    pass_timeout: Duration,
    control: Session,
    owner: &str,
    work: impl AsyncFnOnce(&Session, &dyn Fn() -> bool, &str, i64) -> WorkerLeaseWork<Result<T, Error>>,
) -> Result<Option<T>, Error> {
    let ctrl = Control(control);
    let start = Instant::now();
    let now = || start.elapsed().as_millis() as u64;
    // If a control operation stalls, drop every session, without issuing a
    // release. A timed-out target operation never returns to a pool.
    let result = tokio::time::timeout(
        pass_timeout.saturating_add(Duration::from_secs(10)),
        run_worker_lease_session(
            &ctrl,
            WorkerLeaseRequest {
                lease_name: lease,
                owner_id: owner,
                ttl_ms: 10_000,
                metadata: None,
            },
            1000,
            now,
            |ms| tokio::time::sleep(Duration::from_millis(ms)),
            std::future::pending(),
            async |held| {
                let active = || held.is_active(now());
                work(
                    &ctrl.0,
                    &active,
                    &held.receipt().owner_id,
                    held.receipt().fencing_token,
                )
                .await
            },
        ),
    )
    .await
    .map_err(|_| Error::Drain)?
    .map_err(|_| Error::Lease)?;
    match result {
        WorkerLeaseSession::Contended => Ok(None),
        WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::WorkFinished,
            work: Some(r),
            release: WorkerLeaseRelease::Attempted(Ok(())),
        } => r.map(Some),
        WorkerLeaseSession::Held {
            release: WorkerLeaseRelease::WithheldUnconfirmedDrain,
            ..
        } => Err(Error::Drain),
        _ => Err(Error::Lease),
    }
}

/// The control role is never a source or the target, and a source shares the
/// target's role only when it is the target endpoint: same server URL,
/// database and schema.
fn separated(sources: &[Endpoint<'_>], target: Endpoint<'_>, control: Endpoint<'_>) -> bool {
    let own_context = |s: &Endpoint<'_>| {
        s.url == target.url && s.database == target.database && s.schema == target.schema
    };
    target.role != control.role
        && sources
            .iter()
            .all(|s| s.role != control.role && (s.role != target.role || own_context(s)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at<'a>(url: &'a str, database: &'a str, role: &'a str, schema: &'a str) -> Endpoint<'a> {
        Endpoint {
            url,
            database,
            role,
            schema,
            database_comment: None,
        }
    }

    #[tokio::test]
    async fn opens_run_together_and_answer_in_their_order() {
        let ended = std::cell::RefCell::new(Vec::new());
        let open = |ms: u64, answer: Result<u64, u64>| {
            let ended = &ended;
            async move {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                ended.borrow_mut().push(ms);
                answer
            }
        };
        let answers = together([open(30, Ok(30)), open(10, Err(10)), open(20, Err(20))]).await;
        // The slowest is waited for although another failed before it.
        assert_eq!(*ended.borrow(), [10, 20, 30]);
        assert_eq!(answers, [Ok(30), Err(10), Err(20)]);
        assert_eq!(
            answers.into_iter().collect::<Result<Vec<_>, _>>(),
            Err(10),
            "the first in order"
        );
    }

    #[test]
    fn a_source_shares_the_target_role_only_as_the_target_endpoint() {
        let inventory = at("postgres://h/inventory", "inventory", "inventory", "public");
        let control = at("postgres://h/control", "control", "control", "public");
        let catalog = at("postgres://h/catalog", "catalog", "catalog", "public");
        // Distinct roles, and a projection of its own context.
        assert!(separated(&[catalog], inventory, control));
        assert!(separated(&[inventory], inventory, control));
        assert!(separated(&[catalog, inventory], inventory, control));
        // The target role reading anything other than the target endpoint.
        for other in [
            at("postgres://h/other", "inventory", "inventory", "public"),
            at("postgres://h/inventory", "other", "inventory", "public"),
            at("postgres://h/inventory", "inventory", "inventory", "other"),
        ] {
            assert!(!separated(&[other], inventory, control));
        }
        // The control role is never a source or the target.
        let as_control = at("postgres://h/control", "control", "inventory", "public");
        assert!(!separated(&[inventory], inventory, as_control));
        assert!(!separated(&[control], inventory, control));
        assert!(!separated(&[catalog, control], inventory, control));
    }
}
