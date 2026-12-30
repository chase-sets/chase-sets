//! A change of a policy or of the halt, from what its seller asks to what is in force: `request` and
//! `retry` of `configuration.ts`.
//!
//! What is asked is recorded first, and with it that nobody may go on deciding prices of the account by what
//! was in force. Once every database that decides on them has said so, the change is appended. A request that
//! has to wait for one of them is finished by the next with the same key, on either runtime.

use crate::{
    MARKETPLACE, NAME, Row,
    authored::Refused,
    configuration::{self, HEAD, Head, PROVEN, halt_key},
    dry_runs, history,
    jobs::uuid,
    maker::Maker,
    refused,
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Session, StoreError, Stored, Trace,
    Type, append,
};
use chase_sets_owner_writes::{
    self as owner, Consumer, Created, Creation, Epochs, Failure, Finished, OwnerWrite, Route,
    Status, Step, Write, predicate,
};
use chase_sets_projection_runner::{event_store::PAYLOAD_LIMIT, js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::future::Future;

/// `sourceIncarnation`
const CONFIGURATION: &str = "pricing-repricing-configuration-v1";
const PENDING: &str = "accepted-pending";
/// `CLEARS_UNSTORABLE`
const CLEARS: &str = r#"{"clears":"unstorable"}"#;
/// `activationKeyPrefix`
pub const ACTIVATION: &str = "pricing.repricing-activation:";
const POLICY: &str = "pricing.repricing-policy-";

const TOO_LARGE: &str = "This change is too large to save. Shorten its texts or use fewer listings, categories or rules.";
const UNREADABLE: &str =
    "This change has a character that can't be saved. Check its texts and ids.";
/// What is kept of a change is read as this when it comes in force.
const STORABLE: &str = "SELECT $1::text::jsonb IS NOT NULL";

const LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('pricing_configuration:' || $1::text, 0))";

const STAND: &str = "INSERT INTO pricing_repricing_standing (key, incarnation, epoch) VALUES ($1, $2, 0) \
    ON CONFLICT DO NOTHING";
const STANDS: &str = "SELECT incarnation = $2, epoch <> 0 AND NOT EXISTS (SELECT 1 \
        FROM event_configuration_journal_heads WHERE role = 'source' AND key = $1) \
    FROM pricing_repricing_standing WHERE key = $1";
const REOPEN: &str = "UPDATE pricing_repricing_standing SET epoch = $2 WHERE key = $1";

const HEADED: &str = "SELECT requested_revision <> creation_revision AND NOT EXISTS (SELECT 1 \
        FROM event_configuration_journal_heads WHERE role = 'source' AND key = $1) \
    FROM pricing_repricing_configuration_heads WHERE key = $1";

const ADD_HEAD: &str = "INSERT INTO pricing_repricing_configuration_heads \
        (key, seller_account_id, creation_revision, requested_revision, installed_revision) \
    VALUES ($1, $2, $3, $3, $3) ON CONFLICT DO NOTHING";
const SUPERSEDE: &str = "UPDATE pricing_repricing_configuration_requests SET receipt = jsonb_build_object( \
        'requestKey', request_key, 'requestedRevision', requested_revision, \
        'status', 'superseded-by-revision', 'replacingRevision', $2::integer) \
    WHERE key = $1 AND receipt->>'status' = 'accepted-pending'";
const ADD_REQUEST: &str = "INSERT INTO pricing_repricing_configuration_requests \
        (key, requested_revision, request_key, fingerprint, prepared, prepared_hash, receipt, seller_account_id) \
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)";
const MOVE_REQUESTED: &str =
    "UPDATE pricing_repricing_configuration_heads SET requested_revision = $2 WHERE key = $1";

/// Keeps the events with their request as the TypeScript has them in memory.
const INSTALL: &str = "UPDATE pricing_repricing_configuration_requests SET receipt = $3::jsonb, \
        committed_events = COALESCE((SELECT jsonb_agg(jsonb_build_object( \
                'eventId', event_id, 'streamId', stream_id, 'streamVersion', stream_version, \
                'globalPosition', global_position::text, 'tenantId', tenant_id, 'eventType', event_type, \
                'payload', payload, 'metadata', COALESCE(metadata, '{}'::jsonb), \
                'occurredAt', to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                'recordedAt', to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                'performedByUserId', performed_by_user_id, 'forAccountId', for_account_id \
            ) || jsonb_strip_nulls(jsonb_build_object( \
                'traceId', NULLIF(trace_id, ''), 'spanId', NULLIF(span_id, ''), \
                'parentSpanId', NULLIF(parent_span_id, ''), 'traceState', NULLIF(trace_state, '') \
            )) ORDER BY stream_version) FROM event_store_events WHERE event_id = ANY($4::text[])), '[]'::jsonb) \
    WHERE key = $1 AND request_key = $2";
const MOVE_INSTALLED: &str =
    "UPDATE pricing_repricing_configuration_heads SET installed_revision = $2 WHERE key = $1";
const FORGET_REQUESTS: &str = "DELETE FROM pricing_repricing_configuration_requests WHERE key = $1";
const FORGET_HEAD: &str = "DELETE FROM pricing_repricing_configuration_heads WHERE key = $1";
const WAITING: &str = "SELECT key FROM pricing_repricing_configuration_heads \
    WHERE seller_account_id = $1 AND installed_revision < requested_revision AND key > $2 ORDER BY key LIMIT 100";
