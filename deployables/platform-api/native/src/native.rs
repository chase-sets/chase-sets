//! What a request to an owned route passes before its handler runs, in order, and what is made of
//! the handler's answer.

use crate::{
    config::{AUTH, Config, IDENTITY, PLATFORM_OPERATIONS},
    errors, files,
    ownership::Owned,
    streams::{self, Reader, Streams, known},
};
use chase_sets_api_mounts::{
    self as mounts, Access, Answers, Call, Commits, Context, Failed, Hosted, LARGEST_BODY, Limits,
    Patience, Query, Rule, Unfresh, Unread, wait,
};
use chase_sets_auth_request_actor::{Actors, Credentials};
use chase_sets_event_store::{
    Pool, Trace,
    room::{self, Full, Held, Kept, Room, SIZES, holds, takes_in},
};
use corten::{
    Answer, AnyAnswer, Params, Signal,
    answer::{AnyInputs, Format, NotAFeed},
    extract::bytes_up_to,
    http::{
        Body, Bytes, HeaderMap, HeaderValue, IntoResponse, Method, Request, Response, StatusCode,
        header,
    },
};
use std::{
    collections::HashMap,
    fmt,
    sync::{Arc, Mutex, OnceLock, PoisonError},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tracing::Instrument;

/// How many answers too large for this host the TypeScript API makes for it at once. It holds each of
/// them whole.
const TURNS: usize = 4;
const TURN_WAIT: Duration = Duration::from_secs(5);

struct Shared {
    /// Each context's handlers, by the name of its mount.
    contexts: HashMap<&'static str, Arc<dyn Answers>>,
    /// None when no context is enabled.
    hosted: Option<Hosted>,
    actors: Option<Actors>,
    patience: Patience,
    /// None where no stream can be counted.
    streams: Option<Streams>,
    room: Room,
    turns: Arc<Semaphore>,
}

/// On a response whose request the TypeScript API is to answer. The relay sends that request on in
/// place of the response, which says nothing and is no failure to those that see it before.
#[derive(Clone, Debug, Default)]
pub struct HandedOver {
    /// The body of a write, which was read here.
    pub body: Option<Bytes>,
    /// The room of that body.
    pub kept: Option<Arc<Kept>>,
    /// Of a request that is too large for this host, until its answer has been taken.
    pub turn: Option<Arc<OwnedSemaphorePermit>>,
}

/// The enabled contexts' handlers, and what decides who reaches them.
#[derive(Clone)]
pub struct Native(Arc<Shared>);

impl Native {
    pub fn new(config: &Config) -> Self {
        let pools = pools(config);
        let pool = |context: &str| pools.get(context).cloned();
        let actors = pool(AUTH)
            .zip(pool(IDENTITY))
            .map(|(auth, identity)| Actors::new(auth, identity));
        let hosted = pool(PLATFORM_OPERATIONS).map(|policies| {
            let limits = Arc::new(Limits::new(policies));
            Hosted::new(pools.clone(), config.settings.clone(), limits)
        });
        let answers = |hosted: &Hosted| {
            let ready =
                |context: &&'static Context| (context.mount.name, (context.answers)(hosted));
            config.ownership.contexts().iter().map(ready).collect()
        };
        Self(Arc::new(Shared {
            contexts: hosted.as_ref().map(answers).unwrap_or_default(),
            hosted,
            actors,
            patience: config.patience,
            streams: config.streams.as_ref().map(|control| {
                let contexts = config.ownership.contexts().iter();
                let names = contexts.map(|context| context.mount.name);
                Streams::new(control, config.databases.limits, names)
            }),
            room: Room::new(SIZES, config.databases.limits.wait),
            turns: Arc::new(Semaphore::new(TURNS)),
        }))
    }

    pub fn streams(&self) -> Option<Streams> {
        self.0.streams.clone()
    }

    /// Leaves a request that needs more than it may have here to the TypeScript API, when it is its
    /// turn there.
    async fn too_large(&self, rule: &Rule, body: Option<(Bytes, Kept)>) -> Response {
        let (body, kept) = body.unzip();
        let turn = self.0.turns.clone().acquire_owned();
        let turn = tokio::time::timeout(TURN_WAIT, turn).await;
        let has_turn = matches!(turn, Ok(Ok(_)));
        tracing::warn!(
            r#type = "platform-api.native.no-room",
            method = %rule.method,
            route = rule.path,
            has_turn,
            "Native API request is too large to answer here."
        );
        match turn {
            Ok(Ok(turn)) => handed_over(HandedOver {
                body,
                kept: kept.map(Arc::new),
                turn: Some(Arc::new(turn)),
            }),
            _ => errors::response(mounts::Answer::busy()),
        }
    }

    async fn answer(&self, owned: Owned, signal: Signal, request: Request) -> Response {
        let Owned { mount, rule } = owned;
        let failed = |step: &'static str, why: &dyn fmt::Display| {
            tracing::error!(
                r#type = "platform-api.native.failed",
                method = %rule.method,
                route = rule.path,
                step,
                reason = %why,
                "Native API request failed."
            );
            errors::internal()
        };
        let busy = || {
            tracing::warn!(
                r#type = "platform-api.native.no-connection",
                method = %rule.method,
                route = rule.path,
                "Native API request found every database connection in use."
            );
            errors::response(mounts::Answer::busy())
        };
        let shared = &self.0;
        let (Some(answers), Some(hosted), Some(actors)) = (
            shared.contexts.get(mount.name),
            &shared.hosted,
            &shared.actors,
        ) else {
            return failed("route", &"the context has no handlers");
        };
        let (parts, body) = request.into_parts();

        let actor = match rule.access {
            Access::Open => None,
            Access::Optional | Access::SignedIn | Access::Permission(_) | Access::AnyOf(_) => {
                let credentials = credentials(&parts.headers);
                match room::looks(actors.resolve(&credentials)).await {
                    (Ok(actor), _) => actor,
                    (Err(_), true) => return busy(),
                    (Err(why), false) => return failed("caller", &why),
                }
            }
        };
        let (caller, acting) = actor.map(known).unzip();
        if let Some(refused) = rule.refuse(caller.as_ref()) {
            return errors::response(refused);
        }
        let started = Instant::now();
        let looking = wait(mount, rule, &parts.headers, hosted, shared.patience);
        let (waited, found_no_connection) = room::looks(looking).await;
        if waited.has_looked {
            let handled = waited.handled;
            let outcome = match &waited.outcome {
                Ok(()) => "fresh",
                Err(Unfresh::Told(answer)) if answer.status == StatusCode::SERVICE_UNAVAILABLE => {
                    "timeout"
                }
                Err(_) => "failed",
            };
            tracing::info!(
                r#type = "read-after-write.freshness",
                outcome,
                method = %rule.method,
                route = rule.path,
                durationMs = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                handledEventsOnly = shared.patience.handled_events_only,
                handledEventWaits.skipped = handled.map(|one| one.skipped),
                handledEventWaits.keptCheckpointRule = handled.map(|one| one.kept_checkpoint_rule),
                handledEventWaits.queryFailed = handled.map(|one| one.query_failed),
                "Read-after-write freshness evaluated."
            );
        }
        match waited.outcome {
            Ok(()) => {}
            Err(Unfresh::Told(answer)) => return errors::response(answer),
            Err(Unfresh::Failed(_)) if found_no_connection => return busy(),
            Err(Unfresh::Failed(why)) => return failed("wait", &why),
        }

        let commits = Commits::default();
        let reader = || Reader {
            actors: actors.clone(),
            credentials: credentials(&parts.headers),
            rule,
            caller: caller.clone(),
        };
        let reader = streams::ROUTES.contains(&rule.path).then(reader);
        let params = rule.params(parts.uri.path());
        let query = Query::parse(parts.uri.query());
        let begin = |body, headers| {
            let call = Call {
                caller: caller.clone(),
                params: params.clone(),
                query: query.clone(),
                headers,
                body,
                trace: trace(),
                commits: commits.clone(),
            };
            answers.clone().answer_acting(rule, call, acting.clone())
        };
        let has_stored = || !commits.headers().is_empty();
        let mut sent_body = None;
        let (answered, held) = if rule.method == Method::GET {
            // No read has a body to look at.
            let begin = || begin(mounts::Body::empty(), parts.headers.clone());
            match shared.room.read(begin, || !has_stored()).await {
                Some(read) => read,
                None if has_stored() => {
                    return failed("room", &"a read that stored something needs more");
                }
                None => return self.too_large(rule, None).await,
            }
        } else {
            let size = mounts::body_length(&parts.headers);
            let (sent, costly) = (Arc::new(OnceLock::new()), Arc::new(OnceLock::new()));
            let (keeps, refuses) = (sent.clone(), costly.clone());
            let unread = Arc::new(Mutex::new(Some(body)));
            let still = unread.clone();
            let body = mounts::Body::up_to(async move |most| {
                let body = take(&still).ok_or(Unread::Broken)?;
                let body = read(body, size, most, &refuses).await?;
                Ok(keeps.get_or_init(|| body).clone())
            });
            // What a write has begun it also ends, so its caller's leaving never leaves it between
            // two commits.
            let answering = begin(body, parts.headers).instrument(tracing::Span::current());
            let room = shared.room.clone();
            let (answered, held) = signal
                .finish(|_| async move { room.write(answering).await })
                .await;
            // What is in a body can need too much too, whatever its handler made of that.
            if held.left_nothing() && !has_stored() {
                // A handler that needs nothing of a body leaves it unread.
                let body = match (held.had_no_room(), take(&unread)) {
                    (false, _) => costly.get().cloned(),
                    (true, None) => sent.get().cloned(),
                    (true, Some(body)) => bytes_up_to(body, LARGEST_BODY).await.ok().flatten(),
                };
                if let Some(body) = body {
                    drop(answered);
                    let kept = held.keep(body.len());
                    return self.too_large(rule, Some((body, kept))).await;
                }
            }
            sent_body = sent.get().cloned();
            (answered, held)
        };
        let mut response = match answered {
            Ok(answer) if answer.is_relayed() => {
                let may_go = !has_stored() && held.left_nothing();
                match (rule.method == Method::GET, sent_body) {
                    (true, _) if may_go => return handed_over(HandedOver::default()),
                    (false, Some(body)) if may_go => {
                        return handed_over(HandedOver {
                            kept: Some(Arc::new(held.keep(body.len()))),
                            body: Some(body),
                            turn: None,
                        });
                    }
                    _ => failed(
                        "handler",
                        &"only what stored nothing, and has its body, is relayed",
                    ),
                }
            }
            Ok(answer) => {
                if let Some(feed) = answer.take_feed() {
                    // What it read to begin is gone. Its texts have room of their own.
                    drop(held);
                    return match (&shared.streams, reader) {
                        (Some(streams), Some(reader)) => {
                            streams.open(mount.name, feed, reader).await
                        }
                        _ => failed("handler", &"a stream has nowhere to be counted"),
                    };
                }
                match answer.take_file() {
                    Some(file) => files::response(answer, file, held, shared.room.clone()),
                    None => errors::response_of(answer, |text| kept(text, held)),
                }
            }
            Err(_) if held.had_no_connection() && held.left_nothing() && !has_stored() => busy(),
            Err(Failed(why)) if held.had_no_room() => failed(
                "room",
                &format_args!("a write needs more than it may have, and ended with: {why}"),
            ),
            Err(Failed(why)) => failed("handler", &why),
        };
        for (name, value) in commits.headers() {
            // Percent-escapes, digits and ids: always a header's text.
            if let Ok(value) = HeaderValue::try_from(value) {
                response.headers_mut().insert(name, value);
            }
        }
        response
    }
}

