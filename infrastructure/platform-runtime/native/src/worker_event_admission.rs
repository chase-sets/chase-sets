use std::collections::HashSet;

use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::worker_heartbeat::CONSUMED_EVENT_TYPES;

const ACTIVE_HEARTBEAT_MAX_AGE_MS: i64 = 60_000;
/// The statement of `readWorkerQuiesceCohort`: only the workers and the event types that can decide.
/// Heartbeats are kept for days and each lists hundreds of event types.
const COHORT_QUERY: &str = concat!(
    "SELECT now() AS snapshot_at, (SELECT quiesced_at FROM platform_worker_quiesces WHERE worker_kind = $1) ",
    "AS quiesced_at, COALESCE( ( SELECT jsonb_agg( jsonb_build_object( 'worker_id', heartbeat.worker_id, ",
    "'started_at', heartbeat.started_at, 'heartbeat_at', heartbeat.heartbeat_at, 'metadata', CASE WHEN ",
    "jsonb_typeof(heartbeat.metadata -> 'consumedEventTypes') = 'array' THEN jsonb_build_object( ",
    "'consumedEventTypes', ( SELECT COALESCE(jsonb_agg(consumed.event_type), '[]'::jsonb) FROM ",
    "jsonb_array_elements(heartbeat.metadata -> 'consumedEventTypes') AS consumed (event_type) WHERE ",
    "consumed.event_type <@ $2::jsonb ) ) ELSE '{}'::jsonb END ) ORDER BY heartbeat.started_at, ",
    "heartbeat.worker_id ) FROM platform_worker_heartbeats AS heartbeat WHERE heartbeat.worker_kind = $1 AND ",
    "( ( date_trunc('milliseconds', GREATEST(heartbeat.started_at, heartbeat.heartbeat_at)) < ( SELECT ",
    "date_trunc('milliseconds', quiesced_at) FROM platform_worker_quiesces WHERE worker_kind = $1 ) ) IS NOT ",
    "TRUE OR heartbeat.worker_id IN ( SELECT lease.owner_id FROM platform_control_leases AS lease WHERE ",
    "lease.expires_at > now() ) ) ), '[]'::jsonb ) AS workers, COALESCE( ( SELECT jsonb_agg(DISTINCT ",
    "lease.owner_id) FROM platform_control_leases AS lease WHERE lease.expires_at > now() ), '[]'::jsonb ) AS ",
    "lease_owner_ids"
);

#[derive(Debug)]
struct WorkerObservation {
    worker_id: String,
    // None represents an unreadable worker timestamp, never proof of retirement.
    started_ms: Option<i64>,
    heartbeat_ms: Option<i64>,
    metadata: Value,
}

#[derive(Debug)]
struct WorkerQuiesceCohort {
    snapshot_ms: i64,
    quiesced_ms: Option<i64>,
    workers: Vec<WorkerObservation>,
    lease_owner_ids: Vec<String>,
}

/// The control-plane query's one row. The transport decodes the two typed
/// timestamptz columns to epoch milliseconds and the aggregate columns as JSONB.
pub struct WorkerQuiesceRow {
    pub snapshot_at_ms: i64,
    pub quiesced_at_ms: Option<i64>,
    pub workers: Value,
    pub lease_owner_ids: Value,
}

#[derive(Debug)]
pub enum WorkerCohortReadError<E> {
    Transport(E),
    MissingSnapshot,
    UnreadableWorkers,
    UnreadableLeaseOwners,
}

impl<E: std::fmt::Display> std::fmt::Display for WorkerCohortReadError<E> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(error) => error.fmt(f),
            Self::MissingSnapshot => {
                f.write_str("Worker quiesce cohort query did not return its snapshot row.")
            }
            Self::UnreadableWorkers => {
                f.write_str("Worker quiesce cohort query returned unreadable workers.")
            }
            Self::UnreadableLeaseOwners => {
                f.write_str("Worker quiesce cohort query returned unreadable lease owners.")
            }
        }
    }
}

impl WorkerQuiesceRow {
    fn decode<E>(self) -> Result<WorkerQuiesceCohort, WorkerCohortReadError<E>> {
        use WorkerCohortReadError::{UnreadableLeaseOwners, UnreadableWorkers};
        let lease_owner_ids = self
            .lease_owner_ids
            .as_array()
            .ok_or(UnreadableLeaseOwners)?
            .iter()
            .map(|id| id.as_str().ok_or(UnreadableLeaseOwners).map(String::from))
            .collect::<Result<_, _>>()?;
        let Value::Array(values) = self.workers else {
            return Err(UnreadableWorkers);
        };
        let workers = values
            .into_iter()
            .map(|value| {
                let Value::Object(mut row) = value else {
                    return Err(UnreadableWorkers);
                };
                let Some(Value::String(worker_id)) = row.remove("worker_id") else {
                    return Err(UnreadableWorkers);
                };
                Ok(WorkerObservation {
                    worker_id,
                    started_ms: timestamp_ms(row.get("started_at")),
                    heartbeat_ms: timestamp_ms(row.get("heartbeat_at")),
                    metadata: row.remove("metadata").unwrap_or(Value::Null),
                })
            })
            .collect::<Result<_, _>>()?;
        Ok(WorkerQuiesceCohort {
            snapshot_ms: self.snapshot_at_ms,
            quiesced_ms: self.quiesced_at_ms,
            workers,
            lease_owner_ids,
        })
    }
}

