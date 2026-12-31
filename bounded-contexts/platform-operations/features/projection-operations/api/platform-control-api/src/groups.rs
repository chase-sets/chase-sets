//! How far each projection group is: what it has applied of what there is, and what is stuck.
//! `projection-groups.ts` and `subscriptions.ts`, of what they read and not of what they run.

use crate::wakes::all;
use chase_sets_api_mounts::{Failed, Hosted, rows::unread};
use chase_sets_event_store::{Pool, Session, Type, column, now};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, PoisonError},
    time::{Duration, Instant},
};

/// A projection or reaction, as the TypeScript declares it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub context: String,
    pub name: String,
    kind: String,
    revision: i64,
    /// Whether a rebuild empties its tables, so that a failed one leaves nothing to rely on.
    is_truncated: bool,
    is_required: bool,
    pub sources: Vec<String>,
    tables: Vec<String>,
    pub subscriptions: Vec<Subscription>,
}

#[derive(Deserialize)]
pub struct Subscription {
    pub key: String,
    name: String,
    kind: String,
    pub source: String,
    version: i64,
}

/// Every group, in the order they are told of. The test of the TypeScript API writes the list.
pub static GROUPS: LazyLock<Vec<Group>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("groups.json")).expect("the groups are what is read here")
});

/// How long a reading of all databases serves whoever asks next.
const FRESH: Duration = Duration::from_secs(1);

/// `loadProjectionGroupRevision` of all groups of a context. A generation whose numbers contradict
/// its state says nothing, as in `parseProjectionGroupGeneration`.
const REVISIONS: &str = "SELECT revision.projection_revision::bigint, \
      COALESCE(generation.state = 'failed' AND generation.active_generation > 0 \
        AND generation.rebuilding_generation IS NULL, FALSE) AS has_failed \
    FROM unnest($2::text[]) WITH ORDINALITY AS requested(projection_name, place) \
    LEFT JOIN event_projection_group_revisions AS revision \
      ON revision.target_context_name = $1 AND revision.projection_name = requested.projection_name \
    LEFT JOIN event_projection_group_generations AS generation \
      ON generation.target_context_name = $1 AND generation.projection_name = requested.projection_name \
    ORDER BY requested.place";

/// `loadSubscriptionRecoveryState` and `loadProjectionErrorSummary` of all subscriptions of a context.
/// A crash empties the marker with the rows, so a marker behind its checkpoint, or none where events
/// were applied, says that rows are lost.
const PROGRESS: &str = "SELECT checkpoint.last_global_position, \
      CASE WHEN COALESCE(checkpoint.last_global_position, 0) <> 0 \
        THEN COALESCE(recovery.last_global_position < checkpoint.last_global_position, TRUE) \
        ELSE recovery.last_global_position IS NULL AND ( \
          SELECT application.updated_at FROM event_subscription_applications AS application \
          WHERE application.projection_key = requested.checkpoint_key AND application.status = 'applied' \
          ORDER BY application.updated_at LIMIT 1 \
        ) IS NOT NULL END AS is_lost, \
      (SELECT COUNT(*) FROM event_projection_blocked_streams \
        WHERE projection_key = requested.checkpoint_key AND state IN ('blocked', 'retrying')) AS blocked, \
      (SELECT COUNT(*) FROM event_projection_poison_events \
        WHERE projection_key = requested.checkpoint_key AND state IN ('blocked', 'retrying')) AS poison \
    FROM unnest($1::text[]) WITH ORDINALITY AS requested(checkpoint_key, place) \
    LEFT JOIN event_subscription_checkpoints AS checkpoint \
      ON checkpoint.checkpoint_key = requested.checkpoint_key \
    LEFT JOIN event_projection_recovery_markers AS recovery \
      ON recovery.projection_kind = 'subscription' AND recovery.projection_key = requested.checkpoint_key \
    ORDER BY requested.place";

/// The lock every save holds a share of until it is committed.
pub(crate) const APPENDS: i64 = -8_041_932_795_057_830_931;