/// Each context's database, by the context's name. Those that share a database share its
/// connections, and each announces its own commits.
fn pools(config: &Config) -> HashMap<&'static str, Pool> {
    let databases = &config.databases;
    let mut by_url: HashMap<&str, Pool> = HashMap::new();
    databases
        .urls
        .iter()
        .map(|(context, url)| {
            let pool = by_url
                .entry(url)
                .or_insert_with(|| Pool::new(url.clone(), databases.limits))
                .clone();
            let is_announced = config.wakes.on(context);
            let pool = if is_announced {
                pool.waking(context)
            } else {
                pool
            };
            (*context, pool)
        })
        .collect()
}

/// Says nothing but [`HandedOver`].
fn handed_over(how: HandedOver) -> Response {
    let mut response = Response::new(Body::empty());
    response.extensions_mut().insert(how);
    response
}

/// The text of an answer, which holds its room until the last byte of it has been taken.
fn kept(text: String, held: Held) -> Body {
    struct Text(
        String,
        #[expect(dead_code, reason = "held for its drop")] Kept,
    );
    impl AsRef<[u8]> for Text {
        fn as_ref(&self) -> &[u8] {
            self.0.as_bytes()
        }
    }
    let kept = held.keep(text.len());
    Bytes::from_owner(Text(text, kept)).into()
}

