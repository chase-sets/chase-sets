//! The leased Identity consent and consent current-state replay passes, their
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored consent
//! fact becomes the write of the incumbent `buildConsentProjectionHandlers` or
//! `buildConsentCurrentStateProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const RECORDED: &str = "identity.consent.recorded";
pub const WITHDRAWN: &str = "identity.consent.withdrawn";
/// The worker graph's order (the handler sets' sorted names), which the event
/// page binds. Both groups handle the same two types.
pub const EVENT_TYPES: [&str; 2] = [RECORDED, WITHDRAWN];
/// The handler sets' default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];

pub const CONSENT_PROJECTION: &str = "identity-consent-projection";
pub const CONSENT_TABLES: &[&str] = &["identity_consents"];
pub const CONSENT_TRUNCATE: &str = "TRUNCATE TABLE identity_consents";
pub const CURRENT_PROJECTION: &str = "identity-consent-current-state-projection";
pub const CURRENT_TABLES: &[&str] = &["identity_consent_current_states"];
pub const CURRENT_TRUNCATE: &str = "TRUNCATE TABLE identity_consent_current_states";

const fn replay(
    subscription: &'static str,
    projection: &'static str,
    checkpoint: &'static str,
    lease: &'static str,
) -> Replay {
    Replay {
        subscription,
        projection,
        source: "identity",
        target: "identity",
        version: 1,
        revision: 1,
        checkpoint,
        lease,
        event_types: &EVENT_TYPES,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "consent mutation rejected",
        interrupted: "consent transaction interrupted",
    }
}

pub const CONSENT_REPLAY: Replay = replay(
    "identity.identity-consent-projection",
    CONSENT_PROJECTION,
    "identity-consent-projection:identity:v1",
    "projection-group:identity.identity-consent-projection",
);
pub const CURRENT_REPLAY: Replay = replay(
    "identity.identity-consent-current-state-projection",
    CURRENT_PROJECTION,
    "identity-consent-current-state-projection:identity:v1",
    "projection-group:identity.identity-consent-current-state-projection",
);

/// The consent projection's recording upsert. Of a row that is there already it keeps whether the consent was withdrawn.
pub const CONSENT_RECORDED_SQL: &str = r#"INSERT INTO identity_consents (
           consent_id,
           subject_type,
           user_id,
           account_id,
           policy_key,
           policy_version,
           status,
           recorded_at,
           withdrawn_at,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'recorded', $7, NULL, $8)
         ON CONFLICT (consent_id) DO UPDATE
         SET subject_type = $2,
             user_id = $3,
             account_id = $4,
             policy_key = $5,
             policy_version = $6,
             recorded_at = $7,
             updated_at = GREATEST(identity_consents.updated_at, $8)"#;
/// The consent projection's withdrawal.
pub const CONSENT_WITHDRAWN_SQL: &str = r#"UPDATE identity_consents
         SET status = 'withdrawn',
             withdrawn_at = $2,
             updated_at = $3
         WHERE consent_id = $1"#;
/// `upsertConsentCurrentState`, for a recording.
pub const CURRENT_RECORDED_SQL: &str = r#"INSERT INTO identity_consent_current_states (
       subject_type,
       subject_id,
       user_id,
       account_id,
       policy_key,
       consent_id,
       policy_version,
       status,
       recorded_at,
       withdrawn_at,
       last_event_global_position,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (subject_type, subject_id, policy_key) DO UPDATE
     SET user_id = EXCLUDED.user_id,
         account_id = EXCLUDED.account_id,
         consent_id = EXCLUDED.consent_id,
         policy_version = EXCLUDED.policy_version,
         status = EXCLUDED.status,
         recorded_at = EXCLUDED.recorded_at,
         withdrawn_at = EXCLUDED.withdrawn_at,
         last_event_global_position = EXCLUDED.last_event_global_position,
         updated_at = EXCLUDED.updated_at
     WHERE EXCLUDED.last_event_global_position >= identity_consent_current_states.last_event_global_position"#;
/// The current-state projection's withdrawal.
pub const CURRENT_WITHDRAWN_SQL: &str = r#"UPDATE identity_consent_current_states
         SET status = 'withdrawn',
             withdrawn_at = $5,
             last_event_global_position = $6,
             updated_at = $7
         WHERE subject_type = $1
           AND subject_id = $2
           AND policy_key = $3
           AND consent_id = $4
           AND last_event_global_position <= $6"#;