fn timestamp_ms(value: Option<&Value>) -> Option<i64> {
    let value = OffsetDateTime::parse(value?.as_str()?, &Rfc3339).ok()?;
    i64::try_from(value.unix_timestamp_nanos().div_euclid(1_000_000)).ok()
}

pub struct EventConsumerRequirement<'a> {
    pub anchor: &'a str,
    pub required: &'a [&'a str],
}

#[derive(Debug, Eq, PartialEq)]
pub enum EventConsumerAdmission {
    Admitted,
    Refused(EventConsumerRefusal),
}

#[derive(Debug, Eq, PartialEq)]
pub enum EventConsumerRefusal {
    SwitchClosed,
    ControlPlaneUnavailable,
    WorkersNotQuiesced,
    RetiredWorkerHoldsLease(Vec<String>),
    WorkerWithoutCapability(Vec<String>),
    NoCapableWorker,
}

impl EventConsumerRefusal {
    pub fn reason(&self) -> &'static str {
        match self {
            Self::SwitchClosed => "switch_closed",
            Self::ControlPlaneUnavailable => "control_plane_unavailable",
            Self::WorkersNotQuiesced => "workers_not_quiesced",
            Self::RetiredWorkerHoldsLease(_) => "retired_worker_holds_lease",
            Self::WorkerWithoutCapability(_) => "worker_without_capability",
            Self::NoCapableWorker => "no_capable_worker",
        }
    }

    pub fn worker_ids(&self) -> Option<&[String]> {
        match self {
            Self::SwitchClosed | Self::ControlPlaneUnavailable => None,
            Self::RetiredWorkerHoldsLease(ids) | Self::WorkerWithoutCapability(ids) => Some(ids),
            Self::WorkersNotQuiesced | Self::NoCapableWorker => Some(&[]),
        }
    }
}

/// Load the current control-plane cohort on every admission attempt. Only the
/// fixed, parameterized snapshot read goes through the caller-owned authority.
pub async fn check_event_consumer_admission<E>(
    open: bool,
    requirement: &EventConsumerRequirement<'_>,
    query: Option<
        impl AsyncFnOnce(&'static str, [String; 2]) -> Result<Option<WorkerQuiesceRow>, E>,
    >,
) -> Result<EventConsumerAdmission, WorkerCohortReadError<E>> {
    use EventConsumerAdmission::Refused;
    use EventConsumerRefusal::*;
    if !open {
        return Ok(Refused(SwitchClosed));
    }
    let Some(query) = query else {
        return Ok(Refused(ControlPlaneUnavailable));
    };
    let mut asked = vec![requirement.anchor];
    asked.extend(requirement.required);
    let row = query(
        COHORT_QUERY,
        ["platform-worker".into(), json!(asked).to_string()],
    )
    .await
    .map_err(WorkerCohortReadError::Transport)?
    .ok_or(WorkerCohortReadError::MissingSnapshot)?;
    Ok(assess(&row.decode()?, requirement))
}

fn assess(
    cohort: &WorkerQuiesceCohort,
    requirement: &EventConsumerRequirement<'_>,
) -> EventConsumerAdmission {
    use EventConsumerAdmission::{Admitted, Refused};
    use EventConsumerRefusal::*;
    let Some(quiesced_ms) = cohort.quiesced_ms else {
        return Refused(WorkersNotQuiesced);
    };
    let (retired, running): (Vec<_>, Vec<_>) = cohort.workers.iter().partition(|worker| {
        worker.started_ms.is_some_and(|time| time < quiesced_ms)
            && worker.heartbeat_ms.is_some_and(|time| time < quiesced_ms)
    });
    let retired: HashSet<_> = retired
        .iter()
        .map(|worker| worker.worker_id.as_str())
        .collect();
    let mut seen = HashSet::new();
    let lease_holders: Vec<_> = cohort
        .lease_owner_ids
        .iter()
        .filter(|id| retired.contains(id.as_str()) && seen.insert(id.as_str()))
        .cloned()
        .collect();
    if !lease_holders.is_empty() {
        return Refused(RetiredWorkerHoldsLease(lease_holders));
    }

    let mut incapable = Vec::new();
    let mut active_capable = false;
    for worker in running {
        let Some(reported) = worker
            .metadata
            .get(CONSUMED_EVENT_TYPES)
            .and_then(Value::as_array)
        else {
            incapable.push(worker.worker_id.clone());
            continue;
        };
        let consumed: HashSet<_> = reported.iter().filter_map(Value::as_str).collect();
        if !consumed.contains(requirement.anchor) {
            continue;
        }
        if !requirement
            .required
            .iter()
            .all(|event_type| consumed.contains(event_type))
        {
            incapable.push(worker.worker_id.clone());
            continue;
        }
        active_capable |= worker.heartbeat_ms.is_some_and(|time| {
            cohort.snapshot_ms.saturating_sub(time) <= ACTIVE_HEARTBEAT_MAX_AGE_MS
        });
    }
    if !incapable.is_empty() {
        Refused(WorkerWithoutCapability(incapable))
    } else if active_capable {
        Admitted
    } else {
        Refused(NoCapableWorker)
    }
}