/// A body nobody has read yet.
fn take(unread: &Mutex<Option<Body>>) -> Option<Body> {
    let mut unread = unread.lock().unwrap_or_else(PoisonError::into_inner);
    unread.take()
}

/// A body. One that was read and would need too much is refused, and kept in `costly`.
async fn read(
    body: Body,
    size: Option<usize>,
    most: usize,
    costly: &OnceLock<Bytes>,
) -> Result<Bytes, Unread> {
    let size = size.unwrap_or(most);
    if size > most {
        return Err(Unread::TooLarge);
    }
    if !takes_in(size).await {
        return Err(Unread::NoRoom);
    }
    match bytes_up_to(body, most).await {
        Ok(Some(bytes)) => match holds(&bytes, size).await {
            Ok(()) => Ok(bytes),
            Err(Full::Never) => {
                costly.get_or_init(|| bytes);
                Err(Unread::TooLarge)
            }
            Err(Full::Now) => Err(Unread::NoRoom),
        },
        Ok(None) => Err(Unread::TooLarge),
        Err(_) => Err(Unread::Broken),
    }
}

/// The two headers as Node's server hands them on: repeats joined, each byte one character.
fn credentials(headers: &HeaderMap) -> Credentials {
    let joined = |name, by: &str| {
        let mut values = headers.get_all(name).iter().peekable();
        values.peek()?;
        let latin1 = |value: &HeaderValue| -> String {
            value
                .as_bytes()
                .iter()
                .map(|byte| char::from(*byte))
                .collect()
        };
        Some(values.map(latin1).collect::<Vec<_>>().join(by))
    };
    Credentials {
        cookie: joined(header::COOKIE, "; "),
        authorization: joined(header::AUTHORIZATION, ", "),
    }
}

