//! What the platform API says of itself: `infrastructure/platform-runtime/health.ts` under `/api/health`.
//!
//! The answers are about the process that gives them. As long as the TypeScript API is behind the native
//! host, callers mean that one, so this mount is for a host that has nobody behind it.

use crate::{groups::Groups, routes::READS, status};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Hosted, Mount, Refusals, Rule, Waits,
};
use chase_sets_event_store::Pool;
use http::{Method, StatusCode};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};
use tokio::{sync::watch, time::Instant};

/// The mount. Its database is the control database.
pub const NAME: &str = "platform-health";

const HEALTH: &str = "/api/health";
const LIVE: &str = "/api/health/live";
const READY: &str = "/api/health/ready";

/// The one thing this process needs to be ready.
pub(crate) const CHECK: &str = "control.database";

/// How long one look at the database serves whoever asks next.
pub(crate) const READY_KEPT: Duration = Duration::from_secs(1);
/// The same for a reading of every projection, which visits every database.
pub(crate) const REPLAY_KEPT: Duration = Duration::from_secs(10);
/// How long a caller waits for that reading. It goes on without the caller.
pub(crate) const PATIENCE: Duration = Duration::from_secs(10);

pub(crate) const CHECK_FAILED: &str = "This check failed. The server log has the cause.";
pub(crate) const REPLAY_FAILED: &str =
    "The projection status could not be read. The server log has the cause.";
pub(crate) const REPLAY_PENDING: &str = "The projection status is still being read.";

const fn open(path: &'static str) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[open(HEALTH), open(LIVE), open(READY)],
        relayed: &[],
        projections: &[],
    },
    reads: READS,
    settings: &[],
    answers: |hosted| Arc::new(Health::new(hosted)),
};

struct Health {
    control: Pool,
    groups: Arc<Groups>,
    /// Whether the control database answers.
    ready: Arc<Shared<bool>>,
    /// The whole answer of [`HEALTH`].
    replay: Arc<Shared<Value>>,
}

/// A reading that all share who ask while it is under way, or until it is too old. It goes on when
/// nobody waits for it any more, since another would only queue behind the same databases.
struct Shared<T> {
    kept_for: Duration,
    state: Mutex<State<T>>,
}

struct State<T> {
    kept: Option<(Instant, T)>,
    under_way: Option<watch::Receiver<Option<T>>>,
}

impl<T: Clone + Send + Sync + 'static> Shared<T> {
    fn new(kept_for: Duration) -> Arc<Self> {
        let state = State {
            kept: None,
            under_way: None,
        };
        Arc::new(Self {
            kept_for,
            state: Mutex::new(state),
        })
    }

    /// None when the reading ended without a result, which only a panic does. The next caller begins
    /// another.
    async fn told(self: &Arc<Self>, read: impl Future<Output = T> + Send + 'static) -> Option<T> {
        let mut told = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some((at, result)) = &state.kept
                && at.elapsed() < self.kept_for
            {
                return Some(result.clone());
            }
            match &state.under_way {
                Some(told) if told.has_changed().is_ok() => told.clone(),
                _ => {
                    let (tell, told) = watch::channel(None);
                    state.under_way = Some(told.clone());
                    let shared = self.clone();
                    tokio::spawn(async move {
                        let result = read.await;
                        let mut state = shared.state.lock().unwrap_or_else(PoisonError::into_inner);
                        state.kept = Some((Instant::now(), result.clone()));
                        state.under_way = None;
                        tell.send_replace(Some(result));
                    });
                    told
                }
            }
        };
        let told = told.wait_for(Option::is_some).await.ok()?;
        told.clone()
    }
}

impl Health {
    fn new(hosted: &Hosted) -> Self {
        Self {
            control: hosted.database(NAME),
            groups: Arc::new(Groups::new(hosted, READS)),
            ready: Shared::new(READY_KEPT),
            replay: Shared::new(REPLAY_KEPT),
        }
    }

    async fn is_ready(&self) -> bool {
        let control = self.control.clone();
        let look = async move {
            let looked = match control.session().await {
                Ok(mut db) => db.query("SELECT 1", &[]).await.map(drop),
                Err(why) => Err(why),
            };
            looked.map_err(|why| log(CHECK, &why)).is_ok()
        };
        self.ready.told(look).await.unwrap_or(false)
    }

