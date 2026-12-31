//! What a seller says of their own costs instead of what is known of them: the changes of
//! `economics/api/route.ts`, with `override-runtime.ts` and `domain/overrides.ts`.
//!
//! One stream holds what a seller has said in one currency of one place they sell at. A change names the
//! version it was made for, so a repeated one is refused rather than made twice.

use crate::{Row, maker::Maker, refused};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, instant};
use chase_sets_event_store::{DbError, NewEvent, Pool, StoreError, read_stream};
use chase_sets_pricing_economics_override_runner::{CLEARED, FACT_NAMES, SET, plan};
use chase_sets_pricing_economics_resolver::instant_ms;
use chase_sets_pricing_repricing_round_planner::sha256;
use chase_sets_projection_runner::{Fact, js};
use http::StatusCode;
use serde_json::{Value, json};

/// `Number.MAX_SAFE_INTEGER`
const MOST: f64 = 9_007_199_254_740_991.0;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Change {
    Set,
    Clear,
    ClearAll,
}

impl Change {
    /// What a request has to say, and nothing else.
    fn fields(self) -> &'static [&'static str] {
        match self {
            Self::Set => &[
                "currency",
                "expectedVersion",
                "factName",
                "scope",
                "setAt",
                "value",
            ],
            Self::Clear => &[
                "clearedAt",
                "currency",
                "expectedVersion",
                "factName",
                "scope",
            ],
            Self::ClearAll => &["clearedAt", "currency", "expectedVersion", "scope"],
        }
    }
}

/// One of the three changes, as it is asked for.
struct Asked<'a> {
    scope: String,
    currency: &'a str,
    version: i64,
    /// One cost, or all of them.
    facts: &'static [&'static str],
    /// None for a cost that is no longer said.
    value: Option<&'a Value>,
    at: &'a str,
    ms: i64,
}

impl<'a> Asked<'a> {
    fn read(change: Change, body: &'a Value) -> Option<Self> {
        static FACTS: [&str; 12] = FACT_NAMES;
        let body = closed(body, change.fields())?;
        let text = |name: &str| body.get(name).and_then(Value::as_str);
        let version = body["expectedVersion"].as_f64()?;
        let is_version = version.fract() == 0.0 && (0.0..=MOST).contains(&version);
        let currency = text("currency")?;
        let is_currency = currency.len() == 3 && currency.bytes().all(|it| it.is_ascii_lowercase());
        let facts = if change == Change::ClearAll {
            &FACTS[..]
        } else {
            let named = text("factName")?;
            let at = FACTS.iter().position(|name| *name == named)?;
            &FACTS[at..=at]
        };
        let is_set = change == Change::Set;
        let at = text(if is_set { "setAt" } else { "clearedAt" })?;
        let ms = instant_ms(at).filter(|_| instant::is_iso(at))?;
        let asked = Self {
            scope: Scope::read(&body["scope"])?.key(),
            currency,
            version: version as i64,
            facts,
            value: is_set.then(|| &body["value"]),
            at,
            ms,
        };
        (is_version && is_currency).then_some(asked)
    }

    fn events(&self, account: &str) -> Vec<NewEvent> {
        let event = |name: &&str| NewEvent {
            kind: if self.value.is_some() { SET } else { CLEARED },
            payload: json!({
                "accountId": account,
                "scopeKey": self.scope,
                "currency": self.currency,
                "factName": name,
                "value": self.value,
                "occurredAt": self.at,
            }),
            metadata: Value::Null,
        };
        self.facts.iter().map(event).collect()
    }

    /// `economicsOverrideStreamId`
    fn stream(&self, account: &str) -> String {
        let key =
            json!({ "accountId": account, "scopeKey": self.scope, "currency": self.currency });
        format!("pricing.economics-overrides-{}", sha256(&key))
    }
}

/// `requireClosedRecord`
pub fn closed<'a>(value: &'a Value, fields: &[&str]) -> Option<&'a Row> {
    let record = value.as_object()?;
    let has_all = fields.iter().all(|name| record.contains_key(*name));
    (has_all && record.len() == fields.len()).then_some(record)
}

/// Where a seller sells: an `EconomicsScope`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Scope<'a> {
    Marketplace,
    /// The connection of the channel.
    Channel(&'a str),
}

