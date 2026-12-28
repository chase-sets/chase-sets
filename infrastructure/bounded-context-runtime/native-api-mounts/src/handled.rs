//! The last event of a write a projection still has to apply, where the checkpoint only says how far
//! its runner has looked: `handled-event-waits.ts`, with the same statements, limits and exceptions.
//!
//! An append takes the store's shared fence before its positions are assigned and holds it until it
//! commits. [`head`] takes the exclusive side, so once it answers with the receipt's position or a
//! later one, everything up to the receipt is committed or abandoned and [`scan`], sent after it,
//! sees all of it. The two are separate transactions: one snapshot would be older than the fence it
//! waited for, and appends would wait for the scan.
//!
//! No session is held while another is taken.

use crate::Hosted;
use chase_sets_event_store::{DbError, Pool, SimpleQueryRow, Type, column};
use chase_sets_projection_runner::event_store::APPEND_LOCK;
use serde_json::Value;
use std::{collections::BTreeMap, sync::LazyLock};

/// `HANDLED_EVENT_SCAN_MAX_POSITIONS`
const FURTHEST: i64 = 1_000;
/// `HANDLED_EVENT_SCAN_TIMEOUT_MS`
const LIMIT_MS: u32 = 250;

/// `HEALTHY_CHECKPOINTS_SQL`
const HEALTHY: &str = "SELECT wanted.checkpoint_key, checkpoint.last_global_position::text AS checkpoint \
    FROM unnest($1::text[], $2::text[], $3::text[], $4::integer[]) \
    AS wanted (checkpoint_key, target_context_name, projection_name, projection_revision) \
    JOIN event_subscription_checkpoints AS checkpoint \
    ON checkpoint.checkpoint_key = wanted.checkpoint_key \
    JOIN event_projection_recovery_markers AS recovery \
    ON recovery.projection_kind = 'subscription' \
    AND recovery.projection_key = wanted.checkpoint_key \
    AND recovery.last_global_position >= checkpoint.last_global_position \
    JOIN event_projection_group_revisions AS revision \
    ON revision.target_context_name = wanted.target_context_name \
    AND revision.projection_name = wanted.projection_name \
    AND revision.projection_revision = wanted.projection_revision \
    JOIN event_projection_group_generations AS generation \
    ON generation.target_context_name = wanted.target_context_name \
    AND generation.projection_name = wanted.projection_name \
    AND generation.state = 'active' \
    AND generation.rebuilding_generation IS NULL \
    WHERE NOT EXISTS ( \
    SELECT 1 FROM event_projection_blocked_streams AS blocked \
    WHERE blocked.projection_key = wanted.checkpoint_key AND blocked.state IN ('blocked', 'retrying') \
    ) \
    AND NOT EXISTS ( \
    SELECT 1 FROM event_projection_poison_events AS poison \
    WHERE poison.projection_key = wanted.checkpoint_key AND poison.state IN ('blocked', 'retrying') \
    )";

/// What each subscription of the TypeScript API selects, by context and checkpoint. `null` is a
/// reaction, which keeps to its checkpoint. A context or checkpoint that is not here does too.
/// `native-handled-events.test.ts` writes it, and fails when it no longer says the same.
static HANDLED: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../handled-events.json")).unwrap_or_default()
});

/// The events one subscription selects, as its runner does: `matchesSubscriptionEvent`.
#[derive(Clone, Copy, Debug)]
struct Selection {
    revision: i32,
    types: &'static [Value],
    /// None is every stream.
    prefixes: Option<&'static [Value]>,
}

impl Selection {
    /// None when nothing is known of it or it selects nothing.
    fn of(context: &str, checkpoint: &str) -> Option<Self> {
        Self::from(HANDLED.get(context)?.get(checkpoint)?)
    }

