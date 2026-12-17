use super::{
    Applied, Endpoint, Endpoints, Error, Projection, Receipt, Session, source::Source,
    target::Target,
};
use crate::{Replay, pass::pass};
use chase_sets_platform_runtime::{
    WorkerLeaseRelease, WorkerLeaseRequest, WorkerLeaseRow, WorkerLeaseSession, WorkerLeaseStop,
    WorkerLeaseStore, WorkerLeaseWork, run_worker_lease_session,
};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::time::{Duration, Instant};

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
    let config = P::REPLAY;
    fenced(
        config,
        endpoints,
        owner,
        async move |source, target, active, owner_id, token| {
            let mut target = match Target::new(target, active, projection).await {
                Ok(t) => t.with_source(source),
                Err(e) => return WorkerLeaseWork::Drained(Err(e)),
            };
            let r = tokio::time::timeout(
                config.pass_timeout,
                pass(source, &mut target, owner_id, token, active),
            )
            .await;
            match r {
                Ok(out) if target.drained() => {
                    WorkerLeaseWork::Drained(out.and_then(|(receipt, _)| {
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
    )
    .await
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
/// subscriptions each read their own source context. Every source role must
/// differ from the target and control roles.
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
    if !config.valid()
        || sources.is_empty()
        || sources
            .iter()
            .any(|s| s.role == target.role || s.role == control.role)
        || target.role == control.role
    {
        return Err(Error::Identity);
    }
    let mut source = Vec::with_capacity(sources.len());
    for endpoint in sources {
        source.push(Source(Session::open(*endpoint).await?));
    }
    let target = Session::open(target).await?;
    let ctrl = Control(Session::open(control).await?);
    let start = Instant::now();
    let now = || start.elapsed().as_millis() as u64;
    // If a control operation stalls, drop all three sessions, without issuing
    // a release. A timed-out target operation never returns to a pool.
    let result = tokio::time::timeout(
        config.pass_timeout.saturating_add(Duration::from_secs(10)),
        run_worker_lease_session(
            &ctrl,
            WorkerLeaseRequest {
                lease_name: config.lease,
                owner_id: owner,
                ttl_ms: 10_000,
                metadata: None,
            },
            1000,
            now,
            |ms| tokio::time::sleep(Duration::from_millis(ms)),
            std::future::pending(),
            async move |held| {
                let active = || held.is_active(now());
                work(
                    source.as_slice(),
                    target,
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
