//! The leased Collections Saved List summary projection replay pass, its
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored Saved
//! List fact becomes the statements of the incumbent
//! `buildSavedListProjectionHandlers`, in its order and with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "collections.saved-list-projection";
pub const PROJECTION: &str = "collections-saved-list-projection";
pub const CHECKPOINT: &str = "collections-saved-list-projection:collections:v1";
pub const LEASE: &str = "projection-group:collections.collections-saved-list-projection";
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
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "collections_saved_list_summaries",
    "collections_saved_list_lines",
];
pub const TRUNCATE: &str =
    "TRUNCATE TABLE collections_saved_list_summaries, collections_saved_list_lines";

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
    rejected: "collections saved list mutation rejected",
    interrupted: "collections saved list transaction interrupted",
};

// The incumbent's statement templates, verbatim: node-postgres sends the
// template text as written.

/// `refreshMembership`: after each line fact, the list's line count, tracked units and
/// cover (cleared when it names the removed line), guarded by the stream version.
pub const MEMBERSHIP_SQL: &str = r#"UPDATE collections_saved_list_summaries AS summary
     SET line_count = membership.line_count,
         tracked_unit_count = membership.tracked_unit_count,
         cover_line_id = CASE WHEN summary.cover_line_id = $2 THEN NULL ELSE summary.cover_line_id END,
         changed_at = $3,
         last_global_position = $4::bigint,
         last_stream_version = $5
     FROM (
       SELECT
         COUNT(*)::integer AS line_count,
         COALESCE(SUM(tracked_quantity), 0)::bigint AS tracked_unit_count
       FROM collections_saved_list_lines
       WHERE list_id = $1
     ) AS membership
     WHERE summary.list_id = $1
       AND summary.last_stream_version < $5"#;

/// `collections.saved-list.created`: an upsert guarded by the stream version.
pub const CREATED_SQL: &str = r#"INSERT INTO collections_saved_list_summaries (
           list_id,
           owner_account_id,
           title,
           description,
           visibility,
           lifecycle,
           line_count,
           tracked_unit_count,
           created_at,
           changed_at,
           created_global_position,
           last_global_position,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, 'active', 0, 0, $6, $6, $7::bigint, $7::bigint, $8)
         ON CONFLICT (list_id) DO UPDATE SET
           owner_account_id = EXCLUDED.owner_account_id,
           title = EXCLUDED.title,
           description = EXCLUDED.description,
           visibility = EXCLUDED.visibility,
           lifecycle = EXCLUDED.lifecycle,
           line_count = EXCLUDED.line_count,
           tracked_unit_count = EXCLUDED.tracked_unit_count,
           created_at = EXCLUDED.created_at,
           changed_at = EXCLUDED.changed_at,
           created_global_position = EXCLUDED.created_global_position,
           last_global_position = EXCLUDED.last_global_position,
           last_stream_version = EXCLUDED.last_stream_version
         WHERE collections_saved_list_summaries.last_stream_version < EXCLUDED.last_stream_version"#;

/// `collections.saved-list.details-changed`.
pub const DETAILS_SQL: &str = r#"UPDATE collections_saved_list_summaries
         SET title = $2,
             description = $3,
             changed_at = $4,
             last_global_position = $5::bigint,
             last_stream_version = $6
         WHERE list_id = $1
           AND last_stream_version < $6"#;

/// `collections.saved-list.archived`.
pub const ARCHIVED_SQL: &str = r#"UPDATE collections_saved_list_summaries
         SET lifecycle = 'archived',
             archived_at = $2,
             changed_at = $2,
             last_global_position = $3::bigint,
             last_stream_version = $4
         WHERE list_id = $1
           AND last_stream_version < $4"#;

/// `collections.saved-list.visibility-changed`.
pub const VISIBILITY_SQL: &str = r#"UPDATE collections_saved_list_summaries
         SET visibility = $2,
             changed_at = $3,
             last_global_position = $4::bigint,
             last_stream_version = $5
         WHERE list_id = $1
           AND last_stream_version < $5"#;

/// `collections.saved-list.cover-changed`.
pub const COVER_SQL: &str = r#"UPDATE collections_saved_list_summaries
         SET cover_line_id = $2,
             changed_at = $3,
             last_global_position = $4::bigint,
             last_stream_version = $5
         WHERE list_id = $1
           AND last_stream_version < $5"#;