const WAITS: &str = "SELECT EXISTS (SELECT 1 FROM pricing_repricing_configuration_heads \
    WHERE seller_account_id = $1 AND requested_revision <> installed_revision)";

/// A request with its key's head, by whose it is and by its own key.
fn asked_by(whose: &str) -> String {
    format!(
        "SELECT request.key, request.fingerprint, request.requested_revision AS revision, request.prepared, \
            request.committed_events, {PROVEN} AS proven, {HEAD} \
        FROM pricing_repricing_configuration_requests AS request \
        JOIN pricing_repricing_configuration_heads AS head ON head.key = request.key \
        WHERE {whose} = $1 AND request.request_key = $2"
    )
}

/// The newest request of a key with its head.
fn newest() -> String {
    format!(
        "SELECT {HEAD}, request.request_key AS name, request.fingerprint, request.prepared, {PROVEN} AS proven \
        FROM pricing_repricing_configuration_heads AS head \
        LEFT JOIN pricing_repricing_configuration_requests AS request \
            ON request.key = head.key AND request.requested_revision = head.requested_revision \
        WHERE head.key = $1"
    )
}

/// Why a change is not made.
#[derive(Debug)]
pub enum Stop {
    /// `RepricingConfigurationConflict`
    Overtaken,
    /// `UnstorableRepricingChange`, with what is said of it.
    Unstorable(&'static str),
    /// What the change is told instead.
    Told(Answer),
    Owner(Failure),
    Failed(Failed),
}

impl Stop {
    pub fn answer(self) -> Result<Answer, Failed> {
        match self {
            Self::Overtaken => Ok(refused(StatusCode::CONFLICT, "concurrency_conflict")),
            Self::Unstorable(why) => Ok(dry_runs::unkept(Refused::Told(why.into()))),
            Self::Told(answer) => Ok(answer),
            Self::Owner(Failure::Db(error)) => Err(error.into()),
            Self::Owner(failure) => Ok(Answer::error(
                StatusCode::CONFLICT,
                "conflict",
                &failure.to_string(),
            )),
            Self::Failed(failed) => Err(failed),
        }
    }

    /// What a log says of it, which is nothing a seller wrote.
    fn reason(&self) -> String {
        match self {
            Self::Overtaken => "overtaken".into(),
            Self::Unstorable(why) => (*why).into(),
            Self::Told(answer) => format!("answered {}", answer.status),
            Self::Owner(failure) => failure.to_string(),
            Self::Failed(Failed(why)) => why.clone(),
        }
    }

    /// `isRetryableParticipationFailure`
    fn is_retryable(&self) -> bool {
        match self {
            Self::Owner(failure) => {
                failure.is_transient() || matches!(failure, Failure::TimedOut(_))
            }
            _ => false,
        }
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        Self::Owner(failure)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Owner(match error {
            DbError::Refused(code) if code == "57014" || code == "55P03" => {
                Failure::TimedOut(Step::Query)
            }
            error => Failure::Db(error),
        })
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Owner(Failure::Conflict(
                "Expected stream version does not match current version.",
            )),
            StoreError::Db(error) => error.into(),
            error => Self::Failed(error.into()),
        }
    }
}

/// What a request comes to: the next events of a stream, and its state with them.
#[derive(Debug, PartialEq)]
pub struct Prepared {
    pub stream: String,
    /// The version it was decided at. None for a stream that is not there yet.
    pub version: Option<i64>,
    pub events: Vec<NewEvent>,
    pub state: Value,
    /// Whose change it is, where that is not who asks.
    pub context: Option<Value>,
}

impl Prepared {
    /// `PreparedRepricingConfiguration`, as it is kept until it is in force.
    fn text(&self, maker: &Maker) -> String {
        let events = self.events.iter();
        let events: Vec<Value> = events
            .map(|event| json!({ "eventType": event.kind, "payload": event.payload }))
            .collect();
        js::stringify(&json!({
            "append": {
                "streamId": self.stream,
                "context": self.context.clone().unwrap_or_else(|| maker.json()),
                "expectedVersion": self.version.map_or_else(|| json!("no_stream"), Value::from),
                "wakeSourceContextName": NAME,
                "events": events,
            },
            "state": self.state,
        }))
    }
}

/// `storageRefusal`: why the database would not take a change that is kept as this text. Asked outside of
/// a transaction, or in one that ends with a refusal.
async fn refusal(session: &mut Session, text: &str) -> Result<Option<&'static str>, Stop> {
    if is_too_large(&legible(text).ok_or_else(unread)?) {
        return Ok(Some(TOO_LARGE));
    }
    match session.query(STORABLE, &[(&text, Type::TEXT)]).await {
        Ok(_) => Ok(None),
        Err(DbError::Refused(code)) => match code.as_str() {
            "22P05" | "22P02" => Ok(Some(UNREADABLE)),
            of if of.starts_with("54") => Ok(Some(TOO_LARGE)),
            _ => Err(DbError::Refused(code).into()),
        },
        Err(error) => Err(error.into()),
    }
}

