//! The list a seller picks from, what they counted of it, and how they last sorted one: `pick-route.ts`
//! and `pick-session.ts`.

use crate::{
    NAME,
    pick_list::{Count, Counts, List, Sort, Stop, record_stream, select},
    pick_queue::{self, Asks, Queue, is_cursor, is_hex},
    pick_sources::Sources,
    recovery::hex,
    setup::acting_for,
    text,
};
use chase_sets_api_mounts::{
    Answer, Call, Caller, Commits, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, StoreError, append_all,
};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

/// Where each order's pick list stands, and how far its record goes.
const HEADS: &str = r#"SELECT
  selected.id,
  coalesce(pick.current_version, 0)::int AS version,
  record.current_version::int AS record_version,
  event.payload
FROM unnest($1) AS selected(id)
JOIN event_store_streams AS record
  ON record.stream_id = 'fulfillment.channel-fulfillment-record-' || selected.id
LEFT JOIN event_store_streams AS pick
  ON pick.stream_id = 'fulfillment.channel-pick-session-' || selected.id
LEFT JOIN event_store_events AS event
  ON event.stream_id = pick.stream_id
  AND event.stream_version = pick.current_version
  AND event.for_account_id = $2
  AND event.tenant_id = $3
  AND event.event_type IN (
    'fulfillment.channel-pick-session.counted',
    'fulfillment.channel-pick-session.joined'
  )
ORDER BY selected.id COLLATE "C""#;

/// The counts that did not fit in the event that ends a list.
const PARTS: &str = "\
SELECT stream_version, event_type, payload
FROM event_store_events
WHERE stream_id = $1
  AND stream_version >= $2
ORDER BY stream_version
LIMIT $3";

/// `readPickSort`
const SORTED: &str = "\
SELECT event.payload->>'sort' AS sort
FROM event_store_streams AS stream
JOIN event_store_events AS event
  ON event.stream_id = stream.stream_id
  AND event.stream_version = stream.current_version
WHERE stream.stream_id = $1
  AND event.for_account_id = $2
  AND event.tenant_id = $3
  AND event.event_type = 'fulfillment.channel-pick-sort.chosen'";

const COUNTED: &str = "fulfillment.channel-pick-session.counted";
const JOINED: &str = "fulfillment.channel-pick-session.joined";
const COUNT_PART: &str = "fulfillment.channel-pick-session.count-part";
const CHOSEN: &str = "fulfillment.channel-pick-sort.chosen";

/// How many orders a list may have.
const MOST_ORDERS: usize = 100;
/// How many rows may be counted at once.
const MOST_COUNTS: usize = 50_000;
/// How many counts an event holds.
const CHUNK: usize = 300;
/// How many events a list's counts may be in before the one that ends them.
const MOST_PARTS: i64 = 166;

const CHANGED: &str = "Someone else updated this list. Your change wasn't saved.";
const ROWS_CHANGED: &str =
    "An item on this list changed since the page was drawn. Your change wasn't saved.";
const IN_USE: &str = "Some of these orders are in another saved pick list.";
const RESUME: &str = "Resume that list, or start this one over to replace it.";
const STALE: &str = "One or more selected orders are no longer available to pick.";
const REFRESH: &str = "Refresh the ready orders and select again.";
const COUNTS: &str = "The counts do not match the current pick list.";
const CHECK_COUNTS: &str = "Review the picked and missing quantities.";
/// Each word of a refusal, which `pick-route.ts` takes from the translations.
#[cfg(test)]
pub const WORDS: [(&str, &str); 8] = [
    ("changed", CHANGED),
    ("rowsChanged", ROWS_CHANGED),
    ("inUse", IN_USE),
    ("resumeSaved", RESUME),
    ("stale", STALE),
    ("refresh", REFRESH),
    ("counts", COUNTS),
    ("checkCounts", CHECK_COUNTS),
];

/// Why a list was not told, or not saved.
#[derive(Debug, PartialEq)]
enum Refusal {
    List(Stop),
    /// `progress_changed`
    Changed,
    /// `selection_in_use`
    InUse,
}

impl From<Stop> for Refusal {
    fn from(why: Stop) -> Self {
        Self::List(why)
    }
}

impl From<Failed> for Refusal {
    fn from(why: Failed) -> Self {
        Self::List(Stop::Failed(why))
    }
}

impl From<DbError> for Refusal {
    fn from(why: DbError) -> Self {
        Failed::from(why).into()
    }
}

