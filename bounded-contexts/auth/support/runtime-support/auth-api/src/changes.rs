//! How a sign-in begins, ends or goes over to another account: `decideSession` of
//! `features/sessions/domain/domain.ts`, and the transaction of `features/sessions/api/owner-epochs.ts` that
//! stores it. What it begins with is in `starting.rs`.
//!
//! Marketplace puts a listing on sale by a grant that rests on the sign-in of whoever asked for it. So before a
//! sign-in goes over to another account, every store that holds one says that it takes none any more. While one has
//! not, only that the grants are closing is kept, and nothing else has changed. An end waits for nobody: it is
//! stored together with that, and the grants are closed after it.

use crate::{NAME, SIGNED_OUT, choosing, starting};
use chase_sets_api_mounts::{
    Answer, Caller, Commits, Failed,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::{OwnSession, generation};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, Trace, Type,
    append_all, column, read_stream,
};
use chase_sets_owner_writes::{
    Consumer, Created, Creation, Epochs, Failure, Route, Status, Step, lock, resident, transaction,
};
use http::StatusCode;
use serde_json::{Value, json};

/// The only other store that is given grants of a sign-in.
pub const MARKETPLACE: &str = "marketplace";

/// What is written after it can be taken back while the key stays locked.
const KEEP: &str = "SAVEPOINT session_work";
const TAKE_BACK: &str = "ROLLBACK TO SAVEPOINT session_work";
const FIRST: &str = "SELECT event_type, stream_version FROM event_store_events \
    WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";
const UNMADE: Failure = Failure::Epoch(std::borrow::Cow::Borrowed(
    "Auth canonical Session creation unavailable",
));

/// `lockSignInCredentials`: whoever changes how a person signs in has both to the end of the transaction.
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1 || $2::text, 0))";
/// What somebody who removes a passkey has alone.
const LOCKS: [&str; 2] = ["auth_password_change:", "auth_passkey_removal:"];
/// `requireLiveSession`: a sign-in that ends waits for this, and one that has ended is seen after it.
const HEAD: &str = "SELECT 1 FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
/// `isSessionLive`. By the clock, because this may have waited for a change that ended it.
const LIVE: &str = "SELECT 1 FROM identity_session_tokens AS tokens \
    JOIN event_store_events AS started ON started.stream_id = $1 AND started.stream_version = 1 \
    WHERE tokens.session_id = $2 AND tokens.expires_at > clock_timestamp() \
        AND started.payload->>'userId' = $3 \
        AND NOT EXISTS (SELECT 1 FROM event_store_events AS ended WHERE ended.stream_id = $1 \
            AND ended.event_type IN ('auth.session.revoked', 'auth.session.expired')) \
        AND COALESCE((started.payload->>'sessionGeneration')::bigint, 0) = COALESCE( \
            (SELECT max((advanced.payload->>'sessionGeneration')::bigint) \
                FROM event_store_events AS advanced WHERE advanced.stream_id = $4), 0)";
/// `isEndedByFirstProof`
const PROVEN_SINCE: &str = "SELECT 1 FROM auth_first_contact_proofs WHERE user_id = $1 \
    AND ended_earlier AND ($2::text::timestamptz IS NULL OR proven_at >= $2::text::timestamptz)";
const SETTLE: &str = "UPDATE auth_first_contact_proofs SET settled_at = now() \
    WHERE user_id = $1 AND settled_at IS NULL";
/// `consumeAccountSelectionToken`: whoever is first uses it up.
pub const USE_UP: &str = "UPDATE identity_account_selection_tokens SET consumed_at = now() \
    WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()";
/// `SESSION_TOKEN_UPSERT_SQL`
const KEEP_TOKEN: &str = "INSERT INTO identity_session_tokens \
        (session_id, token_hash, expires_at, created_at, updated_at) \
    VALUES ($1, $2, $3::text::timestamptz, clock_timestamp(), now()) \
    ON CONFLICT (session_id) DO UPDATE SET token_hash = $2, expires_at = $3::text::timestamptz, \
        revision = identity_session_tokens.revision + 1, updated_at = now()";
const RECORDED: &str = "SELECT to_char(recorded_at AT TIME ZONE 'UTC', \
        'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
    FROM event_store_events WHERE stream_id = $1 AND stream_version = 1";

