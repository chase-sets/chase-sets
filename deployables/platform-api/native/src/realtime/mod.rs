//! `/api/realtime`: a page is told that something it shows has changed. It follows
//! `infrastructure/platform-runtime/realtime.ts`; README.md says where it differs.
//!
//! It belongs to no context. It reads the patches five of them keep, where this host has their databases,
//! and leaves a page that needs another to the TypeScript API.

mod cursor;
#[cfg(test)]
mod incumbent_tests;
mod patches;
mod signals;
mod stores;
mod topics;

use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Failed, Feed, Hosted, Mount, Next, Refusals,
    Rule, Setting, TRUSTED, Waits, nearest_address,
};
use corten::http::{Method, StatusCode};
use futures_util::future::join_all;
use serde_json::json;
use signals::{Opened, PATCH, REQUIRED, Signals};
use std::{sync::Arc, time::Duration};
use stores::{BATCH, Heads, Listening, Store};
use tokio::time::Instant;
use topics::{KEEPERS, Keeper};

pub const NAME: &str = "realtime";
pub const ACCOUNT: &str = "/api/realtime/account/events";
pub const PUBLIC: &str = "/api/realtime/public/events";
/// For whoever runs the platform, from inside the cluster: the ingress lets nobody through to it.
pub const STATUS: &str = "/internal/realtime/status";

const fn rule(path: &'static str, access: Access) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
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
        rules: &[
            // The topics decide who may.
            rule(ACCOUNT, Access::Optional),
            rule(PUBLIC, Access::Optional),
            rule(STATUS, Access::Open),
        ],
        relayed: &[],
        projections: &[],
    },
    reads: &[],
    settings: &[Setting {
        name: TRUSTED,
        // Without it everybody who is not signed in would be counted as one.
        is_needed: true,
    }],
    answers: |hosted| Arc::new(Realtime::new(hosted)),
};

/// `DEFAULT_HEARTBEAT_INTERVAL_MS`
const QUIET: Duration = Duration::from_secs(15);
/// `DEFAULT_MAX_CONSECUTIVE_FULL_BATCHES`
const FULL: u8 = 3;
/// How many bytes of patches one read may begin another in. A patch has 64 KiB at most, so what is sent at
/// once stays below the half a MiB the host keeps free for it.
const MOST: usize = 384 * 1024;

struct Realtime {
    stores: Vec<(&'static Keeper, Arc<Store>)>,
    /// Every open stream holds one more.
    open: Arc<()>,
    is_trusted: bool,
    signals: Arc<Signals>,
}

impl Realtime {
    fn new(hosted: &Hosted) -> Self {
        let store = |keeper: &'static Keeper| {
            let db = hosted.known_database(keeper.name)?;
            Some((keeper, Arc::new(Store::new(keeper.name, db))))
        };
        Self {
            stores: KEEPERS.iter().filter_map(store).collect(),
            open: Arc::default(),
            is_trusted: hosted
                .setting(TRUSTED)
                .is_some_and(|value| value.trim().eq_ignore_ascii_case("true")),
            signals: Arc::new(Signals::for_service()),
        }
    }