impl Refusal {
    fn answer(self) -> Result<Answer, Failed> {
        let conflict = StatusCode::CONFLICT;
        let (status, code, message, next) = match self {
            Self::List(Stop::Failed(why)) => return Err(why),
            Self::List(Stop::Invalid) => {
                let status = StatusCode::BAD_REQUEST;
                (status, "invalid_counts", COUNTS, CHECK_COUNTS)
            }
            Self::List(Stop::Unavailable) => (conflict, "selection_unavailable", STALE, REFRESH),
            Self::List(Stop::RowsChanged) => (conflict, "rows_changed", ROWS_CHANGED, REFRESH),
            Self::Changed => (conflict, "progress_changed", CHANGED, REFRESH),
            Self::InUse => (conflict, "selection_in_use", IN_USE, RESUME),
        };
        let mut answer = Answer::error(status, code, message);
        answer.body["error"]["nextAction"] = next.into();
        Ok(answer)
    }
}

fn invalid() -> Answer {
    Answer::refused(StatusCode::BAD_REQUEST, "validation_failed", None)
}

/// `PickSelection`
#[derive(Debug, PartialEq)]
struct Selection {
    ids: Vec<String>,
    counts: Option<Vec<Count>>,
    sort: Option<Sort>,
}

impl Selection {
    /// `isSelection`: these fields and no other.
    fn read(fields: &Map<String, Value>) -> Option<Self> {
        let mut names = fields.keys();
        if !names.all(|name| ["recordIds", "counts", "sort"].contains(&name.as_str())) {
            return None;
        }
        let sort = match fields.get("sort") {
            Some(sort) => Some(Sort::read(sort)?),
            None => None,
        };
        let ids = fields.get("recordIds")?.as_array()?;
        if ids.is_empty() || ids.len() > MOST_ORDERS {
            return None;
        }
        let ids: Option<Vec<String>> = ids
            .iter()
            .map(|id| {
                let id = id.as_str()?;
                let digest = id.strip_prefix("cfr_")?;
                (digest.len() == 64 && is_hex(digest)).then(|| id.to_owned())
            })
            .collect();
        let ids = ids?;
        if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
            return None;
        }
        let counts = match fields.get("counts") {
            Some(counts) => {
                let counts = counts.as_array().filter(|it| it.len() <= MOST_COUNTS)?;
                Some(counts.iter().map(count).collect::<Option<Vec<_>>>()?)
            }
            None => None,
        };
        Some(Self { ids, counts, sort })
    }
}

/// A count as it is posted: a row, what was picked of it and what was not found, and nothing else.
fn count(value: &Value) -> Option<Count> {
    let is_whole = value.as_object()?.len() == 3;
    let count = Count::read(value).filter(|_| is_whole)?;
    (count.row.len() == 64 && is_hex(&count.row)).then_some(count)
}

/// What a request for a saved list asks.
#[derive(Debug, PartialEq)]
struct Asked {
    selection: Selection,
    /// The state of the list its sender saw, when they save.
    seen: Option<String>,
    /// Whether they were told that it takes orders from another list.
    replaces: bool,
}

impl Asked {
    /// None where nothing can be made of it.
    fn read(mut fields: Map<String, Value>) -> Option<Self> {
        let (seen, replaces) = (
            fields.shift_remove("revision"),
            fields.shift_remove("replace"),
        );
        let selection = Selection::read(&fields)?;
        let seen = match seen {
            Some(seen) => {
                let seen = seen.as_str().filter(|it| it.len() == 64 && is_hex(it))?;
                Some(seen.to_owned())
            }
            None => None,
        };
        let is_fit = seen.is_some() == selection.counts.is_some()
            && replaces
                .as_ref()
                .is_none_or(|replaces| *replaces == true && seen.is_some());
        is_fit.then_some(Self {
            selection,
            seen,
            replaces: replaces.is_some(),
        })
    }
}

