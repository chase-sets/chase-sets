//! Streams of server-sent events: how many there are, when each is read, and when one ends. What they
//! tell is the contexts' (`native_api_mounts::Feed`).
//!
//! Every stream takes a place in the platform's own database, where the TypeScript API counts its own,
//! so both are counted together and a host that dies gives its places back in time.

use crate::errors;
use chase_sets_api_mounts::{Access, Acting, Caller, Feed, Next, Rule, Steps};
use chase_sets_auth_request_actor::{Actor, Actors, Credentials, Provenance};
use chase_sets_event_store::{self as store, DbError, Param, Pool, Session, Type, create_id};
use chase_sets_realtime_lease::{
    realtime_stream_lease::{
        Command, CounterRow, LeaseSession, Limits, Reply,
        lifecycle::{Admission, ControlPool, LeaseRequest, RenewalTimer, Report},
    },
    stream_tasks::StreamTasks,
};
use corten::http::{Body, Bytes, HeaderValue, Response, header};
use futures_util::{Stream, stream};
use std::{
    collections::HashMap,
    fmt,
    hash::{BuildHasher, Hasher, RandomState},
    num::NonZeroU32,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    time::{sleep, timeout},
};

/// The routes that answer with a stream. Without the platform's own database they stay with the
/// TypeScript API.
pub const ROUTES: [&str; 3] = [
    "/api/marketplace/account/bulk-reprice/jobs/{jobId}/events",
    "/api/marketplace/account/recommendation-jobs/{jobId}/events",
    "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}/events",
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
const WAITING: u32 = 16 * 1024;
const ROOM: u32 = 512;

#[derive(Clone)]
pub struct Streams {
    tasks: StreamTasks,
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

    /// Takes a place for the stream and begins it, or answers why there is none.
    pub async fn open(&self, context: &str, feed: Feed, reader: Reader) -> Response {
        let request = LeaseRequest {
            lease_id: create_id("lse"),
            connection_key: feed.key,
            limits: self.limits,
            renew_ms: self.renew_ms,
        };
        let admitted = self.tasks.admit_lease(
            self.places.clone(),
            request,
            Clock,
            |why| tracing::warn!(reason = %why, "A stream's place was not renewed. It is tried again."),
            report,
        );
        let grant = match admitted.await {
            Ok((Admission::Granted(grant), _)) => grant,
            Ok((Admission::Limited, _)) => return errors::response(feed.full),
            // The host may also be stopping.
            Ok((Admission::Unavailable, _)) | Err(_) => return errors::response(feed.uncounted),
        };
        let reading = Reading {
            steps: Some(feed.steps),
            pause: false,
            told: Instant::now(),
            held: None,
            watch: Watch::new(reader, feed.access),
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
            body.poll_next(cx, Instant::now, |source, cx| source.as_mut().poll_next(cx))
        });
        let mut response = Response::new(Body::from_stream(body).ends_with_client());
        let headers = response.headers_mut();
        let media = HeaderValue::from_static("text/event-stream; charset=utf-8");
        headers.insert(header::CONTENT_TYPE, media);
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response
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
    /// holds one text and no more.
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
            let mut room = self.waiting.clone().acquire_many_owned(ROOM).await.ok()?;
            let read = async {
                let turn = self.reads.acquire().await;
                let read = timeout(LONGEST, steps.next()).await;
                drop(turn);
                read
            };
            let (text, next) = match read.await {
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

/// Whether the caller of a stream may still read it. The TypeScript API asks only once.
struct Watch {
    reader: Reader,
    access: Access,
    due: Instant,
    failures: u8,
}

impl Watch {
    /// The first look comes after half the time or more, so streams that were opened together, as after a
    /// release, are not looked at together.
    fn new(reader: Reader, access: Option<Access>) -> Self {
        let any = RandomState::new().build_hasher().finish() % 1_000;
        let first = CHECK / 2 + CHECK / 2 * any as u32 / 1_000;
        Self {
            access: access.unwrap_or(reader.rule.access),
            reader,
            due: Instant::now() + first,
            failures: 0,
        }
    }

    async fn goes_on(&mut self, checks: &Semaphore) -> bool {
        let Some(before) = &self.reader.caller else {
            return true;
        };
        let now = Instant::now();
        if now < self.due {
            return true;
        }
        self.due = now + CHECK;
        let _turn = checks.acquire().await;
        let asked = self.reader.actors.resolve(&self.reader.credentials);
        match timeout(LONGEST_COUNT, asked).await {
            Ok(Ok(actor)) => {
                self.failures = 0;
                let caller = actor.map(|actor| known(actor).0);
                let is_same = caller.as_ref().is_some_and(|caller| {
                    (&caller.user_id, &caller.account_id) == (&before.user_id, &before.account_id)
                });
                is_same && self.access.is_for(caller.as_ref())
            }
            unknown => {
                self.failures += 1;
                let goes_on = self.failures < FAILURES;
                let reason = match unknown {
                    Ok(Err(why)) => why.to_string(),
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
            let rows = session.query(sql, &[of_texts(keys)]).await?;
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
        | Command::DecrementCounters(keys) => session.execute(sql, &[of_texts(keys)]).await?,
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

fn of_texts<'a, T: store::ToSql + Sync>(texts: &'a T) -> Param<'a> {
    (texts, Type::TEXT_ARRAY)
}

struct Clock;

impl RenewalTimer for Clock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    async fn sleep_until(&mut self, at: Instant) {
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
            tracing::error!(reason = ?report, "A stream found no place to be counted in.");
        }
        Report::Released { .. } => {
            tracing::warn!(reason = ?report, "A stream could not give its place back. It ends by itself.");
        }
    }
}
