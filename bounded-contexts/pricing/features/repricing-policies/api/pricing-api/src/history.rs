//! A policy and the halt as their streams have them: `evolveRepricingPolicy` of `domain.ts` and
//! `evolveRepricingHalt` of `halt.ts`.

use crate::Row;
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Session, Stored, read_stream};
use serde_json::{Value, json};

/// What a stream comes to, and its version.
pub struct Loaded {
    pub state: Row,
    pub version: i64,
}

pub async fn policy(session: &mut Session, policy: &str) -> Result<Loaded, Failed> {
    let stream = format!("pricing.repricing-policy-{policy}");
    load(session, &stream, unwritten_policy(), evolve_policy).await
}

pub async fn halt(session: &mut Session, account: &str) -> Result<Loaded, Failed> {
    let stream = format!("pricing.repricing-halt-{account}");
    load(session, &stream, released(), evolve_halt).await
}

async fn load(
    session: &mut Session,
    stream: &str,
    mut state: Value,
    evolve: fn(&mut Row, &str, &Row) -> Option<()>,
) -> Result<Loaded, Failed> {
    let events: Vec<Stored> = read_stream(session, stream, usize::MAX).await?;
    let state = state
        .as_object_mut()
        .map(std::mem::take)
        .unwrap_or_default();
    let mut loaded = Loaded { state, version: 0 };
    for event in &events {
        let data = event.payload.as_object();
        data.and_then(|data| evolve(&mut loaded.state, &event.kind, data))
            .ok_or_else(|| Failed("a repricing stream has an event nobody knows".into()))?;
        loaded.version = event.version;
    }
    Ok(loaded)
}

/// `initialRepricingPolicyState`
pub fn unwritten_policy() -> Value {
    json!({
        "policyId": null, "accountId": null, "name": null, "scope": null, "excludedListingIds": [], "rules": [],
        "maxChangesPerDay": null, "status": "active", "createdAt": null, "updatedAt": null,
    })
}

/// `initialRepricingHaltState`
fn released() -> Value {
    json!({ "engaged": false, "engagedAt": null, "releasedAt": null })
}

/// What an event does not say is not told either.
fn set(state: &mut Row, name: &str, value: Option<&Value>) {
    match value {
        Some(value) => state.insert(name.into(), value.clone()),
        None => state.remove(name),
    };
}

pub fn evolve_policy(state: &mut Row, kind: &str, data: &Row) -> Option<()> {
    const BODY: [&str; 5] = [
        "name",
        "scope",
        "excludedListingIds",
        "rules",
        "maxChangesPerDay",
    ];
    let at = |name: &str| data.get(name);
    match kind {
        "pricing.repricing-policy.created" => {
            for name in ["policyId", "accountId"].into_iter().chain(BODY) {
                set(state, name, at(name));
            }
            if let Some(intent) = at("authoringIntent") {
                state.insert("authoringIntent".into(), intent.clone());
            }
            state.insert("status".into(), "active".into());
            set(state, "createdAt", at("createdAt"));
            set(state, "updatedAt", at("createdAt"));
        }
        "pricing.repricing-policy.revised" => {
            for name in BODY {
                set(state, name, at(name));
            }
            let intent = at("authoringIntent").cloned().unwrap_or_default();
            state.insert("authoringIntent".into(), intent);
            set(state, "updatedAt", at("revisedAt"));
        }
        _ => {
            let (status, time) = match kind {
                "pricing.repricing-policy.paused" => ("paused", "pausedAt"),
                "pricing.repricing-policy.resumed" => ("active", "resumedAt"),
                "pricing.repricing-policy.deleted" => ("deleted", "deletedAt"),
                _ => return None,
            };
            state.insert("status".into(), status.into());
            set(state, "updatedAt", at(time));
        }
    }
    Some(())
}

/// Every event but one that engages it releases it.
pub fn evolve_halt(state: &mut Row, kind: &str, data: &Row) -> Option<()> {
    let is_engaged = kind == "pricing.repricing-halt.engaged";
    state.insert("engaged".into(), is_engaged.into());
    let time = if is_engaged {
        "engagedAt"
    } else {
        "releasedAt"
    };
    set(state, time, data.get("changedAt"));
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(
        state: Value,
        evolve: fn(&mut Row, &str, &Row) -> Option<()>,
        events: &[(&str, Value)],
    ) -> Option<Value> {
        let mut state = state.as_object().unwrap().clone();
        for (kind, data) in events {
            evolve(&mut state, kind, data.as_object().unwrap())?;
        }
        Some(state.into())
    }

    #[test]
    fn a_policy_is_what_its_events_say() {
        let created = json!({
            "policyId": "rpp_1", "accountId": "acc_1", "name": "A", "scope": { "kind": "all-listings" },
            "excludedListingIds": [], "rules": [1], "maxChangesPerDay": 5, "createdAt": "1",
        });
        let told = |events: &[(&str, Value)]| {
            let mut all = vec![("pricing.repricing-policy.created", created.clone())];
            all.extend_from_slice(events);
            told(unwritten_policy(), evolve_policy, &all)
        };
        let mut first = created.clone();
        first["status"] = "active".into();
        first["updatedAt"] = "1".into();
        assert_eq!(told(&[]).unwrap(), first);

        let revised = json!({
            "name": "B", "scope": null, "excludedListingIds": ["lst_1"], "rules": [2], "maxChangesPerDay": 6,
            "revisedAt": "2",
        });
        let second = told(&[("pricing.repricing-policy.revised", revised.clone())]).unwrap();
        assert_eq!(second["authoringIntent"], Value::Null);
        assert_eq!(second["createdAt"], "1");
        assert_eq!(second["updatedAt"], "2");
        assert_eq!(second["rules"], json!([2]));
        let mut meant = revised;
        meant["authoringIntent"] = json!({ "version": 1 });
        let third = told(&[("pricing.repricing-policy.revised", meant)]).unwrap();
        assert_eq!(third["authoringIntent"]["version"], 1);

        for (kind, time, status) in [
            ("paused", "pausedAt", "paused"),
            ("resumed", "resumedAt", "active"),
            ("deleted", "deletedAt", "deleted"),
        ] {
            let kind = format!("pricing.repricing-policy.{kind}");
            let told = told(&[(&kind, json!({ time: "3" }))]).unwrap();
            assert_eq!(told["status"], status);
            assert_eq!(told["updatedAt"], "3");
        }
        let unknown = told(&[("pricing.repricing-policy.renamed", json!({}))]);
        assert_eq!(unknown, None);
    }

    #[test]
    fn a_halt_keeps_when_it_last_changed_each_way() {
        let at = |time: &str| json!({ "changedAt": time });
        let told = |events: &[(&str, Value)]| told(released(), evolve_halt, events).unwrap();
        assert_eq!(told(&[]), released());
        let engaged = ("pricing.repricing-halt.engaged", at("1"));
        let on = json!({ "engaged": true, "engagedAt": "1", "releasedAt": null });
        assert_eq!(told(std::slice::from_ref(&engaged)), on);
        let off = json!({ "engaged": false, "engagedAt": "1", "releasedAt": "2" });
        let changes = [engaged, ("pricing.repricing-halt.released", at("2"))];
        assert_eq!(told(&changes), off);
    }
}
