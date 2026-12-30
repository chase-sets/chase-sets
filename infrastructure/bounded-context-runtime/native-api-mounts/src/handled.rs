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
use chase_sets_event_store::{DbError, Pool, SimpleQueryRow};
use chase_sets_projection_runner::event_store::APPEND_LOCK;
use serde_json::Value;
use std::{collections::BTreeMap, sync::LazyLock};

/// `HANDLED_EVENT_SCAN_MAX_POSITIONS`
const FURTHEST: i64 = 1_000;
/// `HANDLED_EVENT_QUERY_TIMEOUT_MS`
const LIMIT_MS: u32 = 250;

/// What each subscription of the TypeScript API selects, by context and checkpoint. `null` is a
/// reaction, which keeps to its checkpoint. A context or checkpoint that is not here does too.
/// `native-handled-events.test.ts` writes it, and fails when it no longer says the same.
static HANDLED: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../handled-events.json")).unwrap_or_default()
});

/// The events one subscription selects, as its runner does: `matchesSubscriptionEvent`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Selection {
    revision: i32,
    is_inline: bool,
    types: &'static [Value],
    /// None is every stream.
    prefixes: Option<&'static [Value]>,
}

impl Selection {
    /// None when nothing is known of it or it selects nothing.
    pub fn of(context: &str, checkpoint: &str) -> Option<Self> {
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
            is_inline: said.get("inlineApply").and_then(Value::as_bool) == Some(true),
            types,
            prefixes,
        })
    }

    /// Whether the request that writes the events may apply them itself, before the checkpoint passes
    /// them. What it applied is then recorded event by event.
    pub fn is_inline(&self) -> bool {
        self.is_inline
    }

    pub fn types(&self) -> Vec<&'static str> {
        self.types.iter().filter_map(Value::as_str).collect()
    }

    /// None at all is every stream.
    pub fn prefixes(&self) -> Vec<&'static str> {
        let prefixes = self.prefixes.unwrap_or_default().iter();
        prefixes.filter_map(Value::as_str).collect()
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
    // Names the code gives, never a caller: they are written into SQL.
    pub context: &'static str,
    pub projection: &'static str,
    pub checkpoint: &'static str,
    pub source: &'static str,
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
            let names = [one.checkpoint, one.context, one.projection];
            if !names.into_iter().all(is_code_name) {
                return None;
            }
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
    let wanted: Vec<String> = known
        .iter()
        .map(|(one, selection, _)| {
            wanted(
                one.checkpoint,
                one.context,
                one.projection,
                selection.revision,
            )
        })
        .collect();
    let mut db = db.session().await?;
    let rows = db.batch(&healthy_checkpoints(&wanted.join(", "))).await?;
    let checkpoint =
        |row: &SimpleQueryRow| Some((row.get(0)?.to_owned(), row.get(1)?.parse().ok()?));
    let checkpoints: Option<_> = rows.iter().map(checkpoint).collect();
    checkpoints.ok_or(DbError::Column)
}

/// Every event above `after` up to `through`, or None when the source has not got that far. Without
/// a head it fails.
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

/// `CODE_NAME`: nothing that could end an SQL literal.
fn is_code_name(name: &str) -> bool {
    let is_plain = |byte: u8| byte.is_ascii_alphanumeric() || b"_.:-".contains(&byte);
    !name.is_empty() && name.bytes().all(is_plain)
}

/// One row for [`healthy_checkpoints`].
fn wanted(checkpoint: &str, context: &str, projection: &str, revision: i32) -> String {
    format!("('{checkpoint}', '{context}', '{projection}', {revision})")
}

/// `healthyCheckpointsSql`. A message that sets a limit binds no parameters.
fn healthy_checkpoints(wanted: &str) -> String {
    format!(
        "SET LOCAL statement_timeout = {LIMIT_MS}; \
         SELECT wanted.checkpoint_key, checkpoint.last_global_position::text AS checkpoint \
         FROM (VALUES {wanted}) \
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
         )"
    )
}

