//! The leased Auth identity membership projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Identity membership fact becomes
//! the writes of the incumbent `buildAuthIdentityMembershipProjectionHandlers`,
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "auth.identity-membership-projection";
pub const PROJECTION: &str = "auth-identity-membership-projection";
pub const CHECKPOINT: &str = "auth-identity-membership-projection:identity:v1";
pub const LEASE: &str = "projection-group:auth.auth-identity-membership-projection";
pub const GRANTED: &str = "identity.membership.granted";
pub const ROLE_CHANGED: &str = "identity.membership.role-changed";
pub const REVOKED: &str = "identity.membership.revoked";
pub const REINSTATED: &str = "identity.membership.reinstated";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [GRANTED, ROLE_CHANGED, REVOKED, REINSTATED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "auth_identity_memberships",
    "auth_identity_user_memberships",
];
/// `extractIdFromStreamId(event.streamId, "identity.membership-")`.
pub const MEMBERSHIP_STREAM_PREFIX: &str = "identity.membership-";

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
    rejected: "auth identity membership mutation rejected",
    interrupted: "auth identity membership transaction interrupted",
};

/// The granted handler's `upsertRow`, as the helper renders it.
pub const GRANTED_SQL: &str = "INSERT INTO auth_identity_memberships (membership_id, user_id, account_id, role_key, role_permissions, status, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) ON CONFLICT (membership_id) DO UPDATE SET user_id = EXCLUDED.user_id, account_id = EXCLUDED.account_id, role_key = EXCLUDED.role_key, role_permissions = EXCLUDED.role_permissions, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at";
/// `upsertMembershipMirror`'s `upsertRow`: the per-user mirror row.
pub const MIRROR_SQL: &str = "INSERT INTO auth_identity_user_memberships (membership_id, user_id, account_id, role_key, role_permissions, status, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) ON CONFLICT (membership_id) DO UPDATE SET user_id = EXCLUDED.user_id, account_id = EXCLUDED.account_id, role_key = EXCLUDED.role_key, role_permissions = EXCLUDED.role_permissions, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at";
/// The role-changed handler's read of the membership's user, account and status.
pub const ROLE_READ_SQL: &str = "SELECT user_id, account_id, status
         FROM auth_identity_memberships
         WHERE membership_id = $1";
/// The role-changed handler's `updateRow`: an existing row only.
pub const ROLE_SQL: &str = "UPDATE auth_identity_memberships SET role_key = $1, role_permissions = $2::jsonb, updated_at = $3 WHERE membership_id = $4";
/// The revoked and reinstated handlers' read of the user, account and role.
pub const STATUS_READ_SQL: &str = "SELECT user_id, account_id, role_key
         FROM auth_identity_memberships
         WHERE membership_id = $1";
/// Revoked and reinstated, as `transitionStatus` renders them, with the
/// status bound as text.
pub const STATUS_SQL: &str =
    "UPDATE auth_identity_memberships SET status = $1, updated_at = $2 WHERE membership_id = $3";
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
    /// the planned role key and status, or the row's where `None`. The
    /// mirror's grants follow whichever role key it binds.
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

/// The helpers' `JSON.stringify(ROLE_PERMISSIONS[roleKey])` for the `jsonb`
/// cast, for a role key that binds as `key` (`None` for an absent or null
/// member, whose property key is "undefined" or "null"): a role's grants as
/// a JSON array, or `None` (SQL NULL) where the lookup finds no own role, as
/// `JSON.stringify` of undefined or of an inherited method is undefined.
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
) -> Result<Statement, Stop> {
    let grants = role_permissions(role_key.as_deref())?;
    Ok(Statement {
        sql: MIRROR_SQL,
        values: vec![
            Some(membership_id.to_owned()),
            user_id,
            account_id,
            role_key,
            grants,
            status,
            Some(recorded_at.to_owned()),
        ],
    })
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
            let values = vec![
                membership_id,
                user_id,
                account_id,
                role_key,
                grants,
                Some("active".to_owned()),
                recorded(),
            ];
            Plan {
                read: None,
                writes: vec![
                    Statement {
                        sql: GRANTED_SQL,
                        values: values.clone(),
                    },
                    Statement {
                        sql: MIRROR_SQL,
                        values,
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
                        role_key.clone(),
                        grants,
                        recorded(),
                        Some(membership_id.clone()),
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
            let status = if kind == REVOKED { "revoked" } else { "active" };
            Plan {
                read: Some(Statement {
                    sql: STATUS_READ_SQL,
                    values: vec![Some(membership_id.clone())],
                }),
                writes: vec![Statement {
                    sql: STATUS_SQL,
                    values: vec![
                        Some(status.to_owned()),
                        recorded(),
                        Some(membership_id.clone()),
                    ],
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
