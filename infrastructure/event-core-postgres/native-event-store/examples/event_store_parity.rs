//! Makes the appends its input names, for `native-event-store-parity.test.ts`, which has `event-store.ts` make
//! the same ones and compares what either leaves behind.

use chase_sets_event_store::{
    Append, Context, Expected, Limits, NewEvent, Pool, StoreError, Stored, Trace, append,
    append_all,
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
    if ending.is_some() {
        session.begin().await?;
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
    if input["together"] == true {
        match append_all(&mut session, &appends).await {
            Ok(given) => answers.extend(given.into_iter().map(Ok)),
            Err(error) => answers.push(Err(error)),
        }
    } else {
        for asked in appends {
            answers.push(append(&mut session, asked).await);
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

fn answered(answer: &Result<Vec<Stored>, StoreError>) -> Value {
    let stored = |event: &Stored| {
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
    };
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
        StoreError::Repeated | StoreError::History | StoreError::TooLong | StoreError::Db(_) => {
            "infrastructure_failure"
        }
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