impl<'a> Scope<'a> {
    /// `parseEconomicsScope`
    pub fn read(value: &'a Value) -> Option<Self> {
        let kind = value.get("kind")?.as_str()?;
        if kind == "native-marketplace" {
            return closed(value, &["kind"]).map(|_| Self::Marketplace);
        }
        let connection = closed(value, &["connectionId", "kind"])?["connectionId"].as_str()?;
        let is_one = kind == "channel-connection"
            && !connection.is_empty()
            && js::trim(connection) == connection;
        is_one.then_some(Self::Channel(connection))
    }

    /// `economicsScopeKey`
    fn key(self) -> String {
        match self {
            Self::Marketplace => "native-marketplace".to_owned(),
            Self::Channel(connection) => format!("channel-connection:{connection}"),
        }
    }
}

/// What the stream of a seller's own costs comes to: `evolveEconomicsOverrides`.
#[derive(Default)]
struct Overrides {
    version: i64,
    /// When the last event says it happened, in milliseconds.
    changed_at: Option<i64>,
    entries: Row,
}

impl Overrides {
    /// Takes the next event, unless it says something that no such event may.
    fn follow(&mut self, asked: &Asked<'_>, account: &str, kind: &str, data: &Value) -> Option<()> {
        let event = Fact {
            id: String::new(),
            stream: String::new(),
            version: self.version + 1,
            position: 1,
            kind: kind.to_owned(),
            payload: data.clone(),
            recorded_at: String::new(),
            occurred_at: String::new(),
            trace_id: None,
        };
        // Its checks are the aggregate's too, and it has the value as the aggregate keeps it.
        let read = plan(&event).ok()??;
        let is_of_stream = data["accountId"] == account
            && data["scopeKey"] == asked.scope.as_str()
            && data["currency"] == asked.currency;
        if !is_of_stream {
            return None;
        }
        let value: Value = match read.values.get(5)? {
            Some(value) => serde_json::from_str(value).ok()?,
            None => Value::Null,
        };
        let (name, at) = (data["factName"].as_str()?, data["occurredAt"].as_str()?);
        self.version += 1;
        self.changed_at = Some(instant_ms(at)?);
        let is_set = kind == SET;
        let entry = json!({
            "kind": if is_set { "active" } else { "cleared" },
            "factName": name,
            "value": value,
            "revision": self.version,
            "setAt": is_set.then_some(at),
            "clearedAt": (!is_set).then_some(at),
        });
        self.entries.insert(name.to_owned(), entry);
        Some(())
    }
}

fn invalid() -> Answer {
    refused(
        StatusCode::BAD_REQUEST,
        "invalid-economics-override-request",
    )
}

/// The change was made for another version than the stream has.
fn overtaken() -> Answer {
    refused(StatusCode::CONFLICT, "economics-override-version-conflict")
}

enum Stop {
    Overtaken,
    Failed(Failed),
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            error => Self::Failed(error.into()),
        }
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

