//! A change made without a key: `createAggregateCommandHandler` over the store of
//! `account-management/api/fences.ts`.
//!
//! It reads what it is about, decides, and stores one event at the version it decided on. Who was first
//! wins, and the other is told so. A caller who lost the answer has no way to ask what came of it.

use crate::{
    NAME,
    changes::{self, KEEP, TAKE_BACK},
    closing,
    members::Member,
    owners::{self, Account, Invitation, Kind, Owner, User},
};
use chase_sets_api_mounts::{Answer, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, append,
    read_stream,
};
use chase_sets_owner_writes::{Failure, Status};
use http::StatusCode;
use serde_json::Value;

/// What the store says of a version that is not the last any more.
const OVERTAKEN: &str = "Expected stream version does not match current version.";

/// Why nothing was changed, or why nobody knows whether it was.
#[derive(Debug, PartialEq)]
pub enum Ended {
    Told(Answer),
    Failed(Failed),
}

/// A request that cannot be done, and why: an `IdentityDomainError`.
pub fn refused(why: &str) -> Ended {
    let answer = Answer::error(StatusCode::BAD_REQUEST, "validation_failed", why);
    Ended::Told(answer)
}

fn conflict(why: &str) -> Ended {
    Ended::Told(Answer::error(StatusCode::CONFLICT, "conflict", why))
}

impl Ended {
    pub fn answer(self) -> Result<Answer, Failed> {
        match self {
            Self::Told(answer) => Ok(answer),
            Self::Failed(failed) => Err(failed),
        }
    }
}

impl From<Answer> for Ended {
    fn from(answer: Answer) -> Self {
        Self::Told(answer)
    }
}

impl From<Failed> for Ended {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<DbError> for Ended {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

impl From<StoreError> for Ended {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => conflict(OVERTAKEN),
            error => Self::Failed(error.into()),
        }
    }
}

/// Every error of an epoch is a conflict to the error handler: `ConfigurationEpochError`.
impl From<Failure> for Ended {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Db(error) => error.into(),
            failure => conflict(&failure.to_string()),
        }
    }
}

impl From<owners::Invalid> for Ended {
    fn from(_: owners::Invalid) -> Self {
        Self::Failed(Failed("an identity stream cannot be read".into()))
    }
}

/// What a command is given to, of one kind.
pub trait Told: Sized {
    const KIND: Kind;
    fn of(owner: &Owner) -> Option<&Self>;
}

macro_rules! told {
    ($($kind:ident $name:ident),+) => {$(
        impl Told for $name {
            const KIND: Kind = Kind::$kind;
            fn of(owner: &Owner) -> Option<&Self> {
                match owner {
                    Owner::$kind(told) => Some(told),
                    _ => None,
                }
            }
        }
    )+};
}

told!(Account Account, User User, Invitation Invitation, Membership Member);

/// What a command left: the owner, and where its stream ends.
pub struct Done {
    pub owner: Owner,
    pub version: i64,
}

impl Done {
    /// The id, the version and the status.
    pub fn told(&self, id: &str) -> Value {
        self.owner.current(id, self.version).json()
    }
}

/// Carries out the command of one request.
pub struct Commands<'a> {
    pub db: &'a Pool,
    pub marketplace: &'a Pool,
    pub context: Context,
    pub commits: &'a Commits,
}

