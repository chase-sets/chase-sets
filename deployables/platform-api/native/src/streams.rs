//! Streams of server-sent events: how many there are, when each is read, and when one ends. What they
//! tell is the contexts' (`native_api_mounts::Feed`).
//!
//! Every stream takes a place in the platform's own database, where the TypeScript API counts its own,
//! so both are counted together and a host that dies gives its places back in time.

use crate::{errors, realtime};
use chase_sets_api_mounts::{Acting, Caller, Feed, Next, Readers, Rule, Scopes, Steps};
use chase_sets_auth_request_actor::{Actor, Actors, Credentials, Provenance};
use chase_sets_event_store::{self as store, DbError, Param, Pool, Session, Type, create_id};
use chase_sets_realtime_lease::{
    realtime_stream_lease::{
        Command, CounterRow, LeaseSession, Limits, Reply,
        lifecycle::{Admission, BodyGrant, ControlPool, LeaseRequest, RenewalTimer, Report},
    },
    stream_tasks::{Receipt, StreamTasks},
};
use corten::http::{Body, Bytes, HeaderValue, Response, header};
use futures_util::{Stream, stream};
use std::{
    collections::HashMap,
    fmt,
    future::Future,
    hash::{BuildHasher, Hasher, RandomState},
    num::NonZeroU32,
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    time::{Instant, sleep, timeout},
};

/// The routes that answer with a stream. Without the platform's own database they stay with the
/// TypeScript API.
pub const ROUTES: [&str; 12] = [
    "/api/catalog/bulk-authoring-jobs/{jobId}/events",
    "/api/catalog/source-observations/bulk-jobs/{jobId}/events",
    "/api/catalog/source-observations/integration-jobs/{jobId}/events",
    "/api/inventory/import-batches/jobs/{jobId}/events",
    "/api/marketplace/account/bulk-reprice/jobs/{jobId}/events",
    "/api/marketplace/account/recommendation-jobs/{jobId}/events",
    "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}/events",
    "/api/marketplace/google-shopping/sync-jobs/{jobId}/events",
    "/api/platform/projections/operations/{operationId}/events",
    realtime::ACCOUNT,
    realtime::PUBLIC,
    "/api/settlement/payouts/reconciliation/jobs/{jobId}/events",
];

/// Where places are counted, and how many there are: the TypeScript API's settings.
pub struct Control {
    pub url: String,
    pub limits: Limits,
    pub renew_ms: NonZeroU32,
}

impl fmt::Debug for Control {
    /// Without the address, which holds a password.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Control")
            .field("global", &self.limits.global)
            .field("per_connection", &self.limits.per_connection)
            .field("ttl_ms", &self.limits.ttl_ms)
            .field("renew_ms", &self.renew_ms)
            .finish()
    }
}

/// `DEFAULT_POLL_INTERVAL_MS`
const PAUSE: Duration = Duration::from_millis(500);
/// `DEFAULT_KEEPALIVE_INTERVAL_MS`
const QUIET: Duration = Duration::from_secs(15);
const ALIVE: Bytes = Bytes::from_static(b": keepalive\n\n");
/// How long a read, or a statement about a place, may take.
const LONGEST: Duration = Duration::from_secs(30);
const LONGEST_COUNT: Duration = Duration::from_secs(5);
/// How often the caller of an open stream is looked at again, and how often that may fail in a row.
const CHECK: Duration = Duration::from_secs(60);
const FAILURES: u8 = 3;
/// How much of what was read may wait for its callers to take it, in all streams together, and how much
/// of that a read has to find free. In KiB.
const WAITING: u32 = 8 * 1024;
const ROOM: u32 = 512;

#[derive(Clone)]
pub struct Streams {
    tasks: StreamTasks,
    /// What requests that are no streams hold and store.
    requests: StreamTasks,
    places: Places,
    limits: Limits,
    renew_ms: NonZeroU32,
    /// By context, how many streams read at once. The other connections are for everybody else.
    reads: Arc<HashMap<&'static str, Arc<Semaphore>>>,
    checks: Arc<Semaphore>,
    waiting: Arc<Semaphore>,
}

