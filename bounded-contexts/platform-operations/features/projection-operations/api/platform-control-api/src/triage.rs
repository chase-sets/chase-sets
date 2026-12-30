//! What an operator should look at first: `deriveProjectionTriage` of `read-model/contracts.ts`.

use crate::order;
use chase_sets_api_mounts::coerce;
use serde_json::{Value, json};

/// The kinds of what can be repaired, the most telling first.
const KINDS: [&str; 5] = [
    "operation",
    "projection-group",
    "poison-event",
    "blocked-stream",
    "worker",
];

/// Adds what it makes of the state of all projections to it.
pub fn add(told: &mut Value) {
    let attention = attention(told);
    let queue = queue(told);
    let (active, stale) = (
        workers(told, "active").count(),
        workers(told, "stale").count(),
    );
    told["attentionItems"] = attention.into();
    told["repairQueue"] = queue.into();
    told["activeWorkerCount"] = active.into();
    told["staleWorkerCount"] = stale.into();
}

/// `readNumber`
pub fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

/// `readString`, which says "0" of nothing.
fn text(value: &Value) -> String {
    if value.is_null() {
        return "0".to_owned();
    }
    coerce::string(value).unwrap_or_default()
}

fn list<'a>(of: &'a Value, name: &str) -> impl Iterator<Item = &'a Value> {
    of[name].as_array().into_iter().flatten()
}

fn workers<'a>(told: &'a Value, state: &str) -> impl Iterator<Item = &'a Value> {
    list(told, "workers").filter(move |worker| worker["worker_state"] == state)
}

fn is_degraded(group: &Value) -> bool {
    group["state"] == "degraded" || group["state"] == "error"
}

/// `stateSeverity`
fn severity(state: &str) -> u8 {
    match state {
        "failed" | "error" => 0,
        "degraded" | "blocked" | "cancel_requested" => 1,
        "behind" | "stale" | "expired" | "queued" => 2,
        "running" => 3,
        "caught-up" | "succeeded" | "active" | "ok" => 4,
        _ => 5,
    }
}

/// What can be repaired, and of whom. What a thing has not is left out.
fn item(
    kind: &str,
    id: String,
    label: String,
    detail: String,
    state: String,
    tone: &str,
    more: &[(&str, Option<&str>)],
) -> Value {
    let mut item = json!({
        "kind": kind,
        "targetId": id,
        "label": label,
        "detail": detail,
        "state": state,
        "tone": tone,
    });
    for (name, value) in more {
        if let Some(value) = value {
            item[*name] = (*value).into();
        }
    }
    item
}

