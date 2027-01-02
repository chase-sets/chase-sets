//! How staff make and change a policy document, for the contexts of the platform API's native host that keep
//! such documents. README.md says what a context brings and what it gets. The TypeScript is
//! `platform-policy`: `commands.ts`, `consent-activation-authority.ts`, `domain.ts`, `queries.ts` and
//! `runtime.ts`.

pub mod agreements;
pub mod body;
pub mod consent;
pub mod first;
pub mod governed;
#[cfg(test)]
mod incumbent_tests;
pub mod instant;
pub mod reads;

use body::{Fields, Window, Words};
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Row, StoreError, Stored, Trace,
    Type, append_all, column, now, read_stream,
};
use chase_sets_projection_runner::{event_store::PAYLOAD_LIMIT, js, time};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// What the streams of these documents, and the events in them, are named after in every context.
pub const SOURCE: &str = "platform-policy";
const CREATED: &str = "platform-policy.document.created";
const REVISED: &str = "platform-policy.document.revised";
/// More events than one stream here will ever have.
const MOST: usize = 10_000;

const OVERLAP: &str = "\
SELECT document_id FROM platform_policy_documents \
WHERE policy_key = $1 AND status = 'active' AND ($4::text IS NULL OR document_id <> $4) \
  AND tstzrange(effective_from, COALESCE(effective_until, 'infinity'::timestamptz), '[)') \
    && tstzrange($2::timestamptz, COALESCE($3::timestamptz, 'infinity'::timestamptz), '[)') \
LIMIT 1";

/// The documents of a policy, how often one was put in force or changed while it was, and how many were made out of
/// force. The two counts only grow. One statement reads it all, so that it is of one moment. It has the value of the
/// document `$2` alone.
const DOCUMENTS: &str = "\
SELECT revisions.active, revisions.made_inactive, document.document_id, document.status = 'active', document.stream_version::bigint, \
  floor(extract(epoch FROM document.effective_from) * 1000)::bigint, \
  floor(extract(epoch FROM document.effective_until) * 1000)::bigint, \
  CASE WHEN document.document_id = $2 THEN document.value::text END \
FROM (SELECT count(*) FILTER (WHERE status = 'active') AS active, \
    count(*) FILTER (WHERE status = 'inactive' AND event_type = 'created') AS made_inactive \
  FROM platform_policy_document_history WHERE policy_key = $1) AS revisions \
LEFT JOIN platform_policy_documents AS document ON document.policy_key = $1";

/// `POLICY_CHANGED_MESSAGE`
pub const CHANGED: &str =
    "This policy was changed a moment ago. Look at it again, then repeat your change.";

/// How many others may have been made out of force since the pages were read, before one more is refused.
const MOST_TAKEN: i64 = 20;

/// What is said of a time a document may not begin or end at, where a route has no words of its own.
const WORDS: Words = Words {
    from: "Policy effective-from must be an ISO timestamp.",
    until: "Policy effective-until must be an ISO timestamp.",
    order: "Policy effective-until must be after effective-from.",
};

/// A domain error, as the API answers one.
fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

/// Why a change was not made.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop {
    /// It cannot be, and this is what the caller is told.
    Refused(String),
    /// Another writer was first.
    Overtaken,
    Failed(Failed),
}

impl Stop {
    pub fn refused(message: &str) -> Self {
        Self::Refused(message.to_owned())
    }

    /// Of a field of a value that has to be a number: `encodePolicyValue`.
    pub fn no_number(name: &str) -> Self {
        Self::Refused(format!("Policy value '{name}' must be a number."))
    }

    /// An error answer: every refusal of these routes has one code.
    pub fn answer(self) -> Result<Answer, Failed> {
        match self {
            Self::Refused(message) => Ok(refused(&message)),
            Self::Overtaken => Ok(refused(
                "Expected stream version does not match current version.",
            )),
            Self::Failed(failed) => Err(failed),
        }
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

/// Of a statement whose parameters come from the caller.
impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        match error {
            DbError::Refused(code) if code == "22021" => {
                Self::refused("invalid byte sequence for encoding \"UTF8\": 0x00")
            }
            error => Self::Failed(error.into()),
        }
    }
}

/// Whether the database refused a value, and not the statement or the caller.
pub fn is_of_a_value(error: &StoreError) -> bool {
    matches!(error, StoreError::Db(DbError::Refused(code)) if code.starts_with("22"))
}

