//! The leased Marketplace review hold projection replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored hold transition
//! becomes the writes of the incumbent `buildReviewHoldProjectionHandlers`:
//! the version-guarded hold page upsert, then, if it stored, the held flags of
//! the order's reviews, then `refreshReviewSummary` for each distinct subject
//! those reviews name, with the values node-postgres would bind. See the README
//! for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.marketplace-review-hold-projection";
pub const PROJECTION: &str = "marketplace-review-hold-projection";
pub const CHECKPOINT: &str = "marketplace-review-hold-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-review-hold-projection";
pub const EXTENDED: &str = "marketplace.review-hold.extended";
pub const PLACED: &str = "marketplace.review-hold.placed";
pub const REDUCED: &str = "marketplace.review-hold.reduced";
pub const RELEASED: &str = "marketplace.review-hold.released";
pub const TERMINAL_RECORDED: &str = "marketplace.review-hold.terminal-recorded";
/// The worker graph's order (sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [EXTENDED, PLACED, REDUCED, RELEASED, TERMINAL_RECORDED];
/// The handler set's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["marketplace.review-hold-"];
/// The group's `ownedTables`, and the incumbent's default reset over them. Its
/// handler also writes the review and summary pages, which the review group
/// owns and resets.
pub const OWNED_TABLES: &[&str] = &["marketplace_review_hold_pages"];
pub const TRUNCATE: &str = "TRUNCATE TABLE marketplace_review_hold_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "marketplace",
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
    rejected: "marketplace review hold mutation rejected",
    interrupted: "marketplace review hold transaction interrupted",
};

/// `projectReviewHold`'s hold page upsert; it stores only when no newer
/// transition is stored.
pub const HOLD_SQL: &str = r#"INSERT INTO marketplace_review_hold_pages (
       order_id,
       active_support_request_ids,
       held_directions,
       held_at,
       released_at,
       last_stream_version,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (order_id) DO UPDATE SET
       active_support_request_ids = EXCLUDED.active_support_request_ids,
       held_directions = EXCLUDED.held_directions,
       held_at = EXCLUDED.held_at,
       released_at = EXCLUDED.released_at,
       last_stream_version = EXCLUDED.last_stream_version,
       updated_at = EXCLUDED.updated_at
     WHERE marketplace_review_hold_pages.last_stream_version <= EXCLUDED.last_stream_version
     RETURNING order_id"#;
/// Its update of the order's reviews, applied only while the stored hold page
/// is this transition's.
pub const REVIEWS_SQL: &str = r#"UPDATE marketplace_review_pages
     SET held = CASE
       WHEN author_role = 'buyer' THEN 'buyer-to-seller' = ANY($2::text[])
       ELSE 'seller-to-buyer' = ANY($2::text[])
     END,
         rating_contribution_status =
           status = 'active' AND revealed_at IS NOT NULL AND scoring_disposition = 'included' AND NOT (
             CASE
               WHEN author_role = 'buyer' THEN 'buyer-to-seller' = ANY($2::text[])
               ELSE 'seller-to-buyer' = ANY($2::text[])
             END
           ),
         rating_contribution_version = GREATEST(rating_contribution_version, $4::bigint),
         updated_at = GREATEST(updated_at, $3::timestamptz)
     WHERE order_id = $1
       AND EXISTS (
         SELECT 1
         FROM marketplace_review_hold_pages AS hold
         WHERE hold.order_id = marketplace_review_pages.order_id
           AND hold.last_stream_version = $4::bigint
           AND hold.updated_at = $3::timestamptz
       )
     RETURNING subject_account_id"#;
