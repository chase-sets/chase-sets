//! A change made without a key: `createAggregateCommandHandler` over the store of
//! `account-management/api/fences.ts`.
//!
//! It reads what it is about, decides, and stores one event at the version it decided on. Who was first
//! wins, and the other is told so. A caller who lost the answer has no way to ask what came of it.

use crate::{
    NAME,
    attempts::MOST,
    books::Book,
    changes::{self, KEEP, TAKE_BACK},
    closing,
    consents::Consent,
    fences::{self, Unsure},
    members::Member,
    owners::{self, Account, Invitation, Kind, Owner, Refused, User},
};
use chase_sets_api_mounts::{Answer, Body, Commits, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, append,
    append_all, read_stream, read_to_head,
};
use chase_sets_owner_writes::{Failure, Status, Step};
use http::StatusCode;
use serde_json::Value;

/// What the store says of a version that is not the last any more.
const OVERTAKEN: &str = "Expected stream version does not match current version.";

/// Why nothing was changed, or why nobody knows whether it was.
#[derive(Debug, PartialEq)]
pub enum Ended {
    Told(Answer),
    /// Nothing was changed, because a projection that has to be asked is behind.
    Unsure,
    Failed(Failed),
}

/// A request that cannot be done, and why: an `IdentityDomainError`.
pub fn refused(why: &str) -> Ended {
    let answer = Answer::error(StatusCode::BAD_REQUEST, "validation_failed", why);
    Ended::Told(answer)
}

fn conflict(why: &str) -> Ended {
    Ended::Told(overtaken(why))
}

fn overtaken(why: &str) -> Answer {
    Answer::error(StatusCode::CONFLICT, "conflict", why)
}

impl Ended {
    /// Whether somebody else changed the same first, so that it can be decided again.
    pub fn is_overtaken(&self) -> bool {
        *self == conflict(OVERTAKEN)
    }

    pub fn answer(self) -> Result<Answer, Failed> {
        match self {
            Self::Told(answer) => Ok(answer),
            Self::Unsure => Err(Failed("an identity projection cannot be believed".into())),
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
            Failure::TimedOut(Step::Commit) => {
                Self::Told(overtaken(&failure.to_string()).unconfirmed())
            }
            failure => conflict(&failure.to_string()),
        }
    }
}

impl From<owners::Invalid> for Ended {
    fn from(_: owners::Invalid) -> Self {
        Self::Failed(Failed("an identity stream cannot be read".into()))
    }
}

impl From<Unsure> for Ended {
    fn from(unsure: Unsure) -> Self {
        match unsure {
            Unsure::Behind => Self::Unsure,
            Unsure::Failed(failed) => Self::Failed(failed),
        }
    }
}

/// Of the names somebody gives. Why anything else is refused is said where it is decided.
impl From<Refused> for Ended {
    fn from(refused: Refused) -> Self {
        match refused {
            Refused::Missing(needed) => {
                Answer::new(StatusCode::BAD_REQUEST, changes::missing(needed)).into()
            }
            Refused::Unsafe(why) => Answer::refused(StatusCode::BAD_REQUEST, why, None).into(),
            _ => Self::Failed(Failed("a change is refused without a reason".into())),
        }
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

told!(Account Account, User User, Invitation Invitation, Membership Member, Book Book);

impl Told for Consent {
    const KIND: Kind = Kind::Consent;
    fn of(owner: &Owner) -> Option<&Self> {
        match owner {
            Owner::Consent(told) => Some(told),
            _ => None,
        }
    }
}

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

/// What has to be so still when an event is stored: `enforceLegacyEligibility`.
#[derive(Clone, Copy)]
enum Needs<'a> {
    Nothing,
    /// This account has another owner, or is closed.
    AnotherOwner(&'a str),
    /// This consent counts, for whom and to which policy it is, and in which account it was given.
    IsCurrent(&'a str, [&'a str; 3], &'a str),
}

/// What one transaction stores, and what it holds and asks before.
#[derive(Clone, Copy)]
struct Work<'a> {
    write: Append<'a>,
    scope: Option<&'a Value>,
    needs: Needs<'a>,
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
        let all = |told: &T| Ok(decide(told)?.into_iter().collect());
        self.carry_out_all(id, all).await
    }

    /// The same of a command that stores several events, or none.
    pub async fn carry_out_all<T: Told>(
        &self,
        id: &str,
        decide: impl FnOnce(&T) -> Result<Vec<NewEvent>, Ended>,
    ) -> Result<Done, Ended> {
        let stream = T::KIND.stream(id);
        let history = read_stream(&mut self.db.session().await?, &stream, usize::MAX).await?;
        let mut owner = Owner::of(T::KIND, id, history.iter())?;
        let version = history.len() as i64;
        let events = decide(T::of(&owner).ok_or(owners::Invalid)?)?;
        if events.is_empty() {
            return Ok(Done { owner, version });
        }
        if events.iter().any(|event| holds_null(&event.payload)) {
            return Err(refused("The request holds the character NUL."));
        }
        let is_owner_lost = matches!(&owner, Owner::Membership(member) if events.iter().any(|it| member.is_owner_lost_in(it)));
        // What no history may hold is not stored, or nothing more could be decided on this one.
        let by = &self.context.performed_by_user_id;
        for event in &events {
            let taken = owner.take(id, event.kind, &event.payload, by);
            taken.map_err(|_| refused("The request holds a text that is too long."))?;
        }
        let needs = match &owner {
            Owner::Membership(member) if is_owner_lost => {
                Needs::AnotherOwner(member.account().ok_or(owners::Invalid)?)
            }
            Owner::Consent(consent) => {
                let about = consent.about().ok_or(owners::Invalid)?;
                Needs::IsCurrent(id, about, consent.account().ok_or(owners::Invalid)?)
            }
            _ => Needs::Nothing,
        };
        let write = Append {
            stream: &stream,
            expected: Expected::Version(version),
            context: &self.context,
            events: &events,
        };
        let stored = self.store(&owner, id, write, needs).await?;
        self.commits.record(NAME, &stored);
        let version = version + stored.len() as i64;
        Ok(Done { owner, version })
    }

