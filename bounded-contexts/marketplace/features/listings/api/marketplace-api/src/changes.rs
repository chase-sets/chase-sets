//! What the changes of this context share: who makes one, what keeps it from being made, and how its events
//! are stored.

use crate::{NAME, attempts::Trouble, authored_text::Rejection};
use chase_sets_api_mounts::{Answer, Body, Caller, Commits, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, Stored, Trace, append,
};
use http::StatusCode;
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
pub async fn fields(body: Body) -> Result<Value, Answer> {
    let body = sent(body).await?;
    Ok(body.filter(Value::is_object).unwrap_or_else(|| json!({})))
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
