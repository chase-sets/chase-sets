//! The leased Identity membership replay pass, its truncating reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored membership fact becomes the
//! writes of the incumbent `buildMembershipProjectionHandlers`, with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.identity-membership-projection";
pub const PROJECTION: &str = "identity-membership-projection";
pub const CHECKPOINT: &str = "identity-membership-projection:identity:v1";
pub const LEASE: &str = "projection-group:identity.identity-membership-projection";
pub const GRANTED: &str = "identity.membership.granted";
pub const REINSTATED: &str = "identity.membership.reinstated";
pub const REVOKED: &str = "identity.membership.revoked";
pub const ROLE_CHANGED: &str = "identity.membership.role-changed";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [GRANTED, REINSTATED, REVOKED, ROLE_CHANGED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];
/// The handlers' `STREAM_PREFIX`, which `extractIdFromStreamId` strips.
pub const MEMBERSHIP_STREAM_PREFIX: &str = "identity.membership-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["identity_memberships", "identity_user_memberships"];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_memberships, identity_user_memberships";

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
    rejected: "membership mutation rejected",
    interrupted: "membership transaction interrupted",
};

/// `upsertMembershipMirror`: the per-user mirror row.
pub const MIRROR_SQL: &str = r#"INSERT INTO identity_user_memberships (
       membership_id,
       user_id,
       account_id,
       role_key,
       status,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (membership_id) DO UPDATE
     SET user_id = $2,
         account_id = $3,
         role_key = $4,
         status = $5,
         updated_at = $6"#;
/// The granted handler's upsert.
pub const GRANTED_SQL: &str = r#"INSERT INTO identity_memberships (
           membership_id,
           user_id,
           account_id,
           role_key,
           role_permissions,
           status,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, 'active', $6)
         ON CONFLICT (membership_id) DO UPDATE
         SET user_id = $2,
             account_id = $3,
             role_key = $4,
             role_permissions = $5::jsonb,
             status = 'active',
             updated_at = $6"#;
/// The role-changed handler's read of the membership's user, account and status.
pub const ROLE_READ_SQL: &str = r#"SELECT user_id, account_id, status
         FROM identity_memberships
         WHERE membership_id = $1"#;
/// The role-changed handler's update.
pub const ROLE_SQL: &str = r#"UPDATE identity_memberships
         SET role_key = $2,
             role_permissions = $3::jsonb,
             updated_at = $4
         WHERE membership_id = $1"#;
/// The revoked and reinstated handlers' read of the user, account and role.
pub const STATUS_READ_SQL: &str = r#"SELECT user_id, account_id, role_key
         FROM identity_memberships
         WHERE membership_id = $1"#;
/// The revoked handler's update.
pub const REVOKED_SQL: &str = r#"UPDATE identity_memberships
         SET status = 'revoked',
             updated_at = $2
         WHERE membership_id = $1"#;
/// The reinstated handler's update.
pub const REINSTATED_SQL: &str = r#"UPDATE identity_memberships
         SET status = 'active',
             updated_at = $2
         WHERE membership_id = $1"#;