pub const STARTED: &str = "auth.session.started";
const SWITCHED: &str = "auth.session.account-switched";
const REVOKED: &str = "auth.session.revoked";
const EXPIRED: &str = "auth.session.expired";

pub const NOT_ACTIVE: &str = "This session is no longer active.";
pub const ACCOUNT_REQUIRED: &str = "Choose an account to switch to.";
pub const ACCOUNT_UNAVAILABLE: &str = "This session cannot switch to that account.";
pub const ACCOUNT_CURRENT: &str = "This session is already using that account.";
/// What the store says of a version that is not the last any more.
pub const OVERTAKEN: &str = "Expected stream version does not match current version.";

/// `SessionRefusalCode`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refused {
    NotActive,
    AccountRequired,
    AccountUnavailable,
    AccountCurrent,
}

/// Why nothing was changed, or why nobody knows whether it was.
#[derive(Debug, PartialEq)]
pub enum Ended {
    /// The sign-in is not one this can be done to.
    Refused(Refused),
    /// Somebody else was first, or others still hold grants that rest on it.
    Conflict(String),
    /// Its end was asked for and nobody answered, so it may be stored. Said in the words of a conflict.
    Unconfirmed(String),
    /// What it rests on was ended by the first proof of an address or a number: `SignInEndedError`.
    Over,
    /// Their own sign-in ended before the change they asked for was made: `SessionEndedError`.
    SignedOut,
    /// Not somebody who may use the page they signed in for: `AdminWorkspaceEligibilityError`.
    NotEligible,
    /// Nothing says that the sign-in began. No writer of Auth leaves one like that.
    NotBegun,
    Failed(Failed),
}

impl Ended {
    pub fn answer(self) -> Result<Answer, Failed> {
        let (status, code, message) = match self {
            Self::Refused(Refused::NotActive) => {
                (StatusCode::CONFLICT, "session_not_active", NOT_ACTIVE)
            }
            Self::Refused(Refused::AccountRequired) => (
                StatusCode::BAD_REQUEST,
                "validation_failed",
                ACCOUNT_REQUIRED,
            ),
            Self::Refused(Refused::AccountUnavailable) => (
                StatusCode::BAD_REQUEST,
                "session_account_unavailable",
                ACCOUNT_UNAVAILABLE,
            ),
            Self::Refused(Refused::AccountCurrent) => (
                StatusCode::CONFLICT,
                "session_account_current",
                ACCOUNT_CURRENT,
            ),
            Self::Conflict(why) => {
                return Ok(Answer::error(StatusCode::CONFLICT, "conflict", &why));
            }
            Self::Unconfirmed(why) => {
                return Ok(Answer::error(StatusCode::CONFLICT, "conflict", &why).unconfirmed());
            }
            Self::Over => return Ok(over()),
            Self::SignedOut => (
                StatusCode::UNAUTHORIZED,
                "authentication_required",
                SIGNED_OUT,
            ),
            Self::NotEligible => return Ok(choosing::denied()),
            Self::NotBegun => return Err(Failed("a sign-in that never began".into())),
            Self::Failed(failed) => return Err(failed),
        };
        Ok(Answer::error(status, code, message))
    }
}

/// `signInEnded`
pub fn over() -> Answer {
    let (code, why) = ("sign_in_ended", starting::OVER);
    Answer::error(StatusCode::UNAUTHORIZED, code, why)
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
            StoreError::Conflict => Self::Conflict(OVERTAKEN.into()),
            error => Self::Failed(error.into()),
        }
    }
}

/// Every error of an epoch is a conflict to the error handler: `ConfigurationEpochError`.
impl From<Failure> for Ended {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Db(error) => error.into(),
            Failure::TimedOut(Step::Commit) => Self::Unconfirmed(failure.to_string()),
            failure => Self::Conflict(failure.to_string()),
        }
    }
}

/// What is asked of a sign-in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Command<'a> {
    Revoke,
    /// The account as the request names it, whatever that is.
    Switch(&'a Value),
}

/// `SessionState`, as far as a change looks at it.
#[derive(Clone, Debug, PartialEq)]
struct State {
    is_started: bool,
    status: &'static str,
    account: Value,
    accounts: Value,
}

/// A history no writer of Auth leaves.
fn unread() -> Failed {
    Failed("the stream of a sign-in cannot be read".into())
}

