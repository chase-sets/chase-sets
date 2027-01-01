//! Where a job stands, told as it goes on: `createDurableJobEventStream` of
//! `infrastructure/platform-runtime/durable-job-events.ts`, and `listEvents` of its job store.

use crate::{
    Answer, Call, Failed, Feed, Next, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::sync::Arc;

/// How much of what a caller missed is told event by event. Past it they are told where the job stands
/// now, and the stream ends.
const MOST_EVENTS: usize = 250;
const MOST_BYTES: usize = 256 * 1024;
/// `Number.MAX_SAFE_INTEGER`
const SAFE: f64 = 9_007_199_254_740_991.0;

/// Something that happened to a job.
#[derive(Clone, Debug, PartialEq)]
pub struct Event {
    pub sequence: i64,
    pub name: String,
    pub data: Value,
}

/// What one read of a job finds.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Found {
    /// In their order, and no more than a hundred.
    pub events: Vec<Event>,
    /// Whether the job has ended.
    pub is_over: bool,
}

/// A job whose caller has been let through.
pub trait Job: Send + Sync + 'static {
    /// What came after an event. Both are read by one statement, so a job that is over has told its end.
    fn after(&self, sequence: i64) -> impl Future<Output = Result<Found, Failed>> + Send;

    /// Where the job stands now, or None when it is gone.
    fn now(&self) -> impl Future<Output = Result<Option<Value>, Failed>> + Send;

    /// Whether an event with this data is the last that is told.
    fn is_last(data: &Value) -> bool {
        data["status"].as_str().is_some_and(is_over)
    }
}

/// Whether a job with this status has ended.
pub fn is_over(status: &str) -> bool {
    ["completed", "failed"].contains(&status)
}

/// The statement for [`events`], of a job store's two tables.
#[macro_export]
macro_rules! job_events {
    ($jobs:literal, $events:literal) => {
        concat!(
            "SELECT job.status AS job_status, event.sequence, event.event_name, event.snapshot \
             FROM (SELECT $1::text AS job_id) AS asked LEFT JOIN ",
            $jobs,
            " AS job ON job.job_id = asked.job_id LEFT JOIN LATERAL (\
             SELECT sequence, event_name, snapshot FROM ",
            $events,
            " WHERE job_id = asked.job_id AND sequence > $2 ORDER BY sequence LIMIT 100\
             ) AS event ON true ORDER BY event.sequence"
        )
    };
}