    fn from(said: &'static Value) -> Option<Self> {
        let types = said.get("eventTypes")?.as_array()?;
        let prefixes = match said.get("streamPrefixes")? {
            Value::Null => None,
            prefixes => Some(prefixes.as_array()?.as_slice()),
        };
        let is_empty = types.is_empty() || prefixes.is_some_and(<[Value]>::is_empty);
        (!is_empty).then_some(Self {
            revision: i32::try_from(said.get("projectionRevision")?.as_i64()?).ok()?,
            types,
            prefixes,
        })
    }

    fn takes(&self, event: &Event) -> bool {
        let starts = |prefix: &Value| {
            let prefix = prefix.as_str();
            prefix.is_some_and(|prefix| event.stream.starts_with(prefix))
        };
        self.types.iter().any(|kind| *kind == event.kind.as_str())
            && self.prefixes.is_none_or(|some| some.iter().any(starts))
    }
}

/// Whether what `checkpoint` handles, or that it is a reaction, is listed. None for a context that
/// lists nothing.
pub fn lists_handled_events(context: &str, checkpoint: &str) -> Option<bool> {
    Some(HANDLED.get(context)?.get(checkpoint).is_some())
}

/// A subscription that has not reached the receipt.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Behind<'a> {
    /// Where the caller keeps it.
    pub at: usize,
    pub context: &'a str,
    pub projection: &'a str,
    pub checkpoint: &'a str,
    pub source: &'a str,
    /// The receipt's position, in decimal.
    pub receipt: &'a str,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Requirement {
    /// The checkpoint this was judged from. A lower one since then means a reset, and voids it.
    pub judged: i64,
    /// The highest handled position at or below the receipt's, or `judged` when there is none.
    pub required: i64,
}

/// What the rule did for one read.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct HandledEventWaits {
    /// Subscriptions that had nothing of the write to apply.
    pub skipped: usize,
    /// Subscriptions still held to their checkpoint.
    pub kept_checkpoint_rule: usize,
    pub query_failed: bool,
}

#[derive(Debug)]
struct Event {
    position: i64,
    kind: String,
    stream: String,
}

struct Judged {
    at: usize,
    selection: Selection,
    checkpoint: i64,
    receipt: i64,
}

