//! What a bounded context hands the native API host: its routes, who may call each, what a read may
//! have to wait for, and the handlers behind them. It names no web framework, so a context's routes
//! can be tested without one. README.md says what a request has passed when a handler runs.

mod address;
pub mod agent_answers;
pub mod agent_tools;
mod applied;
mod asking;
pub mod coerce;
mod commits;
pub mod csv;
mod feed;
mod file;
pub mod form;
mod freshness;
mod handled;
#[cfg(test)]
mod incumbent_tests;
pub mod instant;
pub mod job_events;
pub mod launch;
mod limits;
pub mod money;
pub mod origin;
mod page;
pub mod product_selection;
mod query;
mod reaction;
pub mod reports;
mod route_waits;
pub mod rows;
pub mod sites;

pub use address::{TRUSTED, nearest_address};
pub use asking::{AskedRoute, Asker, Question, Told};
pub use bytes::Bytes;
pub use commits::Commits;
pub use feed::{Feed, Next, Readers, Steps};
pub use file::{File, Rest};
pub use freshness::{
    Audit, Patience, Pending, Projection, READ_AFTER_WRITE, Subscription, Unfresh, Waited, Waits,
    has_caught_up, have_reached, receipt_of, wait,
};
pub use handled::{HandledEventWaits, lists_handled_events};
pub use limits::{Limit, Limiter, Limits};
pub use page::Page;
pub use query::Query;
pub use reaction::{Reaction, Reader};

use chase_sets_event_store::{
    DbError, Pool, StoreError, Trace,
    room::{Most, Sizes},
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use serde_json::{Value, json};
use std::{
    any::{Any, TypeId},
    collections::HashMap,
    fmt,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, PoisonError},
};

/// Who may call a route. Settled before a read waits and before a body is read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Access {
    /// Anyone. No credential is looked at. The handler applies the route's own limits before it
    /// reads the body.
    Open,
    /// Anyone. The handler learns who calls where a current session or grant says so, and refuses
    /// for itself: for a route that looks for what was asked before it looks at the caller.
    Optional,
    /// A caller with a current session or grant, and an account.
    SignedIn,
    /// A signed-in caller whose current permissions include this one.
    Permission(&'static str),
    /// A signed-in caller whose current permissions include at least one of these.
    AnyOf(&'static [&'static str]),
    /// A signed-in caller whose current permissions include every one of these.
    AllOf(&'static [&'static str]),
}

impl Access {
    /// Whether it lets this caller through.
    pub fn is_for(&self, caller: Option<&Caller>) -> bool {
        let may = |caller: &Caller| match self {
            Self::Open | Self::Optional | Self::SignedIn => true,
            Self::Permission(permission) => caller.may(permission),
            Self::AnyOf(permissions) => permissions.iter().any(|one| caller.may(one)),
            Self::AllOf(permissions) => permissions.iter().all(|one| caller.may(one)),
        };
        matches!(self, Self::Open | Self::Optional)
            || caller.is_some_and(|caller| !caller.account_id.is_empty() && may(caller))
    }
}

/// What a caller who is turned away reads beside the code. It is not the same on every route.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Refusals {
    pub signed_out: Option<&'static str>,
    pub forbidden: Option<&'static str>,
}

/// One route, and what a request passes before its handler runs.
#[derive(Debug, Eq, PartialEq)]
pub struct Rule {
    pub method: Method,
    /// `/api/collections/saved-lists/{listId}`. Its last part may be `{*name}`, which is the rest of a
    /// path however many parts that has, and at least one.
    pub path: &'static str,
    pub access: Access,
    pub refusals: Refusals,
    pub waits: Waits,
}

/// Requests the TypeScript API goes on answering although a rule of their own mount matches them:
/// `/payouts/forecast` beside `/payouts/{id}`, or `/payments/{id}` when it is asked for more.
#[derive(Debug, Eq, PartialEq)]
pub struct Relayed {
    pub method: Method,
    pub path: &'static str,
    /// Only the requests that ask this way.
    pub asked: Option<Asked>,
}

