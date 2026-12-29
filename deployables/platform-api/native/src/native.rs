//! What a request to an owned route passes before its handler runs, in order, and what is made of
//! the handler's answer.

use crate::{
    config::{AUTH, Config, IDENTITY, PLATFORM_OPERATIONS},
    errors,
    ownership::Owned,
    streams::{self, Reader, Streams, known},
};
use chase_sets_api_mounts::{
    self as mounts, Access, Answers, Call, Commits, Context, Failed, Hosted, Limits, Patience,
    Query, Unfresh, Unread, wait,
};
use chase_sets_auth_request_actor::{Actors, Credentials};
use chase_sets_event_store::{Pool, Trace};
use corten::{
    Answer, AnyAnswer, Params, Signal,
    answer::{AnyInputs, Format, NotAFeed},
    extract::bytes_up_to,
    http::{
        Body, Bytes, HeaderMap, HeaderValue, IntoResponse, Method, Request, Response, StatusCode,
        header,
    },
};
use std::{collections::HashMap, fmt, sync::Arc, time::Instant};
use tracing::Instrument;

struct Shared {
    /// Each context's handlers, by the name of its mount.
    contexts: HashMap<&'static str, Arc<dyn Answers>>,
    /// None when no context is enabled.
    hosted: Option<Hosted>,
    actors: Option<Actors>,
    patience: Patience,
    /// None where no stream can be counted.
    streams: Option<Streams>,
}

/// On a response whose request the TypeScript API is to answer. The relay sends that request on in
/// place of the response, which says nothing and is no failure to those that see it before.
#[derive(Clone, Copy, Debug)]
pub struct HandedOver;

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
        }))
    }

    pub fn streams(&self) -> Option<Streams> {
        self.0.streams.clone()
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
                match actors.resolve(&credentials(&parts.headers)).await {
                    Ok(actor) => actor,
                    Err(why) => return failed("caller", &why),
                }
            }
        };
        let (caller, acting) = actor.map(known).unzip();
        if let Some(refused) = rule.refuse(caller.as_ref()) {
            return errors::response(refused);
        }
        let started = Instant::now();
        let waited = wait(mount, rule, &parts.headers, hosted, shared.patience).await;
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
        let call = Call {
            caller,
            params: rule.params(parts.uri.path()),
            query: Query::parse(parts.uri.query()),
            headers: parts.headers,
            body: mounts::Body::up_to(|most| read(body, most)),
            trace: trace(),
            commits: commits.clone(),
        };
        let answering = answers.clone().answer_acting(rule, call, acting);
        let answered = if rule.method == Method::GET {
            answering.await
        } else {
            // What a write has begun it also ends, so its caller's leaving never leaves it between
            // two commits.
            let answering = answering.instrument(tracing::Span::current());
            signal.finish(|_| answering).await
        };
        let mut response = match answered {
            Ok(answer) if answer.is_relayed() => {
                if rule.method == Method::GET && commits.headers().is_empty() {
                    let mut response = Response::new(Body::empty());
                    response.extensions_mut().insert(HandedOver);
                    return response;
                }
                failed("handler", &"only a read that stored nothing is relayed")
            }
            Ok(answer) => match answer.take_feed() {
                None => errors::response(answer),
                Some(feed) => match (&shared.streams, reader) {
                    (Some(streams), Some(reader)) => {
                        return streams.open(mount.name, feed, reader).await;
                    }
                    _ => failed("handler", &"a stream has nowhere to be counted"),
                },
            },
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

async fn read(body: Body, most: usize) -> Result<Bytes, Unread> {
    match bytes_up_to(body, most).await {
        Ok(Some(bytes)) => Ok(bytes),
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

async fn answer(_: Params<routes::Rest<'_>>, signal: Signal, mut request: Request) -> Answered {
    let Some(Matched { native, owned }) = request.extensions_mut().remove() else {
        tracing::error!(
            r#type = "platform-api.native.unmatched",
            "A request reached the native routes without a rule."
        );
        return Answered(errors::internal());
    };
    Answered(native.answer(owned, signal, request).await)
}

/// One route for all of them: Corten's are types, one for each address, while these are data a
/// context's crate lists and configuration turns on. The relay has matched the rule.
#[corten::routes(api = ApiRoot)]
pub mod routes {
    #[route("/api")]
    pub struct ApiRoot;

    #[route("/api/{*rest}", any = answer)]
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
