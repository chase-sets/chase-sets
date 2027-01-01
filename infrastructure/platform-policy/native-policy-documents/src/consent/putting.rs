//! How a version of a consent text is put in force: `activateConsentPolicyVersion` of `runtime.ts`.

use super::{Authority, FACTS, MOST_EVENTS, activation, stream};
use crate::{CREATED, Definition, Maker, REVISED, SOURCE, unknown};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{
    Append, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, append_all, now,
    read_stream,
};
use serde_json::{Value, json};

const REGISTERED: &str = "platform-policy.consent-activation-authority.registered";
const ACTIVATED: &str = "platform-policy.consent-activation-authority.activated";
const REPLACED: &str = "platform-policy.consent-activation-authority.replaced";

/// Why a version was not put in force.
#[derive(Clone, Debug, PartialEq)]
pub enum Unforced {
    /// The document or what is in force stands against it. The caller is told the code.
    Refused(&'static str),
    Failed(Failed),
}

impl From<StoreError> for Unforced {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Refused("activation_concurrency_conflict"),
            StoreError::TooLong => Self::Refused("history_too_long"),
            error => Self::Failed(error.into()),
        }
    }
}

impl From<DbError> for Unforced {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

/// The version to put in force, and the policy document that names it.
#[derive(Clone, Copy, Debug)]
pub struct Asked<'a> {
    pub version: &'a str,
    pub document: &'a str,
    /// Whether it has to be newer than the one in force: `advanceOnly`.
    pub is_next: bool,
}

impl Maker {
    /// Puts a version in force, and tells how the authority stands then. One that is in force already by the same
    /// document stays so, and nothing is stored.
    /// `published` finds the version a document's value names, where it names one that was published.
    ///
    /// The text is registered first, by itself: that puts nothing in force. The version is stored only while the
    /// document is the one that was read.
    pub async fn put_in_force(
        &self,
        db: &Pool,
        policy: Definition,
        asked: Asked<'_>,
        published: fn(&Value) -> Option<&str>,
    ) -> Result<Value, Unforced> {
        let mut session = db.session().await?;
        let document = format!("{SOURCE}.document-{}", asked.document);
        let history = read_stream(&mut session, &document, MOST_EVENTS).await?;
        let value = value_of(&history, asked.document, policy.key)?;
        let version = published(value).ok_or(Unforced::Refused("document_invalid"))?;
        if version != asked.version {
            return Err(Unforced::Refused("document_version_mismatch"));
        }
        let key = policy.key;
        let authority = stream(key);
        let mut known = whole(&mut session, key).await?;
        if let Some(event) = known.registration(policy, &now())? {
            let events = [event];
            let append = self.of(&authority, known.version, &events);
            let stored = append_all(&mut session, &[append]).await?;
            for stored in &stored {
                self.commits.record(SOURCE, stored);
            }
            known = whole(&mut session, key).await?;
        }
        let by = &self.context.performed_by_user_id;
        let event = known.put_in_force(key, asked, by, &now())?;
        let events = event.as_slice();
        if known.version + events.len() as i64 > MOST_EVENTS as i64 {
            return Err(StoreError::TooLong.into());
        }
        let read = history.last().map_or(0, |event| event.version);
        let appends = [
            self.of(&document, read, &[]),
            self.of(&authority, known.version, events),
        ];
        // The TypeScript names this one to no reader. No page is made of it.
        append_all(&mut session, &appends).await?;
        Ok(whole(&mut session, key).await?.told(key))
    }

    fn of<'a>(&'a self, stream: &'a str, version: i64, events: &'a [NewEvent]) -> Append<'a> {
        Append {
            stream,
            expected: Expected::Version(version),
            context: &self.context,
            events,
        }
    }
}

async fn whole(session: &mut Session, key: &str) -> Result<Authority, Unforced> {
    let known = Authority::read(session, key).await?;
    known.ok_or_else(|| Unforced::Failed(Failed("the consent's history could not be read".into())))
}

/// `evolvePolicyDocument`, as far as this needs it: what the document says now, if it is the one that was named
/// and of this policy.
fn value_of<'a>(history: &'a [Stored], id: &str, policy: &str) -> Result<&'a Value, Unforced> {
    let none = &Value::Null;
    let mut made = (Some(none), Some(none));
    let mut value = none;
    for event in history {
        let data = &event.payload;
        match event.kind.as_str() {
            CREATED => made = (data.get("documentId"), data.get("policyKey")),
            REVISED => {}
            _ => return Err(Unforced::Failed(unknown())),
        }
        value = data.get("value").unwrap_or(none);
    }
    let is = |text: Option<&Value>, wanted: &str| text.and_then(Value::as_str) == Some(wanted);
    match made {
        (Some(Value::Null), _) => Err(Unforced::Refused("document_not_found")),
        (document, key) if is(document, id) && is(key, policy) => Ok(value),
        _ => Err(Unforced::Refused("document_policy_mismatch")),
    }
}