/// The rows of one statement, on a connection that is given back before they are looked at.
pub async fn rows(db: &Pool, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, DbError> {
    db.session().await?.query(sql, params).await
}

/// The first column of the first row, or none where there is no row.
pub async fn found(
    db: &Pool,
    sql: &str,
    params: &[Param<'_>],
) -> Result<Option<Option<String>>, Stop> {
    let rows = rows(db, sql, params).await?;
    Ok(rows.first().map(|row| column(row, 0)).transpose()?)
}

/// Another document of this policy that is in force at a time this one would be.
pub async fn overlap(
    db: &Pool,
    policy: &str,
    window: &Window,
    but: Option<&str>,
) -> Result<Option<String>, Stop> {
    let params: [Param<'_>; 4] = [
        (&policy, Type::TEXT),
        (&window.from, Type::TEXT),
        (&window.until, Type::TEXT),
        (&but, Type::TEXT),
    ];
    Ok(found(db, OVERLAP, &params).await?.flatten())
}

pub async fn history(db: &Pool, stream: &str) -> Result<Vec<Stored>, Stop> {
    let mut session = db.session().await?;
    let read = read_stream(&mut session, stream, MOST).await;
    read.map_err(|error| {
        if is_of_a_value(&error) {
            Stop::refused("Failed to read stream events from Postgres event store.")
        } else {
            Stop::Failed(error.into())
        }
    })
}

/// Who makes a change, and where it is told what it stored.
pub struct Maker {
    context: Context,
    commits: Commits,
}

impl Maker {
    pub fn new(caller: &Caller, trace: Option<Trace>, commits: Commits) -> Self {
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            trace,
        };
        Self { context, commits }
    }

    /// Gives each stream one event, or none of them any. `source` is what a later read is told to wait
    /// for.
    pub async fn append(
        &self,
        db: &Pool,
        source: &'static str,
        events: &[(&str, usize, NewEvent)],
    ) -> Result<(), Stop> {
        self.append_beside(db, source, events, &[]).await
    }

    /// The same, as long as each stream of `held` still has the version it is given with.
    async fn append_beside(
        &self,
        db: &Pool,
        source: &'static str,
        events: &[(&str, usize, NewEvent)],
        held: &[(String, i64)],
    ) -> Result<(), Stop> {
        for (_, _, event) in events {
            let bytes = js::stringify(&event.payload).len();
            if bytes > PAYLOAD_LIMIT {
                return Err(Stop::Refused(format!(
                    "Event payload is {bytes} bytes, which exceeds the {PAYLOAD_LIMIT} byte limit."
                )));
            }
        }
        let given = events.iter().map(|(stream, version, event)| Append {
            stream,
            expected: Expected::Version(*version as i64),
            context: &self.context,
            events: std::slice::from_ref(event),
        });
        let held = held.iter().map(|(stream, version)| Append {
            stream,
            expected: Expected::Version(*version),
            context: &self.context,
            events: &[],
        });
        let appends: Vec<Append<'_>> = given.chain(held).collect();
        let mut session = db.session().await?;
        let stored = append_all(&mut session, &appends).await;
        let stored = stored.map_err(|error| match error {
            StoreError::Conflict => Stop::Overtaken,
            error if is_of_a_value(&error) => {
                Stop::refused("Failed to append events to Postgres event store.")
            }
            error => Stop::Failed(error.into()),
        })?;
        for stored in &stored {
            self.commits.record(source, stored);
        }
        Ok(())
    }

    /// `decidePolicyDocument`: a document that is made, or one that is changed.
    pub fn document(&self, document: &Document, change: &Change<'_>) -> NewEvent {
        let Change {
            is_active,
            window,
            value,
        } = change;
        let mut payload = json!({ "documentId": document.id, "policyKey": document.policy });
        if let Some((context, schema)) = document.made {
            payload["contextName"] = context.into();
            payload["schemaSummary"] = schema.into();
        }
        payload["status"] = status(*is_active).into();
        payload["value"] = (*value).clone();
        payload["effectiveFrom"] = window.from.as_str().into();
        payload["effectiveUntil"] = window.until.as_deref().into();
        payload["actorUserId"] = js::trim(&self.context.performed_by_user_id).into();
        NewEvent {
            kind: if document.made.is_some() {
                CREATED
            } else {
                REVISED
            },
            payload,
            metadata: Value::Null,
        }
    }
}

pub fn status(is_active: bool) -> &'static str {
    if is_active { "active" } else { "inactive" }
}

/// What a document is to say from now on.
pub struct Change<'a> {
    pub is_active: bool,
    pub window: &'a Window,
    pub value: &'a Value,
}

/// A policy document, as its own stream has it.
#[derive(Clone, Debug, PartialEq)]
pub struct Document {
    pub id: String,
    pub policy: String,
    /// The context it is of, and what its values look like. Said once, by the event that makes it.
    made: Option<(&'static str, &'static str)>,
}

