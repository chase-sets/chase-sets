//! What a Session's own stream, and its User's authority stream, say of it.

use crate::Unresolved;
use chase_sets_event_store::Stored;
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::Value;

/// `USER_SESSION_AUTHORITY_MAX_EVENTS`
pub const MOST_AUTHORITY_EVENTS: usize = 10_000;

const STARTED: &str = "auth.session.started";
const SWITCHED: &str = "auth.session.account-switched";
const REVOKED: &str = "auth.session.revoked";
const EXPIRED: &str = "auth.session.expired";
const ADVANCED: &str = "auth.user-session-authority.generation-advanced";
const METHODS: [&str; 6] = [
    "password",
    "magic-link",
    "passkey",
    "sms-code",
    "google",
    "facebook",
];

/// A Session that has started, before anything is trusted of it.
#[derive(Debug)]
pub struct Started<'a> {
    pub user_id: &'a str,
    data: &'a Value,
    account: Option<&'a Value>,
    active: bool,
}

/// `evolveSession` over the whole stream. None is a stream that names no Session or no User.
pub fn started(events: &[Stored]) -> Result<Option<Started<'_>>, Unresolved> {
    let known = [STARTED, SWITCHED, REVOKED, EXPIRED];
    if !events
        .iter()
        .all(|event| known.contains(&event.kind.as_str()))
    {
        return Err(Unresolved::Unreadable);
    }
    let Some(at) = events.iter().rposition(|event| event.kind == STARTED) else {
        return Ok(None);
    };
    let data = &events[at].payload;
    let mut session = match (text(data, "sessionId"), text(data, "userId")) {
        (Some(_), Some(user_id)) => Started {
            user_id,
            data,
            account: data.get("accountId"),
            active: true,
        },
        _ => return Ok(None),
    };
    for event in &events[at + 1..] {
        if event.kind == SWITCHED {
            session.account = event.payload.get("accountId");
        } else {
            session.active = false;
        }
    }
    Ok(Some(session))
}

/// `resolveSessionAuthenticatedAt`: when the only start of a Session was stored, which is one time for
/// each event. None where it started more than once.
pub fn signed_in_at(events: &[Stored], times: Vec<String>) -> Option<String> {
    let of_events = events.iter().zip(times);
    let mut starts = of_events.filter(|(event, _)| event.kind == STARTED);
    let (_, at) = starts.next()?;
    starts.next().is_none().then_some(at)
}

impl Started<'_> {
    /// Whether it may be asked about on the admin site: a social sign-in only where it was Google's and
    /// made for that site.
    pub fn is_for_staff(&self) -> bool {
        match self.data["authenticationMethod"].as_str() {
            Some("google") => self.data["adminWorkspaceSso"] == true,
            Some("facebook") => false,
            _ => true,
        }
    }

    /// The account it acts for. None unless this is that Session, in its User's current generation,
    /// active, unexpired and on one of its own accounts.
    pub fn current(&self, id: &str, authority: u64, now_ms: i64) -> Option<&str> {
        // A start recorded before generations existed is generation 0.
        let generation = match self.data.get("sessionGeneration") {
            None => 0,
            Some(value) => whole(value)?,
        };
        let account_id = self.account.and_then(Value::as_str)?;
        let method = text(self.data, "authenticationMethod")?;
        let accounts = self.data["availableAccountIds"].as_array()?;
        let expires = match time::parse(text(self.data, "expiresAt")?) {
            Parsed::Ms(at) => at,
            Parsed::NaN | Parsed::Unknown => return None,
        };
        (self.active
            && generation == authority
            && self.data["sessionId"] == id
            && METHODS.contains(&method)
            && !account_id.is_empty()
            && accounts
                .iter()
                .all(|account| account.as_str().is_some_and(|id| !id.is_empty()))
            && accounts.iter().any(|account| account == account_id)
            && expires > now_ms)
            .then_some(account_id)
    }
}

/// `foldUserSessionAuthority`: the User's generation, 0 for a User whose Sessions were never
/// superseded. A history it cannot attribute to exactly this User authenticates nobody.
pub fn authority(user_id: &str, events: &[Stored]) -> Result<u64, Unresolved> {
    events.iter().try_fold(0, |generation, event| {
        Some(event)
            .filter(|event| event.kind == ADVANCED && event.payload["userId"] == user_id)
            .and_then(|event| whole(&event.payload["sessionGeneration"]))
            .filter(|advanced| *advanced > generation)
            .ok_or(Unresolved::Unreadable)
    })
}

fn text<'a>(data: &'a Value, key: &str) -> Option<&'a str> {
    data.get(key)?.as_str().filter(|text| !text.is_empty())
}

