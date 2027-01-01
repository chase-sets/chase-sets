//! The state of all projections: `GET /`, and what both refreshes tell.
//! `projection-operations-routes.ts` and `summarizeProjectionReplayStatuses`.

use crate::{
    groups::{Groups, whole},
    operations::{self, Shown, record},
    order, triage,
    wakes::{ACTIVE_MS, all, at, clock, state},
};
use chase_sets_api_mounts::{Failed, coerce, rows::unread};
use chase_sets_event_store::{Pool, Session, Type};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// How old what a worker said of a group may be to be told in its place.
const FRESH_MS: i64 = 2 * 60_000;

/// How many events are told of each subscription that is stuck. Its counts say how many there are.
const EVENTS: i64 = 10;

const SNAPSHOTS: &str = "SELECT projection_key, target_context_name, projection_name, runner_name, owner_id, \
      fencing_token, status, updated_at \
    FROM platform_projection_status_snapshots ORDER BY target_context_name, projection_name";

const RUNNERS: &str = "SELECT runner_name, runner_kind, owner_id, fencing_token, state, last_processed, \
      last_error, last_ran_at, updated_at \
    FROM platform_runner_statuses ORDER BY runner_name";

/// The workers seen in the last ten minutes, of the others the newest hundred of a week, and how many
/// there are of each. `readWorkerHeartbeatHistory`, without the event types a worker reads, which
/// `classifyWorkerHeartbeats` leaves out: they are most of a row, and nobody asks for them here.
const WORKERS: &str = "WITH snapshot AS (SELECT statement_timestamp() AS snapshot_at), \
    classified AS ( \
      SELECT heartbeat.worker_id, heartbeat.worker_kind, heartbeat.metadata, heartbeat.started_at, \
        heartbeat.heartbeat_at, snapshot.snapshot_at, \
        CASE WHEN heartbeat.heartbeat_at >= snapshot.snapshot_at - ($1::bigint * interval '1 millisecond') \
          THEN 'active_or_stale' ELSE 'expired' END AS history_state \
      FROM platform_worker_heartbeats AS heartbeat CROSS JOIN snapshot \
    ), \
    recent_expired AS ( \
      SELECT worker_id, worker_kind, metadata, started_at, heartbeat_at, history_state FROM classified \
      WHERE history_state = 'expired' AND heartbeat_at >= snapshot_at - ($2::bigint * interval '1 millisecond') \
      ORDER BY heartbeat_at DESC, worker_id DESC LIMIT $3 \
    ), \
    bounded_workers AS ( \
      SELECT worker_id, worker_kind, metadata, started_at, heartbeat_at, history_state FROM classified \
      WHERE history_state = 'active_or_stale' \
      UNION ALL \
      SELECT worker_id, worker_kind, metadata, started_at, heartbeat_at, history_state FROM recent_expired \
    ), \
    told AS ( \
      SELECT worker_id, worker_kind, CASE WHEN jsonb_typeof(metadata) = 'object' \
        THEN metadata - 'consumedEventTypes' ELSE metadata END AS metadata, started_at, heartbeat_at \
      FROM bounded_workers \
    ) \
    SELECT snapshot.snapshot_at, \
      COALESCE((SELECT jsonb_agg(to_jsonb(worker) ORDER BY worker.heartbeat_at DESC, worker.worker_id DESC) \
        FROM told AS worker), '[]'::jsonb) AS workers, \
      (SELECT count(*) FROM classified WHERE history_state = 'active_or_stale') AS active_or_stale, \
      (SELECT count(*) FROM classified WHERE history_state = 'expired') AS expired, \
      (SELECT count(*) FROM classified WHERE history_state = 'expired' \
        AND heartbeat_at >= snapshot_at - ($2::bigint * interval '1 millisecond')) AS expired_lately, \
      (SELECT count(*) FROM bounded_workers WHERE history_state = 'expired') AS expired_told \
    FROM snapshot";

const EXPIRED_MS: i64 = 10 * ACTIVE_MS;
const WINDOW_MS: i64 = 7 * 24 * 60 * ACTIVE_MS;
const EXPIRED_AT_MOST: i64 = 100;