    /// `append`: what depends on an account or a consent waits for others who change that too, and whoever
    /// holds a grant that rests on what changes is asked first.
    async fn store(
        &self,
        owner: &Owner,
        id: &str,
        write: Append<'_>,
        needs: Needs<'_>,
    ) -> Result<Vec<Stored>, Ended> {
        let tenant = &self.context.tenant_id;
        let scope = match (owner, needs) {
            (Owner::Account(_), _) => Some(changes::account_scope(tenant, id)),
            (Owner::Membership(member), _) => {
                let account = member.account();
                account.map(|account| changes::account_scope(tenant, account))
            }
            (_, Needs::IsCurrent(_, about, _)) => Some(changes::consent_scope(tenant, about)),
            _ => None,
        };
        let kind = match owner {
            Owner::Account(_) => Kind::Account,
            Owner::Membership(_) => Kind::Membership,
            _ => Kind::User,
        };
        let is_ending = write.expected != Expected::Version(0)
            && write
                .events
                .iter()
                .any(|it| closing::ENDING.contains(&it.kind));
        if scope.is_none() && !is_ending {
            return Ok(append(&mut self.db.session().await?, write).await?);
        }
        let work = Work {
            write,
            scope: scope.as_ref(),
            needs,
        };
        let key = is_ending.then(|| closing::key(kind, id));
        if let Some(stored) = self.try_once(work, key.as_deref()).await? {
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
        let again = self.try_once(work, Some(&key)).await?;
        again.ok_or_else(|| epoch("PENDING: closure changed during retry".into()))
    }

    /// One transaction. None when others have to be asked first: then it leaves only that.
    async fn try_once(
        &self,
        work: Work<'_>,
        key: Option<&str>,
    ) -> Result<Option<Vec<Stored>>, Ended> {
        let mut session = self.db.session().await?;
        changes::begin(&mut session).await?;
        match self.work(&mut session, work, key).await {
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
        work: Work<'_>,
        key: Option<&str>,
    ) -> Result<Option<Vec<Stored>>, Ended> {
        if let Some(scope) = work.scope {
            changes::hold(session, scope).await?;
        }
        session.batch(KEEP).await?;
        let account = self.needed(session, work.needs).await?;
        if let Some(key) = key
            && !closing::close(self.db, session, key).await?
        {
            return Ok(None);
        }
        let mut writes = vec![work.write];
        if let Some((stream, version)) = &account {
            writes.push(Append {
                stream,
                expected: Expected::Version(*version),
                context: &self.context,
                events: &[],
            });
        }
        let stored = append_all(session, &writes).await?;
        Ok(Some(stored.into_iter().flatten().collect()))
    }

    /// Whether it is so, and the stream and version of the account that may not change until then.
    async fn needed(
        &self,
        session: &mut Session,
        needs: Needs<'_>,
    ) -> Result<Option<(String, i64)>, Ended> {
        match needs {
            Needs::Nothing => Ok(None),
            Needs::AnotherOwner(account) => {
                let stream = Kind::Account.stream(account);
                let history = read_to_head(session, &stream, MOST).await?;
                let status = owners::account(account, &self.context.tenant_id, &history)?;
                let is_closed = status.ok_or(owners::Invalid)? == "closed";
                if !is_closed && fences::owners_of(session, account).await? <= 1 {
                    return Err(conflict("last-active-owner"));
                }
                Ok(Some((stream, history.len() as i64)))
            }
            Needs::IsCurrent(id, about, account) => {
                let current = fences::current_consent(session, about, account).await?;
                if current.first().is_none_or(|current| current != id) {
                    return Err(conflict("current-consent"));
                }
                Ok(None)
            }
        }
    }
}

/// The body of a request, as JSON.
pub async fn json_of(body: Body) -> Result<Value, Ended> {
    let body = body.read().await?;
    let body = coerce::parse(&body);
    body.ok_or_else(|| Failed("a body that is not JSON".into()).into())
}

/// Whether a text of it holds what no column takes.
pub fn holds_null(value: &Value) -> bool {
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
        assert!(Ended::from(StoreError::Conflict).is_overtaken());
        assert!(!Ended::from(Failure::NotClosing).is_overtaken());
        for (step, is_unconfirmed) in [(Step::Query, false), (Step::Commit, true)] {
            let answer = Ended::from(Failure::TimedOut(step)).answer().unwrap();
            assert_eq!(answer.status, StatusCode::CONFLICT);
            assert_eq!(answer.is_unconfirmed(), is_unconfirmed);
        }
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