/// A number from 0 up that a double holds exactly.
fn whole(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&number))
        .then_some(number as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_893_456_000_000;

    fn stored(kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_identity_system".into(),
            for_account_id: "acc_identity_system".into(),
        }
    }

    fn start(change: Value) -> Stored {
        let mut data = json!({
            "sessionId": "ses_1", "userId": "usr_1", "accountId": "acc_1",
            "availableAccountIds": ["acc_1", "acc_2"], "authenticationMethod": "password",
            "expiresAt": "2030-01-01T00:00:00.001Z", "sessionGeneration": 2,
        });
        for (key, value) in change.as_object().unwrap() {
            data[key] = value.clone();
        }
        stored(STARTED, data)
    }

    fn account(events: &[Stored], authority: u64) -> Option<String> {
        started(events)
            .unwrap()?
            .current("ses_1", authority, NOW)
            .map(str::to_owned)
    }

    #[test]
    fn a_current_session_acts_for_the_account_it_was_last_switched_to() {
        assert_eq!(account(&[start(json!({}))], 2).as_deref(), Some("acc_1"));
        let switched = stored(SWITCHED, json!({ "accountId": "acc_2" }));
        assert_eq!(
            account(&[start(json!({})), switched], 2).as_deref(),
            Some("acc_2")
        );
        let away = stored(SWITCHED, json!({ "accountId": "acc_3" }));
        assert_eq!(account(&[start(json!({})), away], 2), None);
        let mut old = start(json!({}));
        old.payload
            .as_object_mut()
            .unwrap()
            .shift_remove("sessionGeneration");
        assert_eq!(account(&[old.clone()], 0).as_deref(), Some("acc_1"));
        assert_eq!(account(&[old], 1), None);
    }

    #[test]
    fn somebody_signed_in_when_their_only_start_was_stored() {
        let (one, two) = ("2029-01-01T00:00:00.000Z", "2029-01-02T00:00:00.000Z");
        let switched = || stored(SWITCHED, json!({ "accountId": "acc_2" }));
        let at = |events: &[Stored]| signed_in_at(events, vec![one.into(), two.into()]);
        assert_eq!(at(&[start(json!({})), switched()]).as_deref(), Some(one));
        assert_eq!(at(&[switched(), start(json!({}))]).as_deref(), Some(two));
        assert_eq!(at(&[start(json!({})), start(json!({}))]), None);
        assert_eq!(at(&[]), None);
    }

    #[test]
    fn a_social_sign_in_is_for_staff_where_it_was_made_for_them() {
        for (method, workspace, is_for_staff) in [
            ("password", Value::Null, true),
            ("passkey", json!(true), true),
            ("google", json!(true), true),
            ("google", json!("true"), false),
            ("google", Value::Null, false),
            ("facebook", json!(true), false),
        ] {
            let told = json!({ "authenticationMethod": method, "adminWorkspaceSso": workspace });
            let events = [start(told)];
            let started = started(&events).unwrap().unwrap();
            assert_eq!(started.is_for_staff(), is_for_staff, "{method} {workspace}");
        }
    }

    #[test]
    fn anything_amiss_in_a_session_makes_it_nobody_s() {
        for change in [
            json!({ "sessionGeneration": 1 }),
            json!({ "sessionGeneration": 3 }),
            json!({ "sessionGeneration": null }),
            json!({ "sessionGeneration": "2" }),
            json!({ "sessionId": "ses_2" }),
            json!({ "sessionId": "" }),
            json!({ "userId": null }),
            json!({ "accountId": "acc_9" }),
            json!({ "accountId": 1 }),
            json!({ "availableAccountIds": ["acc_1", ""] }),
            json!({ "availableAccountIds": "acc_1" }),
            json!({ "authenticationMethod": "saml" }),
            json!({ "expiresAt": "2030-01-01T00:00:00.000Z" }),
            json!({ "expiresAt": "soon" }),
            json!({ "expiresAt": null }),
        ] {
            assert_eq!(account(&[start(change.clone())], 2), None, "{change}");
        }
        for ended in [REVOKED, EXPIRED] {
            assert_eq!(
                account(&[start(json!({})), stored(ended, json!({}))], 2),
                None
            );
        }
        assert_eq!(account(&[], 0), None);
        let odd = [start(json!({})), stored("auth.session.renamed", json!({}))];
        assert_eq!(started(&odd).unwrap_err(), Unresolved::Unreadable);
    }

    #[test]
    fn an_authority_that_cannot_be_read_authenticates_nobody() {
        let to = |generation: Value| {
            stored(
                ADVANCED,
                json!({ "userId": "usr_1", "sessionGeneration": generation }),
            )
        };
        assert_eq!(authority("usr_1", &[]), Ok(0));
        assert_eq!(authority("usr_1", &[to(json!(1)), to(json!(4.0))]), Ok(4));
        for events in [
            vec![to(json!(0))],
            vec![to(json!(2)), to(json!(2))],
            vec![to(json!(1.5))],
            vec![to(json!("1"))],
            vec![to(json!(9_007_199_254_740_992_u64))],
            vec![stored(
                ADVANCED,
                json!({ "userId": "usr_2", "sessionGeneration": 1 }),
            )],
            vec![stored("auth.user-session-authority.reset", json!({}))],
        ] {
            assert_eq!(authority("usr_1", &events), Err(Unresolved::Unreadable));
        }
    }
}
