//! A change made under a name its caller chose, so that a caller who lost the answer can send it
//! again: `mutation-boundary.ts` and `execute` of `mutation-attempt.ts`.
//!
//! What a change stores, its events and the receipt of what it came to are one transaction. The same
//! name sent again is answered from the receipt, whichever host wrote it, so every digest here is
//! made of the same bytes.

use crate::{
    NAME,
    attempts::{self, fingerprint},
    digest, refused,
};
use chase_sets_api_mounts::{Answer, Body, Caller, Commits, Failed, coerce, rows};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Session, StoreError, Stored, ToSql,
    Trace, Type, append_all, append_at,
};
use chase_sets_owner_writes::{
    Failure, Finished, OwnerWrite, Write, close, drive, open, transaction,
};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Map, Value};
use std::borrow::Cow;

/// The header that names an attempt.
pub const NAMED: &str = "inventory-mutation-attempt";

pub const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
pub const RECEIPT: &str = "SELECT tenant_id, actor_user_id, account_id, \
    COALESCE(requesting_account_id, account_id) AS requesting_account_id, family, target_id, intent_hash, \
    fingerprint_version, receipt_version, status, result, result_hash \
    FROM inventory_mutation_attempts WHERE attempt_key = $1";
pub const ACCEPT: &str = "INSERT INTO inventory_mutation_attempts \
    (attempt_key, tenant_id, actor_user_id, account_id, family, target_id, fingerprint_version, intent_hash, \
        receipt_version, status, requesting_account_id) \
    VALUES ($1, $2, $3, $4, $5, $6, 1, $7, 1, 'accepted', $8)";
pub const COMPLETE: &str = "UPDATE inventory_mutation_attempts \
    SET status = 'succeeded', result = $2::text::jsonb, result_hash = $3, completed_at = now() \
    WHERE attempt_key = $1 AND status = 'accepted'";

pub const REFUSED: &str = "Inventory request was not accepted.";
pub const UNAUTHORIZED: &str = "Inventory mutation is not authorized.";
pub const ANOTHER: &str = "Inventory mutation attempt conflicts with its accepted intent.";
pub const UNPROVED: &str = "Inventory mutation receipt is unavailable; reconciliation is required.";
pub const UNCOMPLETED: &str = "Inventory mutation receipt could not be completed.";
pub const OVERTAKEN: &str = "Expected stream version does not match current version.";
pub const TIMED_OUT: &str =
    "Configuration epoch: participation query timed out; closure remains pending";
pub const PENDING: &str = "Inventory stock change pending; durable reservation invalidation must settle before application.";

/// The name of an attempt, as its caller wrote it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attempt(String);

impl Attempt {
    /// `attempt_key`: of the attempt itself, or of a part of it that has a receipt of its own.
    fn key(&self, path: &str) -> String {
        digest(&format!("{}\n{path}", self.0))
    }
}

/// `withInventoryMutationAttempt`: the attempt a caller names, if that is a name of one.
pub fn attempt(named: Option<String>) -> Option<Attempt> {
    named.filter(|name| attempts::is_attempt(name)).map(Attempt)
}

/// `inventoryMutationBoundary`: the body of a change and the name of the attempt, once neither says
/// anything that is not known. One answer stands for everything that is not.
pub async fn asked(
    body: Body,
    named: Option<String>,
    known: &[&str],
    is_accepted: impl FnOnce(&Map<String, Value>) -> bool,
) -> Result<(Attempt, Value), Answer> {
    let named = attempt(named);
    closed_body(body, |body| {
        named.filter(|_| closed(body, known).is_some_and(is_accepted))
    })
    .await
}

/// The body of a change, and what is made of one that says nothing unknown.
pub async fn closed_body<T>(
    body: Body,
    read: impl FnOnce(&Value) -> Option<T>,
) -> Result<(T, Value), Answer> {
    let refused = || {
        let code = "inventory_mutation_refused";
        Answer::error(StatusCode::BAD_REQUEST, code, REFUSED)
    };
    let body = body.read().await.map_err(|unread| {
        // One that is too large is told as such.
        if unread.status == StatusCode::PAYLOAD_TOO_LARGE {
            unread
        } else {
            refused()
        }
    })?;
    let body = coerce::parse(&body).ok_or_else(refused)?;
    Ok((read(&body).ok_or_else(refused)?, body))
}

