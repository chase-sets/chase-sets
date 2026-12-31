//! What the changes share: what a body says, how a change is refused, and how its events are stored.

use crate::NAME;
use chase_sets_api_mounts::{Answer, Body, Caller, Commits, Failed, coerce, rows::unread};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Session, StoreError, Stored, Trace, append_all,
    read_stream,
};
use chase_sets_ordering_offer_order_admission::Error as Unclaimed;
use chase_sets_projection_runner::{event_store::payload_limit, js};
use http::StatusCode;
use serde_json::Value;

/// What JavaScript says of a value that cannot become a text.
pub const NO_TEXT: &str = "Cannot convert object to primitive value";
/// More events than one stream here will ever have. A seller who is often at their limit of open orders
/// has the most.
const MOST: usize = 1_000_000;

/// Why a change was not made.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop {
    /// It cannot be, and this is what the caller is told.
    Refused(String),
    /// Another writer was first.
    Overtaken,
    /// An event would be larger than its kind may be.
    TooLarge(String),
    /// It cannot be, and this is the whole answer.
    Answered(Answer),
    Failed(Failed),
}

impl Stop {
    pub fn refused(message: &str) -> Self {
        Self::Refused(message.to_owned())
    }

    /// An error answer: `errorCode`.
    pub fn answer(self) -> Result<Answer, Failed> {
        let told = |message: &str| {
            let is_signed_out = message.starts_with("Sign in is required");
            let code = if is_signed_out {
                "account_sign_in_required"
            } else {
                "validation_failed"
            };
            Answer::error(StatusCode::BAD_REQUEST, code, message)
        };
        match self {
            Self::Refused(message) | Self::TooLarge(message) => Ok(told(&message)),
            Self::Overtaken => Ok(told(
                "Expected stream version does not match current version.",
            )),
            Self::Answered(answer) => Ok(answer),
            Self::Failed(failed) => Err(failed),
        }
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

/// Of a statement whose parameters come from the caller.
impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        match error {
            DbError::Refused(code) if code == "22021" => {
                Self::refused("invalid byte sequence for encoding \"UTF8\": 0x00")
            }
            error => Self::Failed(error.into()),
        }
    }
}

impl From<Unclaimed> for Stop {
    fn from(error: Unclaimed) -> Self {
        match error {
            Unclaimed::Database(error) => error.into(),
            Unclaimed::Destination | Unclaimed::Unread => unread().into(),
        }
    }
}

/// Whether the database refused a value, and not the statement or the caller.
fn is_of_a_value(error: &StoreError) -> bool {
    matches!(error, StoreError::Db(DbError::Refused(code)) if code.starts_with("22"))
}

/// The JSON of a request. One that is not JSON is `otherwise`, and fails where there is none.
pub async fn read(body: Body, otherwise: Option<Value>) -> Result<Value, Stop> {
    let bytes = body.read().await.map_err(Stop::Answered)?;
    let body = coerce::parse(&bytes).or(otherwise);
    body.ok_or_else(|| Stop::Failed(Failed("a body that is not JSON".into())))
}

/// One object of a body. Any other value but null has no fields.
#[derive(Clone, Copy)]
pub struct Fields<'a>(pub &'a Value);

impl<'a> Fields<'a> {
    /// `first` is the field that is looked at first, which null does not have.
    pub fn of(value: &'a Value, first: &str) -> Result<Self, Stop> {
        if value.is_null() {
            let told = format!("Cannot read properties of null (reading '{first}')");
            return Err(Stop::Refused(told));
        }
        Ok(Self(value))
    }

    pub fn get(self, name: &str) -> Option<&'a Value> {
        self.0.get(name)
    }

    /// One that is not null: what `??` keeps.
    fn given(self, name: &str) -> Option<&'a Value> {
        self.get(name).filter(|value| !value.is_null())
    }

    /// `String(value ?? usual)`
    pub fn text(self, name: &str, usual: &str) -> Result<String, Stop> {
        let text = self
            .given(name)
            .map_or_else(|| Some(usual.to_owned()), coerce::string);
        text.ok_or_else(|| Stop::refused(NO_TEXT))
    }

    /// `Number(value ?? usual)`
    pub fn number(self, name: &str, usual: f64) -> Result<f64, Stop> {
        let number = self.given(name).map_or(Some(usual), coerce::number);
        number.ok_or_else(|| Stop::refused(NO_TEXT))
    }
}