/// Who may go on reading a stream.
pub struct Reader {
    pub actors: Actors,
    pub credentials: Credentials,
    pub rule: &'static Rule,
    /// None where the route is open to anyone.
    pub caller: Option<Caller>,
}

impl Streams {
    pub fn new(
        control: &Control,
        pool: store::Limits,
        contexts: impl Iterator<Item = &'static str>,
    ) -> Self {
        let share = (pool.connections / 3).max(1);
        let places = store::Limits {
            connections: share,
            ..pool
        };
        Self {
            tasks: StreamTasks::default(),
            requests: StreamTasks::default(),
            places: Places(Pool::new(control.url.clone(), places)),
            limits: control.limits,
            renew_ms: control.renew_ms,
            reads: Arc::new(
                contexts
                    .map(|name| (name, Arc::new(Semaphore::new(share))))
                    .collect(),
            ),
            checks: Arc::new(Semaphore::new(share)),
            waiting: Arc::new(Semaphore::new(WAITING as usize)),
        }
    }

    /// Ends every stream between two of its events, and gives their places back.
    pub async fn stop(&self) {
        self.tasks.drain().await;
    }

    /// For after the last request has ended: gives back the places those took, and waits for what they
    /// store. What would come later is refused.
    pub async fn finish(&self) {
        if timeout(LONGEST_COUNT, self.requests.drain()).await.is_err() {
            tracing::warn!("The host stops before everything was stored or given back.");
        }
    }

    /// A place under this key, or none where there are as many as there may be.
    async fn admit(
        &self,
        tasks: &StreamTasks,
        key: String,
        limits: Limits,
    ) -> Result<Option<Held>, Uncounted> {
        let request = LeaseRequest {
            lease_id: create_id("lse"),
            connection_key: key,
            limits,
            renew_ms: self.renew_ms,
        };
        let admitted = tasks.admit_lease(
            self.places.clone(),
            request,
            Clock,
            |why| tracing::warn!(reason = %why, "A place was not renewed. It is tried again."),
            report,
        );
        match admitted.await {
            Ok((Admission::Granted(grant), receipt)) => Ok(Some(Held { grant, receipt })),
            Ok((Admission::Limited, _)) => Ok(None),
            // The host may also be stopping.
            Ok((Admission::Unavailable, _)) | Err(_) => Err(Uncounted),
        }
    }

    /// A place for something that is no stream. However many streams there are, only what has the same key
    /// is counted, up to `most`.
    pub async fn place(&self, key: String, most: NonZeroU32) -> Result<Option<Held>, Uncounted> {
        let limits = Limits {
            global: NonZeroU32::MAX,
            per_connection: most,
            ttl_ms: self.limits.ttl_ms,
        };
        self.admit(&self.requests, key, limits).await
    }

    /// The platform's own database, for what a request has to know or to keep before it goes on.
    pub fn database(&self) -> &Pool {
        &self.places.0
    }

    /// Stores something in the platform's own database after its caller has been answered. The host waits
    /// for it before it stops.
    pub fn store<F>(&self, store: impl FnOnce(Pool) -> F + Send + 'static) -> Result<(), Uncounted>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let pool = self.places.0.clone();
        let stored = self.requests.spawn_keeper(move |_| store(pool));
        stored.map(drop).map_err(|_| Uncounted)
    }