/// What sets some requests to a route apart from the others. It is settled before the caller is
/// known and before a body is read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Asked {
    /// The query gives this name this value.
    Query(&'static str, &'static str),
    /// This header is there, also when it says nothing.
    Header(&'static str),
    /// This header is not there.
    NoHeader(&'static str),
    /// The body is a form with files, as its content type says.
    Multipart,
    /// The body has more bytes than the host takes of it, or does not say how many it has.
    Larger(Most),
}

impl Asked {
    /// Whether a request asks this way a host whose answers hold as much as `sizes` say.
    pub fn by(self, query: Option<&str>, headers: &HeaderMap, sizes: Sizes) -> bool {
        match self {
            Self::Query(name, value) => Query::parse(query).get(name) == Some(value),
            Self::Header(name) => headers.contains_key(name),
            Self::NoHeader(name) => !headers.contains_key(name),
            Self::Multipart => {
                let kind = text_of(headers, "content-type");
                kind.is_some_and(|kind| kind.contains("multipart/form-data"))
            }
            Self::Larger(most) => body_length(headers).is_none_or(|length| length > most.of(sizes)),
        }
    }
}

/// How long a request's body says it is.
pub fn body_length(headers: &HeaderMap) -> Option<usize> {
    let length = headers.get(http::header::CONTENT_LENGTH)?;
    length.to_str().ok()?.parse().ok()
}

/// The routes one bounded context moves together, and the projections behind its reads.
#[derive(Debug)]
pub struct Mount {
    /// As `PLATFORM_API_NATIVE_CONTEXTS` names it.
    pub name: &'static str,
    pub rules: &'static [Rule],
    /// These win over every rule. A request that no rule matches needs no entry.
    pub relayed: &'static [Relayed],
    pub projections: &'static [Projection],
}

/// A bounded context as the host takes it in.
#[derive(Debug)]
pub struct Context {
    pub mount: &'static Mount,
    /// The other contexts whose databases its handlers or its waits read. Its own is always there.
    pub reads: &'static [&'static str],
    pub settings: &'static [Setting],
    pub answers: fn(&Hosted) -> Arc<dyn Answers>,
}

/// A variable of the environment that a context's handlers read. It may be a secret, so no
/// value of one is logged or told.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Setting {
    pub name: &'static str,
    /// The host does not start without it when the context is enabled.
    pub is_needed: bool,
}

/// The handlers that were made already, by the name of their context.
type Made = Mutex<HashMap<&'static str, Arc<dyn Answers>>>;

/// What the host has for a context's handlers.
#[derive(Clone)]
pub struct Hosted {
    databases: HashMap<&'static str, Pool>,
    settings: HashMap<&'static str, String>,
    shared: Arc<Mutex<HashMap<TypeId, Arc<dyn Any + Send + Sync>>>>,
    pub limits: Arc<Limits>,
    patience: Patience,
    made: Arc<Made>,
}

impl Hosted {
    pub fn new(
        databases: HashMap<&'static str, Pool>,
        settings: HashMap<&'static str, String>,
        limits: Arc<Limits>,
    ) -> Self {
        Self {
            databases,
            settings,
            shared: Arc::default(),
            limits,
            patience: Patience::USUAL,
            made: Arc::default(),
        }
    }

    /// The one `T` of this host, for handlers of several contexts that have to count or keep something
    /// together. The first to ask makes it, and may not ask for another meanwhile.
    pub fn shared<T: Any + Send + Sync>(&self, make: impl FnOnce() -> T) -> Arc<T> {
        let mut shared = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
        let one = shared
            .entry(TypeId::of::<T>())
            .or_insert_with(|| Arc::new(make()))
            .clone();
        one.downcast().expect("it is kept under its own type")
    }

    /// What the environment says for a [`Setting`], trimmed. None when it is unset or empty.
    pub fn setting(&self, name: &str) -> Option<&str> {
        self.settings.get(name).map(String::as_str)
    }

    /// The database of a context, by its name.
    ///
    /// # Panics
    /// When the [`Context`] does not say that its handlers read it. The host builds every context
    /// it knows in its tests, so this never waits for a request.
    pub fn database(&self, context: &str) -> Pool {
        self.known_database(context)
            .unwrap_or_else(|| panic!("no handler said it reads the database of {context:?}"))
    }

    /// The same for a context that no handler may have named, such as the source of a projection.
    pub fn known_database(&self, context: &str) -> Option<Pool> {
        self.databases.get(context).cloned()
    }
}

/// The parts of a request's path a rule's `{names}` stand for.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Params {
    path: String,
    named: Vec<(&'static str, String)>,
}

impl Params {
    /// The whole path as it was sent, for whoever signed it.
    pub fn path(&self) -> &str {
        &self.path
    }

