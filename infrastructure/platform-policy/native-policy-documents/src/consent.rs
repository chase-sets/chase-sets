//! Which version of a consent text is in force, by the events of its authority and by nothing else, and how
//! one is taken out of force: `consent-activation-authority.ts`.

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{NewEvent, Pool, Session, StoreError, read_stream};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};

type Row = Map<String, Value>;

/// Before the key of the text.
pub(crate) const STREAMS: &str = "platform-policy.consent-activation-authority-";
const FACTS: &str = "platform-policy.consent-activation-authority.";
const DEACTIVATED: &str = "platform-policy.consent-activation-authority.deactivated";

const MOST_EVENTS: usize = 9_999;

/// 2020 and 2200, between which every time must be.
const YEARS: std::ops::Range<i64> = 1_577_836_800_000..7_258_118_400_000;

/// The stream of a text's authority: `consentActivationAuthorityStreamId`.
pub fn stream(key: &str) -> String {
    format!("{STREAMS}{key}")
}

/// The version in force. A history no command writes is a failure and not no version.
pub async fn version(db: &Pool, key: &str) -> Result<Option<String>, Failed> {
    let authority = Authority::read(&mut db.session().await?, key).await?;
    let authority =
        authority.ok_or_else(|| Failed("the consent's history could not be read".into()))?;
    Ok(authority.active.map(|active| active.version))
}

/// The version of a text that is in force, and the policy document that says so.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Active {
    version: String,
    document: String,
}

/// What the events of a text's authority say, and where they end: `readConsentActivationAuthority`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Authority {
    /// The context and the words it was registered with.
    registered: Option<(String, String)>,
    active: Option<Active>,
    activations: i64,
    changed_at: Option<String>,
    version: i64,
}

impl Authority {
    /// None for a history no command writes.
    pub async fn read(session: &mut Session, key: &str) -> Result<Option<Self>, StoreError> {
        let history = read_stream(session, &stream(key), MOST_EVENTS).await?;
        let events = history.iter();
        let events = events.map(|event| (event.kind.as_str(), event.version, &event.payload));
        Ok(Self::of(key, events))
    }

    /// Of each event it takes the type, the version and the payload.
    fn of<'a>(key: &str, events: impl Iterator<Item = (&'a str, i64, &'a Value)>) -> Option<Self> {
        let mut known = Self::default();
        for (kind, version, payload) in events {
            known.take(key, kind, payload.as_object()?)?;
            known.version = version;
        }
        let is_active = known.active.is_some();
        is_possible(is_active, known.activations, known.version).then_some(known)
    }

    fn take(&mut self, key: &str, kind: &str, data: &Row) -> Option<()> {
        if text(data, "policyKey", 128)? != key {
            return None;
        }
        match kind.strip_prefix(FACTS)? {
            "registered" => {
                only(data, &["policyKey", "registration"])?;
                let of = data.get("registration")?.as_object()?;
                only(of, &["contextName", "schemaSummary", "registeredAt"])?;
                let context = text(of, "contextName", 64).filter(|name| is_context(name))?;
                let named = (context.into(), text(of, "schemaSummary", 256)?.into());
                let at = timed(of, "registeredAt")?;
                match &self.registered {
                    None => {
                        self.registered = Some(named);
                        self.changed_at = Some(at.into());
                    }
                    // Again in the same words changes nothing.
                    Some(known) if *known == named => {}
                    Some(_) => return None,
                }
            }
            "activated" => {
                only(data, &["policyKey", "activation"])?;
                let next = activation(data)?;
                if self.registered.is_none() || self.active.is_some() {
                    return None;
                }
                self.enforce(next);
            }
            "replaced" => {
                only(data, &["policyKey", "previousVersion", "activation"])?;
                let last = token(data, "previousVersion")?;
                let next = activation(data)?;
                if self.active.as_ref()?.version != last {
                    return None;
                }
                self.enforce(next);
            }
            "deactivated" => {
                only(data, &["policyKey", "deactivation"])?;
                let of = data.get("deactivation")?.as_object()?;
                only(of, &["deactivatedVersion", "deactivatedAt", "actorUserId"])?;
                let last = token(of, "deactivatedVersion")?;
                let at = timed(of, "deactivatedAt")?;
                text(of, "actorUserId", 128)?;
                if self.active.as_ref()?.version != last {
                    return None;
                }
                self.active = None;
                self.changed_at = Some(at.into());
            }
            _ => return None,
        }
        Some(())
    }

    fn enforce(&mut self, (active, at): (Active, String)) {
        self.active = Some(active);
        self.activations += 1;
        self.changed_at = Some(at);
    }

    /// Where the stream ends that a change was decided on.
    pub fn version(&self) -> i64 {
        self.version
    }

    /// `DeactivateConsentPolicy`: what takes the version in force out of it. None where none is.
    pub fn deactivated(&self, key: &str, by: &str, at: &str) -> Option<NewEvent> {
        let last = &self.active.as_ref()?.version;
        let deactivation =
            json!({ "deactivatedVersion": last, "deactivatedAt": at, "actorUserId": by });
        Some(NewEvent {
            kind: DEACTIVATED,
            payload: json!({ "policyKey": key, "deactivation": deactivation }),
            metadata: Value::Null,
        })
    }

    /// The whole of it as it is told: `ValidatedConsentActivationAuthoritySnapshot`.
    pub fn told(&self, key: &str) -> Value {
        let stream = stream(key);
        let status = match (&self.active, self.activations) {
            (Some(_), _) => "active",
            (None, 0) => "never-activated",
            (None, _) => "inactive",
        };
        let expected = match self.version {
            0 => json!("no_stream"),
            version => version.into(),
        };
        json!({
            "policyKey": key,
            "streamId": stream,
            "registered": self.registered.is_some(),
            "status": status,
            "isActive": self.active.is_some(),
            "activeVersion": self.active.as_ref().map(|active| &active.version),
            "activeDocumentId": self.active.as_ref().map(|active| &active.document),
            "activationCount": self.activations,
            "lastTransitionAt": self.changed_at,
            "authorityVersion": self.version,
            "guard": { "policyKey": key, "streamId": stream, "expectedVersion": expected },
        })
    }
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