/// `closedRequest`: an object that has no other fields.
pub fn closed<'a>(value: &'a Value, known: &[&str]) -> Option<&'a Map<String, Value>> {
    let fields = value.as_object()?;
    let is_known = |name: &String| known.contains(&name.as_str());
    fields.keys().all(is_known).then_some(fields)
}

/// Why a change was not made. Nothing of it is stored, but for what is unconfirmed.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop {
    /// It cannot be, and this is what the caller is told.
    Refused(Cow<'static, str>),
    /// Another change was first, or took too long.
    Overtaken(Cow<'static, str>),
    /// Its COMMIT got no answer in time, so it may be stored.
    Unconfirmed(Cow<'static, str>),
    /// Somebody decided something on what these streams say, which is settled first.
    Reserved(Vec<String>),
    /// It cannot be, and a message is not all the caller is told.
    Told(Box<Answer>),
    Failed(Failed),
}

impl Stop {
    pub fn refused(message: impl Into<Cow<'static, str>>) -> Self {
        Self::Refused(message.into())
    }

    /// What `errorHandler` makes of it.
    pub fn answer(self) -> Result<Answer, Failed> {
        match self {
            Self::Refused(message) => Ok(refused(&message)),
            Self::Reserved(_) => Ok(refused(PENDING)),
            Self::Overtaken(message) => {
                Ok(Answer::error(StatusCode::CONFLICT, "conflict", &message))
            }
            Self::Unconfirmed(message) => Ok(Self::Overtaken(message).answer()?.unconfirmed()),
            Self::Told(answer) => Ok(*answer),
            Self::Failed(failed) => Err(failed),
        }
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        match error {
            DbError::Refused(code) if code == "57014" || code == "55P03" => {
                Self::Overtaken(TIMED_OUT.into())
            }
            error => Self::Failed(error.into()),
        }
    }
}

impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::TimedOut(chase_sets_owner_writes::Step::Commit) => {
                Self::Unconfirmed(failure.to_string().into())
            }
            Failure::TimedOut(_) => Self::Overtaken(failure.to_string().into()),
            Failure::Conflict(message) => Self::Overtaken(message.into()),
            Failure::Db(error) => error.into(),
            failure => Self::Failed(Failed(failure.to_string())),
        }
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken(OVERTAKEN.into()),
            error => Self::Failed(error.into()),
        }
    }
}

/// A part of a change that has a receipt of its own.
pub struct Step<'a> {
    /// Where it is in the change: empty for the whole of it, else `/` and its name.
    pub path: &'a str,
    /// What kind of change it is, and of what.
    pub family: &'a str,
    pub target: &'a str,
    /// What was asked for: `normalizeInventoryMutationIntent`.
    pub intent: Value,
}

/// A change as it is tried until it is made or refused. Its caller does the work of each try anew:
///
/// ```ignore
/// loop {
///     let mut work = making.begin().await?;
///     let done = change(&mut work).await;
///     if let Some(done) = making.finish(work, done).await? {
///         return Ok(done);
///     }
/// }
/// ```
pub struct Making<'a> {
    db: &'a Pool,
    /// Where the requests are that may rest on a seller's stock.
    consumer: &'a Pool,
    writes: OwnerWrite<'a>,
    context: Context,
    /// The account that asks, which is the one it is made for but in a checkout.
    requesting: String,
    /// None where a change keeps its own account of what it came to, and then no step has a receipt.
    attempt: Option<&'a Attempt>,
    commits: &'a Commits,
    /// How often it may still be made anew because another change was first.
    repeats: u8,
    has_settled: bool,
}

impl<'a> Making<'a> {
    pub fn new(
        [db, consumer]: [&'a Pool; 2],
        caller: &Caller,
        trace: Option<Trace>,
        attempt: Option<&'a Attempt>,
        commits: &'a Commits,
        repeats: u8,
    ) -> Self {
        Self {
            db,
            consumer,
            writes: OwnerWrite::new(db, Some(consumer)),
            context: Context {
                tenant_id: caller.tenant_id.clone(),
                performed_by_user_id: caller.user_id.clone(),
                for_account_id: caller.account_id.clone(),
                trace,
            },
            requesting: caller.account_id.clone(),
            attempt,
            commits,
            repeats,
            has_settled: false,
        }
    }

    /// `withInventoryMutationTargetAccount`: a buyer's checkout changes a seller's stock.
    pub fn for_seller(mut self, seller: &str) -> Self {
        seller.clone_into(&mut self.context.for_account_id);
        self
    }

    pub async fn begin(&self) -> Result<Work<'a>, Stop> {
        Ok(Work {
            write: self.writes.begin().await?,
            context: self.context.clone(),
            requesting: self.requesting.clone(),
            attempt: self.attempt,
            stored: Vec::new(),
        })
    }

