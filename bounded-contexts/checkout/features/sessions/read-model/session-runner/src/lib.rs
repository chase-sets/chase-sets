//! The leased Checkout session page replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored session fact
//! becomes the write of the incumbent `buildCheckoutSessionProjectionHandlers`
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

pub const SUBSCRIPTION: &str = "checkout.checkout.session-projection";
pub const PROJECTION: &str = "checkout.session-projection";
pub const CHECKPOINT: &str = "checkout.session-projection:checkout:v1";
pub const LEASE: &str = "projection-group:checkout.checkout.session-projection";
pub const STARTED: &str = "checkout.session.started";
pub const GOAL_SELECTED: &str = "checkout.session.optimization-goal-selected";
pub const PREVIEW_RECORDED: &str = "checkout.session.fulfillment-preview-recorded";
pub const OPTION_SELECTED: &str = "checkout.session.shipping-option-selected";
pub const ADDRESS_SET: &str = "checkout.session.shipping-address-set";
pub const AUTHENTICITY_SELECTED: &str = "checkout.session.authenticity-check-opt-in-selected";
pub const ORDERS_CREATED: &str = "checkout.session.orders-created";
pub const RESERVATIONS_RECORDED: &str = "checkout.session.reservations-recorded";
pub const PAYMENT_STARTED: &str = "checkout.session.payment-started";
pub const OFFER_SUBMITTED: &str = "checkout.session.offer-submitted";
pub const CANCELLED: &str = "checkout.session.cancelled";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 11] = [
    AUTHENTICITY_SELECTED,
    CANCELLED,
    PREVIEW_RECORDED,
    OFFER_SUBMITTED,
    GOAL_SELECTED,
    ORDERS_CREATED,
    PAYMENT_STARTED,
    RESERVATIONS_RECORDED,
    ADDRESS_SET,
    OPTION_SELECTED,
    STARTED,
];
/// The incumbent's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["checkout.session-"];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["checkout_session_pages"];
pub const TRUNCATE: &str = "TRUNCATE TABLE checkout_session_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "checkout",
    target: "checkout",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    // The incumbent commits its checkpoint after every fact.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "checkout session mutation rejected",
    interrupted: "checkout session transaction interrupted",
};