    /// Empty for a name the rule's path does not have.
    pub fn get(&self, name: &str) -> &str {
        self.named
            .iter()
            .find(|(key, _)| *key == name)
            .map_or("", |(_, value)| value)
    }
}

/// For a handler that is asked in another way than by its path, which is empty then.
impl FromIterator<(&'static str, String)> for Params {
    fn from_iter<I: IntoIterator<Item = (&'static str, String)>>(named: I) -> Self {
        Self {
            path: String::new(),
            named: named.into_iter().collect(),
        }
    }
}

impl Rule {
    /// The host lets no escape through that stands for no text.
    pub fn params(&self, path: &str) -> Params {
        let text = |given: &str| coerce::decode_uri_component(given).unwrap_or(given.to_owned());
        let wanted = self.path.split('/').enumerate();
        let named = wanted.filter_map(|(at, wanted)| {
            let name = wanted.strip_prefix('{')?.strip_suffix('}')?;
            let mut given = path.splitn(at + 2, '/').skip(at);
            let (name, given) = match name.strip_prefix('*') {
                Some(name) => (name, path.splitn(at + 1, '/').nth(at)?),
                None => (name, given.next()?),
            };
            Some((name, text(given)))
        });
        Params {
            named: named.collect(),
            path: path.to_owned(),
        }
    }

    /// Whether this caller may go on, and what is said if not.
    pub fn refuse(&self, caller: Option<&Caller>) -> Option<Answer> {
        if self.access.is_for(caller) {
            return None;
        }
        if caller.is_none_or(|caller| caller.account_id.is_empty()) {
            return Some(Answer::refused(
                StatusCode::UNAUTHORIZED,
                "authentication_required",
                self.refusals.signed_out,
            ));
        }
        Some(Answer::refused(
            StatusCode::FORBIDDEN,
            "authorization_forbidden",
            self.refusals.forbidden,
        ))
    }
}

/// Who a request acts as, as the host resolved it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Caller {
    pub tenant_id: String,
    pub user_id: String,
    pub account_id: String,
    pub permissions: Vec<&'static str>,
}

impl Caller {
    pub fn may(&self, permission: &str) -> bool {
        self.permissions.contains(&permission)
    }
}

/// `PLATFORM_ADMIN_ROLE_KEY`
pub const PLATFORM_ADMIN: &str = "platform-admin";

/// As what a caller acts in their account. Few reads tell callers apart by it, so it is handed over
/// beside the call.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Acting {
    pub membership_id: String,
    pub role_key: String,
    /// The caller's session, where they have one.
    pub session_id: Option<String>,
    /// What the role grants once the caller's primary email is verified.
    pub withheld: Vec<&'static str>,
    /// The grant an agent acts under: `agentGrant.grantId`.
    pub grant_id: Option<String>,
    /// When that session began: `authenticatedAt`. A route that wants a recent sign-in refuses who has none.
    pub signed_in_at: Option<String>,
    /// What an agent was granted. None for a person.
    pub scopes: Option<Scopes>,
}

/// Something a caller's account was given beside what their role lets them do.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Granted {
    pub key: String,
    pub assignment_id: String,
    pub version: i32,
}

/// What an agent's grant has of what the member it acts for may do.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Scopes {
    pub granted: Vec<&'static str>,
    /// `rolePermissions`: what the member may, whether a scope covers it or not.
    pub of_role: Vec<&'static str>,
}

impl Scopes {
    pub fn has(&self, scope: &str) -> bool {
        self.granted.contains(&scope)
    }
}

impl Acting {
    /// Whether the caller is a platform administrator.
    pub fn is_platform_admin(&self) -> bool {
        self.role_key == PLATFORM_ADMIN && self.session_id.is_some()
    }

    /// `resolveRecentAuthenticationStatus`: whether the caller signed in no more than so many minutes before `now`,
    /// in milliseconds. One whose sign-in has no time, or one that is still to come, did not.
    pub fn signed_in_within(&self, minutes: f64, now: i64) -> bool {
        let Some(Parsed::Ms(at)) = self.signed_in_at.as_deref().map(time::parse) else {
            return false;
        };
        let most = minutes * 60_000.0;
        minutes.is_finite() && minutes > 0.0 && (0.0..=most).contains(&((now - at) as f64))
    }
}