    /// Commits what went well, and takes back the rest. None is a change to be made once more, after
    /// what was in its way: `transaction` of `stock-reservations.ts`.
    pub async fn finish<T>(
        &mut self,
        work: Work<'a>,
        done: Result<T, Stop>,
    ) -> Result<Option<T>, Stop> {
        let Work { write, stored, .. } = work;
        match self.writes.finish(write, done).await {
            Ok(Finished::Done(done)) => {
                for stored in &stored {
                    self.commits.record(NAME, stored);
                }
                Ok(Some(done))
            }
            Ok(Finished::Again) => Ok(None),
            Err(Stop::Reserved(streams)) => self.settle(streams).await.map(|()| None),
            Err(Stop::Overtaken(why)) if why == OVERTAKEN && self.repeats > 0 => {
                self.repeats -= 1;
                Ok(None)
            }
            Err(stop) => Err(stop),
        }
    }

    /// Closes the streams to new decisions and settles those that were made. Only once: whatever
    /// comes in between then keeps the change from being made.
    async fn settle(&mut self, streams: Vec<String>) -> Result<(), Stop> {
        let mut session = transaction::begin(self.db).await?;
        let opened = open(&mut session, &streams).await;
        transaction::finish(session, opened).await?;
        if std::mem::replace(&mut self.has_settled, true) {
            return Err(Stop::Reserved(streams));
        }
        for stream in &streams {
            if !drive(self.db, Some(self.consumer), stream).await? {
                return Err(Stop::Reserved(streams));
            }
        }
        self.writes = OwnerWrite::new(self.db, Some(self.consumer));
        Ok(())
    }
}

/// Events for a stream that has `version` of them.
pub struct Adding {
    pub stream: String,
    pub version: i64,
    pub events: Vec<NewEvent>,
}

pub fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// The transaction a change is made in.
pub struct Work<'a> {
    write: Write,
    context: Context,
    requesting: String,
    attempt: Option<&'a Attempt>,
    stored: Vec<Vec<Stored>>,
}

impl Work<'_> {
    pub fn session(&mut self) -> &mut Session {
        &mut self.write.session
    }

    /// For whom it is made, and by whom.
    pub fn context(&self) -> &Context {
        &self.context
    }

    fn key(&self, step: &Step<'_>) -> Result<String, Failed> {
        let attempt = self
            .attempt
            .ok_or(Failed("a change without a name".into()))?;
        Ok(attempt.key(step.path))
    }

    /// What this came to when it was asked for before. None is the first time: then it is the caller's
    /// to do and to [`Self::complete`].
    pub async fn accept(&mut self, step: &Step<'_>) -> Result<Option<Value>, Stop> {
        let key = self.key(step)?;
        self.lock(&format!("inventory-attempt:{key}")).await?;
        let rows = self.write.session.query(RECEIPT, &[text(&key)]).await?;
        let intent = fingerprint(&step.intent);
        if let Some(row) = rows.first() {
            let row = node_row(row).map_err(|_| rows::unread())?;
            return told(row, &self.context, &self.requesting, step, &intent).map(Some);
        }
        let (tenant, account) = (&self.context.tenant_id, &self.context.for_account_id);
        let (family, target) = (step.family, step.target);
        let scope = format!("inventory-target:{tenant}:{account}:{family}:{target}");
        self.lock(&scope).await?;
        let whose = &self.context;
        let binds = [
            text(&key),
            text(&whose.tenant_id),
            text(&whose.performed_by_user_id),
            text(&whose.for_account_id),
            text(&family),
            text(&target),
            text(&intent),
            text(&self.requesting),
        ];
        self.write.session.execute(ACCEPT, &binds).await?;
        Ok(None)
    }

    /// Keeps what an accepted step came to.
    pub async fn complete(&mut self, step: &Step<'_>, result: &Value) -> Result<(), Stop> {
        let key = self.key(step)?;
        let (told, hash) = (js::stringify(result), fingerprint(result));
        let binds = [text(&key), text(&told), text(&hash)];
        if self.write.session.execute(COMPLETE, &binds).await? == 1 {
            Ok(())
        } else {
            Err(Stop::refused(UNCOMPLETED))
        }
    }

    /// Adds an event to a stream that has `version` of them, and answers how many it has now.
    pub async fn append(
        &mut self,
        stream: String,
        version: i64,
        event: NewEvent,
    ) -> Result<i64, Stop> {
        let events = vec![event];
        self.append_all(&[Adding {
            stream,
            version,
            events,
        }])
        .await?;
        Ok(version + 1)
    }

    /// [`Self::append`] of what happened at a time the event tells itself.
    pub async fn append_at(
        &mut self,
        stream: String,
        version: i64,
        event: NewEvent,
        at: &str,
    ) -> Result<i64, Stop> {
        let append = Append {
            stream: &stream,
            expected: Expected::Version(version),
            context: &self.context,
            events: &[event],
        };
        let stored = append_at(&mut self.write.session, append, at).await?;
        self.stored.push(stored);
        Ok(version + 1)
    }

    /// Adds events to several streams, and answers with what each was given.
    pub async fn append_all(&mut self, adding: &[Adding]) -> Result<&[Vec<Stored>], Stop> {
        let appends = adding.iter().map(|adding| Append {
            stream: &adding.stream,
            expected: Expected::Version(adding.version),
            context: &self.context,
            events: &adding.events,
        });
        let appends: Vec<_> = appends.collect();
        let stored = append_all(&mut self.write.session, &appends).await?;
        let before = self.stored.len();
        self.stored.extend(stored);
        Ok(&self.stored[before..])
    }

    /// Closes predicates to those who decide on them, and then event streams, before what they say is
    /// changed. Both in the order everybody locks them in.
    pub async fn fence(&mut self, predicates: &[String], streams: &[String]) -> Result<(), Stop> {
        self.write.enroll(predicates).await?;
        let reserved = close(&mut self.write.session, streams).await?;
        if reserved.is_empty() {
            Ok(())
        } else {
            Err(Stop::Reserved(reserved))
        }
    }

    /// Keeps everybody else who names the same out until the transaction ends.
    pub async fn lock(&mut self, scope: &str) -> Result<(), Stop> {
        self.write.session.query(LOCK, &[text(&scope)]).await?;
        Ok(())
    }
}

