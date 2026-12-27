//! A connection's run: taken under a lease of its own, and ended with what it
//! found.
use super::{acting, execute, get, iso, rows};
use crate::{
    Invalid,
    generation::{Generation, Resolution},
    history::{self, Counts, Ending, Event, Run, SNAPSHOT_SCHEMA, State},
};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_projection_runner::postgres::{Error, Handler, append::Decided};
use chrono::{DateTime, TimeDelta, Utc};
use serde_json::{Value, json};

/// How long a run keeps its connection to itself.
const LEASE_MS: i64 = 1_800_000;
/// The most events a history is read from.
pub(super) const TAIL: i64 = 10_000;

pub(crate) const CONNECTION: &str = "SELECT account_id,provider_key,environment,status
 FROM channel_connections WHERE connection_id=$1";
pub(crate) const KEPT: &str = "SELECT stream_version, schema_version, state
 FROM event_store_aggregate_snapshots
 WHERE stream_id = $1";
/// `createPostgresAggregateSnapshotStore`'s save: an older run's never replaces a
/// newer one's.
pub(crate) const KEEP: &str = "INSERT INTO event_store_aggregate_snapshots (stream_id, stream_version, schema_version, state, updated_at)
 VALUES ($1, $2, $3, $4, $5)
 ON CONFLICT (stream_id) DO UPDATE SET
   stream_version = EXCLUDED.stream_version,
   schema_version = EXCLUDED.schema_version,
   state = EXCLUDED.state,
   updated_at = EXCLUDED.updated_at
 WHERE EXCLUDED.stream_version > event_store_aggregate_snapshots.stream_version";
const EVENTS: &str = "SELECT stream_version, event_type, payload FROM event_store_events
 WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version LIMIT $3";
pub(crate) const BEGIN: &str = "INSERT INTO channel_reconciliation_state
   (connection_id,account_id,provider_key,environment,state,generation,revision,run_fingerprint,
    cadence_policy_revision,next_due_at,last_clean_run_at,counts,updated_at)
 VALUES ($1,$2,$3,$4,'idle',0,1,NULL,$5,$6,NULL,$7::jsonb,$6)
 ON CONFLICT (connection_id) DO NOTHING";
pub(crate) const HELD: &str = "SELECT generation,revision,state,run_fingerprint,lease_expires_at,cadence_policy_revision,drift_generation
 FROM channel_reconciliation_state WHERE connection_id=$1 FOR UPDATE";
pub(crate) const TAKE: &str =
    "UPDATE channel_reconciliation_state SET state='running',generation=$2,revision=revision+1,
   run_fingerprint=$3,lease_expires_at=$9,cadence_policy_revision=$4,updated_at=$5
 WHERE connection_id=$1 AND generation=$6 AND revision=$7 AND state=$8
   AND run_fingerprint IS NOT DISTINCT FROM $10
   AND lease_expires_at IS NOT DISTINCT FROM $11::timestamptz
 RETURNING revision";
pub(crate) const LOST: &str = "INSERT INTO channel_reconciliation_metrics
   (connection_id,account_id,run_generation,completed_at,run_state,clean,counts)
 VALUES ($1,$2,$3,$4,'bounded-unknown',false,$5::jsonb) ON CONFLICT DO NOTHING";
pub(crate) const FINISH: &str = "UPDATE channel_reconciliation_state SET state=$3,revision=revision+1,counts=$4::jsonb,lease_expires_at=NULL,
   next_due_at=$5,last_clean_run_at=CASE WHEN $11 THEN NULL WHEN $6 THEN $7 ELSE last_clean_run_at END,updated_at=$7,
   drift_generation=$10::jsonb
 WHERE connection_id=$1 AND generation=$2 AND revision=$8 AND state='running' AND run_fingerprint=$9";
pub(crate) const RESOLVE: &str = "INSERT INTO channel_reconciliation_attention_resolutions
   (connection_id,run_generation,fingerprint,resolution,resolved_at)
 VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING connection_id";
pub(crate) const RESOLVED: &str = "SELECT fingerprint=$3 AND resolution=$4 AS matches
 FROM channel_reconciliation_attention_resolutions
 WHERE connection_id=$1 AND run_generation=$2";
