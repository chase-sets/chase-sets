//! What an agent's platform tells of itself at the address the agent names: `createUcpProfileResolver`.
//! README.md lists the limits.

use super::validity;
use chase_sets_api_mounts::{
    Failed, Limit, Limiter, Setting,
    rows::{self, Bind},
};
use chase_sets_auth_webhook_dispatch_runner::send::{Sender, Unread};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::time;
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{sync::watch, time::Instant};
use tracing::Instrument;
use url::Url;

/// The longest one address is waited for, from looking up its host to the end of its answer.
const LIMIT: Duration = Duration::from_secs(5);
/// The longest profile that is read.
const LONGEST: usize = 128 * 1024;
/// How long a profile is taken from the table before its platform is asked again.
const LIFE_MS: i64 = 300_000;
/// Addresses this process asks at once.
const AT_ONCE: usize = 4;
/// Addresses this process asks in a minute.
const A_MINUTE: usize = 60;
/// Addresses this process asks in a minute for one caller, unless its settings say otherwise.
const FOR_ONE: Limit = Limit {
    max: 10,
    window_ms: 60_000,
    disabled: false,
};
const SURFACE: &str = "ucp.profile-fetch.ip";
const KEY: &str = "UCP_PROFILE_FETCH_IP";
/// Profiles that are kept at once, and those past their time that go whenever one is kept.
const MOST_KEPT: i64 = 1_000;
const MOST_DROPPED: i64 = 100;

const fn may(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}
/// What the host may be told of the limit for one caller.
pub const SETTINGS: &[Setting] = &[
    may("CHASE_SETS_RATE_LIMITS_DISABLED"),
    may("CHASE_SETS_RATE_LIMIT_UCP_PROFILE_FETCH_IP_MAX"),
    may("CHASE_SETS_RATE_LIMIT_UCP_PROFILE_FETCH_IP_WINDOW_MS"),
    may("CHASE_SETS_RATE_LIMIT_UCP_PROFILE_FETCH_IP_DISABLED"),
];

const KEPT: &str = "SELECT profile FROM platform_ucp_agent_profiles WHERE profile_url = $1 AND expires_at > $2::timestamptz";
/// While as many are kept as may be, this one is answered with and asked for again the next time.
const KEEP: &str = "INSERT INTO platform_ucp_agent_profiles (profile_url, profile, fetched_at, expires_at, last_error, updated_at)
 SELECT $1::text, $2::jsonb, $3::timestamptz, $4::timestamptz, NULL, now()
 WHERE (SELECT count(*) FROM platform_ucp_agent_profiles WHERE expires_at > $3::timestamptz AND profile_url <> $1::text) < $5
 ON CONFLICT (profile_url) DO UPDATE SET profile = EXCLUDED.profile, fetched_at = EXCLUDED.fetched_at,
 expires_at = EXCLUDED.expires_at, last_error = NULL, updated_at = EXCLUDED.updated_at";
/// Waits for nobody: one that is being kept anew is not to go.
const DROP: &str = "WITH expired AS MATERIALIZED (
   SELECT profile_url FROM platform_ucp_agent_profiles WHERE expires_at <= $1::timestamptz
   ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED
 )
 DELETE FROM platform_ucp_agent_profiles AS kept USING expired WHERE kept.profile_url = expired.profile_url";

/// Why there is no profile.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unresolved {
    /// Its address is not one to ask.
    Address,
    Unreachable,
    Malformed,
    /// Its caller has named too many that were not kept, and may again after so many seconds.
    TooMany(i64),
}

impl Unresolved {
    pub fn code(self) -> &'static str {
        match self {
            Self::Address => "invalid_profile_url",
            Self::Unreachable => "profile_unreachable",
            Self::Malformed => "profile_malformed",
            Self::TooMany(_) => "rate_limited",
        }
    }
}

impl From<Unread> for Unresolved {
    fn from(unread: Unread) -> Self {
        match unread {
            Unread::Refused => Self::Address,
            Unread::Unreachable => Self::Unreachable,
            Unread::TooLong => Self::Malformed,
        }
    }
}

type Told = Result<Arc<Value>, Unresolved>;

/// Where profiles are kept for every process.
pub trait Store: Send + Sync + 'static {
    /// One that may still be used.
    fn kept(&self, address: &str) -> impl Future<Output = Result<Option<Value>, Failed>> + Send;
    fn keep(
        &self,
        address: &str,
        profile: &Value,
    ) -> impl Future<Output = Result<(), Failed>> + Send;
}

fn now_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| since.as_millis() as i64)
}

fn iso(ms: i64) -> Result<String, Failed> {
    time::iso(ms).ok_or_else(rows::unread)
}

impl Store for Pool {
    async fn kept(&self, address: &str) -> Result<Option<Value>, Failed> {
        let now = iso(now_ms())?;
        let found = rows::all(self, KEPT, &[Bind::Text(address), Bind::Text(&now)]).await?;
        let mut row = found.into_iter().next();
        Ok(row.as_mut().and_then(|row| row.remove("profile")))
    }

    async fn keep(&self, address: &str, profile: &Value) -> Result<(), Failed> {
        let now = now_ms();
        let (now, until) = (iso(now)?, iso(now + LIFE_MS)?);
        let profile = profile.to_string();
        let binds = [address, &profile, &now, &until].map(Bind::Text);
        let binds = [&binds[..], &[Bind::Whole(MOST_KEPT)]].concat();
        rows::all(self, KEEP, &binds).await?;
        let binds = [Bind::Text(&now), Bind::Whole(MOST_DROPPED)];
        rows::all(self, DROP, &binds).await.map(drop)
    }
}

