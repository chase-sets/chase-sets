//! How staff make and change a policy document, for the contexts of the platform API's native host that keep
//! such documents. README.md says what a context brings and what it gets. The TypeScript is
//! `platform-policy`: `commands.ts`, `consent-activation-authority.ts`, `domain.ts`, `queries.ts` and
//! `runtime.ts`.

pub mod body;
pub mod consent;
#[cfg(test)]
mod incumbent_tests;
pub mod instant;
pub mod reads;

use body::{Fields, Window, Words};
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Row, StoreError, Stored, Trace,
    Type, append_all, column, create_id, now, read_stream,
};
use chase_sets_projection_runner::{event_store::PAYLOAD_LIMIT, js};
use http::StatusCode;
use serde_json::{Value, json};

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
        for (_, _, event) in events {
            let bytes = js::stringify(&event.payload).len();
            if bytes > PAYLOAD_LIMIT {
                return Err(Stop::Refused(format!(
                    "Event payload is {bytes} bytes, which exceeds the {PAYLOAD_LIMIT} byte limit."
                )));
            }
        }
        let appends: Vec<Append<'_>> = events
            .iter()
            .map(|(stream, version, event)| Append {
                stream,
                expected: Expected::Version(*version as i64),
                context: &self.context,
                events: std::slice::from_ref(event),
            })
            .collect();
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

/// `createPolicyDocument`, and `revisePolicyDocument` of the document that has `id`. The value has to be
/// one of the policy.
pub async fn change(
    db: &Pool,
    policy: Definition,
    id: Option<&str>,
    change: &Change<'_>,
    maker: &Maker,
) -> Result<Answer, Stop> {
    if change.is_active
        && let Some(other) = overlap(db, policy.key, change.window, id).await?
    {
        return Err(Stop::Refused(format!(
            "Active policy document {other} already covers policy '{}' for that effective window.",
            policy.key
        )));
    }
    let made = id.map_or_else(|| create_id("pol"), str::to_owned);
    let stream = format!("{SOURCE}.document-{made}");
    let (document, version) = match id {
        None => {
            let Definition {
                context,
                key,
                schema,
                ..
            } = policy;
            (Document::new(made.clone(), key, context, schema), 0)
        }
        Some(_) => {
            let history = history(db, &stream).await?;
            let document = Document::stored(&history)?;
            of_policy(&document, policy)?;
            (document, history.len())
        }
    };
    let event = maker.document(&document, change);
    maker
        .append(db, policy.source, &[(&stream, version, event)])
        .await?;
    let status = if id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(Answer::new(
        status,
        json!({ "id": made, "version": version + 1 }),
    ))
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