    /// Takes a place for the stream and begins it, or answers why there is none.
    pub async fn open(&self, context: &str, feed: Feed, reader: Reader) -> Response {
        let grant = match self.admit(&self.tasks, feed.key, self.limits).await {
            Ok(Some(held)) => held.grant,
            Ok(None) => {
                if let Some(tell) = feed.on_full {
                    tell();
                }
                return errors::response(feed.full);
            }
            Err(Uncounted) => return errors::response(feed.uncounted),
        };
        let reading = Reading {
            steps: Some(feed.steps),
            pause: false,
            told: Instant::now(),
            held: None,
            watch: Watch::new(reader.look(feed.readers)),
            reads: self
                .reads
                .get(context)
                .map_or_else(|| Arc::new(Semaphore::new(1)), Arc::clone),
            checks: Arc::clone(&self.checks),
            waiting: Arc::clone(&self.waiting),
        };
        let source: Source = Box::pin(stream::unfold(reading, Reading::more));
        let mut body = grant.bind(source);
        let body = stream::poll_fn(move |cx| {
            body.poll_next(cx, std::time::Instant::now, |source, cx| {
                source.as_mut().poll_next(cx)
            })
        });
        let mut response = Response::new(Body::from_stream(body).ends_with_client());
        let headers = response.headers_mut();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(feed.media));
        let cache_control = HeaderValue::from_static(feed.cache_control);
        headers.insert(header::CACHE_CONTROL, cache_control);
        response
    }
}

/// Nothing could be counted, or stored.
#[derive(Debug, Eq, PartialEq)]
pub struct Uncounted;

/// A place that is taken. Dropped, it is given back in time.
pub struct Held {
    grant: BodyGrant,
    receipt: Receipt<Report<DbError>>,
}

impl Held {
    /// Gives the place back before anything else is asked for. Whatever goes wrong with that is logged.
    pub async fn give_back(self) {
        drop(self.grant);
        let _ = self.receipt.wait().await;
    }
}

type Source = Pin<Box<dyn Stream<Item = Result<Bytes, String>> + Send>>;

/// An open stream between two of its texts.
struct Reading {
    /// None behind the last.
    steps: Option<Steps>,
    /// Whether the next step waits.
    pause: bool,
    /// When the caller was last told anything.
    told: Instant,
    /// The room of the text before, until its caller has taken it.
    held: Option<OwnedSemaphorePermit>,
    watch: Watch,
    reads: Arc<Semaphore>,
    checks: Arc<Semaphore>,
    waiting: Arc<Semaphore>,
}

impl Reading {
    /// The next text. It is asked for once the one before is on its way, so a caller who does not read
    /// holds one text and no more. A stream that finds no turn to read or no room says that it is alive and
    /// tries again behind the others, so that its caller is still looked at.
    async fn more(mut self) -> Option<(Result<Bytes, String>, Self)> {
        self.held = None;
        loop {
            if self.pause {
                sleep(PAUSE).await;
            }
            if !self.watch.goes_on(&self.checks).await {
                return None;
            }
            let steps = self.steps.take()?;
            let place = async {
                // The turn comes first, so that a slow context keeps no room from the others.
                let turn = self.reads.clone().acquire_owned().await;
                (turn, self.waiting.clone().acquire_many_owned(ROOM).await)
            };
            let patience = QUIET.saturating_sub(self.told.elapsed()).max(PAUSE);
            let Ok((turn, room)) = timeout(patience, place).await else {
                (self.steps, self.pause) = (Some(steps), false);
                self.told = Instant::now();
                return Some((Ok(ALIVE), self));
            };
            let mut room = room.ok()?;
            let read = timeout(LONGEST, steps.next()).await;
            drop(turn);
            let (text, next) = match read {
                Ok(Ok(read)) => read,
                // Its caller connects again and goes on where they were, as with the TypeScript API.
                Ok(Err(why)) => return failed(&why),
                Err(_) => return failed(&"a read of a stream took too long"),
            };
            (self.steps, self.pause) = match next {
                Next::End => (None, false),
                Next::Now(steps) => (Some(steps), false),
                Next::Later(steps) => (Some(steps), true),
            };
            let text = if !text.is_empty() {
                Bytes::from(text)
            } else if self.pause && self.told.elapsed() >= QUIET {
                ALIVE
            } else {
                continue;
            };
            let kib = text.len().div_ceil(1024);
            let spare = (ROOM as usize).saturating_sub(kib);
            drop(room.split(spare));
            self.held = Some(room);
            self.told = Instant::now();
            return Some((Ok(text), self));
        }
    }
}

fn failed(why: &dyn fmt::Display) -> Option<(Result<Bytes, String>, Reading)> {
    tracing::error!(
        r#type = "platform-api.native.failed",
        step = "stream",
        reason = %why,
        "Native API request failed."
    );
    None
}