struct Shared<S> {
    store: S,
    /// None where this machine has no way to make a secure connection. No address is asked then.
    sender: Option<Sender>,
    under_way: Mutex<HashMap<String, watch::Receiver<Option<Told>>>>,
    /// When the last minute's requests began.
    begun: Mutex<VecDeque<Instant>>,
    /// Those begun for each caller.
    callers: Limiter,
}

/// The rule for one caller, as the host's settings have it.
pub fn for_one<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Limit {
    FOR_ONE.configured(KEY, setting)
}

/// The profiles of platforms. What it asks of them is bounded for this process.
pub struct Profiles<S>(Arc<Shared<S>>);

fn lock<T>(shared: &Mutex<T>) -> MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Says why and at which host, and nothing else of the address or of what is there.
fn failed(why: Unresolved, url: Option<&Url>) -> Unresolved {
    let host = url.and_then(Url::host_str).unwrap_or_default();
    let kind = why.code();
    tracing::warn!(kind, host, "UCP platform profile resolution failed.");
    why
}

impl<S: Store> Profiles<S> {
    pub fn new(store: S, sender: Option<Sender>, for_one: Limit) -> Self {
        Self(Arc::new(Shared {
            store,
            sender,
            under_way: Mutex::default(),
            begun: Mutex::default(),
            callers: Limiter::new(SURFACE, for_one),
        }))
    }

    /// The profile at an address: the one that is kept, or else what its platform answers now. Only what
    /// is asked of a platform counts for its caller.
    pub async fn resolve(&self, address: &str, caller: &str) -> Told {
        let shared = &self.0;
        let url = Url::parse(address).map_err(|_| failed(Unresolved::Address, None))?;
        let fail = |why| failed(why, Some(&url));
        let sender = shared.sender.as_ref();
        let sender = sender.ok_or_else(|| fail(Unresolved::Unreachable))?;
        if !sender.allows(&url) {
            return Err(fail(Unresolved::Address));
        }
        let key = url.as_str();
        let under_way = lock(&shared.under_way).get(key).cloned();
        if let Some(under_way) = under_way {
            return told(under_way).await;
        }
        let kept = shared.store.kept(key).await;
        let kept = kept.map_err(|_| fail(Unresolved::Unreachable))?;
        if let Some(profile) = kept.filter(validity::is_profile) {
            return Ok(Arc::new(profile));
        }
        told(self.ask(sender, &url, caller)?).await
    }

    /// Asks in a task of its own, so that one caller's leaving does not end it for the others.
    fn ask(
        &self,
        sender: &Sender,
        url: &Url,
        caller: &str,
    ) -> Result<watch::Receiver<Option<Told>>, Unresolved> {
        let callers = &self.0.callers;
        let mut under_way = lock(&self.0.under_way);
        if let Some(under_way) = under_way.get(url.as_str()) {
            return Ok(under_way.clone());
        }
        if let Some(seconds) = callers.is_used_up(caller) {
            return Err(Unresolved::TooMany(seconds));
        }
        if under_way.len() >= AT_ONCE || self.0.may_begin(false).is_err() {
            return Err(failed(Unresolved::Unreachable, Some(url)));
        }
        callers.limited_as_made(caller);
        let (tell, told) = watch::channel(None);
        under_way.insert(url.as_str().to_owned(), told.clone());
        let (ends, sender) = (Ends(self.0.clone(), url.clone()), sender.clone());
        let asking = async move {
            let Ends(shared, url) = &ends;
            let found = shared.found(&sender, url).await;
            tell.send_replace(Some(found.map_err(|why| failed(why, Some(url)))));
        };
        tokio::spawn(asking.instrument(tracing::Span::current()));
        Ok(told)
    }
}

/// Takes an address off the list when its request ends, however that is.
struct Ends<S>(Arc<Shared<S>>, Url);

impl<S> Drop for Ends<S> {
    fn drop(&mut self) {
        lock(&self.0.under_way).remove(self.1.as_str());
    }
}

async fn told(mut under_way: watch::Receiver<Option<Told>>) -> Told {
    let told = under_way.wait_for(Option::is_some).await;
    let told = told.ok().and_then(|told| told.clone());
    told.unwrap_or(Err(Unresolved::Unreachable))
}

impl<S: Store> Shared<S> {
    /// Whether another request may begin in this minute, and counts one that `begins`.
    fn may_begin(&self, begins: bool) -> Result<(), Unresolved> {
        let (now, mut begun) = (Instant::now(), lock(&self.begun));
        let is_past = |at: &Instant| now.duration_since(*at) >= Duration::from_secs(60);
        while begun.front().is_some_and(is_past) {
            begun.pop_front();
        }
        if begun.len() >= A_MINUTE {
            return Err(Unresolved::Unreachable);
        }
        if begins {
            begun.push_back(now);
        }
        Ok(())
    }

    async fn found(&self, sender: &Sender, url: &Url) -> Told {
        let reached = sender.find(url.as_str(), LIMIT).await?;
        // Others may have begun while the host was looked up.
        self.may_begin(true)?;
        let document = reached.read(LONGEST).await?;
        let profile = validity::read(&document).ok_or(Unresolved::Malformed)?;
        let keeping = self.store.keep(url.as_str(), &profile).await;
        keeping.map_err(|_| Unresolved::Unreachable)?;
        Ok(Arc::new(profile))
    }
}

#[cfg(test)]
mod tests;
