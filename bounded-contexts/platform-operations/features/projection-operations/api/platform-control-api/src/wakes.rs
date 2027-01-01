//! The state of the wakes that start projections: `GET /wake-status` of
//! `projection-operations-routes.ts`. It tells counts, names, positions and times, and nothing of what
//! a wake is about.

use crate::operations::record;
use chase_sets_api_mounts::{Failed, coerce, rows};
use chase_sets_event_store::{DbError, Param, Session, Type, now};
use chase_sets_projection_runner::{
    postgres::row::node_row,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

/// What the registry of the TypeScript says of each source and projection. Its test writes it.
static REGISTRY: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("wake-registry.json")).expect("the registry is JSON")
});

const LEASE: &str = "projection-wake-relay:active";

const INTENTS: &str = "SELECT COUNT(*) FILTER (WHERE state = 'queued')::integer AS queued_count, \
      COUNT(*) FILTER (WHERE state = 'claimed')::integer AS claimed_count, \
      COUNT(*) FILTER (WHERE state = 'failed')::integer AS failed_count, \
      COUNT(*) FILTER (WHERE state = 'expired')::integer AS expired_count, \
      COUNT(*) FILTER (WHERE state = 'claimed' AND claimed_until <= now())::integer AS stale_claim_count, \
      MIN(created_at) FILTER (WHERE state = 'queued') AS oldest_queued_at, \
      MIN(claimed_until) FILTER (WHERE state = 'claimed') AS oldest_claimed_at \
    FROM platform_projection_wake_intents";

const BREAKDOWN: &str = "SELECT priority_lane, origin, state, source_context_name, target_context_name, \
      projection_name, checkpoint_key, COUNT(*)::integer AS intent_count, \
      MIN(created_at) AS oldest_created_at, MAX(attempt_count)::integer AS max_attempt_count \
    FROM platform_projection_wake_intents \
    GROUP BY priority_lane, origin, state, source_context_name, target_context_name, projection_name, checkpoint_key \
    ORDER BY priority_lane, origin, state, source_context_name, target_context_name, projection_name, checkpoint_key";

const READINESS: &str = "SELECT COUNT(*)::integer AS readiness_count, \
      COUNT(*) FILTER (WHERE expires_at <= now())::integer AS expired_readiness_count, \
      MAX(recorded_at) AS latest_ready_recorded_at \
    FROM platform_projection_checkpoint_readiness";

const WAITERS: &str = "SELECT COUNT(*) FILTER (WHERE satisfied_at IS NULL)::integer AS pending_waiter_count, \
      COUNT(*) FILTER (WHERE satisfied_at IS NULL AND expires_at <= now())::integer AS expired_pending_waiter_count, \
      COUNT(*) FILTER (WHERE satisfied_at IS NOT NULL)::integer AS satisfied_waiter_count, \
      MIN(created_at) FILTER (WHERE satisfied_at IS NULL) AS oldest_pending_waiter_at \
    FROM platform_projection_checkpoint_waiters";

const WAITER_ORIGINS: &str = "SELECT origin, COUNT(*)::integer AS waiter_count \
    FROM platform_projection_checkpoint_waiters WHERE satisfied_at IS NULL GROUP BY origin ORDER BY origin";

const RELAY_LEASE: &str = "SELECT owner_id, fencing_token, expires_at, acquired_at, renewed_at \
    FROM platform_control_leases WHERE lease_name = $1";

const CURSORS: &str = "SELECT source_context_name, last_fanout_position, last_required_cursor, owner_id, \
      fencing_token, metadata, updated_at \
    FROM platform_projection_wake_relay_cursors ORDER BY source_context_name";

/// The workers seen in the last ten minutes, and of the others the newest hundred of a week. A row is large,
/// so only what is read of it comes.
const WORKERS: &str = "WITH snapshot AS (SELECT statement_timestamp() AS snapshot_at), \
    known AS ( \
      SELECT heartbeat.worker_id, heartbeat.worker_kind, heartbeat.metadata, heartbeat.heartbeat_at, \
        snapshot.snapshot_at, \
        heartbeat.heartbeat_at >= snapshot.snapshot_at - interval '10 minutes' AS is_recent \
      FROM platform_worker_heartbeats AS heartbeat CROSS JOIN snapshot \
    ), \
    expired AS ( \
      SELECT * FROM known WHERE NOT is_recent AND heartbeat_at >= snapshot_at - interval '7 days' \
      ORDER BY heartbeat_at DESC, worker_id DESC LIMIT 100 \
    ) \
    SELECT worker_id, worker_kind, CASE WHEN jsonb_typeof(metadata) = 'object' \
        THEN jsonb_build_object('runnerGroups', metadata -> 'runnerGroups') ELSE metadata END AS metadata, \
      heartbeat_at, snapshot_at \
    FROM (SELECT * FROM known WHERE is_recent UNION ALL SELECT * FROM expired) AS worker \
    ORDER BY heartbeat_at DESC, worker_id DESC";

