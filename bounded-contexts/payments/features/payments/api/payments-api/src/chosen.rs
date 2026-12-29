//! `POST /payment-methods/:instrumentId/default`: the method an account pays with from now on.
//! `setSavedCheckoutInstrumentDefault` of `runtime.ts`, with the statements behind it. The payment provider has no
//! part in it.
//!
//! The change, what is told of it and the end of its attempt are stored together, under the locks that everybody takes
//! who changes the account's methods. So the same request twice, also at two hosts, makes one change.
//!
//! The answer names none of the events that were stored, as in TypeScript: the methods it is about are read from their
//! own rows, and no projection is behind them.

use crate::{
    Row, affordances,
    attempts::{self, Attempt, Come, Unlike},
    methods::{self, View},
};
use chase_sets_api_mounts::{Acting, Answer, Call, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Session, StoreError, Type, append,
    append_all, now, read_to_head,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::Value;

const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

const CHOOSE: &str = "\
UPDATE payments_saved_checkout_instruments
SET is_default = instrument_id = $2,
    updated_at = $3::text::timestamptz
WHERE account_id = $1
  AND readiness <> 'removed'";

const NOTE: &str = "\
INSERT INTO payments_saved_checkout_instrument_audit (
  audit_id, instrument_id, account_id, action, reason, performed_by_account_id, created_at
) VALUES ($1, $2, $3, 'set-default', NULL, $3, $4::text::timestamptz)
ON CONFLICT (audit_id) DO NOTHING";

pub(crate) const NO_ATTEMPT: &str =
    "A canonical UUIDv4 request id is required for saved payment method changes.";
pub(crate) const NO_METHOD: &str = "Saved payment method is required.";
pub(crate) const NOT_FOUND: &str = "Saved payment method not found.";
pub(crate) const OTHER_ACCOUNT: &str =
    "The signed-in account changed. Reload to manage this account's payment methods.";
pub(crate) const CONFLICT: &str =
    "This request was already used for a different payment method change.";
pub(crate) const UNCONFIRMED: &str = "This payment method change could not be confirmed yet.";

#[derive(Debug, Eq, PartialEq)]
enum Stop {
    Refused(&'static str),
    /// The id was given to another change.
    Another,
    /// Something failed, and the change may have been made or not. Whoever asks again with the same id learns which:
    /// `closeSavedCheckoutInstrumentAttemptFailure`. The reason is logged and not told.
    Unconfirmed(String),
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

fn unconfirmed(why: &str) -> Stop {
    Stop::Unconfirmed(why.into())
}

impl Stop {
    /// `savedCheckoutInstrumentCommandFailure`
    fn answer(self) -> Answer {
        let (status, code, message) = match self {
            Self::Refused(message) => (StatusCode::BAD_REQUEST, "validation_failed", message),
            Self::Another => (StatusCode::CONFLICT, "attempt_conflict", CONFLICT),
            Self::Unconfirmed(why) => {
                tracing::error!(%why, "Payment method change not confirmed.");
                let status = StatusCode::SERVICE_UNAVAILABLE;
                (status, "attempt_unconfirmed", UNCONFIRMED)
            }
        };
        Answer::error(status, code, message)
    }
}

pub async fn choose(db: &Pool, call: Call, acting: Option<&Acting>) -> Result<Answer, Failed> {
    let caller = call.signed_in()?;
    let chooser = Chooser {
        db,
        context: Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            trace: call.trace.clone(),
        },
    };
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or(Value::Null),
        Err(refused) => return Ok(refused),
    };
    if body["accountId"] != chooser.account() {
        let status = StatusCode::CONFLICT;
        return Ok(Answer::error(status, "account_changed", OTHER_ACCOUNT));
    }
    let grant = acting.and_then(|acting| acting.grant_id.as_deref());
    let method = call.params.get("instrumentId");
    let chosen = chooser.choose(method, body["attemptId"].as_str(), grant);
    Ok(match chosen.await {
        Ok(row) => match row.and_then(|row| View::Management.shown(row)) {
            Some(method) => Answer::ok(Value::Object(method)),
            None => Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND),
        },
        Err(stop) => stop.answer(),
    })
}

struct Chooser<'a> {
    db: &'a Pool,
    /// Every event is stored for the account whose methods these are.
    context: Context,
}

