//! What every change has in common that an account asks for of its saved payment methods: whose request it is, how far its
//! attempt has come, and what is answered. `admitSavedCheckoutInstrumentAttempt`, `start` and `complete` of
//! `runtime.ts`, with `readSavedCheckoutInstrumentCommand` and `savedCheckoutInstrumentCommandFailure` of `route.ts`.

use crate::{
    Row,
    attempts::{self, Attempt, Change, Come, Unlike},
    keeping,
    methods::{self, View},
};
use chase_sets_api_mounts::{Acting, Answer, Body, Call, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, Pool, Session, StoreError, append, read_to_head,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::Value;

pub const NO_ATTEMPT: &str =
    "A canonical UUIDv4 request id is required for saved payment method changes.";
pub const NO_METHOD: &str = "Saved payment method is required.";
pub const NOT_FOUND: &str = "Saved payment method not found.";
pub const OTHER_ACCOUNT: &str =
    "The signed-in account changed. Reload to manage this account's payment methods.";
pub const CONFLICT: &str = "This request was already used for a different payment method change.";
pub const UNCONFIRMED: &str = "This payment method change could not be confirmed yet.";

#[derive(Debug, Eq, PartialEq)]
pub enum Stop {
    Refused(&'static str),
    /// The id was given to another change.
    Another,
    /// Something failed, and the change may have been made or not. Whoever asks again with the same id learns which:
    /// `closeSavedCheckoutInstrumentAttemptFailure`. The reason is logged and not told.
    Unconfirmed(String),
    /// The same, where it is the provider that failed.
    Provider(chase_sets_stripe::Error),
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Unconfirmed(error.to_string())
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        Self::Unconfirmed(error.to_string())
    }
}

impl From<Failed> for Stop {
    fn from(Failed(why): Failed) -> Self {
        Self::Unconfirmed(why)
    }
}

impl From<chase_sets_stripe::Error> for Stop {
    fn from(error: chase_sets_stripe::Error) -> Self {
        Self::Provider(error)
    }
}

impl From<Unlike> for Stop {
    fn from(unlike: Unlike) -> Self {
        match unlike {
            Unlike::Another => Self::Another,
            Unlike::Unreadable => {
                unconfirmed("the history of the attempt is not one of such a change")
            }
        }
    }
}

pub fn unconfirmed(why: &str) -> Stop {
    Stop::Unconfirmed(why.into())
}

impl Stop {
    /// What the log says. Of a provider's failure it is its kind and status, and nothing the provider wrote.
    pub fn why(&self) -> String {
        match self {
            Self::Refused(why) => (*why).to_owned(),
            Self::Another => "the id was given to another change".to_owned(),
            Self::Unconfirmed(why) => why.clone(),
            Self::Provider(error) => format!("the provider: {error:?}"),
        }
    }

    /// `savedCheckoutInstrumentCommandFailure`
    pub fn answer(self) -> Answer {
        let (status, code, message) = match self {
            Self::Refused(message) => (StatusCode::BAD_REQUEST, "validation_failed", message),
            Self::Another => (StatusCode::CONFLICT, "attempt_conflict", CONFLICT),
            Self::Unconfirmed(_) | Self::Provider(_) => {
                let why = self.why();
                tracing::error!(%why, "Payment method change not confirmed.");
                let status = StatusCode::SERVICE_UNAVAILABLE;
                (status, "attempt_unconfirmed", UNCONFIRMED)
            }
        };
        Answer::error(status, code, message)
    }
}

/// The change of one method, as its caller names it.
#[derive(Clone, Copy)]
pub struct Asked<'a> {
    pub method: &'a str,
    pub id: &'a str,
    /// The one an agent acts under.
    pub grant: Option<&'a str>,
}

impl<'a> Asked<'a> {
    pub fn new(method: &'a str, body: &'a Value, grant: Option<&'a str>) -> Result<Self, Stop> {
        let id = attempt_of(body)?;
        let method = js::trim(method);
        if method.is_empty() {
            return Err(Stop::Refused(NO_METHOD));
        }
        Ok(Self { method, id, grant })
    }
}

/// `requireSavedCheckoutInstrumentAttemptId`
pub fn attempt_of(body: &Value) -> Result<&str, Stop> {
    let id = body["attemptId"].as_str().filter(|id| attempts::is_id(id));
    id.ok_or(Stop::Refused(NO_ATTEMPT))
}

/// The grant of an agent that calls.
pub fn grant(acting: Option<&Acting>) -> Option<&str> {
    acting?.grant_id.as_deref()
}

/// What is answered of a change of one method.
pub fn told(changed: Result<Option<Row>, Stop>) -> Answer {
    match changed {
        Ok(row) => match row.and_then(|row| View::Management.shown(row)) {
            Some(method) => Answer::ok(Value::Object(method)),
            None => Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND),
        },
        Err(stop) => stop.answer(),
    }
}

/// Whoever changes the methods of the account it is signed in to.
pub struct Changer<'a> {
    pub db: &'a Pool,
    /// Every event is stored for the account whose methods these are.
    pub context: Context,
}

pub enum Admitted {
    /// There is nothing left to do.
    Told(Option<Row>),
    Begun {
        row: Row,
        /// This very request began it.
        is_new: bool,
    },
}

