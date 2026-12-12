use super::{Endpoints, Error, Receipt, Session, source::Source, target::Target};
use crate::{LEASE, pass::pass};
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
        self.0
            .db
            .client()
            .execute(s, &[&ids[0], &ids[1], &f])
            .await
            .map_err(|_| Error::Lease)
            .and_then(|n| if n == 1 { Ok(()) } else { Err(Error::Lease) })
    }
}

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    if endpoints.catalog.role == endpoints.discovery.role
        || endpoints.catalog.role == endpoints.control.role
        || endpoints.discovery.role == endpoints.control.role
    {
        return Err(Error::Identity);
    }
    let source = Source(Session::open(endpoints.catalog).await?);
    let target = Session::open(endpoints.discovery).await?;
    let ctrl = Control(Session::open(endpoints.control).await?);
    let start = Instant::now();
    let now = || start.elapsed().as_millis() as u64;
    // If a control operation stalls, drop all three sessions, without issuing
    // a release. A timed-out target operation never returns to a pool.
    let result = tokio::time::timeout(
        Duration::from_secs(50),
        run_worker_lease_session(
            &ctrl,
            WorkerLeaseRequest {
                lease_name: LEASE,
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
                let mut target = match Target::new(target, &active).await {
                    Ok(t) => t,
                    Err(e) => return WorkerLeaseWork::Drained(Err(e)),
                };
                let r = tokio::time::timeout(
                    Duration::from_secs(40),
                    pass(
                        &source,
                        &mut target,
                        owner,
                        held.receipt().fencing_token,
                        &active,
                    ),
                )
                .await;
                match r {
                    Ok(out) if target.drained() => WorkerLeaseWork::Drained(out),
                    _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
                }
            },
        ),
    )
    .await
    .map_err(|_| Error::Drain)?
    .map_err(|_| Error::Lease)?;
    match result {
        WorkerLeaseSession::Contended => Ok(Receipt::Contended),
        WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::WorkFinished,
            work: Some(r),
            release: WorkerLeaseRelease::Attempted(Ok(())),
        } => r,
        WorkerLeaseSession::Held {
            release: WorkerLeaseRelease::WithheldUnconfirmedDrain,
            ..
        } => Err(Error::Drain),
        _ => Err(Error::Lease),
    }
}