pub(crate) const OBSERVE: &str = "INSERT INTO channel_reconciliation_health_observations
   (source_work_id,source_attempt,result_ordinal,payload,occurred_at)
 VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT DO NOTHING RETURNING source_work_id";
pub(crate) const OBSERVED: &str =
    "SELECT payload=$4::jsonb AND occurred_at=$5::timestamptz AS matches
 FROM channel_reconciliation_health_observations
 WHERE source_work_id=$1 AND source_attempt=$2 AND result_ordinal=$3";
pub(crate) const MEASURE: &str = "INSERT INTO channel_reconciliation_metrics
   (connection_id,account_id,run_generation,completed_at,run_state,clean,counts)
 VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT DO NOTHING";

/// `readReconciliationConnection`, without the bindings that no run here reads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Connection {
    pub id: String,
    pub account: String,
    pub provider: String,
    pub environment: String,
    pub status: String,
}

/// A run this pass holds.
pub(super) struct Claim {
    pub run: Run,
    /// The revision of its row in `channel_reconciliation_state`.
    pub revision: i64,
    /// When it began, which everything it writes is dated.
    pub at: DateTime<Utc>,
}

/// What a run tells the connection's health: whether its Live exports can be
/// compared with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Observation {
    pub policy: String,
    pub evaluation: i64,
    pub fingerprint: String,
    pub usable: bool,
}

/// What a run ends with.
#[derive(Clone, Debug)]
pub(super) struct Outcome {
    pub state: State,
    pub counts: Counts,
    pub drift: Option<Generation>,
    /// It compared listings only, so nothing says when the connection last had no
    /// difference at all.
    pub listing_only: bool,
    pub health: Option<Observation>,
}

pub(super) async fn connection(
    handler: &Handler<'_>,
    id: &str,
) -> Result<Option<Connection>, Error> {
    let found = rows(handler, CONNECTION, &[&id]).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    Ok(Some(Connection {
        id: id.to_owned(),
        account: get(row, 0)?,
        provider: get(row, 1)?,
        environment: get(row, 2)?,
        status: get(row, 3)?,
    }))
}

fn stream(connection: &str) -> String {
    format!("channels.channel-reconciliation-{connection}")
}

/// `readCompleteStream`: a stream's events from this version on, unless it has
/// more than a history may.
pub(super) async fn events(
    handler: &Handler<'_>,
    stream: &str,
    from: i64,
) -> Result<Vec<Event>, Error> {
    let found = rows(handler, EVENTS, &[&stream, &from, &(TAIL + 1)]).await?;
    if found.len() as i64 > TAIL {
        return Err(Error::Handler);
    }
    let event = |(at, row): (usize, &tokio_postgres::Row)| {
        let event = Event {
            version: get(row, 0)?,
            kind: get(row, 1)?,
            payload: get(row, 2)?,
        };
        let follows = event.version == from + at as i64;
        follows.then_some(event).ok_or(Error::Handler)
    };
    found.iter().enumerate().map(event).collect()
}

/// `loadRunHistory`, from the state an earlier run kept when it can be used.
async fn history(handler: &Handler<'_>, connection: &Connection) -> Result<Run, Error> {
    let stream = stream(&connection.id);
    let kept = rows(handler, KEPT, &[&stream]).await?;
    let mut run = None;
    if let Some(row) = kept.first()
        && get::<i32>(row, 1)? == SNAPSHOT_SCHEMA
    {
        run = Run::from_snapshot(&connection.id, get(row, 0)?, &get(row, 2)?);
    }
    let run = run.unwrap_or_default();
    let events = events(handler, &stream, run.version + 1).await?;
    Ok(run.after(&connection.id, &connection.provider, &events)?)
}