    async fn open(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let caller = call.caller.as_ref();
        let Some(asked) = topics::asked(&call.query, rule.path == ACCOUNT, caller) else {
            let named = topics::named(&call.query).len();
            self.signals.rejected("forbidden", named);
            return Ok(Answer::error(
                StatusCode::FORBIDDEN,
                "authorization_forbidden",
                "Forbidden.",
            ));
        };
        let store = |name: &&str| {
            let found = self.stores.iter().find(|(keeper, _)| keeper.name == *name);
            found.map(|(_, store)| store)
        };
        let stores: Option<Vec<&Arc<Store>>> = asked.stores.iter().map(store).collect();
        let Some(stores) = stores else {
            return Ok(Answer::relayed());
        };

        let named = call.header("last-event-id");
        let named = named.as_deref().or_else(|| call.query.get("cursor"));
        let named = named.filter(|text| !text.is_empty());
        let had = named.map(cursor::decode);
        let topics: Arc<[String]> = asked.names.into();
        let mut places = Vec::new();
        for store in stores {
            let listening = store.listen(&topics);
            let after = match &had {
                Some(had) => had.get(store.name).copied(),
                None => Some(store.head().await?),
            };
            places.push(Place {
                listening,
                at: At {
                    after,
                    read: 0,
                    is_owed: true,
                },
            });
        }
        let key = match caller.filter(|caller| !caller.account_id.is_empty()) {
            Some(caller) => format!("account:{}", caller.account_id),
            None => {
                let address = nearest_address(&call, self.is_trusted);
                format!("anonymous:{}", address.as_deref().unwrap_or("unknown"))
            }
        };
        let refusals = [
            Answer::error(
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_realtime_streams",
                "Too many realtime streams.",
            ),
            Answer::error(
                StatusCode::SERVICE_UNAVAILABLE,
                "realtime_limiter_unavailable",
                "Realtime stream limiter is unavailable.",
            ),
        ];
        let from = Reading {
            places,
            full: 0,
            alive: None,
            _open: Arc::clone(&self.open),
            signals: Arc::clone(&self.signals),
            opened: None,
        };
        let (signals, count) = (Arc::clone(&self.signals), topics.len());
        let feed = Feed::new(key, refusals, from, Reading::step)
            .for_readers(asked.readers)
            .as_hono_sends()
            .when_full(move || signals.rejected("resource-limit", count));
        Ok(Answer::feed(feed))
    }
}

impl Realtime {
    /// How many streams this process holds, and how far each context has told: `createRealtimeStatusSnapshot`.
    async fn status(&self) -> Answer {
        let stores = join_all(self.stores.iter().map(|(keeper, store)| async move {
            // Why it is not known is in the log.
            let head = store.head().await.ok().map(|head| head.to_string());
            json!({
                "contextName": keeper.name,
                "exactTopics": keeper.exact,
                "topicPrefixes": keeper.prefixes,
                "head": head,
            })
        }))
        .await;
        Answer::ok(json!({
            "activeConnectionCount": Arc::strong_count(&self.open) - 1,
            "stores": stores,
        }))
    }
}

impl Answers for Realtime {
    /// The host has an address of its own for what may take longer, and none for a path like that of
    /// [`STATUS`].
    fn is_slow(&self, rule: &Rule) -> bool {
        rule.path == STATUS
    }

    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            match rule.path {
                STATUS => Ok(self.status().await),
                _ => self.open(rule, call).await,
            }
        })
    }
}

/// How far a stream is in one store.
#[derive(Clone, Copy, Debug, PartialEq)]
struct At {
    /// The last patch its page was told of, which its cursor names. None when it named none.
    after: Option<i64>,
    /// The last patch that was looked at. Later ones may be there that are not for its topics.
    read: i64,
    /// Whether there may be more than was read.
    is_owed: bool,
}

impl At {
    /// Behind the last patch of a store.
    fn end(head: i64) -> Self {
        Self {
            after: Some(head),
            read: head,
            is_owed: false,
        }
    }

    fn position(self) -> i64 {
        self.after.unwrap_or(0)
    }

    /// Whether the store has to be read, by what its topics told last.
    fn is_due(self, newest: Option<i64>, pruned: i64) -> bool {
        self.is_owed
            || match newest {
                Some(newest) => newest > self.read,
                None => stores::is_expired(self.position(), pruned),
            }
    }
}

struct Place {
    listening: Listening,
    at: At,
}

impl Place {
    fn name(&self) -> &'static str {
        self.listening.store.name
    }
}

