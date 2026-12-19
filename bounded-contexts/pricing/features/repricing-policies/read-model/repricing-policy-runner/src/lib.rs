//! The leased Pricing repricing policy replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored policy fact becomes the statement of the
//! incumbent `buildRepricingPolicyProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.pricing-repricing-policy-projection";
pub const PROJECTION: &str = "pricing-repricing-policy-projection";
pub const CHECKPOINT: &str = "pricing-repricing-policy-projection:pricing:v1";
pub const LEASE: &str = "projection-group:pricing.pricing-repricing-policy-projection";
pub const CREATED: &str = "pricing.repricing-policy.created";
pub const DELETED: &str = "pricing.repricing-policy.deleted";
pub const PAUSED: &str = "pricing.repricing-policy.paused";
pub const RESUMED: &str = "pricing.repricing-policy.resumed";
pub const REVISED: &str = "pricing.repricing-policy.revised";
/// The worker graph's order (sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [CREATED, DELETED, PAUSED, RESUMED, REVISED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["pricing."];
/// The prefix the handlers' `extractIdFromStreamId` strips.
pub const POLICY_STREAM_PREFIX: &str = "pricing.repricing-policy-";
/// The group's `ownedTables`. Its reset is replay-only: a creation does
/// nothing over an existing row and every other write sets its columns, so a
/// replay in order converges over the kept rows.
pub const OWNED_TABLES: &[&str] = &["pricing_repricing_policies"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "pricing",
    target: "pricing",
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
    rejected: "repricing policy mutation rejected",
    interrupted: "repricing policy transaction interrupted",
};

pub const CREATED_SQL: &str = r#"INSERT INTO pricing_repricing_policies (
           policy_id,
           seller_account_id,
           name,
           status,
           scope_kind,
           scope_category_ids,
           scope_listing_ids,
           excluded_listing_ids,
           rules,
           max_changes_per_day,
           created_at,
           updated_at,
           authoring_intent
         ) VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, $8, $9, $10, $10, $11)
         ON CONFLICT (policy_id) DO NOTHING"#;
pub const REVISED_SQL: &str = r#"UPDATE pricing_repricing_policies
         SET name = $2,
             scope_kind = $3,
             scope_category_ids = $4,
             scope_listing_ids = $5,
             excluded_listing_ids = $6,
             rules = $7,
             max_changes_per_day = $8,
             updated_at = $9,
             authoring_intent = $10
         WHERE policy_id = $1"#;
pub const PAUSED_SQL: &str = r#"UPDATE pricing_repricing_policies
         SET status = 'paused',
             updated_at = $2
         WHERE policy_id = $1"#;
pub const RESUMED_SQL: &str = r#"UPDATE pricing_repricing_policies
         SET status = 'active',
             updated_at = $2
         WHERE policy_id = $1"#;