impl State {
    /// `evolveSession` over the whole stream.
    fn of(history: &[Stored]) -> Result<Self, Failed> {
        let mut state = Self {
            is_started: false,
            status: "active",
            account: Value::Null,
            accounts: json!([]),
        };
        for event in history {
            state.take(&event.kind, &event.payload)?;
        }
        Ok(state)
    }

    fn take(&mut self, kind: &str, payload: &Value) -> Result<(), Failed> {
        match kind {
            STARTED => {
                *self = Self {
                    is_started: true,
                    status: "active",
                    account: payload["accountId"].clone(),
                    accounts: payload["availableAccountIds"].clone(),
                }
            }
            SWITCHED => self.account = payload["accountId"].clone(),
            REVOKED => self.status = "revoked",
            EXPIRED => self.status = "expired",
            _ => return Err(unread()),
        }
        Ok(())
    }

    /// `decideSession`. None when it is as asked already.
    fn decide(&self, command: Command<'_>) -> Result<Option<NewEvent>, Ended> {
        if !self.is_started {
            return Err(Ended::NotBegun);
        }
        if command == Command::Revoke && self.status == "revoked" {
            return Ok(None);
        }
        if self.status != "active" {
            return Err(Ended::Refused(Refused::NotActive));
        }
        let (kind, payload) = match command {
            Command::Revoke => (REVOKED, json!({})),
            Command::Switch(account) => {
                if account.as_str().is_none_or(str::is_empty) {
                    return Err(Ended::Refused(Refused::AccountRequired));
                }
                if !self
                    .accounts
                    .as_array()
                    .ok_or_else(unread)?
                    .contains(account)
                {
                    return Err(Ended::Refused(Refused::AccountUnavailable));
                }
                if self.account == *account {
                    return Err(Ended::Refused(Refused::AccountCurrent));
                }
                (SWITCHED, json!({ "accountId": account }))
            }
        };
        Ok(Some(NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        }))
    }
}

/// What a sign-in rests on: a person, and when they began to say who they are, by the clock of the database. A
/// first proof that was recorded after it ended it. Without a time any did. Where they choose an account, the hash
/// of what they were given for it, which is used up with the write that rests on it.
#[derive(Clone, Copy, Debug)]
pub struct Evidence<'a> {
    pub user: &'a str,
    pub since: Option<&'a str>,
    pub selection: Option<&'a str>,
    /// Whether it is that of the first proof itself, once all from before it has ended.
    pub settles: bool,
}

impl Evidence<'_> {
    /// `isEndedByFirstProof`, before anything is stored elsewhere. Whoever stores a sign-in asks again.
    pub async fn has_ended(self, db: &Pool) -> Result<bool, Failed> {
        let of = [Bind::Text(self.user), Bind::Maybe(self.since)];
        Ok(!rows::all(db, PROVEN_SINCE, &of).await?.is_empty())
    }

    /// `requireStandingEvidence`, in the transaction that writes what rests on it.
    pub async fn stands(self, session: &mut Session) -> Result<(), Ended> {
        hold(session, self.user).await?;
        let of = [
            (&self.user as _, Type::TEXT),
            (&self.since as _, Type::TEXT),
        ];
        let proven = session.query(PROVEN_SINCE, &of).await.map_err(late)?;
        if !proven.is_empty() {
            return Err(Ended::Over);
        }
        if let Some(selection) = self.selection {
            let used = session.execute(USE_UP, &[(&selection, Type::TEXT)]).await;
            if used.map_err(late)? == 0 {
                return Err(Ended::Over);
            }
        }
        if self.settles {
            let settled = session.execute(SETTLE, &[(&self.user, Type::TEXT)]).await;
            settled.map_err(late)?;
        }
        Ok(())
    }
}

/// What lets its owner in, as the table keeps it.
#[derive(Clone, Copy, Debug)]
pub struct Token<'a> {
    pub hash: &'a str,
    pub expires_at: &'a str,
    pub evidence: Evidence<'a>,
}

/// What is written once nobody relies on the sign-in as it was.
#[derive(Clone, Copy)]
enum Work<'a> {
    Append(Append<'a>),
    /// Of the sign-in with this id.
    Token(&'a str, Token<'a>),
}