/// The state of all groups, where it is from, and what is stuck.
pub struct Blocked {
    pub told: Vec<Value>,
    pub source: &'static str,
    pub stuck: Vec<Value>,
}

/// `loadBlockedProjectionState`. What the workers said lately of a group goes before what this process
/// last read.
pub async fn blocked(control: &Pool, groups: &Groups) -> Result<Blocked, Failed> {
    let snapshots = all(&mut control.session().await?, SNAPSHOTS, &[]).await?;
    let (told, source) = overlaid(&groups.held(), &snapshots, clock());
    let mut stuck = Vec::new();
    for group in &told {
        let subscriptions = group["subscriptions"].as_array().ok_or_else(unread)?;
        for one in subscriptions {
            let (streams, events) = (&one["blockedStreamCount"], &one["poisonEventCount"]);
            if triage::number(streams) > 0.0 || triage::number(events) > 0.0 {
                let key = one["checkpointKey"].as_str().ok_or_else(unread)?;
                let at = groups.stuck(key, EVENTS).await?;
                stuck.push(json!({
                    "projectionKey": key,
                    "blockedStreamCount": streams,
                    "poisonEventCount": events,
                    "blockedStreams": at.streams,
                    "poisonEvents": at.events,
                }));
            }
        }
    }
    Ok(Blocked {
        told,
        source,
        stuck,
    })
}

/// All of it.
pub async fn overview(control: &Pool, groups: &Groups) -> Result<Value, Failed> {
    let Blocked {
        told,
        source,
        stuck,
    } = blocked(control, groups).await?;
    let mut db = control.session().await?;
    let (workers, history) = workers(&mut db).await?;
    let runners = all(&mut db, RUNNERS, &[]).await?;
    let operations = operations::list(&mut db, &Shown::default(), 25).await?;
    let operation_summary = operations::summary(&mut db, &Shown::default()).await?;
    drop(db);
    let mut told = json!({
        "summary": summary(&told)?,
        "projectionGroups": told,
        "blockedProjections": stuck,
        "projectionStatusSource": source,
        "workers": workers,
        "workerHeartbeatHistory": history,
        "runners": runners,
        "operations": operations,
        "operationSummary": operation_summary,
    });
    triage::add(&mut told);
    Ok(told)
}

/// What a refresh tells.
pub fn refreshed(groups: &[Value]) -> Result<Value, Failed> {
    Ok(json!({
        "summary": summary(groups)?,
        "projectionGroups": groups,
        "projectionStatusSource": "live-refresh",
    }))
}

/// How far a projection is with one of its sources: the farthest of its subscriptions to it.
pub fn checkpoint(groups: &[Value], target: &str, projection: &str, source: &str) -> Option<i64> {
    let group = groups.iter().find(|group| {
        group["targetContextName"] == target && group["projectionName"] == projection
    })?;
    let subscriptions = group["subscriptions"].as_array()?.iter();
    subscriptions
        .filter(|one| one["sourceContextName"] == source)
        .filter_map(|one| whole(&one["lastGlobalPosition"]))
        .max()
}

/// `overlayProjectionGroupSnapshots`
fn overlaid(groups: &[Value], rows: &[Map<String, Value>], now: i64) -> (Vec<Value>, &'static str) {
    let mut said = HashMap::new();
    for (row, status) in rows
        .iter()
        .filter_map(|row| Some((row, record(&row["status"])?)))
    {
        let name = |key: &str| status.get(key).and_then(coerce::string);
        let key = (name("targetContextName"), name("projectionName"));
        said.insert(key, (row, status));
    }
    let mut fresh = 0;
    let told: Vec<Value> = groups
        .iter()
        .map(|group| {
            let name = |key: &str| coerce::string(&group[key]);
            let key = (name("targetContextName"), name("projectionName"));
            let Some((row, status)) = said.get(&key) else {
                return with(group.clone(), "runtime-memory", None);
            };
            let age = at(&row["updated_at"]).map(|updated| (now - updated).max(0));
            let is_fresh = age.is_some_and(|age| age <= FRESH_MS);
            let text = |name: &str| coerce::text(row.get(name)).unwrap_or_default();
            let freshness = if is_fresh {
                "fresh-snapshot"
            } else {
                "stale-snapshot"
            };
            let snapshot = json!({
                "projectionKey": text("projection_key"),
                "runnerName": text("runner_name"),
                "ownerId": text("owner_id"),
                "fencingToken": coerce::string(&row["fencing_token"]).filter(|_| !row["fencing_token"].is_null()),
                "updatedAt": row["updated_at"],
                "ageMs": age,
                "freshness": freshness,
            });
            if is_fresh {
                fresh += 1;
                let mut told = status.clone();
                told["snapshot"] = snapshot;
                told["projectionStatusSource"] = freshness.into();
                told
            } else {
                with(group.clone(), freshness, Some(snapshot))
            }
        })
        .collect();
    let source = if fresh == 0 {
        "runtime-memory"
    } else if fresh == told.len() {
        "worker-snapshot"
    } else {
        "mixed"
    };
    (told, source)
}