impl Reader {
    /// None for a stream that is open to anyone.
    fn look(self, readers: Readers) -> Option<Look> {
        let Self {
            actors,
            credentials,
            rule,
            caller,
        } = self;
        let before = caller.filter(|_| readers != Readers::Anyone)?;
        let of = Arc::new((actors, credentials, before, readers));
        Some(Box::new(move || {
            let of = Arc::clone(&of);
            Box::pin(async move {
                let (actors, credentials, before, readers) = &*of;
                let actor = actors.resolve(credentials).await;
                let caller = actor.map_err(|why| why.to_string())?;
                let caller = caller.map(|actor| known(actor).0);
                Ok(caller.as_ref().is_some_and(|caller| {
                    let is_same = (&caller.user_id, &caller.account_id)
                        == (&before.user_id, &before.account_id);
                    is_same
                        && match readers {
                            Readers::AsRuled => rule.access.is_for(Some(caller)),
                            Readers::While(access) => access.is_for(Some(caller)),
                            Readers::WithAll(all) => all.iter().all(|one| caller.may(one)),
                            Readers::Anyone => true,
                        }
                }))
            })
        }))
    }
}

/// Asks whether the caller of a stream may still read it, or answers why that is not known.
type Look =
    Box<dyn Fn() -> Pin<Box<dyn Future<Output = Result<bool, String>> + Send>> + Send + Sync>;

/// Whether the caller of a stream may still read it. The TypeScript API asks only once.
struct Watch {
    look: Option<Look>,
    due: Instant,
    failures: u8,
}

impl Watch {
    /// The first look comes after half the time or more, so streams that were opened together, as after a
    /// release, are not looked at together.
    fn new(look: Option<Look>) -> Self {
        let any = RandomState::new().build_hasher().finish() % 1_000;
        let first = CHECK / 2 + CHECK / 2 * any as u32 / 1_000;
        Self {
            look,
            due: Instant::now() + first,
            failures: 0,
        }
    }

    async fn goes_on(&mut self, checks: &Semaphore) -> bool {
        let Some(look) = &self.look else {
            return true;
        };
        let now = Instant::now();
        if now < self.due {
            return true;
        }
        self.due = now + CHECK;
        let _turn = checks.acquire().await;
        match timeout(LONGEST_COUNT, look()).await {
            Ok(Ok(may)) => {
                self.failures = 0;
                may
            }
            unknown => {
                self.failures += 1;
                let goes_on = self.failures < FAILURES;
                let reason = match unknown {
                    Ok(Err(why)) => why,
                    _ => "it took too long".to_owned(),
                };
                tracing::warn!(
                    reason,
                    goes_on,
                    "The caller of a stream could not be looked up."
                );
                goes_on
            }
        }
    }
}

/// An actor as handlers know them.
pub fn known(actor: Actor) -> (Caller, Acting) {
    let caller = Caller {
        tenant_id: actor.tenant_id,
        user_id: actor.user_id,
        account_id: actor.account_id,
        permissions: actor.permissions,
    };
    let acting = Acting {
        membership_id: actor.membership_id,
        role_key: actor.role_key,
        session_id: (actor.provenance == Provenance::Session).then_some(actor.session_id),
        withheld: actor.withheld,
        grant_id: actor.agent_grant_id,
        signed_in_at: actor.signed_in_at,
        scopes: actor.agent_reach.map(|reach| Scopes {
            granted: reach.scopes,
            of_role: reach.role_permissions,
        }),
    };
    (caller, acting)
}

/// The platform's own database.
#[derive(Clone)]
struct Places(Pool);

/// One use of a connection to it.
struct Place {
    session: Session,
    /// Whether no transaction and no unread answer is left on it.
    is_idle: bool,
}

impl ControlPool for Places {
    type Session = Place;

    async fn checkout(&mut self) -> Result<Place, DbError> {
        Ok(Place {
            session: self.0.session().await?,
            is_idle: true,
        })
    }
}

impl LeaseSession for Place {
    type Error = DbError;

