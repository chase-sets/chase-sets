//! What the changes of this context share: who makes one, what keeps it from being made, and how its events
//! are stored.

use crate::{NAME, attempts::Trouble, authored_text::Rejection};
use chase_sets_api_mounts::{Answer, Body, Caller, Commits, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, Stored, Trace, append,
};
use http::StatusCode;
use serde::de::IgnoredAny;
use serde_json::{Value, json};

/// Another writer changed the stream since it was read.
pub const BEHIND: &str = "Expected stream version does not match current version.";
pub const UNREADABLE: &str = "The request body could not be read.";
/// What a seller is told of a change nobody can make: `command-rejected` of `listingErrorContract`.
pub const REJECTED: &str =
    "This listing change is not available. Check the listing details and try again.";
const TOO_LARGE: &str = "The request says more than can be kept.";
const LIMITED: &str = "Too many requests. Please retry after the rate-limit window.";

/// Why a change was not made.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop {
    /// It cannot be, and this is what the caller is told.
    Refused(&'static str),
    /// Support looks at the order.
    Held,
    Unsafe(Rejection),
    /// What is known of an earlier send of it.
    Attempt(Trouble),
    /// This account reported it before.
    Reported,
    /// The caller is told this.
    Told(Box<Answer>),
    /// Another writer was first.
    Overtaken,
    Failed(Failed),
}

impl Stop {
    pub fn told(status: StatusCode, code: &str, words: &str) -> Self {
        Self::Told(Box::new(Answer::error(status, code, words)))
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            StoreError::PayloadTooLarge => {
                Self::told(StatusCode::BAD_REQUEST, "validation_failed", TOO_LARGE)
            }
            error => Self::Failed(error.into()),
        }
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

/// A stream that holds what no command writes.
pub fn odd() -> Stop {
    Stop::Failed(Failed("a stream holds an event no command writes".into()))
}

/// Who changes something, and where it is told what was stored.
pub struct Maker {
    pub context: Context,
    pub commits: Commits,
}

impl Maker {
    pub fn new(caller: &Caller, trace: Option<Trace>, commits: Commits) -> Self {
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            trace,
        };
        Self { context, commits }
    }

    pub fn account(&self) -> &str {
        &self.context.for_account_id
    }

    /// Appends to a stream as it was read, and answers its version then. Nothing to append leaves it as it is.
    pub async fn store(
        &self,
        db: &Pool,
        stream: &str,
        version: i64,
        events: &[NewEvent],
    ) -> Result<i64, Stop> {
        let stored = self.put(db, stream, version, events).await?;
        self.commits.record(NAME, &stored);
        Ok(version + stored.len() as i64)
    }

    /// The same, of which the answer says nothing.
    pub async fn put(
        &self,
        db: &Pool,
        stream: &str,
        version: i64,
        events: &[NewEvent],
    ) -> Result<Vec<Stored>, Stop> {
        let appending = Append {
            stream,
            expected: Expected::Version(version),
            context: &self.context,
            events,
        };
        let mut session = db.session().await.map_err(Failed::from)?;
        Ok(append(&mut session, appending).await?)
    }
}

pub fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// What a body says. None where it is no JSON.
pub async fn sent(body: Body) -> Result<Option<Value>, Answer> {
    Ok(coerce::parse(&body.read().await?))
}

/// `readJsonFields`: the object a body has. What cannot be read, or is no object, names no fields.
/// JSON with something no value here holds, such as half a surrogate pair, is refused: without its fields it
/// would ask for something else.
pub async fn fields(body: Body) -> Result<Value, Answer> {
    let body = body.read().await?;
    match coerce::parse(&body) {
        None if is_json(&body) => {
            let (status, code) = (StatusCode::BAD_REQUEST, "validation_failed");
            Err(Answer::error(status, code, UNREADABLE))
        }
        body => Ok(body.filter(Value::is_object).unwrap_or_else(|| json!({}))),
    }
}

/// Whether a text is JSON, whatever is in it.
fn is_json(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    serde_json::from_str::<IgnoredAny>(text).is_ok()
}

/// `typeof value === "string" ? value : null`
pub fn text_of<'a>(body: &'a Value, name: &str) -> Option<&'a str> {
    body.get(name).and_then(Value::as_str)
}

/// `String(value ?? "")`. The TypeScript fails where a value has no text.
pub fn text(body: &Value, name: &str) -> Result<String, Stop> {
    coerce::text(body.get(name)).ok_or(Stop::Refused(UNREADABLE))
}

/// `Number(value ?? 0)`
pub fn number(body: &Value, name: &str) -> Result<f64, Stop> {
    let number = body.get(name).map_or(Some(0.0), coerce::number);
    number.ok_or(Stop::Refused(UNREADABLE))
}

/// `rateLimitExceededJsonResponse`
pub fn limited(surface: &str, seconds: i64) -> Answer {
    let error = json!({
        "code": "rate_limited",
        "message": LIMITED,
        "surface": surface,
        "retryAfterSeconds": seconds,
    });
    let answer = Answer::new(StatusCode::TOO_MANY_REQUESTS, json!({ "error": error }));
    answer.retry_after(seconds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_is_known_where_it_cannot_be_held() {
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        for text in [r#"{"note":"\ud800"}"#, r#"{"count":1e999}"#, &deep] {
            assert_eq!(coerce::parse(text.as_bytes()), None, "{text}");
            assert!(is_json(text.as_bytes()), "{text}");
        }
        for text in ["", "{", "{}x", r#"{"a":}"#] {
            assert!(!is_json(text.as_bytes()), "{text}");
        }
    }
}