/// `withProjectionStatusSource`
fn with(mut group: Value, source: &str, snapshot: Option<Value>) -> Value {
    group["projectionStatusSource"] = source.into();
    if let Some(snapshot) = snapshot {
        group["snapshot"] = snapshot;
    }
    group
}

async fn workers(db: &mut Session) -> Result<(Vec<Value>, Value), Failed> {
    let params = [
        (&EXPIRED_MS as _, Type::INT8),
        (&WINDOW_MS as _, Type::INT8),
        (&EXPIRED_AT_MOST as _, Type::INT8),
    ];
    let row = all(db, WORKERS, &params).await?.pop().ok_or_else(unread)?;
    let now = at(&row["snapshot_at"]).ok_or_else(unread)?;
    let seen = row["workers"].as_array().ok_or_else(unread)?;
    let workers = seen.iter().map(|worker| {
        let age = at(&worker["heartbeat_at"]).map(|heartbeat| (now - heartbeat).max(0));
        let mut told = worker.clone();
        told["worker_state"] = state(age).into();
        told["heartbeat_age_ms"] = age.into();
        told
    });
    let count = |name: &str| whole(&row[name]).ok_or_else(unread);
    let (expired, told) = (count("expired")?, count("expired_told")?);
    let history = json!({
        "activeOrStaleCount": count("active_or_stale")?,
        "expiredTotalCount": expired,
        "expiredWithinDiagnosticWindowCount": count("expired_lately")?,
        "expiredReturnedCount": told,
        "expiredTruncated": told < expired,
        "expiredDiagnosticLimit": EXPIRED_AT_MOST,
        "diagnosticWindowMs": WINDOW_MS,
    });
    Ok((workers.collect(), history))
}

