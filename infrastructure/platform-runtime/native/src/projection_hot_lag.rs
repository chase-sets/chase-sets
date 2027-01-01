use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const POOL_COUNTERS: [&str; 6] = [
    "totalClients",
    "activeClients",
    "idleClients",
    "waitingClients",
    "waitingPoolCount",
    "saturatedPoolCount",
];

#[derive(Clone, Copy)]
pub enum WakeTimestampSource {
    /// The live worker passes database dates as Date objects, not as ISO strings.
    LiveWorker,
    /// A captured status snapshot already represents dates as ISO strings.
    SerializedSnapshot,
}

/// Compute the incumbent worker's hot-lag evidence. The host supplies the observation clock.
pub fn attribute_projection_hot_lag(
    checked_at: &str,
    worker: &Value,
    projection_status: &Value,
    wake_outcomes: &[Value],
    timestamp_source: WakeTimestampSource,
) -> Value {
    let pool = &worker["databasePoolPressure"];
    let availability = pool_availability(pool);
    let pressure = POOL_COUNTERS[3..].iter().any(|key| positive(&pool[*key]))
        || array(&pool["pools"]).iter().any(|entry| {
            [&entry["waiting"], &entry["saturated"]]
                .into_iter()
                .any(|flag| flag.as_bool() == Some(true))
        });

    let loops = array(&worker["loops"]);
    let mut wakes = None;
    let mut groups = Vec::new();
    for entry in loops {
        let Some(name) = entry["name"].as_str() else {
            continue;
        };
        match name {
            "wakes" => wakes = Some(entry),
            "jobs" | "inventory-jobs" | "outbound-jobs" | "dispatch" | "scheduled" => {
                // As in Object.fromEntries, the last value wins but retains its first position.
                let saturated = loop_saturated(entry);
                if let Some((_, previous)) = groups.iter_mut().find(|(key, _)| *key == name) {
                    *previous = saturated;
                } else {
                    groups.push((name, saturated));
                }
            }
            _ => {}
        }
    }
    let saturated: Vec<_> = groups
        .iter()
        .filter(|(_, full)| *full)
        .map(|(name, _)| *name)
        .collect();
    let workers = array(&worker["workers"]);
    let states: Vec<_> = workers
        .iter()
        .filter_map(|entry| text(&entry["workerState"], &entry["worker_state"]))
        .collect();
    let active_count =
        (!states.is_empty()).then(|| states.iter().filter(|&&state| state == "active").count());
    let stale_count = (!states.is_empty()).then(|| {
        states
            .iter()
            .filter(|&&state| matches!(state, "stale" | "expired"))
            .count()
    });

    let controls = &worker["projectionWakeControls"];
    let hot_runners = number(&controls["laneRunnerCounts"]["hot"]);
    let mut queued = 0.0;
    let mut failed = 0.0;
    let mut api_wait = 0.0;
    let mut max_age = None;
    let mut oldest_time = None;
    for entry in array(&worker["projectionWakeIntentBreakdown"]) {
        if entry["priorityLane"].as_str() != Some("hot") {
            continue;
        }
        let count = entry["intentCount"].as_f64().unwrap_or_default();
        match entry["state"].as_str() {
            Some("queued") => {
                queued += count;
                if entry["origin"].as_str() == Some("api-wait") {
                    api_wait += count;
                }
                if let Some(age) = entry["oldestAgeMs"].as_f64() {
                    max_age = Some(max_age.map_or(age, |old: f64| old.max(age)));
                }
                if matches!(timestamp_source, WakeTimestampSource::SerializedSnapshot)
                    && let Some(time) = entry["oldestCreatedAt"].as_str().and_then(iso_millis)
                {
                    oldest_time = Some(oldest_time.map_or(time, |old: i128| old.min(time)));
                }
            }
            Some("failed") => failed += count,
            _ => {}
        }
    }
    let age = max_age.or_else(|| Some((iso_millis(checked_at)? - oldest_time?).max(0) as f64));

    let mut repair = [0; 3];
    for source in [worker, projection_status] {
        count_repairs(source, 1, &mut repair);
    }
    let needs_repair = repair.iter().any(|count| *count > 0);
    let contention_count: f64 = wake_outcomes
        .iter()
        .filter(|entry| {
            matches!(
                text(&entry["outcome"], &entry["reason"]),
                Some("deferred" | "projection-group-lease-busy")
            )
        })
        .map(|entry| entry["count"].as_f64().unwrap_or(1.0))
        .sum::<f64>()
        + array(&worker["runners"])
            .iter()
            .filter(|entry| {
                text(&entry["last_error"], &entry["lastError"])
                    .is_some_and(|message| message.contains("projection-group-lease-busy"))
            })
            .count() as f64;
    let contended = contention_count > 0.0;

    let group_names = saturated.join(", ");
    let (cause, confidence, status, reasons) = if active_count == Some(0) {
        (
            Cause::Worker,
            "high",
            "attributed",
            vec!["No active worker heartbeat was present in the captured status.".into()],
        )
    } else if pressure {
        let mut reasons =
            vec!["Database pool counters show waiting clients or saturated pools.".into()];
        if !saturated.is_empty() {
            reasons.push(format!(
                "Background runner groups were saturated: {group_names}."
            ));
        }
        (Cause::Pool, "high", "attributed", reasons)
    } else if needs_repair {
        (
            Cause::Repair,
            "high",
            "attributed",
            vec![
                "Projection status includes blocked streams, poison events, or degraded runners."
                    .into(),
            ],
        )
    } else if contended {
        (
            Cause::Lease,
            "medium",
            "attributed",
            vec!["Wake outcomes or runner errors show projection-group lease contention.".into()],
        )
    } else if queued > 0.0 {
        let reserved = wakes.and_then(|entry| entry["reservedRunnerSlots"].as_f64());
        let occupied = wakes.and_then(|entry| entry["activeReservedSlotCount"].as_f64());
        if reserved == Some(0.0) || hot_runners.as_f64().unwrap_or_default() == 0.0 {
            (Cause::Queue, "high", "attributed", vec!["Hot wake intents are queued while hot-lane capacity is disabled or unreserved.".into()])
        } else if occupied
            .zip(reserved)
            .is_some_and(|(active, slots)| active >= slots)
        {
            (
                Cause::Queue,
                "medium",
                "attributed",
                vec!["Hot wake intents are queued while the reserved hot slot is occupied.".into()],
            )
        } else if !saturated.is_empty() {
            (
                Cause::Background,
                "low",
                "attributed",
                vec![format!(
                    "Hot wake intents are queued while background groups are saturated: {group_names}."
                )],
            )
        } else {
            let mut reasons = Vec::new();
            if availability["status"].as_str() != Some("available") {
                let state = availability["status"].as_str().unwrap_or_default();
                let reason = availability["unavailableReason"]
                    .as_str()
                    .unwrap_or("counter availability unknown");
                reasons.push(format!(
                    "Database pool pressure counters were {state}: {reason}."
                ));
            }
            reasons.push("Hot wake intents are queued, but the live status did not include enough pressure or contention detail.".into());
            (Cause::Queue, "low", "attributed", reasons)
        }
    } else if !saturated.is_empty() {
        (
            Cause::Background,
            "low",
            "needs-more-evidence",
            vec![format!(
                "Background groups are saturated ({group_names}), but no hot queue was observed."
            )],
        )
    } else {
        (Cause::None, "medium", "not-observed", vec!["No queued hot intents, DB pressure, projection repair, or lease-contention signal was present.".into()])
    };

    let (primary_cause, next_actions) = cause.wire();
    let summary = &worker["projectionWakeIntents"];
    let capacity = &worker["capacity"];
    let mut database_pool = json!({
        "databasePoolMax": number(&pool["databasePoolMax"]),
        "poolCount": number(&pool["poolCount"]),
        "counterAvailability": availability,
        "hasPressure": pressure,
    });
    for key in POOL_COUNTERS {
        database_pool[key] = number(&pool[key]);
    }

    json!({
        "schemaVersion": "projection-hot-lag-evidence/v1",
        "checkedAt": checked_at,
        "attribution": { "primaryCause": primary_cause, "confidence": confidence, "status": status, "reasons": reasons },
        "signals": {
            "databasePool": database_pool,
            "hotLane": {
                "schedulerEnabled": controls["schedulerEnabled"].as_bool(),
                "hotLaneRunnerCount": hot_runners,
                "hotLaneReservedRunnerSlots": number(&controls["hotLaneReservedRunnerSlots"]),
                "hotLaneRunnerCountFromControls": hot_runners.as_f64().unwrap_or_default(),
                "totalQueuedCount": number(&summary["queuedCount"]),
                "totalFailedCount": number(&summary["failedCount"]),
                "hotQueuedIntentCount": queued, "hotApiWaitQueuedIntentCount": api_wait,
                "hotIntentFailedCount": failed, "oldestHotQueuedAgeMs": age,
                "wakesLoop": wakes.map(|entry| json!({
                    "name": "wakes",
                    "activeRunnerCount": number(&entry["activeRunnerCount"]),
                    "maxConcurrentRunners": number(&entry["maxConcurrentRunners"]),
                    "activeReservedSlotCount": number(&entry["activeReservedSlotCount"]),
                    "reservedRunnerSlots": number(&entry["reservedRunnerSlots"]),
                    "leaseMissCount": number(&entry["leaseMissCount"]),
                    "saturated": loop_saturated(entry),
                })),
            },
            "projectionGroupLeaseContention": { "contentionEventCount": contention_count, "hotIntentFailedCount": failed, "hasContention": contended },
            "projectionRepair": { "blockedStreamSignalCount": repair[0], "poisonEventSignalCount": repair[1], "degradedRunnerSignalCount": repair[2], "hasRepairSignals": needs_repair },
            "backgroundPressure": {
                "saturatedGroups": saturated, "saturatedGroupCount": saturated.len(),
                "configuredRunnerConcurrency": number(&capacity["configuredRunnerConcurrency"]),
                "databasePoolMax": number(&capacity["databasePoolMax"]),
                "overPoolCapacity": capacity["overPoolCapacity"].as_bool() == Some(true),
            },
            "workerHeartbeats": { "workerCount": workers.len(), "activeWorkerCount": active_count, "staleOrExpiredWorkerCount": stale_count },
        },
        "nextActions": next_actions,
    })
}

