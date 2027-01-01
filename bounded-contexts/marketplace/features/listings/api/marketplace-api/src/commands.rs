//! What the changes of a listing and of a seller's settings share. The name a caller gives one is kept in the
//! ids and the metadata of its events, on the stream it changes (`listing-attempt.ts`), so a change that
//! stored nothing is decided anew when it is sent again.

use crate::{
    attempts::Trouble,
    batches,
    streams::{self, History},
};
use chase_sets_api_mounts::Answer;
use chase_sets_event_store::{Identified, NewEvent, Pool, Stored};
use chase_sets_marketplace_listing_command_runner::{Decision, Key, attempt::Attempt};
use chase_sets_projection_runner::Stamped;
use http::{HeaderMap, StatusCode};
use serde_json::Value;

const CONFLICT: &str =
    "You already sent this change with different details. Reload the page to see what was saved.";
const OVERTAKEN: &str =
    "Something changed while we were saving, so your change wasn't made. Check it and try again.";
const INCOMPLETE: &str = "We couldn't confirm your change yet. Until we can, you can't make another, so nothing is done twice.";

/// `listingErrorContract`, for the name of a change.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Misnamed {
    Unnamed,
    Conflict,
    /// The caller's own hash is of another change.
    Unmatched,
    Incomplete,
}

impl Misnamed {
    pub fn told(self) -> Answer {
        let (status, code, words) = match self {
            Self::Unnamed => (StatusCode::BAD_REQUEST, "invalid_attempt", batches::REFUSED),
            Self::Conflict | Self::Unmatched => {
                (StatusCode::CONFLICT, "attempt_conflict", CONFLICT)
            }
            Self::Incomplete => (StatusCode::CONFLICT, "history_incomplete", INCOMPLETE),
        };
        Answer::error(status, code, words)
    }
}

/// What is told of a change that another came before. Nothing of it is stored.
pub fn overtaken() -> Answer {
    Answer::error(StatusCode::CONFLICT, "listing_changed", OVERTAKEN)
}

/// `listingAttemptInput`: the name of a change, in its body or beside it, and the hash its caller says the
/// change has.
#[derive(Debug)]
pub struct Name<'a> {
    pub key: Key,
    hash: Option<&'a str>,
}

impl<'a> Name<'a> {
    pub fn read(headers: &'a HeaderMap, body: &'a Value) -> Result<Self, Misnamed> {
        let either = |field: &str, header: &str| match body.get(field) {
            None | Some(Value::Null) => {
                let mut sent = headers.get_all(header).iter();
                // One sent twice is read as both together, which is no name and no hash.
                let first = sent.next()?.to_str().unwrap_or_default();
                Some(if sent.next().is_some() { "" } else { first })
            }
            Some(given) => Some(given.as_str().unwrap_or_default()),
        };
        let key = either("idempotencyKey", "Idempotency-Key").and_then(Key::given);
        let hash = either("requestHash", "Chase-Sets-Request-Hash");
        let key = key.ok_or(Misnamed::Unnamed)?;
        match hash.is_some_and(|hash| !batches::is_hash(hash)) {
            true => Err(Misnamed::Unnamed),
            false => Ok(Self { key, hash }),
        }
    }

    /// Whether the change is the one its caller says it is.
    pub fn is_of(&self, attempt: &Attempt) -> Result<(), Misnamed> {
        let is_same = self.hash.is_none_or(|hash| attempt.asks(hash));
        is_same.then_some(()).ok_or(Misnamed::Unmatched)
    }
}

/// What the stream of a change holds, and the last event of an earlier send, as `runBoundListingAttempt`
/// begins. The change is of `target`.
pub async fn begun(
    db: &Pool,
    account: &str,
    key: &Key,
    target: &str,
    attempt: &Attempt,
    stream: &str,
) -> Result<(History, Option<Stored>), Misnamed> {
    match batches::bound(db, account, key, target, attempt).await {
        Ok(()) => {}
        Err(Trouble::Reused) => return Err(Misnamed::Conflict),
        Err(_) => return Err(Misnamed::Incomplete),
    }
    let history = streams::whole(db, stream, None).await;
    let history = history.map_err(|_| Misnamed::Incomplete)?;
    let earlier = receipt(attempt, &history)?;
    Ok((history, earlier))
}

/// The last event of a change that could not be stored: another send of it may have been first, or this one
/// after all.
pub async fn stored_after_all(db: &Pool, stream: &str, attempt: &Attempt) -> Option<Stored> {
    let history = streams::whole(db, stream, None).await.ok()?;
    receipt(attempt, &history).ok()?
}