/// `findHandledEventRequirements`: what each of `behind` has to reach, by its place. One that is
/// missing keeps to its checkpoint. True when a query failed.
pub(crate) async fn requirements(
    hosted: &Hosted,
    db: &Pool,
    behind: &[Behind<'_>],
) -> (BTreeMap<usize, Requirement>, bool) {
    let mut found = BTreeMap::new();
    let mut has_failed = false;
    let known: Vec<(Behind<'_>, Selection, i64)> = behind
        .iter()
        .filter_map(|one| {
            // A source whose database this host does not have leaves nothing to ask.
            hosted.known_database(one.source)?;
            let selection = Selection::of(one.context, one.checkpoint)?;
            Some((*one, selection, one.receipt.parse().ok()?))
        })
        .collect();
    if known.is_empty() {
        return (found, has_failed);
    }
    let Ok(checkpoints) = healthy(db, &known).await else {
        return (found, true);
    };
    let mut by_source: BTreeMap<&str, Vec<Judged>> = BTreeMap::new();
    for (one, selection, receipt) in known {
        let Some(&checkpoint) = checkpoints.get(one.checkpoint) else {
            continue;
        };
        if receipt.saturating_sub(checkpoint) <= FURTHEST {
            by_source.entry(one.source).or_default().push(Judged {
                at: one.at,
                selection,
                checkpoint,
                receipt,
            });
        }
    }
    for (source, judged) in by_source {
        let Some(source) = hosted.known_database(source) else {
            continue;
        };
        let after = judged.iter().map(|one| one.checkpoint).min().unwrap_or(0);
        let through = judged.iter().map(|one| one.receipt).max().unwrap_or(0);
        if through.saturating_sub(after) > FURTHEST {
            continue;
        }
        match events(&source, after, through).await {
            Ok(Some(events)) => {
                found.extend(judged.iter().map(|one| (one.at, require(one, &events))));
            }
            // The receipt is ahead of the source, so it does not name what is there.
            Ok(None) => {}
            Err(_) => has_failed = true,
        }
    }
    (found, has_failed)
}

fn require(one: &Judged, events: &[Event]) -> Requirement {
    let handled = events
        .iter()
        .filter(|event| event.position <= one.receipt && one.selection.takes(event))
        .map(|event| event.position);
    Requirement {
        judged: one.checkpoint,
        required: handled.fold(one.checkpoint, i64::max),
    }
}

async fn healthy(
    db: &Pool,
    known: &[(Behind<'_>, Selection, i64)],
) -> Result<BTreeMap<String, i64>, DbError> {
    let checkpoints: Vec<&str> = known.iter().map(|(one, ..)| one.checkpoint).collect();
    let contexts: Vec<&str> = known.iter().map(|(one, ..)| one.context).collect();
    let projections: Vec<&str> = known.iter().map(|(one, ..)| one.projection).collect();
    let revisions: Vec<i32> = known.iter().map(|(_, one, _)| one.revision).collect();
    let mut db = db.session().await?;
    let rows = db
        .query(
            HEALTHY,
            &[
                (&checkpoints, Type::TEXT_ARRAY),
                (&contexts, Type::TEXT_ARRAY),
                (&projections, Type::TEXT_ARRAY),
                (&revisions, Type::INT4_ARRAY),
            ],
        )
        .await?;
    rows.iter()
        .map(|row| {
            let position: &str = column(row, 1)?;
            let position = position.parse().map_err(|_| DbError::Column)?;
            Ok((column(row, 0)?, position))
        })
        .collect()
}

/// Every event above `after` up to `through`, or None when the source has not got that far.
async fn events(source: &Pool, after: i64, through: i64) -> Result<Option<Vec<Event>>, DbError> {
    let mut source = source.session().await?;
    let rows = source.batch(&head()).await?;
    let head: i64 = rows
        .first()
        .and_then(|row| row.get(0)?.parse().ok())
        .ok_or(DbError::Column)?;
    if head < through {
        return Ok(None);
    }
    let event = |row: &SimpleQueryRow| {
        Some(Event {
            position: row.get(0)?.parse().ok()?,
            kind: row.get(1)?.to_owned(),
            stream: row.get(2)?.to_owned(),
        })
    };
    let rows = source.batch(&scan(after, through)).await?;
    let events: Option<_> = rows.iter().map(event).collect();
    events.map(Some).ok_or(DbError::Column)
}

/// `readGapSafeEventStoreHead`. The fence is let go with the message that takes it.
fn head() -> String {
    format!(
        "SET LOCAL statement_timeout = {LIMIT_MS}; \
         WITH append_fence AS MATERIALIZED (SELECT pg_advisory_xact_lock('{APPEND_LOCK}'::bigint)) \
         SELECT COALESCE(pg_sequence_last_value(pg_get_serial_sequence('event_store_events', 'global_position')::regclass), 0)::text AS head \
         FROM append_fence"
    )
}

/// `handledEventScanSql`: whatever their type, so that only the index on `global_position` serves it
/// and the range alone bounds the work.
fn scan(after: i64, through: i64) -> String {
    format!(
        "SET LOCAL statement_timeout = {LIMIT_MS}; \
         SELECT global_position::text AS position, event_type, stream_id FROM event_store_events \
         WHERE global_position > {after} AND global_position <= {through}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TYPESCRIPT: &str = include_str!("../../handled-event-waits.ts");

    fn selection(said: Value) -> Option<Selection> {
        Selection::from(Box::leak(Box::new(said)))
    }

    fn event(position: i64, kind: &str, stream: &str) -> Event {
        Event {
            position,
            kind: kind.into(),
            stream: stream.into(),
        }
    }

    fn words(text: &str) -> String {
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn the_statements_and_limits_are_the_typescript_s() {
        let source = TYPESCRIPT.replace('\r', "");
        let (_, from) = source.split_once("HEALTHY_CHECKPOINTS_SQL = `").unwrap();
        let (sql, _) = from.split_once('`').unwrap();
        let sql = [
            ("SUBSCRIPTION_CHECKPOINTS", "event_subscription_checkpoints"),
            (
                "PROJECTION_GROUP_REVISIONS",
                "event_projection_group_revisions",
            ),
            (
                "PROJECTION_GROUP_GENERATIONS",
                "event_projection_group_generations",
            ),
        ]
        .iter()
        .fold(sql.to_owned(), |sql, (name, table)| {
            sql.replace(&format!("${{{name}_TABLE}}"), table)
        });
        assert_eq!(words(HEALTHY), words(&sql));
        assert!(source.contains("HANDLED_EVENT_SCAN_MAX_POSITIONS = 1_000n;"));
        assert!(source.contains("HANDLED_EVENT_SCAN_TIMEOUT_MS = 250;"));
        assert_eq!((FURTHEST, LIMIT_MS), (1_000, 250));
        let (_, from) = source.split_once("  return `SET LOCAL").unwrap();
        let (sql, _) = from.split_once('`').unwrap();
        let sql = format!("SET LOCAL{sql}")
            .replace("${HANDLED_EVENT_SCAN_TIMEOUT_MS}", "250")
            .replace("${after}", "7")
            .replace("${through}", "9");
        assert_eq!(scan(7, 9), sql);
    }

    #[test]
    fn a_selection_that_is_unknown_or_empty_is_none() {
        let known = |types: Value, prefixes: Value| {
            selection(
                json!({ "projectionRevision": 2, "eventTypes": types, "streamPrefixes": prefixes }),
            )
        };
        assert_eq!(known(json!(["a"]), json!(null)).unwrap().revision, 2);
        assert!(known(json!(["a"]), json!(["a."])).is_some());
        assert!(known(json!([]), json!(null)).is_none());
        assert!(known(json!(["a"]), json!([])).is_none());
        // A reaction, and an entry that says less than it should.
        assert!(selection(json!(null)).is_none());
        assert!(selection(json!({ "projectionRevision": 1, "eventTypes": ["a"] })).is_none());
        assert!(Selection::of("nowhere", "a:nowhere:v1").is_none());
        assert_eq!(lists_handled_events("nowhere", "a:nowhere:v1"), None);
    }

    #[test]
    fn a_projection_waits_for_the_last_event_it_handles_up_to_the_receipt() {
        let events = [
            event(5, "item", "lists.item-1"),
            event(6, "note", "lists.note-1"),
            event(7, "item", "other.item-1"),
            event(9, "item", "lists.item-2"),
        ];
        let required = |prefixes: Value, checkpoint: i64, receipt: i64| {
            let said = json!({ "projectionRevision": 1, "eventTypes": ["item"], "streamPrefixes": prefixes });
            let one = Judged {
                at: 0,
                selection: selection(said).unwrap(),
                checkpoint,
                receipt,
            };
            require(&one, &events).required
        };
        assert_eq!(required(json!(["lists."]), 4, 8), 5);
        assert_eq!(required(json!(null), 4, 8), 7);
        assert_eq!(required(json!(["lists."]), 5, 8), 5);
        assert_eq!(required(json!(["lists."]), 4, 9), 9);
        assert_eq!(required(json!(["nothing."]), 4, 9), 4);
    }

    #[test]
    fn every_entry_of_the_list_is_a_selection_or_a_reaction() {
        let contexts = HANDLED.as_object().unwrap();
        assert!(!contexts.is_empty());
        for (context, checkpoints) in contexts {
            for (checkpoint, said) in checkpoints.as_object().unwrap() {
                assert!(
                    said.is_null() || Selection::of(context, checkpoint).is_some(),
                    "{context} {checkpoint}"
                );
                assert_eq!(lists_handled_events(context, checkpoint), Some(true));
            }
            assert_eq!(lists_handled_events(context, "none"), Some(false));
        }
    }
}
