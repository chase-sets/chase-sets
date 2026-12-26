mod drift;

pub use drift::{Standing, Told, submit_drift};

use crate::{
    Connection, Invalid,
    health::{
        LIVENESS, Observation, Outcome, Policy, Reason, Source, State, digest, identity, millis,
        revision, rollup,
    },
    liveness::{Authority, Heartbeat, evaluate, happened},
    observed,
};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::{Context, Decided, now},
    job::{Job, run_job_fenced},
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
};
use serde_json::json;
use std::num::NonZeroU32;
use std::time::Duration;
use tokio_postgres::{Row, types::ToSql};

/// The most connections each of a pass's two lists holds, the incumbent's own.
pub(crate) const LIMIT: i64 = 100;

/// Connections whose connector is late and has no open reason yet
/// (`listConnectorLivenessCandidates`, past those already open).
pub(crate) const LATE: &str = r#"SELECT a.connection_id FROM channel_connector_liveness_authority a
     JOIN channel_connections c ON c.connection_id=a.connection_id
     WHERE c.status='active' AND a.live_pairing_id IS NOT NULL AND a.last_seen_at IS NOT NULL
       AND a.heartbeat_due_at <= $1::text::timestamptz
       AND NOT EXISTS (
         SELECT FROM channel_connection_health h CROSS JOIN LATERAL jsonb_array_elements(h.reasons) reason
         WHERE h.connection_id=a.connection_id AND reason->>'reasonCode'='connector-liveness'
           AND reason->>'state'<>'closed')
     ORDER BY a.heartbeat_due_at,a.connection_id LIMIT $2"#;

/// Connections with an open reason whose connector polled again or whose
/// pairing changed, beside those `LATE` listed.
pub(crate) const CHANGED: &str = r#"SELECT h.connection_id FROM channel_connection_health h
       JOIN channel_connections c USING (connection_id)
       CROSS JOIN LATERAL jsonb_array_elements(h.reasons) reason
       LEFT JOIN channel_connector_liveness_authority a ON a.connection_id=h.connection_id
       WHERE h.connection_id <> ALL ($1) AND h.reasons @> '[{"reasonCode":"connector-liveness","state":"failing"}]'::jsonb
         AND c.status IN ('active','pending-setup') AND reason->>'reasonCode'='connector-liveness'
         AND reason->>'state'<>'closed'
         AND (a.connection_id IS NULL OR a.live_pairing_id IS DISTINCT FROM reason->>'fingerprint'
           OR a.heartbeat_revision IS DISTINCT FROM ((reason->'opening'->>'sourceWorkId')::jsonb->>3)::bigint)
       ORDER BY h.connection_id LIMIT $2"#;

// Pairing and intake writers take their locks in this order: the connection's
// stream, its row, its authority, its health.
pub(crate) const LOCK_STREAM: &str =
    "SELECT stream_id FROM event_store_streams WHERE stream_id=$1 FOR UPDATE";
pub(crate) const HAS_AUTHORITY: &str =
    "SELECT connection_id FROM channel_connector_liveness_authority WHERE connection_id=$1";
pub(crate) const LOCK_CONNECTION: &str =
    "SELECT connection_id FROM channel_connections WHERE connection_id=$1 FOR SHARE";
const AUTHORITY: &str = "SELECT c.status, a.live_pairing_id, a.heartbeat_revision,
       (extract(epoch FROM date_trunc('milliseconds', a.last_seen_at)) * 1000)::bigint,
       a.served_poll_window_seconds, a.served_policy_identity
     FROM channel_connector_liveness_authority a
     JOIN channel_connections c ON c.connection_id=a.connection_id
     WHERE a.connection_id=$1 FOR SHARE OF a";
/// The rows of a projection being rebuilt say nothing about a connection.
const READY: &str = "SELECT FROM event_projection_group_generations
     WHERE target_context_name='channels' AND projection_name='channel-connection-projection' AND state='active'";
