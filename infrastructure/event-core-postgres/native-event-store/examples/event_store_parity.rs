//! Makes the appends its input names, or the reads, for `native-event-store-parity.test.ts`, which has
//! `event-store.ts` make the same ones and compares what either answers and leaves behind.

use chase_sets_event_store::{
    Append, AppendIdentified, Context, Expected, Identified, Limits, NewEvent, Pool, Recorded,
    StoreError, Stored, Trace, append, append_all, append_at, append_identified, read_to_head,
};
use serde_json::{Map, Value, json};
use std::{error::Error, fmt, io, sync::Mutex, time::Duration};
use tracing::{
    Event, Metadata, Subscriber,
    field::{Field, Visit},
    span::{Attributes, Id, Record},
};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    tracing::subscriber::set_global_default(Log)?;
    let input: Value = serde_json::from_reader(io::stdin().lock())?;
    let trace = &input["trace"];
    let context = Context {
        tenant_id: "tnt_parity".into(),
        performed_by_user_id: "usr_parity".into(),
        for_account_id: "acc_parity".into(),
        trace: text(&trace["traceId"]).map(|trace_id| Trace {
            trace_id,
            span_id: text(&trace["spanId"]),
            parent_span_id: text(&trace["parentSpanId"]),
            trace_state: text(&trace["traceState"]),
        }),
    };
    let limits = Limits {
        connections: 1,
        idle: Duration::from_secs(60),
        wait: Duration::from_secs(20),
        idle_transaction: None,
    };
    let mut pool = Pool::new(text(&input["url"]).ok_or("a url")?, limits);
    if let Some(context) = text(&input["wakes"]) {
        pool = pool.waking(context.leak());
    }
    let mut session = pool.session().await?;

    let ending = input["transaction"].as_str();
    if ending.is_some() || input.get("read").is_some() {
        session.begin().await?;
    }
    if let Some(patience) = input["patience"].as_u64() {
        let patience = format!("SET LOCAL lock_timeout = {patience}");
        session.batch(&patience).await?;
    }
    if let Some(read) = input.get("read") {
        let stream = read["stream"].as_str().ok_or("a stream")?;
        let most = read["most"].as_u64().ok_or("a bound")?.try_into()?;
        let answer = match read_to_head(&mut session, stream, most).await {
            Ok(history) => json!({ "history": history.iter().map(recorded).collect::<Vec<_>>() }),
            Err(StoreError::TooLong) => json!({ "error": "too_long" }),
            Err(StoreError::History) => json!({ "error": "invalid_history" }),
            Err(error) => json!({ "error": code(&error) }),
        };
        session.rollback().await?;
        println!(
            "{}",
            json!({ "answers": [answer], "ended": null, "logs": [] })
        );
        return Ok(());
    }
    let asked = input["appends"].as_array().ok_or("appends")?;
    let events: Vec<_> = asked.iter().map(|asked| events(&asked["events"])).collect();
    let mut appends = Vec::new();
    for (asked, events) in asked.iter().zip(&events) {
        let expected = asked["expected"].as_i64();
        appends.push(Append {
            stream: asked["stream"].as_str().ok_or("a stream")?,
            expected: expected.map_or(Expected::Any, Expected::Version),
            context: &context,
            events: events.as_ref().ok_or("events")?,
        });
    }
    let mut answers = Vec::new();
    if input["identified"] == true {
        let events: Vec<_> = asked.iter().map(identified).collect();
        let mut named = Vec::new();
        for (append, events) in appends.iter().zip(&events) {
            named.push(AppendIdentified {
                stream: append.stream,
                expected: append.expected,
                context: append.context,
                events: events.as_ref().ok_or("ids")?,
            });
        }
        let at_once = if input["together"] == true {
            named.len()
        } else {
            1
        };
        for appends in named.chunks(at_once) {
            match append_identified(&mut session, appends).await {
                Ok(given) => answers.extend(given.into_iter().map(Ok)),
                Err(error) => answers.push(Err(error)),
            }
        }
    } else if input["together"] == true {
        match append_all(&mut session, &appends).await {
            Ok(given) => answers.extend(given.into_iter().map(Ok)),
            Err(error) => answers.push(Err(error)),
        }
    } else {
        for (asked, given) in appends.into_iter().zip(asked) {
            answers.push(match given["occurred"].as_str() {
                Some(occurred) => append_at(&mut session, asked, occurred).await,
                None => append(&mut session, asked).await,
            });
            if ending.is_some() && answers.last().is_some_and(Result::is_err) {
                break;
            }
        }
    }
    let has_failed = answers.iter().any(Result::is_err);
    let ended = match ending {
        None => None,
        Some("commit") if !has_failed => {
            session.commit().await?;
            Some("committed")
        }
        Some(_) => {
            session.rollback().await?;
            Some("rolled back")
        }
    };
    let answers: Vec<_> = answers.iter().map(answered).collect();
    let logs = std::mem::take(&mut *LOGS.lock().unwrap());
    println!(
        "{}",
        json!({ "answers": answers, "ended": ended, "logs": logs })
    );
    Ok(())
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn events(value: &Value) -> Option<Vec<NewEvent>> {
    let event = |event: &Value| {
        Some(NewEvent {
            kind: text(&event["kind"])?.leak(),
            payload: event["payload"].clone(),
            metadata: event["metadata"].clone(),
        })
    };
    value.as_array()?.iter().map(event).collect()
}