/// `buildProjectionRepairQueue`
fn queue(told: &Value) -> Vec<Value> {
    let mut items = Vec::new();
    for operation in list(told, "operations") {
        let state = text(&operation["state"]);
        if state != "failed" && state != "cancel_requested" {
            continue;
        }
        let of = |name: &str| operation[name].as_str();
        let parts = [
            of("contextName"),
            of("projectionName"),
            of("projectionKey"),
            of("streamId"),
        ];
        let named: Vec<&str> = parts
            .iter()
            .flatten()
            .copied()
            .filter(|part| !part.is_empty())
            .collect();
        let tone = if state == "failed" {
            "danger"
        } else {
            "warning"
        };
        items.push(item(
            "operation",
            text(&operation["operationId"]),
            text(&operation["operationKind"]),
            named.join(" / "),
            state,
            tone,
            &[
                ("contextName", parts[0]),
                ("projectionName", parts[1]),
                ("projectionKey", parts[2]),
                ("streamId", parts[3]),
            ],
        ));
    }
    for group in list(told, "projectionGroups") {
        let is_stale = group["revisionStale"] == true;
        if !is_degraded(group) && !is_stale {
            continue;
        }
        let (context, name) = (
            text(&group["targetContextName"]),
            text(&group["projectionName"]),
        );
        let count = |name: &str| text(&number_or_none(&group[name]));
        let detail = format!(
            "{context} projection group; poison events: {}; blocked streams: {}",
            count("poisonEventCount"),
            count("blockedStreamCount")
        );
        let state = if is_stale {
            "stale".to_owned()
        } else {
            text(&group["state"])
        };
        let tone = if group["state"] == "error" {
            "danger"
        } else {
            "warning"
        };
        items.push(item(
            "projection-group",
            format!("{context}:{name}"),
            name.clone(),
            detail,
            state,
            tone,
            &[
                ("contextName", Some(&context)),
                ("projectionName", Some(&name)),
            ],
        ));
    }
    for projection in list(told, "blockedProjections") {
        let key = text(&projection["projectionKey"]);
        let (context, name) = key.split_once('.').unwrap_or((&key, &key));
        for event in list(projection, "poisonEvents") {
            let stream = text(&event["streamId"]);
            items.push(item(
                "poison-event",
                format!("poison-event:{}", text(&event["eventId"])),
                text(&event["eventType"]),
                text(&event["errorMessage"]),
                text(&event["state"]),
                "danger",
                &[
                    ("contextName", Some(context)),
                    ("projectionName", Some(name)),
                    ("projectionKey", Some(&key)),
                    ("streamId", Some(&stream)),
                ],
            ));
        }
        for blocked in list(projection, "blockedStreams") {
            let stream = text(&blocked["streamId"]);
            items.push(item(
                "blocked-stream",
                format!("{key}:{stream}"),
                stream.clone(),
                key.clone(),
                text(&blocked["state"]),
                "warning",
                &[
                    ("contextName", Some(context)),
                    ("projectionName", Some(name)),
                    ("projectionKey", Some(&key)),
                    ("streamId", Some(&stream)),
                ],
            ));
        }
    }
    for worker in workers(told, "stale") {
        let id = coerce::text(worker.get("worker_id")).unwrap_or_default();
        items.push(item(
            "worker",
            id.clone(),
            id,
            coerce::text(worker.get("worker_kind")).unwrap_or_default(),
            "stale".to_owned(),
            "warning",
            &[],
        ));
    }
    items.sort_by(|left, right| {
        let place = |item: &Value| KINDS.iter().position(|kind| item["kind"] == *kind);
        let severity = |item: &Value| severity(item["state"].as_str().unwrap_or_default());
        place(left)
            .cmp(&place(right))
            .then(severity(left).cmp(&severity(right)))
            .then_with(|| {
                let label = |item: &Value| item["label"].as_str().unwrap_or_default().to_owned();
                order::compare(&label(left), &label(right))
            })
    });
    items
}

/// A number as it is, and nothing of what is none.
fn number_or_none(value: &Value) -> Value {
    if value.is_number() {
        value.clone()
    } else {
        Value::Null
    }
}