/// Why a body was not read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unread {
    TooLarge,
    /// The caller went away or sent something that is not a body.
    Broken,
    /// The host holds as much as it can, or could never hold this body. None of it was read.
    NoRoom,
}

type Reading = Pin<Box<dyn Future<Output = Result<Bytes, Unread>> + Send>>;

/// How much of a body a handler asks for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Wanted {
    pub most: usize,
    /// It is files, which the handler looks at where they are.
    pub is_files: bool,
}

/// As much of a body as a handler reads that asks for no more: what nginx lets through where no route
/// says otherwise.
pub const LARGEST_BODY: usize = 1024 * 1024;

/// A request's body, which is only read when a handler asks for it.
pub struct Body(Box<dyn FnOnce(Wanted) -> Reading + Send>);

impl Body {
    /// A body whose reader looks after its size.
    pub fn new(read: impl Future<Output = Result<Bytes, Unread>> + Send + 'static) -> Self {
        Self(Box::new(|_| Box::pin(read)))
    }

    /// A body whose reader is told how much of it is asked for.
    pub fn wanted<R>(read: impl FnOnce(Wanted) -> R + Send + 'static) -> Self
    where
        R: Future<Output = Result<Bytes, Unread>> + Send + 'static,
    {
        Self(Box::new(|wanted| Box::pin(read(wanted))))
    }

    pub fn empty() -> Self {
        Self::new(async { Ok(Bytes::new()) })
    }

    /// The bytes, or what to answer instead.
    pub async fn read(self) -> Result<Bytes, Answer> {
        self.read_up_to(LARGEST_BODY).await
    }

    /// The same for a route that takes more than others, such as a file.
    pub async fn read_up_to(self, most: usize) -> Result<Bytes, Answer> {
        let is_files = false;
        (self.0)(Wanted { most, is_files }).await.map_err(told)
    }

    /// A body that is files, such as a form with photos. It has room beside what else a host holds, and
    /// is read only where that is free now. None is one that was left as it came, and the handler, which
    /// has done nothing yet, leaves the request to the TypeScript API: [`Answer::relayed`]. One that
    /// does not say how long it is, or is longer than `most`, is refused, so a mount leaves those out
    /// with [`Asked::Larger`].
    pub async fn read_files(self, most: usize) -> Result<Option<Bytes>, Answer> {
        let is_files = true;
        match (self.0)(Wanted { most, is_files }).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(Unread::NoRoom) => Ok(None),
            Err(unread) => Err(told(unread)),
        }
    }
}

fn told(unread: Unread) -> Answer {
    match unread {
        Unread::TooLarge => Answer::error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "The request body is too large.",
        ),
        Unread::Broken => Answer::error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "The request body could not be read.",
        ),
        Unread::NoRoom => Answer::busy(),
    }
}

/// One request that may be answered.
pub struct Call {
    /// Always present where the rule asks for a caller.
    pub caller: Option<Caller>,
    pub params: Params,
    pub query: Query,
    pub headers: HeaderMap,
    pub body: Body,
    pub trace: Option<Trace>,
    /// What this request has committed so far.
    pub commits: Commits,
}

impl Call {
    /// The caller of a route whose rule asks for one.
    pub fn signed_in(&self) -> Result<&Caller, Failed> {
        self.caller
            .as_ref()
            .ok_or_else(|| Failed("a route that needs a caller ran without one".into()))
    }

    /// A header's text, each byte one character as in Node, with repeats joined.
    pub fn header(&self, name: &str) -> Option<String> {
        text_of(&self.headers, name)
    }

    /// The address a request says it comes from, by which open routes count how often one asks:
    /// `publicClientRequestKey`.
    pub fn address(&self) -> String {
        let named = |name| {
            let header = self.header(name)?;
            let first = header.split(',').next().unwrap_or_default();
            let whole = if name == "x-forwarded-for" {
                first
            } else {
                &header
            };
            let address = js::trim(whole);
            (!address.is_empty()).then(|| address.to_owned())
        };
        let mut names = ["x-forwarded-for", "cf-connecting-ip", "x-real-ip"].into_iter();
        names.find_map(named).unwrap_or_else(|| "local".into())
    }
}

/// A header's text, each byte one character as in Node, with repeats joined.
pub fn text_of(headers: &HeaderMap, name: &str) -> Option<String> {
    let mut values = headers.get_all(name).iter().peekable();
    values.peek()?;
    let latin1 = |value: &HeaderValue| -> String {
        value
            .as_bytes()
            .iter()
            .map(|byte| char::from(*byte))
            .collect()
    };
    Some(values.map(latin1).collect::<Vec<_>>().join(", "))
}