/// An open stream between two of its reads.
struct Reading {
    places: Vec<Place>,
    /// How many reads in a row found more than they could tell.
    full: u8,
    /// When its page was last told that the stream is alive. None before the first time.
    alive: Option<Instant>,
    /// One of [`Realtime::open`], until the stream is over.
    _open: Arc<()>,
    signals: Arc<Signals>,
    /// None until it has its place, which is when it is first read.
    opened: Option<Opened>,
}

/// What one read of all its stores found.
struct Batch {
    /// Where the stream is afterwards.
    at: Vec<At>,
    /// What each store's topics told last, where that is known.
    heads: Vec<Option<Arc<Heads>>>,
    expired: Vec<&'static str>,
    /// By place, in the order they are told.
    patches: Vec<(usize, i64)>,
    texts: Vec<String>,
    /// Whether some did not fit.
    is_cut: bool,
    /// Whether a store had as many as one read may find, of which some did not fit.
    is_more: bool,
}

impl Reading {
    async fn step(mut self) -> Result<(String, Next<Self>), Failed> {
        if self.alive.is_none() {
            let topics = self.places.first();
            let topics = topics.map_or(0, |place| place.listening.topics.len());
            self.opened = Some(Opened::new(&self.signals, self.places.len(), topics));
            return Ok((self.beat(), Next::Now(self)));
        }
        // What failed is logged where it did. The page keeps its place.
        let mut is_cut = false;
        let told = match self.read().await {
            Ok(batch) => {
                is_cut = batch.is_cut;
                self.lags(&batch);
                self.tell(batch).await
            }
            Err(failed) => Err(failed),
        };
        // What did not fit comes as soon as this is taken.
        let is_owed = is_cut && told.is_ok() && self.places.iter().any(|place| place.at.is_owed);
        let told = told.unwrap_or_else(|_| patches::heartbeat(&self.cursor()));
        let is_due = self.alive.is_none_or(|last| last.elapsed() >= QUIET);
        let told = if told.is_empty() && is_due {
            self.beat()
        } else {
            told
        };
        let next = if is_owed { Next::Now } else { Next::Later };
        Ok((told, next(self)))
    }

    fn beat(&mut self) -> String {
        self.alive = Some(Instant::now());
        patches::heartbeat(&self.cursor())
    }

    fn cursor(&self) -> String {
        let at = |place: &Place| Some((place.name(), place.at.after?));
        cursor::encode(self.places.iter().filter_map(at))
    }

    async fn read(&self) -> Result<Batch, Failed> {
        let mut batch = Batch {
            at: self.places.iter().map(|place| place.at).collect(),
            heads: Vec::new(),
            expired: Vec::new(),
            patches: Vec::new(),
            texts: Vec::new(),
            is_cut: false,
            is_more: false,
        };
        let mut room = MOST;
        for (index, (place, at)) in self.places.iter().zip(&mut batch.at).enumerate() {
            let Listening { store, topics } = &place.listening;
            if at.is_owed {
                batch.heads.push(store.known());
            } else {
                let heads = store.heads().await?;
                let is_due = at.is_due(heads.newest(topics), heads.pruned);
                batch.heads.push(Some(heads));
                if !is_due {
                    continue;
                }
            }
            if room == 0 {
                (at.is_owed, batch.is_cut) = (true, true);
                continue;
            }
            let found = store.after(at.position(), topics, room).await?;
            if found.is_expired {
                *at = At::end(store.head().await?);
                batch.expired.push(store.name);
                continue;
            }
            let is_cut = found.patches.len() < found.count;
            batch.is_cut |= is_cut;
            batch.is_more |= is_cut && found.count >= BATCH;
            if let Some((last, _)) = found.patches.last() {
                at.after = Some(*last);
            }
            at.is_owed = is_cut || found.count >= BATCH;
            at.read = if at.is_owed {
                at.position()
            } else {
                at.position().max(found.newest.unwrap_or(0))
            };
            for (position, text) in found.patches {
                room = room.saturating_sub(text.len());
                batch.patches.push((index, position));
                batch.texts.push(text);
            }
        }
        Ok(batch)
    }

