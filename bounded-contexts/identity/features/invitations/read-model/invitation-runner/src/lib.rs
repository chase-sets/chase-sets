//! The leased Identity invitation replay pass, its truncating reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored invitation fact becomes the write of
//! the incumbent `buildInvitationProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.identity-invitation-projection";
pub const PROJECTION: &str = "identity-invitation-projection";
pub const CHECKPOINT: &str = "identity-invitation-projection:identity:v1";
pub const LEASE: &str = "projection-group:identity.identity-invitation-projection";
pub const ACCEPTED: &str = "identity.invitation.accepted";
pub const CANCELLED: &str = "identity.invitation.cancelled";
pub const CREATED: &str = "identity.invitation.created";
pub const DECLINED: &str = "identity.invitation.declined";
pub const EXPIRED: &str = "identity.invitation.expired";
pub const RESENT: &str = "identity.invitation.resent";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [ACCEPTED, CANCELLED, CREATED, DECLINED, EXPIRED, RESENT];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];
/// The handlers' `STREAM_PREFIX`, which `extractIdFromStreamId` strips.
pub const INVITATION_STREAM_PREFIX: &str = "identity.invitation-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["identity_invitations"];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_invitations";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "identity",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "invitation mutation rejected",
    interrupted: "invitation transaction interrupted",
};

/// The created handler's invitation upsert, as pending.
pub const CREATED_SQL: &str = r#"INSERT INTO identity_invitations (
           invitation_id,
           account_id,
           email,
           role_key,
           status,
           expires_at,
           accepted_by_user_id,
           updated_at
         )
         VALUES ($1, $2, $3, $4, 'pending', $5, NULL, $6)
         ON CONFLICT (invitation_id) DO UPDATE
         SET account_id = $2,
             email = $3,
             role_key = $4,
             status = 'pending',
             expires_at = $5,
             accepted_by_user_id = NULL,
             updated_at = $6"#;
/// The resent handler's new expiry.
pub const RESENT_SQL: &str = r#"UPDATE identity_invitations
         SET expires_at = $2,
             updated_at = $3
         WHERE invitation_id = $1"#;
/// The cancelled handler's status.
pub const CANCELLED_SQL: &str = r#"UPDATE identity_invitations
         SET status = 'cancelled',
             updated_at = $2
         WHERE invitation_id = $1"#;
/// The accepted handler's status and accepting user.
pub const ACCEPTED_SQL: &str = r#"UPDATE identity_invitations
         SET status = 'accepted',
             accepted_by_user_id = $2,
             updated_at = $3
         WHERE invitation_id = $1"#;
/// The declined handler's status.
pub const DECLINED_SQL: &str = r#"UPDATE identity_invitations
         SET status = 'declined',
             updated_at = $2
         WHERE invitation_id = $1"#;
/// The expired handler's status.
pub const EXPIRED_SQL: &str = r#"UPDATE identity_invitations
         SET status = 'expired',
             updated_at = $2
         WHERE invitation_id = $1"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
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
    /// The incumbent's handler throws (`extractIdFromStreamId` on a stream
    /// outside `identity.invitation-`), which quarantines the stream.
    Poison(&'static str),
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// The incumbent's statement for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, &row.stream, &row.recorded_at).map(Some)
}

/// The statement for a payload object; `recorded_at` is
/// `event.timing.recordedAt`. Each handler's throw comes before its binds, as
/// in the incumbent, whose transaction rolls back whatever it bound first.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    recorded_at: &str,
) -> Result<Statement, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = || Some(recorded_at.to_owned());
    // extractIdFromStreamId throws on another prefix.
    let stream_id = || {
        stream
            .strip_prefix(INVITATION_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    Ok(match kind {
        CREATED => Statement {
            sql: CREATED_SQL,
            values: vec![
                member("invitationId")?,
                member("accountId")?,
                member("email")?,
                member("roleKey")?,
                member("expiresAt")?,
                recorded(),
            ],
        },
        RESENT => {
            let id = stream_id()?;
            Statement {
                sql: RESENT_SQL,
                values: vec![Some(id), member("expiresAt")?, recorded()],
            }
        }
        ACCEPTED => {
            let id = stream_id()?;
            Statement {
                sql: ACCEPTED_SQL,
                values: vec![Some(id), member("userId")?, recorded()],
            }
        }
        CANCELLED => Statement {
            sql: CANCELLED_SQL,
            values: vec![Some(stream_id()?), recorded()],
        },
        DECLINED => Statement {
            sql: DECLINED_SQL,
            values: vec![Some(stream_id()?), recorded()],
        },
        _ => Statement {
            sql: EXPIRED_SQL,
            values: vec![Some(stream_id()?), recorded()],
        },
    })
}