/// `LEGACY_CONSENT_POLICY_KEY`, `LEGACY_CONSENT_POLICY_VERSION` and
/// `LEGACY_CONSENT_RECORDED_AT`.
pub const LEGACY_POLICY_KEY: &str = "legacy-consent";
pub const LEGACY_POLICY_VERSION: &str = "legacy";
pub const LEGACY_RECORDED_AT: &str = "1970-01-01T00:00:00.000Z";

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws (a missing consent id, subject type or
    /// subject id), which quarantines the stream.
    Poison(&'static str),
}

/// `normalizeConsentProjectionOptionalString`: a string with something other
/// than JavaScript whitespace, as itself; anything else is absent.
fn optional(value: Option<&Value>) -> Option<&str> {
    match value {
        Some(Value::String(s)) if !js::trim(s).is_empty() => Some(s),
        _ => None,
    }
}

/// The normalized fact `normalizeConsentProjectionFact` returns.
#[derive(Debug, PartialEq)]
struct Consent<'a> {
    consent_id: &'a str,
    subject_type: &'static str,
    subject_id: &'a str,
    user_id: Option<&'a str>,
    account_id: Option<&'a str>,
    policy_key: &'a str,
    policy_version: &'a str,
}

fn normalize(data: &Map<String, Value>) -> Result<Consent<'_>, Stop> {
    let consent_id = optional(data.get("consentId")).ok_or(Stop::Poison("consentId"))?;
    let user_id = optional(data.get("userId"));
    let account_id = optional(data.get("accountId"));
    let subject_type = match data.get("subjectType") {
        Some(Value::String(s)) if s == "user" => "user",
        Some(Value::String(s)) if s == "account" => "account",
        _ if user_id.is_some() => "user",
        _ if account_id.is_some() => "account",
        _ => return Err(Stop::Poison("subjectType")),
    };
    let subject_id = if subject_type == "user" {
        user_id
    } else {
        account_id
    }
    .ok_or(Stop::Poison("subjectId"))?;
    Ok(Consent {
        consent_id,
        subject_type,
        subject_id,
        user_id,
        account_id,
        policy_key: optional(data.get("policyKey")).unwrap_or(LEGACY_POLICY_KEY),
        policy_version: optional(data.get("policyVersion")).unwrap_or(LEGACY_POLICY_VERSION),
    })
}

/// `consentEventTime` for `field`, then `updatedAt`: the fact's recorded time
/// when it is a non-blank string, otherwise that event time.
fn times(row: &Fact, data: &Map<String, Value>, field: &str) -> (String, String) {
    let recorded = optional_str(&row.recorded_at);
    let at = optional(data.get(field))
        .or(recorded)
        .or(optional_str(&row.occurred_at))
        .unwrap_or(LEGACY_RECORDED_AT)
        .to_owned();
    let updated = recorded.map_or_else(|| at.clone(), str::to_owned);
    (at, updated)
}

fn optional_str(s: &str) -> Option<&str> {
    (!js::trim(s).is_empty()).then_some(s)
}

fn own(s: Option<&str>) -> Option<String> {
    s.map(str::to_owned)
}

/// The group a plan is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Consent,
    CurrentState,
}

/// The incumbent's write in `group` for a stored fact, or `None` for another
/// type.
pub fn plan(group: Group, row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let withdrawn = kind == WITHDRAWN;
    if group == Group::Consent && withdrawn {
        // The consent projection's withdrawal reads only the consent id.
        let consent_id = optional(data.get("consentId")).ok_or(Stop::Poison("consentId"))?;
        let (at, updated) = times(row, data, "withdrawnAt");
        return Ok(Some(Statement {
            sql: CONSENT_WITHDRAWN_SQL,
            values: vec![Some(consent_id.to_owned()), Some(at), Some(updated)],
        }));
    }
    let fact = normalize(data)?;
    let (at, updated) = times(
        row,
        data,
        if withdrawn {
            "withdrawnAt"
        } else {
            "recordedAt"
        },
    );
    let position = Some(row.position.to_string());
    Ok(Some(match (group, withdrawn) {
        (Group::Consent, _) => Statement {
            sql: CONSENT_RECORDED_SQL,
            values: vec![
                Some(fact.consent_id.to_owned()),
                Some(fact.subject_type.to_owned()),
                own(fact.user_id),
                own(fact.account_id),
                Some(fact.policy_key.to_owned()),
                Some(fact.policy_version.to_owned()),
                Some(at),
                Some(updated),
            ],
        },
        (Group::CurrentState, false) => Statement {
            sql: CURRENT_RECORDED_SQL,
            values: vec![
                Some(fact.subject_type.to_owned()),
                Some(fact.subject_id.to_owned()),
                own(fact.user_id),
                own(fact.account_id),
                Some(fact.policy_key.to_owned()),
                Some(fact.consent_id.to_owned()),
                Some(fact.policy_version.to_owned()),
                Some("recorded".to_owned()),
                Some(at),
                None,
                position,
                Some(updated),
            ],
        },
        (Group::CurrentState, true) => Statement {
            sql: CURRENT_WITHDRAWN_SQL,
            values: vec![
                Some(fact.subject_type.to_owned()),
                Some(fact.subject_id.to_owned()),
                Some(fact.policy_key.to_owned()),
                Some(fact.consent_id.to_owned()),
                Some(at),
                position,
                Some(updated),
            ],
        },
    }))
}