pub const STARTED_SQL: &str = r#"INSERT INTO checkout_session_pages (
           session_id,
           buyer_account_id,
           source_type,
           optimization_goal,
           fulfillment_preview_revision,
           fulfillment_preview_snapshot,
           cart_readiness_snapshot,
           split_group_handoff,
           shipping_option,
           shipping_address_id,
           shipping_address,
           lines,
           order_ids,
           order_write_commit_positions,
           checkout_reservations,
           payment_id,
           submitted_offer_id,
           cancelled_at,
           handoff_expires_at,
           created_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, NULL, $10, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, NULL, NULL, NULL, $11, $12, $12)
         ON CONFLICT (session_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             source_type = EXCLUDED.source_type,
             optimization_goal = EXCLUDED.optimization_goal,
             fulfillment_preview_revision = EXCLUDED.fulfillment_preview_revision,
             fulfillment_preview_snapshot = EXCLUDED.fulfillment_preview_snapshot,
             cart_readiness_snapshot = EXCLUDED.cart_readiness_snapshot,
             split_group_handoff = EXCLUDED.split_group_handoff,
             shipping_option = EXCLUDED.shipping_option,
             shipping_address_id = EXCLUDED.shipping_address_id,
             shipping_address = EXCLUDED.shipping_address,
             lines = EXCLUDED.lines,
             handoff_expires_at = EXCLUDED.handoff_expires_at,
             updated_at = EXCLUDED.updated_at"#;

pub const GOAL_SQL: &str = r#"UPDATE checkout_session_pages
         SET optimization_goal = $2,
             fulfillment_preview_revision = NULL,
             fulfillment_preview_snapshot = NULL,
             updated_at = $3
         WHERE session_id = $1"#;

pub const PREVIEW_SQL: &str = r#"UPDATE checkout_session_pages
         SET fulfillment_preview_revision = $2,
             fulfillment_preview_snapshot = $3,
             updated_at = $4
         WHERE session_id = $1"#;

pub const OPTION_SQL: &str = r#"UPDATE checkout_session_pages
         SET shipping_option = $2,
             fulfillment_preview_revision = NULL,
             fulfillment_preview_snapshot = NULL,
             updated_at = $3
         WHERE session_id = $1"#;

pub const ADDRESS_SQL: &str = r#"UPDATE checkout_session_pages
         SET shipping_address_id = $2,
             shipping_address = $3,
             fulfillment_preview_revision = NULL,
             fulfillment_preview_snapshot = NULL,
             updated_at = $4
         WHERE session_id = $1"#;

pub const AUTHENTICITY_SQL: &str = r#"UPDATE checkout_session_pages
         SET authenticity_check_opt_in = $2,
             fulfillment_preview_revision = NULL,
             fulfillment_preview_snapshot = NULL,
             updated_at = $3
         WHERE session_id = $1"#;

pub const ORDERS_SQL: &str = r#"UPDATE checkout_session_pages
         SET order_ids = $2,
             order_write_commit_positions = $3,
             fulfillment_preview_revision = COALESCE($5, fulfillment_preview_revision),
             checkout_reservations = (
               SELECT COALESCE(jsonb_agg(reservation || jsonb_build_object('status', 'converted')), '[]'::jsonb)
               FROM jsonb_array_elements(checkout_reservations) AS reservation
             ),
             updated_at = $4
         WHERE session_id = $1"#;

pub const RESERVATIONS_SQL: &str = r#"UPDATE checkout_session_pages
         SET checkout_reservations = $2,
             updated_at = $3
         WHERE session_id = $1"#;

pub const PAYMENT_SQL: &str = r#"UPDATE checkout_session_pages
         SET payment_id = $2,
             updated_at = $3
         WHERE session_id = $1"#;

pub const OFFER_SQL: &str = r#"UPDATE checkout_session_pages
         SET submitted_offer_id = $2,
             updated_at = $3
         WHERE session_id = $1"#;

pub const CANCELLED_SQL: &str = r#"UPDATE checkout_session_pages
         SET cancelled_at = $2,
             checkout_reservations = (
               SELECT COALESCE(
                 jsonb_agg(
                   CASE
                     WHEN reservation ->> 'holdId' = ANY($3::text[])
                       THEN reservation || jsonb_build_object('status', 'released')
                     ELSE reservation
                   END
                 ),
                 '[]'::jsonb
               )
               FROM jsonb_array_elements(checkout_reservations) AS reservation
             ),
             updated_at = $2
         WHERE session_id = $1"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent's handlers reach no throw of
/// their own, so every one of these stalls the group rather than quarantining
/// a stream; PostgreSQL's rejections still quarantine on both sides.
#[derive(Debug, PartialEq, Eq)]
pub enum Stall {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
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

/// The incumbent's write for a stored fact, or `None` for another type.
/// `recordedAt`-style members are the payload's own: no handler reads the
/// fact's timing.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stall> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stall::Data)?;
    plan_data(kind, data).map(Some)
}

/// The write for a payload object of a subscribed type.
pub fn plan_data(kind: &str, data: &Map<String, Value>) -> Result<Statement, Stall> {
    let member = |name: &'static str| bind(data.get(name), name);
    let session = member("sessionId")?;
    let statement = |sql: &'static str, values: Vec<Option<String>>| Statement { sql, values };
    Ok(match kind {
        STARTED => statement(
            STARTED_SQL,
            vec![
                session,
                member("buyerAccountId")?,
                member("sourceType")?,
                goal(data),
                member("fulfillmentPreviewRevision")?,
                Some(json_or_null(data.get("fulfillmentPreviewSnapshot"))),
                Some(json_or_null(data.get("cartReadinessSnapshot"))),
                Some(json_or_null(data.get("splitGroupHandoff"))),
                member("shippingOption")?,
                Some(array_json(data.get("lines"))),
                member("handoffExpiresAt")?,
                member("createdAt")?,
            ],
        ),
        GOAL_SELECTED => statement(GOAL_SQL, vec![session, goal(data), member("selectedAt")?]),
        PREVIEW_RECORDED => statement(
            PREVIEW_SQL,
            vec![
                session,
                member("fulfillmentPreviewRevision")?,
                Some(json_or_null(data.get("fulfillmentPreviewSnapshot"))),
                member("recordedAt")?,
            ],
        ),
        OPTION_SELECTED => statement(
            OPTION_SQL,
            vec![session, member("shippingOption")?, member("selectedAt")?],
        ),
        ADDRESS_SET => {
            // `data.shippingAddress?.shippingAddressId ?? null`: only an object
            // carries the member; any other value reads undefined.
            let address_id = match data.get("shippingAddress") {
                Some(Value::Object(address)) => {
                    bind(address.get("shippingAddressId"), "shippingAddressId")?
                }
                _ => None,
            };
            statement(
                ADDRESS_SQL,
                vec![
                    session,
                    address_id,
                    json(data.get("shippingAddress")),
                    member("selectedAt")?,
                ],
            )
        }
        AUTHENTICITY_SELECTED => {
            // `JSON.stringify({ selected, quoteFingerprint, selectedAt })`
            // drops an undefined member and keeps a null one. The column is
            // jsonb, so member order does not reach it.
            let mut opt_in = Map::new();
            for name in ["selected", "quoteFingerprint", "selectedAt"] {
                if let Some(value) = data.get(name) {
                    opt_in.insert(name.to_owned(), value.clone());
                }
            }
            statement(
                AUTHENTICITY_SQL,
                vec![
                    session,
                    Some(js::stringify(&Value::Object(opt_in))),
                    member("selectedAt")?,
                ],
            )
        }
        ORDERS_CREATED => statement(
            ORDERS_SQL,
            vec![
                session,
                json(data.get("orderIds")),
                Some(array_json(data.get("orderWriteCommitPositions"))),
                member("recordedAt")?,
                member("fulfillmentPreviewRevision")?,
            ],
        ),
        RESERVATIONS_RECORDED => statement(
            RESERVATIONS_SQL,
            vec![
                session,
                Some(array_json(data.get("reservations"))),
                member("recordedAt")?,
            ],
        ),
        PAYMENT_STARTED => statement(
            PAYMENT_SQL,
            vec![session, member("paymentId")?, member("recordedAt")?],
        ),
        OFFER_SUBMITTED => statement(
            OFFER_SQL,
            vec![session, member("offerId")?, member("recordedAt")?],
        ),
        _ => {
            // Only the string ids of an array are released; anything else
            // releases none. node-postgres sends the list as an array literal.
            let released: Vec<&str> = match data.get("releasedReservationIds") {
                Some(Value::Array(ids)) => ids.iter().filter_map(Value::as_str).collect(),
                _ => Vec::new(),
            };
            statement(
                CANCELLED_SQL,
                vec![
                    session,
                    member("cancelledAt")?,
                    Some(array_string(&released)),
                ],
            )
        }
    })
}

/// `data.optimizationGoal === "fewest-shipments" ? "fewest-shipments" : "lowest-total"`.
fn goal(data: &Map<String, Value>) -> Option<String> {
    Some(
        if data.get("optimizationGoal") == Some(&Value::String("fewest-shipments".into())) {
            "fewest-shipments"
        } else {
            "lowest-total"
        }
        .to_owned(),
    )
}

/// `JSON.stringify(value ?? null)`: an absent member is JSON `null`, not SQL NULL.
fn json_or_null(value: Option<&Value>) -> String {
    js::stringify(value.unwrap_or(&Value::Null))
}

/// `JSON.stringify(value)`: undefined stays undefined, which binds SQL NULL.
fn json(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// `JSON.stringify(Array.isArray(value) ? value : [])`.
fn array_json(value: Option<&Value>) -> String {
    match value {
        Some(list @ Value::Array(_)) => js::stringify(list),
        _ => "[]".to_owned(),
    }
}

/// node-postgres's `arrayString` for a list of strings: each quoted with
/// backslash escapes.
pub fn array_string(items: &[&str]) -> String {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('"');
        out.push_str(&item.replace('\\', "\\\\").replace('"', "\\\""));
        out.push('"');
    }
    out.push('}');
    out
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stall`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stall> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stall::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stall::ObjectBind(name)),
    })
}