/// `ROLE_PERMISSIONS`, in declaration order, with presets spread.
pub const ROLE_PERMISSIONS: &[(&str, &[&str])] = &[
    (
        "platform-admin",
        &[
            "payout-review-holds.manage",
            "payouts.manage",
            "payouts.reconcile",
            "payouts.platform.view",
            "provider-connections.view",
            "accounts.manage",
            "accounts.view",
            "catalog.manage",
            "catalog.view",
            "commercial-terms.agreements.manage",
            "commercial-terms.manage",
            "commercial-terms.view",
            "customer-feedback.privacy.audit-feedback-privacy",
            "customer-feedback.privacy.export-sensitive-feedback",
            "customer-feedback.privacy.manage-feedback-holds",
            "customer-feedback.privacy.redact-feedback",
            "customer-feedback.privacy.view-comments",
            "google-shopping.manage",
            "google-shopping.view",
            "listing-evidence-policy.activate",
            "listing-evidence-policy.draft",
            "listing-evidence-policy.validate",
            "listing-evidence-policy.view",
            "insights-dashboards.view",
            "memberships.manage",
            "memberships.view",
            "postage-policies.manage",
            "postage-policies.view",
            "return-intake.manage",
            "return-intake.view",
            "projection-operations.operate",
            "projection-operations.rebuild",
            "projection-operations.view",
            "platform-feedback.export",
            "platform-feedback.manage",
            "platform-feedback.view",
            "platform-policy.manage",
            "platform-policy.view",
            "public-presence.manage",
            "public-presence.view",
            "recovered-inventory.evidence",
            "recovered-inventory.manage",
            "recovered-inventory.view",
            "reported-content.view",
            "security.manage",
            "security.platform.manage",
            "support.manage",
            "support.platform.manage",
            "support.platform.view",
            "support.remedies.approve",
            "support.remedies.approve-elevated",
            "support.remedies.correct",
            "support.remedies.override-return",
            "support.remedies.propose",
            "support.remedies.retry",
            "support.remedies.waive",
            "support.view",
            "wallet-adjustments.approve",
            "wallet-adjustments.create",
            "wallet-adjustments.reverse",
            "wallet-adjustments.view",
        ],
    ),
    (
        "owner",
        &[
            "accounts.manage",
            "accounts.view",
            "channels.manage",
            "channels.view",
            "fulfillment.manage",
            "fulfillment.view",
            "memberships.manage",
            "memberships.view",
            "inventory.manage",
            "inventory.view",
            "listings.manage",
            "listings.view",
            "offers.manage",
            "offers.view",
            "orders.manage",
            "orders.view",
            "payouts.request",
            "payouts.setup",
            "payouts.view",
            "pricing.manage",
            "pricing.view",
            "reputation.manage",
            "reputation.view",
            "support.manage",
            "support.view",
            "security.manage",
        ],
    ),
    (
        "manager",
        &[
            "accounts.view",
            "channels.manage",
            "channels.view",
            "fulfillment.manage",
            "fulfillment.view",
            "memberships.manage",
            "memberships.view",
            "inventory.manage",
            "inventory.view",
            "listings.manage",
            "listings.view",
            "offers.manage",
            "offers.view",
            "orders.manage",
            "orders.view",
            "payouts.request",
            "payouts.setup",
            "payouts.view",
            "pricing.manage",
            "pricing.view",
            "reputation.manage",
            "reputation.view",
            "support.manage",
            "support.view",
        ],
    ),
    (
        "fulfillment",
        &[
            "accounts.view",
            "channels.view",
            "fulfillment.manage",
            "fulfillment.view",
            "memberships.view",
            "inventory.view",
            "listings.view",
            "offers.view",
            "orders.view",
            "pricing.view",
            "reputation.view",
            "support.manage",
            "support.view",
        ],
    ),
    (
        "viewer",
        &[
            "accounts.view",
            "channels.view",
            "fulfillment.view",
            "memberships.view",
            "inventory.view",
            "listings.view",
            "offers.view",
            "orders.view",
            "payouts.view",
            "pricing.view",
            "reputation.view",
            "support.view",
        ],
    ),
];

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What the incumbent does with the membership row its read returns.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// `if (row)`: upsert the mirror with the row's user and account, and
    /// the planned role and status, or the row's where `None`.
    Mirror {
        membership_id: String,
        role_key: Option<Option<String>>,
        status: Option<&'static str>,
        recorded_at: String,
    },
}