fn is_too_large(prepared: &Value) -> bool {
    let events = prepared["append"]["events"].as_array();
    events.is_some_and(|events| {
        let size = |event: &Value| js::stringify(&event["payload"]).len();
        events.iter().any(|event| size(event) > PAYLOAD_LIMIT)
    })
}

/// What was prepared. The TypeScript may have kept half of a surrogate pair, which is read as the
/// character that stands for what cannot be read.
fn legible(text: &str) -> Option<Value> {
    serde_json::from_str(text)
        .or_else(|_| serde_json::from_str(&mended(text)))
        .ok()
}

/// A JSON text without the escapes of half a surrogate pair.
fn mended(text: &str) -> String {
    let unit = |at: usize| {
        let digits = text.get(at..at + 6)?.strip_prefix("\\u")?;
        u16::from_str_radix(digits, 16).ok()
    };
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while let Some(next) = text[at..].chars().next() {
        let end = match unit(at) {
            Some(0xd800..=0xdbff) if matches!(unit(at + 6), Some(0xdc00..=0xdfff)) => at + 12,
            Some(0xd800..=0xdfff) => {
                out.push(char::REPLACEMENT_CHARACTER);
                at += 6;
                continue;
            }
            Some(_) => at + 6,
            None if next == '\\' => at + 2,
            None => at + next.len_utf8(),
        };
        let Some(part) = text.get(at..end) else {
            break;
        };
        out.push_str(part);
        at = end;
    }
    out
}

/// What is asked for the first time comes to this, given the revisions of what was asked before. None
/// where it is of nothing the account has.
pub trait Prepare: Sync {
    fn prepare(
        &self,
        session: &mut Session,
        head: Option<Head>,
    ) -> impl Future<Output = Result<Option<Prepared>, Stop>> + Send;
}

/// Looks for a request that was recorded, and records none.
pub struct Recorded;

impl Prepare for Recorded {
    async fn prepare(&self, _: &mut Session, _: Option<Head>) -> Result<Option<Prepared>, Stop> {
        Ok(None)
    }
}

/// A request that waits, and is the newest of its key.
struct Waiting {
    key: String,
    name: String,
    fingerprint: String,
    prepared: String,
}

impl Waiting {
    /// `waitingRequest`
    async fn read(session: &mut Session, key: &str) -> Result<Option<Self>, Stop> {
        lock(session, key).await?;
        let rows = session.query(&newest(), &[(&key, Type::TEXT)]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let row = node_row(row).map_err(|_| Stop::Failed(rows::unread()))?;
        let head = Head::read(&row).ok_or_else(unread)?;
        if head.installed == head.requested {
            return Ok(None);
        }
        let receipt = configuration::receipt(key, &row["proven"], head.requested, head);
        if receipt.is_none_or(|receipt| receipt["status"] != PENDING) {
            return Err(unread());
        }
        let text = |name: &str| row[name].as_str().map(str::to_owned).ok_or_else(unread);
        Ok(Some(Self {
            key: key.to_owned(),
            name: text("name")?,
            fingerprint: text("fingerprint")?,
            prepared: text("prepared")?,
        }))
    }

    /// Whether the request of this name is the one that waits.
    async fn is(session: &mut Session, key: &str, name: &str) -> Result<bool, Stop> {
        let now = Self::read(session, key).await?;
        Ok(now.is_some_and(|now| now.name == name))
    }
}

/// Takes the place of a request that nothing can bring in force: the policy goes on as it is.
impl Prepare for Waiting {
    async fn prepare(
        &self,
        session: &mut Session,
        _: Option<Head>,
    ) -> Result<Option<Prepared>, Stop> {
        if !Self::is(session, &self.key, &self.name).await? {
            return Ok(None);
        }
        let mut kept = legible(&self.prepared).ok_or_else(unread)?;
        let context = kept["append"]["context"].take();
        let stream = kept["append"]["streamId"].as_str().ok_or_else(unread)?;
        let policy = stream.strip_prefix(POLICY).ok_or_else(unread)?;
        let loaded = history::policy(session, policy).await?;
        Ok(Some(Prepared {
            stream: stream.to_owned(),
            version: Some(loaded.version),
            events: Vec::new(),
            state: loaded.state.into(),
            context: Some(context),
        }))
    }
}

/// What was prepared, as either runtime kept it.
struct Kept {
    stream: String,
    expected: Expected,
    context: Context,
    events: Vec<NewEvent>,
    state: Value,
}

impl Kept {
    fn read(key: &str, text: &str) -> Option<Self> {
        const KINDS: [&str; 7] = [
            "pricing.repricing-policy.created",
            "pricing.repricing-policy.revised",
            "pricing.repricing-policy.paused",
            "pricing.repricing-policy.resumed",
            "pricing.repricing-policy.deleted",
            "pricing.repricing-halt.engaged",
            "pricing.repricing-halt.released",
        ];
        let mut kept: Value = serde_json::from_str(text).ok()?;
        let state = kept.get_mut("state").map(Value::take)?;
        let given = &kept["append"];
        let text = |of: &Value, name: &str| of[name].as_str().map(str::to_owned);
        let events = given["events"].as_array()?.iter().map(|event| {
            let kind = KINDS.into_iter().find(|kind| event["eventType"] == *kind)?;
            Some(NewEvent {
                kind,
                payload: event.get("payload")?.clone(),
                metadata: Value::Null,
            })
        });
        let (context, trace) = (&given["context"], &given["context"]["trace"]);
        let kept = Self {
            stream: text(given, "streamId")?,
            expected: match &given["expectedVersion"] {
                Value::String(expected) if expected == "no_stream" => Expected::Version(0),
                expected => Expected::Version(expected.as_i64()?),
            },
            context: Context {
                tenant_id: text(context, "tenantId")?,
                performed_by_user_id: text(&context["audit"], "performedByUserId")?,
                for_account_id: text(&context["audit"], "forAccountId")?,
                trace: text(trace, "traceId").map(|trace_id| Trace {
                    trace_id,
                    span_id: text(trace, "spanId"),
                    parent_span_id: text(trace, "parentSpanId"),
                    trace_state: text(trace, "traceState"),
                }),
            },
            events: events.collect::<Option<_>>()?,
            state,
        };
        configuration::is_state(key, &kept.state).then_some(kept)
    }
}

/// Where a request stands, with the events it has committed.
#[derive(Clone, Debug)]
struct Outcome {
    receipt: Value,
    events: Vec<Stored>,
}

impl Outcome {
    fn pending(receipt: Value) -> Self {
        Self {
            receipt,
            events: Vec::new(),
        }
    }

