//! The Auth group `auth-identity-account-capability-projection` over its one
//! Identity subscription: fenced passes under the group's lease, replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored grant or revoke becomes the upsert of the incumbent
//! `buildAuthIdentityAccountCapabilityProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "auth.identity-account-capability-projection";
pub const PROJECTION: &str = "auth-identity-account-capability-projection";
pub const CHECKPOINT: &str = "auth-identity-account-capability-projection:identity:v1";
pub const LEASE: &str = "projection-group:auth.auth-identity-account-capability-projection";
pub const GRANTED: &str = "identity.account-capability.granted";
pub const REVOKED: &str = "identity.account-capability.revoked";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 2] = [GRANTED, REVOKED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["auth_identity_account_capabilities"];
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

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
    rejected: "auth identity account capability mutation rejected",
    interrupted: "auth identity account capability transaction interrupted",
};

/// `projectAccountCapabilityAssignment`'s upsert, as the incumbent sends it.
pub const ASSIGNMENT_SQL: &str = "INSERT INTO auth_identity_account_capabilities
       (tenant_id, account_id, capability_key, assignment_id, version, status, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (tenant_id, account_id, capability_key) DO UPDATE
       SET assignment_id = EXCLUDED.assignment_id,
           version = EXCLUDED.version,
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at
       WHERE auth_identity_account_capabilities.version < EXCLUDED.version";

#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// `parseAccountCapabilityAssignmentFact` throws, which quarantines the
    /// stream.
    Poison,
}

/// A grant or revoke whose fields the incumbent's parse accepts, before its
/// tenant is compared with the stored event's.
#[derive(Debug, PartialEq)]
pub struct Assignment {
    pub tenant_id: String,
    pub account_id: String,
    pub capability_key: String,
    pub assignment_id: String,
    /// A safe integer of at least 1.
    pub version: i64,
    pub status: &'static str,
}

/// The fact's assignment, or `None` for a type the group has no handler for.
/// Every check of the incumbent's parse except the tenant comparison, which
/// needs the stored event's tenant.
pub fn assignment(row: &Fact) -> Result<Option<Assignment>, Stop> {
    let status = match row.kind.as_str() {
        GRANTED => "granted",
        REVOKED => "revoked",
        _ => return Ok(None),
    };
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    parse(data, status).map(Some)
}

fn parse(data: &Map<String, Value>, status: &'static str) -> Result<Assignment, Stop> {
    let text = |name: &str| match data.get(name) {
        Some(Value::String(value)) => Ok(value.clone()),
        _ => Err(Stop::Poison),
    };
    Ok(Assignment {
        tenant_id: text("tenantId")?,
        account_id: text("accountId")?,
        capability_key: text("capabilityKey")?,
        assignment_id: text("assignmentId")?,
        version: version(data.get("version")).ok_or(Stop::Poison)?,
        status,
    })
}

/// `typeof version === "number" && Number.isSafeInteger(version) && version >= 1`,
/// on the double `JSON.parse` reads.
fn version(value: Option<&Value>) -> Option<i64> {
    let number = value?.as_f64()?;
    (number.is_finite() && number.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(&number))
        .then_some(number as i64)
}

/// The upsert for an assignment whose tenant is the stored event's
/// (`tenantId !== eventTenantId` throws). `recorded_at` is
/// `event.timing.recordedAt`. A safe integer prints as its digits, as
/// node-postgres sends `String(version)`.
pub fn statement(
    assignment: &Assignment,
    event_tenant: &str,
    recorded_at: &str,
) -> Result<Statement, Stop> {
    if assignment.tenant_id != event_tenant {
        return Err(Stop::Poison);
    }
    Ok(Statement {
        sql: ASSIGNMENT_SQL,
        values: vec![
            Some(assignment.tenant_id.clone()),
            Some(assignment.account_id.clone()),
            Some(assignment.capability_key.clone()),
            Some(assignment.assignment_id.clone()),
            Some(assignment.version.to_string()),
            Some(assignment.status.to_owned()),
            Some(recorded_at.to_owned()),
        ],
    })
}