/// A JSON answer, a text, a file, or a stream.
#[derive(Clone, Debug, PartialEq)]
pub struct Answer {
    pub status: StatusCode,
    pub headers: Vec<(HeaderName, HeaderValue)>,
    /// Null when something else is sent in its place.
    pub body: Value,
    instead: Instead,
}

/// What an answer sends in place of its `body`.
#[derive(Clone, Debug, PartialEq)]
enum Instead {
    Nothing,
    File(file::Attached),
    Feed(feed::Attached),
    // One pointer, since an `Answer` is what many functions fail with and has to stay small.
    Written(Box<Box<str>>),
    /// Words that are no JSON.
    Plain(Box<Box<str>>),
    /// What the TypeScript API answers.
    Relayed,
    /// Nothing, and what is refused may be stored all the same.
    Unconfirmed,
}

impl Answer {
    pub fn new(status: StatusCode, body: Value) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body,
            instead: Instead::Nothing,
        }
    }

    /// One whose JSON is there as text already, as `JSON.stringify` writes it. It goes out as it is, and
    /// its `body` is null.
    pub fn written(text: String) -> Self {
        Self {
            instead: Instead::Written(Box::new(text.into())),
            ..Self::ok(Value::Null)
        }
    }

    /// The text of one that was `written`.
    pub fn take_written(&mut self) -> Option<String> {
        match std::mem::replace(&mut self.instead, Instead::Nothing) {
            Instead::Written(text) => Some((*text).into()),
            other => {
                self.instead = other;
                None
            }
        }
    }

    /// Leaves one request to the TypeScript API, for what a handler only learns from the database.
    /// Only one that has stored nothing may, and one that is no `GET` has to have said that it changes only
    /// databases: the host sends its caller 500 for any other.
    pub fn relayed() -> Self {
        Self {
            instead: Instead::Relayed,
            ..Self::new(StatusCode::BAD_GATEWAY, Value::Null)
        }
    }

    pub fn is_relayed(&self) -> bool {
        self.instead == Instead::Relayed
    }

    /// Says of a refusal that what was asked for may be stored all the same, as when a COMMIT got no answer. Its caller
    /// is sent the same. An agent is told that the outcome is not known.
    pub fn unconfirmed(self) -> Self {
        Self {
            instead: Instead::Unconfirmed,
            ..self
        }
    }

    pub fn is_unconfirmed(&self) -> bool {
        self.instead == Instead::Unconfirmed
    }

    /// Words that are no JSON: `c.text`. Its `body` is null.
    pub fn text(status: StatusCode, text: &str) -> Self {
        Self {
            instead: Instead::Plain(Box::new(text.into())),
            ..Self::new(status, Value::Null)
        }
    }

    /// Done, with nothing to tell.
    pub fn no_content() -> Self {
        Self::text(StatusCode::NO_CONTENT, "")
    }

    /// The words of one that is `text`.
    pub fn take_plain(&mut self) -> Option<String> {
        match std::mem::replace(&mut self.instead, Instead::Nothing) {
            Instead::Plain(text) => Some((*text).into()),
            other => {
                self.instead = other;
                None
            }
        }
    }

    pub fn file(file: File) -> Self {
        Self {
            instead: Instead::File(file::Attached::new(file)),
            ..Self::ok(Value::Null)
        }
    }

    /// The file, for whoever sends it. There is none for the next who asks.
    pub fn take_file(&self) -> Option<File> {
        match &self.instead {
            Instead::File(file) => file.take(),
            _ => None,
        }
    }

    pub fn feed(feed: Feed) -> Self {
        Self {
            instead: Instead::Feed(feed::Attached::new(feed)),
            ..Self::ok(Value::Null)
        }
    }

    /// The stream, for whoever sends it. There is none for the next who asks.
    pub fn take_feed(&self) -> Option<Feed> {
        match &self.instead {
            Instead::Feed(feed) => feed.take(),
            _ => None,
        }
    }

    pub fn ok(body: Value) -> Self {
        Self::new(StatusCode::OK, body)
    }

    pub fn error(status: StatusCode, code: &str, message: &str) -> Self {
        Self::refused(status, code, Some(message))
    }

    /// An error with its code, and a message where the route has one.
    pub fn refused(status: StatusCode, code: &str, message: Option<&str>) -> Self {
        let mut error = json!({ "code": code });
        if let Some(message) = message {
            error["message"] = message.into();
        }
        Self::new(status, json!({ "error": error }))
    }

    /// The host has no room, turn or connection for the request now, and did nothing of it.
    pub fn busy() -> Self {
        let told = Self::error(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "The service is busy. Please try again.",
        );
        told.retry_after(5)
    }

    pub fn retry_after(mut self, seconds: i64) -> Self {
        self.headers
            .push((header::RETRY_AFTER, HeaderValue::from(seconds)));
        self
    }
}