    fn is_pending(&self) -> bool {
        self.receipt["status"] == PENDING
    }

    fn read(row: &Row) -> Option<(Self, Head)> {
        let head = Head::read(row)?;
        let (key, revision) = (row.get("key")?.as_str()?, row.get("revision")?.as_i64()?);
        let receipt = configuration::receipt(key, row.get("proven")?, revision, head)?;
        let events = match receipt["status"] == "applied" {
            true => row.get("committed_events")?.as_array()?.as_slice(),
            false => &[],
        };
        let events = events.iter().map(committed).collect::<Option<_>>()?;
        Some((Self { receipt, events }, head))
    }
}

fn committed(event: &Value) -> Option<Stored> {
    let text = |name: &str| event[name].as_str().map(str::to_owned);
    Some(Stored {
        id: text("eventId")?,
        version: event["streamVersion"].as_i64()?,
        position: event["globalPosition"].as_str()?.parse().ok()?,
        kind: text("eventType")?,
        payload: event["payload"].clone(),
        metadata: event["metadata"].clone(),
        performed_by_user_id: text("performedByUserId")?,
        for_account_id: text("forAccountId")?,
    })
}

/// `readCanonicalCreation` of a policy's or a halt's key.
struct Headed;

impl Creation for Headed {
    async fn read(&self, session: &mut Session, key: &str) -> Result<Option<Created>, Failure> {
        let rows = session.query(HEADED, &[(&key, Type::TEXT)]).await?;
        let partial = "partial Pricing configuration source history";
        created(rows.first().map(|row| (row, 0)), CONFIGURATION, partial)
    }
}

/// The same of an account's.
struct Standing {
    incarnation: String,
}

impl Creation for Standing {
    async fn read(&self, session: &mut Session, key: &str) -> Result<Option<Created>, Failure> {
        let of: [Param<'_>; 2] = [(&key, Type::TEXT), (&self.incarnation, Type::TEXT)];
        let rows = session.query(STANDS, &of).await?;
        let own = match rows.first() {
            Some(row) if chase_sets_event_store::column(row, 0)? => Some((row, 1)),
            _ => None,
        };
        created(
            own,
            &self.incarnation,
            "partial Pricing standing source history",
        )
    }
}

/// A key that was there before its journal, unless something of its journal has to be missing.
fn created(
    found: Option<(&chase_sets_event_store::Row, usize)>,
    incarnation: &str,
    partial: &'static str,
) -> Result<Option<Created>, Failure> {
    let Some((row, at)) = found else {
        return Ok(None);
    };
    if chase_sets_event_store::column(row, at)? {
        return Err(Failure::Epoch(partial.into()));
    }
    Ok(Some(Created {
        source_incarnation: incarnation.to_owned(),
        key_creation_epoch: 0,
    }))
}

async fn lock(session: &mut Session, key: &str) -> Result<(), Stop> {
    session.query(LOCK, &[(&key, Type::TEXT)]).await?;
    Ok(())
}

/// The revisions of a key. None where nothing was ever asked of it.
async fn head(session: &mut Session, key: &str) -> Result<Option<Head>, Stop> {
    let sql = format!(
        "SELECT {HEAD} FROM pricing_repricing_configuration_heads AS head WHERE head.key = $1"
    );
    let rows = session.query(&sql, &[(&key, Type::TEXT)]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let row = node_row(row).map_err(|_| Stop::Failed(rows::unread()))?;
    Head::read(&row).map(Some).ok_or_else(unread)
}

fn small(number: impl TryInto<i32>) -> Result<i32, Stop> {
    let number = number.try_into();
    number.map_err(|_| Stop::Failed(Failed("a revision or an epoch is past its column".into())))
}

fn unread() -> Stop {
    Stop::Failed(configuration::unread())
}

/// What a seller asks.
pub struct Asked<'a> {
    /// `repricingPolicyConfigurationKey` and its like.
    pub key: String,
    /// `Idempotency-Key`
    pub name: Option<&'a str>,
    /// What is asked, whenever it is.
    pub fingerprint: String,
    /// Whether it waits as long as the account's prices are halted.
    pub is_held_by_halt: bool,
}

pub struct Writer<'a> {
    pub db: &'a Pool,
    pub marketplace: &'a Pool,
    pub maker: &'a Maker,
}

impl Writer<'_> {
    /// Records what is asked and brings it in force, or goes on with what was recorded under the same name.
    /// None where there is nothing to change.
    pub async fn request(
        &self,
        asked: &Asked<'_>,
        prepare: &impl Prepare,
    ) -> Result<Option<Value>, Stop> {
        self.clear(asked).await?;
        self.make(asked, prepare).await
    }