    async fn status(&self) -> Value {
        let groups = self.groups.clone();
        let read = async move {
            match groups
                .refreshed()
                .await
                .and_then(|told| status::summary(&told))
            {
                Ok(replay) => json!({ "status": replay["status"], "projectionReplay": replay }),
                Err(why) => {
                    log("projection.replay", &why);
                    unread(REPLAY_FAILED)
                }
            }
        };
        match tokio::time::timeout(PATIENCE, self.replay.told(read)).await {
            Ok(told) => told.unwrap_or_else(|| unread(REPLAY_FAILED)),
            Err(_) => unread(REPLAY_PENDING),
        }
    }

    async fn handle(&self, rule: &Rule) -> Answer {
        match rule.path {
            READY => ready(self.is_ready().await),
            HEALTH => Answer::ok(self.status().await),
            _ => Answer::ok(json!({ "status": "ok" })),
        }
    }
}

/// What went wrong is for the log. Anybody may ask these routes.
fn log(check: &str, why: &dyn std::fmt::Display) {
    tracing::warn!(
        r#type = "health.check.failed",
        check,
        error = %why,
        "Platform API health check failed."
    );
}

fn unread(message: &str) -> Value {
    json!({
        "status": "degraded",
        "projectionReplayError": { "status": "degraded", "message": message },
    })
}

fn ready(is_ready: bool) -> Answer {
    if is_ready {
        let check = json!({ "name": CHECK, "status": "ok" });
        return Answer::ok(json!({ "status": "ok", "checks": [check] }));
    }
    let check = json!({ "name": CHECK, "status": "degraded", "message": CHECK_FAILED });
    Answer::new(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({ "status": "degraded", "checks": [check] }),
    )
}

impl Answers for Health {
    fn answer(self: Arc<Self>, rule: &'static Rule, _: Call) -> Answering {
        Box::pin(async move { Ok(self.handle(rule).await) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Limits;
    use std::{
        collections::HashMap,
        sync::atomic::{AtomicUsize, Ordering::Relaxed},
    };

    fn health() -> Health {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let databases = CONTEXT.reads.iter().copied().chain([NAME]);
        Health::new(&Hosted::new(
            databases.map(|name| (name, pool.clone())).collect(),
            HashMap::new(),
            Arc::new(Limits::new(pool)),
        ))
    }

    #[tokio::test]
    async fn without_a_database_it_lives_and_is_not_ready() {
        let health = health();
        for (path, status, says) in [
            (LIVE, 200, "ok"),
            (READY, 503, "degraded"),
            (HEALTH, 200, "degraded"),
        ] {
            let mut rules = CONTEXT.mount.rules.iter();
            let rule = rules.find(|rule| rule.path == path).unwrap();
            let answer = health.handle(rule).await;
            assert_eq!(answer.status.as_u16(), status, "{path}");
            assert_eq!(answer.body["status"], says, "{path}");
            assert!(!answer.body.to_string().contains("nowhere"), "{path}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn who_asks_together_shares_one_reading_and_who_asks_later_its_result() {
        let shared = Shared::new(REPLAY_KEPT);
        let begun = Arc::new(AtomicUsize::new(0));
        let ask = || {
            let begun = begun.clone();
            shared.told(async move {
                let nth = begun.fetch_add(1, Relaxed);
                tokio::time::sleep(Duration::from_secs(30)).await;
                nth
            })
        };
        // Nobody waits for the first to the end, and it ends all the same.
        assert!(tokio::time::timeout(PATIENCE, ask()).await.is_err());
        assert_eq!(tokio::join!(ask(), ask()), (Some(0), Some(0)));
        tokio::time::sleep(REPLAY_KEPT / 2).await;
        assert_eq!(ask().await, Some(0));
        tokio::time::sleep(REPLAY_KEPT / 2).await;
        assert_eq!(ask().await, Some(1));
        assert_eq!(begun.load(Relaxed), 2);
    }

    #[tokio::test]
    async fn a_reading_that_panics_is_begun_again() {
        let shared = Shared::new(REPLAY_KEPT);
        assert_eq!(shared.told(async { panic!("of this test") }).await, None);
        assert_eq!(shared.told(async { 1 }).await, Some(1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_caller_is_told_that_a_long_reading_goes_on() {
        let health = health();
        let never = health.replay.told(std::future::pending());
        assert!(tokio::time::timeout(PATIENCE, never).await.is_err());
        assert_eq!(health.status().await, unread(REPLAY_PENDING));
    }
}