/// A failure its caller is told nothing about. The text is for the log, so it never holds a value
/// from a request or a row.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Failed(pub String);

impl fmt::Display for Failed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<DbError> for Failed {
    fn from(error: DbError) -> Self {
        Self(error.to_string())
    }
}

impl From<StoreError> for Failed {
    fn from(error: StoreError) -> Self {
        Self(error.to_string())
    }
}

pub type Answering = Pin<Box<dyn Future<Output = Result<Answer, Failed>> + Send>>;

/// What a context does before the host takes its first request.
pub type Beginning = Pin<Box<dyn Future<Output = Result<(), Failed>> + Send>>;

/// The handlers behind a mount's rules.
pub trait Answers: Send + Sync {
    /// Stores what has to be there before anybody is answered, once at each start. Several hosts may start at
    /// once. The host does not start where this fails.
    fn begin(self: Arc<Self>) -> Beginning {
        Box::pin(async { Ok(()) })
    }

    /// Answers a call the host has let through `rule`. A write runs to its end even when its
    /// caller has gone.
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering;

    /// Whether a `GET` stores something. The host runs such a one once and to its end, as it runs a write.
    fn stores(&self, _rule: &Rule) -> bool {
        false
    }

    /// Whether an answer may take up to 60 seconds, where others have 30: one that makes pictures first.
    fn is_slow(&self, _rule: &Rule) -> bool {
        false
    }