/// `collections.saved-list.line-added`: appends the line after the list's last
/// position; a line the list already holds keeps its position.
pub const LINE_ADDED_SQL: &str = r#"INSERT INTO collections_saved_list_lines (
           line_id,
           list_id,
           catalog_item_id,
           product_id,
           selected_options,
           tracked_quantity,
           private_notes,
           private_tags,
           position,
           added_at,
           changed_at,
           last_stream_version
         )
         SELECT
           $1,
           $2,
           $3,
           $4,
           $5::jsonb,
           $6,
           $7,
           $8::jsonb,
           COALESCE(MAX(position), -1) + 1,
           $9,
           $9,
           $10
         FROM collections_saved_list_lines
         WHERE list_id = $2
         ON CONFLICT (list_id, line_id) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           product_id = EXCLUDED.product_id,
           selected_options = EXCLUDED.selected_options,
           tracked_quantity = EXCLUDED.tracked_quantity,
           private_notes = EXCLUDED.private_notes,
           private_tags = EXCLUDED.private_tags,
           added_at = EXCLUDED.added_at,
           changed_at = EXCLUDED.changed_at,
           last_stream_version = EXCLUDED.last_stream_version
         WHERE collections_saved_list_lines.last_stream_version < EXCLUDED.last_stream_version"#;

/// `collections.saved-list.line-changed`.
pub const LINE_CHANGED_SQL: &str = r#"UPDATE collections_saved_list_lines
         SET tracked_quantity = $3,
             private_notes = $4,
             private_tags = $5::jsonb,
             changed_at = $6,
             last_stream_version = $7
         WHERE list_id = $1
           AND line_id = $2
           AND last_stream_version < $7"#;

/// `collections.saved-list.line-removed`: deletes the line and closes its gap.
pub const LINE_REMOVED_SQL: &str = r#"WITH removed AS (
           DELETE FROM collections_saved_list_lines
           WHERE list_id = $1
             AND line_id = $2
             AND last_stream_version < $3
           RETURNING position
         )
         UPDATE collections_saved_list_lines
         SET position = position - 1,
             last_stream_version = $3
         WHERE list_id = $1
           AND position > COALESCE((SELECT position FROM removed), 2147483647)"#;

/// `collections.saved-list.line-reordered`: renumbers the list with the line
/// after `afterLineId`, or first when it is null.
pub const LINE_REORDERED_SQL: &str = r#"WITH remaining AS (
           SELECT
             line_id,
             ROW_NUMBER() OVER (ORDER BY position, line_id)::integer - 1 AS base_position
           FROM collections_saved_list_lines
           WHERE list_id = $1
             AND line_id <> $2
         ),
         target AS (
           SELECT CASE
             WHEN $3::text IS NULL THEN 0
             ELSE COALESCE(
               (SELECT base_position + 1 FROM remaining WHERE line_id = $3),
               (SELECT COUNT(*)::integer FROM remaining)
             )
           END AS position
         ),
         new_positions AS (
           SELECT
             line_id,
             CASE WHEN base_position >= target.position THEN base_position + 1 ELSE base_position END AS position
           FROM remaining
           CROSS JOIN target
           UNION ALL
           SELECT $2, target.position
           FROM target
         )
         UPDATE collections_saved_list_lines AS line
         SET position = new_positions.position,
             last_stream_version = GREATEST(line.last_stream_version, $4)
         FROM new_positions
         WHERE line.list_id = $1
           AND line.line_id = new_positions.line_id"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// The incumbent handler's writes for a fact.
#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    /// Its statements, in order.
    Writes(Vec<Statement>),
    /// The handler throws before any write: `line-added` reads
    /// `data.product.catalogItemId` while building its values, a TypeError
    /// when the product is null or missing. Its strict-per-stream policy
    /// quarantines the stream, and so does this port.
    Throw,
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
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(value: Option<&Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}