/// The trace of the request being answered, for the events it stores: `attachActiveTraceContext`.
fn trace() -> Option<Trace> {
    let mut trace = Trace::default();
    for (name, value) in chase_sets_observability::inject() {
        match name {
            "traceparent" => {
                let mut parts = value.split('-').skip(1).map(str::to_owned);
                trace.trace_id = parts.next()?;
                trace.span_id = parts.next();
            }
            _ => trace.trace_state = Some(value).filter(|state| !state.is_empty()),
        }
    }
    (!trace.trace_id.is_empty()).then_some(trace)
}

/// What the relay found before Corten saw the request.
#[derive(Clone)]
pub struct Matched {
    pub native: Native,
    pub owned: Owned,
}

/// Any answer of an owned route, already in the API's own shape.
pub struct Answered(Response);

impl IntoResponse for Answered {
    fn into_response(self) -> Response {
        self.0
    }
}

impl Answer for Answered {
    const FORMAT: Format = Format::Json;
    type Inputs = AnyInputs;
    type Rows = NotAFeed;
    type Kind = AnyAnswer;
}

async fn answer(_: Params<routes::Rest<'_>>, signal: Signal, request: Request) -> Answered {
    matched(signal, request).await
}

async fn answer_well_known(
    _: Params<well_known::Rest<'_>>,
    signal: Signal,
    request: Request,
) -> Answered {
    matched(signal, request).await
}

async fn answer_agents(signal: Signal, request: Request) -> Answered {
    matched(signal, request).await
}

async fn answer_agent_lists(
    _: Params<agents::Rest<'_>>,
    signal: Signal,
    request: Request,
) -> Answered {
    matched(signal, request).await
}

async fn answer_agent_access(
    _: Params<agent_access::Rest<'_>>,
    signal: Signal,
    request: Request,
) -> Answered {
    matched(signal, request).await
}

async fn matched(signal: Signal, mut request: Request) -> Answered {
    let Some(Matched { native, owned }) = request.extensions_mut().remove() else {
        tracing::error!(
            r#type = "platform-api.native.unmatched",
            "A request reached the native routes without a rule."
        );
        return Answered(errors::internal());
    };
    Answered(native.answer(owned, signal, request).await)
}

/// One route for all of them, and others for `/.well-known`, `/mcp` and `/ucp/oauth`: Corten's are
/// types, one for each address, while these are data a context's crate lists and configuration turns
/// on. The relay has matched the rule.
#[corten::routes(api = ApiRoot)]
pub mod routes {
    #[route("/api")]
    pub struct ApiRoot;