/// `buildAttentionItems`
fn attention(told: &Value) -> Vec<Value> {
    let operations = |state: &str| {
        let operations = list(told, "operations").filter(|operation| operation["state"] == state);
        operations.count()
    };
    let groups = |is: fn(&Value) -> bool| {
        list(told, "projectionGroups")
            .filter(|group| is(group))
            .count()
    };
    let failed = operations("failed");
    let cancelled = text(&told["operationSummary"]["cancelRequestedCount"]);
    let is_cancelled = operations("cancel_requested") > 0 || coerce::number_of(&cancelled) > 0.0;
    let degraded = groups(is_degraded);
    let blocked: usize = list(told, "blockedProjections")
        .map(|projection| list(projection, "blockedStreams").count())
        .sum();
    let poison: f64 = list(told, "projectionGroups")
        .map(|group| number(&group["poisonEventCount"]))
        .sum();
    let workers = workers(told, "stale").count();
    let stale = groups(|group| group["revisionStale"] == true);
    let some = |count: usize| (count > 0).then(|| Value::from(count));
    let counted = [
        (
            some(failed),
            "failed-operations",
            "Failed operations",
            "Projection work reached a terminal failure and needs inspection.",
            "danger",
            "operations",
        ),
        (
            is_cancelled.then(|| Value::from(cancelled)),
            "cancel-requested",
            "Cancel requested",
            "A worker has been asked to stop and should mark the operation cancelled at a safe boundary.",
            "warning",
            "operations",
        ),
        (
            some(degraded),
            "degraded-groups",
            "Degraded projection groups",
            "One or more projection groups report degraded or error state.",
            "danger",
            "groups",
        ),
        (
            some(blocked),
            "blocked-streams",
            "Blocked streams",
            "A stream is waiting for retry or rebuild before that projection can continue it.",
            "warning",
            "blocked",
        ),
        (
            (poison > 0.0).then(|| Value::from(poison as i64)),
            "poison-events",
            "Poison events",
            "Failed event applications are recorded for operator diagnosis.",
            "warning",
            "blocked",
        ),
        (
            some(workers),
            "stale-workers",
            "Stale workers",
            "Live worker heartbeats are stale.",
            "warning",
            "workers",
        ),
        (
            some(stale),
            "stale-revisions",
            "Stale revisions",
            "Stored projection revision does not match the current declaration.",
            "warning",
            "groups",
        ),
    ];
    let mut items: Vec<Value> = counted
        .into_iter()
        .filter_map(|(count, id, label, detail, tone, tab)| {
            Some(json!({
                "id": id,
                "label": label,
                "detail": detail,
                "tone": tone,
                "count": count?,
                "targetTab": tab,
            }))
        })
        .collect();
    let source = text(&told["projectionStatusSource"]);
    if source == "runtime-memory" || source == "mixed" {
        items.push(json!({
            "id": "snapshot-source",
            "label": "Snapshot source",
            "detail": format!("Projection status is from {source}. Confirm freshness during incidents."),
            "tone": "accent",
            "targetTab": "diagnostics",
        }));
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told() -> Value {
        json!({
            "projectionGroups": [
                { "targetContextName": "lists", "projectionName": "lines", "state": "degraded",
                  "poisonEventCount": 2, "blockedStreamCount": 1 },
                { "targetContextName": "lists", "projectionName": "Lines", "state": "caught-up", "revisionStale": true,
                  "poisonEventCount": 0, "blockedStreamCount": 0 },
                { "targetContextName": "lists", "projectionName": "fine", "state": "behind" },
            ],
            "blockedProjections": [{
                "projectionKey": "lines:lists:v1",
                "blockedStreams": [{ "streamId": "s-1", "state": "blocked" }],
                "poisonEvents": [
                    { "eventId": "e-2", "eventType": "z", "streamId": "s-1", "errorMessage": "m", "state": "retrying" },
                    { "eventId": "e-1", "eventType": "z", "streamId": "s-1", "errorMessage": "m", "state": "blocked" },
                ],
            }],
            "workers": [{ "worker_id": "w", "worker_state": "stale", "worker_kind": "k" }, { "worker_state": "active" }],
            "operations": [
                { "operationId": "o-1", "operationKind": "b", "state": "cancel_requested", "contextName": "lists",
                  "projectionName": null, "projectionKey": null, "streamId": "s" },
                { "operationId": "o-2", "operationKind": "c", "state": "failed", "contextName": "lists" },
                { "operationId": "o-3", "operationKind": "a", "state": "queued", "contextName": "lists" },
            ],
            "operationSummary": { "cancelRequestedCount": "4" },
            "projectionStatusSource": "mixed",
        })
    }

    #[test]
    fn what_failed_comes_first_within_its_kind() {
        let mut told = told();
        add(&mut told);
        let items = told["repairQueue"].as_array().unwrap().iter();
        let ids: Vec<&str> = items
            .map(|item| item["targetId"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            [
                "o-2",
                "o-1",
                "lists:lines",
                "lists:Lines",
                "poison-event:e-1",
                "poison-event:e-2",
                "lines:lists:v1:s-1",
                "w",
            ]
        );
        assert_eq!(told["repairQueue"][1]["detail"], "lists / s");
        assert!(told["repairQueue"][1].get("projectionName").is_none());
        assert_eq!(told["repairQueue"][3]["state"], "stale");
        assert_eq!(
            told["repairQueue"][2]["detail"],
            "lists projection group; poison events: 2; blocked streams: 1"
        );
    }

    #[test]
    fn an_operator_is_pointed_to_what_there_is() {
        let mut told = told();
        add(&mut told);
        let items = told["attentionItems"].as_array().unwrap().iter();
        let counts: Vec<(&str, &Value)> = items
            .map(|item| (item["id"].as_str().unwrap(), &item["count"]))
            .collect();
        assert_eq!(
            counts,
            [
                ("failed-operations", &json!(1)),
                ("cancel-requested", &json!("4")),
                ("degraded-groups", &json!(1)),
                ("blocked-streams", &json!(1)),
                ("poison-events", &json!(2)),
                ("stale-workers", &json!(1)),
                ("stale-revisions", &json!(1)),
                ("snapshot-source", &Value::Null),
            ]
        );
        assert_eq!(told["activeWorkerCount"], 1);
        let mut nothing = json!({ "projectionStatusSource": "worker-snapshot" });
        add(&mut nothing);
        assert_eq!(nothing["attentionItems"], json!([]));
        assert_eq!(nothing["repairQueue"], json!([]));
    }
}