/// How long after its last sign a worker counts as active, and as stale.
pub const ACTIVE_MS: i64 = 60_000;
const STALE_MS: i64 = 600_000;

pub type Named = Map<String, Value>;

/// All of it, read one statement at a time.
pub async fn status(db: &mut Session, is_emitting: bool) -> Result<Value, Failed> {
    let store = store(db).await?;
    let generated = now();
    let relay = relay(db).await?;
    let schedulers = schedulers(db).await?;
    let mut status = json!({
        "generatedAt": generated,
        "wakeStore": store,
        "relay": relay,
        "schedulers": schedulers,
        "rollout": {
            "eventStoreWakeEmissionEnabledOnHost": is_emitting,
            "summary": REGISTRY["rollout"]["summary"],
            "sources": REGISTRY["rollout"]["sources"],
        },
        "migration": REGISTRY["migration"],
        "origins": REGISTRY["origins"],
    });
    let items = attention(&status);
    status["attentionItems"] = items.into();
    Ok(status)
}

pub async fn all(db: &mut Session, sql: &str, of: &[Param<'_>]) -> Result<Vec<Named>, Failed> {
    let rows = db.query(sql, of).await?;
    rows.iter()
        .map(|row| node_row(row).map_err(|_| rows::unread()))
        .collect()
}

async fn one(db: &mut Session, sql: &str) -> Result<Named, Failed> {
    let mut rows = all(db, sql, &[]).await?;
    Ok(rows.pop().ok_or(DbError::Column)?)
}

/// The milliseconds of a time as a row gives it. None where there is none.
pub fn at(value: &Value) -> Option<i64> {
    match time::parse(value.as_str()?) {
        Parsed::Ms(ms) => Some(ms),
        Parsed::NaN | Parsed::Unknown => None,
    }
}

pub fn clock() -> i64 {
    at(&now().into()).unwrap_or_default()
}

/// `toAgeMs`
fn age(since: &Value, now: i64) -> Value {
    at(since).map_or(Value::Null, |since| (now - since).max(0).into())
}

/// How many wakes wait, are taken or came to nothing.
pub async fn intents(db: &mut Session) -> Result<Named, Failed> {
    one(db, INTENTS).await
}

async fn store(db: &mut Session) -> Result<Value, Failed> {
    let now = clock();
    let intents = intents(db).await?;
    let breakdown = all(db, BREAKDOWN, &[]).await?;
    let readiness = one(db, READINESS).await?;
    let waiters = one(db, WAITERS).await?;
    let origins = all(db, WAITER_ORIGINS, &[]).await?;
    let lines = breakdown.iter().map(|row| {
        json!({
            "priorityLane": row["priority_lane"],
            "origin": row["origin"],
            "state": row["state"],
            "sourceContextName": row["source_context_name"],
            "targetContextName": row["target_context_name"],
            "projectionName": row["projection_name"],
            "checkpointKey": row["checkpoint_key"],
            "intentCount": row["intent_count"],
            "oldestCreatedAt": row["oldest_created_at"],
            "oldestAgeMs": age(&row["oldest_created_at"], now),
            "maxAttemptCount": row["max_attempt_count"],
        })
    });
    let origins = origins
        .iter()
        .map(|row| json!({ "origin": row["origin"], "waiterCount": row["waiter_count"] }));
    Ok(json!({
        "available": true,
        "intentSummary": {
            "queuedCount": intents["queued_count"],
            "claimedCount": intents["claimed_count"],
            "failedCount": intents["failed_count"],
            "expiredCount": intents["expired_count"],
            "staleClaimCount": intents["stale_claim_count"],
            "oldestQueuedAt": intents["oldest_queued_at"],
            "oldestQueuedAgeMs": age(&intents["oldest_queued_at"], now),
            "oldestClaimedAt": intents["oldest_claimed_at"],
        },
        "intentBreakdown": lines.collect::<Vec<_>>(),
        "checkpointSignals": {
            "readinessCount": readiness["readiness_count"],
            "expiredReadinessCount": readiness["expired_readiness_count"],
            "latestReadyRecordedAt": readiness["latest_ready_recorded_at"],
            "latestReadyAgeMs": age(&readiness["latest_ready_recorded_at"], now),
            "pendingWaiterCount": waiters["pending_waiter_count"],
            "expiredPendingWaiterCount": waiters["expired_pending_waiter_count"],
            "satisfiedWaiterCount": waiters["satisfied_waiter_count"],
            "oldestPendingWaiterAt": waiters["oldest_pending_waiter_at"],
            "oldestPendingWaiterAgeMs": age(&waiters["oldest_pending_waiter_at"], now),
            "pendingWaiterOrigins": origins.collect::<Vec<_>>(),
        },
    }))
}

async fn relay(db: &mut Session) -> Result<Value, Failed> {
    let now = clock();
    let leases = all(db, RELAY_LEASE, &[(&LEASE, Type::TEXT)]).await?;
    let cursors = all(db, CURSORS, &[]).await?;
    let lease = leases.first().map(|row| {
        let is_active = at(&row["expires_at"]).is_some_and(|expires| expires > now);
        json!({
            "ownerId": row["owner_id"],
            "fencingToken": row["fencing_token"],
            "acquiredAt": row["acquired_at"],
            "renewedAt": row["renewed_at"],
            "expiresAt": row["expires_at"],
            "state": if is_active { "active" } else { "expired" },
        })
    });
    let cursors = cursors.iter().map(|row| {
        let metadata = record(&row["metadata"]);
        let said = |key: &str| structural(metadata.as_ref().and_then(|of| of.get(key)));
        json!({
            "sourceContextName": row["source_context_name"],
            "lastFanOutPosition": row["last_fanout_position"],
            "lastRequiredCursor": row["last_required_cursor"],
            "ownerId": row["owner_id"],
            "fencingToken": row["fencing_token"],
            "updatedAt": row["updated_at"],
            "updatedAgeMs": age(&row["updated_at"], now),
            "interestIndexVersion": said("projectionInterestIndexVersion"),
            "lastAdvanceReason": said("reason"),
            "lastStreamCategory": said("streamCategory"),
        })
    });
    Ok(json!({
        "available": true,
        "activeLeaseName": LEASE,
        "lease": lease,
        "cursors": cursors.collect::<Vec<_>>(),
    }))
}

/// `readStructuralMetadataString`: a text or a number, and nothing else a cursor may hold.
fn structural(value: Option<&Value>) -> Value {
    let said = value.filter(|value| value.is_string() || value.is_number());
    said.and_then(coerce::string).into()
}

/// The workers that take wakes.
async fn schedulers(db: &mut Session) -> Result<Value, Failed> {
    let rows = all(db, WORKERS, &[]).await?;
    let workers: Vec<Value> = rows.iter().filter_map(scheduler).collect();
    let active = workers
        .iter()
        .filter(|worker| worker["workerState"] == "active");
    Ok(json!({
        "available": true,
        "wakeCapableWorkerCount": workers.len(),
        "activeWakeCapableWorkerCount": active.count(),
        "workers": workers,
    }))
}

fn scheduler(row: &Named) -> Option<Value> {
    let metadata = record(&row["metadata"])?;
    let wakes = record(record(metadata.get("runnerGroups")?)?.get("wakes")?)?;
    let count = |name: &str| wakes.get(name).filter(|value| value.is_number()).cloned();
    let seen = at(&row["snapshot_at"]).zip(at(&row["heartbeat_at"]));
    let age = seen.map(|(now, heartbeat)| (now - heartbeat).max(0));
    Some(json!({
        "workerId": row["worker_id"],
        "workerKind": row["worker_kind"],
        "workerState": state(age),
        "heartbeatAt": row["heartbeat_at"],
        "heartbeatAgeMs": age,
        "wakeRunnerCount": count("runnerCount"),
        "wakeMaxConcurrentRunners": count("maxConcurrentRunners"),
    }))
}

/// `classifyWorkerHeartbeats`
pub fn state(age: Option<i64>) -> &'static str {
    match age {
        None => "unknown",
        Some(..=ACTIVE_MS) => "active",
        Some(..=STALE_MS) => "stale",
        Some(_) => "expired",
    }
}