/// The incumbent's statements for a fact: an optional read run first, then
/// the writes in order, then the mirror the read decides.
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub read: Option<Statement>,
    pub writes: Vec<Statement>,
    pub then: Then,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws (`extractIdFromStreamId` on a stream
    /// outside `identity.membership-`), which quarantines the stream.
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
    /// A role key of `__proto__`, whose lookup reads `Object.prototype` and
    /// stores `{}`. No producer writes one; the group stalls.
    PrototypeRole,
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

/// `JSON.stringify(ROLE_PERMISSIONS[roleKey])` for a role key that binds as
/// `key` (`None` for an absent or null member, whose property key is
/// "undefined" or "null"): a role's grants as a JSON array, or `None` (SQL
/// NULL) where the lookup finds no own role, as `JSON.stringify` of
/// undefined or of an inherited method is undefined.
pub fn role_permissions(key: Option<&str>) -> Result<Option<String>, Stop> {
    let Some(key) = key else {
        return Ok(None);
    };
    if key == "__proto__" {
        return Err(Stop::PrototypeRole);
    }
    Ok(ROLE_PERMISSIONS
        .iter()
        .find(|(role, _)| *role == key)
        .map(|(_, grants)| Value::from(grants.to_vec()).to_string()))
}

/// `upsertMembershipMirror(db, membershipId, userId, accountId, roleKey, status, updatedAt)`.
pub fn mirror(
    membership_id: &str,
    user_id: Option<String>,
    account_id: Option<String>,
    role_key: Option<String>,
    status: Option<String>,
    recorded_at: &str,
) -> Statement {
    Statement {
        sql: MIRROR_SQL,
        values: vec![
            Some(membership_id.to_owned()),
            user_id,
            account_id,
            role_key,
            status,
            Some(recorded_at.to_owned()),
        ],
    }
}

/// The incumbent's statements for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, &row.stream, &row.recorded_at).map(Some)
}

/// The statements for a payload object; `recorded_at` is
/// `event.timing.recordedAt`. Each handler's throw comes before its binds, as
/// in the incumbent, whose transaction rolls back whatever it bound first.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    recorded_at: &str,
) -> Result<Plan, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = || Some(recorded_at.to_owned());
    // extractIdFromStreamId throws on another prefix.
    let stream_key = || {
        stream
            .strip_prefix(MEMBERSHIP_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    Ok(match kind {
        GRANTED => {
            let membership_id = member("membershipId")?;
            let user_id = member("userId")?;
            let account_id = member("accountId")?;
            let role_key = member("roleKey")?;
            let grants = role_permissions(role_key.as_deref())?;
            Plan {
                read: None,
                writes: vec![
                    Statement {
                        sql: GRANTED_SQL,
                        values: vec![
                            membership_id.clone(),
                            user_id.clone(),
                            account_id.clone(),
                            role_key.clone(),
                            grants,
                            recorded(),
                        ],
                    },
                    Statement {
                        sql: MIRROR_SQL,
                        values: vec![
                            membership_id,
                            user_id,
                            account_id,
                            role_key,
                            Some("active".to_owned()),
                            recorded(),
                        ],
                    },
                ],
                then: Then::Nothing,
            }
        }
        ROLE_CHANGED => {
            let membership_id = stream_key()?;
            let role_key = member("roleKey")?;
            let grants = role_permissions(role_key.as_deref())?;
            Plan {
                read: Some(Statement {
                    sql: ROLE_READ_SQL,
                    values: vec![Some(membership_id.clone())],
                }),
                writes: vec![Statement {
                    sql: ROLE_SQL,
                    values: vec![
                        Some(membership_id.clone()),
                        role_key.clone(),
                        grants,
                        recorded(),
                    ],
                }],
                then: Then::Mirror {
                    membership_id,
                    role_key: Some(role_key),
                    status: None,
                    recorded_at: recorded_at.to_owned(),
                },
            }
        }
        _ => {
            let membership_id = stream_key()?;
            let (sql, status) = if kind == REVOKED {
                (REVOKED_SQL, "revoked")
            } else {
                (REINSTATED_SQL, "active")
            };
            Plan {
                read: Some(Statement {
                    sql: STATUS_READ_SQL,
                    values: vec![Some(membership_id.clone())],
                }),
                writes: vec![Statement {
                    sql,
                    values: vec![Some(membership_id.clone()), recorded()],
                }],
                then: Then::Mirror {
                    membership_id,
                    role_key: None,
                    status: Some(status),
                    recorded_at: recorded_at.to_owned(),
                },
            }
        }
    })
}