impl Document {
    /// One that is about to be made.
    pub fn new(id: String, policy: &str, context: &'static str, schema: &'static str) -> Self {
        Self {
            id,
            policy: policy.to_owned(),
            made: Some((context, schema)),
        }
    }

    /// One there is.
    pub fn held(id: &str, policy: String) -> Self {
        Self {
            id: id.to_owned(),
            policy,
            made: None,
        }
    }

    /// The one a stream holds, to be changed: `evolvePolicyDocument`.
    pub fn stored(history: &[Stored]) -> Result<Self, Stop> {
        Self::stored_with(history, |_, _| Err(unknown().into()))
    }

    /// The same where other events than these may tell of a document too. `other` reads one of them, and is
    /// told whether there is a document by then. It answers the document that the event makes, if any.
    pub fn stored_with(
        history: &[Stored],
        other: impl Fn(&Stored, bool) -> Result<Option<Self>, Stop>,
    ) -> Result<Self, Stop> {
        let mut held: Option<Self> = None;
        for event in history {
            let made = match event.kind.as_str() {
                CREATED => {
                    let policy = text(event, "policyKey")?.to_owned();
                    Some(Self::held(text(event, "documentId")?, policy))
                }
                REVISED => None,
                _ => other(event, held.is_some())?,
            };
            held = made.or(held);
        }
        held.ok_or_else(missing)
    }
}

/// A text every event of its kind has.
pub fn text<'a>(event: &'a Stored, name: &str) -> Result<&'a str, Failed> {
    event.payload[name].as_str().ok_or_else(unknown)
}

/// What is said of a document that is not there to be changed.
pub fn missing() -> Stop {
    Stop::refused("Policy document must be created before it can be revised.")
}

/// Of a stored event nothing here writes. No value is in it.
pub fn unknown() -> Failed {
    Failed("a stored event is not one of a policy".into())
}

/// A policy as its context declares it: `definePolicy`.
#[derive(Clone, Copy, Debug)]
pub struct Definition {
    pub context: &'static str,
    pub key: &'static str,
    /// What its values look like.
    pub schema: &'static str,
    /// What a read after a change is told to wait for: `commitSourceContextName`, or [`SOURCE`] of a context that
    /// names none, which no subscription is called.
    pub source: &'static str,
}

/// A document as its page has it.
#[derive(Clone, Debug, PartialEq)]
struct Held {
    id: String,
    is_active: bool,
    version: i64,
    /// In milliseconds, and without an end where nothing ends it.
    begins: i64,
    ends: Option<i64>,
}

impl Held {
    fn read(row: &Row) -> Result<Option<Self>, DbError> {
        let Some(id) = column(row, 2)? else {
            return Ok(None);
        };
        Ok(Some(Self {
            id,
            is_active: column(row, 3)?,
            version: column(row, 4)?,
            begins: column(row, 5)?,
            ends: column(row, 6)?,
        }))
    }

    /// `overlaps`
    fn meets(&self, window: &Window) -> bool {
        let before = |at: i64, end: Option<i64>| end.is_none_or(|end| at < end);
        before(self.begins, window.ends) && before(window.begins, self.ends)
    }
}

/// A policy as its pages have it: `readPolicyDocuments`.
#[derive(Debug)]
struct Shown {
    policy: &'static str,
    /// How many of its revisions left a document in force, the first ones among them.
    active: i64,
    /// How many of its documents were made out of force.
    made_inactive: i64,
    documents: Vec<Held>,
    /// What the document says whose value was asked for.
    value: Option<Value>,
}