/// `claimRun`: takes the connection for a run under this policy. None is one that
/// another run still holds. A run whose lease ran out is ended first, as one that
/// found nothing.
pub(super) async fn claim(
    handler: &mut Handler<'_>,
    connection: &Connection,
    policy: i64,
    at: DateTime<Utc>,
) -> Result<Option<Claim>, Error> {
    let before = history(handler, connection).await?;
    if before
        .lease
        .is_some_and(|lease| lease > at.timestamp_millis())
    {
        return Ok(None);
    }
    let (id, account) = (&connection.id, &connection.account);
    let none = json!(Counts::default());
    let began: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
        id,
        account,
        &connection.provider,
        &connection.environment,
        &policy,
        &at,
        &none,
    ];
    execute(handler, BEGIN, began).await?;
    let held = rows(handler, HELD, &[id]).await?;
    let row = held.first().ok_or(Error::State)?;
    let (generation, revision): (i64, i64) = (get(row, 0)?, get(row, 1)?);
    let state: String = get(row, 2)?;
    let fingerprint: Option<String> = get(row, 3)?;
    let held_until: Option<DateTime<Utc>> = get(row, 4)?;
    let drift: Option<Value> = get(row, 6)?;
    let same = generation == before.generation
        && json!(before.state) == json!(state)
        && fingerprint == before.fingerprint
        && Generation::read(&drift.unwrap_or_default())? == before.drift
        && held_until.map(|until| until.timestamp_millis()) == before.lease
        && (before.generation == 0 || get::<i64>(row, 5)? == before.policy);
    if !same {
        return Err(Error::Handler);
    }

    let next = generation + 1;
    let digest = history::fingerprint(id, next, policy);
    let lease = at + TimeDelta::milliseconds(LEASE_MS);
    let taken: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
        id,
        &next,
        &digest,
        &policy,
        &at,
        &generation,
        &revision,
        &state,
        &lease,
        &fingerprint,
        &held_until,
    ];
    let taken = rows(handler, TAKE, taken).await?;
    let revision = get(taken.first().ok_or(Error::Database)?, 0)?;
    let (now, until) = (iso(at)?, iso(lease)?);
    let mut events = Vec::with_capacity(3);
    if before.lease.is_some() {
        events.push(Decided {
            kind: history::FINISHED,
            payload: json!({
                "connectionId": id, "generation": generation, "runFingerprint": fingerprint,
                "state": State::BoundedUnknown, "counts": none, "clean": false, "completedAt": now,
            }),
        });
        execute(handler, LOST, &[id, account, &generation, &at, &none]).await?;
    }
    events.push(Decided {
        kind: history::DUE,
        payload: json!({
            "connectionId": id, "generation": next, "runFingerprint": digest,
            "cadencePolicyRevision": policy, "dueAt": now,
        }),
    });
    events.push(Decided {
        kind: history::STARTED,
        payload: json!({
            "connectionId": id, "generation": next, "runFingerprint": digest,
            "cadencePolicyRevision": policy, "startedAt": now, "leaseExpiresAt": until,
        }),
    });
    let (context, stream) = (acting(account), stream(id));
    handler
        .append(&context, &stream, before.version, &events)
        .await?;
    let run = Run {
        version: before.version + events.len() as i64,
        generation: next,
        state: State::Running,
        fingerprint: Some(digest),
        lease: Some(lease.timestamp_millis()),
        policy,
        drift: before.drift,
    };
    Ok(Some(Claim { run, revision, at }))
}

/// `finishRun` but for the state it keeps for the next one (see `keep`): the run
/// as it ended.
pub(super) async fn finish(
    handler: &mut Handler<'_>,
    connection: &Connection,
    claim: &Claim,
    cadence_ms: i64,
    outcome: &Outcome,
) -> Result<Run, Error> {
    let Claim { run, revision, at } = claim;
    let (id, generation, fingerprint) = (&connection.id, run.generation, &run.fingerprint);
    let Ending {
        events,
        drift: left,
    } = Ending::of(
        id,
        run,
        outcome.state,
        &outcome.counts,
        &iso(*at)?,
        outcome.drift.clone(),
    );
    let (state, counts) = (json!(outcome.state), json!(outcome.counts));
    let state = state.as_str().ok_or(Error::State)?;
    let drift = json!(left);
    let due = *at + TimeDelta::milliseconds(cadence_ms);
    let ended: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
        id,
        &generation,
        &state,
        &counts,
        &due,
        &false,
        at,
        revision,
        fingerprint,
        &drift,
        &outcome.listing_only,
    ];
    // Another run holds the connection now, so this one's work is not its result.
    if execute(handler, FINISH, ended).await? != 1 {
        return Err(Error::Database);
    }
    if let Some(drift) = &left
        && let Some(resolution) = drift.resolution
    {
        resolve(handler, id, drift, resolution, *at).await?;
    }
    if let Some(health) = &outcome.health {
        observe(handler, id, generation, health, *at).await?;
    }
    let measured: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
        id,
        &connection.account,
        &generation,
        at,
        &state,
        &false,
        &counts,
    ];
    execute(handler, MEASURE, measured).await?;
    let events = events
        .into_iter()
        .map(|(kind, payload)| Decided { kind, payload });
    let events: Vec<Decided> = events.collect();
    let (context, stream) = (acting(&connection.account), stream(id));
    handler
        .append(&context, &stream, run.version, &events)
        .await?;
    Ok(Run {
        version: run.version + events.len() as i64,
        state: outcome.state,
        lease: None,
        drift: left,
        ..run.clone()
    })
}