/// The ready orders, by the page.
pub async fn ready(
    db: &Pool,
    sources: &Sources,
    call: Call,
    session: Option<&str>,
) -> Result<Answer, Failed> {
    let cursor = call.query.get("cursor");
    if cursor.is_some_and(|cursor| !is_cursor(cursor)) {
        return Ok(invalid());
    }
    let caller = call.signed_in()?;
    // The pages of a caller without a session are signed with an id that only the TypeScript has.
    let Some(session) = session else {
        return Ok(Answer::relayed());
    };
    let asks = Asks {
        seller: &caller.account_id,
        tenant: &caller.tenant_id,
        session,
    };
    Ok(match pick_queue::read(db, sources, &asks, cursor).await? {
        Queue::Ready(told) => Answer::ok(told),
        Queue::Stale => Answer::error(StatusCode::CONFLICT, "selection_unavailable", REFRESH),
        Queue::Unprepared => Answer::relayed(),
    })
}

/// A list as it would be with these counts. Nothing is saved.
pub async fn preview(db: &Pool, sources: &Sources, call: Call) -> Result<Answer, Failed> {
    let context = acting_for(call.signed_in()?, call.trace.clone());
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let selection = body.as_ref().and_then(Value::as_object);
    let Some(selection) = selection.and_then(Selection::read) else {
        return Ok(invalid());
    };
    let sort = match selection.sort {
        Some(sort) => Some(sort),
        None => sorted(db, &context).await?,
    };
    let counts = Counts {
        posted: selection.counts.as_deref().unwrap_or_default(),
        ..Counts::default()
    };
    let (seller, sort) = (&context.for_account_id, sort.unwrap_or_default());
    match select(db, sources, seller, &selection.ids, sort, counts).await {
        Ok(list) => Ok(Answer::ok(list.told().into())),
        Err(why) => Refusal::from(why).answer(),
    }
}

/// Opens a list where it was left, or saves what was counted. `forbids` says who may not save.
pub async fn session(
    db: &Pool,
    sources: &Sources,
    call: Call,
    forbids: impl Fn(&Caller) -> Option<Answer>,
) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let context = acting_for(&caller, call.trace.clone());
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some(Value::Object(fields)) = body else {
        return Ok(invalid());
    };
    let refused = fields.get("revision").and_then(|_| forbids(&caller));
    if let Some(refused) = refused {
        return Ok(refused);
    }
    let Some(asked) = Asked::read(fields) else {
        return Ok(invalid());
    };
    let work = Work {
        db,
        sources,
        context: &context,
        commits: &call.commits,
    };
    match work.session(asked).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(why) => why.answer(),
    }
}

/// The list an order was last saved in. Its first order holds the counts and names every order; each of
/// the others names that first one.
#[derive(Clone, Debug, PartialEq)]
struct Saved {
    batch: Value,
    size: Option<i64>,
    first: Option<String>,
    records: Option<Vec<String>>,
    parts: Option<i64>,
    counts: Option<Vec<Count>>,
}

impl Saved {
    fn read(payload: &Value) -> Result<Self, Failed> {
        let list = |name: &str| payload.get(name).and_then(Value::as_array);
        let number = |name: &str| payload.get(name).and_then(Value::as_i64);
        let records = list("records").map(|records| {
            let records = records.iter().map(|id| id.as_str().map(str::to_owned));
            records.collect::<Option<Vec<_>>>().ok_or_else(unread)
        });
        let counts = list("counts").map(|counts| read_counts(counts));
        Ok(Self {
            batch: payload["batch"].clone(),
            size: number("size"),
            first: payload["first"].as_str().map(str::to_owned),
            records: records.transpose()?,
            parts: number("parts"),
            counts: counts.transpose()?,
        })
    }
}

fn read_counts(counts: &[Value]) -> Result<Vec<Count>, Failed> {
    let counts = counts.iter().map(Count::read);
    counts.collect::<Option<Vec<_>>>().ok_or_else(unread)
}

/// How far an order's streams go, and the list it is in.
#[derive(Clone, Debug, PartialEq)]
struct Head {
    id: String,
    version: i64,
    record_version: i64,
    saved: Option<Saved>,
}

impl Head {
    fn is_in(&self, batch: &Value) -> bool {
        self.saved
            .as_ref()
            .is_some_and(|saved| saved.batch == *batch)
    }
}

/// `revision`: the state of the orders of a list, and of the lists they would leave.
fn revision<'a>(heads: impl Iterator<Item = &'a Head>) -> String {
    let mut heads: Vec<&Head> = heads.collect();
    heads.sort_by(|left, right| left.id.cmp(&right.id));
    let told: Value = heads
        .iter()
        .map(|head| json!([head.id, head.version, head.record_version]))
        .collect();
    hex(told.to_string())
}

fn stream(id: &str) -> String {
    format!("fulfillment.channel-pick-session-{id}")
}

