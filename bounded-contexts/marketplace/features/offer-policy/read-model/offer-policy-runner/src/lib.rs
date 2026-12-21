//! The leased Marketplace buyer offer policy projection replay pass, its
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored policy
//! fact becomes the write of the incumbent
//! `buildBuyerOfferPolicyProjectionHandlers`: the policy facts after the
//! incumbent codec's decode, the Offer membership fact with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod schema;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.marketplace-offer-policy-projection";
pub const PROJECTION: &str = "marketplace-offer-policy-projection";
pub const CHECKPOINT: &str = "marketplace-offer-policy-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-offer-policy-projection";
pub const AUTHORIZED: &str = "marketplace.offer-policy.authorized";
pub const COMMITMENT_CONSUMED: &str = "marketplace.offer-policy.commitment-consumed";
pub const CREATED: &str = "marketplace.offer-policy.created";
pub const PAUSED: &str = "marketplace.offer-policy.paused";
pub const PREVIEWED: &str = "marketplace.offer-policy.previewed";
pub const STOPPED: &str = "marketplace.offer-policy.stopped";
pub const POLICY_BOUND: &str = "marketplace.offer.buyer-policy-bound";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 7] = [
    AUTHORIZED,
    COMMITMENT_CONSUMED,
    CREATED,
    PAUSED,
    PREVIEWED,
    STOPPED,
    POLICY_BOUND,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["marketplace."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "marketplace_buyer_offer_policy_pages",
    "marketplace_buyer_offer_policy_memberships",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE marketplace_buyer_offer_policy_pages, marketplace_buyer_offer_policy_memberships";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "marketplace",
    version: 1,
    revision: 2,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "marketplace offer policy mutation rejected",
    interrupted: "marketplace offer policy transaction interrupted",
};

pub const CREATED_SQL: &str = r#"INSERT INTO marketplace_buyer_offer_policy_pages (policy_id, buyer_account_id, state, last_stream_version)
        VALUES ($1, $2, $3::jsonb, $4) ON CONFLICT (policy_id) DO NOTHING"#;
pub const PATCH_SQL: &str = r#"UPDATE marketplace_buyer_offer_policy_pages SET state = state || $2::jsonb, last_stream_version = $3
      WHERE policy_id = $1 AND last_stream_version < $3"#;
pub const MEMBERSHIP_SQL: &str = r#"INSERT INTO marketplace_buyer_offer_policy_memberships (offer_id, policy_id, buyer_account_id)
        VALUES ($1, $2, $3) ON CONFLICT (offer_id) DO NOTHING"#;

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
    /// The incumbent codec refuses a policy fact's payload, so its handler
    /// throws and the stream is quarantined on both sides.
    Poison,
    /// A membership member that is an array, which node-postgres binds as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A membership member that is an object, which node-postgres binds as
    /// its `JSON.stringify` text in the member order JavaScript gives the
    /// parsed jsonb. This port does not rebuild that order; the group stalls.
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

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, row.version).map(Some)
}

/// The write for a payload object of a handled type; `version` is
/// `event.streamVersion`, bound as `String(version)`.
pub fn plan_data(kind: &str, data: &Map<String, Value>, version: i64) -> Result<Statement, Stop> {
    let version = Some(version.to_string());
    if kind == POLICY_BOUND {
        // Read straight from `event.data`, without the codec.
        return Ok(Statement {
            sql: MEMBERSHIP_SQL,
            values: vec![
                bind(data.get("offerId"), "offerId")?,
                bind(data.get("policyId"), "policyId")?,
                bind(data.get("buyerAccountId"), "buyerAccountId")?,
            ],
        });
    }
    let decoded = schema::decode(kind, data).ok_or(Stop::Poison)?;
    let policy_id = Some(decoded.policy_id.to_owned());
    if kind == CREATED {
        // `JSON.stringify({...initialBuyerOfferPolicyState, policyId, buyerAccountId})`
        // into a jsonb placeholder, so member order does not reach the row.
        let state = json!({
            "policyId": decoded.policy_id,
            "buyerAccountId": decoded.buyer_account_id,
            "status": "draft",
            "revision": 0,
            "currency": null,
            "authority": null,
            "preview": null,
        });
        return Ok(Statement {
            sql: CREATED_SQL,
            values: vec![
                policy_id,
                Some(decoded.buyer_account_id.to_owned()),
                Some(state.to_string()),
                version,
            ],
        });
    }
    let patch = match (kind, decoded.preview) {
        (PREVIEWED, Some(preview)) => json!({
            "preview": {
                "previewId": preview.preview_id,
                "policyVersion": preview.policy_version,
                "terms": preview.terms,
            },
        }),
        (AUTHORIZED, Some(preview)) => json!({
            "status": "active",
            "currency": preview.terms["currency"],
            "authority": preview.terms,
            "revision": decoded.revision,
            "preview": null,
        }),
        (PAUSED, _) => json!({ "status": "paused", "preview": null }),
        (STOPPED, _) => json!({ "status": "stopped", "preview": null }),
        (COMMITMENT_CONSUMED, _) => json!({}),
        // The decode returns a preview for every previewed and authorized
        // fact; no other type reaches here.
        _ => return Err(Stop::Poison),
    };
    Ok(Statement {
        sql: PATCH_SQL,
        values: vec![policy_id, Some(patch.to_string()), version],
    })
}