/// `read_gap_safe_event_store_head` of the crate the workers read it with, whose closure no future that
/// moves between threads can hold. It waits at most five seconds for the saves under way, because new
/// ones wait behind it.
pub(crate) const END: &str = r#"WITH patience AS MATERIALIZED (
    SELECT set_config('lock_timeout', '5s', true)
), append_fence AS MATERIALIZED (
    SELECT pg_advisory_xact_lock($1::bigint) FROM patience
)
SELECT COALESCE(
         pg_sequence_last_value(pg_get_serial_sequence($2, 'global_position')::regclass),
         0
       )::text AS head
FROM append_fence"#;

const BLOCKED: &str = "SELECT projection_key, stream_id, first_blocked_global_position, \
      first_blocked_stream_version, last_seen_global_position, deferred_event_count, state \
    FROM event_projection_blocked_streams \
    WHERE projection_key = $1 AND state IN ('blocked', 'retrying') \
    ORDER BY first_blocked_global_position ASC, stream_id ASC";

const POISON: &str = "SELECT projection_key, event_id, projection_name, projection_kind, target_context_name, \
      source_context_name, projection_revision, subscription_version, stream_id, stream_version, event_type, \
      global_position, failure_kind, error_message, error_stack, state, retry_count, first_seen_at, \
      last_seen_at, resolved_at \
    FROM event_projection_poison_events \
    WHERE projection_key = $1 AND state IN ('blocked', 'retrying') \
    ORDER BY global_position ASC, event_id ASC LIMIT $2";

/// What the database of a group says of it.
#[derive(Clone, Copy, Debug, Default)]
struct Stored {
    revision: Option<i64>,
    has_failed: bool,
}

/// What it says of a subscription.
#[derive(Clone, Copy, Debug, Default)]
struct Progress {
    position: Option<i64>,
    is_lost: bool,
    blocked: i64,
    poison: i64,
}

/// What was read of a group: itself, each of its subscriptions with the end of its source, and when.
struct Seen<'a> {
    stored: Stored,
    subscriptions: Vec<(Progress, i64)>,
    at: &'a str,
}

struct Held {
    told: Arc<Vec<Value>>,
    read_at: Option<Instant>,
}

/// The groups with the databases they are in, and what was last read of them.
pub struct Groups {
    databases: HashMap<&'static str, Pool>,
    held: Mutex<Held>,
    turn: tokio::sync::Mutex<()>,
}

/// Streams that are stuck, and the events they are stuck at.
#[derive(Default)]
pub struct Stuck {
    pub streams: Vec<Value>,
    pub events: Vec<Value>,
}