/// `refreshReviewSummary` for one subject.
pub const SUMMARY_SQL: &str = r#"INSERT INTO marketplace_review_summary_pages (
       account_id,
       average_rating_as_seller,
       review_count_as_seller,
       rating_count_as_seller,
       rating_1_count_as_seller,
       rating_2_count_as_seller,
       rating_3_count_as_seller,
       rating_4_count_as_seller,
       rating_5_count_as_seller,
       average_rating_as_buyer,
       review_count_as_buyer,
       rating_count_as_buyer,
       rating_1_count_as_buyer,
       rating_2_count_as_buyer,
       rating_3_count_as_buyer,
       rating_4_count_as_buyer,
       rating_5_count_as_buyer,
       updated_at
     )
     SELECT
       $1,
       CASE
         WHEN COUNT(*) FILTER (WHERE author_role = 'buyer' AND rating_contribution_status = true) = 0 THEN NULL
         ELSE ROUND(AVG(rating) FILTER (WHERE author_role = 'buyer' AND rating_contribution_status = true)::numeric, 2)
       END,
       COUNT(*) FILTER (WHERE author_role = 'buyer')::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND rating_contribution_status = true)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND rating_contribution_status = true AND rating = 1)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND rating_contribution_status = true AND rating = 2)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND rating_contribution_status = true AND rating = 3)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND rating_contribution_status = true AND rating = 4)::integer,
       COUNT(*) FILTER (WHERE author_role = 'buyer' AND rating_contribution_status = true AND rating = 5)::integer,
       CASE
         WHEN COUNT(*) FILTER (WHERE author_role = 'seller' AND rating_contribution_status = true) = 0 THEN NULL
         ELSE ROUND(AVG(rating) FILTER (WHERE author_role = 'seller' AND rating_contribution_status = true)::numeric, 2)
       END,
       COUNT(*) FILTER (WHERE author_role = 'seller')::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND rating_contribution_status = true)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND rating_contribution_status = true AND rating = 1)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND rating_contribution_status = true AND rating = 2)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND rating_contribution_status = true AND rating = 3)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND rating_contribution_status = true AND rating = 4)::integer,
       COUNT(*) FILTER (WHERE author_role = 'seller' AND rating_contribution_status = true AND rating = 5)::integer,
       $2
     FROM marketplace_review_pages
     WHERE subject_account_id = $1
       AND status = 'active'
       AND revealed_at IS NOT NULL
       AND held = false
     ON CONFLICT (account_id) DO UPDATE
     SET average_rating_as_seller = EXCLUDED.average_rating_as_seller,
         review_count_as_seller = EXCLUDED.review_count_as_seller,
         rating_count_as_seller = EXCLUDED.rating_count_as_seller,
         rating_1_count_as_seller = EXCLUDED.rating_1_count_as_seller,
         rating_2_count_as_seller = EXCLUDED.rating_2_count_as_seller,
         rating_3_count_as_seller = EXCLUDED.rating_3_count_as_seller,
         rating_4_count_as_seller = EXCLUDED.rating_4_count_as_seller,
         rating_5_count_as_seller = EXCLUDED.rating_5_count_as_seller,
         average_rating_as_buyer = EXCLUDED.average_rating_as_buyer,
         review_count_as_buyer = EXCLUDED.review_count_as_buyer,
         rating_count_as_buyer = EXCLUDED.rating_count_as_buyer,
         rating_1_count_as_buyer = EXCLUDED.rating_1_count_as_buyer,
         rating_2_count_as_buyer = EXCLUDED.rating_2_count_as_buyer,
         rating_3_count_as_buyer = EXCLUDED.rating_3_count_as_buyer,
         rating_4_count_as_buyer = EXCLUDED.rating_4_count_as_buyer,
         rating_5_count_as_buyer = EXCLUDED.rating_5_count_as_buyer,
         updated_at = EXCLUDED.updated_at"#;

/// One value as node-postgres sends it: `None` is SQL NULL, otherwise its
/// text.
pub type Bind = Option<String>;

/// A fact's planned writes: the hold upsert's binds, the review update's, and
/// the transition time each summary refresh binds after the subject.
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub hold: Vec<Bind>,
    pub reviews: Vec<Bind>,
    pub updated_at: Bind,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// An object bound as text or as an array element: node-postgres sends its
    /// `JSON.stringify` text in the member order its jsonb payload parsed to,
    /// which this port does not reproduce, so the group stalls until an
    /// operator hands it back to the incumbent.
    Unrendered(&'static str),
}

/// node-postgres's `prepareValue` for a payload member bound as a scalar:
/// undefined and null bind NULL, an array its array literal, a string itself,
/// a number or boolean its `String`. An object is refused (see `Stop`).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Bind, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(items)) => Some(array(items, name)?),
        Some(Value::Object(_)) => return Err(Stop::Unrendered(name)),
        Some(other) => Some(js::stringify(other)),
    })
}

/// node-postgres's `arrayString`: each element NULL, a nested array, or its
/// prepared text quoted with backslashes and double quotes escaped.
pub fn array(items: &[Value], name: &'static str) -> Result<String, Stop> {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match item {
            Value::Null => out.push_str("NULL"),
            Value::Array(nested) => out.push_str(&array(nested, name)?),
            Value::Object(_) => return Err(Stop::Unrendered(name)),
            Value::String(s) => quote(&mut out, s),
            other => quote(&mut out, &js::stringify(other)),
        }
    }
    out.push('}');
    Ok(out)
}

fn quote(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        if c == '\\' || c == '"' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
}

/// The incumbent's handler for a stored transition, or `None` for another
/// type. Every value is planned before any statement runs, so a stall never
/// follows a write.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data: &Map<String, Value> = row.payload.as_object().ok_or(Stop::Data)?;
    let order = bind(data.get("orderId"), "orderId")?;
    let requests = bind(
        data.get("activeSupportRequestIds"),
        "activeSupportRequestIds",
    )?;
    let directions = bind(data.get("heldDirections"), "heldDirections")?;
    let started = data.get("holdStartedAt");
    let lifecycle = bind(data.get("lifecycleAt"), "lifecycleAt")?;
    // `holdStartedAt === null`: only a stored null releases; a missing one
    // is undefined, which neither holds nor releases.
    let released = if matches!(started, Some(Value::Null)) {
        lifecycle.clone()
    } else {
        None
    };
    // `String(event.globalPosition)`.
    let version = Some(row.position.to_string());
    Ok(Some(Plan {
        hold: vec![
            order.clone(),
            requests,
            directions.clone(),
            bind(started, "holdStartedAt")?,
            released,
            version.clone(),
            lifecycle.clone(),
        ],
        reviews: vec![order, directions, lifecycle.clone(), version],
        updated_at: lifecycle,
    }))
}

/// The subjects `new Set` visits over the update's returned rows: each
/// distinct one, in first-returned order.
pub fn subjects(returned: Vec<Option<String>>) -> Vec<Option<String>> {
    let mut seen: Vec<Option<String>> = Vec::with_capacity(returned.len());
    for subject in returned {
        if !seen.contains(&subject) {
            seen.push(subject);
        }
    }
    seen
}