/// `POST /account/economics/overrides/set`, `clear` and `clear-all`
pub async fn make(db: &Pool, maker: &Maker, change: Change, body: Body) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let Some(asked) = Asked::read(change, &body) else {
        return Ok(invalid());
    };
    match write(db, maker, &asked).await {
        Ok(answer) => Ok(answer),
        Err(Stop::Overtaken) => Ok(overtaken()),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

async fn write(db: &Pool, maker: &Maker, asked: &Asked<'_>) -> Result<Answer, Stop> {
    let failed = |why: &str| Stop::Failed(Failed(why.into()));
    let account = maker.account();
    let stream = asked.stream(account);
    let mut session = db.session().await?;
    let mut own = Overrides::default();
    for event in read_stream(&mut session, &stream, usize::MAX).await? {
        let read = own.follow(asked, account, &event.kind, &event.payload);
        read.ok_or_else(|| failed("a seller's own costs could not be read"))?;
    }
    if own.version != asked.version {
        return Err(Stop::Overtaken);
    }
    if own.changed_at.is_some_and(|last| asked.ms < last) {
        return Err(failed("a cost would be said before the last one was"));
    }
    let events = asked.events(account);
    for event in &events {
        let read = own.follow(asked, account, event.kind, &event.payload);
        if read.is_none() {
            return Ok(invalid());
        }
    }
    let append = maker.append(&mut session, &stream, asked.version, &events);
    append.await?;
    let told = json!({ "version": own.version, "entries": own.entries });
    Ok(Answer::ok(told))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-01T10:00:00Z";

    fn set(value: Value) -> Value {
        json!({
            "currency": "usd",
            "expectedVersion": 0,
            "factName": "turnaroundDays",
            "scope": { "kind": "native-marketplace" },
            "setAt": AT,
            "value": value,
        })
    }

    fn with(mut body: Value, name: &str, value: Value) -> Value {
        body[name] = value;
        body
    }

    #[test]
    fn a_request_says_all_of_it_and_nothing_else() {
        let is_read = |change, body: &Value| Asked::read(change, body).is_some();
        assert!(is_read(Change::Set, &set(json!(5))));
        // Whether a value is one of its cost is looked at after the version.
        assert!(is_read(Change::Set, &set(json!("x"))));
        for body in [json!(null), json!([]), json!({})] {
            assert!(!is_read(Change::Set, &body), "{body}");
        }
        let extra = json!({ "kind": "native-marketplace", "connectionId": "chn_1" });
        let untrimmed = json!({ "kind": "channel-connection", "connectionId": " chn_1" });
        for (name, value) in [
            ("accountId", json!("acc_1")),
            ("currency", json!("USD")),
            ("currency", json!("us")),
            ("expectedVersion", json!(-1)),
            ("expectedVersion", json!(0.5)),
            ("expectedVersion", json!("0")),
            ("expectedVersion", json!(9_007_199_254_740_992_u64)),
            ("factName", json!("price")),
            ("setAt", json!("2026-12-01")),
            ("setAt", json!("2026-02-30T10:00:00Z")),
            ("setAt", json!("2026-12-01T10:00:00+16:00")),
            ("scope", json!("native-marketplace")),
            ("scope", json!({ "kind": "channel-connection" })),
            ("scope", extra),
            ("scope", untrimmed),
        ] {
            let body = with(set(json!(5)), name, value);
            assert!(!is_read(Change::Set, &body), "{body}");
        }
        let clear = json!({
            "clearedAt": AT,
            "currency": "usd",
            "expectedVersion": 3.0,
            "scope": { "kind": "channel-connection", "connectionId": "chn_1" },
        });
        let all = Asked::read(Change::ClearAll, &clear).unwrap();
        let told = (all.scope.as_str(), all.version, all.events("acc_1").len());
        assert_eq!(told, ("channel-connection:chn_1", 3, FACT_NAMES.len()));
        assert!(!is_read(Change::Clear, &clear));
        let one = with(clear, "factName", json!("turnaroundDays"));
        assert!(is_read(Change::Clear, &one));
        assert!(!is_read(Change::ClearAll, &one));
    }

    /// The hash is `canonicalSha256`'s of the same key.
    #[test]
    fn a_stream_is_of_one_account_scope_and_currency() {
        let body = set(json!(5));
        let told = Asked::read(Change::Set, &body).unwrap().stream("acc_1");
        let hash = "c1568da081a62f93b0d10f790a7804fafb0df551f9d1077d2bef0f1dd8ebcdb3";
        assert_eq!(told, format!("pricing.economics-overrides-{hash}"));
    }

    #[test]
    fn what_is_said_of_a_cost_follows_what_was_said_before() {
        let mut own = Overrides::default();
        let mut follow = |change, body: &Value| {
            let asked = Asked::read(change, body).unwrap();
            for event in asked.events("acc_1") {
                own.follow(&asked, "acc_1", event.kind, &event.payload)?;
            }
            Some((own.version, own.entries["turnaroundDays"].to_string()))
        };
        let told = follow(Change::Set, &set(json!(5.0)));
        let entry = r#"{"kind":"active","factName":"turnaroundDays","value":5,"revision":1,"setAt":"2026-12-01T10:00:00Z","clearedAt":null}"#;
        assert_eq!(told, Some((1, entry.to_owned())));
        for refused in [json!(-1), json!("5"), json!(null)] {
            assert_eq!(follow(Change::Set, &set(refused)), None);
        }
        let mut clear = set(json!(5));
        let fields = clear.as_object_mut().unwrap();
        fields.remove("value");
        fields.remove("setAt");
        let told = follow(Change::Clear, &with(clear, "clearedAt", json!(AT)));
        let entry = r#"{"kind":"cleared","factName":"turnaroundDays","value":null,"revision":2,"setAt":null,"clearedAt":"2026-12-01T10:00:00Z"}"#;
        assert_eq!(told, Some((2, entry.to_owned())));
    }
}