    fn drained(&self) -> bool {
        self.is_idle
    }

    async fn execute(&mut self, command: Command<'_>) -> Result<Reply, DbError> {
        let was_idle = std::mem::replace(&mut self.is_idle, false);
        let ran = timeout(LONGEST_COUNT, run(&mut self.session, &command)).await;
        // One that was given up leaves the session unusable, and it is not used again.
        let ran = ran.unwrap_or(Err(DbError::Lost));
        self.is_idle = match command {
            Command::Begin => false,
            // A COMMIT that is refused has ended its transaction too.
            Command::Commit => matches!(ran, Ok(_) | Err(DbError::Refused(_))),
            Command::Rollback => ran.is_ok(),
            _ => was_idle && ran.is_ok(),
        };
        ran
    }
}

async fn run(session: &mut Session, command: &Command<'_>) -> Result<Reply, DbError> {
    let sql = command.sql();
    let written = match command {
        Command::Begin => {
            session.begin().await?;
            return Ok(Reply::Done);
        }
        Command::Commit => {
            session.commit().await?;
            return Ok(Reply::Done);
        }
        Command::Rollback => {
            session.rollback().await?;
            return Ok(Reply::Done);
        }
        Command::CountLeases(keys) => {
            let keys = keys.as_slice();
            let rows = session.query(sql, &[of_texts(&keys)]).await?;
            let counted = rows.iter().map(|row| {
                Ok(CounterRow {
                    counter_key: store::column(row, 0)?,
                    active_count: store::column(row, 1)?,
                })
            });
            return Ok(Reply::Counters(counted.collect::<Result<_, DbError>>()?));
        }
        Command::LockCounters(keys)
        | Command::StoreCounters(keys)
        | Command::DecrementCounters(keys) => {
            let keys = keys.as_slice();
            session.execute(sql, &[of_texts(&keys)]).await?
        }
        Command::CleanupExpired => session.execute(sql, &[]).await?,
        Command::InsertLease {
            lease_id,
            connection_key,
            ttl_ms,
        } => {
            let ttl = ttl_ms.to_string();
            let of = [of_text(lease_id), of_text(connection_key), of_text(&ttl)];
            session.execute(sql, &of).await?
        }
        Command::Renew { lease_id, ttl_ms } => {
            let ttl = ttl_ms.to_string();
            session
                .execute(sql, &[of_text(lease_id), of_text(&ttl)])
                .await?
        }
        Command::Release(lease_id) => session.execute(sql, &[of_text(lease_id)]).await?,
    };
    Ok(match command {
        Command::Renew { .. } | Command::Release(_) => Reply::Affected(written),
        Command::InsertLease { .. } if written != 1 => Reply::Unexpected,
        _ => Reply::Done,
    })
}

fn of_text<'a, T: store::ToSql + Sync>(text: &'a T) -> Param<'a> {
    (text, Type::TEXT)
}

fn of_texts<'a>(texts: &'a &'a [&'a str]) -> Param<'a> {
    (texts, Type::TEXT_ARRAY)
}

struct Clock;

impl RenewalTimer for Clock {
    fn now(&self) -> std::time::Instant {
        std::time::Instant::now()
    }

    async fn sleep_until(&mut self, at: std::time::Instant) {
        tokio::time::sleep_until(at.into()).await;
    }
}