impl<'a> Changer<'a> {
    pub fn of(db: &'a Pool, call: &Call) -> Result<Self, Failed> {
        let caller = call.signed_in()?;
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            trace: call.trace.clone(),
        };
        Ok(Self { db, context })
    }

    pub fn account(&self) -> &str {
        &self.context.for_account_id
    }

    /// What is asked for, or what is answered instead: a page that is still open for another account is refused.
    pub async fn read(&self, body: Body) -> Result<Value, Answer> {
        let body = coerce::parse(&body.read().await?).unwrap_or(Value::Null);
        if body["accountId"] == self.account() {
            return Ok(body);
        }
        let status = StatusCode::CONFLICT;
        Err(Answer::error(status, "account_changed", OTHER_ACCOUNT))
    }

    pub fn attempt<'b>(&'b self, grant: Option<&str>, change: Change<'b>, id: &str) -> Attempt<'b> {
        Attempt::new(&self.context.tenant_id, self.account(), grant, change, id)
    }

    /// Begins an attempt that is new, once there is a method to change. `is_fit` says of a row whether it can be.
    pub async fn admitted(
        &self,
        session: &mut Session,
        attempt: &Attempt<'_>,
        method: &str,
        is_fit: fn(&Row) -> bool,
    ) -> Result<Admitted, Stop> {
        let mut come = come(session, attempt).await?;
        if !matches!(come, Come::Done(_)) {
            if self.fitting(session, method, is_fit).await?.is_none() {
                return Ok(Admitted::Told(None));
            }
            if come == Come::Nowhere {
                come = self.begin(session, attempt, method).await?;
            }
        }
        if let Come::Done(_) = come {
            let row = self.done(session, method).await?;
            return Ok(Admitted::Told(Some(row)));
        }
        Ok(match self.fitting(session, method, is_fit).await? {
            Some(row) => Admitted::Begun {
                row,
                is_new: matches!(come, Come::New(_)),
            },
            None => Admitted::Told(None),
        })
    }

    pub async fn fitting(
        &self,
        session: &mut Session,
        method: &str,
        is_fit: fn(&Row) -> bool,
    ) -> Result<Option<Row>, Stop> {
        let row = methods::one(session, self.account(), method).await?;
        Ok(row.filter(is_fit))
    }

    /// What is answered of a change that was made before: the method as it is now, also when it has been removed since.
    pub async fn done(&self, session: &mut Session, method: &str) -> Result<Row, Stop> {
        let row = methods::one(session, self.account(), method).await?;
        row.ok_or_else(|| unconfirmed("the method that was changed has no row"))
    }

    /// Only the first of several can begin an attempt. The others go on from where it has come.
    pub async fn begin(
        &self,
        session: &mut Session,
        attempt: &Attempt<'_>,
        target: &str,
    ) -> Result<Come, Stop> {
        let events = [attempt.started(target)];
        let started = Append {
            stream: &attempt.stream,
            expected: Expected::Version(0),
            context: &self.context,
            events: &events,
        };
        match append(session, started).await {
            Ok(_) => Ok(Come::New(target.to_owned())),
            Err(StoreError::Conflict) => match come(session, attempt).await? {
                Come::Nowhere => Err(StoreError::Conflict.into()),
                come => Ok(come),
            },
            Err(error) => Err(error.into()),
        }
    }

    /// Ends an attempt whose change was stored by itself. It is as good when somebody else has ended it, or when the
    /// answer to this one was lost.
    pub async fn end(
        &self,
        session: &mut Session,
        attempt: &Attempt<'_>,
        target: &str,
        has_changed: bool,
    ) -> Result<(), Stop> {
        let events = [attempt.completed(target, has_changed)];
        let completed = Append {
            stream: &attempt.stream,
            expected: Expected::Version(1),
            context: &self.context,
            events: &events,
        };
        let Err(error) = append(session, completed).await else {
            return Ok(());
        };
        // The connection may be what failed.
        let mut session = self.db.session().await?;
        match come(&mut session, attempt).await? {
            Come::Done(_) => Ok(()),
            _ => Err(error.into()),
        }
    }

    /// Tells others what the account can pay with now, in a transaction of its own.
    pub async fn publish(&self, session: &mut Session) -> Result<(), Failed> {
        session.begin().await?;
        keeping::lock_account(session, self.account()).await?;
        keeping::publish(session, &self.context, self.account()).await?;
        Ok(session.commit().await?)
    }
}

pub async fn come(session: &mut Session, attempt: &Attempt<'_>) -> Result<Come, Stop> {
    let history = read_to_head(session, &attempt.stream, attempts::MOST_EVENTS).await?;
    Ok(attempt.come(&history)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whatever_fails_is_told_as_unconfirmed() {
        for stop in [
            Stop::from(DbError::Lost),
            Stop::from(StoreError::Conflict),
            Stop::from(StoreError::TooLong),
            Stop::from(Failed("why".into())),
            Stop::from(Unlike::Unreadable),
            Stop::from(chase_sets_stripe::Error::Refused(402)),
        ] {
            let told = stop.answer();
            assert_eq!(told.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(told.body["error"]["code"], "attempt_unconfirmed");
        }
        assert_eq!(Stop::from(Unlike::Another), Stop::Another);
    }
}