    /// `clearUnstorable`: takes away the requests of the account that wait and that no event holds. As long
    /// as one waits, no price of the account is decided.
    async fn clear(&self, asked: &Asked<'_>) -> Result<(), Stop> {
        let account = self.maker.account();
        let mut keys: Vec<String> = Vec::new();
        loop {
            let after = keys.last().map_or("", String::as_str);
            let of = [Bind::Text(account), Bind::Text(after)];
            let page = rows::all(self.db, WAITING, &of).await?;
            for row in &page {
                keys.push(crate::text(row, "key")?.to_owned());
            }
            if page.len() < 100 {
                break;
            }
        }
        // A halt holds nothing a seller wrote.
        let halt = halt_key(account);
        for key in keys.iter().filter(|key| **key != halt) {
            if let Err(stop) = self.clear_one(key, asked).await {
                tracing::warn!(
                    r#type = "pricing.repricing-configuration.clear-failed",
                    reason = %stop.reason(),
                    "Whether a repricing change waits for good is not known."
                );
            }
        }
        Ok(())
    }

    async fn clear_one(&self, key: &str, asked: &Asked<'_>) -> Result<(), Stop> {
        let mut session = owner::transaction::begin(self.db).await?;
        let waiting = Waiting::read(&mut session, key).await;
        let Some(waiting) = owner::transaction::finish(session, waiting).await? else {
            return Ok(());
        };
        // Another change of the same takes its place by itself.
        if key == asked.key && asked.name != Some(waiting.name.as_str()) {
            return Ok(());
        }
        if waiting.fingerprint != CLEARS {
            let mut session = self.db.session().await?;
            if refusal(&mut session, &waiting.prepared).await?.is_none() {
                return Ok(());
            }
        }
        let clearing = Asked {
            key: key.to_owned(),
            name: None,
            fingerprint: CLEARS.into(),
            is_held_by_halt: false,
        };
        if key.starts_with(ACTIVATION) {
            let change = self.change(&clearing, &waiting.name).await?;
            change.forget().await
        } else {
            self.make(&clearing, &waiting).await.map(drop)
        }
    }

    async fn make(&self, asked: &Asked<'_>, prepare: &impl Prepare) -> Result<Option<Value>, Stop> {
        let given;
        let name = match asked.name {
            Some(name) => name,
            None => {
                given = uuid();
                &given
            }
        };
        if !(1..=200).contains(&js::length(name)) {
            return Err(Stop::Overtaken);
        }
        self.change(asked, name).await?.make(prepare).await
    }

    async fn change<'a>(&'a self, asked: &'a Asked<'a>, name: &'a str) -> Result<Change<'a>, Stop> {
        let own = owner::identity(self.db, NAME).await?;
        Ok(Change {
            writer: self,
            asked,
            name,
            standing: format!("repricing-account/{}", self.maker.account()),
            predicate: [predicate("repricing-account", &[self.maker.account()])],
            incarnation: own.incarnation,
            configuration: Epochs::new(self.db.clone(), CONFIGURATION, Vec::new(), Headed)?,
        })
    }
}

/// One request.
struct Change<'a> {
    writer: &'a Writer<'a>,
    asked: &'a Asked<'a>,
    name: &'a str,
    /// Under what everybody who decides on a price of the account is told that it changes.
    standing: String,
    predicate: [String; 1],
    incarnation: String,
    configuration: Epochs<Headed>,
}