impl Groups {
    pub fn new(hosted: &Hosted, contexts: &[&'static str]) -> Self {
        let started = now();
        let told = GROUPS.iter().map(|group| told(group, None, &started));
        Self {
            databases: contexts
                .iter()
                .map(|context| (*context, hosted.database(context)))
                .collect(),
            held: Mutex::new(Held {
                told: Arc::new(told.collect()),
                read_at: None,
            }),
            turn: tokio::sync::Mutex::default(),
        }
    }

    async fn session(&self, context: &str) -> Result<Session, Failed> {
        let database = self.databases.get(context);
        let database = database.ok_or_else(|| Failed("a context has no database".into()))?;
        Ok(database.session().await?)
    }

    /// What was last read, or that nothing was.
    pub fn held(&self) -> Arc<Vec<Value>> {
        let held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        held.told.clone()
    }

    /// What the databases say now. Whoever asks while they are read, or right after, is told the same.
    pub async fn refreshed(&self) -> Result<Arc<Vec<Value>>, Failed> {
        let _turn = self.turn.lock().await;
        {
            let held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
            if held.read_at.is_some_and(|at| at.elapsed() < FRESH) {
                return Ok(held.told.clone());
            }
        }
        let told = Arc::new(self.read().await?);
        *self.held.lock().unwrap_or_else(PoisonError::into_inner) = Held {
            told: told.clone(),
            read_at: Some(Instant::now()),
        };
        Ok(told)
    }

    /// One database after the other, each source after every checkpoint, so that none is past its end.
    async fn read(&self) -> Result<Vec<Value>, Failed> {
        let mut stored = HashMap::new();
        let mut progress = HashMap::new();
        let mut times = HashMap::new();
        for context in unique(GROUPS.iter().map(|group| group.context.as_str())) {
            let mut db = self.session(context).await?;
            let groups: Vec<&Group> = of(context).collect();
            let names: Vec<&str> = groups.iter().map(|group| group.name.as_str()).collect();
            let params = [(&context as _, Type::TEXT), (&names as _, Type::TEXT_ARRAY)];
            let rows = db.query(REVISIONS, &params).await?;
            for (group, row) in groups.iter().zip(rows) {
                let revision: Option<i64> = column(&row, 0)?;
                if revision.is_some_and(|revision| revision <= 0) {
                    return Err(unread());
                }
                let has_failed = column(&row, 1)?;
                stored.insert(
                    (context, group.name.as_str()),
                    Stored {
                        revision,
                        has_failed,
                    },
                );
            }
            let subscriptions = groups.iter().flat_map(|group| &group.subscriptions);
            let keys: Vec<&str> = subscriptions.map(|one| one.key.as_str()).collect();
            let rows = db
                .query(PROGRESS, &[(&keys as _, Type::TEXT_ARRAY)])
                .await?;
            for (key, row) in keys.iter().zip(rows) {
                let read = Progress {
                    position: column(&row, 0)?,
                    is_lost: column(&row, 1)?,
                    blocked: column(&row, 2)?,
                    poison: column(&row, 3)?,
                };
                progress.insert(*key, read);
            }
            times.insert(context, now());
        }
        let mut ends = HashMap::new();
        let subscriptions = GROUPS.iter().flat_map(|group| &group.subscriptions);
        for source in unique(subscriptions.map(|one| one.source.as_str())) {
            ends.insert(source, end(&mut self.session(source).await?).await?);
        }
        let told = GROUPS.iter().map(|group| {
            let subscriptions = group.subscriptions.iter();
            let seen = subscriptions
                .map(|one| {
                    Some((
                        *progress.get(one.key.as_str())?,
                        *ends.get(one.source.as_str())?,
                    ))
                })
                .collect::<Option<Vec<_>>>();
            let context = group.context.as_str();
            let seen = Seen {
                stored: *stored
                    .get(&(context, group.name.as_str()))
                    .ok_or_else(unread)?,
                subscriptions: seen.ok_or_else(unread)?,
                at: &times[context],
            };
            Ok(told(group, Some(&seen), seen.at))
        });
        told.collect()
    }

    /// What a subscription is stuck at, or all of a group's. `listProjectionBlockedStreamDetails`
    pub async fn stuck(&self, key: &str, limit: i64) -> Result<Stuck, Failed> {
        let targets = targets(key);
        let Some((context, _)) = targets.first() else {
            return Err(Failed(
                "no projection has the key that was asked for".into(),
            ));
        };
        let mut db = self.session(context).await?;
        let mut stuck = Stuck::default();
        for (_, key) in targets {
            for row in all(&mut db, BLOCKED, &[(&key, Type::TEXT)]).await? {
                stuck.streams.push(stream(&row).ok_or_else(unread)?);
            }
            let params = [(&key as _, Type::TEXT), (&limit as _, Type::INT8)];
            for row in all(&mut db, POISON, &params).await? {
                stuck.events.push(event(&row).ok_or_else(unread)?);
            }
        }
        Ok(stuck)
    }
}

fn of(context: &str) -> impl Iterator<Item = &'static Group> {
    GROUPS.iter().filter(move |group| group.context == context)
}

fn unique<'a>(names: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = Vec::new();
    for name in names {
        if !seen.contains(&name) {
            seen.push(name);
        }
    }
    seen
}