fn sort_stream(context: &Context) -> String {
    let (account, user) = (&context.for_account_id, &context.performed_by_user_id);
    format!("fulfillment.channel-pick-sort-{account}-{user}")
}

/// How this person last chose to sort this seller's lists.
async fn sorted(db: &Pool, context: &Context) -> Result<Option<Sort>, Failed> {
    let stream = sort_stream(context);
    let binds = [&stream, &context.for_account_id, &context.tenant_id];
    let rows = all(db, SORTED, &binds.map(|of| Bind::Text(of))).await?;
    Ok(rows.first().and_then(|row| Sort::read(row.get("sort")?)))
}

fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// `countEvents`: the counts of a list in events of a size that can be stored.
fn count_events(batch: &Value, records: &[String], counts: &[Count]) -> Vec<NewEvent> {
    let told = |counts: &[Count]| counts.iter().map(Count::told).collect::<Value>();
    let mut chunks: Vec<&[Count]> = counts.chunks(CHUNK).collect();
    let last = chunks.pop().unwrap_or_default();
    let mut events: Vec<NewEvent> = chunks
        .into_iter()
        .map(|chunk| event(COUNT_PART, json!({ "batch": batch, "counts": told(chunk) })))
        .collect();
    let end = json!({
        "batch": batch,
        "size": records.len(),
        "records": records,
        "parts": events.len(),
        "counts": told(last),
    });
    events.push(event(COUNTED, end));
    events
}

/// The first of each, in the order they are met.
fn once<'a>(ids: impl IntoIterator<Item = &'a String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let ids = ids.into_iter().filter(|id| seen.insert(*id));
    ids.cloned().collect()
}

/// A list as it is answered.
fn told(list: &List, ids: &[String], revision: &str, replaces: bool) -> Value {
    let mut told = list.told();
    told.insert("revision".into(), revision.into());
    told.insert("recordIds".into(), json!(ids));
    if replaces {
        told.insert("replacesSaved".into(), true.into());
    }
    told.into()
}

struct Work<'a> {
    db: &'a Pool,
    sources: &'a Sources,
    context: &'a Context,
    commits: &'a Commits,
}