/// How a place came to its end. A key is an account's, so it is not told.
fn report(report: &Report<DbError>) {
    match report {
        Report::Abandoned
        | Report::Limited
        | Report::Released {
            release: Ok(()), ..
        } => {}
        Report::InvalidRenewalInterval | Report::CheckoutFailed(_) | Report::AcquireFailed(_) => {
            tracing::error!(reason = ?report, "No place could be counted.");
        }
        Report::Released { .. } => {
            tracing::warn!(reason = ?report, "A place could not be given back. It ends by itself.");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Answer, Failed};
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    /// A stream whose steps are these texts, and which goes on with nothing to tell behind them.
    fn reading(texts: Vec<&'static str>, look: Option<Look>) -> Reading {
        let refusals = [Answer::ok(1.into()), Answer::ok(2.into())];
        let feed = Feed::new("account:acc_1".into(), refusals, 0, move |at: usize| {
            let text = texts.get(at).copied();
            async move {
                Ok::<_, Failed>(match text {
                    Some("end") => (String::new(), Next::End),
                    Some("fail") => return Err(Failed("the job could not be read".into())),
                    Some("") => (String::new(), Next::Later(at + 1)),
                    Some(text) => (text.to_owned(), Next::Now(at + 1)),
                    None => (String::new(), Next::Later(at)),
                })
            }
        });
        Reading {
            steps: Some(feed.steps),
            pause: false,
            told: Instant::now(),
            held: None,
            watch: Watch::new(look),
            reads: Arc::new(Semaphore::new(1)),
            checks: Arc::new(Semaphore::new(1)),
            waiting: Arc::new(Semaphore::new(ROOM as usize)),
        }
    }

    async fn told(reading: Reading) -> (String, Reading) {
        let (text, reading) = reading.more().await.unwrap();
        (String::from_utf8(text.unwrap().into()).unwrap(), reading)
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_tells_what_there_is_and_waits_when_there_is_nothing() {
        let began = Instant::now();
        let (text, open) = told(reading(vec!["one", "two", "", "three", "end"], None)).await;
        assert_eq!(text, "one");
        let (text, open) = told(open).await;
        assert_eq!((text.as_str(), began.elapsed()), ("two", Duration::ZERO));
        let (text, open) = told(open).await;
        assert_eq!((text.as_str(), began.elapsed()), ("three", PAUSE));
        assert!(open.more().await.is_none());
        assert!(reading(vec!["fail"], None).more().await.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_with_nothing_to_tell_says_that_it_is_alive() {
        let began = Instant::now();
        let (text, open) = told(reading(vec![], None)).await;
        assert_eq!(text, ": keepalive\n\n");
        assert_eq!(began.elapsed(), QUIET);
        told(open).await;
        assert_eq!(began.elapsed(), QUIET * 2);
    }

    /// A request that was under way when the host was told to stop still ends as any other.
    #[tokio::test]
    async fn requests_store_until_the_last_of_them_has_ended() {
        let control = Control {
            url: "postgresql://nowhere.invalid/none".into(),
            limits: Limits {
                global: NonZeroU32::MIN,
                per_connection: NonZeroU32::MIN,
                ttl_ms: NonZeroU32::MIN,
            },
            renew_ms: NonZeroU32::MIN,
        };
        let pool = store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let streams = Streams::new(&control, pool, std::iter::empty());
        streams.stop().await;
        let stored = Arc::new(AtomicUsize::new(0));
        let store = || {
            let stored = Arc::clone(&stored);
            streams.store(move |_| async move {
                sleep(Duration::from_millis(20)).await;
                stored.fetch_add(1, Ordering::Relaxed);
            })
        };
        assert_eq!(store(), Ok(()));
        streams.finish().await;
        assert_eq!(stored.load(Ordering::Relaxed), 1);
        assert_eq!(store(), Err(Uncounted));
    }

    /// How a stream goes on whose caller is looked up with these results, the last one over and over.
    async fn watched(found: Vec<Result<bool, &'static str>>) -> (usize, Duration) {
        let began = Instant::now();
        let asked = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&asked);
        let look: Look = Box::new(move || {
            let at = counted.fetch_add(1, Ordering::Relaxed).min(found.len() - 1);
            let found = found[at].map_err(str::to_owned);
            Box::pin(async move { found })
        });
        let mut open = reading(vec![], Some(look));
        while began.elapsed() < CHECK * 10 {
            let Some((_, more)) = open.more().await else {
                break;
            };
            open = more;
        }
        (asked.load(Ordering::Relaxed), began.elapsed())
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_ends_once_its_caller_may_no_longer_read_it() {
        let (asked, took) = watched(vec![Ok(true), Ok(false)]).await;
        assert_eq!(asked, 2);
        assert!(
            took >= CHECK * 3 / 2 && took <= CHECK * 2 + PAUSE * 2,
            "{took:?}"
        );
        // Every minute, but the first time after half of one or more.
        let (asked, _) = watched(vec![Ok(true)]).await;
        assert!((9..=11).contains(&asked), "{asked}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_caller_who_cannot_be_looked_up_keeps_the_stream_for_a_while() {
        let failed = || Err("the database is away");
        let (asked, took) = watched(vec![failed(), failed(), Ok(true)]).await;
        assert!(asked > 3 && took >= CHECK * 10, "{asked} {took:?}");
        let (asked, _) = watched(vec![failed(), failed(), Ok(true), failed()]).await;
        assert_eq!(asked, 6);
        let (asked, _) = watched(vec![failed()]).await;
        assert_eq!(asked, 3);
    }

    #[tokio::test(start_paused = true)]
    async fn streams_that_open_together_are_not_looked_at_together() {
        let now = Instant::now();
        let look = || -> Option<Look> { Some(Box::new(|| Box::pin(async { Ok(true) }))) };
        let mut due: Vec<Duration> = (0..1_000).map(|_| Watch::new(look()).due - now).collect();
        due.sort_unstable();
        assert!(due[0] >= CHECK / 2 && due[999] <= CHECK, "{due:?}");
        let in_one_second = due
            .windows(100)
            .any(|some| some[99] - some[0] < Duration::from_secs(1));
        assert!(!in_one_second);
    }

    /// What a caller has not taken keeps its room, and another stream waits for it.
    #[tokio::test(start_paused = true)]
    async fn what_waits_for_its_callers_is_bounded() {
        let large: &'static str = Box::leak("x".repeat(ROOM as usize * 1024).into_boxed_str());
        let (_, slow) = told(reading(vec![large], None)).await;
        let mut other = reading(vec!["one"], None);
        other.waiting = Arc::clone(&slow.waiting);
        assert_eq!(slow.waiting.available_permits(), 0);
        let got = Arc::new(Mutex::new(None));
        let kept = Arc::clone(&got);
        let task = tokio::spawn(async move {
            let (text, _) = told(other).await;
            *kept.lock().unwrap() = Some(text);
        });
        sleep(QUIET / 2).await;
        assert!(got.lock().unwrap().is_none());
        drop(slow);
        task.await.unwrap();
        assert_eq!(got.lock().unwrap().as_deref(), Some("one"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_without_room_or_a_turn_says_that_it_is_alive_and_goes_on_later() {
        for by_room in [true, false] {
            let stream = reading(vec!["one"], None);
            let (short, all) = if by_room {
                (Arc::clone(&stream.waiting), ROOM)
            } else {
                (Arc::clone(&stream.reads), 1)
            };
            let taken = short.acquire_many_owned(all).await.unwrap();
            let begun = Instant::now();
            let (text, stream) = told(stream).await;
            assert_eq!((text.as_bytes(), begun.elapsed()), (&ALIVE[..], QUIET));
            // What it did not get is not kept from the others meanwhile.
            let free = (
                stream.reads.available_permits(),
                stream.waiting.available_permits(),
            );
            assert_eq!(free, if by_room { (1, 0) } else { (0, ROOM as usize) });
            let (text, stream) = told(stream).await;
            assert_eq!((text.as_bytes(), begun.elapsed()), (&ALIVE[..], QUIET * 2));
            drop(taken);
            assert_eq!(told(stream).await.0, "one");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_caller_is_looked_at_while_there_is_no_room() {
        let look: Look = Box::new(|| Box::pin(async { Ok(false) }));
        let stream = reading(vec!["one"], Some(look));
        let _taken = stream.waiting.clone().acquire_many_owned(ROOM).await;
        let mut next = Some(stream);
        let mut alive = 0;
        while let Some(stream) = next {
            next = match stream.more().await {
                Some((text, stream)) => {
                    assert_eq!(text.unwrap(), ALIVE);
                    alive += 1;
                    Some(stream)
                }
                None => None,
            };
        }
        assert!((1..=8).contains(&alive), "{alive}");
    }
}