impl Authority {
    /// `RegisterConsentCapablePolicy`: none where it was registered in these words before.
    fn registration(&self, policy: Definition, at: &str) -> Result<Option<NewEvent>, Unforced> {
        let Definition {
            context,
            key,
            schema,
            ..
        } = policy;
        match &self.registered {
            Some((of, words)) if of == context && words == schema => Ok(None),
            Some(_) => Err(Unforced::Refused("registration_conflict")),
            None => Ok(Some(event(
                REGISTERED,
                json!({
                    "policyKey": key,
                    "registration": { "contextName": context, "schemaSummary": schema, "registeredAt": at },
                }),
            ))),
        }
    }

    /// `ActivateConsentPolicyVersion`: none where the same document has this version in force.
    fn put_in_force(
        &self,
        key: &str,
        asked: Asked<'_>,
        by: &str,
        at: &str,
    ) -> Result<Option<NewEvent>, Unforced> {
        let mut data = json!({ "policyKey": key });
        if let Some(last) = &self.active {
            data["previousVersion"] = last.as_str().into();
        }
        data["activation"] = json!({
            "version": asked.version,
            "documentId": asked.document,
            "activatedAt": at,
            "actorUserId": by,
        });
        let is_whole = data
            .as_object()
            .is_some_and(|data| activation(data).is_some());
        if !is_whole {
            return Err(Unforced::Refused("invalid_activation_envelope"));
        }
        if asked.is_next && !is_newer(asked.version, self.active.as_deref()) {
            return Err(Unforced::Refused("version_not_newer"));
        }
        let held = [&self.active, &self.document].map(Option::as_deref);
        if held == [Some(asked.version), Some(asked.document)] {
            return Ok(None);
        }
        let kind = if self.active.is_some() {
            REPLACED
        } else {
            ACTIVATED
        };
        Ok(Some(event(kind, data)))
    }
}