    /// What the host calls. `acting` is there exactly when the call has a caller. A context whose
    /// routes tell callers apart by their role takes this one instead.
    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        _acting: Option<Acting>,
    ) -> Answering {
        self.answer(rule, call)
    }

    /// Whether the host looks up what the caller's account was given beside their role, and calls
    /// `answer_granted`. Few routes ask, and it takes a statement more.
    fn asks_grants(&self, _rule: &Rule) -> bool {
        false
    }

    /// The same with what was given. It is empty where nothing was, nobody asks, or the rule did not ask.
    fn answer_granted(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
        _granted: Vec<Granted>,
    ) -> Answering {
        self.answer_acting(rule, call, acting)
    }

    /// Headers of whatever this host answers under `rule` once its handler began, a failure too.
    fn always(&self, _rule: &Rule) -> &'static [(&'static str, &'static str)] {
        &[]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RULE: Rule = Rule {
        method: Method::GET,
        path: "/api/lists/{listId}/lines/{lineId}",
        access: Access::Permission("accounts.view"),
        refusals: Refusals {
            signed_out: None,
            forbidden: Some("Not yours."),
        },
        waits: Waits::None,
    };

    fn caller(account: &str, permissions: &[&'static str]) -> Caller {
        Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: account.into(),
            permissions: permissions.to_vec(),
        }
    }

    #[test]
    fn an_address_is_the_first_one_named() {
        for (headers, address) in [
            (&[][..], "local"),
            (&[("x-forwarded-for", " 192.0.2.1 , 10.0.0.1")], "192.0.2.1"),
            (
                &[
                    ("x-forwarded-for", " , 10.0.0.1"),
                    ("x-real-ip", "192.0.2.4"),
                ],
                "192.0.2.4",
            ),
            (
                &[
                    ("x-real-ip", "192.0.2.4"),
                    ("cf-connecting-ip", " 192.0.2.3 "),
                ],
                "192.0.2.3",
            ),
            (&[("cf-connecting-ip", "a,b")], "a,b"),
            (&[("x-real-ip", " ")], "local"),
        ] {
            let headers = headers
                .iter()
                .map(|&(name, value)| (name.parse().unwrap(), HeaderValue::from_static(value)));
            let call = Call {
                caller: None,
                params: Params::default(),
                query: Query::parse(None),
                headers: headers.collect::<HeaderMap>(),
                body: Body::empty(),
                trace: None,
                commits: Commits::default(),
            };
            assert_eq!(call.address(), address);
        }
    }

    #[test]
    fn a_path_s_values_are_read_by_name() {
        let params = RULE.params("/api/lists/svl_1/lines/a%3Ab%252F");
        assert_eq!(
            (params.get("listId"), params.get("lineId")),
            ("svl_1", "a:b%2F")
        );
        assert_eq!(params.get("other"), "");

        let rest = Rule {
            path: "/files/{folder}/{*key}",
            ..RULE
        };
        for (path, folder, key) in [
            ("/files/a/b", "a", "b"),
            ("/files/a/b/c.png", "a", "b/c.png"),
            ("/files/a/b/c%20d", "a", "b/c d"),
        ] {
            let params = rest.params(path);
            assert_eq!((params.get("folder"), params.get("key")), (folder, key));
        }
    }

    #[test]
    fn only_a_caller_with_an_account_and_the_permission_goes_on() {
        let told = |caller: Option<Caller>| {
            RULE.refuse(caller.as_ref())
                .map(|answer| (answer.status.as_u16(), answer.body.to_string()))
        };
        let signed_out = (
            401,
            r#"{"error":{"code":"authentication_required"}}"#.to_owned(),
        );
        assert_eq!(told(None), Some(signed_out.clone()));
        assert_eq!(told(Some(caller("", &["accounts.view"]))), Some(signed_out));
        assert_eq!(
            told(Some(caller("acc_1", &["accounts.edit"]))),
            Some((
                403,
                r#"{"error":{"code":"authorization_forbidden","message":"Not yours."}}"#.to_owned()
            ))
        );
        assert_eq!(told(Some(caller("acc_1", &["accounts.view"]))), None);
    }

    #[test]
    fn a_platform_administrator_has_the_role_and_a_session() {
        let acting = |role: &str, session: Option<&str>| Acting {
            membership_id: "mbr_1".into(),
            role_key: role.into(),
            session_id: session.map(str::to_owned),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        };
        assert!(acting(PLATFORM_ADMIN, Some("ses_1")).is_platform_admin());
        assert!(!acting(PLATFORM_ADMIN, None).is_platform_admin());
        for role in ["owner", "Platform-Admin", ""] {
            assert!(!acting(role, Some("ses_1")).is_platform_admin());
        }
    }

    #[test]
    fn a_sign_in_is_recent_up_to_the_last_minute() {
        const NOW: i64 = 1_893_456_000_000;
        let recent = |at: Option<&str>, minutes| {
            let acting = Acting {
                membership_id: "mbr_1".into(),
                role_key: "owner".into(),
                session_id: Some("ses_1".into()),
                withheld: Vec::new(),
                grant_id: None,
                signed_in_at: at.map(str::to_owned),
                scopes: None,
            };
            acting.signed_in_within(minutes, NOW)
        };
        let now = Some("2030-01-01T00:00:00.000Z");
        assert!(recent(now, 15.0));
        assert!(recent(Some("2029-12-31T23:45:00.000Z"), 15.0));
        for at in [
            "2029-12-31T23:44:59.999Z",
            "2030-01-01T00:00:00.001Z",
            "soon",
        ] {
            assert!(!recent(Some(at), 15.0), "{at}");
        }
        assert!(!recent(None, 15.0));
        for minutes in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert!(!recent(now, minutes), "{minutes}");
        }
    }

    #[test]
    fn one_of_several_permissions_is_enough() {
        let either = Rule {
            access: Access::AnyOf(&["orders.view", "guest-checkout.manage"]),
            ..RULE
        };
        let status = |permissions: &[&'static str]| {
            either
                .refuse(Some(&caller("acc_1", permissions)))
                .map(|answer| answer.status)
        };
        assert_eq!(status(&["guest-checkout.manage"]), None);
        assert_eq!(status(&["orders.view", "accounts.view"]), None);
        assert_eq!(status(&["accounts.view"]), Some(StatusCode::FORBIDDEN));
        let nobody = either.refuse(None).map(|answer| answer.status);
        assert_eq!(nobody, Some(StatusCode::UNAUTHORIZED));
    }

    #[test]
    fn a_route_may_ask_for_every_permission_it_names() {
        let both = Rule {
            access: Access::AllOf(&["orders.view", "accounts.view"]),
            ..RULE
        };
        let status = |permissions: &[&'static str]| {
            both.refuse(Some(&caller("acc_1", permissions)))
                .map(|answer| answer.status)
        };
        assert_eq!(status(&["accounts.view", "a", "orders.view"]), None);
        assert_eq!(status(&["orders.view"]), Some(StatusCode::FORBIDDEN));
        assert_eq!(status(&[]), Some(StatusCode::FORBIDDEN));
        let nobody = both.refuse(None).map(|answer| answer.status);
        assert_eq!(nobody, Some(StatusCode::UNAUTHORIZED));
        assert!(
            !both
                .access
                .is_for(Some(&caller("", &["orders.view", "accounts.view"])))
        );
    }

    #[test]
    fn a_route_that_refuses_for_itself_turns_nobody_away() {
        let known = Rule {
            access: Access::Optional,
            ..RULE
        };
        assert_eq!(known.refuse(None), None);
        assert_eq!(known.refuse(Some(&caller("", &[]))), None);
    }

    #[test]
    fn a_request_is_told_apart_by_its_query_or_a_header() {
        let mut headers = HeaderMap::new();
        headers.insert("idempotency-key", HeaderValue::from_static(""));
        let is = |asked: Asked, query| asked.by(query, &headers, Sizes::default());
        assert!(is(Asked::Query("live", "1"), Some("a=b&live=1")));
        assert!(!is(Asked::Query("live", "1"), Some("live=0")));
        assert!(!is(Asked::Query("live", "1"), None));
        for (name, is_there) in [("Idempotency-Key", true), (READ_AFTER_WRITE, false)] {
            assert_eq!(is(Asked::Header(name), None), is_there, "{name}");
            assert_eq!(is(Asked::NoHeader(name), None), !is_there, "{name}");
        }
        for (kind, is_form) in [
            ("multipart/form-data; boundary=a", true),
            ("application/json, multipart/form-data", true),
            ("Multipart/Form-Data", false),
            ("application/json", false),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert("content-type", HeaderValue::from_static(kind));
            let asked = Asked::Multipart.by(None, &headers, Sizes::default());
            assert_eq!(asked, is_form, "{kind}");
        }
        assert!(!is(Asked::Multipart, None));
    }

    #[test]
    fn a_host_has_one_of_each_shared_type() {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: std::time::Duration::ZERO,
            wait: std::time::Duration::ZERO,
            idle_transaction: None,
        };
        let db = Pool::new("postgresql://nobody@localhost:1/none", limits);
        let limits = Arc::new(Limits::new(db));
        let hosted = Hosted::new(HashMap::new(), HashMap::new(), limits);
        let number = hosted.shared(|| 1_u8);
        assert!(Arc::ptr_eq(&number, &hosted.shared(|| 2_u8)));
        assert_eq!((*number, *hosted.shared(|| 3_u16)), (1, 3));
    }

    #[test]
    fn a_large_body_is_told_by_the_length_it_says_it_has() {
        for (length, is_larger) in [
            (Some("0"), false),
            (Some("10"), false),
            (Some("11"), true),
            (Some("99999999999999999999999"), true),
            (Some("x"), true),
            (None, true),
        ] {
            let mut headers = HeaderMap::new();
            if let Some(length) = length {
                headers.insert("content-length", HeaderValue::from_static(length));
            }
            let larger = Asked::Larger(Most::fixed(10));
            let asked = larger.by(None, &headers, Sizes::default());
            assert_eq!(asked, is_larger, "{length:?}");
        }

        // A host with more memory takes more.
        let mut headers = HeaderMap::new();
        headers.insert("content-length", HeaderValue::from_static("11"));
        let larger = Asked::Larger(Most {
            usual: 10,
            ever: 12,
        });
        let twice = Sizes::of(128 * 1024 * 1024).unwrap();
        assert!(larger.by(None, &headers, Sizes::default()));
        assert!(!larger.by(None, &headers, twice));
    }

    #[test]
    fn a_repeated_header_is_joined_and_every_byte_is_a_character() {
        let mut headers = HeaderMap::new();
        headers.append("x-a", HeaderValue::from_bytes(b"caf\xe9").unwrap());
        headers.append("x-a", HeaderValue::from_static("b"));
        assert_eq!(text_of(&headers, "x-a").as_deref(), Some("caf\u{e9}, b"));
        assert_eq!(text_of(&headers, "x-b"), None);
    }
}
