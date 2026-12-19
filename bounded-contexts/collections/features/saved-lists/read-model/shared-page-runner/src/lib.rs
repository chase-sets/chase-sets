//! The leased Collections Saved List shared page projection replay pass, its
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored Saved
//! List or sharing fact becomes the statements of the incumbent
//! `buildSavedListSharedPageProjectionHandlers`, in its order and with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "collections.collections.saved-list-shared-page-projection";
pub const PROJECTION: &str = "collections.saved-list-shared-page-projection";
pub const CHECKPOINT: &str = "collections.saved-list-shared-page-projection:collections:v1";
pub const LEASE: &str =
    "projection-group:collections.collections.saved-list-shared-page-projection";
pub const CONFIGURED: &str = "collections.saved-list-sharing.configured";
pub const DISCLOSURE_CHANGED: &str = "collections.saved-list-sharing.disclosure-changed";
pub const ACCESS_REVOKED: &str = "collections.saved-list-sharing.unlisted-access-revoked";
pub const ACCESS_ROTATED: &str = "collections.saved-list-sharing.unlisted-access-rotated";
pub const ARCHIVED: &str = "collections.saved-list.archived";
pub const COVER_CHANGED: &str = "collections.saved-list.cover-changed";
pub const CREATED: &str = "collections.saved-list.created";
pub const DETAILS_CHANGED: &str = "collections.saved-list.details-changed";
pub const LINE_ADDED: &str = "collections.saved-list.line-added";
pub const LINE_CHANGED: &str = "collections.saved-list.line-changed";
pub const LINE_REMOVED: &str = "collections.saved-list.line-removed";
pub const LINE_REORDERED: &str = "collections.saved-list.line-reordered";
pub const VISIBILITY_CHANGED: &str = "collections.saved-list.visibility-changed";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 13] = [
    CONFIGURED,
    DISCLOSURE_CHANGED,
    ACCESS_REVOKED,
    ACCESS_ROTATED,
    ARCHIVED,
    COVER_CHANGED,
    CREATED,
    DETAILS_CHANGED,
    LINE_ADDED,
    LINE_CHANGED,
    LINE_REMOVED,
    LINE_REORDERED,
    VISIBILITY_CHANGED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["collections."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
/// The lines and policies reference the pages, so one statement truncates all three.
pub const OWNED_TABLES: &[&str] = &[
    "collections_saved_list_shared_pages",
    "collections_saved_list_shared_lines",
    "collections_saved_list_access_policies",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE collections_saved_list_shared_pages, collections_saved_list_shared_lines, collections_saved_list_access_policies";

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
    rejected: "collections saved list shared page mutation rejected",
    interrupted: "collections saved list shared page transaction interrupted",
};

// The incumbent's statement templates, verbatim: node-postgres sends the
// template text as written.

/// `collections.saved-list.created`: the page upsert, private and active with no lines.
pub const CREATED_PAGE_SQL: &str = r#"INSERT INTO collections_saved_list_shared_pages (
           list_id, title, description, visibility, lifecycle, cover_line_id,
           ordered_line_ids, line_count, source_changed_at, source_version
         ) VALUES ($1, $2, $3, 'private', 'active', NULL, '[]'::jsonb, 0, $4, $5)
         ON CONFLICT (list_id) DO UPDATE SET
           title = EXCLUDED.title,
           description = EXCLUDED.description,
           visibility = 'private',
           lifecycle = 'active',
           source_changed_at = EXCLUDED.source_changed_at,
           source_version = EXCLUDED.source_version"#;

/// `collections.saved-list.created`: the owner's access policy.
pub const CREATED_POLICY_SQL: &str = r#"INSERT INTO collections_saved_list_access_policies (list_id, owner_account_id)
         VALUES ($1, $2)
         ON CONFLICT (list_id) DO UPDATE SET owner_account_id = EXCLUDED.owner_account_id"#;

/// `collections.saved-list.details-changed`.
pub const DETAILS_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
         SET title = $2, description = $3, source_changed_at = $4, source_version = $5
         WHERE list_id = $1"#;

/// `collections.saved-list.archived`.
pub const ARCHIVED_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
         SET lifecycle = 'archived', source_changed_at = $2, source_version = $3
         WHERE list_id = $1"#;

/// `collections.saved-list.visibility-changed`.
pub const VISIBILITY_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
         SET visibility = $2, source_changed_at = $3, source_version = $4
         WHERE list_id = $1"#;

/// `collections.saved-list.cover-changed`.
pub const COVER_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
         SET cover_line_id = $2, source_changed_at = $3, source_version = $4
         WHERE list_id = $1"#;

/// `collections.saved-list.line-added`: the line upsert.
pub const LINE_ADDED_SQL: &str = r#"INSERT INTO collections_saved_list_shared_lines (list_id, line_id, product, tracked_quantity)
         VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT (list_id, line_id) DO UPDATE SET
           product = EXCLUDED.product,
           tracked_quantity = EXCLUDED.tracked_quantity"#;

/// `collections.saved-list.line-added`: appends a new line id and counts it.
pub const LINE_APPENDED_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
         SET ordered_line_ids = CASE
               WHEN ordered_line_ids ? $2 THEN ordered_line_ids
               ELSE ordered_line_ids || to_jsonb($2::text)
             END,
             line_count = CASE WHEN ordered_line_ids ? $2 THEN line_count ELSE line_count + 1 END,
             source_changed_at = $3,
             source_version = $4
         WHERE list_id = $1"#;

/// `collections.saved-list.line-changed`: the line's quantity.
pub const LINE_CHANGED_SQL: &str = r#"UPDATE collections_saved_list_shared_lines SET tracked_quantity = $3
         WHERE list_id = $1 AND line_id = $2"#;

/// `collections.saved-list.line-changed`: the page's time and version.
pub const PAGE_TOUCH_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
         SET source_changed_at = $2, source_version = $3 WHERE list_id = $1"#;

/// `collections.saved-list.line-removed`: the delete, whose count binds `$5` of the page update.
pub const LINE_DELETED_SQL: &str = r#"DELETE FROM collections_saved_list_shared_lines
         WHERE list_id = $1 AND line_id = $2
         RETURNING line_id"#;

/// `collections.saved-list.line-removed`: the page update.
pub const LINE_REMOVED_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
         SET ordered_line_ids = CASE WHEN $5 THEN ordered_line_ids - $2 ELSE ordered_line_ids END,
             line_count = CASE WHEN $5 THEN GREATEST(line_count - 1, 0) ELSE line_count END,
             cover_line_id = CASE WHEN cover_line_id = $2 THEN NULL ELSE cover_line_id END,
             source_changed_at = $3,
             source_version = $4
         WHERE list_id = $1"#;

/// `collections.saved-list.line-reordered`: the read of the current order.
pub const ORDER_READ_SQL: &str =
    r#"SELECT ordered_line_ids FROM collections_saved_list_shared_pages WHERE list_id = $1"#;

/// `collections.saved-list.line-reordered`: the new order.
pub const REORDERED_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
         SET ordered_line_ids = $2::jsonb, source_changed_at = $3, source_version = $4
         WHERE list_id = $1"#;

/// `collections.saved-list-sharing.configured`: the access policy upsert.
pub const CONFIGURED_SQL: &str = r#"INSERT INTO collections_saved_list_access_policies (
           list_id, owner_account_id, policy_version, changed_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (list_id) DO UPDATE SET
           owner_account_id = EXCLUDED.owner_account_id,
           policy_version = EXCLUDED.policy_version,
           changed_at = EXCLUDED.changed_at"#;

/// `collections.saved-list-sharing.unlisted-access-rotated`.
pub const ROTATED_SQL: &str = r#"UPDATE collections_saved_list_access_policies
         SET unlisted_verifier = $2, unlisted_generation = $3, policy_version = $4, changed_at = $5
         WHERE list_id = $1"#;

/// `collections.saved-list-sharing.unlisted-access-revoked`.
pub const REVOKED_SQL: &str = r#"UPDATE collections_saved_list_access_policies
         SET unlisted_verifier = NULL, unlisted_generation = $2, policy_version = $3, changed_at = $4
         WHERE list_id = $1"#;

/// `updateDisclosure`.
pub const DISCLOSURE_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
     SET show_tracked_quantities = $2,
         show_current_estimated_value = $3,
         policy_version = $4,
         policy_changed_at = $5
     WHERE list_id = $1"#;

/// `updatePolicyVersion`.
pub const POLICY_VERSION_SQL: &str = r#"UPDATE collections_saved_list_access_policies SET policy_version = $2, changed_at = $3 WHERE list_id = $1"#;

/// `updateSharedPagePolicyVersion`.
pub const PAGE_POLICY_VERSION_SQL: &str = r#"UPDATE collections_saved_list_shared_pages
     SET policy_version = $2, policy_changed_at = $3 WHERE list_id = $1"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// One step of a handler that runs its statements in a fixed order.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Write(Statement),
    /// The handler throws here, after the writes before it: reading a member
    /// of a null or missing `disclosure` is a TypeError. Its strict-per-stream
    /// policy quarantines the stream, and so does this port.
    Throw,
}