/// What an activation names, and when it was.
fn activation(data: &Row) -> Option<(Active, String)> {
    let of = data.get("activation")?.as_object()?;
    only(of, &["version", "documentId", "activatedAt", "actorUserId"])?;
    text(of, "actorUserId", 128)?;
    let active = Active {
        version: token(of, "version")?.into(),
        document: token(of, "documentId")?.into(),
    };
    Some((active, timed(of, "activatedAt")?.into()))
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
fn timed<'a>(object: &'a Row, name: &str) -> Option<&'a str> {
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
    (is_shaped && is_ended && is_within).then_some(text)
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

    /// What these events say, stored from the first version on.
    fn authority(facts: &[(&str, Value)]) -> Option<Authority> {
        let kinds = facts.iter().map(|(kind, _)| format!("{FACTS}{kind}"));
        let kinds: Vec<String> = kinds.collect();
        let events = kinds.iter().zip(1..).zip(facts);
        let events = events.map(|((kind, version), (_, data))| (kind.as_str(), version, data));
        Authority::of(KEY, events)
    }

    /// The version in force after them, or in it none.
    fn read(facts: &[(&str, Value)]) -> Option<Option<String>> {
        Some(authority(facts)?.active.map(|active| active.version))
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
        assert_eq!(told, wanted.map(|version| Some(version.map(str::to_owned))));
    }

    #[test]
    fn a_text_is_told_with_where_its_history_ends() {
        let facts = [
            ("registered", registered()),
            ("activated", activated("v1")),
            ("deactivated", deactivated("v1")),
        ];
        let told = |count| authority(&facts[..count]).unwrap().told(KEY).to_string();
        let stream = format!("{STREAMS}{KEY}");
        for (count, wanted) in [
            (
                0,
                r#""registered":false,"status":"never-activated","isActive":false,"activeVersion":null,"activeDocumentId":null,"activationCount":0,"lastTransitionAt":null,"authorityVersion":0"#,
            ),
            (
                1,
                r#""registered":true,"status":"never-activated","isActive":false,"activeVersion":null,"activeDocumentId":null,"activationCount":0,"lastTransitionAt":"2026-12-01T00:00:00.000Z","authorityVersion":1"#,
            ),
            (
                2,
                r#""registered":true,"status":"active","isActive":true,"activeVersion":"v1","activeDocumentId":"doc_1","activationCount":1,"lastTransitionAt":"2026-12-01T00:00:00.000Z","authorityVersion":2"#,
            ),
            (
                3,
                r#""registered":true,"status":"inactive","isActive":false,"activeVersion":null,"activeDocumentId":null,"activationCount":1,"lastTransitionAt":"2026-12-01T00:00:00.000Z","authorityVersion":3"#,
            ),
        ] {
            let end = if count == 0 {
                "\"no_stream\"".into()
            } else {
                count.to_string()
            };
            let named = format!(r#""policyKey":"{KEY}","streamId":"{stream}""#);
            let whole =
                format!(r#"{{{named},{wanted},"guard":{{{named},"expectedVersion":{end}}}}}"#);
            assert_eq!(told(count), whole);
        }
    }

    #[test]
    fn only_a_version_in_force_is_taken_out_of_it() {
        let facts = [("registered", registered()), ("activated", activated("v1"))];
        let end = |count| {
            authority(&facts[..count])
                .unwrap()
                .deactivated(KEY, "usr_1", AT)
        };
        assert_eq!(end(0), None);
        assert_eq!(end(1), None);
        let end = end(2).unwrap();
        assert_eq!((end.kind, end.payload), (DEACTIVATED, deactivated("v1")));
        assert_eq!(DEACTIVATED.strip_prefix(FACTS), Some("deactivated"));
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