/// `JSON.stringify(value)` bound to a jsonb placeholder: undefined binds NULL,
/// anything else its JSON text, whose member order and number spelling the
/// jsonb cast does not keep.
fn json_bind(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// `refreshMembership`, bound as the incumbent binds its input.
fn membership(
    list: Option<String>,
    removed: Option<String>,
    changed_at: Option<String>,
    row: &Fact,
) -> Statement {
    Statement {
        sql: MEMBERSHIP_SQL,
        values: vec![
            list,
            removed,
            changed_at,
            Some(row.position.to_string()),
            Some(row.version.to_string()),
        ],
    }
}

/// `line-added`'s line insert and the list it binds. The values array reads
/// `data.product.catalogItemId` third, after two plain member reads, so a
/// null or missing product throws before any member is bound. Any other
/// non-object product has none of the members, so each binds NULL.
fn line_added(
    data: &Map<String, Value>,
    version: Option<String>,
) -> Result<Option<(Statement, Option<String>)>, Stop> {
    let product = match data.get("product") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(members)) => Some(members),
        Some(_) => None,
    };
    let member = |key: &'static str| bind(data.get(key), key);
    let of_product = |key: &'static str| bind(product.and_then(|p| p.get(key)), key);
    let list = member("listId")?;
    let insert = Statement {
        sql: LINE_ADDED_SQL,
        values: vec![
            member("lineId")?,
            list.clone(),
            of_product("catalogItemId")?,
            of_product("productId")?,
            json_bind(product.and_then(|p| p.get("selectedOptions"))),
            member("trackedQuantity")?,
            member("privateNotes")?,
            json_bind(data.get("privateTags")),
            member("addedAt")?,
            version,
        ],
    };
    Ok(Some((insert, list)))
}

/// The incumbent's writes for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |key: &'static str| bind(data.get(key), key);
    let version = Some(row.version.to_string());
    let position = Some(row.position.to_string());
    let one = |sql: &'static str, values: Vec<Option<String>>| {
        Ok(Some(Plan::Writes(vec![Statement { sql, values }])))
    };
    match kind {
        CREATED => one(
            CREATED_SQL,
            vec![
                member("listId")?,
                member("ownerAccountId")?,
                member("title")?,
                member("description")?,
                member("visibility")?,
                member("createdAt")?,
                position,
                version,
            ],
        ),
        DETAILS_CHANGED => one(
            DETAILS_SQL,
            vec![
                member("listId")?,
                member("title")?,
                member("description")?,
                member("changedAt")?,
                position,
                version,
            ],
        ),
        ARCHIVED => one(
            ARCHIVED_SQL,
            vec![member("listId")?, member("archivedAt")?, position, version],
        ),
        VISIBILITY_CHANGED => one(
            VISIBILITY_SQL,
            vec![
                member("listId")?,
                member("visibility")?,
                member("changedAt")?,
                position,
                version,
            ],
        ),
        COVER_CHANGED => one(
            COVER_SQL,
            vec![
                member("listId")?,
                member("lineId")?,
                member("changedAt")?,
                position,
                version,
            ],
        ),
        LINE_ADDED => {
            let Some((insert, list)) = line_added(data, version)? else {
                return Ok(Some(Plan::Throw));
            };
            let refresh = membership(list, None, member("addedAt")?, row);
            Ok(Some(Plan::Writes(vec![insert, refresh])))
        }
        LINE_CHANGED => {
            let list = member("listId")?;
            let changed_at = member("changedAt")?;
            let update = Statement {
                sql: LINE_CHANGED_SQL,
                values: vec![
                    list.clone(),
                    member("lineId")?,
                    member("trackedQuantity")?,
                    member("privateNotes")?,
                    json_bind(data.get("privateTags")),
                    changed_at.clone(),
                    version,
                ],
            };
            Ok(Some(Plan::Writes(vec![
                update,
                membership(list, None, changed_at, row),
            ])))
        }
        LINE_REMOVED => {
            let list = member("listId")?;
            let line = member("lineId")?;
            let removal = Statement {
                sql: LINE_REMOVED_SQL,
                values: vec![list.clone(), line.clone(), version],
            };
            let refresh = membership(list, line, member("changedAt")?, row);
            Ok(Some(Plan::Writes(vec![removal, refresh])))
        }
        LINE_REORDERED => {
            let list = member("listId")?;
            let reorder = Statement {
                sql: LINE_REORDERED_SQL,
                values: vec![
                    list.clone(),
                    member("lineId")?,
                    member("afterLineId")?,
                    version,
                ],
            };
            let refresh = membership(list, None, member("changedAt")?, row);
            Ok(Some(Plan::Writes(vec![reorder, refresh])))
        }
        _ => Ok(None),
    }
}
