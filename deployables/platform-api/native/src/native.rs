//! What a request to an owned route passes before its handler runs, in order, and what is made of
//! the handler's answer.

use crate::{
    agent_tools::{self, Here, calls::Calls},
    config::{AUTH, Config, IDENTITY, PLATFORM_OPERATIONS},
    errors, files,
    freshness::Freshness,
    ownership::Owned,
    pages::{self, Page},
    streams::{self, Reader, Streams, known},
};
use chase_sets_api_mounts::{
    self as mounts, Access, Answers, Call, Commits, Context, Failed, Granted, Hosted, LARGEST_BODY,
    Limits, Patience, Query, Rule, Unfresh, Unread, Wanted, origin, text_of, wait,
};
use chase_sets_auth_request_actor::{Actor, Actors, Credentials, Unresolved};
use chase_sets_event_store::{
    Pool, Trace,
    room::{self, Full, Held, Kept, Room, holds, takes_files, takes_in},
};
use chase_sets_platform_control_api::health;
use corten::{
    Answer, AnyAnswer, Params, Signal,
    answer::{AnyInputs, Format, NotAFeed},
    extract::bytes_up_to,
    http::{Body, Bytes, HeaderValue, IntoResponse, Method, Request, Response, StatusCode},
};
use http_body::Body as _;
use std::{
    collections::HashMap,
    fmt,
    future::poll_fn,
    pin::pin,
    sync::{Arc, Mutex, OnceLock, PoisonError},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tracing::Instrument;

/// How many answers too large for this host the TypeScript API makes for it at once. It holds each of
/// them whole.
const TURNS: usize = 4;
const TURN_WAIT: Duration = Duration::from_secs(5);
/// How long a context may take at the start. A container that does not listen for a minute is ended without a word.
const TO_BEGIN: Duration = Duration::from_secs(20);

struct Shared {
    /// Each context's handlers, by the name of its mount.
    contexts: HashMap<&'static str, Arc<dyn Answers>>,
    /// None when no context is enabled.
    hosted: Option<Hosted>,
    actors: Option<Actors>,
    patience: Patience,
    freshness: Freshness,
    /// Whether a proxy in front says which address a caller used.
    trusts_forwarded: bool,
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
    /// Or the one that was not.
    pub unread: Option<Unopened>,
    /// The room of that body.
    pub kept: Option<Arc<Kept>>,
    /// Of a request that is too large for this host, until its answer has been taken.
    pub turn: Option<Arc<OwnedSemaphorePermit>>,
}

/// A body nobody has read, for the first who asks.
#[derive(Clone)]
pub struct Unopened(Arc<Mutex<Option<Body>>>);

impl Unopened {
    fn new(body: Body) -> Self {
        Self(Arc::new(Mutex::new(Some(body))))
    }

    pub fn take(&self) -> Option<Body> {
        let mut body = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        body.take()
    }
}

impl fmt::Debug for Unopened {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Unopened")
    }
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
        let streams = config.streams.as_ref().map(|control| {
            let contexts = config.ownership.contexts().iter();
            let names = contexts.map(|context| context.mount.name);
            Streams::new(control, config.databases.limits, names)
        });
        let hosted = pool(PLATFORM_OPERATIONS).map(|policies| {
            let limits =
                Arc::new(Limits::new(policies).telling_stale(crate::observe::stale_limits));
            let hosted = Hosted::new(pools.clone(), config.settings.clone(), limits)
                .with_patience(config.patience);
            // Before any handler asks for it.
            hosted.shared(|| Here::new(&config.ownership, streams.as_ref()));
            hosted
        });
        let answers = |hosted: &Hosted| {
            let ready = |context: &&'static Context| (context.mount.name, hosted.answers(context));
            config.ownership.contexts().iter().map(ready).collect()
        };
        Self(Arc::new(Shared {
            contexts: hosted.as_ref().map(answers).unwrap_or_default(),
            hosted,
            actors,
            patience: config.patience,
            freshness: Freshness::for_service(),
            trusts_forwarded: origin::trusts_forwarded(|name| {
                config.settings.get(name).map(String::as_str)
            }),
            streams,
            room: Room::new(config.room, config.databases.limits.wait),
            turns: Arc::new(Semaphore::new(TURNS)),
        }))
    }

    /// What Kubernetes is told. A host with the TypeScript API behind it is ready as soon as it serves, since that
    /// one is asked for itself.
    pub async fn is_ready(&self) -> bool {
        match self.0.contexts.get(health::NAME) {
            Some(health) => health::is_ready(Arc::clone(health)).await,
            None => true,
        }
    }

    /// What the contexts do before the first request. The host does not start where one of them fails or takes long.
    pub async fn begin(&self) -> Result<(), String> {
        for (name, answers) in &self.0.contexts {
            let begun = tokio::time::timeout(TO_BEGIN, answers.clone().begin()).await;
            let begun = begun.map_err(|_| format!("{name} could not begin within {TO_BEGIN:?}"))?;
            begun.map_err(|failed| format!("{name} could not begin: {failed}"))?;
        }
        Ok(())
    }

    pub fn streams(&self) -> Option<Streams> {
        self.0.streams.clone()
    }

    /// Which tools of agents a call is answered of, and which are left, where the mount for them is enabled.
    pub fn called(&self) -> Option<[Vec<&'static str>; 2]> {
        let is_on = self.0.contexts.contains_key(agent_tools::NAME);
        let hosted = self.0.hosted.as_ref().filter(|_| is_on);
        hosted.map(Calls::names_in)
    }

    /// Whether answers under a rule may take longer than others.
    pub fn is_slow(&self, owned: &Owned) -> bool {
        let answers = self.0.contexts.get(owned.mount.name);
        answers.is_some_and(|answers| answers.is_slow(owned.rule))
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
                unread: None,
            }),
            _ => errors::response(mounts::Answer::busy()),
        }
    }

    /// The same, where the host and not Corten says which pages of other sites may ask.
    async fn answer_page(
        &self,
        page: &Page,
        owned: Owned,
        signal: Signal,
        mut request: Request,
    ) -> Response {
        let headers = request.headers();
        let own = page.is_judged().then(|| {
            let trusts_forwarded = self.0.trusts_forwarded;
            origin::of(|name| text_of(headers, name), trusts_forwarded)
        });
        let origin = match page.judge(own.flatten().as_deref()) {
            Ok(origin) => origin,
            Err(refused) => return refused,
        };
        let mut response = if owned.rule.method == Method::OPTIONS {
            pages::asked_before()
        } else {
            page.give_back(request.headers_mut());
            self.answer(owned, signal, request).await
        };
        if let Some(origin) = origin {
            pages::allow(response.headers_mut(), origin);
        }
        response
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

        let (actor, granted) = match rule.access {
            Access::Open => (None, Vec::new()),
            Access::Optional
            | Access::SignedIn
            | Access::Permission(_)
            | Access::AnyOf(_)
            | Access::AllOf(_) => {
                let credentials = Credentials::of(&parts.headers);
                let asks = answers.asks_grants(rule);
                match room::looks(caller_of(actors, &credentials, asks)).await {
                    (Ok(found), _) => found,
                    (Err(_), true) => return busy(),
                    (Err(why), false) => return failed("caller", &why),
                }
            }
        };
        let (caller, acting) = actor.map(known).unzip();
        let is_agents = is_for_agents(rule.path)
            || (acting.as_ref()).is_some_and(|acting| acting.grant_id.is_some());
        if let Some(refused) = rule.refuse(caller.as_ref()) {
            return errors::response(refused);
        }
        let started = Instant::now();
        let looking = wait(mount, rule, &parts.headers, hosted, shared.patience);
        let (waited, found_no_connection) = room::looks(looking).await;
        if let Some(audit) = &waited.audit {
            let elapsed = started.elapsed();
            (shared.freshness).record(mount, rule, &parts.headers, audit, elapsed);
        }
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
            credentials: Credentials::of(&parts.headers),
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
            let granted = granted.clone();
            (answers.clone()).answer_granted(rule, call, acting.clone(), granted)
        };
        let has_stored = || !commits.headers().is_empty();
        let (mut sent_body, mut unread_body) = (None, None);
        let is_read = rule.method == Method::GET && !answers.stores(rule);
        let (answered, held) = if is_read {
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
            let unread = Unopened::new(body);
            let still = unread.clone();
            let body = mounts::Body::wanted(async move |wanted: Wanted| {
                let most = wanted.most;
                if wanted.is_files && size.is_some_and(|size| size <= most && !takes_files(size)) {
                    return Err(Unread::NoRoom);
                }
                let body = still.take().ok_or(Unread::Broken)?;
                let body = if wanted.is_files {
                    files_of(body, size.filter(|size| *size <= most)).await?
                } else {
                    read(body, size, most, &refuses).await?
                };
                Ok(keeps.get_or_init(|| body).clone())
            });
            // What a write has begun it also ends, so its caller's leaving never leaves it between
            // two commits.
            let answering = begin(body, parts.headers).instrument(tracing::Span::current());
            let room = shared.room.clone();
            let (answered, held) = signal
                .finish(|_| async move { room.write(answering).await })
                .await;
            unread_body = unread.take();
            // What is in a body can need too much too, whatever its handler made of that.
            if held.left_nothing() && !has_stored() {
                // A handler that needs nothing of a body leaves it unread.
                let no_room = held.had_no_room();
                let body = match (no_room, unread_body.take_if(|_| no_room)) {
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
            Ok(answer) if answer.is_relayed() && (has_stored() || !held.left_nothing()) => {
                failed("handler", &"only what stored nothing is relayed")
            }
            Ok(answer) if answer.is_relayed() => {
                if rule.method == Method::GET {
                    return handed_over(HandedOver::default());
                }
                // One of the two is there: a body that broke off was refused.
                return handed_over(HandedOver {
                    kept: Some(Arc::new(
                        held.keep(sent_body.as_ref().map_or(0, Bytes::len)),
                    )),
                    body: sent_body,
                    unread: unread_body.map(Unopened::new),
                    turn: None,
                });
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
                    None => errors::response_of(answer, is_agents, |text| kept(text, held)),
                }
            }
            Err(_) if held.had_no_connection() && held.left_nothing() && !has_stored() => busy(),
            Err(Failed(why)) if held.had_no_room() => failed(
                "room",
                &format_args!("a write needs more than it may have, and ended with: {why}"),
            ),
            Err(Failed(why)) => failed("handler", &why),
        };
        for (name, value) in answers.always(rule) {
            let value = HeaderValue::from_static(value);
            response.headers_mut().insert(*name, value);
        }
        // A read that stored something doesn't tell of it, as in the TypeScript API.
        if rule.method == Method::GET {
            return response;
        }
        for (name, value) in commits.headers() {
            // Percent-escapes, digits and ids: always a header's text.
            if let Ok(value) = HeaderValue::try_from(value) {
                response.headers_mut().insert(name, value);
            }
        }
        response
    }
}