/// `summarizeProjectionReplayStatuses`
pub fn summary(groups: &[Value]) -> Result<Value, Failed> {
    let everything: Vec<&Value> = groups.iter().collect();
    let mut names: Vec<&str> = Vec::new();
    for group in groups {
        let name = group["targetContextName"].as_str().ok_or_else(unread)?;
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names.sort_by(|left, right| order::compare(left, right));
    let contexts = names.iter().map(|name| {
        let of: Vec<&Value> = groups
            .iter()
            .filter(|group| group["targetContextName"] == *name)
            .collect();
        let mut told = Map::from_iter([("contextName".to_owned(), Value::from(*name))]);
        told.extend(counted(&of)?);
        Ok(Value::Object(told))
    });
    let is_degraded = groups.iter().any(|group| {
        group["requiredDuringBootstrap"] == true
            && (group["caughtUp"] != true
                || group["revisionStale"] == true
                || group["state"] == "error")
    });
    let status = if is_degraded { "degraded" } else { "ok" };
    let mut told = Map::from_iter([("status".to_owned(), Value::from(status))]);
    told.extend(counted(&everything)?);
    told.insert(
        "contexts".to_owned(),
        contexts.collect::<Result<Vec<_>, Failed>>()?.into(),
    );
    Ok(told.into())
}

fn counted(groups: &[&Value]) -> Result<Map<String, Value>, Failed> {
    let having = |name: &str, value: Value| {
        let having = groups.iter().filter(|group| group[name] == value);
        having.count()
    };
    let caught_up = having("caughtUp", true.into());
    let mut outstanding = 0_i128;
    for group in groups {
        let count = group["outstandingEventCount"].as_str();
        let count: i128 = count
            .and_then(|count| count.parse().ok())
            .ok_or_else(unread)?;
        outstanding += count;
    }
    let told = json!({
        "totalGroups": groups.len(),
        "requiredGroups": having("requiredDuringBootstrap", true.into()),
        "initializedGroups": having("initialized", true.into()),
        "caughtUpGroups": caught_up,
        "behindGroups": groups.len() - caught_up,
        "staleGroups": having("revisionStale", true.into()),
        "runningGroups": having("state", "running".into()),
        "errorGroups": having("state", "error".into()),
        "outstandingEventCount": outstanding.to_string(),
    });
    match told {
        Value::Object(told) => Ok(told),
        _ => Err(unread()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn group(context: &str, name: &str) -> Value {
        json!({
            "targetContextName": context,
            "projectionName": name,
            "requiredDuringBootstrap": true,
            "initialized": true,
            "caughtUp": true,
            "revisionStale": false,
            "state": "caught-up",
            "outstandingEventCount": "3",
            "subscriptions": [
                { "sourceContextName": "a", "lastGlobalPosition": "9" },
                { "sourceContextName": "a", "lastGlobalPosition": "10" },
                { "sourceContextName": "b", "lastGlobalPosition": "70" },
            ],
        })
    }

    fn said(context: &str, name: &str, updated: &str) -> Map<String, Value> {
        let row = json!({
            "projection_key": format!("{context}.{name}"),
            "runner_name": "r",
            "owner_id": "o",
            "fencing_token": null,
            "status": { "targetContextName": context, "projectionName": name, "state": "running" },
            "updated_at": updated,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn a_worker_is_believed_for_two_minutes() {
        let groups = [group("a", "one"), group("a", "two"), group("b", "one")];
        let now = at(&"2026-01-01T00:02:00.000Z".into()).unwrap();
        let rows = [
            said("a", "one", "2026-01-01T00:00:00.000Z"),
            said("a", "two", "2025-12-31T23:59:59.999Z"),
            said("c", "one", "2026-01-01T00:00:00.000Z"),
        ];
        let (told, source) = overlaid(&groups, &rows, now);
        assert_eq!(source, "mixed");
        assert_eq!(told.len(), 3);
        assert_eq!(told[0]["state"], "running");
        assert_eq!(told[0]["snapshot"]["ageMs"], 120_000);
        assert_eq!(told[0]["snapshot"]["fencingToken"], Value::Null);
        assert_eq!(told[1]["state"], "caught-up");
        assert_eq!(told[1]["projectionStatusSource"], "stale-snapshot");
        assert_eq!(told[1]["snapshot"]["freshness"], "stale-snapshot");
        assert_eq!(told[2]["projectionStatusSource"], "runtime-memory");
        assert_eq!(overlaid(&groups, &[], now).1, "runtime-memory");
        assert_eq!(overlaid(&groups[..1], &rows, now).1, "worker-snapshot");
    }

    #[test]
    fn a_required_group_that_is_behind_degrades_the_whole() {
        let mut groups = [group("b", "one"), group("a", "one"), group("b", "two")];
        let told = summary(&groups).unwrap();
        assert_eq!(told["status"], "ok");
        assert_eq!(told["outstandingEventCount"], "9");
        assert_eq!(told["contexts"][0]["contextName"], "a");
        assert_eq!(told["contexts"][1]["totalGroups"], 2);
        groups[0]["caughtUp"] = false.into();
        assert_eq!(summary(&groups).unwrap()["status"], "degraded");
        groups[0]["requiredDuringBootstrap"] = false.into();
        assert_eq!(summary(&groups).unwrap()["status"], "ok");
        groups[1]["revisionStale"] = true.into();
        assert_eq!(summary(&groups).unwrap()["status"], "degraded");
    }

    #[test]
    fn the_farthest_subscription_to_a_source_counts_and_as_a_number() {
        let groups = [group("t", "p")];
        assert_eq!(checkpoint(&groups, "t", "p", "a"), Some(10));
        assert_eq!(checkpoint(&groups, "t", "p", "b"), Some(70));
        assert_eq!(checkpoint(&groups, "t", "p", "c"), None);
        assert_eq!(checkpoint(&groups, "t", "q", "a"), None);
    }
}