/// `getProjectionOperationTargets`: the subscription of this key, or all of the group of this name.
fn targets(key: &str) -> Vec<(&'static str, &'static str)> {
    let of = |group: &'static Group, one: &'static Subscription| {
        (group.context.as_str(), one.key.as_str())
    };
    let exact = GROUPS.iter().find_map(|group| {
        let one = group.subscriptions.iter().find(|one| one.key == key)?;
        Some(of(group, one))
    });
    if let Some(exact) = exact {
        return vec![exact];
    }
    let named = GROUPS.iter().find(|group| {
        key.strip_prefix(group.context.as_str())
            .and_then(|rest| rest.strip_prefix('.'))
            == Some(group.name.as_str())
    });
    named.map_or_else(Vec::new, |group| {
        let subscriptions = group.subscriptions.iter();
        subscriptions.map(|one| of(group, one)).collect()
    })
}

/// The last position no save can still come before.
async fn end(db: &mut Session) -> Result<i64, Failed> {
    let params = [
        (&APPENDS as _, Type::INT8),
        (&"event_store_events" as _, Type::TEXT),
    ];
    let rows = db.query(END, &params).await?;
    let end: Option<String> = column(rows.first().ok_or_else(unread)?, 0)?;
    let end = end.map_or(Some(0), |end| end.parse().ok());
    end.filter(|end| *end >= 0).ok_or_else(unread)
}

/// `getStatus` of a group. `since` is when this process started, or when it was read.
fn told(group: &Group, seen: Option<&Seen<'_>>, since: &str) -> Value {
    let stored = seen.map(|seen| seen.stored).unwrap_or_default();
    let is_reset_lost = group.is_truncated && stored.has_failed;
    let read = |at: usize| {
        seen.map_or_else(<(Progress, i64)>::default, |seen| {
            let (progress, end) = seen.subscriptions[at];
            // What is lost has to be applied again from the beginning.
            let position = progress.position.filter(|_| !progress.is_lost);
            (
                Progress {
                    position,
                    ..progress
                },
                end,
            )
        })
    };
    let parts: Vec<(Progress, i64)> = (0..group.subscriptions.len()).map(read).collect();
    let is_level = |(one, end): &(Progress, i64)| one.position.unwrap_or(0) == *end;
    let behind = |(one, end): &(Progress, i64)| (end - one.position.unwrap_or(0)).max(0);
    let blocked: i64 = parts.iter().map(|(one, _)| one.blocked).sum();
    let poison: i64 = parts.iter().map(|(one, _)| one.poison).sum();
    let outstanding: i64 = parts.iter().map(behind).sum();
    let is_caught_up = !is_reset_lost
        && parts
            .iter()
            .all(|part| !part.0.is_lost && is_level(part) && part.0.blocked == 0);
    let state = if blocked > 0 || poison > 0 {
        "degraded"
    } else if is_caught_up {
        "caught-up"
    } else {
        "behind"
    };
    let subscriptions = group.subscriptions.iter().zip(&parts).map(|(one, part)| {
        let (progress, end) = part;
        let state = if seen.is_none() {
            "idle"
        } else if progress.blocked > 0 || progress.poison > 0 {
            "degraded"
        } else if is_level(part) {
            "caught-up"
        } else {
            "behind"
        };
        let mut told = json!({
            "checkpointKey": one.key,
            "subscriptionName": one.name,
            "handlerKind": one.kind,
            "projectionName": group.name,
            "sourceContextName": one.source,
            "targetContextName": group.context,
            "subscriptionVersion": one.version,
            "initialized": progress.position.is_some(),
            "recoveryRequired": progress.is_lost,
            "lastGlobalPosition": progress.position.unwrap_or(0).to_string(),
            "sourceHeadGlobalPosition": end.to_string(),
            "outstandingEventCount": behind(part).to_string(),
            "processedEvents": 0,
            "state": state,
            "lastError": null,
            "blockedStreamCount": progress.blocked,
            "poisonEventCount": progress.poison,
            "updatedAt": since,
        });
        if seen.is_some() {
            told["sourceLagEventCount"] = behind(part).to_string().into();
            told["applicableLagEstimate"] = Value::Null;
        }
        told
    });
    json!({
        "projectionName": group.name,
        "handlerKind": group.kind,
        "projectionRevision": group.revision,
        "storedProjectionRevision": stored.revision,
        "revisionStale": stored.revision.is_some_and(|stored| stored != group.revision),
        "recoveryRequired": is_reset_lost || parts.iter().any(|(one, _)| one.is_lost),
        "targetContextName": group.context,
        "sourceContextNames": group.sources,
        "ownedTables": group.tables,
        "requiredDuringBootstrap": group.is_required,
        "initialized": !is_reset_lost && parts.iter().all(|(one, _)| one.position.is_some()),
        "caughtUp": is_caught_up,
        "state": state,
        "lastError": null,
        "outstandingEventCount": outstanding.to_string(),
        "sourceLagEventCount": outstanding.to_string(),
        "applicableLagEstimate": seen.is_none().then_some("0"),
        "blockedStreamCount": blocked,
        "poisonEventCount": poison,
        "updatedAt": since,
        "subscriptions": subscriptions.collect::<Vec<_>>(),
    })
}

