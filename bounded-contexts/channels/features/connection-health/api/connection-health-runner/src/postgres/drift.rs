//! What comparing a connection's listings asks of its health, and what it tells
//! it: whether the seller's Live exports can be compared with.
use super::*;
use serde_json::Value;

/// The kind of source a run is, and the one reason it opens or closes.
const RUN: (&str, &str) = ("channel-reconciliation", "drift");
/// The revision of a health that no policy could judge yet.
const UNJUDGED: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// `readConnectionHealth`, as far as a run uses it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Standing {
    pub policy_revision: String,
    pub evaluation_generation: i64,
    /// What its `drift` reason, open or closed, was last about.
    pub drift: Option<String>,
    /// It failed, which keeps the channel from being sent anything.
    pub failing: bool,
}

impl Standing {
    /// The health of an account's connection at `now`, judged again first when the
    /// policy changed. While the connection is paused or ended it stays as it is,
    /// and one it never had is not stored.
    pub async fn read(
        handler: &mut Handler<'_>,
        account: &str,
        connection: &str,
        now: &str,
    ) -> Result<Self, Error> {
        let (current, context) = held(handler, account, connection).await?;
        let policy = resolve(handler, now).await?;
        let stored = health(handler, connection).await?;
        let revision = policy.as_ref().map_or(UNJUDGED, |policy| &policy.revision);
        let revision = revision.to_owned();
        let stored = match (policy, stored) {
            (Some(policy), stored) if observed(current.status) => {
                let health = Health::judged(handler, current, context, policy, stored, now);
                Some(health.await?.stored)
            }
            (None, None) if observed(current.status) => {
                Some(Stored::create(handler, &current, &revision).await?)
            }
            (_, stored) => stored,
        };
        let Some(stored) = stored else {
            return Ok(Self {
                policy_revision: revision,
                evaluation_generation: 1,
                drift: None,
                failing: false,
            });
        };
        let drift = stored
            .reasons
            .iter()
            .find(|reason| reason.reason_code == RUN.1);
        Ok(Self {
            drift: drift.map(|reason| reason.fingerprint.clone()),
            failing: rollup(&stored.reasons) == "failing",
            policy_revision: stored.policy_revision,
            evaluation_generation: stored.evaluation_generation,
        })
    }
}

/// What came of telling a connection's health what a run left for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Told {
    /// It counts, or no longer matters.
    Taken,
    /// No policy can judge it now, so it must be submitted again.
    Waits,
    /// It contradicts what the run said before, which stands.
    Contradicts,
}

/// Submits what a run left for the health of its connection
/// (`submitObservation`). An error is one that no run leaves.
pub async fn submit_drift(
    handler: &mut Handler<'_>,
    account: &str,
    left: &Value,
    now: &str,
) -> Result<Told, Error> {
    let seen: Observation = serde_json::from_value(left.clone()).map_err(|_| Error::Handler)?;
    if !left_by_a_run(&seen) {
        return Err(Error::Handler);
    }
    let connection = &seen.connection_id;
    let (current, context) = held(handler, account, connection).await?;
    let policy = resolve(handler, now).await?;
    let stored = health(handler, connection).await?;
    if !observed(current.status) {
        return Ok(Told::Taken);
    }
    let Some(policy) = policy else {
        if stored.is_none() {
            Stored::create(handler, &current, UNJUDGED).await?;
        }
        return Ok(Told::Waits);
    };
    let mut health = Health::judged(handler, current, context, policy, stored, now).await?;
    if seen.policy_revision != health.stored.policy_revision
        || seen.evaluation_generation != health.stored.evaluation_generation
        || millis(&seen.occurred_at)? > millis(now)?
    {
        return Ok(Told::Taken);
    }
    let attempt: [&(dyn ToSql + Sync); 3] = [
        &seen.source_kind,
        &seen.source_work_id,
        &seen.source_attempt,
    ];
    let mut contradicted = false;
    for row in rows(handler, ATTEMPTS, &attempt).await? {
        let stored: String = row.try_get(0).map_err(state)?;
        let earlier: Observation = serde_json::from_str(&stored).map_err(|_| Error::Handler)?;
        if earlier == seen {
            return Ok(Told::Taken);
        }
        contradicted |=
            earlier.result_ordinal == seen.result_ordinal || earlier.outcome == seen.outcome;
    }
    if contradicted {
        return Ok(Told::Contradicts);
    }
    health.submit(handler, &seen).await?;
    Ok(Told::Taken)
}

/// An account's connection as its locked stream tells of it.
async fn held(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
) -> Result<(Connection, Context), Error> {
    let stream = format!("channels.connection-{connection}");
    rows(handler, LOCK_STREAM, &[&stream]).await?;
    let found = admitted(handler, connection, &stream).await?;
    found
        .filter(|(current, _)| current.account == account)
        .ok_or(Error::Handler)
}

/// `decodeChannelHealthObservation` of a run's.
fn left_by_a_run(seen: &Observation) -> bool {
    seen.schema_version == "ChannelHealthObservation/v1"
        && (seen.source_kind.as_str(), seen.reason_code.as_str()) == RUN
        && [
            &seen.source_work_id,
            &seen.policy_revision,
            &seen.fingerprint,
        ]
        .into_iter()
        .all(|text| digest(text))
        && [
            seen.source_attempt,
            seen.result_ordinal,
            seen.evaluation_generation,
        ]
        .into_iter()
        .all(|number| number >= 1)
        && identity(&seen.connection_id)
}
