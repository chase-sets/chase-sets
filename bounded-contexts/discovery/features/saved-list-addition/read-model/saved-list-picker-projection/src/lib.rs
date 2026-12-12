//! Discovery's fixed mutations for replaying Collections facts into the picker.
//! The owning worker must commit each mutation with its projection checkpoint.
//! This crate does not open a connection, register a runner or advance a cursor.

use serde::{Deserialize, Serialize};
use serde_json::Value;

const STREAM_PREFIX: &str = "collections.saved-list-";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(rename = "type")]
    pub event_type: String,
    pub stream_id: String,
    pub stream_version: i32,
    pub data: Value,
    pub timing: Timing,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    pub recorded_at: String,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Bind<'a> {
    Text(&'a str),
    Int(i32),
}

#[derive(Debug, Serialize)]
pub struct Statement<'a> {
    pub sql: &'static str,
    pub values: Vec<Bind<'a>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    WrongStream,
    InvalidField(&'static str),
}

pub fn plan(event: &Event) -> Result<Option<Statement<'_>>, Refusal> {
    use Bind::{Int, Text};

    let kind = match event.event_type.as_str() {
        "collections.saved-list.created" => Kind::Created,
        "collections.saved-list.details-changed" => Kind::Details,
        "collections.saved-list.archived" => Kind::Archived,
        "collections.saved-list.visibility-changed"
        | "collections.saved-list.cover-changed"
        | "collections.saved-list.line-reordered" => Kind::Touch,
        "collections.saved-list.line-added" => Kind::LineAdded,
        "collections.saved-list.line-changed" => Kind::LineChanged,
        "collections.saved-list.line-removed" => Kind::LineRemoved,
        _ => return Ok(None),
    };
    let id = event
        .stream_id
        .strip_prefix(STREAM_PREFIX)
        .ok_or(Refusal::WrongStream)?;
    let version = event.stream_version;
    let text = |name: &'static str| {
        event
            .data
            .get(name)
            .and_then(Value::as_str)
            .map(Text)
            .ok_or(Refusal::InvalidField(name))
    };
    let quantity = || {
        event
            .data
            .get("trackedQuantity")
            .and_then(Value::as_f64)
            .filter(|n| n.fract() == 0.0 && *n >= f64::from(i32::MIN) && *n <= f64::from(i32::MAX))
            .map(|n| Int(n as i32))
            .ok_or(Refusal::InvalidField("trackedQuantity"))
    };
    let (sql, values) = match kind {
        Kind::Created => (
            CREATE,
            vec![
                Text(id),
                text("ownerAccountId")?,
                text("title")?,
                Int(version),
                text("createdAt")?,
            ],
        ),
        Kind::Details => (
            DETAILS,
            vec![Text(id), text("title")?, Int(version), text("changedAt")?],
        ),
        Kind::Archived => (ARCHIVE, vec![Text(id), Int(version), text("archivedAt")?]),
        Kind::Touch => {
            let changed_at = match event.data.get("changedAt") {
                None | Some(Value::Null) => Text(&event.timing.recorded_at),
                Some(_) => text("changedAt")?,
            };
            (TOUCH, vec![Text(id), Int(version), changed_at])
        }
        Kind::LineAdded => (
            ADD_LINE,
            vec![
                Text(id),
                quantity()?,
                text("lineId")?,
                Int(version),
                text("addedAt")?,
            ],
        ),
        Kind::LineChanged => (
            CHANGE_LINE,
            vec![
                Text(id),
                text("lineId")?,
                quantity()?,
                Int(version),
                text("changedAt")?,
            ],
        ),
        Kind::LineRemoved => (
            REMOVE_LINE,
            vec![Text(id), text("lineId")?, Int(version), text("changedAt")?],
        ),
    };
    Ok(Some(Statement { sql, values }))
}

enum Kind {
    Created,
    Details,
    Archived,
    Touch,
    LineAdded,
    LineChanged,
    LineRemoved,
}

const CREATE: &str = "INSERT INTO discovery_saved_list_picker (
  list_id, owner_account_id, title, lifecycle, line_count, tracked_unit_count,
  line_quantities, list_version, created_at, changed_at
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
  changed_at = EXCLUDED.changed_at";

const DETAILS: &str = "UPDATE discovery_saved_list_picker
SET title = $2, list_version = $3, changed_at = $4
WHERE list_id = $1";

const ARCHIVE: &str = "UPDATE discovery_saved_list_picker
SET lifecycle = 'archived', list_version = $2, changed_at = $3
WHERE list_id = $1";

const TOUCH: &str = "UPDATE discovery_saved_list_picker
SET list_version = $2, changed_at = $3
WHERE list_id = $1";

const ADD_LINE: &str = "UPDATE discovery_saved_list_picker
SET line_count = line_count + 1,
    tracked_unit_count = tracked_unit_count + $2,
    line_quantities = line_quantities || jsonb_build_object($3::text, $2::integer),
    list_version = $4,
    changed_at = $5
WHERE list_id = $1";

const CHANGE_LINE: &str = "UPDATE discovery_saved_list_picker
SET tracked_unit_count = GREATEST(
      0,
      tracked_unit_count - COALESCE((line_quantities ->> $2)::integer, 0) + $3
    ),
    line_quantities = jsonb_set(line_quantities, ARRAY[$2]::text[], to_jsonb($3::integer), true),
    list_version = $4,
    changed_at = $5
WHERE list_id = $1";

const REMOVE_LINE: &str = "UPDATE discovery_saved_list_picker
SET line_count = GREATEST(0, line_count - 1),
    tracked_unit_count = GREATEST(
      0,
      tracked_unit_count - COALESCE((line_quantities ->> $2)::integer, 0)
    ),
    line_quantities = line_quantities - $2,
    list_version = $3,
    changed_at = $4
WHERE list_id = $1";

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(event_type: &str, stream_id: &str, data: Value) -> Event {
        Event {
            event_type: event_type.into(),
            stream_id: stream_id.into(),
            stream_version: 3,
            timing: Timing {
                recorded_at: "recorded".into(),
            },
            data,
        }
    }

    #[test]
    fn unrelated_fact_is_ignored_and_a_known_fact_in_a_wrong_stream_is_refused() {
        assert!(
            plan(&event("collections.other", "another.stream", json!({})))
                .unwrap()
                .is_none()
        );
        assert_eq!(
            plan(&event(
                "collections.saved-list.archived",
                "xcollections.saved-list-abc",
                json!({"archivedAt": "now"})
            ))
            .unwrap_err(),
            Refusal::WrongStream,
        );
    }

    #[test]
    fn malformed_quantity_or_required_text_never_produces_a_statement() {
        for bad in [
            json!(null),
            json!("2"),
            json!(2.5),
            json!(i64::from(i32::MAX) + 1),
        ] {
            let added = event(
                "collections.saved-list.line-added",
                "collections.saved-list-a",
                json!({
                    "lineId": "line", "addedAt": "now", "trackedQuantity": bad
                }),
            );
            assert_eq!(
                plan(&added).unwrap_err(),
                Refusal::InvalidField("trackedQuantity")
            );
        }
        assert_eq!(
            plan(&event(
                "collections.saved-list.details-changed",
                "collections.saved-list-a",
                json!({"title": "title"})
            ))
            .unwrap_err(),
            Refusal::InvalidField("changedAt"),
        );
    }
}