/// A whole number of a row, which is a text where its column is a `bigint`.
pub fn whole(value: &Value) -> Option<i64> {
    match value {
        Value::String(text) => text.parse().ok(),
        value => value.as_i64(),
    }
}

/// `mapBlockedStreamRow`
fn stream(row: &Map<String, Value>) -> Option<Value> {
    Some(json!({
        "projectionKey": row["projection_key"],
        "streamId": row["stream_id"],
        "firstBlockedGlobalPosition": position(&row["first_blocked_global_position"])?,
        "firstBlockedStreamVersion": whole(&row["first_blocked_stream_version"]).filter(|version| *version > 0)?,
        "lastSeenGlobalPosition": position(&row["last_seen_global_position"])?,
        "deferredEventCount": whole(&row["deferred_event_count"]).filter(|count| *count >= 0)?,
        "state": row["state"],
    }))
}

/// `mapPoisonEventRow`
fn event(row: &Map<String, Value>) -> Option<Value> {
    let among = |name: &str, known: [&str; 2]| {
        let value = &row[name];
        known.iter().any(|one| value == one).then_some(value)
    };
    let counted = |name: &str| whole(&row[name]).filter(|number| *number > 0);
    let message = &row["error_message"];
    Some(json!({
        "projectionKey": row["projection_key"],
        "eventId": row["event_id"],
        "projectionName": row["projection_name"],
        "projectionKind": among("projection_kind", ["projector", "subscription"])?,
        "targetContextName": row["target_context_name"],
        "sourceContextName": row["source_context_name"],
        "projectionRevision": counted("projection_revision"),
        "subscriptionVersion": counted("subscription_version"),
        "streamId": row["stream_id"],
        "streamVersion": counted("stream_version")?,
        "eventType": row["event_type"],
        "globalPosition": position(&row["global_position"])?,
        "failureKind": among("failure_kind", ["poison", "transient"])?,
        "errorMessage": message.as_str().unwrap_or("Projection failed without a recorded error message."),
        "errorStack": row["error_stack"],
        "state": row["state"],
        "retryCount": whole(&row["retry_count"]).filter(|count| *count >= 0)?,
        "firstSeenAt": row["first_seen_at"],
        "lastSeenAt": row["last_seen_at"],
        "resolvedAt": row["resolved_at"],
    }))
}