fn number(value: &Value) -> Value {
    if value.is_number() {
        value.clone()
    } else {
        Value::Null
    }
}

fn positive(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number > 0.0)
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn text<'a>(preferred: &'a Value, fallback: &'a Value) -> Option<&'a str> {
    preferred.as_str().or_else(|| fallback.as_str())
}

fn iso_millis(value: &str) -> Option<i128> {
    Some(
        OffsetDateTime::parse(value, &Rfc3339)
            .ok()?
            .unix_timestamp_nanos()
            .div_euclid(1_000_000),
    )
}

fn loop_saturated(entry: &Value) -> bool {
    entry["activeRunnerCount"]
        .as_f64()
        .zip(entry["maxConcurrentRunners"].as_f64())
        .is_some_and(|(active, capacity)| capacity > 0.0 && active >= capacity)
}

fn count_repairs(value: &Value, depth: u8, counts: &mut [u64; 3]) {
    if depth > 8 {
        return;
    }
    match value {
        Value::Array(entries) => entries
            .iter()
            .for_each(|entry| count_repairs(entry, depth + 1, counts)),
        Value::Object(entries) => {
            counts[0] += u64::from(
                positive(&value["blockedStreamCount"]) || positive(&value["blocked_stream_count"]),
            );
            counts[1] += u64::from(
                positive(&value["poisonEventCount"]) || positive(&value["poison_event_count"]),
            );
            counts[2] += u64::from(value["state"].as_str() == Some("degraded"));
            entries
                .values()
                .for_each(|entry| count_repairs(entry, depth + 1, counts));
        }
        _ => {}
    }
}

