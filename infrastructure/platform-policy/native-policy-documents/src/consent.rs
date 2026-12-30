//! Which version of a consent text is in force, by the events of its authority and by nothing else:
//! `consent-activation-authority.ts`.

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Pool, read_stream};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Map, Value};

type Row = Map<String, Value>;

/// Before the key of the text.
pub(crate) const STREAMS: &str = "platform-policy.consent-activation-authority-";
const FACTS: &str = "platform-policy.consent-activation-authority.";

const MOST_EVENTS: usize = 9_999;

/// 2020 and 2200, between which every time must be.
const YEARS: std::ops::Range<i64> = 1_577_836_800_000..7_258_118_400_000;

/// What the authority of a text says.
pub struct Authority {
    /// The version in force, whether anybody published it or not.
    pub active: Option<String>,
    /// How many events say so. An append that names it is made only while they are all there are.
    pub version: i64,
}

/// The stream of the text's authority.
pub fn stream(key: &str) -> String {
    format!("{STREAMS}{key}")
}

/// The version in force.
pub async fn version(db: &Pool, key: &str) -> Result<Option<String>, Failed> {
    Ok(authority(db, key).await?.active)
}

/// A history no command writes is a failure and not no version.
pub async fn authority(db: &Pool, key: &str) -> Result<Authority, Failed> {
    let history = read_stream(&mut db.session().await?, &stream(key), MOST_EVENTS).await?;
    let events = history.iter();
    let events = events.map(|event| (event.kind.as_str(), event.version, &event.payload));
    let active = active(key, events)
        .ok_or_else(|| Failed("the consent's history could not be read".into()))?;
    Ok(Authority {
        active: active.map(str::to_owned),
        version: history.last().map_or(0, |event| event.version),
    })
}

/// The version in force, or in it none. Of each event it takes the type, the version and the payload.
fn active<'a, 'k>(
    key: &str,
    events: impl Iterator<Item = (&'k str, i64, &'a Value)>,
) -> Option<Option<&'a str>> {
    let mut registered = None;
    let mut active = None;
    let mut count = 0;
    let mut last_version = 0;
    for (kind, version, payload) in events {
        last_version = version;
        let data = payload.as_object()?;
        if text(data, "policyKey", 128)? != key {
            return None;
        }
        match kind.strip_prefix(FACTS)? {
            "registered" => {
                only(data, &["policyKey", "registration"])?;
                let of = data.get("registration")?.as_object()?;
                only(of, &["contextName", "schemaSummary", "registeredAt"])?;
                let context = text(of, "contextName", 64).filter(|name| is_context(name))?;
                let named = (context, text(of, "schemaSummary", 256)?);
                timed(of, "registeredAt")?;
                // Again in the same words changes nothing.
                if registered.is_some_and(|known| known != named) {
                    return None;
                }
                registered = Some(named);
            }
            "activated" => {
                only(data, &["policyKey", "activation"])?;
                let next = activation(data)?;
                if registered.is_none() || active.is_some() {
                    return None;
                }
                active = Some(next);
                count += 1;
            }
            "replaced" => {
                only(data, &["policyKey", "previousVersion", "activation"])?;
                let last = token(data, "previousVersion")?;
                let next = activation(data)?;
                if active != Some(last) {
                    return None;
                }
                active = Some(next);
                count += 1;
            }
            "deactivated" => {
                only(data, &["policyKey", "deactivation"])?;
                let of = data.get("deactivation")?.as_object()?;
                only(of, &["deactivatedVersion", "deactivatedAt", "actorUserId"])?;
                let last = token(of, "deactivatedVersion")?;
                timed(of, "deactivatedAt")?;
                text(of, "actorUserId", 128)?;
                if active != Some(last) {
                    return None;
                }
                active = None;
            }
            _ => return None,
        }
    }
    is_possible(active.is_some(), count, last_version).then_some(active)
}

/// `assertSnapshotLifecycle`: that many events for that many activations.
fn is_possible(is_active: bool, count: i64, version: i64) -> bool {
    match (is_active, count) {
        (true, count) => (count + 1..=2 * count).contains(&version),
        // Registered, or not even that.
        (false, 0) => version <= 1,
        (false, count) => (count + 2..=2 * count + 1).contains(&version),
    }
}

/// The version an activation names.
fn activation(data: &Row) -> Option<&str> {
    let of = data.get("activation")?.as_object()?;
    only(of, &["version", "documentId", "activatedAt", "actorUserId"])?;
    token(of, "documentId")?;
    timed(of, "activatedAt")?;
    text(of, "actorUserId", 128)?;
    token(of, "version")
}

fn only(object: &Row, named: &[&str]) -> Option<()> {
    let is_named = object.keys().all(|key| named.contains(&key.as_str()));
    is_named.then_some(())
}

/// A text that is not empty nor longer than this, in UTF-16 units.
fn text<'a>(object: &'a Row, name: &str, most: usize) -> Option<&'a str> {
    let text = object.get(name)?.as_str()?;
    (1..=most).contains(&js::length(text)).then_some(text)
}

/// A version or a document: `/^[A-Za-z0-9][A-Za-z0-9._-]*$/`.
fn token<'a>(object: &'a Row, name: &str) -> Option<&'a str> {
    let is_known = |one: u8| one.is_ascii_alphanumeric() || matches!(one, b'.' | b'_' | b'-');
    text(object, name, 64)
        .filter(|text| text.as_bytes()[0].is_ascii_alphanumeric() && text.bytes().all(is_known))
}