impl Work<'_> {
    /// Whether it does nothing but end a sign-in, which waits for nobody.
    fn ends(&self) -> bool {
        match self {
            Self::Append(write) => ends(write.events),
            Self::Token(..) => false,
        }
    }
}

/// A step that the server cut off settles nothing, as one that this host cut off.
pub fn late(error: DbError) -> Ended {
    match error {
        DbError::Refused(code) if code == "57014" || code == "55P03" => {
            Failure::TimedOut(Step::Query).into()
        }
        error => error.into(),
    }
}

/// Waits until nobody else changes how a person signs in, and lets nobody else to the end of the transaction.
pub async fn hold(session: &mut Session, user: &str) -> Result<(), Ended> {
    for lock in LOCKS {
        let of = [(&lock as _, Type::TEXT), (&user as _, Type::TEXT)];
        session.query(LOCK, &of).await.map_err(late)?;
    }
    Ok(())
}

/// `requireLiveSession`: whether this sign-in of theirs lasts still, in the transaction that changes how they sign
/// in. The stream comes first and what `hold` takes after it: whoever ends a sign-in takes the first alone, and
/// whoever signs in the second alone.
pub async fn still_in(session: &mut Session, user: &str, id: &str) -> Result<(), Ended> {
    let stream = stream(id);
    let head = [(&stream as _, Type::TEXT)];
    session.query(HEAD, &head).await.map_err(late)?;
    hold(session, user).await?;
    let authority = generation::stream(user);
    let of = [stream.as_str(), id, user, authority.as_str()];
    let of = of.each_ref().map(|it| (it as _, Type::TEXT));
    let live = session.query(LIVE, &of).await.map_err(late)?;
    let is_live = !live.is_empty();
    is_live.then_some(()).ok_or(Ended::SignedOut)
}

/// Changes the sign-in of one request.
pub struct Changes<'a> {
    pub db: &'a Pool,
    pub marketplace: &'a Pool,
    pub context: Context,
    pub commits: &'a Commits,
}

/// Whose events those are of somebody who ends a sign-in only because they hold its token.
pub fn context_of(own: OwnSession) -> Context {
    Context {
        tenant_id: own.tenant_id,
        performed_by_user_id: own.user_id,
        for_account_id: own.account_id,
        trace: None,
    }
}

/// Whose events those of a request are.
pub fn context(caller: &Caller, trace: Option<Trace>) -> Context {
    Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace,
    }
}

/// `createAuthBootstrapContext`: somebody who has yet to sign in.
pub fn nobody(trace: Option<Trace>) -> Context {
    Context {
        tenant_id: "tnt_identity".into(),
        performed_by_user_id: "usr_identity_system".into(),
        for_account_id: "acc_identity_system".into(),
        trace,
    }
}