/// Who sent a request, with what their account was given beside their role where somebody asks for that.
async fn caller_of(
    actors: &Actors,
    credentials: &Credentials,
    asks_grants: bool,
) -> Result<(Option<Actor>, Vec<Granted>), Unresolved> {
    if !asks_grants {
        return Ok((actors.resolve(credentials).await?, Vec::new()));
    }
    let Some(described) = actors.describe(credentials).await? else {
        return Ok((None, Vec::new()));
    };
    let granted = described.capabilities.into_iter().map(|one| Granted {
        key: one.key,
        assignment_id: one.assignment_id,
        version: one.version,
    });
    Ok((Some(described.actor), granted.collect()))
}

/// Each context's database, by the context's name. Those that share a database share its
/// connections, and each announces its own commits. Those left out have a pool without an address, which opens nothing.
fn pools(config: &Config) -> HashMap<&'static str, Pool> {
    let databases = &config.databases;
    let mut by_url: HashMap<&str, Pool> = HashMap::new();
    let left_out = databases.left_out.iter();
    let left_out = left_out.map(|name| (*name, Pool::new("", databases.limits)));
    let opened = databases.urls.iter().map(|(context, url)| {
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
    });
    opened.chain(left_out).collect()
}

/// Whether only agents ask here, whoever signed them in: `createAgentAnswerMiddleware`.
fn is_for_agents(path: &str) -> bool {
    let first = path.split('/').nth(1);
    first.is_some_and(|first| ["mcp", "ucp"].contains(&first))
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

/// A body that is files, of the length it says it has. It is in one piece, which is made once.
async fn files_of(body: Body, size: Option<usize>) -> Result<Bytes, Unread> {
    let size = size.ok_or(Unread::TooLarge)?;
    let mut all = Vec::with_capacity(size);
    let mut body = pin!(body);
    while let Some(frame) = poll_fn(|cx| body.as_mut().poll_frame(cx)).await {
        let data = frame.map_err(|_| Unread::Broken)?.into_data();
        all.extend_from_slice(&data.unwrap_or_default());
        if all.len() > size {
            return Err(Unread::Broken);
        }
    }
    (all.len() == size)
        .then(|| all.into())
        .ok_or(Unread::Broken)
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
    /// Of a route with a rule of its own on which pages may ask.
    pub page: Option<Page>,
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

async fn answer_shopping(
    _: Params<shopping::Rest<'_>>,
    signal: Signal,
    request: Request,
) -> Answered {
    matched(signal, request).await
}

async fn answer_assets(_: Params<assets::Rest<'_>>, signal: Signal, request: Request) -> Answered {
    matched(signal, request).await
}

async fn answer_photos(_: Params<photos::Rest<'_>>, signal: Signal, request: Request) -> Answered {
    matched(signal, request).await
}

async fn answer_extension(
    _: Params<extension::Rest<'_>>,
    signal: Signal,
    request: Request,
) -> Answered {
    matched(signal, request).await
}

/// One that may take longer: the relay asks for it below a prefix of its own, which has another deadline.
async fn answer_slowly(
    _: Params<slow::Rest<'_>>,
    signal: Signal,
    mut request: Request,
) -> Answered {
    let asked = request.uri().path_and_query();
    let asked = asked.and_then(|asked| asked.as_str().strip_prefix(SLOW)?.parse().ok());
    if let Some(asked) = asked {
        *request.uri_mut() = asked;
    }
    matched(signal, request).await
}

async fn matched(signal: Signal, mut request: Request) -> Answered {
    let Some(Matched {
        native,
        owned,
        page,
    }) = request.extensions_mut().remove()
    else {
        tracing::error!(
            r#type = "platform-api.native.unmatched",
            "A request reached the native routes without a rule."
        );
        return Answered(errors::internal());
    };
    Answered(match page {
        Some(page) => native.answer_page(&page, owned, signal, request).await,
        None => native.answer(owned, signal, request).await,
    })
}

/// One route for all of them, and others for `/.well-known`, `/mcp`, `/ucp`, `/channel-connector` and the
/// files of a local stack: Corten's are types, one for each address, while these are data a context's
/// crate lists and configuration turns on. The relay has matched the rule.
#[corten::routes(api = ApiRoot)]
pub mod routes {
    #[route("/api")]
    pub struct ApiRoot;

    #[route("/api/{*rest}", any = answer)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

/// Where the relay asks for what may take longer. A caller who asks there is relayed, as for any
/// address no context has.
pub const SLOW: &str = "/native-host/slow";
/// As long as the ingress waits for an answer.
pub const SLOWLY: Duration = Duration::from_secs(60);

#[corten::routes(api = SlowRoot)]
pub mod slow {
    #[route("/native-host/slow")]
    pub struct SlowRoot;

    #[route("/native-host/slow/{*rest}", any = answer_slowly)]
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

#[corten::routes(api = AssetsRoot)]
pub mod assets {
    #[route("/catalog-assets")]
    pub struct AssetsRoot;

    #[route("/catalog-assets/{*rest}", any = answer_assets)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

#[corten::routes(api = PhotosRoot)]
pub mod photos {
    #[route("/marketplace-listing-photos")]
    pub struct PhotosRoot;

    #[route("/marketplace-listing-photos/{*rest}", any = answer_photos)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

#[corten::routes(api = ShoppingRoot)]
pub mod shopping {
    #[route("/ucp")]
    pub struct ShoppingRoot;

    #[route("/ucp/{*rest}", any = answer_shopping)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

#[corten::routes(api = ExtensionRoot)]
pub mod extension {
    #[route("/channel-connector")]
    pub struct ExtensionRoot;

    #[route("/channel-connector/{*rest}", any = answer_extension)]
    pub struct Rest<'a> {
        pub rest: &'a str,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{CONTEXTS, EXCEPT, UPSTREAM};
    use chase_sets_event_store::{DbError, Session};
    use std::{collections::BTreeMap, time::Duration};

    /// Checkout's handlers are made before the first request, those of its changes too.
    #[tokio::test]
    async fn a_context_whose_changes_are_made_elsewhere_has_handlers_without_their_database() {
        let var = |name: &str| {
            let value = match name {
                UPSTREAM => "http://platform-api:8080",
                CONTEXTS => "checkout",
                EXCEPT => "checkout:writes",
                "HOSTS" => "chasesets.test",
                "STRIPE_PUBLISHABLE_KEY" | "CHASE_SETS_CHECKOUT_CLOSED" => "something",
                "DATABASE_URL_PRICING" | "DATABASE_URL_CHANNELS" => return None,
                _ if name.starts_with("DATABASE_URL_") => "postgresql://api@own:5432/one",
                _ => return None,
            };
            Some(value.to_owned())
        };
        let config = Config::from(var, crate::CONTEXTS).unwrap();
        assert!(Native::new(&config).0.contexts.contains_key("checkout"));
        let opened = pools(&config);
        for name in ["pricing", "channels"] {
            let opened = opened[name].session().await;
            assert!(matches!(opened, Err(DbError::Unavailable)), "{name}");
        }
    }

    #[test]
    fn all_of_mcp_and_ucp_is_for_agents() {
        for path in ["/mcp", "/mcp/registry", "/ucp/v1/checkout-sessions/{id}"] {
            assert!(is_for_agents(path), "{path}");
        }
        for path in ["/api/mcp", "/mcps", "/.well-known/ucp", "/"] {
            assert!(!is_for_agents(path), "{path}");
        }
    }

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
            ("pricing", None),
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
}
