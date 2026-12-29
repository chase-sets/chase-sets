//! What the changes share: how one is refused, what holds at the same time, and the document that a
//! stream holds. `policy-runtime.ts` and the `platform-policy` it is made of.

use crate::{body::Window, refused};
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Row, StoreError, Stored, Trace,
    Type, append_all, column, read_stream,
};
use chase_sets_projection_runner::{event_store::PAYLOAD_LIMIT, js};
use serde_json::{Value, json};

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
fn is_of_a_value(error: &StoreError) -> bool {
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
        if let Some(schema) = document.schema {
            payload["contextName"] = crate::NAME.into();
            payload["schemaSummary"] = schema.into();
        }
        payload["status"] = status(*is_active).into();
        payload["value"] = (*value).clone();
        payload["effectiveFrom"] = window.from.as_str().into();
        payload["effectiveUntil"] = window.until.as_deref().into();
        payload["actorUserId"] = js::trim(&self.context.performed_by_user_id).into();
        NewEvent {
            kind: if document.schema.is_some() {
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
    /// What its values look like. Said once, by the event that makes it.
    schema: Option<&'static str>,
}

impl Document {
    pub fn new(id: String, policy: &str, schema: &'static str) -> Self {
        Self {
            id,
            policy: policy.to_owned(),
            schema: Some(schema),
        }
    }

    /// The one a stream holds, to be changed: `evolveCommercialTermsPolicyDocument`. Schedules and
    /// agreements also have the events they had before they were policy documents.
    pub fn stored(history: &[Stored]) -> Result<Self, Stop> {
        let mut held: Option<Self> = None;
        for event in history {
            let text = |name: &str| event.payload[name].as_str().ok_or_else(unknown);
            let (id, policy) = match event.kind.as_str() {
                CREATED => (text("documentId")?, text("policyKey")?.to_owned()),
                "commercial-terms.schedule.created" => {
                    let policy = format!("commercial-terms.schedule.{}", text("accountType")?);
                    (text("scheduleId")?, policy)
                }
                "commercial-terms.agreement.created" => {
                    (text("agreementId")?, agreement_policy(text("accountId")?)?)
                }
                REVISED => continue,
                "commercial-terms.schedule.revised" | "commercial-terms.agreement.revised"
                    if held.is_some() =>
                {
                    continue;
                }
                _ => return Err(unknown().into()),
            };
            held = Some(Self {
                id: id.to_owned(),
                policy,
                schema: None,
            });
        }
        held.ok_or_else(missing)
    }
}

/// What is said of a document that is not there to be changed.
pub fn missing() -> Stop {
    Stop::refused("Policy document must be created before it can be revised.")
}

/// Of a stored event nothing here writes. No value is in it.
pub fn unknown() -> Failed {
    Failed("a stored event is not one of a policy".into())
}

/// `normalizeCommercialAccountId`
pub fn account_id(text: &str) -> Result<&str, Stop> {
    let account = js::trim(text);
    if !account.starts_with("acc_") {
        return Err(Stop::refused("Account ID must start with acc_."));
    }
    Ok(account)
}

/// `commercialTermsAgreementPolicyKey`
pub fn agreement_policy(account: &str) -> Result<String, Stop> {
    let account = account_id(account)?.to_lowercase().replace('_', "-");
    Ok(format!("commercial-terms.agreement.{account}"))
}

/// What `definePolicy` asks of a key.
pub fn checked_policy(key: String) -> Result<String, Stop> {
    let is_part = |part: &str| {
        part.starts_with(|first: char| first.is_ascii_lowercase())
            && part
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    };
    if key.split('.').all(is_part) {
        return Ok(key);
    }
    Err(Stop::Refused(format!(
        "Policy key '{key}' must be dotted lowercase, e.g. '<context-name>.<policy-name>'."
    )))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn event(kind: &str, payload: Value) -> Stored {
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

    fn held(history: &[Stored]) -> Result<(String, String), Stop> {
        Document::stored(history).map(|document| (document.id, document.policy))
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
        let told = held(&[made, changed.clone(), changed.clone()]).unwrap();
        assert_eq!(told, ("pol_1".into(), "a.b".into()));
        for nothing in [&[] as &[Stored], &[changed]] {
            assert_eq!(held(nothing), Err(missing()));
        }
    }

    #[test]
    fn a_document_from_before_is_known_by_what_it_was() {
        let old = |of: &str, what: &str, fields: Value| {
            event(&format!("commercial-terms.{of}.{what}"), fields)
        };
        let schedule = json!({ "scheduleId": "cts_1", "accountType": "business" });
        let agreement = json!({ "agreementId": "cag_1", "accountId": "acc_A_b" });
        for (of, fields, id, policy) in [
            (
                "schedule",
                schedule,
                "cts_1",
                "commercial-terms.schedule.business",
            ),
            (
                "agreement",
                agreement,
                "cag_1",
                "commercial-terms.agreement.acc-a-b",
            ),
        ] {
            let history = [old(of, "created", fields), old(of, "revised", json!({}))];
            assert_eq!(held(&history), Ok((id.into(), policy.into())));
            // Nothing says what this one is of.
            assert_eq!(held(&history[1..]), Err(unknown().into()));
        }
        assert_eq!(held(&[event("a.b", json!({}))]), Err(unknown().into()));
        assert_eq!(held(&[event(CREATED, json!({}))]), Err(unknown().into()));
    }

    #[test]
    fn a_policy_of_an_account_is_named_by_its_id() {
        let key = |account| agreement_policy(account).and_then(checked_policy);
        assert_eq!(
            key(" acc_01HX "),
            Ok("commercial-terms.agreement.acc-01hx".into())
        );
        let wrong = Stop::refused("Account ID must start with acc_.");
        assert_eq!(key("usr_1"), Err(wrong));
        assert_eq!(
            key("acc_1 2"),
            Err(Stop::refused(
                "Policy key 'commercial-terms.agreement.acc-1 2' must be dotted lowercase, e.g. '<context-name>.<policy-name>'."
            ))
        );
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
        let made = Document::new("pol_1".into(), "a.b", "{ }");
        let event = maker.document(&made, &change);
        assert_eq!(event.kind, CREATED);
        assert_eq!(
            js::stringify(&event.payload),
            r#"{"documentId":"pol_1","policyKey":"a.b","contextName":"commercial-terms","schemaSummary":"{ }","status":"inactive","value":{"b":1,"a":2},"effectiveFrom":"2026-01-01","effectiveUntil":null,"actorUserId":"usr_1"}"#
        );
        let changed = maker.document(
            &Document {
                schema: None,
                ..made
            },
            &change,
        );
        assert_eq!(changed.kind, REVISED);
        assert_eq!(
            js::stringify(&changed.payload),
            r#"{"documentId":"pol_1","policyKey":"a.b","status":"inactive","value":{"b":1,"a":2},"effectiveFrom":"2026-01-01","effectiveUntil":null,"actorUserId":"usr_1"}"#
        );
    }
}