impl Changes<'_> {
    /// Reads the sign-in, decides, and stores one event at the version it decided on. Who was first wins, and the
    /// other is told so.
    pub async fn carry_out(&self, id: &str, command: Command<'_>) -> Result<Answer, Ended> {
        let stream = stream(id);
        let history = read_stream(&mut self.db.session().await?, &stream, usize::MAX).await?;
        let mut state = State::of(&history)?;
        let mut version = history.len() as i64;
        if let Some(event) = state.decide(command)? {
            state.take(event.kind, &event.payload)?;
            let write = Append {
                stream: &stream,
                expected: Expected::Version(version),
                context: &self.context,
                events: &[event],
            };
            let key = key(id);
            let (stored, is_open) = self.store(&key, Work::Append(write)).await?;
            self.commits.record(NAME, &stored);
            version += stored.len() as i64;
            if is_open {
                self.close(&key).await;
            }
        }
        let told = json!({ "id": id, "version": version, "status": state.status });
        Ok(Answer::ok(told))
    }

    /// Stores the first event of a sign-in, unless the stream `guard` is past the version read of it. Nobody has
    /// a grant that rests on a sign-in yet to come, so there is nothing to close. Answers when it was recorded.
    pub async fn begin(
        &self,
        id: &str,
        (guard, version): (&str, i64),
        started: NewEvent,
    ) -> Result<String, Ended> {
        let stream = stream(id);
        let append = |stream, version, events| Append {
            stream,
            expected: Expected::Version(version),
            context: &self.context,
            events,
        };
        let events = [started];
        let appends = [append(guard, version, &[]), append(&stream, 0, &events)];
        let mut session = transaction::begin(self.db).await?;
        let done = async {
            resident(&mut session, NAME).await?;
            lock(&mut session, &key(id)).await?;
            let stored = append_all(&mut session, &appends).await?;
            let rows = session.query(RECORDED, &[(&stream, Type::TEXT)]).await;
            let rows = rows.map_err(late)?;
            let row = rows.first().ok_or_else(unread)?;
            Ok::<_, Ended>((stored, column::<String>(row, 0)?))
        };
        let done = done.await;
        let (stored, recorded) = transaction::finish(session, done).await?;
        let stored: Vec<Stored> = stored.into_iter().flatten().collect();
        self.commits.record(NAME, &stored);
        Ok(recorded)
    }

    /// Whether there is a sign-in with this id, or was.
    pub async fn is_begun(&self, id: &str) -> Result<bool, Ended> {
        let history = read_stream(&mut self.db.session().await?, &stream(id), usize::MAX).await?;
        Ok(!history.is_empty())
    }

    /// What somebody showed when they began this sign-in. None where there is no such one.
    pub async fn began_with(&self, id: &str) -> Result<Option<String>, Ended> {
        let first = read_stream(&mut self.db.session().await?, &stream(id), 1).await?;
        let first = first.first().filter(|first| first.kind == STARTED);
        let method = first.and_then(|first| first.payload["authenticationMethod"].as_str());
        Ok(method.map(str::to_owned))
    }

    /// Stores one event of a stream that nobody else knows of. Whoever asked is not told of it: the
    /// answer names no commit, as the TypeScript's does not.
    pub async fn quietly(&self, stream: &str, version: i64, event: NewEvent) -> Result<(), Ended> {
        let write = Append {
            stream,
            expected: Expected::Version(version),
            context: &self.context,
            events: &[event],
        };
        let mut session = transaction::begin(self.db).await?;
        let done = append_all(&mut session, &[write]).await;
        transaction::finish(session, done.map_err(Ended::from)).await?;
        Ok(())
    }

    /// `upsertSessionToken`: keeps what the owner of a sign-in is let in by.
    pub async fn keep(&self, id: &str, token: Token<'_>) -> Result<(), Ended> {
        self.store(&key(id), Work::Token(id, token)).await.map(drop)
    }

    /// `transaction`: once, and once more after those who hold grants were asked. Also says whether they are still
    /// to be asked.
    async fn store(&self, key: &str, work: Work<'_>) -> Result<(Vec<Stored>, bool), Ended> {
        if let Some(stored) = self.try_once(key, work).await? {
            return Ok(stored);
        }
        self.drive(key).await?;
        let again = self.try_once(key, work).await?;
        again.ok_or_else(|| waiting("PENDING during retry"))
    }

    /// One transaction. None when others have to be asked first: then it leaves only that.
    async fn try_once(
        &self,
        key: &str,
        work: Work<'_>,
    ) -> Result<Option<(Vec<Stored>, bool)>, Ended> {
        let mut session = transaction::begin(self.db).await?;
        let done = self.work(&mut session, key, work).await;
        transaction::finish(session, done).await
    }

    async fn work(
        &self,
        session: &mut Session,
        key: &str,
        work: Work<'_>,
    ) -> Result<Option<(Vec<Stored>, bool)>, Ended> {
        session.batch(KEEP).await?;
        let epochs = self.epochs(resident(session, NAME).await?, Vec::new())?;
        lock(session, key).await?;
        let closing = epochs.begin_closure(session, key).await?;
        let is_open = !closing.pending.is_empty();
        if !is_open || work.ends() {
            if !is_open {
                epochs.install_closure(session, key).await?;
            }
            let stored = match work {
                Work::Append(write) => append_all(session, &[write]).await?,
                Work::Token(id, token) => {
                    token.evidence.stands(session).await?;
                    let kept = [
                        (&id as _, Type::TEXT),
                        (&token.hash as _, Type::TEXT),
                        (&token.expires_at as _, Type::TEXT),
                    ];
                    session.execute(KEEP_TOKEN, &kept).await.map_err(late)?;
                    vec![]
                }
            };
            return Ok(Some((stored.into_iter().flatten().collect(), is_open)));
        }
        session.batch(TAKE_BACK).await?;
        let epochs = self.epochs(resident(session, NAME).await?, Vec::new())?;
        epochs.begin_closure(session, key).await?;
        Ok(None)
    }

    /// `closeEndedSession`: has the grants closed that rest on a sign-in that has ended. It has ended whatever comes
    /// of this, and what stays open is closed by the job `auth.session-closure-recovery`.
    async fn close(&self, key: &str) {
        let closed = async {
            let epochs = self.asking().await?;
            if !epochs.drive_closure(key).await?.pending.is_empty() {
                return Ok(());
            }
            let mut session = transaction::begin(self.db).await?;
            let done = epochs.install_closure(&mut session, key).await;
            transaction::finish(session, done.map(drop)).await
        };
        let _: Result<(), Failure> = closed.await;
    }

    /// Asks those who hold grants to close them. Nothing is held meanwhile.
    async fn drive(&self, key: &str) -> Result<(), Ended> {
        let closure = self.asking().await?.drive_closure(key).await?;
        if closure.pending.is_empty() {
            return Ok(());
        }
        let status = match closure.status {
            Status::Open => "OPEN",
            Status::Pending => "PENDING",
            Status::Blocked => "BLOCKED",
        };
        Err(waiting(&format!("{status}: {key}; retry after closure")))
    }

    /// The epochs with a way to those who hold grants.
    async fn asking(&self) -> Result<Epochs<FromStream>, Failure> {
        let own = named(self.db, NAME).await?;
        // Without a way to it the closing says that it could not be asked.
        let consumer = named(self.marketplace, MARKETPLACE).await.ok();
        let route = consumer.map(|consumer| Route {
            consumer,
            pool: self.marketplace.clone(),
        });
        self.epochs(own, route.into_iter().collect())
    }

    fn epochs(&self, own: Consumer, routes: Vec<Route>) -> Result<Epochs<FromStream>, Failure> {
        let incarnation = own.incarnation.clone();
        Epochs::new(self.db.clone(), incarnation, routes, FromStream(own))
    }
}