fn event(kind: &'static str, payload: Value) -> NewEvent {
    debug_assert!(kind.starts_with(FACTS));
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// Whether a version has a number that is higher than that of the one in force, if there is one.
fn is_newer(next: &str, active: Option<&str>) -> bool {
    let Some(next) = number(next) else {
        return false;
    };
    // Without zeros before them, the longer of two numbers is the higher.
    let is_higher = |last: &str| (next.len(), next) > (last.len(), last);
    active.is_none_or(|active| number(active).is_some_and(is_higher))
}

/// `activationVersionNumber`: `/-v([1-9][0-9]*)$/`.
fn number(version: &str) -> Option<&str> {
    let (_, number) = version.rsplit_once("-v")?;
    let is_one = !number.starts_with('0') && number.bytes().all(|byte| byte.is_ascii_digit());
    (is_one && !number.is_empty()).then_some(number)
}

#[cfg(test)]
mod tests {
    use super::*;

    const POLICY: Definition = Definition {
        context: "marketplace",
        key: "marketplace.offer-payment-consent",
        schema: "text",
        source: SOURCE,
    };
    const AT: &str = "2026-12-01T00:00:00.000Z";

    fn stored(kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    /// The authority after these events.
    fn after(events: &[NewEvent]) -> Authority {
        let facts = events.iter().zip(1..);
        let facts = facts.map(|(event, version)| (event.kind, version, &event.payload));
        Authority::of(POLICY.key, facts).unwrap()
    }

    fn asked(version: &str) -> Asked<'_> {
        Asked {
            version,
            document: "pol_1",
            is_next: true,
        }
    }

    #[test]
    fn a_text_is_registered_once_and_then_put_in_force() {
        let refused = Unforced::Refused;
        let mut events = vec![
            Authority::default()
                .registration(POLICY, AT)
                .unwrap()
                .unwrap(),
        ];
        assert_eq!(after(&events).registration(POLICY, AT), Ok(None));
        for other in [
            Definition {
                schema: "other",
                ..POLICY
            },
            Definition {
                context: "other",
                ..POLICY
            },
        ] {
            let told = after(&events).registration(other, AT);
            assert_eq!(told, Err(refused("registration_conflict")));
        }
        let put = |events: &[NewEvent], version: &str, by: &str| {
            after(events).put_in_force(POLICY.key, asked(version), by, AT)
        };
        events.push(put(&events, "a-v2", "usr_1").unwrap().unwrap());
        for old in ["a-v1", "a-v2", "b-v2", "a"] {
            assert_eq!(
                put(&events, old, "usr_1"),
                Err(refused("version_not_newer"))
            );
        }
        for by in ["", &"u".repeat(129)] {
            assert_eq!(
                put(&events, "a-v3", by),
                Err(refused("invalid_activation_envelope"))
            );
        }
        events.push(put(&events, "a-v10", "usr_1").unwrap().unwrap());
        let whole: Vec<String> = events
            .iter()
            .map(|event| format!("{} {}", event.kind.trim_start_matches(FACTS), event.payload))
            .collect();
        assert_eq!(
            whole,
            [
                r#"registered {"policyKey":"marketplace.offer-payment-consent","registration":{"contextName":"marketplace","schemaSummary":"text","registeredAt":"2026-12-01T00:00:00.000Z"}}"#,
                r#"activated {"policyKey":"marketplace.offer-payment-consent","activation":{"version":"a-v2","documentId":"pol_1","activatedAt":"2026-12-01T00:00:00.000Z","actorUserId":"usr_1"}}"#,
                r#"replaced {"policyKey":"marketplace.offer-payment-consent","previousVersion":"a-v2","activation":{"version":"a-v10","documentId":"pol_1","activatedAt":"2026-12-01T00:00:00.000Z","actorUserId":"usr_1"}}"#,
            ]
        );
        assert_eq!(after(&events).active.as_deref(), Some("a-v10"));
    }

    #[test]
    fn a_text_that_need_not_be_newer_is_replaced_by_any_other() {
        let mut events = vec![
            Authority::default()
                .registration(POLICY, AT)
                .unwrap()
                .unwrap(),
        ];
        let put = |events: &[NewEvent], version: &'static str, document: &'static str| {
            let asked = Asked {
                version,
                document,
                is_next: false,
            };
            let known = after(events);
            known.put_in_force(POLICY.key, asked, "usr_1", AT).unwrap()
        };
        events.push(put(&events, "v3", "pol_1").unwrap());
        // The same again is so already.
        assert_eq!(put(&events, "v3", "pol_1"), None);
        for (version, document) in [("v3", "pol_2"), ("v2", "pol_1")] {
            let event = put(&events, version, document).unwrap();
            assert_eq!(event.kind, REPLACED);
            events.push(event);
        }
        assert_eq!(after(&events).active.as_deref(), Some("v2"));
        let ended = after(&events).deactivated(POLICY.key, "usr_1", AT);
        events.push(ended.unwrap());
        let event = put(&events, "v2", "pol_1").unwrap();
        assert_eq!(event.kind, ACTIVATED);
    }

    #[test]
    fn a_version_is_newer_by_its_number() {
        for (next, active, wanted) in [
            ("a-v1", None, true),
            ("a-v0", None, false),
            ("a-v01", None, false),
            ("a-v", None, false),
            ("a1", None, false),
            ("a-v1x", None, false),
            ("a-v1-v3", Some("a-v2"), true),
            ("a-v9", Some("a-v10"), false),
            ("a-v10", Some("a-v9"), true),
            ("a-v2", Some("a"), false),
            (
                "a-v99999999999999999999",
                Some("a-v18446744073709551616"),
                true,
            ),
        ] {
            assert_eq!(is_newer(next, active), wanted, "{next} after {active:?}");
        }
    }

    #[test]
    fn a_document_is_the_one_that_was_named() {
        let made = |id: Value, policy: &str| {
            stored(
                CREATED,
                json!({ "documentId": id, "policyKey": policy, "value": 1 }),
            )
        };
        let revised = stored(REVISED, json!({ "documentId": "pol_2", "value": 2 }));
        let told = |history: &[Stored]| value_of(history, "pol_1", "a.b").cloned();
        let refused = |code| Err(Unforced::Refused(code));
        let own = made("pol_1".into(), "a.b");
        assert_eq!(told(std::slice::from_ref(&own)), Ok(json!(1)));
        assert_eq!(told(&[own.clone(), revised.clone()]), Ok(json!(2)));
        for none in [vec![], vec![revised], vec![made(Value::Null, "a.b")]] {
            assert_eq!(told(&none), refused("document_not_found"));
        }
        for other in [made("pol_2".into(), "a.b"), made("pol_1".into(), "a.c")] {
            assert_eq!(told(&[other]), refused("document_policy_mismatch"));
        }
        let odd = stored("a.b", json!({}));
        assert_eq!(told(&[own, odd]), Err(Unforced::Failed(unknown())));
    }
}