/// The incumbent handler's writes for a fact.
#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    Steps(Vec<Step>),
    /// `line-removed`: the delete, then the page update bound with whether
    /// it deleted a line.
    Removal {
        delete: Statement,
        update: Removal,
    },
    /// `line-reordered`: the read of the page's order, then the update to
    /// the order `reorderLine` computes from it.
    Reorder {
        read: Statement,
        update: Reorder,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Removal {
    list: Option<String>,
    line: Option<String>,
    changed_at: Option<String>,
    version: Option<String>,
}

impl Removal {
    /// The page update, given whether the delete returned a row.
    pub fn statement(&self, deleted: bool) -> Statement {
        Statement {
            sql: LINE_REMOVED_SQL,
            values: vec![
                self.list.clone(),
                self.line.clone(),
                self.changed_at.clone(),
                self.version.clone(),
                Some(deleted.to_string()),
            ],
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Reorder {
    list: Option<String>,
    /// `event.data.lineId` and `event.data.afterLineId` as parsed; `None` is undefined.
    line: Option<Value>,
    after: Option<Value>,
    changed_at: Option<String>,
    version: Option<String>,
}

impl Reorder {
    /// The order update, given the page's stored `ordered_line_ids` (`None` when
    /// the page is missing).
    pub fn statement(&self, current: Option<&Value>) -> Statement {
        let order = reorder_line(
            &string_array(current),
            self.line.as_ref(),
            self.after.as_ref(),
        );
        Statement {
            sql: REORDERED_SQL,
            values: vec![
                self.list.clone(),
                Some(js::stringify(&Value::Array(
                    order.into_iter().map(Value::String).collect(),
                ))),
                self.changed_at.clone(),
                self.version.clone(),
            ],
        }
    }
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

/// `streamVersion(event)`: the version when it is a safe non-negative
/// integer, otherwise 0.
fn stream_version(version: i64) -> String {
    const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
    if (0..=MAX_SAFE_INTEGER).contains(&version) {
        version.to_string()
    } else {
        "0".to_owned()
    }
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

/// `stringArray`: the strings of a parsed array, in order; nothing otherwise.
fn string_array(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    }
}

/// `reorderLine`. Only a string can equal a stored line id; `afterLineId`
/// moves the line to the front only when it is null, not when it is missing.
pub fn reorder_line(
    current: &[String],
    line: Option<&Value>,
    after: Option<&Value>,
) -> Vec<String> {
    let Some(Value::String(line)) = line else {
        return current.to_vec();
    };
    if !current.contains(line) {
        return current.to_vec();
    }
    let without: Vec<String> = current.iter().filter(|c| *c != line).cloned().collect();
    match after {
        Some(Value::Null) => std::iter::once(line.clone()).chain(without).collect(),
        Some(Value::String(after)) => match without.iter().position(|c| c == after) {
            Some(index) => {
                let mut order = without;
                order.insert(index + 1, line.clone());
                order
            }
            None => current.to_vec(),
        },
        _ => current.to_vec(),
    }
}

/// `updateDisclosure`, or the throw on a null or missing `disclosure`. Any other
/// non-object has neither member, so both bind NULL.
fn disclosure(
    data: &Map<String, Value>,
    list: Option<String>,
    version: Option<String>,
    changed_at: Option<String>,
) -> Result<Step, Stop> {
    let shown = match data.get("disclosure") {
        None | Some(Value::Null) => return Ok(Step::Throw),
        Some(Value::Object(members)) => (
            bind(
                members.get("showTrackedQuantities"),
                "showTrackedQuantities",
            )?,
            bind(
                members.get("showCurrentEstimatedValue"),
                "showCurrentEstimatedValue",
            )?,
        ),
        Some(_) => (None, None),
    };
    Ok(Step::Write(Statement {
        sql: DISCLOSURE_SQL,
        values: vec![list, shown.0, shown.1, version, changed_at],
    }))
}

/// The incumbent's writes for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |key: &'static str| bind(data.get(key), key);
    let list = member("listId")?;
    let version = Some(stream_version(row.version));
    let write =
        |sql: &'static str, values: Vec<Option<String>>| Step::Write(Statement { sql, values });
    let steps = match kind {
        CREATED => {
            let created = member("createdAt")?;
            vec![
                write(
                    CREATED_PAGE_SQL,
                    vec![
                        list.clone(),
                        member("title")?,
                        member("description")?,
                        created,
                        version,
                    ],
                ),
                write(CREATED_POLICY_SQL, vec![list, member("ownerAccountId")?]),
            ]
        }
        DETAILS_CHANGED => vec![write(
            DETAILS_SQL,
            vec![
                list,
                member("title")?,
                member("description")?,
                member("changedAt")?,
                version,
            ],
        )],
        ARCHIVED => vec![write(
            ARCHIVED_SQL,
            vec![list, member("archivedAt")?, version],
        )],
        VISIBILITY_CHANGED => vec![write(
            VISIBILITY_SQL,
            vec![list, member("visibility")?, member("changedAt")?, version],
        )],
        COVER_CHANGED => vec![write(
            COVER_SQL,
            vec![list, member("lineId")?, member("changedAt")?, version],
        )],
        LINE_ADDED => {
            let line = member("lineId")?;
            vec![
                write(
                    LINE_ADDED_SQL,
                    vec![
                        list.clone(),
                        line.clone(),
                        json_bind(data.get("product")),
                        member("trackedQuantity")?,
                    ],
                ),
                write(
                    LINE_APPENDED_SQL,
                    vec![list, line, member("addedAt")?, version],
                ),
            ]
        }
        LINE_CHANGED => vec![
            write(
                LINE_CHANGED_SQL,
                vec![list.clone(), member("lineId")?, member("trackedQuantity")?],
            ),
            write(PAGE_TOUCH_SQL, vec![list, member("changedAt")?, version]),
        ],
        LINE_REMOVED => {
            let line = member("lineId")?;
            return Ok(Some(Plan::Removal {
                delete: Statement {
                    sql: LINE_DELETED_SQL,
                    values: vec![list.clone(), line.clone()],
                },
                update: Removal {
                    list,
                    line,
                    changed_at: member("changedAt")?,
                    version,
                },
            }));
        }
        LINE_REORDERED => {
            return Ok(Some(Plan::Reorder {
                read: Statement {
                    sql: ORDER_READ_SQL,
                    values: vec![list.clone()],
                },
                update: Reorder {
                    list,
                    line: data.get("lineId").cloned(),
                    after: data.get("afterLineId").cloned(),
                    changed_at: member("changedAt")?,
                    version,
                },
            }));
        }
        CONFIGURED => {
            let configured = member("configuredAt")?;
            vec![
                write(
                    CONFIGURED_SQL,
                    vec![
                        list.clone(),
                        member("ownerAccountId")?,
                        version.clone(),
                        configured.clone(),
                    ],
                ),
                disclosure(data, list, version, configured)?,
            ]
        }
        DISCLOSURE_CHANGED => {
            let changed = member("changedAt")?;
            match disclosure(data, list.clone(), version.clone(), changed.clone())? {
                Step::Throw => vec![Step::Throw],
                update => vec![
                    update,
                    write(POLICY_VERSION_SQL, vec![list, version, changed]),
                ],
            }
        }
        ACCESS_ROTATED => {
            let rotated = member("rotatedAt")?;
            vec![
                write(
                    ROTATED_SQL,
                    vec![
                        list.clone(),
                        member("verifier")?,
                        member("generation")?,
                        version.clone(),
                        rotated.clone(),
                    ],
                ),
                write(PAGE_POLICY_VERSION_SQL, vec![list, version, rotated]),
            ]
        }
        ACCESS_REVOKED => {
            let revoked = member("revokedAt")?;
            vec![
                write(
                    REVOKED_SQL,
                    vec![
                        list.clone(),
                        member("generation")?,
                        version.clone(),
                        revoked.clone(),
                    ],
                ),
                write(PAGE_POLICY_VERSION_SQL, vec![list, version, revoked]),
            ]
        }
        _ => return Ok(None),
    };
    Ok(Some(Plan::Steps(steps)))
}
