//! The leased Identity shipping address replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored shipping address
//! fact becomes the writes of the incumbent
//! `buildShippingAddressProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.identity-shipping-address-projection";
pub const PROJECTION: &str = "identity-shipping-address-projection";
pub const CHECKPOINT: &str = "identity-shipping-address-projection:identity:v1";
pub const LEASE: &str = "projection-group:identity.identity-shipping-address-projection";
pub const ADDED: &str = "identity.shipping-address.added";
pub const ARCHIVED: &str = "identity.shipping-address.archived";
pub const DEFAULT_SET: &str = "identity.shipping-address.default-set";
pub const UPDATED: &str = "identity.shipping-address.updated";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [ADDED, ARCHIVED, DEFAULT_SET, UPDATED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["identity_shipping_addresses"];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_shipping_addresses";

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
    rejected: "shipping address mutation rejected",
    interrupted: "shipping address transaction interrupted",
};

/// `clearDefault`: every other address of the account stops being the default.
pub const CLEAR_DEFAULT_SQL: &str = r#"UPDATE identity_shipping_addresses
     SET is_default = false
     WHERE account_id = $1
       AND shipping_address_id <> $2"#;
/// The added handler's address upsert, unarchived.
pub const ADDED_SQL: &str = r#"INSERT INTO identity_shipping_addresses (
           shipping_address_id,
           account_id,
           label,
           recipient_name,
           company,
           line1,
           line2,
           city,
           state,
           postal_code,
           country,
           phone,
           email,
           verification,
           is_default,
           is_archived,
           created_at,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, false, $16, $17)
         ON CONFLICT (shipping_address_id) DO UPDATE
         SET account_id = $2,
             label = $3,
             recipient_name = $4,
             company = $5,
             line1 = $6,
             line2 = $7,
             city = $8,
             state = $9,
             postal_code = $10,
             country = $11,
             phone = $12,
             email = $13,
             verification = $14::jsonb,
             is_default = $15,
             is_archived = false,
             created_at = $16,
             updated_at = $17"#;
/// The updated handler's address update, scoped to its account.
pub const UPDATED_SQL: &str = r#"UPDATE identity_shipping_addresses
         SET label = $2,
             recipient_name = $3,
             company = $4,
             line1 = $5,
             line2 = $6,
             city = $7,
             state = $8,
             postal_code = $9,
             country = $10,
             phone = $11,
             email = $12,
             verification = $13::jsonb,
             is_default = $14,
             updated_at = $15
         WHERE shipping_address_id = $1
           AND account_id = $16"#;
/// The default-set handler's promotion of an unarchived address.
pub const DEFAULT_SET_SQL: &str = r#"UPDATE identity_shipping_addresses
         SET is_default = true,
             updated_at = $3
         WHERE account_id = $1
           AND shipping_address_id = $2
           AND is_archived = false"#;
/// The archived handler's archive, which also drops the default.
pub const ARCHIVED_SQL: &str = r#"UPDATE identity_shipping_addresses
         SET is_archived = true,
             is_default = false,
             updated_at = $2
         WHERE shipping_address_id = $1
           AND account_id = $3"#;
/// The archived handler's promotion of the named replacement default.
pub const PROMOTED_SQL: &str = r#"UPDATE identity_shipping_addresses
           SET is_default = true,
               updated_at = $3
           WHERE account_id = $1
             AND shipping_address_id = $2
             AND is_archived = false"#;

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
    /// The incumbent's handler throws (reading a member of a missing or null
    /// `address`), which quarantines the stream. The throw comes whatever the
    /// handler bound before it, so it outranks the stalls below.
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

/// JavaScript truthiness of a payload member, as the handlers' `if` tests it.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// The incumbent's statements for a stored fact, in order, or `None` for
/// another type.
pub fn plan(row: &Fact) -> Result<Option<Vec<Statement>>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data).map(Some)
}

/// The statements for a payload object.
pub fn plan_data(kind: &str, data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let clear_default = |except: &'static str| -> Result<Statement, Stop> {
        Ok(Statement {
            sql: CLEAR_DEFAULT_SQL,
            values: vec![member("accountId")?, member(except)?],
        })
    };
    let mut writes = Vec::new();
    match kind {
        ADDED | UPDATED => {
            // `data.address.name` throws on a missing or null address. Any
            // other non-object address reads every member as undefined.
            let address = match data.get("address") {
                None | Some(Value::Null) => return Err(Stop::Poison("address")),
                Some(Value::Object(address)) => Some(address),
                Some(_) => None,
            };
            let field = |name: &'static str| bind(address.and_then(|a| a.get(name)), name);
            // `JSON.stringify(verification ?? null)` cast to jsonb, so its
            // member order and number spelling do not reach the row.
            let verification = Some(js::stringify(
                address
                    .and_then(|a| a.get("verification"))
                    .unwrap_or(&Value::Null),
            ));
            let address_values = || -> Result<Vec<Option<String>>, Stop> {
                Ok(vec![
                    field("name")?,
                    field("company")?,
                    field("line1")?,
                    field("line2")?,
                    field("city")?,
                    field("state")?,
                    field("postalCode")?,
                    field("country")?,
                    field("phone")?,
                    field("email")?,
                    verification.clone(),
                ])
            };
            if truthy(data.get("isDefault")) {
                writes.push(clear_default("shippingAddressId")?);
            }
            let values = if kind == ADDED {
                let at = member("addedAt")?;
                let mut values = vec![
                    member("shippingAddressId")?,
                    member("accountId")?,
                    member("label")?,
                ];
                values.extend(address_values()?);
                values.extend([member("isDefault")?, at.clone(), at]);
                values
            } else {
                let mut values = vec![member("shippingAddressId")?, member("label")?];
                values.extend(address_values()?);
                values.extend([
                    member("isDefault")?,
                    member("updatedAt")?,
                    member("accountId")?,
                ]);
                values
            };
            writes.push(Statement {
                sql: if kind == ADDED {
                    ADDED_SQL
                } else {
                    UPDATED_SQL
                },
                values,
            });
        }
        DEFAULT_SET => {
            writes.push(clear_default("shippingAddressId")?);
            writes.push(Statement {
                sql: DEFAULT_SET_SQL,
                values: vec![
                    member("accountId")?,
                    member("shippingAddressId")?,
                    member("setAt")?,
                ],
            });
        }
        _ => {
            writes.push(Statement {
                sql: ARCHIVED_SQL,
                values: vec![
                    member("shippingAddressId")?,
                    member("archivedAt")?,
                    member("accountId")?,
                ],
            });
            if truthy(data.get("promotedDefaultShippingAddressId")) {
                writes.push(clear_default("promotedDefaultShippingAddressId")?);
                writes.push(Statement {
                    sql: PROMOTED_SQL,
                    values: vec![
                        member("accountId")?,
                        member("promotedDefaultShippingAddressId")?,
                        member("archivedAt")?,
                    ],
                });
            }
        }
    }
    Ok(writes)
}