fn position(value: &Value) -> Option<String> {
    let position = whole(value).filter(|position| *position >= 0)?;
    Some(position.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn group(is_truncated: bool, subscriptions: usize) -> Group {
        let subscriptions = (0..subscriptions).map(|n| Subscription {
            key: format!("lines:lists{n}:v1"),
            name: format!("lines-from-lists{n}"),
            kind: "projection".into(),
            source: format!("lists{n}"),
            version: 1,
        });
        Group {
            context: "lists".into(),
            name: "lines".into(),
            kind: "projection".into(),
            revision: 2,
            is_truncated,
            is_required: true,
            sources: vec![],
            tables: vec![],
            subscriptions: subscriptions.collect(),
        }
    }

    fn at(position: i64) -> Progress {
        Progress {
            position: Some(position),
            ..Progress::default()
        }
    }

    fn seen(stored: Stored, subscriptions: Vec<(Progress, i64)>) -> Option<Seen<'static>> {
        Some(Seen {
            stored,
            subscriptions,
            at: "then",
        })
    }

    #[test]
    fn a_group_nobody_read_is_idle_and_not_behind() {
        let told = told(&group(true, 2), None, "start");
        assert_eq!(told["state"], "caught-up");
        assert_eq!(told["caughtUp"], true);
        assert_eq!(told["initialized"], false);
        assert_eq!(told["applicableLagEstimate"], "0");
        assert_eq!(told["updatedAt"], "start");
        let one = &told["subscriptions"][0];
        assert_eq!(one["state"], "idle");
        assert!(one.get("applicableLagEstimate").is_none());
    }

    #[test]
    fn a_group_is_as_far_as_the_last_of_its_subscriptions() {
        let stored = Stored {
            revision: Some(1),
            has_failed: false,
        };
        let seen = seen(stored, vec![(at(9), 9), (at(3), 9), (at(9), 5)]);
        let told = told(&group(true, 3), seen.as_ref(), "then");
        assert_eq!(told["state"], "behind");
        assert_eq!(told["caughtUp"], false);
        assert_eq!(told["initialized"], true);
        assert_eq!(told["outstandingEventCount"], "6");
        assert_eq!(told["applicableLagEstimate"], Value::Null);
        assert_eq!(told["revisionStale"], true);
        let states: Vec<&Value> = (0..3).map(|n| &told["subscriptions"][n]["state"]).collect();
        assert_eq!(states, ["caught-up", "behind", "behind"]);
    }

    #[test]
    fn what_a_crash_emptied_counts_from_the_beginning() {
        let lost = Progress {
            is_lost: true,
            ..at(9)
        };
        let seen = seen(Stored::default(), vec![(lost, 9)]);
        let told = told(&group(false, 1), seen.as_ref(), "then");
        assert_eq!(told["recoveryRequired"], true);
        assert_eq!(told["initialized"], false);
        assert_eq!(told["outstandingEventCount"], "9");
        assert_eq!(told["subscriptions"][0]["lastGlobalPosition"], "0");
        assert_eq!(told["storedProjectionRevision"], Value::Null);
        assert_eq!(told["revisionStale"], false);
    }

    #[test]
    fn a_failed_rebuild_matters_where_it_emptied_the_tables() {
        let stored = Stored {
            revision: Some(2),
            has_failed: true,
        };
        for is_truncated in [true, false] {
            let seen = seen(stored, vec![(at(9), 9)]);
            let told = told(&group(is_truncated, 1), seen.as_ref(), "then");
            assert_eq!(told["recoveryRequired"], is_truncated);
            assert_eq!(told["initialized"], !is_truncated);
            assert_eq!(told["caughtUp"], !is_truncated);
        }
    }

    #[test]
    fn a_poison_event_degrades_a_group_that_is_level() {
        let poisoned = Progress { poison: 1, ..at(9) };
        let seen = seen(Stored::default(), vec![(poisoned, 9)]);
        let told = told(&group(false, 1), seen.as_ref(), "then");
        assert_eq!(told["state"], "degraded");
        assert_eq!(told["caughtUp"], true);
        assert_eq!(told["poisonEventCount"], 1);
    }

    #[test]
    fn a_key_names_a_subscription_or_a_whole_group() {
        let group = GROUPS
            .iter()
            .find(|group| group.subscriptions.len() > 1)
            .unwrap();
        let one = &group.subscriptions[1].key;
        assert_eq!(
            targets(one),
            [(group.context.as_str(), one.as_str())],
            "{one}"
        );
        let all = targets(&format!("{}.{}", group.context, group.name));
        assert_eq!(all.len(), group.subscriptions.len());
        for unknown in ["", ".", "operations", &group.name, &format!("{one}0")] {
            assert!(targets(unknown).is_empty(), "{unknown}");
        }
    }
}
