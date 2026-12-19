//! The leased Collections Saved List picker projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! wake or readiness. Each stored Saved List fact becomes the one statement of
//! the incumbent `buildSavedListPickerProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "collections.saved-list-picker-projection";
pub const PROJECTION: &str = "collections-saved-list-picker-projection";
pub const CHECKPOINT: &str = "collections-saved-list-picker-projection:collections:v1";
pub const LEASE: &str = "projection-group:collections.collections-saved-list-picker-projection";
pub const CREATED: &str = "collections.saved-list.created";
pub const DETAILS_CHANGED: &str = "collections.saved-list.details-changed";
pub const ARCHIVED: &str = "collections.saved-list.archived";
pub const VISIBILITY_CHANGED: &str = "collections.saved-list.visibility-changed";
pub const COVER_CHANGED: &str = "collections.saved-list.cover-changed";
pub const LINE_ADDED: &str = "collections.saved-list.line-added";
pub const LINE_CHANGED: &str = "collections.saved-list.line-changed";
pub const LINE_REMOVED: &str = "collections.saved-list.line-removed";
pub const LINE_REORDERED: &str = "collections.saved-list.line-reordered";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 9] = [
    CREATED,
    DETAILS_CHANGED,
    ARCHIVED,
    VISIBILITY_CHANGED,
    COVER_CHANGED,
    LINE_ADDED,
    LINE_CHANGED,
    LINE_REMOVED,
    LINE_REORDERED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["collections_saved_list_picker"];
/// `extractIdFromStreamId(event.streamId, "collections.saved-list-")`.
pub const LIST_STREAM_PREFIX: &str = "collections.saved-list-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "collections",
    target: "collections",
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
    rejected: "collections saved list picker mutation rejected",
    interrupted: "collections saved list picker transaction interrupted",
};

// The incumbent's statement templates, verbatim: node-postgres sends the
// template text as written.

/// `collections.saved-list.created`: an upsert that resets the list's counts.
pub const CREATED_SQL: &str = r#"INSERT INTO collections_saved_list_picker (
           list_id,
           owner_account_id,
           title,
           lifecycle,
           line_count,
           tracked_unit_count,
           line_quantities,
           list_version,
           created_at,
           changed_at
         ) VALUES ($1, $2, $3, 'active', 0, 0, '{}'::jsonb, $4, $5, $5)
         ON CONFLICT (list_id) DO UPDATE SET
           owner_account_id = EXCLUDED.owner_account_id,
           title = EXCLUDED.title,
           lifecycle = EXCLUDED.lifecycle,
           line_count = EXCLUDED.line_count,
           tracked_unit_count = EXCLUDED.tracked_unit_count,
           line_quantities = EXCLUDED.line_quantities,
           list_version = EXCLUDED.list_version,
           created_at = EXCLUDED.created_at,
           changed_at = EXCLUDED.changed_at"#;

/// `collections.saved-list.details-changed`.
pub const DETAILS_SQL: &str = r#"UPDATE collections_saved_list_picker
         SET title = $2, list_version = $3, changed_at = $4
         WHERE list_id = $1"#;

/// `collections.saved-list.archived`.
pub const ARCHIVED_SQL: &str = r#"UPDATE collections_saved_list_picker
         SET lifecycle = 'archived', list_version = $2, changed_at = $3
         WHERE list_id = $1"#;

/// `collections.saved-list.line-added`: a relative count and quantity change.
pub const LINE_ADDED_SQL: &str = r#"UPDATE collections_saved_list_picker
         SET line_count = line_count + 1,
             tracked_unit_count = tracked_unit_count + $2,
             line_quantities = line_quantities || jsonb_build_object($3::text, $2::integer),
             list_version = $4,
             changed_at = $5
         WHERE list_id = $1"#;

/// `collections.saved-list.line-changed`: replaces the line's quantity in the total.
pub const LINE_CHANGED_SQL: &str = r#"UPDATE collections_saved_list_picker
         SET tracked_unit_count = GREATEST(
               0,
               tracked_unit_count - COALESCE((line_quantities ->> $2)::integer, 0) + $3
             ),
             line_quantities = jsonb_set(line_quantities, ARRAY[$2]::text[], to_jsonb($3::integer), true),
             list_version = $4,
             changed_at = $5
         WHERE list_id = $1"#;

/// `collections.saved-list.line-removed`: a relative count and quantity change.
pub const LINE_REMOVED_SQL: &str = r#"UPDATE collections_saved_list_picker
         SET line_count = GREATEST(0, line_count - 1),
             tracked_unit_count = GREATEST(
               0,
               tracked_unit_count - COALESCE((line_quantities ->> $2)::integer, 0)
             ),
             line_quantities = line_quantities - $2,
             list_version = $3,
             changed_at = $4
         WHERE list_id = $1"#;

/// `updateVersionAndChangedAt`: visibility, cover and line order changes.
pub const TOUCH_SQL: &str = r#"UPDATE collections_saved_list_picker
       SET list_version = $2, changed_at = $3
       WHERE list_id = $1"#;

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
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls rather than write a
    /// different text.
    Bind(&'static str),
    /// The handler throws: a stream id without the Saved List prefix
    /// (`extractIdFromStreamId`). Its strict-per-stream policy quarantines the
    /// stream, and so does this port.
    Poison(&'static str),
}

/// The incumbent's statement for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    // Every handler's values array reads the stream's list id first, so a
    // foreign stream throws before any member is bound.
    let list = Some(
        row.stream
            .strip_prefix(LIST_STREAM_PREFIX)
            .ok_or(Stop::Poison("streamId"))?
            .to_owned(),
    );
    let version = Some(row.version.to_string());
    let (sql, values) = match kind {
        CREATED => (
            CREATED_SQL,
            vec![
                list,
                bind(data, "ownerAccountId")?,
                bind(data, "title")?,
                version,
                bind(data, "createdAt")?,
            ],
        ),
        DETAILS_CHANGED => (
            DETAILS_SQL,
            vec![
                list,
                bind(data, "title")?,
                version,
                bind(data, "changedAt")?,
            ],
        ),
        ARCHIVED => (ARCHIVED_SQL, vec![list, version, bind(data, "archivedAt")?]),
        LINE_ADDED => (
            LINE_ADDED_SQL,
            vec![
                list,
                bind(data, "trackedQuantity")?,
                bind(data, "lineId")?,
                version,
                bind(data, "addedAt")?,
            ],
        ),
        LINE_CHANGED => (
            LINE_CHANGED_SQL,
            vec![
                list,
                bind(data, "lineId")?,
                bind(data, "trackedQuantity")?,
                version,
                bind(data, "changedAt")?,
            ],
        ),
        LINE_REMOVED => (
            LINE_REMOVED_SQL,
            vec![
                list,
                bind(data, "lineId")?,
                version,
                bind(data, "changedAt")?,
            ],
        ),
        // Visibility, cover and line order: `data.changedAt ?? recordedAt`.
        _ => (
            TOUCH_SQL,
            vec![
                list,
                version,
                match bind(data, "changedAt")? {
                    Some(changed) => Some(changed),
                    None => Some(row.recorded_at.clone()),
                },
            ],
        ),
    };
    Ok(Some(Statement { sql, values }))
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
