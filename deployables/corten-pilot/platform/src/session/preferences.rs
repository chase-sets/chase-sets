//! Personalization never decides who is signed in. Only a verified browser session can populate
//! this short-lived display cache. No cookies, tokens, permissions or seller time zones are kept.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use corten::{
    http::{Method, header, request::Parts},
    security::cookie,
};
use serde::Deserialize;
use tokio::sync::OnceCell;

use super::{ColorMode, SESSION_COOKIE};
use crate::api::{Actor, Caller};

const PATH: &str = "/api/identity/preferences";
const LIFE: Duration = Duration::from_secs(60);
const LIMIT: usize = 1024;
const READ_BUDGET: Duration = Duration::from_millis(150);

#[derive(Clone, Copy, Debug, Default, Deserialize, Hash, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ReducedMotion {
    #[default]
    User,
    Always,
    Never,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Hash, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Presentation {
    pub color_mode: ColorMode,
    pub(crate) reduced_motion: ReducedMotion,
}

impl Presentation {
    /// No attribute means follow the device, including changes while the page is open.
    pub fn motion_override(self) -> Option<&'static str> {
        match self.reduced_motion {
            ReducedMotion::Always => Some("true"),
            ReducedMotion::Never => Some("false"),
            ReducedMotion::User => None,
        }
    }

    pub fn fallback(parts: &Parts) -> Self {
        Self { color_mode: ColorMode::from_headers(&parts.headers), ..Self::default() }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    user_id: String,
    #[serde(flatten)]
    appearance: Presentation,
    pub time_zone: Option<String>,
}

struct Entry {
    started: Instant,
    cookie: Option<ColorMode>,
    value: Arc<OnceCell<Option<Presentation>>>,
}

#[derive(Default)]
struct DisplayCache {
    sessions: HashMap<(String, String), Entry>,
    // The host receiving a POST need not be the one that served the form.
    #[cfg(feature = "web-ui")]
    writes: HashMap<String, (Instant, u64, Presentation)>,
}

#[derive(Clone, Default)]
pub(crate) struct SessionPreferences(Arc<Mutex<DisplayCache>>);

impl SessionPreferences {
    // A write may complete while another document is still reading an older snapshot.
    // Replace the slots, not their in-flight cells. Never cache the write receipt as current state.
    #[cfg(feature = "web-ui")]
    fn confirmed(&self, user: &str, version: u64, appearance: Presentation) -> Presentation {
        let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
        // Two tabs can finish their PUTs in the opposite order from Identity's event stream.
        if let Some((at, latest, newer)) = cache.writes.get(user)
            && at.elapsed() < LIFE
            && *latest > version
        {
            return *newer;
        }
        if cache.writes.len() >= LIMIT
            && !cache.writes.contains_key(user)
            && let Some(oldest) = cache.writes.iter().min_by_key(|(_, v)| v.0).map(|(k, _)| k.clone())
        {
            cache.writes.remove(&oldest);
        }
        cache.writes.insert(user.to_owned(), (Instant::now(), version, appearance));
        for ((owner, _), entry) in &mut cache.sessions {
            if owner == user {
                entry.value = Arc::new(OnceCell::new_with(Some(Some(appearance))));
                entry.started = Instant::now();
            }
        }
        appearance
    }

    fn slot(&self, actor: &Actor, choice: Option<ColorMode>, document: bool) -> Option<Arc<OnceCell<Option<Presentation>>>> {
        let key = (actor.user_id.clone(), actor.session_id.clone());
        let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let entries = &mut cache.sessions;
        if let Some(entry) = entries.get(&key) {
            // A preference PUT also writes the host-only cookie. A changed choice invalidates
            // the snapshot, but a stale anonymous cookie never overrides an Identity answer.
            let unchanged =
                entry.cookie == choice || entry.value.get().copied().flatten().is_some_and(|p| Some(p.color_mode) == choice);
            if unchanged && entry.started.elapsed() < LIFE {
                return Some(entry.value.clone());
            }
        }
        if !document {
            return None;
        }
        if entries.len() >= LIMIT {
            entries.retain(|_, entry| entry.started.elapsed() < LIFE);
            if entries.len() >= LIMIT
                && let Some(oldest) = entries.iter().min_by_key(|(_, e)| e.started).map(|(k, _)| k.clone())
            {
                entries.remove(&oldest);
            }
        }
        let value = Arc::new(OnceCell::new());
        entries.insert(key, Entry { started: Instant::now(), cookie: choice, value: value.clone() });
        Some(value)
    }
}

impl Caller<'_> {
    #[cfg(feature = "web-ui")]
    pub(crate) async fn save_presentation(
        &self,
        user: &str,
        attempt: &corten::SubmitKey,
        changes: serde_json::Value,
    ) -> Result<Presentation, corten::http::StatusCode> {
        use corten::http::StatusCode;
        #[derive(Deserialize)]
        struct Saved {
            version: u64,
            preferences: Preferences,
        }
        let request =
            self.request_unfollowed(Method::PUT, PATH, "identity").header("Idempotency-Key", attempt.as_str()).json(&changes);
        let (saved, _) = self
            .write::<Saved>(request)
            .await
            .map_err(|error| error.status().filter(|s| s.is_client_error()).unwrap_or(StatusCode::BAD_GATEWAY))?;
        if saved.preferences.user_id != user {
            return Err(StatusCode::BAD_GATEWAY);
        }
        Ok(self.session_preferences().confirmed(user, saved.version, saved.preferences.appearance))
    }

    /// The first document for a session loads Identity once. A warm navigation or action
    /// can use that result but never starts a preference read. Concurrent loads share a read.
    pub async fn presentation(&self, parts: &Parts, actor: &Actor) -> Presentation {
        let fallback = Presentation::fallback(parts);
        if actor.session_id.is_empty() || actor.user_id.is_empty() || cookie::get(&parts.headers, SESSION_COOKIE).is_none() {
            return fallback;
        }
        let document = parts.method == Method::GET
            && !parts.headers.contains_key("corten")
            && parts.headers.get("sec-fetch-dest").is_none_or(|v| v == "document" || v == "iframe")
            && parts.headers.get(header::ACCEPT).is_none_or(|v| v.to_str().is_ok_and(|s| s.contains("text/html") || s == "*/*"));
        let Some(slot) = self.session_preferences().slot(actor, ColorMode::choice(&parts.headers), document) else {
            return fallback;
        };
        if !document {
            return slot.get().copied().flatten().unwrap_or(fallback);
        }
        let load = slot.get_or_init(|| async {
            let saved = tokio::time::timeout(READ_BUDGET, self.read::<Preferences>(PATH, "identity")).await.ok()?.ok()?;
            if saved.user_id != actor.user_id {
                return None;
            }
            if let Some(zone) = saved.time_zone {
                super::Appearance::remember_zone(parts, zone);
            }
            Some(saved.appearance)
        });
        load.await.unwrap_or(fallback)
    }
}