impl Shown {
    /// `valued` is the document whose value is wanted too.
    async fn read(db: &Pool, policy: &'static str, valued: Option<&str>) -> Result<Self, Stop> {
        let params: [Param<'_>; 2] = [(&policy, Type::TEXT), (&valued, Type::TEXT)];
        let rows = rows(db, DOCUMENTS, &params).await?;
        let count = |at| rows.first().map_or(Ok(0), |row| column(row, at));
        let documents = rows.iter().map(Held::read).collect::<Result<Vec<_>, _>>()?;
        let values = rows.iter().map(|row| column::<Option<String>>(row, 7));
        let value = values.collect::<Result<Vec<_>, _>>()?.into_iter().flatten();
        let value = value.map(|value| serde_json::from_str(&value)).next();
        Ok(Self {
            policy,
            active: count(0)?,
            made_inactive: count(1)?,
            documents: documents.into_iter().flatten().collect(),
            value: value.transpose().map_err(|_| unknown())?,
        })
    }

    /// The id of the next document that is made in force or out of it, after `more` others.
    fn next_id(&self, is_active: bool, more: i64) -> String {
        let made = if is_active {
            self.active
        } else {
            self.made_inactive
        };
        next_id(self.policy, is_active, made + more)
    }

    /// The ids that a document can have which was made since: `unseenDocumentIds`. Those of one in force come first,
    /// and then those of one out of force. `changed` is the one that is changed itself, at its version. That may be
    /// ahead of the one shown, and each version can have moved the next id by one.
    fn unseen(&self, changed: Option<(&str, i64)>) -> [Vec<String>; 2] {
        let ahead = changed.map_or(0, |(id, version)| {
            let shown = self.documents.iter().find(|held| held.id == id);
            (version - shown.map_or(0, |held| held.version)).max(0)
        });
        [true, false].map(|is_active| {
            let ids = (0..=ahead).map(|more| self.next_id(is_active, more));
            ids.filter(|next| changed.is_none_or(|(id, _)| next != id))
                .collect()
        })
    }

    /// All but the one that has `id`.
    fn others(&self, id: Option<&str>) -> impl Iterator<Item = &Held> {
        let others = self.documents.iter();
        others.filter(move |held| Some(&*held.id) != id)
    }

    /// Whether another than `id` is in force at a time of `window`: `assertNoOverlap`.
    fn has_room(&self, policy: Definition, window: &Window, id: Option<&str>) -> Result<(), Stop> {
        let mut in_force = self.others(id).filter(|held| held.is_active);
        match in_force.find(|held| held.meets(window)) {
            Some(other) => Err(Stop::Refused(format!(
                "Active policy document {} already covers policy '{}' for that effective window.",
                other.id, policy.key
            ))),
            None => Ok(()),
        }
    }

    /// The version of the document in force that ends where `next` begins, and the time it holds then. One that ends
    /// by then anyway keeps its end, for another can be in force between the two.
    fn ended(&self, id: &str, next: &Window) -> Result<Option<(i64, Window)>, Stop> {
        let mut in_force = self.documents.iter().filter(|held| held.is_active);
        let held = in_force.find(|held| held.id == id);
        let held = held.ok_or_else(|| Stop::refused(CHANGED))?;
        let from = time::iso(held.begins).ok_or_else(unknown)?;
        if next.begins <= held.begins {
            return Err(Stop::Refused(format!(
                "The new policy must start after the one it replaces, which started at {from}."
            )));
        }
        if held.ends.is_some_and(|end| end <= next.begins) {
            return Ok(None);
        }
        let window = Window {
            from,
            until: Some(next.from.clone()),
            begins: held.begins,
            ends: Some(next.begins),
        };
        Ok(Some((held.version, window)))
    }

    /// The streams of all but `id`, each at the version that is shown. One that is not in force is held too, for a
    /// change can put it in force.
    fn streams(&self, id: Option<&str>) -> Vec<(String, i64)> {
        let others = self.others(id);
        others
            .map(|held| (stream(&held.id), held.version))
            .collect()
    }
}

/// `deriveDocumentId`: two that saw the same policy make the same document, and only one of them can.
fn next_id(policy: &str, is_active: bool, made: i64) -> String {
    let digest = Sha256::digest(if is_active {
        format!("{policy}\n{made}")
    } else {
        format!("{policy}\ninactive\n{made}")
    });
    let digits: String = digest.iter().map(|byte| format!("{byte:02X}")).collect();
    format!("pol_0{}", &digits[..25])
}

/// The stream of the document that has `id`.
pub fn stream(id: &str) -> String {
    format!("{SOURCE}.document-{id}")
}

/// What holds documents in place was not as it was shown.
pub fn overtaken(stop: Stop) -> Stop {
    match stop {
        Stop::Overtaken => Stop::refused(CHANGED),
        stop => stop,
    }
}

/// `decodeValue` of a policy: a value as it is stored from now on.
pub type Decode = fn(&Value) -> Result<Value, Stop>;

/// What a document in force is made instead of.
#[derive(Clone, Copy)]
pub struct Instead<'a> {
    /// The one that ends where the new one begins at the latest, and what its value is stored as then.
    pub ends: Option<(&'a str, Decode)>,
    /// Another document of the policy that is changed with it, at the version that was read.
    pub with: Option<(&'a str, usize, &'a Change<'a>)>,
}

/// `replacePolicyDocument`. All of it is stored, or nothing. The pages can be behind, so nothing is unless every
/// document they show is still at the version they show, and none was made since.
pub async fn replace(
    db: &Pool,
    policy: Definition,
    instead: Instead<'_>,
    change: &Change<'_>,
    maker: &Maker,
) -> Result<String, Stop> {
    let ends = instead.ends.map(|(id, _)| id);
    let shown = Shown::read(db, policy.key, ends).await?;
    let ended = match ends {
        Some(id) => shown.ended(id, change.window)?,
        None => None,
    };
    if change.is_active {
        shown.has_room(policy, change.window, ends)?;
    }
    let with = instead.with.map(|(id, version, _)| (id, version as i64));
    let unseen = shown.unseen(with);
    let own = &unseen[usize::from(!change.is_active)];
    let id = own.first().ok_or_else(unknown)?.clone();
    let others = unseen.iter().flatten().filter(|other| **other != id);
    let mut held: Vec<(String, i64)> = others.map(|id| (stream(id), 0)).collect();
    held.extend(shown.streams(with.map(|(id, _)| id)));

    let Definition {
        context,
        key,
        schema,
        source,
    } = policy;
    let document = Document::new(id.clone(), key, context, schema);
    let mut events = vec![(stream(&id), 0, maker.document(&document, change))];
    let revised = |id: &str, change: &Change<'_>| {
        let document = Document::held(id, key.to_owned());
        maker.document(&document, change)
    };
    if let (Some((id, decoded)), Some((version, window))) = (instead.ends, &ended) {
        let value = decoded(shown.value.as_ref().ok_or_else(unknown)?)?;
        let until_then = Change {
            is_active: true,
            window,
            value: &value,
        };
        let own = stream(id);
        held.retain(|(held, _)| *held != own);
        let version = usize::try_from(*version).map_err(|_| unknown())?;
        events.push((own, version, revised(id, &until_then)));
    }
    if let Some((id, version, change)) = instead.with {
        events.push((stream(id), version, revised(id, change)));
    }
    // `appendTogether`: in the order of their streams.
    events.sort_by(|(one, ..), (other, ..)| one.cmp(other));
    let events: Vec<_> = events
        .iter()
        .map(|(stream, version, event)| (&**stream, *version, event.clone()))
        .collect();
    let stored = maker.append_beside(db, source, &events, &held);
    stored.await.map_err(overtaken)?;
    Ok(id)
}

/// The append of `createFirstPolicyDocument`: the document with the first id of those in force, while the first id of
/// those out of force is free too. No page is asked, for a policy without any document has nothing to show.
async fn create_first(
    db: &Pool,
    policy: Definition,
    change: &Change<'_>,
    maker: &Maker,
) -> Result<(), Stop> {
    let Definition {
        context,
        key,
        schema,
        source,
    } = policy;
    let id = next_id(key, true, 0);
    let own = stream(&id);
    let document = Document::new(id, key, context, schema);
    let events = [(&*own, 0, maker.document(&document, change))];
    let held = [(stream(&next_id(key, false, 0)), 0)];
    maker.append_beside(db, source, &events, &held).await
}

/// `createPolicyDocument`. One in force is made as [`replace`] makes one instead of none. One out of force is made as
/// `createPolicyDocumentOutOfForce` does it: it goes by the ids that others have taken since, one at a time, so that
/// there is never a gap.
async fn create(
    db: &Pool,
    policy: Definition,
    change: &Change<'_>,
    maker: &Maker,
) -> Result<String, Stop> {
    let Definition {
        context,
        key,
        schema,
        source,
    } = policy;
    if change.is_active {
        let instead = Instead {
            ends: None,
            with: None,
        };
        return replace(db, policy, instead, change, maker).await;
    }
    let shown = Shown::read(db, key, None).await?;
    for taken in 0..MOST_TAKEN {
        let id = shown.next_id(false, taken);
        let document = Document::new(id.clone(), key, context, schema);
        let events = [(&*stream(&id), 0, maker.document(&document, change))];
        match maker.append(db, source, &events).await {
            Ok(()) => return Ok(id),
            Err(Stop::Overtaken) => {}
            Err(stop) => return Err(stop),
        }
    }
    Err(Stop::refused(CHANGED))
}

/// `createPolicyDocument`, and `revisePolicyDocument` of the document that has `id`. The value has to be
/// one of the policy.
///
/// One that is in force afterwards is changed as `revisePolicyDocumentInForce` does it: every other document is still
/// at the version its page shows, and none was made since.
pub async fn change(
    db: &Pool,
    policy: Definition,
    id: Option<&str>,
    change: &Change<'_>,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let Some(id) = id else {
        let id = create(db, policy, change, maker).await?;
        let made = json!({ "id": id, "version": 1 });
        return Ok(Answer::new(StatusCode::CREATED, made));
    };
    let shown = if change.is_active {
        let shown = Shown::read(db, policy.key, None).await?;
        shown.has_room(policy, change.window, Some(id))?;
        Some(shown)
    } else {
        None
    };
    let own = stream(id);
    let history = history(db, &own).await?;
    let document = Document::stored(&history)?;
    of_policy(&document, policy)?;
    let version = history.len();
    let events = [(&*own, version, maker.document(&document, change))];
    match shown {
        None => maker.append(db, policy.source, &events).await?,
        Some(shown) => {
            // An earlier release gave one that is made out of force a random id, which no change can hold.
            let is_shown = shown.documents.iter().any(|held| held.id == id);
            if !is_shown && !is_in_force(&history) {
                return Err(Stop::refused(CHANGED));
            }
            let mut held = shown.streams(Some(id));
            let unseen = shown.unseen(Some((id, version as i64)));
            held.extend(unseen.iter().flatten().map(|next| (stream(next), 0)));
            let stored = maker.append_beside(db, policy.source, &events, &held);
            stored.await.map_err(overtaken)?;
        }
    }
    Ok(Answer::ok(json!({ "id": id, "version": version + 1 })))
}