impl Commands<'_> {
    pub async fn carry_out<T: Told>(
        &self,
        id: &str,
        decide: impl FnOnce(&T) -> Result<Option<NewEvent>, Ended>,
    ) -> Result<Done, Ended> {
        let stream = T::KIND.stream(id);
        let history = read_stream(&mut self.db.session().await?, &stream, usize::MAX).await?;
        let mut owner = Owner::of(T::KIND, id, history.iter())?;
        let version = history.len() as i64;
        let Some(event) = decide(T::of(&owner).ok_or(owners::Invalid)?)? else {
            return Ok(Done { owner, version });
        };
        if holds_null(&event.payload) {
            return Err(refused("The request holds the character NUL."));
        }
        // What no history may hold is not stored, or nothing more could be decided on this one.
        let taken = owner.take(id, event.kind, &event.payload);
        taken.map_err(|_| refused("The request holds a text that is too long."))?;
        let stored = self.store(&owner, id, &stream, version, event).await?;
        self.commits.record(NAME, &stored);
        let version = version + stored.len() as i64;
        Ok(Done { owner, version })
    }

    /// `append`: what depends on an account waits for others who change that too, and whoever holds a grant
    /// that rests on what changes is asked first.
    async fn store(
        &self,
        owner: &Owner,
        id: &str,
        stream: &str,
        version: i64,
        event: NewEvent,
    ) -> Result<Vec<Stored>, Ended> {
        let account = match owner {
            Owner::Account(_) => Some(id),
            Owner::Membership(member) => member.account(),
            _ => None,
        };
        let kind = match owner {
            Owner::Account(_) => Kind::Account,
            Owner::Membership(_) => Kind::Membership,
            _ => Kind::User,
        };
        let is_ending = version > 0 && closing::ENDING.contains(&event.kind);
        let events = [event];
        let write = Append {
            stream,
            expected: Expected::Version(version),
            context: &self.context,
            events: &events,
        };
        if account.is_none() && !is_ending {
            return Ok(append(&mut self.db.session().await?, write).await?);
        }
        let key = is_ending.then(|| closing::key(kind, id));
        if let Some(stored) = self.try_once(write, account, key.as_deref()).await? {
            return Ok(stored);
        }
        let key = key.unwrap_or_default();
        let epoch = |why: String| conflict(&format!("Configuration epoch: Identity writer {why}"));
        let closure = closing::drive(self.db, self.marketplace, &key).await?;
        if !closure.pending.is_empty() {
            let status = match closure.status {
                Status::Open => "OPEN",
                Status::Pending => "PENDING",
                Status::Blocked => "BLOCKED",
            };
            return Err(epoch(format!("{status}: {key}; retry after closure")));
        }
        let again = self.try_once(write, account, Some(&key)).await?;
        again.ok_or_else(|| epoch("PENDING: closure changed during retry".into()))
    }

    /// One transaction. None when others have to be asked first: then it leaves only that.
    async fn try_once(
        &self,
        write: Append<'_>,
        account: Option<&str>,
        key: Option<&str>,
    ) -> Result<Option<Vec<Stored>>, Ended> {
        let mut session = self.db.session().await?;
        changes::begin(&mut session).await?;
        match self.work(&mut session, write, account, key).await {
            Ok(None) => {
                session.batch(TAKE_BACK).await?;
                closing::begin(self.db, &mut session, key.unwrap_or_default()).await?;
                session.commit().await?;
                Ok(None)
            }
            Ok(stored) => {
                session.commit().await?;
                Ok(stored)
            }
            Err(ended) => {
                // A connection that cannot roll back is closed, which does.
                let _ = session.rollback().await;
                Err(ended)
            }
        }
    }

    async fn work(
        &self,
        session: &mut Session,
        write: Append<'_>,
        account: Option<&str>,
        key: Option<&str>,
    ) -> Result<Option<Vec<Stored>>, Ended> {
        if let Some(account) = account {
            let scope = changes::account_scope(&self.context.tenant_id, account);
            changes::hold(session, &scope).await?;
        }
        session.batch(KEEP).await?;
        if let Some(key) = key
            && !closing::close(self.db, session, key).await?
        {
            return Ok(None);
        }
        Ok(Some(append(session, write).await?))
    }
}

/// Whether a text of it holds what no column takes.
fn holds_null(value: &Value) -> bool {
    match value {
        Value::String(text) => text.contains('\0'),
        Value::Array(values) => values.iter().any(holds_null),
        Value::Object(fields) => fields.values().any(holds_null),
        _ => false,
    }
}

/// A field that has to be text. The TypeScript fails at anything else.
pub fn text<'a>(body: &'a Value, name: &str) -> Result<&'a str, Ended> {
    let text = body[name].as_str();
    text.ok_or_else(|| refused(&format!("{name} must be text.")))
}

/// The same of one that may be left out or null.
pub fn text_or<'a>(body: &'a Value, name: &str, usual: &'a str) -> Result<&'a str, Ended> {
    if body[name].is_null() {
        Ok(usual)
    } else {
        text(body, name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn status(ended: Ended) -> Option<(u16, String)> {
        let answer = ended.answer().ok()?;
        Some((answer.status.as_u16(), answer.body.to_string()))
    }

    #[test]
    fn who_comes_second_is_told_and_what_broke_is_not() {
        let (_, overtaken) = status(StoreError::Conflict.into()).unwrap();
        let told = format!(r#"{{"error":{{"code":"conflict","message":"{OVERTAKEN}"}}}}"#);
        assert_eq!(overtaken, told);
        let (code, stale) = status(Failure::NotClosing.into()).unwrap();
        assert_eq!(code, 409);
        assert!(stale.contains("Configuration epoch: not CLOSING"));
        for ended in [
            StoreError::History.into(),
            DbError::Lost.into(),
            Failure::Db(DbError::Lost).into(),
            owners::Invalid.into(),
        ] {
            assert_eq!(status(ended), None);
        }
    }

    #[test]
    fn a_field_is_text_or_refused() {
        let body = json!({ "a": "x", "b": 1, "c": null });
        assert_eq!(text(&body, "a"), Ok("x"));
        assert_eq!(text_or(&body, "c", "y"), Ok("y"));
        assert_eq!(text_or(&body, "d", "y"), Ok("y"));
        for (name, told) in [
            ("b", text_or(&body, "b", "y")),
            ("c", text(&body, "c")),
            ("d", text(&body, "d")),
        ] {
            assert_eq!(told, Err(refused(&format!("{name} must be text."))));
        }
        assert!(text(&json!([]), "a").is_err());
    }

    #[test]
    fn a_nul_is_found_wherever_it_is() {
        assert!(holds_null(&json!({ "a": [{ "b": "x\0" }] })));
        assert!(!holds_null(&json!({ "a": [{ "b": "x" }], "c": 0 })));
    }
}
