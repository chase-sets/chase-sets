//! Where patches are kept: the outbox tables of one context
//! (`infrastructure/platform-runtime/realtime-outbox-store.ts`), which its projections write.
//!
//! Every open stream would like to know twice a second whether something came. One question a store
//! answers that for all of them, and only a stream whose topic moved reads for itself.

use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value};
use std::{
    collections::HashMap,
    mem,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::time::{Instant, timeout};

/// `DEFAULT_BATCH_SIZE`
pub const BATCH: usize = 100;
/// How old an answer may be that a stream is given.
const FRESH: Duration = Duration::from_millis(500);
/// How long one question may take.
const LONGEST: Duration = Duration::from_secs(5);

/// How often it is said that a store does not answer: every stream asks it again twice a second.
const SAID: Duration = Duration::from_secs(10);

/// What a topic told last, and through which patch a store was cleaned (the row without a topic).
const HEADS: &str = "SELECT topic, outbox_id FROM realtime_projection_topic_heads WHERE topic = ANY($1) \
     UNION ALL SELECT NULL, pruned_through_outbox_id FROM realtime_projection_outbox_retention WHERE singleton";

/// What came for some topics after a patch: up to a hundred patches, and of those as many as fit in the
/// given bytes, but always one. The first row of the answer is there without any.
const PATCHES: &str = "WITH state AS (\
         SELECT (SELECT MAX(outbox_id) FROM realtime_projection_topic_heads WHERE topic = ANY($2)) AS newest, \
         COALESCE((SELECT pruned_through_outbox_id FROM realtime_projection_outbox_retention WHERE singleton), 0) \
         AS pruned) \
     SELECT state.newest, state.pruned, patch.outbox_id, patch.payload_json, patch.found::integer AS found \
     FROM state LEFT JOIN LATERAL (\
         SELECT outbox_id, payload_json, found FROM (\
             SELECT outbox_id, payload_json, COUNT(*) OVER () AS found, \
             SUM(payload_bytes) OVER (ORDER BY outbox_id) - payload_bytes AS before FROM (\
                 SELECT outbox.outbox_id, outbox.payload_json, outbox.payload_bytes \
                 FROM realtime_projection_outbox AS outbox \
                 INNER JOIN realtime_projection_outbox_topics AS topic ON topic.outbox_id = outbox.outbox_id \
                 WHERE outbox.outbox_id > $1 AND outbox.expires_at > now() AND topic.topic = ANY($2) \
                 GROUP BY outbox.outbox_id ORDER BY outbox.outbox_id LIMIT 100\
             ) AS batch\
         ) AS sized WHERE before < $3\
     ) AS patch ON COALESCE(state.newest > $1, true) AND ($1 = 0 OR $1 >= state.pruned) \
     ORDER BY patch.outbox_id";

/// `readContextHead`: the newest patch, or the newest that is gone when that is later. A patch stored again
/// keeps its place and may outlive newer ones, and who went on from there would be told to read again at
/// every look.
const HEAD: &str = "SELECT GREATEST(COALESCE((SELECT MAX(outbox_id) FROM realtime_projection_outbox), 0), \
     COALESCE((SELECT pruned_through_outbox_id FROM realtime_projection_outbox_retention WHERE singleton), 0)) AS head";

/// What the topics that somebody listens to told last.
#[derive(Debug, Default)]
pub struct Heads {
    by_topic: HashMap<String, i64>,
    pub pruned: i64,
}

impl Heads {
    /// The newest patch of these topics, where one is kept.
    pub fn newest(&self, topics: &[String]) -> Option<i64> {
        topics
            .iter()
            .filter_map(|topic| self.by_topic.get(topic))
            .max()
            .copied()
    }
}

/// What one read of a store finds.
#[derive(Debug, Default, PartialEq)]
pub struct Found {
    pub newest: Option<i64>,
    /// Whether patches after the one a stream had last are gone.
    pub is_expired: bool,
    pub patches: Vec<(i64, String)>,
    /// How many there were before those that did not fit were left out.
    pub count: usize,
}

type Looked = Option<(Instant, Result<Arc<Heads>, Failed>)>;

pub struct Store {
    pub name: &'static str,
    db: Pool,
    /// How many streams listen to each topic.
    topics: Mutex<HashMap<String, usize>>,
    looked: tokio::sync::Mutex<Looked>,
    said: Mutex<Option<Instant>>,
}

/// That a stream listens to its topics in a store.
pub struct Listening {
    pub store: Arc<Store>,
    pub topics: Arc<[String]>,
}

impl Drop for Listening {
    fn drop(&mut self) {
        let mut topics = self.store.topics();
        for topic in self.topics.iter() {
            if let Some(count) = topics.get_mut(topic) {
                *count -= 1;
                if *count == 0 {
                    topics.remove(topic);
                }
            }
        }
    }
}

impl Store {
    pub fn new(name: &'static str, db: Pool) -> Self {
        Self {
            name,
            db,
            topics: Mutex::default(),
            looked: tokio::sync::Mutex::default(),
            said: Mutex::default(),
        }
    }

    fn topics(&self) -> MutexGuard<'_, HashMap<String, usize>> {
        self.topics.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn listen(self: &Arc<Self>, topics: &Arc<[String]>) -> Listening {
        let mut all = self.topics();
        for topic in topics.iter() {
            *all.entry(topic.clone()).or_default() += 1;
        }
        Listening {
            store: Arc::clone(self),
            topics: Arc::clone(topics),
        }
    }

    /// What the topics of all streams told last, as it was half a second ago or later. Streams that ask
    /// together wait for one question. When it fails they are all told so.
    pub async fn heads(&self) -> Result<Arc<Heads>, Failed> {
        let mut looked = self.looked.lock().await;
        if let Some((at, found)) = &*looked
            && at.elapsed() < FRESH
        {
            return found.clone();
        }
        let topics: Vec<String> = self.topics().keys().cloned().collect();
        let topics: Vec<&str> = topics.iter().map(String::as_str).collect();
        let found = self.ask(HEADS, &[Bind::Texts(&topics)]).await;
        let found = found.and_then(|rows| read_heads(rows).map(Arc::new));
        if let Err(why) = &found {
            self.warn(why);
        }
        *looked = Some((Instant::now(), found.clone()));
        found
    }

    /// What the last question for that found. None after one that failed, and while one is under way.
    pub fn known(&self) -> Option<Arc<Heads>> {
        let looked = self.looked.try_lock().ok()?;
        let (_, found) = looked.as_ref()?;
        found.as_ref().ok().cloned()
    }

    /// What came for these topics after a patch.
    pub async fn after(
        &self,
        after: i64,
        topics: &[String],
        bytes: usize,
    ) -> Result<Found, Failed> {
        let topics: Vec<&str> = topics.iter().map(String::as_str).collect();
        let bytes = i64::try_from(bytes).unwrap_or(i64::MAX);
        let binds = [Bind::Whole(after), Bind::Texts(&topics), Bind::Whole(bytes)];
        let found = self.ask(PATCHES, &binds).await;
        let found = found.and_then(|rows| read_patches(after, rows));
        found.inspect_err(|why| self.warn(why))
    }

    /// The last patch the store has or had.
    pub async fn head(&self) -> Result<i64, Failed> {
        let rows = self
            .ask(HEAD, &[])
            .await
            .inspect_err(|why| self.warn(why))?;
        let row = rows.first().ok_or_else(rows::unread)?;
        whole(&row["head"]).ok_or_else(rows::unread)
    }

    async fn ask(&self, sql: &str, binds: &[Bind<'_>]) -> Result<Vec<Map<String, Value>>, Failed> {
        let asked = timeout(LONGEST, rows::all(&self.db, sql, binds)).await;
        asked.unwrap_or_else(|_| Err(Failed("a read of realtime patches took too long".into())))
    }

    fn warn(&self, why: &Failed) {
        let mut said = self.said.lock().unwrap_or_else(PoisonError::into_inner);
        if said.is_some_and(|at| at.elapsed() < SAID) {
            return;
        }
        *said = Some(Instant::now());
        tracing::warn!(
            context = self.name,
            reason = %why,
            "Realtime patches could not be read. Their streams stay open and try again."
        );
    }
}

/// A `bigint`, which comes as its digits.
fn whole(value: &Value) -> Option<i64> {
    value.as_str()?.parse().ok()
}

fn read_heads(rows: Vec<Map<String, Value>>) -> Result<Heads, Failed> {
    let mut heads = Heads::default();
    for mut row in rows {
        let position = whole(&row["outbox_id"]).ok_or_else(rows::unread)?;
        match row["topic"].take() {
            Value::String(topic) => _ = heads.by_topic.insert(topic, position),
            _ => heads.pruned = position,
        }
    }
    Ok(heads)
}

fn read_patches(after: i64, rows: Vec<Map<String, Value>>) -> Result<Found, Failed> {
    let first = rows.first().ok_or_else(rows::unread)?;
    let newest = whole(&first["newest"]);
    let pruned = whole(&first["pruned"]).ok_or_else(rows::unread)?;
    let mut found = Found {
        newest,
        is_expired: is_expired(after, pruned) && newest.is_none_or(|newest| newest > after),
        ..Found::default()
    };
    for mut row in rows {
        let Some(position) = whole(&row["outbox_id"]) else {
            continue;
        };
        let Value::String(patch) = mem::take(&mut row["payload_json"]) else {
            return Err(rows::unread());
        };
        found.count = row["found"].as_u64().ok_or_else(rows::unread)? as usize;
        found.patches.push((position, patch));
    }
    Ok(found)
}

/// `isCursorExpired`: whether patches after this one may be gone.
pub fn is_expired(after: i64, pruned: i64) -> bool {
    after != 0 && after < pruned
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rows(value: Value) -> Vec<Map<String, Value>> {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn heads_are_read_beside_where_the_store_was_cleaned() {
        let heads = read_heads(rows(json!([
            { "topic": "item:a", "outbox_id": "7" },
            { "topic": null, "outbox_id": "3" },
            { "topic": "item:b", "outbox_id": "9" },
        ])));
        let heads = heads.unwrap();
        let newest = |topics: &[&str]| {
            let topics: Vec<String> = topics.iter().map(|topic| (*topic).to_owned()).collect();
            heads.newest(&topics)
        };
        assert_eq!(heads.pruned, 3);
        assert_eq!(newest(&["item:a", "item:b", "item:c"]), Some(9));
        assert_eq!(newest(&["item:c"]), None);
        assert_eq!(read_heads(Vec::new()).unwrap().pruned, 0);
    }

    #[test]
    fn a_read_says_what_it_left_out_and_what_is_gone() {
        let row = |newest: Value, pruned: &str| json!([{ "newest": newest, "pruned": pruned, "outbox_id": null, "payload_json": null, "found": null }]);
        for (newest, pruned, is_expired) in [
            (json!("9"), "0", false),
            (json!("9"), "5", false),
            (json!("9"), "6", true),
            (json!("5"), "6", false),
            (json!(null), "6", true),
        ] {
            let found = read_patches(5, rows(row(newest, pruned))).unwrap();
            assert_eq!((found.is_expired, found.count), (is_expired, 0), "{pruned}");
        }
        assert!(
            !read_patches(0, rows(row(json!("9"), "6")))
                .unwrap()
                .is_expired
        );
        let found = read_patches(
            5,
            rows(json!([
                { "newest": "9", "pruned": "2", "outbox_id": "6", "payload_json": "{}", "found": 3 },
                { "newest": "9", "pruned": "2", "outbox_id": "8", "payload_json": "[]", "found": 3 },
            ])),
        );
        let expected = Found {
            newest: Some(9),
            is_expired: false,
            patches: vec![(6, "{}".into()), (8, "[]".into())],
            count: 3,
        };
        assert_eq!(found, Ok(expected));
    }
}