/// [`change`] to what a body says, whose `value` is read already: `documentCommandBody` of the routes that take
/// the status and the times as they are given. A document is in force unless it says `inactive`, and from now on
/// unless it says from when.
pub async fn set(
    db: &Pool,
    policy: Definition,
    id: Option<&str>,
    body: &Value,
    value: &Value,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let window = Window::read(Fields::of(body, "status")?, &now(), &WORDS)?;
    let to = Change {
        is_active: body.get("status").and_then(Value::as_str) != Some("inactive"),
        window: &window,
        value,
    };
    change(db, policy, id, &to, maker).await
}

/// What a document of a policy says, as its own events have it. The table can be behind them.
#[derive(Clone, Debug, PartialEq)]
pub struct Stated {
    pub is_active: bool,
    pub from: String,
    pub value: Value,
    pub version: usize,
}

/// `readPolicyDocumentState` of one that is of the policy with `key`: `evolvePolicyDocument`. None where there is no
/// such document.
pub fn stated(history: &[Stored], key: &str) -> Result<Option<Stated>, Failed> {
    let mut policy = None;
    for event in history {
        match event.kind.as_str() {
            CREATED => policy = event.payload["policyKey"].as_str(),
            REVISED => {}
            _ => return Err(unknown()),
        }
    }
    let (Some(last), true) = (history.last(), policy == Some(key)) else {
        return Ok(None);
    };
    if last.payload["effectiveFrom"].is_null() {
        return Ok(None);
    }
    Ok(Some(Stated {
        is_active: last.payload["status"] == status(true),
        from: text(last, "effectiveFrom")?.to_owned(),
        value: last.payload["value"].clone(),
        version: history.len(),
    }))
}