fn pool_availability(pool: &Value) -> Value {
    let explicit = &pool["counterAvailability"];
    if let Some(state) = explicit["status"]
        .as_str()
        .filter(|state| !state.is_empty())
    {
        let counters: Vec<_> = array(&explicit["unavailableCounters"])
            .iter()
            .filter_map(Value::as_str)
            .collect();
        return json!({ "status": state, "unavailableCounters": counters, "unavailableReason": explicit["unavailableReason"].as_str() });
    }
    let missing: Vec<_> = POOL_COUNTERS
        .into_iter()
        .filter(|key| !pool[*key].is_number())
        .collect();
    let status = if missing.is_empty() {
        "available"
    } else if missing.len() == POOL_COUNTERS.len() {
        "unavailable"
    } else {
        "partial"
    };
    json!({
        "status": status, "unavailableCounters": missing,
        "unavailableReason": (!missing.is_empty()).then_some("database-pool-counters-missing-from-worker-status"),
    })
}

enum Cause {
    Worker,
    Pool,
    Repair,
    Lease,
    Queue,
    Background,
    None,
}

impl Cause {
    fn wire(self) -> (&'static str, [&'static str; 2]) {
        match self {
            Self::Worker => (
                "worker-absent-or-stale",
                [
                    "Restore or restart platform-worker before tuning route freshness or projection code.",
                    "Re-check this endpoint after a fresh worker heartbeat is visible.",
                ],
            ),
            Self::Pool => (
                "database-pool-pressure",
                [
                    "Reduce projection/job/dispatch concurrency or increase the database pool only with tier headroom evidence.",
                    "Keep hot-lane reservations enabled; the current symptom is pool pressure, not missing hot scheduling.",
                ],
            ),
            Self::Repair => (
                "projection-repair-needed",
                [
                    "Use Projection Operations to retry blocked streams or rebuild the affected projection group.",
                    "Do not tune background worker concurrency until blocked/poison projection health is cleared.",
                ],
            ),
            Self::Lease => (
                "projection-group-lease-contention",
                [
                    "Check whether replay/backfill/representative refresh is holding the same projection-group lease.",
                    "Pause or throttle the background owner, then confirm hot wake retries drain.",
                ],
            ),
            Self::Queue => (
                "hot-lane-queueing",
                [
                    "Confirm WORKER_WAKE_HOT_LANE_RUNNER_COUNT and hotLaneReservedRunnerSlots are nonzero.",
                    "If the reserved slot is occupied continuously, raise wake capacity only within the worker DB pool budget.",
                ],
            ),
            Self::Background => (
                "background-work-pressure",
                [
                    "Throttle background job lanes first; if DB pressure appears, treat the incident as pool pressure.",
                    "Re-check this endpoint while the hot queue is present for a more decisive attribution.",
                ],
            ),
            Self::None => (
                "no-hot-lag-evidence",
                [
                    "Check this endpoint during the lag window; the incident may already be resolved.",
                    "Use route freshness audit evidence to confirm the customer-visible timeout still exists.",
                ],
            ),
        }
    }
}
