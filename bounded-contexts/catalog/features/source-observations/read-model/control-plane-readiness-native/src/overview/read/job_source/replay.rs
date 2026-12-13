//! Integration-job event history after the host has enforced Catalog view.
//! The host supplies the existing Catalog read capability and owns leasing,
//! waiting and HTTP. This module cannot open a connection or mount a route.

use chase_sets_durable_job_stream::{
    EventHistory, EventHistoryError, ReadEventPage, StoredJobEvent,
};
use chase_sets_platform_runtime::DurableJobReadConnection;
use serde::Deserialize;
use serde_json::{from_str, value::RawValue};

use super::{IntegrationJobReads, JobScope, ReadFailure, Row, decoded};

const EVENTS: &str = "catalog_source_observation_integration_job_events";

mod pump;
pub use pump::{IntegrationReplayIo, StreamFailure};

pub struct IntegrationReplay<'request> {
    job_id: &'request str,
    scope: &'request JobScope,
    reads: IntegrationJobReads,
}

#[derive(Debug)]
pub enum HistoryFailure<E> {
    Query(EventHistoryError<E>),
    InvalidSnapshot,
}

impl<'request> IntegrationReplay<'request> {
    /// Use the exact detail admission before exposing history. A missing,
    /// foreign or uninstalled job never yields a replay handle.
    pub async fn admit<C: DurableJobReadConnection<Row = Row>>(
        reads: &IntegrationJobReads,
        connection: C,
        job_id: &'request str,
        scope: &'request JobScope,
        now_ms: impl FnMut() -> i128,
    ) -> Result<Option<Self>, ReadFailure<C::Error>> {
        let detail = reads.detail(connection, job_id, scope, now_ms).await?;
        Ok(detail.map(|_| Self {
            job_id,
            scope,
            reads: *reads,
        }))
    }

    pub fn connection_key(&self) -> String {
        let (_, account, user) = self.scope.bindings();
        format!("account:{account}:user:{user}")
    }

    pub async fn read_page<R: ReadEventPage<Snapshot = Box<RawValue>>>(
        &self,
        connection: &mut R,
        after_sequence: u64,
    ) -> Result<Vec<StoredJobEvent<Box<RawValue>>>, HistoryFailure<R::Error>> {
        let history = EventHistory::new(EVENTS).expect("fixed Catalog event table");
        let rows = history
            .list(connection, self.job_id, after_sequence)
            .await
            .map_err(HistoryFailure::Query)?;
        rows.into_iter()
            .map(|mut row| {
                if row.event_name.contains(['\r', '\n']) {
                    return Err(HistoryFailure::InvalidSnapshot);
                }
                if let Some(snapshot) =
                    decoded(&row.snapshot).map_err(|_| HistoryFailure::InvalidSnapshot)?
                {
                    row.snapshot = snapshot;
                }
                let identity: Identity =
                    from_str(row.snapshot.get()).map_err(|_| HistoryFailure::InvalidSnapshot)?;
                if identity.job_id != self.job_id
                    || !matches!(
                        identity.status.as_str(),
                        "queued" | "running" | "completed" | "failed"
                    )
                {
                    return Err(HistoryFailure::InvalidSnapshot);
                }
                Ok(row)
            })
            .collect()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    job_id: String,
    status: String,
}

#[cfg(test)]
mod tests;