/// Whether a write does nothing but end a sign-in.
fn ends(events: &[NewEvent]) -> bool {
    !events.is_empty()
        && events
            .iter()
            .all(|event| [REVOKED, EXPIRED].contains(&event.kind))
}

fn waiting(why: &str) -> Ended {
    Ended::Conflict(format!("Configuration epoch: Auth Session writer {why}"))
}

/// Who the store of a database is. Auth takes the name it has, because a seeded database may hold several owners.
async fn named(db: &Pool, name: &str) -> Result<Consumer, Failure> {
    let mut session = transaction::begin(db).await?;
    let store = resident(&mut session, name).await;
    transaction::finish(session, store).await
}

/// `toSessionStreamId`
fn stream(id: &str) -> String {
    format!("auth.session-{id}")
}

/// What a grant names when it rests on a sign-in: `sessionOwnerKey`.
fn key(id: &str) -> String {
    format!("session/{id}")
}

/// `readCanonicalCreation`: a sign-in is as old as its first event, and so is its first epoch.
struct FromStream(Consumer);

impl Creation for FromStream {
    async fn read(&self, session: &mut Session, key: &str) -> Result<Option<Created>, Failure> {
        let id = key.strip_prefix("session/").ok_or(UNMADE)?;
        let rows = session.query(FIRST, &[(&stream(id), Type::TEXT)]).await?;
        let row = rows.first().ok_or(UNMADE)?;
        let (first, version): (&str, i64) = (column(row, 0)?, column(row, 1)?);
        if (first, version) != (STARTED, 1) {
            return Err(UNMADE);
        }
        Ok(Some(Created {
            source_incarnation: self.0.incarnation.clone(),
            key_creation_epoch: 0,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn started() -> Stored {
        let payload = json!({ "sessionId": "ses_1", "userId": "usr_1", "accountId": "acc_1",
            "availableAccountIds": ["acc_1", "acc_2"] });
        stored(STARTED, payload)
    }

    fn decided(rest: &[Stored], command: Command<'_>) -> Result<Option<Value>, Ended> {
        let history: Vec<Stored> = [started()].into_iter().chain(rest.to_vec()).collect();
        let event = State::of(&history)?.decide(command)?;
        Ok(event.map(|event| json!([event.kind, event.payload])))
    }

    #[test]
    fn a_sign_in_ends_once() {
        let revoked = Ok(Some(json!([REVOKED, {}])));
        assert_eq!(decided(&[], Command::Revoke), revoked);
        let switched = stored(SWITCHED, json!({ "accountId": "acc_2" }));
        assert_eq!(decided(&[switched], Command::Revoke), revoked);
        let over = stored(REVOKED, json!({}));
        assert_eq!(decided(&[over], Command::Revoke), Ok(None));
        let expired = stored(EXPIRED, json!({}));
        assert_eq!(
            decided(&[expired], Command::Revoke),
            Err(Ended::Refused(Refused::NotActive))
        );
    }

    #[test]
    fn a_sign_in_goes_over_to_an_account_it_has() {
        let to = |account: Value, rest: &[Stored]| decided(rest, Command::Switch(&account));
        assert_eq!(
            to(json!("acc_2"), &[]),
            Ok(Some(json!([SWITCHED, { "accountId": "acc_2" }])))
        );
        let switched = [stored(SWITCHED, json!({ "accountId": "acc_2" }))];
        assert!(to(json!("acc_1"), &switched).is_ok());
        for (account, rest, refused) in [
            (json!("acc_1"), &[][..], Refused::AccountCurrent),
            (json!("acc_2"), &switched[..], Refused::AccountCurrent),
            (json!("acc_3"), &[], Refused::AccountUnavailable),
            (json!(""), &[], Refused::AccountRequired),
            (Value::Null, &[], Refused::AccountRequired),
            (json!(["acc_2"]), &[], Refused::AccountRequired),
        ] {
            assert_eq!(to(account, rest), Err(Ended::Refused(refused)));
        }
        // Whether it is still there comes before what is asked of it.
        for kind in [REVOKED, EXPIRED] {
            let over = [stored(kind, json!({}))];
            assert_eq!(
                to(Value::Null, &over),
                Err(Ended::Refused(Refused::NotActive))
            );
        }
    }

    #[test]
    fn an_end_alone_waits_for_nobody() {
        let event = |kind| NewEvent {
            kind,
            payload: json!({}),
            metadata: Value::Null,
        };
        for (kinds, wanted) in [
            (&[][..], false),
            (&[REVOKED][..], true),
            (&[EXPIRED][..], true),
            (&[EXPIRED, REVOKED][..], true),
            (&[SWITCHED][..], false),
            (&[STARTED][..], false),
            (&[SWITCHED, REVOKED][..], false),
        ] {
            let events: Vec<NewEvent> = kinds.iter().copied().map(event).collect();
            assert_eq!(ends(&events), wanted, "{kinds:?}");
        }
    }

    #[test]
    fn a_history_that_is_none_of_a_sign_in_fails() {
        assert!(State::of(&[stored("auth.session.moved", json!({}))]).is_err());
        let none = State::of(&[]).unwrap();
        for command in [Command::Revoke, Command::Switch(&Value::Null)] {
            assert!(matches!(none.decide(command), Err(Ended::NotBegun)));
        }
    }

    #[test]
    fn what_each_end_is_answered() {
        let refused = |code: &str| StoreError::from(DbError::Refused(code.into()));
        for (ended, status, code) in [
            (
                Ended::Refused(Refused::NotActive),
                409,
                "session_not_active",
            ),
            (
                Ended::Refused(Refused::AccountRequired),
                400,
                "validation_failed",
            ),
            (
                Ended::Refused(Refused::AccountUnavailable),
                400,
                "session_account_unavailable",
            ),
            (
                Ended::Refused(Refused::AccountCurrent),
                409,
                "session_account_current",
            ),
            (StoreError::Conflict.into(), 409, "conflict"),
            // An append that waited too long.
            (refused("57014").into(), 409, "conflict"),
            (refused("55P03").into(), 409, "conflict"),
            (Failure::NotClosing.into(), 409, "conflict"),
            (waiting("PENDING during retry"), 409, "conflict"),
        ] {
            let told = ended.answer().unwrap();
            assert_eq!(told.status.as_u16(), status);
            assert_eq!(told.body["error"]["code"], code);
        }
        for ended in [
            Ended::NotBegun,
            Ended::from(DbError::Lost),
            StoreError::History.into(),
            Failure::Db(DbError::Lost).into(),
        ] {
            assert!(ended.answer().is_err());
        }
    }
}