    /// The events of what was read. Each names, as the last its page had, itself and what was told before
    /// it. The last one names all that was read, also what is told to nobody.
    async fn tell(&mut self, batch: Batch) -> Result<String, Failed> {
        let texts = patches::compact(&batch.texts);
        let count = texts.iter().flatten().count();
        self.signals
            .read(count, batch.expired.len(), self.places.len());
        self.full = if count >= BATCH || batch.is_more {
            self.full + 1
        } else {
            0
        };
        let mut told = String::new();
        if self.full >= FULL {
            let mut heads = Vec::new();
            for place in &self.places {
                heads.push(place.listening.store.head().await?);
            }
            for (place, head) in self.places.iter_mut().zip(heads) {
                place.at = At::end(head);
            }
            self.full = 0;
            let all: Vec<_> = self.places.iter().map(Place::name).collect();
            self.require(&mut told, "replay-backpressure", &all);
            return Ok(told);
        }
        if !batch.expired.is_empty() {
            for (place, at) in self.places.iter_mut().zip(&batch.at) {
                if batch.expired.contains(&place.listening.store.name) {
                    place.at = *at;
                }
            }
            self.require(&mut told, "cursor-expired", &batch.expired);
        }
        let mut left = count;
        for ((index, position), text) in batch.patches.iter().zip(texts) {
            let Some(text) = text else { continue };
            left -= 1;
            if left == 0 {
                self.go_to(&batch.at);
            } else {
                self.places[*index].at.after = Some(*position);
            }
            patches::event(&mut told, PATCH, &text, &self.cursor());
            let context = self.places[*index].name();
            self.signals.sent(context, text.len());
        }
        self.go_to(&batch.at);
        Ok(told)
    }

    /// How far each topic was ahead of what was just read, when that read began.
    fn lags(&self, batch: &Batch) {
        for ((place, at), heads) in self.places.iter().zip(&batch.at).zip(&batch.heads) {
            let Listening { store, topics } = &place.listening;
            let Some(heads) = heads else {
                continue;
            };
            for topic in topics.iter() {
                let newest = heads.newest(std::slice::from_ref(topic));
                self.signals.lag(store.name, topic, newest, at.read);
            }
        }
    }

    fn go_to(&mut self, at: &[At]) {
        for (place, at) in self.places.iter_mut().zip(at) {
            place.at = *at;
        }
    }

    /// `writeRealtimeSyncRequired`: the page is to read everything again.
    fn require(&self, told: &mut String, reason: &'static str, of: &[&'static str]) {
        // Neither has a character that JSON escapes.
        let contexts = of.join("\",\"");
        let data =
            format!(r#"{{"kind":"sync.required","reason":"{reason}","contexts":["{contexts}"]}}"#);
        patches::event(told, REQUIRED, &data, &self.cursor());
        self.signals.required(reason, of, data.len());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_store_is_read_when_a_topic_moved_or_what_came_is_gone() {
        let quiet = At {
            after: Some(5),
            read: 8,
            is_owed: false,
        };
        for (at, newest, pruned, is_due) in [
            (quiet, Some(8), 0, false),
            (quiet, Some(9), 0, true),
            // What a topic told last was never for this stream to miss.
            (quiet, Some(8), 7, false),
            (quiet, None, 5, false),
            (quiet, None, 6, true),
            (
                At {
                    is_owed: true,
                    ..quiet
                },
                Some(1),
                0,
                true,
            ),
            (
                At {
                    after: None,
                    ..quiet
                },
                None,
                6,
                false,
            ),
            (At::end(0), None, 6, false),
        ] {
            assert_eq!(
                at.is_due(newest, pruned),
                is_due,
                "{at:?} {newest:?} {pruned}"
            );
        }
    }
}
