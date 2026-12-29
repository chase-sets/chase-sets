//! The platform's realtime stream (`/api/realtime/public/events`, or `/api/realtime/account/events`
//! for an account's own topics; infrastructure/platform-runtime realtime.ts) as the signed-in user: a tick for every change to the topics, as admin-web's
//! `subscribeRealtimePatches` sees them. A page that shows a projection reads it again on a
//! tick, as `useCatalogRealtimeRevalidation` revalidates the route.
//!
//! Like the web client it resumes after a dropped connection from the last event's cursor, backs
//! off a second after an error (longer each time the API has too many streams), and treats
//! `sync.required` as a change. The changes in a short window are one tick (admin-web debounces its
//! revalidation by 150 ms). Each tick carries the stream's cursor after it, so a caller can resume
//! from there later (`Caller::changes`'s `from`), and what changed: the ids of the changed records,
//! as admin-web's manual mode counts them.
use std::{collections::VecDeque, time::Duration};

use bytes::Bytes;
use futures_util::{Stream, StreamExt, stream::BoxStream};
use reqwest::StatusCode;

use crate::api::{Caller, opened};

/// admin-web's revalidation debounce (`DEFAULT_REVALIDATION_DEBOUNCE_MS`).
const DEBOUNCE: Duration = Duration::from_millis(150);
/// The web client's reconnect backoff (`DEFAULT_RECONNECT_POLICY.backoffMs`).
const BACKOFF: Duration = Duration::from_secs(1);
/// The longest wait while the API answers that it has too many streams.
const MOST_BACKOFF: Duration = Duration::from_secs(30);
/// The stream sends a heartbeat every 15 s; three missed is a dead connection.
const SILENCE: Duration = Duration::from_secs(45);

/// What the stream said. A cursor is the stream's position, as the API encodes it.
#[derive(Debug, PartialEq, Eq)]
pub enum Tick {
    /// The stream's first connection is open (its first heartbeat), at `cursor`: every change
    /// from here on is a tick, so a read after this one misses nothing.
    Opened(Option<String>),
    /// The topics changed (a `projection.patch`, or a `sync.required`): read again. `cursor`
    /// is the stream's position after the change.
    Changed(Option<String>, Changes),
    /// The API refused the stream (signed out, or not allowed): it will not send changes.
    Refused(StatusCode),
}

/// What a tick's changes were: the ids of the records the patches name (`changes[].id`), each
/// once, and whether the stream asked for a full read (`sync.required`: it cannot say what
/// changed).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Changes {
    pub ids: Vec<String>,
    pub sync: bool,
}

impl Changes {
    fn add(&mut self, event: &Event) {
        #[derive(serde::Deserialize)]
        struct Patch {
            #[serde(default)]
            changes: Vec<Change>,
        }
        #[derive(serde::Deserialize)]
        struct Change {
            id: String,
        }
        match event.event.as_str() {
            "sync.required" => self.sync = true,
            "projection.patch" => {
                let patch: Patch = serde_json::from_str(&event.data).unwrap_or(Patch { changes: Vec::new() });
                for change in patch.changes {
                    if !self.ids.contains(&change.id) {
                        self.ids.push(change.id);
                    }
                }
            }
            _ => {}
        }
    }
}

/// One server-sent event: its type, id and data.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Event {
    pub event: String,
    pub id: Option<String>,
    pub data: String,
}

impl Caller<'_> {
    /// The changes to `topics` after `from` (a cursor a tick carried), or from now on, as ticks,
    /// until the API refuses the stream. The stream owns what it needs, so it can outlive the
    /// request that opened it. The API limits a signed-out visitor's streams by address, so a page
    /// anyone can open names it ([`Caller::client`]).
    pub fn changes(&self, topics: &[&str], from: Option<String>) -> impl Stream<Item = Tick> + Send + use<> {
        let mut query: Vec<(&str, &str)> = topics.iter().map(|topic| ("topic", *topic)).collect();
        query.sort_unstable();
        let open = self.request_events(endpoint(topics), "platform-runtime").query(&query);
        let state = Upstream { open, cursor: from, events: None, opened: false, failed: false, busy: 0, refused: false };
        futures_util::stream::unfold(state, Upstream::next).boxed()
    }

    /// When a page that shows `topics` is due another read: each change after `from`, and what changed, until
    /// the API refuses the stream. A new stream starts some time after its page was drawn, and a change in
    /// between is neither on the page nor on the stream, so its opening is a read too. A resumed one is sent
    /// what it missed.
    pub fn redraws(
        &self,
        topics: &[&str],
        from: Option<String>,
    ) -> impl Stream<Item = (Option<String>, Changes)> + Send + use<> {
        let resumed = from.is_some();
        self.changes(topics, from).take_while(|tick| std::future::ready(!matches!(tick, Tick::Refused(_)))).filter_map(
            move |tick| {
                std::future::ready(match tick {
                    Tick::Opened(cursor) if !resumed => Some((cursor, Changes::default())),
                    Tick::Changed(cursor, changes) => Some((cursor, changes)),
                    Tick::Opened(_) | Tick::Refused(_) => None,
                })
            },
        )
    }
}