impl Work<'_> {
    async fn heads(&self, ids: &[String]) -> Result<Vec<Head>, Failed> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        let (account, tenant) = (&self.context.for_account_id, &self.context.tenant_id);
        let binds = [Bind::Texts(&ids), Bind::Text(account), Bind::Text(tenant)];
        let rows = all(self.db, HEADS, &binds).await?;
        let heads = rows.iter().map(|row| {
            let number = |column: &str| row.get(column).and_then(Value::as_i64).ok_or_else(unread);
            let saved = row.get("payload").filter(|payload| !payload.is_null());
            Ok(Head {
                id: text(row, "id")?.to_owned(),
                version: number("version")?,
                record_version: number("record_version")?,
                saved: saved.map(Saved::read).transpose()?,
            })
        });
        heads.collect()
    }

    /// Adds the heads of those that are not known yet.
    async fn know(
        &self,
        known: &mut HashMap<String, Head>,
        ids: Vec<String>,
    ) -> Result<(), Failed> {
        let mut missing: Vec<String> = ids;
        missing.retain(|id| !known.contains_key(id));
        missing.sort();
        for head in self.heads(&missing).await? {
            known.insert(head.id.clone(), head);
        }
        Ok(())
    }

    /// `restore`: every count of a saved list. None where they are not all there.
    async fn counts(&self, first: &Head) -> Result<Option<Vec<Count>>, Failed> {
        let Some(saved) = &first.saved else {
            return Ok(None);
        };
        let (Some(parts), Some(last)) = (saved.parts, &saved.counts) else {
            return Ok(None);
        };
        if !(0..=MOST_PARTS).contains(&parts) {
            return Ok(None);
        }
        if parts == 0 {
            return Ok(Some(last.clone()));
        }
        let (stream, from) = (stream(&first.id), first.version - parts);
        let binds = [Bind::Text(&stream), Bind::Whole(from), Bind::Whole(parts)];
        let rows = all(self.db, PARTS, &binds).await?;
        let is_part = |(row, version): (&crate::Row, i64)| {
            row.get("event_type") == Some(&COUNT_PART.into())
                && row.get("stream_version") == Some(&version.to_string().into())
                && row
                    .get("payload")
                    .is_some_and(|it| it["batch"] == saved.batch)
        };
        if rows.len() as i64 != parts || !rows.iter().zip(from..).all(is_part) {
            return Ok(None);
        }
        let mut counts = Vec::new();
        for row in &rows {
            let Some(part) = row.get("payload").and_then(|it| it["counts"].as_array()) else {
                return Ok(None);
            };
            counts.extend(read_counts(part)?);
        }
        counts.extend_from_slice(last);
        Ok(Some(counts))
    }

    /// `createPickSession`
    async fn session(&self, asked: Asked) -> Result<Value, Refusal> {
        let Asked {
            selection,
            seen,
            replaces: may_replace,
        } = asked;
        let mut ids = selection.ids;
        ids.sort();
        let heads = self.heads(&ids).await?;
        let is_unread = |head: &Head| head.version != 0 && head.saved.is_none();
        if heads.len() != ids.len() || heads.iter().any(is_unread) {
            return Err(Stop::Unavailable.into());
        }
        let first = heads.first().ok_or_else(unread)?;
        // The list all of these orders are in, when they are all of its orders.
        let same = first.saved.as_ref().filter(|saved| {
            saved.size == i64::try_from(ids.len()).ok()
                && heads.iter().all(|head| head.is_in(&saved.batch))
        });
        let saved = match same {
            Some(_) => self.counts(first).await?.ok_or(Stop::Unavailable)?,
            None => Vec::new(),
        };
        let mut known: HashMap<String, Head> = heads
            .iter()
            .map(|head| (head.id.clone(), head.clone()))
            .collect();
        let owners = match same {
            Some(_) => Vec::new(),
            None => self.owners(&heads, &mut known).await?,
        };
        // The lists these orders would leave are part of this one's state, so that a save made without
        // seeing a change to one of them is refused rather than splitting it.
        let of = |id: &String| known.get(id).and_then(|head| head.saved.as_ref());
        let members = owners.iter().filter_map(|id| of(id)?.records.as_ref());
        let members = once(members.flat_map(|records| records.iter().take(MOST_ORDERS)));
        self.know(&mut known, members.clone()).await?;
        let of = |id: &String| known.get(id).and_then(|head| head.saved.as_ref());
        let replaces = owners.iter().filter_map(of).any(|owner| {
            let is_in = |id: &String| known.get(id).is_some_and(|head| head.is_in(&owner.batch));
            let records = owner.records.as_deref().unwrap_or_default();
            i64::try_from(records.len()).ok() == owner.size && records.iter().all(is_in)
        });
        let involved = once(ids.iter().chain(&owners).chain(&members));
        let involved: Vec<&Head> = involved.iter().filter_map(|id| known.get(id)).collect();
        let current = revision(involved.iter().copied());
        let kept = sorted(self.db, self.context).await?;
        let counts = Counts {
            posted: selection.counts.as_deref().unwrap_or_default(),
            saved: &saved,
            is_exact: seen.is_some(),
        };
        let sort = selection.sort.or(kept).unwrap_or_default();
        let seller = &self.context.for_account_id;
        let list = select(self.db, self.sources, seller, &ids, sort, counts).await?;
        // Only how this person sees their lists, so the last choice wins and no count depends on it.
        if let Some(sort) = selection
            .sort
            .filter(|sort| *sort != kept.unwrap_or_default())
        {
            self.append(&[Append {
                stream: &sort_stream(self.context),
                expected: Expected::Any,
                context: self.context,
                events: &[event(CHOSEN, json!({ "sort": sort.name() }))],
            }])
            .await
            .map_err(Failed::from)?;
        }
        let unchanged = |list: &List| told(list, &ids, &current, replaces);
        let Some(seen) = seen else {
            return Ok(unchanged(&list));
        };
        let counts: Vec<Count> = list.rows.iter().map(|row| row.count.clone()).collect();
        let is_done = match same {
            // Sent again after an answer that was lost. The rows may be sorted another way by now.
            Some(_) => {
                let before: HashMap<&str, &Count> = saved
                    .iter()
                    .map(|count| (count.row.as_str(), count))
                    .collect();
                let is_so = |count: &Count| before.get(count.row.as_str()) == Some(&count);
                counts.len() == saved.len() && counts.iter().all(is_so)
            }
            // A list nothing was counted of leaves nothing to resume.
            None => list.rows.iter().all(|row| row.is_untouched),
        };
        if is_done {
            return Ok(unchanged(&list));
        }
        if seen != current {
            return Err(Refusal::Changed);
        }
        // Taking orders from another list replaces it, which only a picker who was told may do.
        if replaces && !may_replace {
            return Err(Refusal::InUse);
        }
        let batch = match same {
            Some(saved) => saved.batch.clone(),
            None => uuid().into(),
        };
        let joined = || json!({ "batch": batch, "size": ids.len(), "first": ids[0] });
        let changes: Vec<Vec<NewEvent>> = heads
            .iter()
            .enumerate()
            .map(|(at, _)| match at {
                0 => count_events(&batch, &ids, &counts),
                _ if same.is_some() => Vec::new(),
                _ => vec![event(JOINED, joined())],
            })
            .collect();
        self.save(&heads, &changes, &involved).await?;
        // One list now, whose state is only that of its own orders.
        let after: Vec<Head> = heads
            .iter()
            .zip(&changes)
            .map(|(head, events)| Head {
                version: head.version + events.len() as i64,
                ..head.clone()
            })
            .collect();
        Ok(told(&list, &ids, &revision(after.iter()), false))
    }

    /// The first order of each list that these orders are in now. A list is one only while it still has
    /// the order: one that was left behind when its list was replaced is in none.
    async fn owners(
        &self,
        heads: &[Head],
        known: &mut HashMap<String, Head>,
    ) -> Result<Vec<String>, Failed> {
        let first = |head: &Head| head.saved.as_ref().and_then(|saved| saved.first.clone());
        self.know(
            known,
            once(&heads.iter().filter_map(first).collect::<Vec<_>>()),
        )
        .await?;
        let owners = heads.iter().filter_map(|head| {
            let id = first(head).unwrap_or_else(|| head.id.clone());
            let owner = known.get(&id)?.saved.as_ref()?;
            let is_owner = owner.first.is_none()
                && head.is_in(&owner.batch)
                && owner.records.as_ref()?.contains(&head.id);
            is_owner.then_some(id)
        });
        Ok(once(&owners.collect::<Vec<_>>()))
    }

    /// Saves all of it or nothing: a cancelled order, a list that was changed and another picker who was
    /// first are each found by the version of a stream.
    async fn save(
        &self,
        heads: &[Head],
        changes: &[Vec<NewEvent>],
        involved: &[&Head],
    ) -> Result<(), Refusal> {
        let is_own = |head: &Head| heads.iter().any(|own| own.id == head.id);
        let left = involved
            .iter()
            .filter(|head| head.version != 0 && !is_own(head));
        let mut streams: Vec<(String, i64, &[NewEvent])> = Vec::new();
        for (head, events) in heads.iter().zip(changes) {
            streams.push((stream(&head.id), head.version, events));
        }
        streams.extend(left.map(|head| (stream(&head.id), head.version, &[][..])));
        for head in heads {
            streams.push((record_stream(&head.id), head.record_version, &[]));
        }
        let appends: Vec<Append<'_>> = streams
            .iter()
            .map(|(stream, version, events)| Append {
                stream,
                expected: Expected::Version(*version),
                context: self.context,
                events,
            })
            .collect();
        match self.append(&appends).await {
            Err(StoreError::Conflict) => Err(Refusal::Changed),
            saved => Ok(saved.map_err(Failed::from)?),
        }
    }

    async fn append(&self, appends: &[Append<'_>]) -> Result<(), StoreError> {
        let mut session = self.db.session().await?;
        let stored = append_all(&mut session, appends).await?;
        self.commits.record(NAME, &stored.concat());
        Ok(())
    }
}