/// `readGapSafeEventStoreHead`. The fence is let go with the message that takes it.
///
/// A login that may not read the sequence gets no row, and the fence is not taken. PostgreSQL 16
/// would refuse the read, and 18 answers it as it does for a store without events: with null.
fn head() -> String {
    format!(
        "SET LOCAL statement_timeout = {LIMIT_MS}; \
         WITH append_fence AS MATERIALIZED (SELECT pg_advisory_xact_lock('{APPEND_LOCK}'::bigint) \
         WHERE has_sequence_privilege({SEQUENCE}, 'USAGE, SELECT')) \
         SELECT COALESCE(pg_sequence_last_value({SEQUENCE}), 0)::text AS head \
         FROM append_fence"
    )
}

const SEQUENCE: &str = "pg_get_serial_sequence('event_store_events', 'global_position')::regclass";

/// `readEvents`: whatever their type, so that only the index on `global_position` serves it and the
/// range alone bounds the work.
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
    use chase_sets_event_store::Limits;
    use serde_json::json;
    use std::{collections::HashMap, sync::Arc, time::Duration};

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
        // From where a template begins to its end, after the limit both hosts put before it.
        let limited = |from: &str| {
            let (_, rest) = source.split_once(from).unwrap();
            let (sql, _) = rest.split_once('`').unwrap();
            let (_, start) = from.split_once('`').unwrap();
            format!("SET LOCAL statement_timeout = 250; {start}{sql}")
        };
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
        .fold(
            limited("`SELECT wanted.checkpoint_key").replace("${wanted}", "(one), (two)"),
            |sql, (name, table)| sql.replace(&format!("${{{name}_TABLE}}"), table),
        );
        assert_eq!(words(&healthy_checkpoints("(one), (two)")), words(&sql));
        let row = "`('${checkpointKey}', '${targetContextName}', '${projectionName}', ${projectionRevision})`";
        assert!(source.contains(row));
        assert_eq!(wanted("a:b:v1", "c", "a", 2), "('a:b:v1', 'c', 'a', 2)");
        assert!(source.contains("HANDLED_EVENT_SCAN_MAX_POSITIONS = 1_000n;"));
        assert!(source.contains("HANDLED_EVENT_QUERY_TIMEOUT_MS = 250;"));
        let limit = "`SET LOCAL statement_timeout = ${HANDLED_EVENT_QUERY_TIMEOUT_MS}; ${sql}`";
        assert!(source.contains(limit));
        assert_eq!((FURTHEST, LIMIT_MS), (1_000, 250));
        let sql = limited("`SELECT global_position::text")
            .replace("${after}", "7")
            .replace("${through}", "9");
        assert_eq!(scan(7, 9), sql);
    }

    #[test]
    fn only_a_name_that_cannot_end_a_literal_is_written_into_sql() {
        assert!(TYPESCRIPT.contains("CODE_NAME = /^[A-Za-z0-9_.:-]+$/u;"));
        assert!(is_code_name("checkout.session-projection:checkout:v1"));
        for name in ["", "a'b", "a b", "a\\", "a;b", "a\n", "\u{e9}"] {
            assert!(!is_code_name(name), "{name:?}");
        }
        for (context, checkpoints) in HANDLED.as_object().unwrap() {
            assert!(is_code_name(context));
            assert!(
                checkpoints
                    .as_object()
                    .unwrap()
                    .keys()
                    .all(|key| is_code_name(key))
            );
        }
    }

    #[test]
    fn the_head_is_the_typescript_s_for_a_login_that_may_read_it() {
        let right = format!(" WHERE has_sequence_privilege({SEQUENCE}, 'USAGE, SELECT')");
        assert_eq!(head().matches(&right).count(), 1);
        let incumbent =
            include_str!("../../../event-core-postgres/event-store.ts").replace('\r', "");
        let (_, from) = incumbent.split_once("return `WITH append_fence").unwrap();
        let (sql, _) = from.split_once('`').unwrap();
        let sql = format!("SET LOCAL statement_timeout = 250; WITH append_fence{sql}")
            .replace("${key}", &format!("'{APPEND_LOCK}'"))
            .replace("${table}", "'event_store_events'")
            .replace("${isolation}", "");
        let plain = |sql: &str| words(sql).replace("( ", "(").replace(" )", ")");
        assert_eq!(plain(&head().replace(&right, "")), plain(&sql));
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
        // Only the word itself makes one inline.
        assert!(!known(json!(["a"]), json!(null)).unwrap().is_inline());
        for (word, is_inline) in [
            (json!(true), true),
            (json!(false), false),
            (json!("true"), false),
        ] {
            let said = json!({ "projectionRevision": 1, "inlineApply": word, "eventTypes": ["a"], "streamPrefixes": null });
            assert_eq!(selection(said).unwrap().is_inline(), is_inline);
        }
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

    /// `API_MOUNTS_TEST_DATABASE_URL` is a new, disposable database. The README has the form this
    /// crate connects to, and what else has to be set.
    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL that speaks TLS; run explicitly for changes to these statements"]
    async fn locked_checkpoints_end_at_the_limit_and_leave_the_connection_as_it_was() {
        let url = std::env::var("API_MOUNTS_TEST_DATABASE_URL").unwrap();
        let pool = || {
            let limits = Limits {
                connections: 1,
                idle: Duration::from_secs(60),
                wait: Duration::from_secs(5),
                idle_transaction: None,
            };
            Pool::new(url.clone(), limits)
        };
        let (db, other) = (pool(), pool());
        let (checkpoint, _) = HANDLED["checkout"]
            .as_object()
            .unwrap()
            .iter()
            .find(|(_, said)| !said.is_null())
            .unwrap();
        let selection = Selection::of("checkout", checkpoint).unwrap();
        let row = wanted(checkpoint, "checkout", "one", selection.revision);
        let tables = format!(
            "CREATE TABLE event_store_events (global_position bigserial PRIMARY KEY, event_type text, stream_id text); \
             CREATE TABLE event_projection_blocked_streams (projection_key text, state text); \
             CREATE TABLE event_projection_poison_events (projection_key text, state text); \
             CREATE TABLE event_subscription_checkpoints AS SELECT '{checkpoint}'::text AS checkpoint_key, 1::bigint AS last_global_position; \
             CREATE TABLE event_projection_recovery_markers AS \
             SELECT 'subscription'::text AS projection_kind, checkpoint_key AS projection_key, last_global_position FROM event_subscription_checkpoints; \
             CREATE TABLE event_projection_group_revisions AS SELECT * FROM (VALUES {row}) \
             AS one (checkpoint_key, target_context_name, projection_name, projection_revision); \
             CREATE TABLE event_projection_group_generations AS \
             SELECT target_context_name, projection_name, 'active'::text AS state, NULL::bigint AS rebuilding_generation FROM event_projection_group_revisions; \
             INSERT INTO event_store_events (event_type, stream_id) VALUES ('nobody.s', 'one'), ('nobody.s', 'two')"
        );
        db.session().await.unwrap().batch(&tables).await.unwrap();

        let kept = Arc::new(crate::Limits::new(db.clone()));
        let databases = HashMap::from([("checkout", db.clone())]);
        let hosted = Hosted::new(databases, HashMap::new(), kept);
        let behind = [Behind {
            at: 0,
            context: "checkout",
            projection: "one",
            checkpoint: checkpoint.as_str(),
            source: "checkout",
            receipt: "2",
        }];
        let has_nothing_to_apply = Requirement {
            judged: 1,
            required: 1,
        };
        let skipped = (BTreeMap::from([(0, has_nothing_to_apply)]), false);
        let session = async || {
            let mut db = db.session().await.unwrap();
            let sql = "SELECT pg_backend_pid(), current_setting('statement_timeout')";
            let rows = db.batch(sql).await.unwrap();
            [0, 1].map(|at| rows[0].get(at).unwrap().to_owned())
        };
        let before = session().await;
        assert_eq!(requirements(&hosted, &db, &behind).await, skipped);

        let mut holder = other.session().await.unwrap();
        holder.begin().await.unwrap();
        let lock = "SET LOCAL idle_in_transaction_session_timeout = '10s'; \
                    LOCK TABLE event_subscription_checkpoints IN ACCESS EXCLUSIVE MODE";
        holder.batch(lock).await.unwrap();
        // The lock is let go only after the answer, or by the server long after the limit: then the
        // query would have succeeded. What has no requirement waits for its checkpoint.
        let locked = requirements(&hosted, &db, &behind).await;
        assert_eq!(locked, (BTreeMap::new(), true));
        assert_eq!(session().await, before);
        holder.rollback().await.unwrap();

        assert_eq!(requirements(&hosted, &db, &behind).await, skipped);
        assert_eq!(session().await, before);
    }
}