/// `/^[a-z][a-z0-9-]*$/`
fn is_context(name: &str) -> bool {
    let is_known = |one: u8| one.is_ascii_lowercase() || one.is_ascii_digit() || one == b'-';
    name.as_bytes()[0].is_ascii_lowercase() && name.bytes().all(is_known)
}

/// `boundedInstant`: a time in UTC with at most three digits after its seconds.
fn timed(object: &Row, name: &str) -> Option<()> {
    let text = object.get(name)?.as_str()?;
    let (time, rest) = text.split_at_checked(19)?;
    let is_shaped = time
        .bytes()
        .zip(*b"0000-00-00T00:00:00")
        .all(|(one, wanted)| match wanted {
            b'0' => one.is_ascii_digit(),
            wanted => one == wanted,
        });
    let rest = rest.strip_suffix('Z')?;
    let is_ended = rest.is_empty()
        || rest.strip_prefix('.').is_some_and(|part| {
            (1..=3).contains(&part.len()) && part.bytes().all(|one| one.is_ascii_digit())
        });
    let is_within = matches!(time::parse(text), Parsed::Ms(at) if YEARS.contains(&at));
    (is_shaped && is_ended && is_within).then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const KEY: &str = "marketplace.offer-payment-consent";
    const AT: &str = "2026-12-01T00:00:00.000Z";

    fn registered() -> Value {
        json!({
            "policyKey": KEY,
            "registration": { "contextName": "marketplace", "schemaSummary": "text", "registeredAt": AT },
        })
    }

    fn activated(version: &str) -> Value {
        json!({
            "policyKey": KEY,
            "activation": { "version": version, "documentId": "doc_1", "activatedAt": AT, "actorUserId": "usr_1" },
        })
    }

    fn replaced(last: &str, version: &str) -> Value {
        let mut data = activated(version);
        data["previousVersion"] = last.into();
        data
    }

    fn deactivated(version: &str) -> Value {
        json!({
            "policyKey": KEY,
            "deactivation": { "deactivatedVersion": version, "deactivatedAt": AT, "actorUserId": "usr_1" },
        })
    }

    /// What `active` makes of these events, stored from the first version on.
    fn read<'a>(facts: &'a [(&str, Value)]) -> Option<Option<&'a str>> {
        let kinds = facts.iter().map(|(kind, _)| format!("{FACTS}{kind}"));
        let kinds: Vec<String> = kinds.collect();
        let events = kinds.iter().zip(1..).zip(facts);
        let events = events.map(|((kind, version), (_, data))| (kind.as_str(), version, data));
        active(KEY, events)
    }

    #[test]
    fn a_text_is_in_force_from_its_activation_to_its_end() {
        let facts = [
            ("registered", registered()),
            ("activated", activated("v1")),
            ("replaced", replaced("v1", "v2")),
            ("deactivated", deactivated("v2")),
            ("activated", activated("v3")),
        ];
        let told: Vec<_> = (0..=5).map(|count| read(&facts[..count])).collect();
        let wanted = [None, None, Some("v1"), Some("v2"), None, Some("v3")];
        assert_eq!(told, wanted.map(Some));
    }

    #[test]
    fn what_cannot_follow_is_not_read() {
        let first = ("registered", registered());
        let on = ("activated", activated("v1"));
        let mut renamed = registered();
        renamed["registration"]["schemaSummary"] = "other".into();
        for facts in [
            vec![on.clone()],
            vec![first.clone(), first.clone()],
            vec![first.clone(), ("registered", renamed)],
            vec![first.clone(), on.clone(), on.clone()],
            vec![first.clone(), ("replaced", replaced("v1", "v2"))],
            vec![
                first.clone(),
                on.clone(),
                ("replaced", replaced("v2", "v3")),
            ],
            vec![
                first.clone(),
                on.clone(),
                ("deactivated", deactivated("v2")),
            ],
            vec![first.clone(), ("deactivated", deactivated("v1"))],
            vec![first.clone(), ("renamed", json!({ "policyKey": KEY }))],
        ] {
            assert_eq!(read(&facts), None, "{facts:?}");
        }
        // Said again beside an activation, a registration still counts as one event of too many.
        let facts = [first.clone(), on, first];
        assert_eq!(read(&facts), None);
    }

    #[test]
    fn what_no_command_writes_is_not_read() {
        for (pointer, name, value) in [
            ("", "policyKey", json!("marketplace.other")),
            ("", "note", json!(1)),
            ("/activation", "note", json!(1)),
            ("/activation", "version", json!("-v1")),
            ("/activation", "version", json!("v".repeat(65))),
            ("/activation", "documentId", json!("")),
            ("/activation", "actorUserId", Value::Null),
            ("/activation", "activatedAt", json!("2026-12-01")),
            ("/activation", "activatedAt", json!("2026-12-01T00:00:00")),
            (
                "/activation",
                "activatedAt",
                json!("2026-12-01T00:00:00.0000Z"),
            ),
            ("/activation", "activatedAt", json!("2026-12-01T00:00:00.Z")),
            ("/activation", "activatedAt", json!("2026-13-01T00:00:00Z")),
            (
                "/activation",
                "activatedAt",
                json!("2019-12-31T23:59:59.999Z"),
            ),
            ("/activation", "activatedAt", json!("2200-01-01T00:00:00Z")),
        ] {
            let mut data = activated("v1");
            data.pointer_mut(pointer).unwrap()[name] = value.clone();
            let facts = [("registered", registered()), ("activated", data)];
            assert_eq!(read(&facts), None, "{pointer} {name} {value}");
        }
        let mut data = registered();
        data["registration"]["contextName"] = "Marketplace".into();
        assert_eq!(read(&[("registered", data)]), None);
    }
}