/// Where the topics stream from (`resolveRealtimeEndpointPath`): an account's own topics
/// (`account:{id}:..`) from the account stream, which checks the account is the caller's; the
/// public stream refuses them.
fn endpoint(topics: &[&str]) -> &'static str {
    if !topics.is_empty() && topics.iter().all(|topic| topic.starts_with("account:")) {
        "/api/realtime/account/events"
    } else {
        "/api/realtime/public/events"
    }
}

struct Upstream {
    open: reqwest::RequestBuilder,
    /// The last event's id: the cursor a reconnect resumes from.
    cursor: Option<String>,
    events: Option<BoxStream<'static, Result<Event, ()>>>,
    /// The first connection sent its first event (`Tick::Opened`).
    opened: bool,
    /// The last connection failed: wait before the next.
    failed: bool,
    /// How many times in a row the API had too many streams.
    busy: u32,
    /// The API refused the stream: it has ended.
    refused: bool,
}

impl Upstream {
    async fn next(mut self) -> Option<(Tick, Self)> {
        if self.refused {
            return None;
        }
        loop {
            let Some(events) = self.events.as_mut() else {
                if std::mem::take(&mut self.failed) {
                    tokio::time::sleep(backoff(self.busy)).await;
                }
                let open = self.open.try_clone().expect("a GET without a body clones");
                match connect(open, self.cursor.clone()).await {
                    Ok(events) => {
                        self.events = Some(events);
                        self.busy = 0;
                    }
                    Err(Some(StatusCode::TOO_MANY_REQUESTS)) => {
                        self.failed = true;
                        self.busy = self.busy.saturating_add(1);
                    }
                    Err(Some(status)) => {
                        tracing::info!("realtime stream refused: {status}");
                        self.refused = true;
                        return Some((Tick::Refused(status), self));
                    }
                    Err(None) => {
                        self.failed = true;
                        self.busy = 0;
                    }
                }
                continue;
            };
            match tokio::time::timeout(SILENCE, events.next()).await {
                Ok(Some(Ok(event))) => {
                    if let Some(id) = &event.id {
                        self.cursor = Some(id.clone());
                    }
                    let change = matches!(event.event.as_str(), "projection.patch" | "sync.required");
                    // The API sends a heartbeat as soon as a stream opens.
                    if !std::mem::replace(&mut self.opened, true) && !change {
                        return Some((Tick::Opened(self.cursor.clone()), self));
                    }
                    if !change {
                        continue;
                    }
                    let mut changes = Changes::default();
                    changes.add(&event);
                    // The changes in the window are one tick.
                    let window = tokio::time::sleep(DEBOUNCE);
                    tokio::pin!(window);
                    loop {
                        tokio::select! {
                            () = &mut window => break,
                            more = events.next() => match more {
                                Some(Ok(more)) => {
                                    changes.add(&more);
                                    if let Some(id) = more.id {
                                        self.cursor = Some(id);
                                    }
                                }
                                Some(Err(())) | None => {
                                    self.events = None;
                                    self.failed = true;
                                    break;
                                }
                            },
                        }
                    }
                    let cursor = self.cursor.clone();
                    return Some((Tick::Changed(cursor, changes), self));
                }
                // Ended, broke, or went quiet: connect again from the cursor.
                Ok(Some(Err(()))) | Ok(None) | Err(_) => {
                    self.events = None;
                    self.failed = true;
                }
            }
        }
    }
}

