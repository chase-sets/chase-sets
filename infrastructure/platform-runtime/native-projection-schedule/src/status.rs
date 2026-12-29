//! The status of a group as the TypeScript runtime writes it into its status snapshot and
//! hands it to its metrics: `ContextProjectionGroupStatus`.
use crate::decide::{Group, Reset, Stored};
use serde_json::{Map, Value, json};
use time::OffsetDateTime;

/// The fields of a group that never change while a worker runs, as its runtime names them.
/// Only the ones [`Template::fill`] sets are read from the stored rows.
#[derive(Debug, Clone)]
pub struct Template(Map<String, Value>);

impl Template {
    /// None unless the status is of this group, member for member.
    pub fn new(group: &Group, status: Value) -> Option<Self> {
        let Value::Object(fields) = status else {
            return None;
        };
        let text = |fields: &Map<String, Value>, name: &str, expected: &str| {
            fields.get(name).and_then(Value::as_str) == Some(expected)
        };
        let members = fields.get("subscriptions")?.as_array()?;
        let bound = text(&fields, "targetContextName", group.context)
            && text(&fields, "projectionName", group.projection)
            && fields.get("projectionRevision").and_then(Value::as_i64) == Some(group.revision)
            && members.len() == group.members.len()
            && !members.is_empty()
            && members.iter().zip(&group.members).all(|(fields, member)| {
                fields.as_object().is_some_and(|fields| {
                    text(fields, "checkpointKey", member.checkpoint)
                        && text(fields, "sourceContextName", member.source)
                        && text(fields, "targetContextName", group.context)
                        && text(fields, "projectionName", group.projection)
                })
            });
        bound.then_some(Self(fields))
    }

    /// `heads`: where each member's source ends, as read last. A position beyond one shows
    /// that the source has grown since.
    pub fn fill(
        &self,
        group: &Group,
        stored: &Stored,
        heads: &[i64],
        now: OffsetDateTime,
    ) -> Value {
        let now = iso(now);
        let mut status = self.0.clone();
        let base_recovery = group.reset == Reset::Truncate
            && (stored.lost() || stored.state.as_deref() == Some("failed"));
        let (mut recovery, mut initialized, mut caught_up) = (base_recovery, true, true);
        let (mut outstanding, mut blocked, mut poison) = (0, 0, 0);
        let mut degraded = false;
        let mut members = Vec::with_capacity(stored.members.len());
        let templates = self.0["subscriptions"].as_array().into_iter().flatten();
        for ((template, member), head) in templates.zip(&stored.members).zip(heads) {
            let lost = member.lost();
            let position = member.position.filter(|_| !lost);
            let at = position.unwrap_or(0);
            let head = (*head).max(at);
            let held = member.blocked > 0 || member.poison > 0;
            recovery |= lost;
            initialized &= position.is_some();
            caught_up &= !lost && at == head && member.blocked == 0;
            degraded |= held;
            outstanding += head - at;
            blocked += member.blocked;
            poison += member.poison;
            let mut fields = template.as_object().cloned().unwrap_or_default();
            set(
                &mut fields,
                json!({
                    "initialized": position.is_some(),
                    "recoveryRequired": lost,
                    "lastGlobalPosition": at.to_string(),
                    "sourceHeadGlobalPosition": head.to_string(),
                    "sourceLagEventCount": (head - at).to_string(),
                    "applicableLagEstimate": null,
                    "outstandingEventCount": (head - at).to_string(),
                    "state": state(held, at == head),
                    "lastError": null,
                    "blockedStreamCount": member.blocked,
                    "poisonEventCount": member.poison,
                    "updatedAt": now,
                }),
            );
            members.push(Value::Object(fields));
        }
        let caught_up = caught_up && !base_recovery;
        set(
            &mut status,
            json!({
                "storedProjectionRevision": stored.revision,
                "revisionStale": stored.stale(group),
                "recoveryRequired": recovery,
                "initialized": initialized && !base_recovery,
                "caughtUp": caught_up,
                "state": state(degraded, caught_up),
                "lastError": null,
                "outstandingEventCount": outstanding.to_string(),
                "sourceLagEventCount": outstanding.to_string(),
                "applicableLagEstimate": null,
                "blockedStreamCount": blocked,
                "poisonEventCount": poison,
                "updatedAt": now,
                "subscriptions": members,
            }),
        );
        Value::Object(status)
    }
}

fn set(fields: &mut Map<String, Value>, values: Value) {
    if let Value::Object(values) = values {
        fields.extend(values);
    }
}

fn state(degraded: bool, caught_up: bool) -> &'static str {
    match (degraded, caught_up) {
        (true, _) => "degraded",
        (false, true) => "caught-up",
        (false, false) => "behind",
    }
}

/// As JavaScript's `toISOString`.
pub(crate) fn iso(at: OffsetDateTime) -> String {
    let at = at.to_offset(time::UtcOffset::UTC);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.millisecond()
    )
}

/// The runner status row of one confirmed pass: its state and, when degraded, why.
pub fn runner_state(stored: &Stored, processed: u64) -> (&'static str, Option<String>) {
    let blocked: i64 = stored.members.iter().map(|member| member.blocked).sum();
    let poison: i64 = stored.members.iter().map(|member| member.poison).sum();
    if blocked > 0 || poison > 0 {
        let why =
            format!("Projection has {blocked} blocked stream(s) and {poison} poison event(s).");
        return ("degraded", Some(why));
    }
    (
        if processed > 0 {
            "running"
        } else {
            "caught-up"
        },
        None,
    )
}

#[cfg(test)]
#[path = "status_tests.rs"]
mod tests;