pub const DELETED_SQL: &str = r#"UPDATE pricing_repricing_policies
         SET status = 'deleted',
             updated_at = $2
         WHERE policy_id = $1"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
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
    /// The handler throws (an unrecognized scope, or `extractIdFromStreamId`
    /// on a stream outside `pricing.repricing-policy-`), which quarantines
    /// the stream.
    Poison(&'static str),
    /// A payload object bound directly, or inside an array, which
    /// node-postgres sends as its `JSON.stringify` text in the member order
    /// JavaScript gives the parsed jsonb. This port does not rebuild that
    /// order; the group stalls until an operator hands it back to the
    /// incumbent.
    ObjectBind(&'static str),
}

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, &row.stream).map(Some)
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String` and
/// an array as the literal `arrayString` writes. Objects stall (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(items)) => Some(array_string(items, name)?),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// node-postgres's `arrayString`: NULL for null, a nested array in braces,
/// and any other element its `prepareValue` text, quoted with backslash
/// escapes.
fn array_string(items: &[Value], name: &'static str) -> Result<String, Stop> {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match item {
            Value::Null => out.push_str("NULL"),
            Value::Array(nested) => out.push_str(&array_string(nested, name)?),
            Value::Object(_) => return Err(Stop::ObjectBind(name)),
            Value::String(s) => escape_element(s, &mut out),
            Value::Bool(b) => escape_element(&b.to_string(), &mut out),
            number @ Value::Number(_) => escape_element(&js::stringify(number), &mut out),
        }
    }
    out.push('}');
    Ok(out)
}

fn escape_element(text: &str, out: &mut String) {
    out.push('"');
    out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
    out.push('"');
}

/// `JSON.stringify(member)` for a jsonb placeholder: undefined stays
/// undefined (SQL NULL); anything else is its JSON text, whose member order
/// and number spelling jsonb normalizes.
fn json(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// JavaScript truthiness of a parsed JSON value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `scopeColumns(data.scope)`: the kind and its id arrays, or the throw of
/// an unrecognized scope (including a missing one, whose `.kind` read throws).
fn scope_columns(
    scope: Option<&Value>,
) -> Result<(&'static str, Option<&Value>, Option<&Value>), Stop> {
    let Some(Value::Object(scope)) = scope else {
        // Reading `.kind` of undefined or null throws; any other primitive
        // or an array has no matching kind and reaches the default throw.
        return Err(Stop::Poison("scope"));
    };
    match scope.get("kind") {
        Some(Value::String(k)) if k == "all-listings" => Ok(("all-listings", None, None)),
        Some(Value::String(k)) if k == "catalog-filter" => {
            Ok(("catalog-filter", scope.get("categoryIds"), None))
        }
        Some(Value::String(k)) if k == "listing-set" => {
            Ok(("listing-set", None, scope.get("listingIds")))
        }
        _ => Err(Stop::Poison("scope")),
    }
}

fn policy_id(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(POLICY_STREAM_PREFIX)
        .map(str::to_owned)
        .ok_or(Stop::Poison("streamId"))
}

/// `data.authoringIntent ? JSON.stringify(data.authoringIntent) : null`.
fn authoring_intent(data: &Map<String, Value>) -> Option<String> {
    let intent = data.get("authoringIntent");
    if truthy(intent) { json(intent) } else { None }
}

/// The write for a payload object. Each handler computes the scope columns
/// first, then builds its bind array in order, so a throw comes before any
/// bind is sent.
pub fn plan_data(kind: &str, data: &Map<String, Value>, stream: &str) -> Result<Statement, Stop> {
    match kind {
        CREATED => {
            let (scope_kind, categories, listings) = scope_columns(data.get("scope"))?;
            Ok(Statement {
                sql: CREATED_SQL,
                values: vec![
                    bind(data.get("policyId"), "policyId")?,
                    bind(data.get("accountId"), "accountId")?,
                    bind(data.get("name"), "name")?,
                    Some(scope_kind.to_owned()),
                    bind(categories, "scope.categoryIds")?,
                    bind(listings, "scope.listingIds")?,
                    bind(data.get("excludedListingIds"), "excludedListingIds")?,
                    json(data.get("rules")),
                    bind(data.get("maxChangesPerDay"), "maxChangesPerDay")?,
                    bind(data.get("createdAt"), "createdAt")?,
                    authoring_intent(data),
                ],
            })
        }
        REVISED => {
            let (scope_kind, categories, listings) = scope_columns(data.get("scope"))?;
            Ok(Statement {
                sql: REVISED_SQL,
                values: vec![
                    Some(policy_id(stream)?),
                    bind(data.get("name"), "name")?,
                    Some(scope_kind.to_owned()),
                    bind(categories, "scope.categoryIds")?,
                    bind(listings, "scope.listingIds")?,
                    bind(data.get("excludedListingIds"), "excludedListingIds")?,
                    json(data.get("rules")),
                    bind(data.get("maxChangesPerDay"), "maxChangesPerDay")?,
                    bind(data.get("revisedAt"), "revisedAt")?,
                    authoring_intent(data),
                ],
            })
        }
        _ => {
            let (sql, at) = match kind {
                PAUSED => (PAUSED_SQL, "pausedAt"),
                RESUMED => (RESUMED_SQL, "resumedAt"),
                _ => (DELETED_SQL, "deletedAt"),
            };
            Ok(Statement {
                sql,
                values: vec![Some(policy_id(stream)?), bind(data.get(at), at)?],
            })
        }
    }
}