/// `saveRunSnapshot`: the next run reads this instead of the whole history. The
/// incumbent goes on without it, so its caller may too.
pub(super) async fn keep(
    handler: &Handler<'_>,
    connection: &str,
    run: &Run,
    now: DateTime<Utc>,
) -> Result<(), Error> {
    let state = run.snapshot().ok_or(Error::State)?;
    let (stream, version) = (stream(connection), run.version);
    let kept: &[&(dyn tokio_postgres::types::ToSql + Sync)] =
        &[&stream, &version, &SNAPSHOT_SCHEMA, &state, &now];
    execute(handler, KEEP, kept).await.map(drop)
}

/// `writeAttentionResolution`.
async fn resolve(
    handler: &Handler<'_>,
    connection: &str,
    drift: &Generation,
    resolution: Resolution,
    at: DateTime<Utc>,
) -> Result<(), Error> {
    let resolution = json!(resolution);
    let resolution = resolution.as_str().ok_or(Error::State)?;
    let (generation, fingerprint) = (drift.generation, &drift.fingerprint);
    let resolved: &[&(dyn tokio_postgres::types::ToSql + Sync)] =
        &[&connection, &generation, fingerprint, &resolution, &at];
    if execute(handler, RESOLVE, resolved).await? == 1 {
        return Ok(());
    }
    let same = rows(handler, RESOLVED, &resolved[..4]).await?;
    let same = same.first().map_or(Ok(false), |row| get(row, 0))?;
    same.then_some(()).ok_or(Error::Handler)
}

/// `writeHealthObservation` of `mapChannelDriftToHealthObservation`. The next
/// delivery takes it to the connection's health.
async fn observe(
    handler: &Handler<'_>,
    connection: &str,
    generation: i64,
    health: &Observation,
    at: DateTime<Utc>,
) -> Result<(), Error> {
    let work = work(connection, generation, &health.policy);
    let payload = json!({
        "schemaVersion": "ChannelHealthObservation/v1", "sourceKind": "channel-reconciliation",
        "sourceWorkId": work, "sourceAttempt": 1, "resultOrdinal": 1,
        "policyRevision": health.policy, "evaluationGeneration": health.evaluation,
        "connectionId": connection, "reasonCode": "drift", "fingerprint": health.fingerprint,
        "outcome": if health.usable { "success" } else { "failure" }, "occurredAt": iso(at)?,
    });
    let observed: &[&(dyn tokio_postgres::types::ToSql + Sync)] =
        &[&work, &1_i32, &1_i32, &payload, &at];
    if execute(handler, OBSERVE, observed).await? == 1 {
        return Ok(());
    }
    let same = rows(handler, OBSERVED, observed).await?;
    let same = same.first().map_or(Ok(false), |row| get(row, 0))?;
    same.then_some(()).ok_or(Error::Handler)
}

/// The id of what a run tells the health of its connection.
fn work(connection: &str, generation: i64, policy: &str) -> String {
    sha256(&format!(
        "channel-reconciliation\0{connection}\0{generation}\0{policy}"
    ))
}

impl From<Invalid> for Error {
    fn from(_: Invalid) -> Self {
        Self::Handler
    }
}