/// What came after an event of a job. `sql` answers a row for each, with the status of the job beside
/// it, and one row with that alone when there is none.
pub async fn events(db: &Pool, sql: &str, binds: &[Bind<'_>]) -> Result<Found, Failed> {
    let mut found = Found::default();
    for mut row in rows::all(db, sql, binds).await? {
        found.is_over = row["job_status"].as_str().is_some_and(is_over);
        if row["sequence"].is_null() {
            continue;
        }
        let name = row["event_name"].as_str().ok_or_else(rows::unread)?;
        found.events.push(Event {
            sequence: row["sequence"].as_i64().ok_or_else(rows::unread)?,
            name: name.to_owned(),
            data: row["snapshot"].take(),
        });
    }
    Ok(found)
}

/// A job whose events are told as they are stored. `now` finds where it stands, for its caller alone.
pub struct Stored<F> {
    db: Pool,
    sql: &'static str,
    id: String,
    now: F,
}

impl<F> Stored<F> {
    /// `sql` is a statement [`job_events!`](crate::job_events!) writes.
    pub fn new(db: &Pool, sql: &'static str, id: &str, now: F) -> Self {
        Self {
            db: db.clone(),
            sql,
            id: id.to_owned(),
            now,
        }
    }
}

impl<F, M> Job for Stored<F>
where
    F: Fn() -> M + Send + Sync + 'static,
    M: Future<Output = Result<Option<Value>, Failed>> + Send,
{
    async fn after(&self, sequence: i64) -> Result<Found, Failed> {
        let of = [Bind::Text(&self.id), Bind::Whole(sequence)];
        events(&self.db, self.sql, &of).await
    }

    async fn now(&self) -> Result<Option<Value>, Failed> {
        (self.now)().await
    }
}

/// The stream of a job, from the event its caller names as the last they had.
pub fn feed(call: &Call, key: String, job: impl Job) -> Feed {
    let refusals = [
        Answer::error(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_durable_job_streams",
            "Too many durable job status streams.",
        ),
        Answer::error(
            StatusCode::SERVICE_UNAVAILABLE,
            "durable_job_stream_limiter_unavailable",
            "Durable job status streams are temporarily unavailable.",
        ),
    ];
    let from = Reading {
        job: Arc::new(job),
        after: cursor(call),
        events: 0,
        bytes: 0,
    };
    Feed::new(key, refusals, from, Reading::step)
}

/// `readDurableJobEventCursor`
fn cursor(call: &Call) -> i64 {
    let header = call.header("last-event-id");
    let header = header.as_deref().filter(|text| !text.is_empty());
    header
        .or_else(|| call.query.get("cursor"))
        .map_or(0, sequence)
}

/// `parseDurableJobEventCursor`: a number, or the digits a text ends with.
fn sequence(text: &str) -> i64 {
    let whole = |number: f64| {
        let is_one = number.fract() == 0.0 && number > 0.0 && number <= SAFE;
        is_one.then_some(number as i64)
    };
    let digits = text.trim_end_matches(|c: char| c.is_ascii_digit()).len();
    let last = || text[digits..].parse().ok().and_then(whole);
    if text.is_empty() {
        return 0;
    }
    whole(coerce::number_of(text)).or_else(last).unwrap_or(0)
}

/// Where a step begins.
struct Reading<J> {
    job: Arc<J>,
    after: i64,
    /// What has been told since the last wait.
    events: usize,
    bytes: usize,
}

impl<J: Job> Reading<J> {
    async fn step(mut self) -> Result<(String, Next<Self>), Failed> {
        let Found { events, is_over } = self.job.after(self.after).await?;
        let last = events.last().map(|event| event.sequence);
        let mut told = String::new();
        for event in events {
            if event.sequence <= self.after {
                continue;
            }
            let data = js::stringify(&event.data);
            let bytes = js::length(&event.name) + js::length(&data) + 32;
            if (self.events + 1 > MOST_EVENTS || self.bytes + bytes > MOST_BYTES)
                && let Some(snapshot) = self.job.now().await?
            {
                let data = json!({
                    "kind": "sync.required",
                    "reason": "replay-backpressure",
                    "snapshot": snapshot,
                });
                let sequence = last.unwrap_or(event.sequence);
                tell(&mut told, sequence, "sync.required", &js::stringify(&data));
                return Ok((told, Next::End));
            }
            tell(&mut told, event.sequence, &event.name, &data);
            self.events += 1;
            self.bytes += bytes;
            self.after = event.sequence;
            if J::is_last(&event.data) {
                return Ok((told, Next::End));
            }
        }
        if !told.is_empty() {
            return Ok((told, Next::Now(self)));
        }
        if is_over {
            return Ok((told, Next::End));
        }
        let rested = Self {
            events: 0,
            bytes: 0,
            ..self
        };
        Ok((told, Next::Later(rested)))
    }
}

/// `formatDurableJobSseEvent`
fn tell(told: &mut String, sequence: i64, name: &str, data: &str) {
    use std::fmt::Write as _;
    // Writing to a text cannot fail.
    let _ = write!(told, "id: {sequence}\nevent: {name}\ndata: {data}\n\n");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Body, Commits, Params, Query, Steps};
    use http::{HeaderMap, HeaderValue};
    use std::sync::Mutex;

    /// What each read finds, and where the job stands now.
    struct Fixed {
        reads: Mutex<Vec<Found>>,
        asked: Arc<Mutex<Vec<i64>>>,
        now: Option<Value>,
    }

    impl Job for Fixed {
        async fn after(&self, sequence: i64) -> Result<Found, Failed> {
            self.asked.lock().unwrap().push(sequence);
            let mut reads = self.reads.lock().unwrap();
            if reads.is_empty() {
                return Err(Failed("no more reads".into()));
            }
            Ok(reads.remove(0))
        }

        async fn now(&self) -> Result<Option<Value>, Failed> {
            Ok(self.now.clone())
        }
    }

    fn call(header: Option<&str>, query: &str) -> Call {
        let mut headers = HeaderMap::new();
        if let Some(header) = header {
            headers.insert("last-event-id", HeaderValue::from_str(header).unwrap());
        }
        Call {
            caller: None,
            params: Params::default(),
            query: Query::parse(Some(query)),
            headers,
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        }
    }

    fn event(sequence: i64, status: &str) -> Event {
        Event {
            sequence,
            name: "job.changed".into(),
            data: json!({ "status": status }),
        }
    }

    fn found(events: Vec<Event>, is_over: bool) -> Found {
        Found { events, is_over }
    }

    fn told(sequence: i64, status: &str) -> String {
        format!("id: {sequence}\nevent: job.changed\ndata: {{\"status\":\"{status}\"}}\n\n")
    }

    fn steps(reads: Vec<Found>, now: Option<Value>) -> (Steps, Arc<Mutex<Vec<i64>>>) {
        let asked = Arc::default();
        let job = Fixed {
            reads: reads.into(),
            asked: Arc::clone(&asked),
            now,
        };
        let feed = feed(&call(Some("4"), ""), "account:acc_1".into(), job);
        assert_eq!(feed.key, "account:acc_1");
        assert_eq!(feed.full.status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(feed.uncounted.status, StatusCode::SERVICE_UNAVAILABLE);
        (feed.steps, asked)
    }

    #[test]
    fn a_caller_goes_on_after_the_last_event_they_name() {
        for (header, query, after) in [
            (None, "", 0),
            (Some("7"), "cursor=9", 7),
            (Some(""), "cursor=9", 9),
            (None, "cursor=9", 9),
            (None, "cursor=", 0),
            (Some("job_1:12"), "", 12),
            (Some("a7b"), "cursor=9", 0),
            (Some("-3"), "", 3),
            (Some("1.5"), "", 5),
            (Some("1e2"), "", 100),
            (Some("0x10"), "", 16),
            (Some("0"), "", 0),
            (Some("9007199254740991"), "", 9_007_199_254_740_991),
            (Some("9007199254740992"), "", 0),
        ] {
            assert_eq!(cursor(&call(header, query)), after, "{header:?} {query}");
        }
    }

    #[tokio::test]
    async fn events_are_told_in_their_order_until_the_one_that_ends_the_job() {
        let reads = vec![
            found(vec![event(4, "queued"), event(5, "queued")], false),
            found(vec![], false),
            found(vec![event(6, "completed"), event(7, "queued")], true),
        ];
        let (steps, asked) = steps(reads, None);
        let (text, next) = steps.next().await.unwrap();
        assert_eq!(text, told(5, "queued"));
        let Next::Now(steps) = next else {
            panic!("there may be more")
        };
        let (text, next) = steps.next().await.unwrap();
        assert_eq!(text, "");
        let Next::Later(steps) = next else {
            panic!("the job goes on")
        };
        let (text, next) = steps.next().await.unwrap();
        assert_eq!(text, told(6, "completed"));
        assert!(matches!(next, Next::End));
        assert_eq!(*asked.lock().unwrap(), [4, 5, 5]);
    }

    #[tokio::test]
    async fn a_job_that_was_over_has_nothing_to_tell() {
        let (steps, _) = steps(vec![found(vec![], true)], None);
        let (text, next) = steps.next().await.unwrap();
        assert_eq!(text, "");
        assert!(matches!(next, Next::End));
    }

    /// `count` events after the fourth, a hundred to a read.
    fn missed(count: i64) -> Vec<Found> {
        let all: Vec<Event> = (5..5 + count).map(|n| event(n, "running")).collect();
        let read = |events: &[Event]| found(events.to_vec(), false);
        all.chunks(100).map(read).collect()
    }

    async fn replayed(count: i64, now: Option<Value>) -> (String, bool) {
        let mut reads = missed(count);
        reads.push(found(vec![], false));
        let (mut steps, _) = steps(reads, now);
        let mut all = String::new();
        loop {
            let (text, next) = steps.next().await.unwrap();
            all.push_str(&text);
            match next {
                Next::Now(more) => steps = more,
                Next::Later(_) => return (all, false),
                Next::End => return (all, true),
            }
        }
    }

    #[tokio::test]
    async fn who_missed_too_much_is_told_where_the_job_stands() {
        let now = || Some(json!({ "status": "running" }));
        let (all, is_over) = replayed(250, now()).await;
        assert!(!is_over && all.ends_with(&told(254, "running")));
        let (all, is_over) = replayed(251, now()).await;
        let last = "id: 255\nevent: sync.required\ndata: {\"kind\":\"sync.required\",\
             \"reason\":\"replay-backpressure\",\"snapshot\":{\"status\":\"running\"}}\n\n";
        assert!(is_over && all.ends_with(&(told(254, "running") + last)));
        // Of a job that is gone, all is told.
        let (all, is_over) = replayed(251, None).await;
        assert!(!is_over && all.ends_with(&told(255, "running")));
    }

    #[tokio::test]
    async fn a_large_event_counts_as_much_as_many() {
        let mut large = event(5, "running");
        large.data["text"] = "é".repeat(MOST_BYTES).into();
        let now = Some(json!({ "status": "running" }));
        let (steps, _) = steps(vec![found(vec![large, event(6, "running")], false)], now);
        let (text, next) = steps.next().await.unwrap();
        assert!(text.starts_with("id: 6\nevent: sync.required\n"));
        assert!(matches!(next, Next::End));
    }
}