    #[route("/api/{*rest}", any = answer)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

#[corten::routes(api = WellKnownRoot)]
pub mod well_known {
    #[route("/.well-known")]
    pub struct WellKnownRoot;

    #[route("/.well-known/{*rest}", any = answer_well_known)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

#[corten::routes(api = Talk)]
pub mod agents {
    #[route("/mcp", any = answer_agents)]
    pub struct Talk;

    #[route("/mcp/{*rest}", any = answer_agent_lists)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

#[corten::routes(api = AccessRoot)]
pub mod agent_access {
    #[route("/ucp/oauth")]
    pub struct AccessRoot;

    #[route("/ucp/oauth/{*rest}", any = answer_agent_access)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{CONTEXTS, UPSTREAM};
    use chase_sets_event_store::Session;
    use std::{collections::BTreeMap, time::Duration};

    #[test]
    fn a_context_announces_its_own_commits_whoever_shares_its_database() {
        let var = |name: &str| {
            let value = match name {
                UPSTREAM => "http://platform-api:8080",
                CONTEXTS => "collections",
                "HOSTS" => "chasesets.test",
                "DATABASE_URL" => "postgresql://api@shared:5432/all",
                _ => return None,
            };
            Some(value.to_owned())
        };
        let config = Config::from(var, crate::CONTEXTS).unwrap();
        let announced: BTreeMap<_, _> = pools(&config)
            .iter()
            .map(|(context, pool)| (*context, pool.wakes()))
            .collect();
        let expected = [
            ("auth", None),
            ("catalog", Some("catalog")),
            ("collections", None),
            ("identity", Some("identity")),
            ("platform-operations", Some("platform-operations")),
        ];
        assert_eq!(announced, BTreeMap::from(expected));
    }

    /// `PLATFORM_API_TEST_DATABASE_URL` is a disposable database. The README has the form this host
    /// connects to, and what else has to be set.
    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL that speaks TLS; run explicitly for changes to the limits"]
    async fn the_server_ends_a_transaction_that_stalls() {
        let url = std::env::var("PLATFORM_API_TEST_DATABASE_URL").unwrap();
        let session = async |limit: Option<&str>| {
            let var = |name: &str| match name {
                UPSTREAM => Some("http://platform-api:8080".to_owned()),
                CONTEXTS => Some("collections".to_owned()),
                "HOSTS" => Some("chasesets.test".to_owned()),
                "DATABASE_URL" => Some(url.clone()),
                "DATABASE_POOL_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS" => limit.map(str::to_owned),
                _ => None,
            };
            let config = Config::from(var, crate::CONTEXTS).unwrap();
            pools(&config)["collections"].session().await.unwrap()
        };
        let shown = async |db: &mut Session| {
            let sql = "SHOW idle_in_transaction_session_timeout";
            let rows = db.batch(sql).await.unwrap();
            rows[0].get(0).unwrap().to_owned()
        };
        let mut db = session(None).await;
        let servers_own = shown(&mut db).await;
        db.begin().await.unwrap();
        assert_eq!(shown(&mut db).await, "15s");
        db.commit().await.unwrap();
        // A pooler gives the server's connection to others next.
        assert_eq!(shown(&mut db).await, servers_own);

        let lock = "SELECT pg_advisory_xact_lock(1)";
        let mut stalled = session(Some("200")).await;
        stalled.begin().await.unwrap();
        stalled.batch(lock).await.unwrap();
        db.begin().await.unwrap();
        let next = tokio::time::timeout(Duration::from_secs(5), db.batch(lock)).await;
        next.expect("the lock is still held").unwrap();
        assert!(stalled.commit().await.is_err());
    }

    #[test]
    fn repeated_credentials_are_one_text_as_in_node() {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("cookie", "a=1"),
            ("authorization", "Bearer one"),
            ("cookie", "b=\u{e9}"),
            ("authorization", "Bearer two"),
        ] {
            headers.append(name, HeaderValue::from_bytes(value.as_bytes()).unwrap());
        }
        let read = credentials(&headers);
        assert_eq!(read.cookie.as_deref(), Some("a=1; b=\u{c3}\u{a9}"));
        assert_eq!(
            read.authorization.as_deref(),
            Some("Bearer one, Bearer two")
        );
        assert!(credentials(&HeaderMap::new()).cookie.is_none());
    }
}