/// Every event of a stream.
pub async fn history(session: &mut Session, stream: &str) -> Result<Vec<Stored>, Stop> {
    let read = read_stream(session, stream, MOST).await;
    read.map_err(|error| {
        if is_of_a_value(&error) {
            Stop::refused("Failed to read stream events from Postgres event store.")
        } else {
            Stop::Failed(error.into())
        }
    })
}

/// Of a stored event nothing here writes. No value is in it.
pub fn unknown() -> Failed {
    Failed("a stored event is not one of its stream".into())
}

/// Runs these statements as one transaction.
pub async fn together<T>(
    session: &mut Session,
    work: impl AsyncFnOnce(&mut Session) -> Result<T, Stop>,
) -> Result<T, Stop> {
    session.begin().await?;
    match work(session).await {
        Ok(done) => {
            session.commit().await?;
            Ok(done)
        }
        Err(stop) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(stop)
        }
    }
}

/// Who makes a change, and where it is told what it stored.
#[derive(Clone)]
pub struct Maker {
    context: Context,
    commits: Commits,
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

    pub fn user(&self) -> &str {
        &self.context.performed_by_user_id
    }

    /// Gives a stream that has `version` events its next one. In a transaction it is only stored when
    /// that commits.
    pub async fn append(
        &self,
        session: &mut Session,
        stream: &str,
        version: i64,
        event: &NewEvent,
    ) -> Result<Vec<Stored>, Stop> {
        let next = [(stream, version, std::slice::from_ref(event))];
        self.append_all(session, &next).await
    }

    /// Gives several streams their next events, each with the version it has.
    pub async fn append_all(
        &self,
        session: &mut Session,
        to: &[(&str, i64, &[NewEvent])],
    ) -> Result<Vec<Stored>, Stop> {
        for event in to.iter().flat_map(|(.., events)| *events) {
            let bytes = js::stringify(&event.payload).len();
            let limit = payload_limit(event.kind);
            if bytes > limit {
                return Err(Stop::TooLarge(format!(
                    "Event payload is {bytes} bytes, which exceeds the {limit} byte limit."
                )));
            }
        }
        let next = to.iter().map(|(stream, version, events)| Append {
            stream,
            expected: Expected::Version(*version),
            context: &self.context,
            events,
        });
        let next: Vec<_> = next.collect();
        let stored = append_all(session, &next)
            .await
            .map_err(|error| match error {
                StoreError::Conflict => Stop::Overtaken,
                error if is_of_a_value(&error) => {
                    Stop::refused("Failed to append events to Postgres event store.")
                }
                error => Stop::Failed(error.into()),
            })?;
        Ok(stored.into_iter().flatten().collect())
    }

    /// Tells the caller of events that are committed.
    pub fn tell(&self, stored: &[Stored]) {
        self.commits.record(NAME, stored);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_field_is_read_as_in_javascript() {
        let body = json!({ "a": null, "b": [1, 2], "c": { "toString": 1 }, "d": " 7 " });
        let body = Fields::of(&body, "a").unwrap();
        let text = |name| body.text(name, "usual").unwrap();
        assert_eq!(
            [text("a"), text("b"), text("none")],
            ["usual", "1,2", "usual"]
        );
        let number = |name| body.number(name, 3.0).unwrap();
        assert_eq!([number("a"), number("d"), number("none")], [3.0, 7.0, 3.0]);
        assert!(number("b").is_nan());
        assert_eq!(body.text("c", ""), Err(Stop::refused(NO_TEXT)));
        assert_eq!(body.number("c", 0.0), Err(Stop::refused(NO_TEXT)));
        let nothing = Stop::refused("Cannot read properties of null (reading 'x')");
        assert_eq!(Fields::of(&Value::Null, "x").err(), Some(nothing));
        assert!(Fields::of(&json!("text"), "x").unwrap().get("x").is_none());
    }

    #[test]
    fn a_refusal_that_asks_to_sign_in_has_its_own_code() {
        let code = |message: &str| {
            let answer = Stop::refused(message).answer().unwrap();
            answer.body["error"]["code"].clone()
        };
        assert_eq!(
            code("Sign in is required to go on."),
            "account_sign_in_required"
        );
        assert_eq!(code("Please sign in."), "validation_failed");
    }

    #[tokio::test]
    async fn a_body_that_is_not_json_is_empty_or_fails() {
        let body = |text: &'static str| Body::new(async move { Ok(text.into()) });
        let failed = Stop::Failed(Failed("a body that is not JSON".into()));
        assert_eq!(read(body("{"), None).await, Err(failed));
        assert_eq!(read(body(""), Some(json!({}))).await, Ok(json!({})));
        assert_eq!(read(body("null"), Some(json!({}))).await, Ok(Value::Null));
    }
}
