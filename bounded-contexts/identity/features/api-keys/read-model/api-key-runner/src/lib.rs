//! The leased Identity API key replay pass, its truncating reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored API key fact becomes the writes of
//! the incumbent `buildApiKeyProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.identity-api-key-projection";
pub const PROJECTION: &str = "identity-api-key-projection";
pub const CHECKPOINT: &str = "identity-api-key-projection:identity:v1";
pub const LEASE: &str = "projection-group:identity.identity-api-key-projection";
pub const CREATED: &str = "identity.api-key.created";
pub const REVOKED: &str = "identity.api-key.revoked";
pub const ROTATED: &str = "identity.api-key.rotated";
pub const USED: &str = "identity.api-key.used";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [CREATED, REVOKED, ROTATED, USED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];
/// The handlers' `STREAM_PREFIX`, which `extractIdFromStreamId` strips.
pub const API_KEY_STREAM_PREFIX: &str = "identity.api-key-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["identity_api_keys", "identity_api_key_lookup"];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_api_keys, identity_api_key_lookup";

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
    rejected: "api key mutation rejected",
    interrupted: "api key transaction interrupted",
};

/// `upsertApiKeyLookup`.
pub const LOOKUP_SQL: &str = r#"INSERT INTO identity_api_key_lookup (
       key_prefix,
       api_key_id,
       user_id,
       status,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (key_prefix) DO UPDATE
     SET api_key_id = $2,
         user_id = $3,
         status = $4,
         updated_at = $5"#;
/// The created handler's key upsert.
pub const CREATED_SQL: &str = r#"INSERT INTO identity_api_keys (
           api_key_id,
           user_id,
           name,
           key_prefix,
           status,
           last_used_at,
           updated_at
         )
         VALUES ($1, $2, $3, $4, 'active', NULL, $5)
         ON CONFLICT (api_key_id) DO UPDATE
         SET user_id = $2,
             name = $3,
             key_prefix = $4,
             status = 'active',
             updated_at = $5"#;
/// The rotated handler's read of the key's user.
pub const ROTATED_READ_SQL: &str = r#"SELECT user_id FROM identity_api_keys WHERE api_key_id = $1"#;
pub const ROTATED_SQL: &str = r#"UPDATE identity_api_keys
         SET key_prefix = $2,
             updated_at = $3
         WHERE api_key_id = $1"#;
/// The revoked handler's read of the key's prefix and user.
pub const REVOKED_READ_SQL: &str =
    r#"SELECT key_prefix, user_id FROM identity_api_keys WHERE api_key_id = $1"#;
pub const REVOKED_SQL: &str = r#"UPDATE identity_api_keys
         SET status = 'revoked',
             updated_at = $2
         WHERE api_key_id = $1"#;
pub const USED_SQL: &str = r#"UPDATE identity_api_keys
         SET last_used_at = $2,
             updated_at = $3
         WHERE api_key_id = $1"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What the incumbent does with the row its read returns, if any.
#[derive(Debug, PartialEq)]
pub enum Then {
    Nothing,
    /// Rotated: when the read found a user (a non-empty `user_id`), upsert
    /// the lookup for the new prefix as active.
    LookupForUser {
        key_prefix: Option<String>,
        api_key_id: String,
        recorded_at: String,
    },
    /// Revoked: when the read found the key, upsert the lookup for its
    /// stored prefix and user as revoked.
    LookupForRow {
        api_key_id: String,
        recorded_at: String,
    },
}

/// The incumbent's statements for a fact: an optional read run first, then
/// the writes in order, then the lookup the read decides.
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
    /// outside `identity.api-key-`), which quarantines the stream.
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

/// `upsertApiKeyLookup(db, keyPrefix, apiKeyId, userId, status, updatedAt)`.
pub fn lookup(
    key_prefix: Option<String>,
    api_key_id: &str,
    user_id: Option<String>,
    status: &str,
    recorded_at: &str,
) -> Statement {
    Statement {
        sql: LOOKUP_SQL,
        values: vec![
            key_prefix,
            Some(api_key_id.to_owned()),
            user_id,
            Some(status.to_owned()),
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
            .strip_prefix(API_KEY_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    Ok(match kind {
        CREATED => {
            let api_key_id = member("apiKeyId")?;
            let user_id = member("userId")?;
            let name = member("name")?;
            let key_prefix = member("keyPrefix")?;
            let key = Statement {
                sql: CREATED_SQL,
                values: vec![
                    api_key_id.clone(),
                    user_id.clone(),
                    name,
                    key_prefix.clone(),
                    recorded(),
                ],
            };
            let lookup = Statement {
                sql: LOOKUP_SQL,
                values: vec![
                    key_prefix,
                    api_key_id,
                    user_id,
                    Some("active".to_owned()),
                    recorded(),
                ],
            };
            Plan {
                read: None,
                writes: vec![key, lookup],
                then: Then::Nothing,
            }
        }
        ROTATED => {
            let api_key_id = stream_key()?;
            let key_prefix = member("keyPrefix")?;
            Plan {
                read: Some(Statement {
                    sql: ROTATED_READ_SQL,
                    values: vec![Some(api_key_id.clone())],
                }),
                writes: vec![Statement {
                    sql: ROTATED_SQL,
                    values: vec![Some(api_key_id.clone()), key_prefix.clone(), recorded()],
                }],
                then: Then::LookupForUser {
                    key_prefix,
                    api_key_id,
                    recorded_at: recorded_at.to_owned(),
                },
            }
        }
        REVOKED => {
            let api_key_id = stream_key()?;
            Plan {
                read: Some(Statement {
                    sql: REVOKED_READ_SQL,
                    values: vec![Some(api_key_id.clone())],
                }),
                writes: vec![Statement {
                    sql: REVOKED_SQL,
                    values: vec![Some(api_key_id.clone()), recorded()],
                }],
                then: Then::LookupForRow {
                    api_key_id,
                    recorded_at: recorded_at.to_owned(),
                },
            }
        }
        _ => {
            let api_key_id = stream_key()?;
            let used_at = member("usedAt")?;
            Plan {
                read: None,
                writes: vec![Statement {
                    sql: USED_SQL,
                    values: vec![Some(api_key_id), used_at, recorded()],
                }],
                then: Then::Nothing,
            }
        }
    })
}