/// `randomUUID()`
///
/// # Panics
/// When the system has no source of randomness.
fn uuid() -> String {
    let mut bits = [0_u8; 16];
    getrandom::fill(&mut bits).expect("a source of randomness");
    bits[6] = bits[6] & 0x0f | 0x40;
    bits[8] = bits[8] & 0x3f | 0x80;
    let hex: String = bits.iter().map(|byte| format!("{byte:02x}")).collect();
    let parts = [
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..],
    ];
    parts.join("-")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(digit: char) -> String {
        format!("cfr_{}", digit.to_string().repeat(64))
    }

    fn asked(body: Value) -> Option<Asked> {
        Asked::read(body.as_object().unwrap().clone())
    }

    #[test]
    fn a_selection_names_each_order_once() {
        let read = |body: Value| Selection::read(body.as_object().unwrap()).is_some();
        let count = json!({ "rowId": "a".repeat(64), "pickedQuantity": 1, "shortageQuantity": 0 });
        let with = |field: &str, value: Value| {
            let mut count = count.clone();
            count[field] = value;
            json!({ "recordIds": [id('a')], "counts": [count] })
        };
        assert!(read(
            json!({ "recordIds": [id('a'), id('b')], "sort": "name" })
        ));
        assert!(read(json!({ "recordIds": [id('a')], "counts": [] })));
        assert!(read(with("pickedQuantity", json!(-1.0))));
        for odd in [
            json!({}),
            json!({ "recordIds": [] }),
            json!({ "recordIds": id('a') }),
            json!({ "recordIds": [id('a'), id('a')] }),
            json!({ "recordIds": [id('A')] }),
            json!({ "recordIds": [format!("{}0", id('a'))] }),
            json!({ "recordIds": vec![id('a'); 101] }),
            json!({ "recordIds": [id('a')], "sort": "bin" }),
            json!({ "recordIds": [id('a')], "sort": null }),
            json!({ "recordIds": [id('a')], "counts": null }),
            json!({ "recordIds": [id('a')], "other": 1 }),
            with("rowId", json!("a")),
            with("pickedQuantity", json!(0.5)),
            with("shortageQuantity", json!("0")),
            with("other", json!(1)),
        ] {
            assert!(!read(odd.clone()), "{odd}");
        }
    }

    #[test]
    fn counts_are_sent_with_the_state_they_were_made_in() {
        let (ids, seen) = (json!([id('a')]), "0".repeat(64));
        let read = asked(json!({ "recordIds": ids })).unwrap();
        assert_eq!((read.seen, read.replaces), (None, false));
        let body = json!({ "recordIds": ids, "counts": [], "revision": seen, "replace": true });
        let read = asked(body).unwrap();
        assert_eq!((read.seen, read.replaces), (Some(seen.clone()), true));
        for odd in [
            json!({ "recordIds": ids, "counts": [] }),
            json!({ "recordIds": ids, "revision": seen }),
            json!({ "recordIds": ids, "replace": true }),
            json!({ "recordIds": ids, "counts": [], "revision": seen, "replace": false }),
            json!({ "recordIds": ids, "counts": [], "revision": null }),
            json!({ "recordIds": ids, "counts": [], "revision": "0" }),
        ] {
            assert_eq!(asked(odd.clone()), None, "{odd}");
        }
    }

    #[test]
    fn counts_are_kept_in_events_that_can_be_stored() {
        let count = |at: usize| Count {
            row: at.to_string(),
            picked: 1,
            short: 0,
        };
        let batch = json!("batch");
        for (counts, sizes) in [
            (1, vec![1]),
            (300, vec![300]),
            (301, vec![300, 1]),
            (600, vec![300, 300]),
            (601, vec![300, 300, 1]),
        ] {
            let counts: Vec<Count> = (0..counts).map(count).collect();
            let events = count_events(&batch, &[id('a')], &counts);
            let held = events.iter().map(|event| {
                assert_eq!(event.payload["batch"], batch);
                event.payload["counts"].as_array().unwrap().len()
            });
            assert_eq!(held.collect::<Vec<_>>(), sizes);
            let (last, parts) = events.split_last().unwrap();
            assert!(parts.iter().all(|event| event.kind == COUNT_PART));
            assert_eq!(last.kind, COUNTED);
            assert_eq!(last.payload["parts"], parts.len());
        }
    }

    /// The value is `revision`'s for the same heads.
    #[test]
    fn a_state_is_of_every_order_in_any_order() {
        let head = |id: &str, version, record_version| Head {
            id: id.into(),
            version,
            record_version,
            saved: None,
        };
        let (one, two) = (head("cfr_1", 0, 1), head("cfr_2", 3, 2));
        let state = revision([&two, &one].into_iter());
        assert_eq!(state, revision([&one, &two].into_iter()));
        assert_eq!(
            state,
            "07f1fd3c59d8da449a6ee8959e63d8d621570e3ac27c732614963ac949463663"
        );
        assert_ne!(state, revision([&one].into_iter()));
    }

    #[test]
    fn a_new_list_has_a_name_of_its_own() {
        let name = uuid();
        assert!(crate::recovery::is_key(&name), "{name}");
        assert_ne!(name, uuid());
    }
}
