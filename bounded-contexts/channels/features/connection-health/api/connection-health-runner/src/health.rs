//! Channel Connection Health: its reasons, the observations that open and close
//! them, and the policy that decides when a reason fails.
use crate::Invalid;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const LIVENESS: &str = "connector-liveness";
/// `channelHealthReasons`.
pub const REASONS: [&str; 9] = [
    "credential",
    "seller-setup",
    "subscription",
    "polling",
    "drift",
    "provider-rate",
    "provider-availability",
    "sale-follow-up",
    LIVENESS,
];
const SAFE: i64 = 9_007_199_254_740_991;

/// `identity`: `/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`.
pub fn identity(text: &str) -> bool {
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    text.len() <= 128
        && text.starts_with(|c: char| c.is_ascii_alphanumeric())
        && text.bytes().all(word)
}

/// `digest`: 64 lowercase hexadecimal digits.
pub fn digest(text: &str) -> bool {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    text.len() == 64 && text.bytes().all(hex)
}

/// `Date.parse` of a stored instant.
pub fn millis(instant: &str) -> Result<i64, Invalid> {
    match time::parse(instant) {
        Parsed::Ms(ms) => Ok(ms),
        _ => Err(Invalid),
    }
}

fn positive(value: i64) -> bool {
    (1..=SAFE).contains(&value)
}

/// `decodeChannelHealthPolicy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub window_seconds: i32,
    pub consecutive_failure_threshold: i32,
    pub failure_budget_count: i32,
}

impl Policy {
    pub const KEY: &str = "channels.connection-health";
    /// The policy's `defaultValue`.
    pub const LAUNCH: Self = Self {
        window_seconds: 900,
        consecutive_failure_threshold: 3,
        failure_budget_count: 5,
    };

    pub fn decode(value: Value) -> Result<Self, Invalid> {
        let policy: Self = serde_json::from_value(value).map_err(|_| Invalid)?;
        let dials = [
            policy.window_seconds,
            policy.consecutive_failure_threshold,
            policy.failure_budget_count,
        ];
        dials
            .iter()
            .all(|dial| (1..=2_592_000).contains(dial))
            .then_some(policy)
            .ok_or(Invalid)
    }
}

/// The document a policy's value came from, with the times `toISOString`
/// renders and the last event its history holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    pub document: String,
    pub from: String,
    pub until: Option<String>,
    pub updated: String,
    pub event: String,
}

/// The revision of `resolveChannelHealthPolicy`, which every observation names.
pub fn revision(source: Option<&Source>, policy: &Policy) -> String {
    let text = |value: Option<&str>| js::stringify(&value.into());
    let hashed = format!(
        r#"["channels.connection-health/v1",{},{},{},{},{},{{"windowSeconds":{},"consecutiveFailureThreshold":{},"failureBudgetCount":{}}}]"#,
        text(source.map(|s| s.document.as_str())),
        text(source.map(|s| s.from.as_str())),
        text(source.and_then(|s| s.until.as_deref())),
        text(source.map(|s| s.updated.as_str())),
        text(source.map(|s| s.event.as_str())),
        policy.window_seconds,
        policy.consecutive_failure_threshold,
        policy.failure_budget_count,
    );
    hashed_as(&hashed)
}

/// `healthDigest`: the name of some work, or of what failed, that health knows it by.
pub fn health_digest(of: &Value) -> String {
    hashed_as(&js::stringify(of))
}

fn hashed_as(text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Closed,
    Degraded,
    Failing,
}

/// The observation that opened a reason's current series.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Opening {
    pub source_work_id: String,
    pub source_attempt: i64,
    pub occurred_at: String,
}

/// `ChannelHealthReasonGeneration`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reason {
    pub reason_code: String,
    pub generation: i64,
    pub fingerprint: String,
    pub state: State,
    pub consecutive_failures: i64,
    pub trailing_failures: i64,
    pub opening: Opening,
    pub last_occurred_at: String,
}

impl Reason {
    /// `decodeReasonGeneration` over the stored list, which names a reason once.
    pub fn list(stored: &str) -> Result<Vec<Self>, Invalid> {
        let reasons: Vec<Self> = serde_json::from_str(stored).map_err(|_| Invalid)?;
        let once = |(at, reason): (usize, &Self)| {
            reasons[..at]
                .iter()
                .all(|other| other.reason_code != reason.reason_code)
        };
        let valid = reasons.iter().all(Self::valid) && reasons.iter().enumerate().all(once);
        valid.then_some(reasons).ok_or(Invalid)
    }