/// `buildWakeAttentionItems`: what an operator should look at.
fn attention(status: &Value) -> Vec<Value> {
    let intents = &status["wakeStore"]["intentSummary"];
    let waiters = &status["wakeStore"]["checkpointSignals"]["expiredPendingWaiterCount"];
    let counted = [
        (
            &intents["failedCount"],
            "wake-failed-intents",
            "Failed wake intents",
            "Wake intents are retrying after run failures; the scheduler backs off until TTL expiry.",
            "warning",
        ),
        (
            &intents["staleClaimCount"],
            "wake-stale-claims",
            "Stale wake claims",
            "Claimed wake intents outlived their claim TTL; the owning runner likely stopped mid-run.",
            "warning",
        ),
        (
            &intents["expiredCount"],
            "wake-expired-intents",
            "Expired wake intents",
            "Wake intents aged out unconsumed. Polling still drains projections; check scheduler and lanes.",
            "accent",
        ),
        (
            waiters,
            "wake-expired-waiters",
            "Expired checkpoint waiters",
            "Readiness waiters timed out before their checkpoint advanced; those reads fell back to bounded polls.",
            "accent",
        ),
    ];
    let counted = counted
        .into_iter()
        .filter(|(count, ..)| count.as_i64() > Some(0));
    let mut items: Vec<Value> = counted
        .map(|(count, id, label, detail, tone)| {
            json!({
                "id": id,
                "label": label,
                "detail": detail,
                "tone": tone,
                "count": count,
                "targetTab": "wake",
            })
        })
        .collect();
    let lease = &status["relay"]["lease"];
    let fans_out = &status["rollout"]["summary"]["enabledRelayFanOutContextCount"];
    let told = if lease["state"] == "expired" {
        Some((
            "wake-relay-lease-expired",
            "Relay lease expired",
            "No live relay owner holds the active lease; standby workers should take over within their retry interval.",
            "warning",
        ))
    } else if lease.is_null() && fans_out.as_i64() > Some(0) {
        Some((
            "wake-relay-lease-missing",
            "No active relay lease",
            "Registry sources enable relay fan-out but no relay lease exists. Expected where the relay is disabled by environment switch; otherwise check worker logs.",
            "accent",
        ))
    } else {
        None
    };
    items.extend(told.map(|(id, label, detail, tone)| {
        json!({ "id": id, "label": label, "detail": detail, "tone": tone, "targetTab": "wake" })
    }));
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(value: Value) -> Named {
        value.as_object().unwrap().clone()
    }

    fn status(failed: i64, expired: i64, lease: Value, fans_out: i64) -> Value {
        json!({
            "wakeStore": {
                "intentSummary": { "failedCount": failed, "staleClaimCount": 0, "expiredCount": expired },
                "checkpointSignals": { "expiredPendingWaiterCount": 0 },
            },
            "relay": { "lease": lease },
            "rollout": { "summary": { "enabledRelayFanOutContextCount": fans_out } },
        })
    }

    #[test]
    fn only_what_needs_somebody_is_pointed_out() {
        let ids = |status: Value| -> Vec<String> {
            let items = attention(&status);
            items
                .iter()
                .map(|item| item["id"].as_str().unwrap().to_owned())
                .collect()
        };
        let (live, gone) = (json!({ "state": "active" }), json!({ "state": "expired" }));
        assert!(ids(status(0, 0, live, 3)).is_empty());
        assert!(ids(status(0, 0, Value::Null, 0)).is_empty());
        assert_eq!(
            ids(status(0, 0, Value::Null, 1)),
            ["wake-relay-lease-missing"]
        );
        assert_eq!(
            ids(status(2, 1, gone, 0)),
            [
                "wake-failed-intents",
                "wake-expired-intents",
                "wake-relay-lease-expired"
            ]
        );
    }

    #[test]
    fn a_worker_counts_by_the_age_of_its_last_sign() {
        for (age, said) in [
            (None, "unknown"),
            (Some(0), "active"),
            (Some(60_000), "active"),
            (Some(60_001), "stale"),
            (Some(600_000), "stale"),
            (Some(600_001), "expired"),
        ] {
            assert_eq!(state(age), said, "{age:?}");
        }
    }

    #[test]
    fn a_worker_without_a_wake_group_is_left_out() {
        let worker = |metadata: Value| {
            scheduler(&row(json!({
                "worker_id": "one",
                "worker_kind": "worker",
                "metadata": metadata,
                "heartbeat_at": "2026-01-02T03:04:05.000Z",
                "snapshot_at": "2026-01-02T03:04:07.500Z",
            })))
        };
        for none in [
            json!(null),
            json!({}),
            json!({ "runnerGroups": null }),
            json!({ "runnerGroups": [] }),
            json!({ "runnerGroups": { "wakes": 3 } }),
        ] {
            assert_eq!(worker(none.clone()), None, "{none}");
        }
        let told = worker(json!({ "runnerGroups": { "wakes": { "runnerCount": 4 } } })).unwrap();
        assert_eq!(told["heartbeatAgeMs"], 2_500);
        assert_eq!(told["wakeRunnerCount"], 4);
        assert_eq!(told["wakeMaxConcurrentRunners"], Value::Null);
    }

    #[test]
    fn a_cursor_tells_texts_and_numbers_only() {
        for (value, said) in [
            (json!("v3"), json!("v3")),
            (json!(3), json!("3")),
            (json!(true), Value::Null),
            (json!({ "a": 1 }), Value::Null),
            (Value::Null, Value::Null),
        ] {
            assert_eq!(structural(Some(&value)), said, "{value}");
        }
        assert_eq!(structural(None), Value::Null);
    }
}