impl Change<'_> {
    async fn make(&self, prepare: &impl Prepare) -> Result<Option<Value>, Stop> {
        let mut writes = self.writes();
        let recorded = loop {
            let mut write = writes.begin().await?;
            let done = self.record(&mut write, prepare).await;
            if let Finished::Done(recorded) = writes.finish(write, done).await? {
                break recorded;
            }
        };
        let Some(recorded) = recorded else {
            return Ok(None);
        };
        self.writer.maker.committed(&recorded.events);
        if !recorded.is_pending() {
            return Ok(Some(recorded.receipt));
        }
        let outcome = match self.drive().await {
            Ok(false) => return Ok(Some(recorded.receipt)),
            Ok(true) => match self.install().await {
                Ok(outcome) => outcome,
                Err(stop) => self.recover(stop, false, recorded).await?,
            },
            Err(failure) => {
                let may_have_ended = failure == Failure::NotClosing;
                self.recover(failure.into(), may_have_ended, recorded)
                    .await?
            }
        };
        self.writer.maker.committed(&outcome.events);
        Ok(Some(outcome.receipt))
    }

    fn writes(&self) -> OwnerWrite<'_> {
        OwnerWrite::new(self.writer.db, Some(self.writer.marketplace))
    }

    fn account(&self) -> &str {
        self.writer.maker.account()
    }

    fn standing(&self, routes: Vec<Route>) -> Result<Epochs<Standing>, Failure> {
        let incarnation = self.incarnation.clone();
        let creation = Standing {
            incarnation: incarnation.clone(),
        };
        Epochs::new(self.writer.db.clone(), incarnation, routes, creation)
    }

    /// `lockRepricingStanding`
    async fn stand(&self, session: &mut Session) -> Result<(), Stop> {
        owner::lock(session, &self.standing).await?;
        let of: [Param<'_>; 2] = [
            (&self.standing, Type::TEXT),
            (&self.incarnation, Type::TEXT),
        ];
        session.execute(STAND, &of).await?;
        let rows = session.query(STANDS, &of).await?;
        let row = rows.first().ok_or(DbError::Column)?;
        if chase_sets_event_store::column(row, 0)? {
            Ok(())
        } else {
            Err(Failure::Epoch("foreign Pricing standing".into()).into())
        }
    }

    /// A request by its name, of the account or of the key.
    async fn found(
        &self,
        session: &mut Session,
        whose: &str,
        of: &str,
    ) -> Result<Option<Row>, Stop> {
        let of: [Param<'_>; 2] = [(&of, Type::TEXT), (&self.name, Type::TEXT)];
        let rows = session.query(&asked_by(whose), &of).await?;
        let row = rows.first().map(node_row).transpose();
        row.map_err(|_| Stop::Failed(rows::unread()))
    }

    /// Says what is asked, and that what is in force is closing.
    async fn record(
        &self,
        write: &mut Write,
        prepare: &impl Prepare,
    ) -> Result<Option<Outcome>, Stop> {
        let (account, key) = (self.account(), &self.asked.key);
        let session = &mut write.session;
        lock(session, &format!("{account}:request:{}", self.name)).await?;
        lock(session, key).await?;
        let recorded = self.found(session, "request.seller_account_id", account);
        if let Some(row) = recorded.await? {
            if row["key"] != **key || row["fingerprint"] != *self.asked.fingerprint {
                return Err(Stop::Overtaken);
            }
            let (outcome, _) = Outcome::read(&row).ok_or_else(unread)?;
            return Ok(Some(outcome));
        }
        let before = head(session, key).await?;
        let Some(prepared) = prepare.prepare(session, before).await? else {
            return Ok(None);
        };
        // Once it is recorded, everything of the account waits for it.
        let text = prepared.text(self.writer.maker);
        if let Some(why) = refusal(session, &text).await? {
            return Err(Stop::Unstorable(why));
        }
        write.enroll(&self.predicate).await?;
        let session = &mut write.session;
        self.stand(session).await?;
        let standing = self.standing(Vec::new())?;
        standing.begin_closure(session, &self.standing).await?;

        let version = small(prepared.version.unwrap_or(0))?;
        let of: [Param<'_>; 3] = [
            (key, Type::TEXT),
            (&account, Type::TEXT),
            (&version, Type::INT4),
        ];
        session.execute(ADD_HEAD, &of).await?;
        let of: [Param<'_>; 1] = [(key, Type::TEXT)];
        let sql = configuration::statuses("head.key = $1");
        let rows = session.query(&sql, &of).await?;
        let row = rows.first().ok_or(DbError::Column)?;
        let row = node_row(row).map_err(|_| Stop::Failed(rows::unread()))?;
        let head = Head::read(&row).ok_or_else(unread)?;
        if head.requested > head.created && configuration::status(&row).is_none() {
            return Err(unread());
        }
        let revision = small(head.requested + 1)?;
        self.configuration.begin_closure(session, key).await?;

        let receipt =
            json!({ "requestKey": self.name, "requestedRevision": revision, "status": PENDING });
        let hash: String = Sha256::digest(&text)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let of: [Param<'_>; 2] = [(key, Type::TEXT), (&revision, Type::INT4)];
        session.execute(SUPERSEDE, &of).await?;
        let own: [Param<'_>; 8] = [
            (key, Type::TEXT),
            (&revision, Type::INT4),
            (&self.name, Type::TEXT),
            (&self.asked.fingerprint, Type::TEXT),
            (&text, Type::TEXT),
            (&hash, Type::TEXT),
            (&js::stringify(&receipt), Type::TEXT),
            (&account, Type::TEXT),
        ];
        session.execute(ADD_REQUEST, &own).await?;
        session.execute(MOVE_REQUESTED, &of).await?;
        Ok(Some(Outcome::pending(receipt)))
    }

    /// Has everybody who decides on prices of the account answer. False while one has not.
    async fn drive(&self) -> Result<bool, Failure> {
        let own = self.configuration.drive_closure(&self.asked.key).await?;
        if !own.pending.is_empty() {
            return Ok(false);
        }
        self.is_known().await
    }

    /// Whether everybody who decides on prices of the account knows that it closes.
    async fn is_known(&self) -> Result<bool, Failure> {
        // One that cannot be asked who it is does not answer either.
        let marketplace = self.writer.marketplace;
        let consumer = owner::identity(marketplace, MARKETPLACE).await;
        let route = consumer.map(|consumer: Consumer| Route {
            consumer,
            pool: marketplace.clone(),
        });
        let standing = self.standing(route.into_iter().collect())?;
        let all = standing.drive_closure(&self.standing).await?;
        Ok(all.pending.is_empty())
    }

    async fn install(&self) -> Result<Outcome, Stop> {
        let mut writes = self.writes();
        loop {
            let mut write = writes.begin().await?;
            let done = self.append(&mut write).await;
            if let Finished::Done(outcome) = writes.finish(write, done).await? {
                return Ok(outcome);
            }
        }
    }

    /// Brings what was recorded in force, unless somebody else has or something newer was asked for.
    async fn append(&self, write: &mut Write) -> Result<Outcome, Stop> {
        let (account, key) = (self.account(), &self.asked.key);
        let session = &mut write.session;
        lock(session, key).await?;
        let row = self.found(session, "request.key", key).await?;
        let row = row.ok_or_else(unread)?;
        let (current, head) = Outcome::read(&row).ok_or_else(unread)?;
        if !current.is_pending() {
            return Ok(current);
        }
        let kept = row["prepared"].as_str();
        let kept = kept.and_then(|text| Kept::read(key, text));
        let kept = kept
            .filter(|_| current.receipt["requestedRevision"] == head.requested)
            .ok_or_else(unread)?;
        if self.asked.is_held_by_halt {
            lock(session, &halt_key(account)).await?;
            let halt = history::halt(session, account).await?;
            if halt.state.get("engaged") == Some(&Value::Bool(true)) {
                return Ok(current);
            }
        }
        write.enroll(&self.predicate).await?;
        let session = &mut write.session;
        self.stand(session).await?;
        self.configuration.install_closure(session, key).await?;
        let next = Append {
            stream: &kept.stream,
            expected: kept.expected,
            context: &kept.context,
            events: &kept.events,
        };
        let events = append(session, next).await?;

        let revision = small(head.requested)?;
        let receipt = json!({
            "requestKey": self.name,
            "requestedRevision": revision,
            "status": "applied",
            "installedRevision": revision,
            "state": kept.state,
        });
        let ids: Vec<&str> = events.iter().map(|event| event.id.as_str()).collect();
        let of: [Param<'_>; 4] = [
            (key, Type::TEXT),
            (&self.name, Type::TEXT),
            (&js::stringify(&receipt), Type::TEXT),
            (&ids, Type::TEXT_ARRAY),
        ];
        session.execute(INSTALL, &of).await?;
        let of: [Param<'_>; 2] = [(key, Type::TEXT), (&revision, Type::INT4)];
        session.execute(MOVE_INSTALLED, &of).await?;
        self.reopen(session).await?;
        Ok(Outcome { receipt, events })
    }

    /// `forgetActivation`: a policy that was never made is asked for no more. Its dry run stays used.
    async fn forget(&self) -> Result<(), Stop> {
        if !self.is_known().await? {
            return Ok(());
        }
        let mut writes = self.writes();
        loop {
            let mut write = writes.begin().await?;
            let done = self.remove(&mut write).await;
            if let Finished::Done(()) = writes.finish(write, done).await? {
                return Ok(());
            }
        }
    }

    async fn remove(&self, write: &mut Write) -> Result<(), Stop> {
        let key = &self.asked.key;
        if !Waiting::is(&mut write.session, key, self.name).await? {
            return Ok(());
        }
        write.enroll(&self.predicate).await?;
        let session = &mut write.session;
        self.stand(session).await?;
        for sql in [FORGET_REQUESTS, FORGET_HEAD] {
            session.execute(sql, &[(key, Type::TEXT)]).await?;
        }
        self.reopen(session).await
    }

    /// Prices may be decided on again once nothing of the account waits.
    async fn reopen(&self, session: &mut Session) -> Result<(), Stop> {
        let rows = session
            .query(WAITS, &[(&self.account(), Type::TEXT)])
            .await?;
        let row = rows.first().ok_or(DbError::Column)?;
        if chase_sets_event_store::column(row, 0)? {
            return Ok(());
        }
        let standing = self.standing(Vec::new())?;
        let opened = standing.install_closure(session, &self.standing).await?;
        if opened.status != Status::Open {
            return Err(Failure::Epoch("Pricing standing did not reopen".into()).into());
        }
        let epoch = small(opened.epoch)?;
        let of: [Param<'_>; 2] = [(&self.standing, Type::TEXT), (&epoch, Type::INT4)];
        session.execute(REOPEN, &of).await?;
        Ok(())
    }

    /// `recoverPending`: what became of a request when a step of it failed, which may have been done.
    async fn recover(
        &self,
        stop: Stop,
        may_have_ended: bool,
        recorded: Outcome,
    ) -> Result<Outcome, Stop> {
        let is_retryable = stop.is_retryable();
        if !is_retryable && !may_have_ended {
            return Err(stop);
        }
        let outcome = match self.look().await {
            Ok(outcome) => outcome,
            Err(again) if again.is_retryable() => recorded,
            Err(again) => return Err(again),
        };
        if outcome.is_pending() && !is_retryable {
            return Err(stop);
        }
        Ok(outcome)
    }

    async fn look(&self) -> Result<Outcome, Stop> {
        let key = &self.asked.key;
        let mut session = owner::transaction::begin(self.writer.db).await?;
        let looked: Result<Outcome, Stop> = async {
            lock(&mut session, key).await?;
            let row = self.found(&mut session, "request.key", key).await?;
            let read = row.as_ref().and_then(Outcome::read);
            read.map(|(outcome, _)| outcome).ok_or_else(unread)
        }
        .await;
        owner::transaction::finish(session, looked).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Caller, Commits};

    const AT: &str = "2026-12-01T10:00:00.000Z";

    fn maker(trace: Option<Trace>) -> Maker {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        Maker::new(&caller, trace, Commits::default())
    }

    fn engaged(version: Option<i64>) -> Prepared {
        Prepared {
            stream: "pricing.repricing-halt-acc_1".into(),
            version,
            events: vec![NewEvent {
                kind: "pricing.repricing-halt.engaged",
                payload: json!({ "changedAt": AT }),
                metadata: Value::Null,
            }],
            state: json!({ "engaged": true, "engagedAt": AT, "releasedAt": null }),
            context: None,
        }
    }

    #[test]
    fn what_is_kept_is_what_was_prepared() {
        let text = engaged(Some(3)).text(&maker(None));
        let told = concat!(
            r#"{"append":{"streamId":"pricing.repricing-halt-acc_1","context":{"tenantId":"tnt_1","#,
            r#""audit":{"performedByUserId":"usr_1","forAccountId":"acc_1"},"trace":{}},"expectedVersion":3,"#,
            r#""wakeSourceContextName":"pricing","events":[{"eventType":"pricing.repricing-halt.engaged","#,
            r#""payload":{"changedAt":"2026-12-01T10:00:00.000Z"}}]},"#,
            r#""state":{"engaged":true,"engagedAt":"2026-12-01T10:00:00.000Z","releasedAt":null}}"#,
        );
        assert_eq!(text, told);
        let kept = Kept::read(&halt_key("acc_1"), &text).unwrap();
        assert_eq!((kept.events, kept.state), {
            let own = engaged(None);
            (own.events, own.state)
        });
        assert_eq!(kept.expected, Expected::Version(3));
        assert_eq!(kept.context.trace, None);

        let trace = Trace {
            trace_id: "1".into(),
            span_id: Some("2".into()),
            ..Trace::default()
        };
        let text = engaged(None).text(&maker(Some(trace.clone())));
        let kept = Kept::read(&halt_key("acc_1"), &text).unwrap();
        assert_eq!(kept.expected, Expected::Version(0));
        assert_eq!(kept.context.trace, Some(trace));
        // The state of a halt is none of a policy, and an event nobody knows is not appended.
        assert!(Kept::read("pricing.repricing-policy:acc_1:rpp_1", &text).is_none());
        let unknown = text.replace("halt.engaged", "halt.paused");
        assert!(Kept::read(&halt_key("acc_1"), &unknown).is_none());
    }

    #[test]
    fn what_no_event_holds_is_not_recorded() {
        let long = |length: usize| {
            let mut prepared = engaged(None);
            prepared.events[0].payload = json!({ "name": "a".repeat(length) });
            is_too_large(&legible(&prepared.text(&maker(None))).unwrap())
        };
        assert!(!long(PAYLOAD_LIMIT - 11));
        assert!(long(PAYLOAD_LIMIT - 10));
        assert!(!is_too_large(&json!({ "append": { "events": [] } })));
    }

    #[test]
    fn half_a_pair_is_legible() {
        for (text, told) in [
            (r#"["a\ud83db"]"#, "a\u{fffd}b"),
            (r#"["\udc09\uD83D"]"#, "\u{fffd}\u{fffd}"),
            (r#"["\ud83d\ud83d\udc09"]"#, "\u{fffd}\u{1f409}"),
            (
                r#"["\\ud83d \"\ud83d\" \u0000é"]"#,
                "\\ud83d \"\u{fffd}\" \0é",
            ),
        ] {
            assert_eq!(legible(text), Some(json!([told])), "{text}");
        }
        for text in ["", "{", r#"["\ud8"]"#, r#"["\"#, "é"] {
            assert_eq!(legible(text), None, "{text}");
        }
    }

    #[test]
    fn a_stop_is_told_as_the_typescript_tells_it() {
        let told = |stop: Stop| {
            let answer = stop.answer().unwrap();
            (answer.status.as_u16(), answer.body.to_string())
        };
        let code = r#"{"error":{"code":"concurrency_conflict"}}"#;
        assert_eq!(told(Stop::Overtaken), (409, code.into()));
        let unstorable = concat!(
            r#"{"error":{"code":"validation_failed","message":"Invalid policy command.","details":["#,
            r#"{"message":"This change has a character that can't be saved. Check its texts and ids."}]}}"#,
        );
        assert_eq!(told(Stop::Unstorable(UNREADABLE)), (400, unstorable.into()));
        let conflict = r#"{"error":{"code":"conflict","message":"Expected stream version does not match current version."}}"#;
        assert_eq!(told(StoreError::Conflict.into()), (409, conflict.into()));
        let late = Stop::from(DbError::Refused("57014".into()));
        assert!(late.is_retryable());
        assert_eq!(told(late).0, 409);
        let lost = Stop::from(DbError::Lost);
        assert!(lost.is_retryable());
        assert!(lost.answer().is_err());
        assert!(!Stop::from(StoreError::Conflict).is_retryable());
        assert!(!Stop::from(DbError::Refused("23505".into())).is_retryable());
    }
}
