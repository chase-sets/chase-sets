//! The leased Auth identity invitation projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Identity invitation fact becomes the one statement of
//! the incumbent `buildAuthIdentityInvitationProjectionHandlers`, with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "auth.identity-invitation-projection";
pub const PROJECTION: &str = "auth-identity-invitation-projection";
pub const CHECKPOINT: &str = "auth-identity-invitation-projection:identity:v1";
pub const LEASE: &str = "projection-group:auth.auth-identity-invitation-projection";
pub const CREATED: &str = "identity.invitation.created";
pub const RESENT: &str = "identity.invitation.resent";
pub const CANCELLED: &str = "identity.invitation.cancelled";
pub const ACCEPTED: &str = "identity.invitation.accepted";
pub const DECLINED: &str = "identity.invitation.declined";
pub const EXPIRED: &str = "identity.invitation.expired";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [CREATED, RESENT, CANCELLED, ACCEPTED, DECLINED, EXPIRED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["auth_identity_invitations"];
/// `extractIdFromStreamId(event.streamId, "identity.invitation-")`.
pub const INVITATION_STREAM_PREFIX: &str = "identity.invitation-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "auth",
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
    rejected: "auth identity invitation mutation rejected",
    interrupted: "auth identity invitation transaction interrupted",
};

/// `identity.invitation.created`, as `upsertRow` renders it with no
/// `updateColumns`: every insert column but the conflict column is updated.
pub const CREATED_SQL: &str = "INSERT INTO auth_identity_invitations (invitation_id, account_id, email, role_key, status, expires_at, accepted_by_user_id, invited_by_user_id, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (invitation_id) DO UPDATE SET account_id = EXCLUDED.account_id, email = EXCLUDED.email, role_key = EXCLUDED.role_key, status = EXCLUDED.status, expires_at = EXCLUDED.expires_at, accepted_by_user_id = EXCLUDED.accepted_by_user_id, invited_by_user_id = EXCLUDED.invited_by_user_id, updated_at = EXCLUDED.updated_at";

/// The position of `invited_by_user_id` among the created statement's binds:
/// the stored event's audit actor, which the write reads before it runs.
pub const INVITED_BY: usize = 7;

/// `identity.invitation.resent`, as `updateRow` renders it: an existing row only.
pub const RESENT_SQL: &str =
    "UPDATE auth_identity_invitations SET expires_at = $1, updated_at = $2 WHERE invitation_id = $3";

/// `identity.invitation.accepted`, as `updateRow` renders it: an existing row only.
pub const ACCEPTED_SQL: &str = "UPDATE auth_identity_invitations SET status = $1, accepted_by_user_id = $2, updated_at = $3 WHERE invitation_id = $4";

/// Cancelled, declined and expired, as `transitionStatus` renders them, with
/// the status bound as text.
pub const STATUS_SQL: &str =
    "UPDATE auth_identity_invitations SET status = $1, updated_at = $2 WHERE invitation_id = $3";

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value. A creation's
/// `invited_by_user_id` (`INVITED_BY`) is `None` here and `audited` is set:
/// the write binds the stored audit actor there.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
    pub audited: bool,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls rather than write a
    /// different text.
    Bind(&'static str),
    /// An email whose lowercase depends on Unicode case tables beyond ASCII.
    /// The group stalls rather than risk a different text from V8's.
    Case,
    /// The handler throws: a stream id without the invitation prefix, or an
    /// email that is not a string (`normalizeAuthEmail` calls `trim` on it).
    /// Its strict-per-stream policy quarantines the stream, and so does this
    /// port.
    Poison(&'static str),
}

/// The incumbent's statement for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let recorded = Some(row.recorded_at.clone());
    let stream_invitation = || {
        row.stream
            .strip_prefix(INVITATION_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    Ok(Some(match kind {
        // The values object is built (and the email normalized) before
        // node-postgres prepares any bind, so a non-string email throws first.
        CREATED => {
            let email = match data.get("email") {
                Some(Value::String(email)) => normalize_email(email)?,
                _ => return Err(Stop::Poison("email")),
            };
            Statement {
                sql: CREATED_SQL,
                values: vec![
                    bind(data, "invitationId")?,
                    bind(data, "accountId")?,
                    Some(email),
                    bind(data, "roleKey")?,
                    Some("pending".into()),
                    bind(data, "expiresAt")?,
                    None,
                    None,
                    recorded,
                ],
                audited: true,
            }
        }
        // The stream's invitation id is read before the members are bound.
        RESENT => {
            let invitation = stream_invitation()?;
            Statement {
                sql: RESENT_SQL,
                values: vec![bind(data, "expiresAt")?, recorded, Some(invitation)],
                audited: false,
            }
        }
        ACCEPTED => {
            let invitation = stream_invitation()?;
            Statement {
                sql: ACCEPTED_SQL,
                values: vec![
                    Some("accepted".into()),
                    bind(data, "userId")?,
                    recorded,
                    Some(invitation),
                ],
                audited: false,
            }
        }
        _ => {
            let invitation = stream_invitation()?;
            let status = match kind {
                CANCELLED => "cancelled",
                DECLINED => "declined",
                _ => "expired",
            };
            Statement {
                sql: STATUS_SQL,
                values: vec![Some(status.into()), recorded, Some(invitation)],
                audited: false,
            }
        }
    }))
}

/// `normalizeAuthEmail`: `value.trim().toLowerCase()`. ASCII lowercases
/// exactly. A non-ASCII character that Rust's case tables would change is
/// refused, so every written email is one V8 leaves the same; the tests pin
/// Rust's tables at or above the Unicode version of the incumbent's Node.
pub fn normalize_email(value: &str) -> Result<String, Stop> {
    let trimmed = js::trim(value);
    if trimmed
        .chars()
        .any(|c| !c.is_ascii() && !c.to_lowercase().eq([c]))
    {
        return Err(Stop::Case);
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}
