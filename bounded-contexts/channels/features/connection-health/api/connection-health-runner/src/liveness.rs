//! Whether a paired connector still polls (`evaluateConnectorLiveness`).
use crate::{
    Invalid,
    health::{LIVENESS, Observation, Outcome, Reason, Series, identity, millis},
    observed,
};
use chase_sets_projection_runner::time;

/// The last poll a paired connector made, and how soon it was told to make the
/// next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heartbeat {
    pub seen_ms: i64,
    pub window_seconds: i32,
    pub policy: String,
}

/// `ConnectorLivenessAuthority`. The table's own checks keep the four columns of
/// a heartbeat together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authority {
    pub connection: String,
    pub status: String,
    pub pairing: Option<String>,
    pub revision: i64,
    pub heartbeat: Option<Heartbeat>,
}

/// What the sweep submits for a connection at `now_ms`, if anything.
pub fn evaluate(
    authority: &Authority,
    open: Option<&Reason>,
    now_ms: i64,
    policy_revision: &str,
    evaluation_generation: i64,
) -> Result<Option<Observation>, Invalid> {
    if !observed(&authority.status) {
        return Ok(None);
    }
    let observation = |series: String, attempt, ordinal, pairing: &str, outcome, at: String| {
        Some(Observation {
            schema_version: "ChannelHealthObservation/v1".into(),
            source_kind: LIVENESS.into(),
            source_work_id: series,
            source_attempt: attempt,
            result_ordinal: ordinal,
            policy_revision: policy_revision.into(),
            evaluation_generation,
            connection_id: authority.connection.clone(),
            reason_code: LIVENESS.into(),
            fingerprint: pairing.into(),
            outcome,
            occurred_at: at,
        })
    };
    if let Some(open) = open {
        let ordinal = match &authority.pairing {
            None => 4,
            Some(pairing) if *pairing != open.fingerprint => 3,
            Some(_) => {
                if authority.revision <= Series::parse(&open.opening.source_work_id)?.heartbeat {
                    return Ok(None);
                }
                2
            }
        };
        return Ok(observation(
            open.opening.source_work_id.clone(),
            open.opening.source_attempt,
            ordinal,
            &open.fingerprint,
            Outcome::Success,
            open.opening.occurred_at.clone(),
        ));
    }
    let (Some(pairing), Some(heartbeat)) = (&authority.pairing, &authority.heartbeat) else {
        return Ok(None);
    };
    if authority.status != "active" {
        return Ok(None);
    }
    let window = i64::from(heartbeat.window_seconds) * 1000;
    let attempt = (now_ms - heartbeat.seen_ms).div_euclid(window);
    if attempt < 1 {
        return Ok(None);
    }
    if !identity(&authority.connection) || !identity(pairing) {
        return Err(Invalid);
    }
    let series = Series {
        connection: authority.connection.clone(),
        pairing: pairing.clone(),
        heartbeat: authority.revision,
        policy: heartbeat.policy.clone(),
    };
    let at = time::iso(heartbeat.seen_ms + attempt * window).ok_or(Invalid)?;
    Ok(observation(
        series.render(),
        attempt,
        1,
        pairing,
        Outcome::Failure,
        at,
    ))
}

/// Whether an observation happened by `now_ms`. The incumbent refuses a later
/// one, so a sweep whose clock is behind waits.
pub fn happened(observation: &Observation, now_ms: i64) -> Result<bool, Invalid> {
    Ok(millis(&observation.occurred_at)? <= now_ms)
}