pub(crate) const LOCK_POLICY: &str = "LOCK TABLE platform_policy_documents IN SHARE MODE";
pub(crate) const POLICY_SOURCE: &str = "SELECT
       to_char(d.effective_until AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
       to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
       (SELECT h.event_id FROM platform_policy_document_history h
        WHERE h.document_id = d.document_id ORDER BY h.history_id DESC LIMIT 1)
     FROM platform_policy_documents d WHERE d.document_id = $1";
const HEALTH: &str = "SELECT policy_revision, evaluation_generation, reasons::text, observed_at
     FROM channel_connection_health WHERE connection_id = $1 FOR UPDATE";
/// The stored state, which the incumbent reads rather than rolls up from its reasons.
pub(crate) const HEALTH_STATE: &str =
    "SELECT state FROM channel_connection_health WHERE connection_id = $1";
/// `readHealthSnapshot`'s states (`channelHealthStates`).
const STATES: [&str; 4] = ["unknown", "healthy", "degraded", "failing"];
/// The revision a connection is given while no health policy can be read.
const UNREADABLE: &str = "0000000000000000000000000000000000000000000000000000000000000000";
pub(crate) const OPENED_FOR: &str = "SELECT tenant_id,for_account_id FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version LIMIT 1";
pub(crate) const CREATE_HEALTH: &str = "INSERT INTO channel_connection_health (connection_id, account_id, policy_revision, evaluation_generation, state, reasons, observed_at)
     VALUES ($1, $2, $3, 1, 'unknown', '[]'::jsonb, NULL)";
/// Its row is locked, so the incumbent's comparison with what it read is moot.
pub(crate) const SAVE_HEALTH: &str = "UPDATE channel_connection_health SET policy_revision = $2, evaluation_generation = $3, state = $4, reasons = $5::text::jsonb, observed_at = $6
     WHERE connection_id = $1";
pub(crate) const ATTEMPTS: &str = "SELECT observation::text FROM channel_health_observations
          WHERE source_kind = $1 AND source_work_id = $2 AND source_attempt = $3";
pub(crate) const LATER_ATTEMPT: &str = "SELECT 1 FROM channel_health_observations
    WHERE source_kind = $1 AND source_work_id = $2 AND source_attempt > $3
    LIMIT 1";
pub(crate) const RECORD: &str = "INSERT INTO channel_health_observations (source_kind, source_work_id, source_attempt, result_ordinal,
          connection_id, reason_code, reason_generation, fingerprint, outcome, occurred_at, observation)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text::timestamptz, $11::text::jsonb)";
pub(crate) const FAILURES: &str =
    "SELECT reason_code, reason_generation, count(*) FROM channel_health_observations
     WHERE connection_id = $1 AND occurred_at >= $2::text::timestamptz - make_interval(secs => $3)
       AND occurred_at <= $2::text::timestamptz AND outcome = 'failure'
     GROUP BY reason_code, reason_generation";
pub(crate) const OPEN_ATTENTION: &str = "INSERT INTO channel_connection_attention
      (connection_id,account_id,reason_code,reason_generation,fingerprint,opened_at)
      SELECT $1,$2,$3,$4,$5,$6::text::timestamptz WHERE EXISTS (SELECT 1 FROM channel_connection_health AS health
        WHERE health.connection_id=$1 AND health.account_id=$2 AND health.reasons @> $7::text::jsonb)
      ON CONFLICT (connection_id,reason_code,reason_generation) DO NOTHING RETURNING connection_id";
pub(crate) const RESOLVE_ATTENTION: &str = "UPDATE channel_connection_attention SET resolved_at=$6::text::timestamptz,resolution_reason=$8
    WHERE connection_id=$1 AND account_id=$2 AND reason_code=$3 AND reason_generation=$4 AND fingerprint=$5
      AND resolved_at IS NULL AND resolution_reason IS NULL
      AND EXISTS (SELECT 1 FROM channel_connection_health AS health WHERE health.connection_id=$1 AND health.account_id=$2
        AND health.reasons @> $7::text::jsonb) RETURNING connection_id";
/// Why the differences that a `drift` reason was about are over, as their run
/// recorded it.
pub(crate) const DRIFT_OVER: &str =
    "SELECT resolution FROM channel_reconciliation_attention_resolutions AS resolution
     JOIN channel_reconciliation_state AS run ON run.connection_id=resolution.connection_id
     WHERE run.account_id=$1 AND run.connection_id=$2 AND resolution.fingerprint=$3
     ORDER BY resolution.run_generation DESC LIMIT 1";
const HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";