/// A text, or none, as a statement takes it.
pub fn text(text: &(dyn ToSql + Sync)) -> Param<'_> {
    (text, Type::TEXT)
}

/// The result a receipt holds, for whoever asked for the same.
fn told(
    mut row: Map<String, Value>,
    whose: &Context,
    requesting: &str,
    step: &Step<'_>,
    intent: &str,
) -> Result<Value, Stop> {
    let is = |column: &str, text: &str| row.get(column).and_then(Value::as_str) == Some(text);
    let is_theirs = is("tenant_id", &whose.tenant_id)
        && is("actor_user_id", &whose.performed_by_user_id)
        && is("account_id", &whose.for_account_id)
        && is("requesting_account_id", requesting);
    if !is_theirs {
        return Err(Stop::refused(UNAUTHORIZED));
    }
    let is_the_same = is("family", step.family)
        && is("target_id", step.target)
        && is("intent_hash", intent)
        && row["fingerprint_version"] == 1;
    if !is_the_same {
        return Err(Stop::refused(ANOTHER));
    }
    if !attempts::is_whole(&row)? {
        return Err(Stop::refused(UNPROVED));
    }
    Ok(row.remove("result").unwrap_or_default())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use chase_sets_api_mounts::Unread;
    use serde_json::json;

    pub const ID: &str = "6f1e0f0a-1b2c-4d3e-8f90-0a1b2c3d4e5f";

    #[test]
    fn only_a_commit_without_an_answer_leaves_a_change_unconfirmed() {
        use chase_sets_owner_writes::Step;
        for (step, is_unconfirmed) in [
            (Step::Connection, false),
            (Step::Query, false),
            (Step::Commit, true),
        ] {
            let failure = Failure::TimedOut(step);
            let words = failure.to_string();
            let answer = Stop::from(failure).answer().unwrap();
            assert_eq!(answer.status, StatusCode::CONFLICT);
            assert_eq!(answer.body["error"]["message"], words);
            assert_eq!(answer.is_unconfirmed(), is_unconfirmed);
        }
    }

    #[tokio::test]
    async fn a_change_that_says_anything_unknown_is_refused() {
        let ask = async |body: Result<&'static str, Unread>, name: Option<&str>| {
            let body = Body::new(async move { body.map(Into::into) });
            let named = name.map(str::to_owned);
            let asked = asked(body, named, &["a"], |body| body.get("a") != Some(&json!(0)));
            asked.await.map_err(|refused| {
                let code = refused.body["error"]["code"].as_str().unwrap().to_owned();
                (refused.status.as_u16(), code)
            })
        };
        let told = ask(Ok(r#"{"a":1}"#), Some(ID)).await;
        assert_eq!(told, Ok((Attempt(ID.into()), json!({ "a": 1 }))));
        let refused = Err((400, "inventory_mutation_refused".to_owned()));
        for (body, name) in [
            (Ok(r#"{"a":1,"b":1}"#), Some(ID)),
            (Ok(r#"{"a":0}"#), Some(ID)),
            (Ok(r#"{"a":1}"#), Some("1")),
            (Ok(r#"{"a":1}"#), None),
            (Ok("[]"), Some(ID)),
            (Ok("null"), Some(ID)),
            (Ok("{"), Some(ID)),
            (Ok(""), Some(ID)),
            (Err(Unread::Broken), Some(ID)),
        ] {
            assert_eq!(ask(body, name).await, refused, "{body:?} {name:?}");
        }
        let told = ask(Err(Unread::TooLarge), None).await;
        assert_eq!(told, Err((413, "payload_too_large".to_owned())));
    }

    /// The key is what `execute` makes of the same name, and the fingerprint what
    /// `inventoryMutationFingerprint` makes of the same intent.
    #[test]
    fn an_attempt_is_kept_where_the_typescript_looks_for_it() {
        let attempt = Attempt(ID.into());
        assert_eq!(attempt.key(""), digest(&format!("{ID}\n")));
        assert_eq!(attempt.key("/update"), digest(&format!("{ID}\n/update")));
        assert_ne!(Attempt(ID.to_uppercase()).key(""), attempt.key(""));
        assert_eq!(
            fingerprint(&json!({ "b": [1, null], "a": "x" })),
            digest("inventory-intent/v1\n{\"a\":\"x\",\"b\":[1,null]}")
        );
    }

    #[test]
    fn a_receipt_is_told_to_whoever_asked_for_the_same() {
        let whose = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            trace: None,
        };
        let step = Step {
            path: "",
            family: "location-update",
            target: "loc_1",
            intent: json!({}),
        };
        let result = json!({ "storageLocationId": "loc_1", "version": 2 });
        let row = |column: &str, value: Value| {
            let mut row = json!({
                "tenant_id": "tnt_1", "actor_user_id": "usr_1", "account_id": "acc_1",
                "requesting_account_id": "acc_1", "family": "location-update", "target_id": "loc_1",
                "intent_hash": "same", "fingerprint_version": 1, "receipt_version": 1, "status": "succeeded",
                "result": result, "result_hash": fingerprint(&result),
            });
            row[column] = value;
            told(
                row.as_object().unwrap().clone(),
                &whose,
                "acc_1",
                &step,
                "same",
            )
        };
        assert_eq!(row("status", "succeeded".into()), Ok(result.clone()));
        for (column, value, said) in [
            ("tenant_id", json!("tnt_2"), UNAUTHORIZED),
            ("actor_user_id", json!("usr_2"), UNAUTHORIZED),
            ("account_id", json!("acc_2"), UNAUTHORIZED),
            ("requesting_account_id", json!("acc_2"), UNAUTHORIZED),
            ("family", json!("location-archive"), ANOTHER),
            ("target_id", json!("loc_2"), ANOTHER),
            ("intent_hash", json!("other"), ANOTHER),
            ("fingerprint_version", json!(2), ANOTHER),
            ("receipt_version", json!(2), UNPROVED),
            ("status", json!("accepted"), UNPROVED),
            ("result", json!({}), UNPROVED),
        ] {
            assert_eq!(row(column, value), Err(Stop::refused(said)), "{column}");
        }
    }

    #[test]
    fn a_change_that_waited_too_long_or_came_second_can_be_sent_again() {
        let status = |stop: Stop| stop.answer().map(|answer| answer.status.as_u16());
        let refused = |code: &str| DbError::Refused(code.into());
        assert_eq!(status(refused("57014").into()), Ok(409));
        assert_eq!(status(StoreError::Conflict.into()), Ok(409));
        assert_eq!(status(Stop::refused(ANOTHER)), Ok(400));
        for failed in [
            Stop::from(refused("40P01")),
            DbError::Lost.into(),
            DbError::Unavailable.into(),
            StoreError::History.into(),
        ] {
            assert!(status(failed).is_err());
        }
    }
}