/// The wait before the next connection, after the API had too many streams `busy` times in a row:
/// each is twice the last, so pages over the limit do not ask every second for as long as they are
/// open.
fn backoff(busy: u32) -> Duration {
    BACKOFF.saturating_mul(2_u32.saturating_pow(busy.saturating_sub(1))).min(MOST_BACKOFF)
}

/// Opens the stream from `cursor`. `Err(Some(status))` is a refusal (retried only for a 429, too
/// many streams), `Err(None)` a failure (retried).
async fn connect(
    mut open: reqwest::RequestBuilder,
    cursor: Option<String>,
) -> Result<BoxStream<'static, Result<Event, ()>>, Option<StatusCode>> {
    if let Some(cursor) = &cursor {
        open = open.query(&[("cursor", cursor)]);
    }
    let res = opened(open).await.map_err(|error| {
        tracing::warn!("realtime stream unreachable: {error}");
        None
    })?;
    let status = res.status();
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        return Err(Some(status));
    }
    if !status.is_success() {
        tracing::warn!("realtime stream answered {status}");
        return Err((status == StatusCode::TOO_MANY_REQUESTS).then_some(status));
    }
    Ok(events(res.bytes_stream().map(|chunk| chunk.map_err(|_| ()))).boxed())
}

/// The events in a `text/event-stream` body (the WHATWG parsing rules, minus `retry`).
pub fn events<S>(body: S) -> impl Stream<Item = Result<Event, ()>> + Send + 'static
where
    S: Stream<Item = Result<Bytes, ()>> + Send + Unpin + 'static,
{
    let state = (body, Vec::<u8>::new(), VecDeque::<Event>::new(), Event::default());
    futures_util::stream::unfold(state, |(mut body, mut buffer, mut ready, mut event)| async move {
        loop {
            if let Some(next) = ready.pop_front() {
                return Some((Ok(next), (body, buffer, ready, event)));
            }
            match body.next().await {
                Some(Ok(chunk)) => {
                    buffer.extend_from_slice(&chunk);
                    while let Some(end) = buffer.iter().position(|b| *b == b'\n') {
                        let mut line: Vec<u8> = buffer.drain(..=end).collect();
                        line.pop();
                        if line.last() == Some(&b'\r') {
                            line.pop();
                        }
                        let line = String::from_utf8_lossy(&line);
                        if line.is_empty() {
                            if !event.data.is_empty() || !event.event.is_empty() || event.id.is_some() {
                                let done = std::mem::take(&mut event);
                                if !done.data.is_empty() {
                                    ready.push_back(Event { data: done.data.trim_end_matches('\n').to_owned(), ..done });
                                } else if done.id.is_some() {
                                    ready.push_back(done);
                                }
                            }
                            continue;
                        }
                        if line.starts_with(':') {
                            continue;
                        }
                        let (field, value) =
                            line.split_once(':').map_or((&*line, ""), |(f, v)| (f, v.strip_prefix(' ').unwrap_or(v)));
                        match field {
                            "event" => event.event = value.to_owned(),
                            "id" => event.id = Some(value.to_owned()),
                            "data" => {
                                event.data.push_str(value);
                                event.data.push('\n');
                            }
                            _ => {}
                        }
                    }
                }
                Some(Err(())) => return Some((Err(()), (body, buffer, ready, event))),
                None => return None,
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use corten::ClientIp;

    use super::*;
    use crate::stand_in::{Answer, StandIn, past_a_calls_limit};

    const OPEN: &str = "id: c1\nevent: heartbeat\ndata: {}\n\n";
    const PATCH: &str = "id: c2\nevent: projection.patch\ndata: {\"changes\":[{\"id\":\"cat_3\"}]}\n\n";

    async fn parse(chunks: &[&str]) -> Vec<Event> {
        let body = futures_util::stream::iter(chunks.iter().map(|c| Ok(Bytes::from(c.to_string()))).collect::<Vec<_>>());
        events(body).map(|e| e.unwrap()).collect().await
    }

    #[test]
    fn a_ticks_changes_name_each_record_once_and_a_sync_asks_for_a_full_read() {
        let patch = |ids: &[&str]| {
            Event {
            event: "projection.patch".into(),
            id: None,
            data: serde_json::json!({ "changes": ids.iter().map(|id| serde_json::json!({ "op": "summary", "id": id })).collect::<Vec<_>>() }).to_string(),
        }
        };
        let mut changes = Changes::default();
        changes.add(&patch(&["a", "b"]));
        changes.add(&patch(&["b", "c"]));
        changes.add(&Event { event: "heartbeat".into(), id: None, data: "{}".into() });
        assert_eq!(changes, Changes { ids: vec!["a".into(), "b".into(), "c".into()], sync: false });
        changes.add(&Event { event: "sync.required".into(), id: None, data: "{}".into() });
        assert!(changes.sync);
    }

    #[tokio::test]
    async fn events_are_split_across_chunks_and_lines() {
        let got = parse(&[
            "id: c1\nevent: heartbeat\ndata: {}\n\n: comment\n",
            "event: projection.patch\r\nid: c2\r\nda",
            "ta: {\"a\":1}\r\n\r\n",
        ])
        .await;
        assert_eq!(
            got,
            vec![
                Event { event: "heartbeat".into(), id: Some("c1".into()), data: "{}".into() },
                Event { event: "projection.patch".into(), id: Some("c2".into()), data: r#"{"a":1}"#.into() },
            ]
        );
    }

    #[tokio::test]
    async fn a_stream_stays_open_past_a_calls_limit_and_names_the_visitor() {
        let api = StandIn::new(vec![Answer::Events(OPEN, PATCH), Answer::Events(OPEN, PATCH)]).await;
        let visitor = ClientIp("203.0.113.7".parse().unwrap());
        let mut changes = std::pin::pin!(api.caller().client(Some(visitor)).changes(&["public:market"], None));
        assert_eq!(changes.next().await, Some(Tick::Opened(Some("c1".into()))));
        past_a_calls_limit().await;
        api.go_on();
        let changed = Changes { ids: vec!["cat_3".into()], sync: false };
        assert_eq!(changes.next().await, Some(Tick::Changed(Some("c2".into()), changed)));
        let asked = api.asked();
        assert_eq!(asked.len(), 1, "the same connection: {asked:?}");
        assert!(asked[0].contains("\r\nx-forwarded-for: 203.0.113.7\r\n"), "{}", asked[0]);
    }

    #[tokio::test]
    async fn a_stream_the_api_has_no_room_for_is_asked_for_again_less_and_less_often() {
        let api = StandIn::new(vec![Answer::Busy, Answer::Busy, Answer::Events(OPEN, PATCH)]).await;
        let started = tokio::time::Instant::now();
        let mut changes = std::pin::pin!(api.caller().changes(&["public:market"], None));
        assert_eq!(changes.next().await, Some(Tick::Opened(Some("c1".into()))));
        assert_eq!(api.asked().len(), 3);
        assert!(started.elapsed() >= Duration::from_secs(3), "one second, then two: {:?}", started.elapsed());

        let waits: Vec<u64> = (0..=8).map(|busy| backoff(busy).as_secs()).collect();
        assert_eq!(waits, [1, 1, 2, 4, 8, 16, 30, 30, 30]);
        assert_eq!(backoff(u32::MAX), MOST_BACKOFF);
    }

    #[tokio::test]
    async fn a_new_stream_asks_for_a_read_as_it_opens_and_a_resumed_one_only_for_what_changed() {
        let changed = || (Some("c2".to_owned()), Changes { ids: vec!["cat_3".into()], sync: false });
        for (from, expected) in
            [(None, vec![(Some("c1".to_owned()), Changes::default()), changed()]), (Some("c0".to_owned()), vec![changed()])]
        {
            let api = StandIn::new(vec![Answer::Events(OPEN, PATCH)]).await;
            api.go_on();
            let due: Vec<_> = api.caller().redraws(&["item:cat_3"], from.clone()).take(expected.len()).collect().await;
            assert_eq!(due, expected, "{from:?}");
        }
    }

    #[test]
    fn an_accounts_own_topics_stream_from_the_account_stream() {
        assert_eq!(endpoint(&["account:acc_1:listings"]), "/api/realtime/account/events");
        assert_eq!(endpoint(&["item:cat_1"]), "/api/realtime/public/events");
        assert_eq!(
            endpoint(&["account:acc_1:listings", "item:cat_1"]),
            "/api/realtime/public/events",
            "as marketplace's client picks"
        );
    }
}