fn identified(asked: &Value) -> Option<Vec<Identified>> {
    let ids = asked["events"].as_array()?.iter();
    let ids = ids.map(|event| text(&event["id"]));
    let events = events(&asked["events"])?.into_iter();
    ids.zip(events)
        .map(|(id, event)| Some(Identified { id: id?, event }))
        .collect()
}

fn stored(event: &Stored) -> Value {
    json!({
        "id": event.id,
        "version": event.version,
        "position": event.position.to_string(),
        "kind": event.kind,
        "payload": event.payload,
        "metadata": event.metadata,
        "performedByUserId": event.performed_by_user_id,
        "forAccountId": event.for_account_id,
    })
}

/// The spec takes the times of an append away by their form, so these have another.
fn recorded(event: &Recorded) -> Value {
    let mut told = stored(&event.event);
    told["tenantId"] = json!(event.tenant_id);
    told["occurredAt"] = json!(event.occurred_at.replace('T', " "));
    told["recordedAt"] = json!(event.recorded_at.replace('T', " "));
    told
}

fn answered(answer: &Result<Vec<Stored>, StoreError>) -> Value {
    match answer {
        Ok(events) => json!({ "stored": events.iter().map(stored).collect::<Vec<_>>() }),
        Err(error) => json!({ "error": code(error) }),
    }
}

/// The error's name in `event-store.ts`.
fn code(error: &StoreError) -> &'static str {
    match error {
        StoreError::Conflict => "concurrency_conflict",
        StoreError::PayloadTooLarge => "payload_too_large",
        StoreError::Unstorable
        | StoreError::Repeated
        | StoreError::History
        | StoreError::TooLong
        | StoreError::Db(_) => "infrastructure_failure",
    }
}

/// The fields of everything the event store logged.
static LOGS: Mutex<Vec<Value>> = Mutex::new(Vec::new());

struct Log;

impl Subscriber for Log {
    fn enabled(&self, of: &Metadata<'_>) -> bool {
        of.target().starts_with("chase_sets_event_store")
    }

    fn event(&self, event: &Event<'_>) {
        let mut fields = Fields(Map::new());
        event.record(&mut fields);
        LOGS.lock().unwrap().push(Value::Object(fields.0));
    }

    fn new_span(&self, _: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }

    fn record(&self, _: &Id, _: &Record<'_>) {}

    fn record_follows_from(&self, _: &Id, _: &Id) {}

    fn enter(&self, _: &Id) {}

    fn exit(&self, _: &Id) {}
}

struct Fields(Map<String, Value>);

impl Fields {
    fn keep(&mut self, field: &Field, value: Value) {
        let name = field.name().trim_start_matches("r#");
        self.0.insert(name.to_owned(), value);
    }
}

impl Visit for Fields {
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.keep(field, json!(format!("{value:?}")));
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        self.keep(field, json!(value));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.keep(field, json!(value));
    }
}