    fn valid(&self) -> bool {
        let named = if self.reason_code == LIVENESS {
            identity(&self.fingerprint)
                && Series::parse(&self.opening.source_work_id)
                    .is_ok_and(|series| series.pairing == self.fingerprint)
        } else {
            digest(&self.fingerprint) && digest(&self.opening.source_work_id)
        };
        named
            && REASONS.contains(&self.reason_code.as_str())
            && positive(self.generation)
            && (0..=SAFE).contains(&self.consecutive_failures)
            && (0..=SAFE).contains(&self.trailing_failures)
            && positive(self.opening.source_attempt)
            && millis(&self.opening.occurred_at).is_ok()
            && millis(&self.last_occurred_at).is_ok()
    }

    /// `evaluateReason`. A closed or failing reason stays as it is.
    pub fn evaluate(mut self, policy: &Policy) -> Self {
        if self.state == State::Degraded {
            // `consecutiveFailureThreshold`: a connector is silent or it is not.
            let threshold = if self.reason_code == LIVENESS {
                1
            } else {
                policy.consecutive_failure_threshold
            };
            if self.consecutive_failures >= threshold.into()
                || self.trailing_failures >= policy.failure_budget_count.into()
            {
                self.state = State::Failing;
            }
        }
        self
    }

    /// `observeReason`.
    pub fn observe(
        previous: Option<&Self>,
        seen: &Observation,
        trailing_failures: i64,
        policy: &Policy,
    ) -> Self {
        let failed = seen.outcome == Outcome::Failure;
        let same = previous.filter(|reason| reason.fingerprint == seen.fingerprint);
        // These reasons may keep one fingerprint per connection, so a failure
        // after recovery opens the next generation.
        let reopened = matches!(seen.reason_code.as_str(), LIVENESS | "drift")
            && failed
            && previous.is_some_and(|reason| {
                reason.state == State::Closed
                    && reason.opening.source_work_id != seen.source_work_id
            });
        let reason = Self {
            reason_code: seen.reason_code.clone(),
            generation: match same {
                Some(reason) if !reopened => reason.generation,
                _ => previous.map_or(0, |reason| reason.generation) + 1,
            },
            fingerprint: seen.fingerprint.clone(),
            state: match same {
                _ if !failed => State::Closed,
                Some(reason) if reason.state == State::Failing => State::Failing,
                _ => State::Degraded,
            },
            consecutive_failures: if failed {
                same.map_or(0, |reason| reason.consecutive_failures) + 1
            } else {
                0
            },
            trailing_failures,
            opening: match same {
                Some(reason) if reason.state != State::Closed || !failed => reason.opening.clone(),
                _ => Opening {
                    source_work_id: seen.source_work_id.clone(),
                    source_attempt: seen.source_attempt,
                    occurred_at: seen.occurred_at.clone(),
                },
            },
            last_occurred_at: seen.occurred_at.clone(),
        };
        // A changed fingerprint cannot release a pause without a matching success.
        if failed && same.is_none() && previous.is_some_and(|r| r.state == State::Failing) {
            return Self {
                state: State::Failing,
                ..reason
            };
        }
        reason.evaluate(policy)
    }
}

/// `rollupHealth`.
pub fn rollup(reasons: &[Reason]) -> &'static str {
    let any = |state| reasons.iter().any(|reason| reason.state == state);
    if any(State::Failing) {
        "failing"
    } else if any(State::Degraded) {
        "degraded"
    } else if REASONS
        .iter()
        .all(|code| *code == LIVENESS || reasons.iter().any(|reason| reason.reason_code == *code))
    {
        "healthy"
    } else {
        "unknown"
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Success,
    Failure,
}

/// `ChannelHealthObservation`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Observation {
    pub schema_version: String,
    pub source_kind: String,
    pub source_work_id: String,
    pub source_attempt: i64,
    pub result_ordinal: i64,
    pub policy_revision: String,
    pub evaluation_generation: i64,
    pub connection_id: String,
    pub reason_code: String,
    pub fingerprint: String,
    pub outcome: Outcome,
    pub occurred_at: String,
}

/// `ConnectorLivenessSeries`: the poll whose silence opened a reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Series {
    pub connection: String,
    pub pairing: String,
    pub heartbeat: i64,
    pub policy: String,
}

impl Series {
    pub fn render(&self) -> String {
        js::stringify(&serde_json::json!([
            LIVENESS,
            self.connection,
            self.pairing,
            self.heartbeat,
            self.policy
        ]))
    }

    /// `livenessWorkId`, which takes only the text `render` writes.
    pub fn parse(text: &str) -> Result<Self, Invalid> {
        let (kind, connection, pairing, heartbeat, policy) =
            serde_json::from_str::<(String, String, String, i64, String)>(text)
                .map_err(|_| Invalid)?;
        let series = Self {
            connection,
            pairing,
            heartbeat,
            policy,
        };
        let valid = kind == LIVENESS
            && identity(&series.connection)
            && identity(&series.pairing)
            && positive(series.heartbeat)
            && digest(&series.policy)
            && series.render() == text;
        valid.then_some(series).ok_or(Invalid)
    }
}