/// One leased pass of `channels.connector-liveness-sweep`.
pub async fn run_connector_liveness(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&ConnectorLiveness, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct ConnectorLiveness;

/// A connection to look at, and the one time the sweep runs at.
pub struct Due {
    connection: String,
    now: String,
}

impl Job for ConnectorLiveness {
    const SCHEDULE: Schedule = Schedule {
        name: "channels.connector-liveness-sweep",
        target: "channels",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Due;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Due>, Error> {
        let now = now()?;
        let mut connections = ids(&rows(handler, LATE, &[&now, &LIMIT]).await?)?;
        let changed = rows(handler, CHANGED, &[&connections, &LIMIT]).await?;
        connections.extend(ids(&changed)?);
        let due = |connection| Due {
            connection,
            now: now.clone(),
        };
        Ok(connections.into_iter().map(due).collect())
    }

    async fn run(&self, handler: &mut Handler<'_>, due: &Due) -> Result<bool, Error> {
        let now_ms = millis(&due.now)?;
        let connection = &due.connection;
        let stream = format!("channels.connection-{connection}");
        rows(handler, LOCK_STREAM, &[&stream]).await?;
        if none(handler, HAS_AUTHORITY, connection).await? {
            return Ok(false);
        }
        let gone = none(handler, LOCK_CONNECTION, connection).await?;
        if rows(handler, READY, &[]).await?.is_empty() {
            return Ok(false);
        }
        if gone {
            return Err(Error::State);
        }
        let authority = authority(handler, connection).await?;
        let policy = resolve(handler, &due.now).await?.ok_or(Error::Handler)?;
        let stored = health(handler, connection).await?;
        let open = stored.as_ref().and_then(|health| {
            let open = |r: &&Reason| r.reason_code == LIVENESS && r.state != State::Closed;
            health.reasons.iter().find(open)
        });
        let generation = stored.as_ref().map_or(1, |health| {
            health.evaluation_generation + i64::from(health.policy_revision != policy.revision)
        });
        let Some(observation) = evaluate(&authority, open, now_ms, &policy.revision, generation)?
        else {
            return Ok(false);
        };
        let Some((current, context)) = admitted(handler, connection, &stream).await? else {
            return Ok(false);
        };
        if !happened(&observation, now_ms)? || !observed(current.status) {
            return Ok(false);
        }
        let mut health =
            Health::judged(handler, current, context, policy, stored, &due.now).await?;
        health.submit(handler, &observation).await
    }
}

/// The Connection its locked stream tells of, and whom its facts are for. None for a
/// stream without any.
async fn admitted(
    handler: &Handler<'_>,
    connection: &str,
    stream: &str,
) -> Result<Option<(Connection, Context)>, Error> {
    let opened = rows(handler, OPENED_FOR, &[&stream]).await?;
    let Some(opened) = opened.first() else {
        return Ok(None);
    };
    let context = Context {
        audit: Audit {
            performed_by_user_id: "usr_system".into(),
            for_account_id: opened.try_get(1).map_err(state)?,
            tenant_id: opened.try_get(0).map_err(state)?,
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    };
    // The stream owns admission: its projection may still be behind it.
    let current = Connection::fold(&handler.target_stream(stream).await?)?;
    if current.id != connection
        || current.account != context.audit.for_account_id
        || !identity(&current.id)
        || !identity(&current.account)
    {
        return Err(Error::Handler);
    }
    Ok(Some((current, context)))
}

struct Resolved {
    policy: Policy,
    revision: String,
}

/// Whether the health policy in force at `at` can be read. Where it cannot, nothing
/// can be told to health, which `Health::open` refuses.
pub async fn policy_readable(handler: &Handler<'_>, at: &str) -> Result<bool, Error> {
    Ok(resolve(handler, at).await?.is_some())
}

/// `resolveChannelHealthPolicy`. The table's lock keeps the document in force
/// from changing before the decision made with it commits. None for a document that
/// is refused.
async fn resolve(handler: &Handler<'_>, at: &str) -> Result<Option<Resolved>, Error> {
    let lock = handler.prepare(LOCK_POLICY).await?;
    handler.execute(&lock, &[]).await?;
    let Some(document) = handler.active_document(Policy::KEY, at).await? else {
        return Ok(Some(Resolved {
            policy: Policy::LAUNCH,
            revision: revision(None, &Policy::LAUNCH),
        }));
    };
    let found = rows(handler, POLICY_SOURCE, &[&document.id]).await?;
    let row = found.first().ok_or(Error::State)?;
    let event: Option<String> = row.try_get(2).map_err(state)?;
    let (Ok(policy), Some(event)) = (Policy::decode(document.value), event) else {
        return Ok(None);
    };
    let source = Source {
        document: document.id,
        from: document.effective_from,
        until: row.try_get(0).map_err(state)?,
        updated: row.try_get(1).map_err(state)?,
        event,
    };
    Ok(Some(Resolved {
        policy,
        revision: revision(Some(&source), &policy),
    }))
}

async fn authority(handler: &Handler<'_>, connection: &str) -> Result<Authority, Error> {
    let found = rows(handler, AUTHORITY, &[&connection]).await?;
    let row = found.first().ok_or(Error::State)?;
    let read = || {
        let seen: Option<i64> = row.try_get(3)?;
        let heartbeat = match seen {
            Some(seen_ms) => Some(Heartbeat {
                seen_ms,
                window_seconds: row.try_get(4)?,
                policy: row.try_get(5)?,
            }),
            None => None,
        };
        Ok::<_, tokio_postgres::Error>(Authority {
            connection: connection.into(),
            status: row.try_get(0)?,
            pairing: row.try_get(1)?,
            revision: row.try_get(2)?,
            heartbeat,
        })
    };
    read().map_err(state)
}

/// A connection's stored health. Its state follows from its reasons.
struct Stored {
    policy_revision: String,
    evaluation_generation: i64,
    reasons: Vec<Reason>,
    observed_at: Option<String>,
}

impl Stored {
    async fn create(
        handler: &Handler<'_>,
        connection: &Connection,
        revision: &str,
    ) -> Result<Self, Error> {
        let create = handler.prepare(CREATE_HEALTH).await?;
        handler
            .execute(&create, &[&connection.id, &connection.account, &revision])
            .await?;
        Ok(Self {
            policy_revision: revision.into(),
            evaluation_generation: 1,
            reasons: Vec::new(),
            observed_at: None,
        })
    }

    async fn save(&self, handler: &Handler<'_>, connection: &str) -> Result<(), Error> {
        let save = handler.prepare(SAVE_HEALTH).await?;
        let reasons = text(&self.reasons)?;
        let saved = handler
            .execute(
                &save,
                &[
                    &connection,
                    &self.policy_revision,
                    &self.evaluation_generation,
                    &rollup(&self.reasons),
                    &reasons,
                    &self.observed_at,
                ],
            )
            .await?;
        if saved == 1 {
            Ok(())
        } else {
            Err(Error::State)
        }
    }
}

async fn health(handler: &Handler<'_>, connection: &str) -> Result<Option<Stored>, Error> {
    let found = rows(handler, HEALTH, &[&connection]).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let reasons: String = row.try_get(2).map_err(state)?;
    let health = Stored {
        policy_revision: row.try_get(0).map_err(state)?,
        evaluation_generation: row.try_get(1).map_err(state)?,
        reasons: Reason::list(&reasons)?,
        observed_at: row.try_get(3).map_err(state)?,
    };
    if !digest(&health.policy_revision) {
        return Err(Error::Handler);
    }
    Ok(Some(health))
}

/// A connection's stored state, which must be one the incumbent decodes. None
/// without a row, which the incumbent reads as `unknown`.
async fn stated(handler: &Handler<'_>, connection: &str) -> Result<Option<String>, Error> {
    let found = rows(handler, HEALTH_STATE, &[&connection]).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let value: String = row.try_get(0).map_err(state)?;
    if STATES.contains(&value.as_str()) {
        Ok(Some(value))
    } else {
        Err(Error::Handler)
    }
}

/// The health of a connection, which this transaction holds together with the
/// connection's stream (`transact`).
pub struct Health {
    now: String,
    connection: Connection,
    context: Context,
    policy: Resolved,
    stored: Stored,
}

/// What another job of Channels learned about a connection.
pub struct Seen<'a> {
    /// The reason it opens or closes, which is also the kind of its source. Never
    /// `drift`.
    pub reason: &'a str,
    pub work: String,
    pub attempt: i64,
    pub fingerprint: String,
    pub outcome: Outcome,
}

impl Health {
    /// Takes the health of an account's connection at `now`. None while it may not
    /// change: the connection is paused or ended (`healthTransitionAllowed`).
    pub async fn open(
        handler: &mut Handler<'_>,
        account: &str,
        connection: &str,
        now: &str,
    ) -> Result<Option<Self>, Error> {
        let stream = format!("channels.connection-{connection}");
        rows(handler, LOCK_STREAM, &[&stream]).await?;
        let found = admitted(handler, connection, &stream).await?;
        let (current, context) = found
            .filter(|(current, _)| current.account == account)
            .ok_or(Error::Handler)?;
        if !observed(current.status) {
            return Ok(None);
        }
        let policy = resolve(handler, now).await?.ok_or(Error::Handler)?;
        let stored = health(handler, connection).await?;
        Self::judged(handler, current, context, policy, stored, now)
            .await
            .map(Some)
    }

    /// `readConnectionHealth(...).systemPaused` for an account's connection at `now`,
    /// in this transaction: whether its health is failing. Like the incumbent it locks
    /// the connection's stream, refuses a connection of another account or without
    /// facts, and gives a connection that may change and has no health its first one,
    /// under the policy in force or, where that cannot be read, none. Where the policy
    /// can be read and has changed, the open reasons are judged again and their changes
    /// told, before the answer is read.
    pub async fn system_paused(
        handler: &mut Handler<'_>,
        account: &str,
        connection: &str,
        now: &str,
    ) -> Result<bool, Error> {
        let stream = format!("channels.connection-{connection}");
        rows(handler, LOCK_STREAM, &[&stream]).await?;
        let found = admitted(handler, connection, &stream).await?;
        let (current, context) = found
            .filter(|(current, _)| current.account == account)
            .ok_or(Error::Handler)?;
        let stored = health(handler, connection).await?;
        if stored.is_some() {
            stated(handler, connection).await?;
        }
        let policy = resolve(handler, now).await?;
        match (observed(current.status), policy, stored) {
            (true, Some(policy), stored) => {
                Self::judged(handler, current, context, policy, stored, now).await?;
            }
            (true, None, None) => {
                Stored::create(handler, &current, UNREADABLE).await?;
            }
            _ => {}
        }
        Ok(stated(handler, connection).await?.as_deref() == Some("failing"))
    }

    /// Its stored health, which it is given if it has none, under the policy in force.
    async fn judged(
        handler: &mut Handler<'_>,
        connection: Connection,
        context: Context,
        policy: Resolved,
        stored: Option<Stored>,
        now: &str,
    ) -> Result<Self, Error> {
        let stored = match stored {
            Some(stored) => stored,
            None => Stored::create(handler, &connection, &policy.revision).await?,
        };
        let mut health = Self {
            now: now.into(),
            connection,
            context,
            policy,
            stored,
        };
        health.reevaluate(handler).await?;
        Ok(health)
    }

    /// What it was last told about one reason.
    pub fn reason(&self, code: &str) -> Option<&Reason> {
        self.stored.reasons.iter().find(|r| r.reason_code == code)
    }

    /// Submits the one result an attempt has (`submitObservation`), as of the time
    /// this was opened. None where it is refused, which changes nothing: health knows
    /// of a result of this attempt or a later one, or of something that happened later.
    pub async fn observe(
        &mut self,
        handler: &mut Handler<'_>,
        seen: Seen<'_>,
    ) -> Result<Option<Observation>, Error> {
        let observation = Observation {
            schema_version: "ChannelHealthObservation/v1".into(),
            source_kind: seen.reason.into(),
            source_work_id: seen.work,
            source_attempt: seen.attempt,
            result_ordinal: 1,
            policy_revision: self.stored.policy_revision.clone(),
            evaluation_generation: self.stored.evaluation_generation,
            connection_id: self.connection.id.clone(),
            reason_code: seen.reason.into(),
            fingerprint: seen.fingerprint,
            outcome: seen.outcome,
            occurred_at: self.now.clone(),
        };
        let accepted = self.submit(handler, &observation).await?;
        Ok(accepted.then_some(observation))
    }

    /// Judges the open reasons again once the policy has changed.
    async fn reevaluate(&mut self, handler: &mut Handler<'_>) -> Result<(), Error> {
        if self.stored.policy_revision == self.policy.revision {
            return Ok(());
        }
        let failures = self.failures(handler).await?;
        let before = std::mem::take(&mut self.stored.reasons);
        let judge = |reason: &Reason| {
            Reason {
                trailing_failures: trailing(&failures, &reason.reason_code, reason.generation),
                ..reason.clone()
            }
            .evaluate(&self.policy.policy)
        };
        self.stored.reasons = before.iter().map(judge).collect();
        self.stored.policy_revision = self.policy.revision.clone();
        self.stored.evaluation_generation += 1;
        self.stored.save(handler, &self.connection.id).await?;
        for (before, after) in before.iter().zip(&self.stored.reasons) {
            if before.state != after.state {
                self.publish(handler, after, &self.now).await?;
            }
        }
        Ok(())
    }

    /// `submitObservationInTransaction`, whose policy and generation match here
    /// because both were read under the same locks.
    async fn submit(
        &mut self,
        handler: &mut Handler<'_>,
        seen: &Observation,
    ) -> Result<bool, Error> {
        let attempt: [&(dyn ToSql + Sync); 3] = [
            &seen.source_kind,
            &seen.source_work_id,
            &seen.source_attempt,
        ];
        for row in rows(handler, ATTEMPTS, &attempt).await? {
            let stored: String = row.try_get(0).map_err(state)?;
            let earlier: Observation = serde_json::from_str(&stored).map_err(|_| Error::Handler)?;
            // A replay, or a result this attempt can no longer have.
            if earlier.result_ordinal >= seen.result_ordinal
                || earlier.outcome == seen.outcome
                || seen.outcome == Outcome::Failure
            {
                return Ok(false);
            }
        }
        let code = &seen.reason_code;
        let previous = self.reason(code).cloned();
        if let Some(previous) = &previous {
            let moved = previous.fingerprint != seen.fingerprint;
            if millis(&seen.occurred_at)? < millis(&previous.last_occurred_at)?
                || moved && seen.outcome == Outcome::Success
            {
                return Ok(false);
            }
        }
        if !rows(handler, LATER_ATTEMPT, &attempt).await?.is_empty() {
            return Ok(false);
        }
        let policy = &self.policy.policy;
        let generation = Reason::observe(previous.as_ref(), seen, 0, policy).generation;
        let outcome = match seen.outcome {
            Outcome::Success => "success",
            Outcome::Failure => "failure",
        };
        let record = handler.prepare(RECORD).await?;
        handler
            .execute(
                &record,
                &[
                    &seen.source_kind,
                    &seen.source_work_id,
                    &seen.source_attempt,
                    &seen.result_ordinal,
                    &seen.connection_id,
                    code,
                    &generation,
                    &seen.fingerprint,
                    &outcome,
                    &seen.occurred_at,
                    &text(seen)?,
                ],
            )
            .await?;
        let failures = trailing(&self.failures(handler).await?, code, generation);
        let reason = Reason::observe(previous.as_ref(), seen, failures, policy);

        self.stored.reasons.retain(|r| r.reason_code != *code);
        self.stored.reasons.push(reason.clone());
        self.stored
            .reasons
            .sort_by(|a, b| a.reason_code.cmp(&b.reason_code));
        let later = match &self.stored.observed_at {
            Some(at) => millis(at)? > millis(&seen.occurred_at)?,
            None => false,
        };
        if !later {
            self.stored.observed_at = Some(seen.occurred_at.clone());
        }
        self.stored.save(handler, &self.connection.id).await?;
        let same = |before: &Reason| {
            before.generation == reason.generation && before.state == reason.state
        };
        if !previous.as_ref().is_some_and(same) {
            self.publish(handler, &reason, &seen.occurred_at).await?;
        }
        Ok(true)
    }

    /// `readTrailingFailures`: each reason's failures inside the policy's window.
    async fn failures(&self, handler: &Handler<'_>) -> Result<Vec<Failures>, Error> {
        let window = f64::from(self.policy.policy.window_seconds);
        rows(
            handler,
            FAILURES,
            &[&self.connection.id, &self.now, &window],
        )
        .await?
        .iter()
        .map(|row| Ok((row.try_get(0)?, row.try_get(1)?, row.try_get(2)?)))
        .collect::<Result<_, tokio_postgres::Error>>()
        .map_err(state)
    }

    /// `recordAttentionHealthTransition`, then the health fact.
    async fn publish(
        &self,
        handler: &mut Handler<'_>,
        reason: &Reason,
        at: &str,
    ) -> Result<(), Error> {
        let Connection { id, account, .. } = &self.connection;
        let holds = text(&[reason])?;
        let mut resolution = "recovered-automatically".to_owned();
        if reason.state == State::Closed && reason.reason_code == "drift" {
            let over: [&(dyn ToSql + Sync); 3] = [account, id, &reason.fingerprint];
            if let Some(row) = rows(handler, DRIFT_OVER, &over).await?.first() {
                resolution = row.try_get(0).map_err(state)?;
            }
        }
        let fact = |kind, version: &str, resolution: Option<&str>, resolved: Option<&str>| {
            let payload = json!({
                "schemaVersion": version,
                "connection": { "connectionId": id, "accountId": account },
                "reasonCode": reason.reason_code,
                "generation": reason.generation,
                "resolutionReason": resolution,
                "openedAt": reason.opening.occurred_at,
                "resolvedAt": resolved,
            });
            Decided { kind, payload }
        };
        let opened: [&(dyn ToSql + Sync); 7] = [
            id,
            account,
            &reason.reason_code,
            &reason.generation,
            &reason.fingerprint,
            &reason.opening.occurred_at,
            &holds,
        ];
        let attention = format!("channels.connection-attention-{id}");
        if !rows(handler, OPEN_ATTENTION, &opened).await?.is_empty() {
            let kind = "channels.connection.attention-opened";
            let event = fact(kind, "ChannelAttentionOpened/v1", None, None);
            self.append(handler, &attention, event).await?;
        }
        if reason.state == State::Closed {
            let closed: [&(dyn ToSql + Sync); 8] = [
                id,
                account,
                &reason.reason_code,
                &reason.generation,
                &reason.fingerprint,
                &reason.last_occurred_at,
                &holds,
                &resolution,
            ];
            if !rows(handler, RESOLVE_ATTENTION, &closed).await?.is_empty() {
                let kind = "channels.connection.attention-resolved";
                let event = fact(
                    kind,
                    "ChannelAttentionResolved/v1",
                    Some(&resolution),
                    Some(&reason.last_occurred_at),
                );
                self.append(handler, &attention, event).await?;
            }
        }
        let payload = json!({
            "schemaVersion": "ChannelHealthChanged/v1",
            "connection": { "connectionId": id, "accountId": account },
            "reasonCode": reason.reason_code,
            "generation": reason.generation,
            "diagnosticCode": match reason.state {
                State::Closed => "reason-closed",
                State::Failing => "reason-failing",
                State::Degraded => "reason-opened",
            },
            "observedAt": at,
        });
        let changed = Decided {
            kind: "channels.connection.health-changed",
            payload,
        };
        let stream = format!("channels.connection-health-{id}");
        self.append(handler, &stream, changed).await
    }

    /// An append at `expectedVersion: "any"`. Every writer of these two streams
    /// holds the connection's own stream first.
    async fn append(
        &self,
        handler: &mut Handler<'_>,
        stream: &str,
        event: Decided,
    ) -> Result<(), Error> {
        let head = rows(handler, HEAD, &[&stream]).await?;
        let loaded = match head.first() {
            Some(row) => row.try_get(0).map_err(state)?,
            None => 0,
        };
        handler
            .append(&self.context, stream, loaded, &[event])
            .await
    }
}

/// A reason, one of its generations, and how often it failed.
type Failures = (String, i64, i64);

fn trailing(failures: &[Failures], code: &str, generation: i64) -> i64 {
    let of = |(reason, at, _): &&Failures| reason == code && *at == generation;
    failures.iter().find(of).map_or(0, |(_, _, count)| *count)
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

async fn none(handler: &Handler<'_>, sql: &'static str, id: &str) -> Result<bool, Error> {
    Ok(rows(handler, sql, &[&id]).await?.is_empty())
}

fn ids(rows: &[Row]) -> Result<Vec<String>, Error> {
    rows.iter()
        .map(|row| row.try_get(0).map_err(state))
        .collect()
}

fn text(value: &(impl serde::Serialize + ?Sized)) -> Result<String, Error> {
    serde_json::to_string(value).map_err(|_| Error::State)
}

fn state(_: tokio_postgres::Error) -> Error {
    Error::State
}

impl From<Invalid> for Error {
    fn from(_: Invalid) -> Self {
        Error::Handler
    }
}