impl Chooser<'_> {
    fn account(&self) -> &str {
        &self.context.for_account_id
    }

    /// The method as it is once it is chosen. None where the account has no such method to pay with.
    async fn choose(
        &self,
        method: &str,
        id: Option<&str>,
        grant: Option<&str>,
    ) -> Result<Option<Row>, Stop> {
        let id = id.filter(|id| attempts::is_id(id));
        let id = id.ok_or(Stop::Refused(NO_ATTEMPT))?;
        let method = js::trim(method);
        if method.is_empty() {
            return Err(Stop::Refused(NO_METHOD));
        }
        let attempt = Attempt::new(&self.context.tenant_id, self.account(), grant, method, id);
        let mut session = self.db.session().await?;
        match self.admitted(&mut session, &attempt, method).await? {
            Admitted::Told(row) => Ok(row),
            Admitted::Begun => self.apply(&mut session, &attempt, method).await,
        }
    }

    /// `admitSavedCheckoutInstrumentAttempt`: begins an attempt that is new, once there is a method to choose.
    async fn admitted(
        &self,
        session: &mut Session,
        attempt: &Attempt<'_>,
        method: &str,
    ) -> Result<Admitted, Stop> {
        let mut come = come(session, attempt).await?;
        if come != Come::Done && self.usable(session, method).await?.is_none() {
            return Ok(Admitted::Told(None));
        }
        if come == Come::Nowhere {
            come = self.begin(session, attempt).await?;
        }
        if come == Come::Done {
            let row = self.done(session, method).await?;
            return Ok(Admitted::Told(Some(row)));
        }
        Ok(match self.usable(session, method).await? {
            Some(_) => Admitted::Begun,
            None => Admitted::Told(None),
        })
    }

    async fn usable(&self, session: &mut Session, method: &str) -> Result<Option<Row>, Stop> {
        let row = methods::one(session, self.account(), method).await?;
        Ok(row.filter(|row| row["readiness"] != "removed"))
    }

    /// What is answered of a change that was made before: the method as it is now, also when it has been removed since.
    async fn done(&self, session: &mut Session, method: &str) -> Result<Row, Stop> {
        let row = methods::one(session, self.account(), method).await?;
        row.ok_or_else(|| unconfirmed("the method that was chosen has no row"))
    }

    /// Only the first of several can begin an attempt. The others go on from where it has come.
    async fn begin(&self, session: &mut Session, attempt: &Attempt<'_>) -> Result<Come, Stop> {
        let events = [attempt.started()];
        let started = Append {
            stream: &attempt.stream,
            expected: Expected::Version(0),
            context: &self.context,
            events: &events,
        };
        match append(session, started).await {
            Ok(_) => Ok(Come::Begun),
            Err(StoreError::Conflict) => match come(session, attempt).await? {
                Come::Nowhere => Err(StoreError::Conflict.into()),
                come => Ok(come),
            },
            Err(error) => Err(error.into()),
        }
    }

    /// Makes the change, unless the same request has made it since. An error leaves the transaction open, and dropping
    /// its session ends it.
    async fn apply(
        &self,
        session: &mut Session,
        attempt: &Attempt<'_>,
        method: &str,
    ) -> Result<Option<Row>, Stop> {
        session.begin().await?;
        let account = format!("account:{}", self.account());
        for of in [&attempt.stream, &account] {
            let lock = format!("payments:{of}");
            session.query(LOCK, &[(&lock, Type::TEXT)]).await?;
        }
        let row = match come(session, attempt).await? {
            Come::Done => Some(self.done(session, method).await?),
            Come::Nowhere => return Err(unconfirmed("the attempt that was begun has no history")),
            Come::Begun if self.usable(session, method).await?.is_none() => None,
            Come::Begun => {
                self.change(session, attempt, method).await?;
                methods::one(session, self.account(), method).await?
            }
        };
        session.commit().await?;
        Ok(row)
    }

    async fn change(
        &self,
        session: &mut Session,
        attempt: &Attempt<'_>,
        method: &str,
    ) -> Result<(), Stop> {
        let account = self.account();
        let at = now();
        let of: [Param<'_>; 3] = [
            (&account, Type::TEXT),
            (&method, Type::TEXT),
            (&at, Type::TEXT),
        ];
        session.execute(CHOOSE, &of).await?;
        let of: [Param<'_>; 4] = [
            (&attempt.audit, Type::TEXT),
            (&method, Type::TEXT),
            (&account, Type::TEXT),
            (&at, Type::TEXT),
        ];
        session.execute(NOTE, &of).await?;
        let methods = methods::saved(session, account).await?;
        let methods: Result<Vec<Value>, Failed> = methods.iter().map(affordances::told).collect();
        let published = affordances::payloads(account, methods?, &now()).into_iter();
        let published = published.map(|payload| NewEvent {
            kind: affordances::PUBLISHED,
            payload,
            metadata: Value::Null,
        });
        let published: Vec<NewEvent> = published.collect();
        let stream = affordances::stream(account);
        let appends = [
            Append {
                stream: &stream,
                expected: Expected::Any,
                context: &self.context,
                events: &published,
            },
            Append {
                stream: &attempt.stream,
                expected: Expected::Version(1),
                context: &self.context,
                events: &[attempt.completed()],
            },
        ];
        append_all(session, &appends).await?;
        Ok(())
    }
}

enum Admitted {
    /// There is nothing left to do.
    Told(Option<Row>),
    Begun,
}

async fn come(session: &mut Session, attempt: &Attempt<'_>) -> Result<Come, Stop> {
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
        ] {
            let told = stop.answer();
            assert_eq!(told.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(told.body["error"]["code"], "attempt_unconfirmed");
        }
        assert_eq!(Stop::from(Unlike::Another), Stop::Another);
    }
}