/// The events of a change as they are stored.
pub fn identified(attempt: &Attempt, events: Vec<(&'static str, Value)>) -> Vec<Identified> {
    let (prefix, metadata) = (attempt.prefix(), attempt.metadata());
    let events = events.into_iter().enumerate();
    let events = events.map(|(at, (kind, payload))| Identified {
        id: format!("{prefix}:{at}"),
        event: NewEvent {
            kind,
            payload,
            metadata: metadata.clone(),
        },
    });
    events.collect()
}

/// The last event an earlier send of it stored, which its answer names again so that a read can wait for it.
pub fn receipt(attempt: &Attempt, history: &History) -> Result<Option<Stored>, Misnamed> {
    let prefix = format!("{}:", attempt.prefix());
    let events = history.facts.iter().zip(&history.origins);
    let own: Vec<_> = events
        .filter(|(fact, _)| fact.id.starts_with(&prefix))
        .collect();
    let stamped: Vec<_> = own
        .iter()
        .map(|(fact, origin)| Stamped {
            kind: fact.kind.clone(),
            account: origin.account.clone(),
            metadata: origin.metadata.clone(),
        })
        .collect();
    match (attempt.receipt(&history.facts, &stamped), own.last()) {
        (None, _) => Ok(None),
        (Some(Decision::Succeeded { .. }), Some((fact, origin))) => Ok(Some(Stored {
            id: fact.id.clone(),
            version: fact.version,
            position: fact.position,
            kind: fact.kind.clone(),
            payload: fact.payload.clone(),
            metadata: origin.metadata.clone(),
            performed_by_user_id: origin.user.clone(),
            for_account_id: origin.account.clone(),
        })),
        (Some(Decision::Conflict(_)), _) => Err(Misnamed::Conflict),
        _ => Err(Misnamed::Incomplete),
    }
}

/// What each refusal is called in `listingErrorContract`, and how it is told.
#[cfg(test)]
pub fn told() -> [(&'static str, Answer); 4] {
    [
        ("attempt-invalid", Misnamed::Unnamed.told()),
        ("attempt-conflict", Misnamed::Conflict.told()),
        ("attempt-history-incomplete", Misnamed::Incomplete.told()),
        ("changed-meanwhile", overtaken()),
    ]
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::streams::Origin;
    use chase_sets_marketplace_listing_command_runner::attempt::ORDER_CAPACITY;
    use chase_sets_projection_runner::Fact;
    use serde_json::json;

    pub const ACCOUNT: &str = "acc_1";
    pub const NAME: &str = "0123456789abcdefghijkl";

    /// A stream with these events, all of them of one change or of none.
    pub fn history(attempt: Option<&Attempt>, events: &[(&'static str, Value)]) -> History {
        let mut history = History::default();
        for (at, (kind, payload)) in events.iter().enumerate() {
            let prefix = attempt.map_or("evt".into(), Attempt::prefix);
            let time = "2026-12-01T10:00:00.000Z";
            history.facts.push(Fact {
                id: format!("{prefix}:{at}"),
                stream: "s".into(),
                version: at as i64 + 1,
                position: at as i64 + 70,
                kind: (*kind).into(),
                payload: payload.clone(),
                recorded_at: time.into(),
                occurred_at: time.into(),
                trace_id: None,
            });
            history.origins.push(Origin {
                account: ACCOUNT.into(),
                user: "usr_1".into(),
                metadata: attempt.map_or(json!({}), Attempt::metadata),
            });
        }
        history
    }

    fn attempt(most: i64) -> Attempt {
        let request = json!({ "maxOpenOrders": most });
        let key = Key::given(NAME).unwrap();
        Attempt::seller(&ORDER_CAPACITY, ACCOUNT, &key, &request).unwrap()
    }

    #[test]
    fn a_change_is_named_in_its_body_or_beside_it() {
        let mut headers = HeaderMap::new();
        let read = |headers: &HeaderMap, body: Value| {
            let name = Name::read(headers, &body)?;
            name.is_of(&attempt(7))
        };
        assert_eq!(read(&headers, json!({})), Err(Misnamed::Unnamed));
        for (body, told) in [
            (json!({ "idempotencyKey": "short" }), Misnamed::Unnamed),
            (
                json!({ "idempotencyKey": NAME, "requestHash": "short" }),
                Misnamed::Unnamed,
            ),
            (
                json!({ "idempotencyKey": NAME, "requestHash": "0".repeat(64) }),
                Misnamed::Unmatched,
            ),
        ] {
            assert_eq!(read(&headers, body), Err(told));
        }
        // An agent is told which of the two it is.
        assert_eq!(Misnamed::Unmatched.told(), Misnamed::Conflict.told());
        headers.insert("Idempotency-Key", NAME.parse().unwrap());
        assert_eq!(read(&headers, json!({ "idempotencyKey": null })), Ok(()));
        let other = json!({ "idempotencyKey": "" });
        assert_eq!(read(&headers, other), Err(Misnamed::Unnamed));
        headers.append("Idempotency-Key", NAME.parse().unwrap());
        assert_eq!(read(&headers, json!({})), Err(Misnamed::Unnamed));
    }

    #[test]
    fn a_change_sent_again_is_answered_from_what_it_stored() {
        let (first, other) = (attempt(7), attempt(8));
        let set = (
            "marketplace.seller-order-capacity.set",
            json!({ "accountId": ACCOUNT, "maxOpenOrders": 7 }),
        );
        let kept = history(Some(&first), &[set.clone(), set.clone()]);
        let last = receipt(&first, &kept).unwrap().unwrap();
        let id = format!("{}:1", first.prefix());
        assert_eq!((last.version, last.position, last.id), (2, 71, id));
        assert_eq!(receipt(&other, &kept), Err(Misnamed::Conflict));
        assert_eq!(receipt(&first, &history(None, &[set])), Ok(None));
        let odd = history(Some(&first), &[("other", json!({}))]);
        assert_eq!(receipt(&first, &odd), Err(Misnamed::Incomplete));
    }
}