/// Whether the document of a stream, which holds no other events than its own, is in force by the last of them.
fn is_in_force(history: &[Stored]) -> bool {
    let last = history.last();
    last.is_some_and(|event| event.payload["status"] == status(true))
}

/// A document is one of the policy whose route it is changed by, or there is none.
fn of_policy(document: &Document, policy: Definition) -> Result<(), Stop> {
    (document.policy == policy.key)
        .then_some(())
        .ok_or_else(missing)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    #[test]
    fn a_stream_holds_the_document_it_began_with() {
        let made = event(
            CREATED,
            json!({ "documentId": "pol_1", "policyKey": "a.b" }),
        );
        let changed = event(
            REVISED,
            json!({ "documentId": "pol_2", "policyKey": "a.c" }),
        );
        let told = Document::stored(&[made.clone(), changed.clone(), changed.clone()]);
        assert_eq!(told, Ok(Document::held("pol_1", "a.b".into())));
        for nothing in [&[] as &[Stored], std::slice::from_ref(&changed)] {
            assert_eq!(Document::stored(nothing), Err(missing()));
        }
        for odd in [event("a.b", json!({})), event(CREATED, json!({}))] {
            assert_eq!(Document::stored(&[odd]), Err(unknown().into()));
        }
        // An event of another kind may make a document, or only be of one.
        let other = event("a.b", json!({}));
        let told = Document::stored_with(&[other.clone(), changed, other], |_, is_held| {
            Ok((!is_held).then(|| Document::held("old_1", "a.d".into())))
        });
        assert_eq!(told, Ok(Document::held("old_1", "a.d".into())));
    }

    #[test]
    fn a_document_is_changed_by_the_route_of_its_own_policy() {
        let policy = |key| Definition {
            context: "a",
            key,
            schema: "{ }",
            source: SOURCE,
        };
        let document = Document::held("pol_1", "a.b".into());
        assert_eq!(of_policy(&document, policy("a.b")), Ok(()));
        assert_eq!(of_policy(&document, policy("a.c")), Err(missing()));
    }

    /// The ids are `deriveDocumentId`'s for the same policy and count.
    #[test]
    fn a_document_is_named_by_how_many_there_were() {
        for (is_active, made, id) in [
            (true, 0, "pol_02C9620E447C4096140828CD89"),
            (true, 12, "pol_02D3A5612150E42053843A5C4C"),
            (false, 0, "pol_09E72C258FFBF5386515BB30A9"),
            (false, 12, "pol_0261B82594655D274497A9A631"),
        ] {
            assert_eq!(next_id("a.b", is_active, made), id);
        }
    }

    /// Whatever was made since has one of these ids: one more of each kind for each version that the changed
    /// document is ahead of its page.
    #[test]
    fn what_was_made_since_has_one_of_the_next_ids() {
        let shown = Shown {
            policy: "a.b",
            active: 4,
            made_inactive: 2,
            documents: vec![Held {
                id: "pol_1".into(),
                is_active: true,
                version: 3,
                begins: 0,
                ends: None,
            }],
            value: None,
        };
        let next = |is_active, made| next_id("a.b", is_active, made);
        let one = [vec![next(true, 4)], vec![next(false, 2)]];
        assert_eq!(shown.unseen(None), one);
        for version in [2, 3] {
            assert_eq!(shown.unseen(Some(("pol_1", version))), one, "{version}");
        }
        let three = [
            vec![next(true, 4), next(true, 5), next(true, 6)],
            vec![next(false, 2), next(false, 3), next(false, 4)],
        ];
        assert_eq!(shown.unseen(Some(("pol_1", 5))), three);
        // One that no page shows yet has such an id itself, and is ahead by all of its versions.
        let own = next(true, 4);
        assert_eq!(
            shown.unseen(Some((&own, 1))),
            [vec![next(true, 5)], vec![next(false, 2), next(false, 3)]]
        );
    }

    #[test]
    fn a_window_meets_what_is_in_force_at_one_of_its_times() {
        let held = |begins, ends| Held {
            id: "pol_1".into(),
            is_active: true,
            version: 1,
            begins,
            ends,
        };
        let window = |begins, ends| Window {
            from: String::new(),
            until: None,
            begins,
            ends,
        };
        for (one, other, meets) in [
            (held(0, Some(5)), window(5, None), false),
            (held(0, Some(5)), window(4, None), true),
            (held(5, None), window(0, Some(5)), false),
            (held(5, None), window(0, Some(6)), true),
            (held(5, None), window(9, None), true),
            (held(0, Some(9)), window(3, Some(4)), true),
            (held(3, Some(4)), window(0, Some(9)), true),
        ] {
            assert_eq!(one.meets(&other), meets, "{one:?} {other:?}");
        }
    }

    #[test]
    fn every_other_document_is_held_and_only_one_in_force_is_in_the_way() {
        let held = |id: &str, is_active, version| Held {
            id: id.into(),
            is_active,
            version,
            begins: 0,
            ends: None,
        };
        let shown = Shown {
            policy: "a.b",
            active: 1,
            made_inactive: 1,
            documents: vec![held("pol_1", false, 3), held("pol_2", true, 5)],
            value: None,
        };
        let (one, two) = (
            "platform-policy.document-pol_1",
            "platform-policy.document-pol_2",
        );
        let all = [(one.to_owned(), 3), (two.to_owned(), 5)];
        assert_eq!(shown.streams(None), all);
        assert_eq!(shown.streams(Some("pol_2")), all[..1]);
        assert_eq!(shown.streams(Some("pol_7")), all);
        let window = Window {
            from: String::new(),
            until: None,
            begins: 5,
            ends: None,
        };
        let policy = Definition {
            context: "a",
            key: "a.b",
            schema: "{ }",
            source: SOURCE,
        };
        assert_eq!(shown.has_room(policy, &window, Some("pol_2")), Ok(()));
        for id in [None, Some("pol_1")] {
            let told = shown.has_room(policy, &window, id);
            let words = "Active policy document pol_2 already covers policy 'a.b' for that effective window.";
            assert_eq!(told, Err(Stop::refused(words)));
        }
    }

    #[test]
    fn a_document_ends_where_the_next_begins() {
        let held = |id: &str, is_active, ends| Held {
            id: id.into(),
            is_active,
            version: 3,
            begins: 86_400_000,
            ends,
        };
        let shown = Shown {
            policy: "a.b",
            active: 2,
            made_inactive: 1,
            documents: vec![
                held("pol_1", false, None),
                held("pol_2", true, None),
                held("pol_4", true, Some(86_400_005)),
            ],
            value: None,
        };
        let next = |begins| Window {
            from: "as it was given".into(),
            until: None,
            begins,
            ends: None,
        };
        let ended = Window {
            from: "1970-01-02T00:00:00.000Z".into(),
            until: Some("as it was given".into()),
            begins: 86_400_000,
            ends: Some(86_400_001),
        };
        assert_eq!(
            shown.ended("pol_2", &next(86_400_001)),
            Ok(Some((3, ended.clone())))
        );
        // One that has an end is ended earlier, and never later.
        assert_eq!(
            shown.ended("pol_4", &next(86_400_001)),
            Ok(Some((3, ended)))
        );
        for later in [86_400_005, 86_400_006] {
            assert_eq!(shown.ended("pol_4", &next(later)), Ok(None));
        }
        let early = "The new policy must start after the one it replaces, which started at 1970-01-02T00:00:00.000Z.";
        assert_eq!(
            shown.ended("pol_2", &next(86_400_000)),
            Err(Stop::refused(early))
        );
        for gone in ["pol_1", "pol_3"] {
            let told = shown.ended(gone, &next(86_400_001));
            assert_eq!(told, Err(Stop::refused(CHANGED)));
        }
    }

    #[test]
    fn a_document_says_what_its_last_event_does() {
        let made = |policy: &str| {
            let payload = json!({
                "policyKey": policy, "status": "active", "value": 1, "effectiveFrom": "2026-01-01",
            });
            event(CREATED, payload)
        };
        let changed = event(
            REVISED,
            json!({ "policyKey": "a.b", "status": "inactive", "value": 2, "effectiveFrom": "2026-02-01" }),
        );
        let says = |is_active, from: &str, value: i64, version| {
            Ok(Some(Stated {
                is_active,
                from: from.into(),
                value: value.into(),
                version,
            }))
        };
        assert_eq!(
            stated(&[made("a.b")], "a.b"),
            says(true, "2026-01-01", 1, 1)
        );
        assert_eq!(
            stated(&[made("a.b"), changed.clone()], "a.b"),
            says(false, "2026-02-01", 2, 2)
        );
        let timeless = event(
            CREATED,
            json!({ "policyKey": "a.b", "effectiveFrom": null }),
        );
        for none in [vec![], vec![changed], vec![made("a.c")], vec![timeless]] {
            assert_eq!(stated(&none, "a.b"), Ok(None));
        }
        let odd = event("a.b", json!({}));
        assert_eq!(stated(&[made("a.b"), odd], "a.b"), Err(unknown()));
    }

    #[test]
    fn a_document_is_in_force_as_its_last_event_says() {
        let told = |status: &str| event(REVISED, json!({ "status": status }));
        assert!(is_in_force(&[told("inactive"), told("active")]));
        assert!(!is_in_force(&[told("active"), told("inactive")]));
        assert!(!is_in_force(&[]));
    }

    #[test]
    fn a_document_says_what_it_is_when_it_is_made() {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        let maker = Maker::new(&caller, None, Commits::default());
        let window = Window {
            from: "2026-01-01".into(),
            until: None,
            begins: 0,
            ends: None,
        };
        let change = Change {
            is_active: false,
            window: &window,
            value: &json!({ "b": 1, "a": 2 }),
        };
        let made = Document::new("pol_1".into(), "a.b", "a", "{ }");
        let event = maker.document(&made, &change);
        assert_eq!(event.kind, CREATED);
        assert_eq!(
            js::stringify(&event.payload),
            r#"{"documentId":"pol_1","policyKey":"a.b","contextName":"a","schemaSummary":"{ }","status":"inactive","value":{"b":1,"a":2},"effectiveFrom":"2026-01-01","effectiveUntil":null,"actorUserId":"usr_1"}"#
        );
        let changed = maker.document(&Document { made: None, ..made }, &change);
        assert_eq!(changed.kind, REVISED);
        assert_eq!(
            js::stringify(&changed.payload),
            r#"{"documentId":"pol_1","policyKey":"a.b","status":"inactive","value":{"b":1,"a":2},"effectiveFrom":"2026-01-01","effectiveUntil":null,"actorUserId":"usr_1"}"#
        );
    }
}
