//! What staff do about something in a queue is recorded once for the id its page gave it:
//! `runtime-support/operator-action.ts`.

use crate::{
    NAME,
    saying::{MOST, Maker},
};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{
    Append, Expected, NewEvent, Pool, Session, StoreError, Stored, append, create_id, read_stream,
};
use chase_sets_projection_runner::time;
use serde_json::{Value, json};
use std::future::Future;

/// `MAX_ATTEMPTS`
pub const TRIES: usize = 8;

/// Why nothing was done.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop<R> {
    Refused(R),
    /// Another writer was first, and nobody asked to look again.
    Overtaken,
    Failed(Failed),
}

impl<R> From<Failed> for Stop<R> {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl<R> From<StoreError> for Stop<R> {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            error => Self::Failed(error.into()),
        }
    }
}

/// Why an action is refused whatever it is about.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Late {
    /// Its id names another action.
    IdReused,
    /// Its page had not shown the latest action.
    Outdated,
}

/// What staff want done.
#[derive(Debug, PartialEq)]
pub struct Wish {
    pub action: String,
    pub note: Option<String>,
    /// The id its page gave it.
    pub id: Option<String>,
    /// When the latest action its page showed was recorded.
    pub seen: Option<i64>,
}

/// An action in the stream of what it is about.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Recorded {
    /// By its server's clock. None for what is no time.
    pub at: Option<i64>,
    pub position: i64,
}

/// What can be done about something in one queue.
pub trait Action: Sync {
    type Refusal: From<Late> + Send;
    /// What the ids of its actions begin with.
    const KIND: &'static str;

    fn stream(&self) -> String;

    /// Whether something was done that a page which showed the action of `seen` did not show. `actions` are in the
    /// order of the stream.
    fn is_behind(
        &self,
        actions: &[Recorded],
        seen: i64,
    ) -> impl Future<Output = Result<bool, Failed>> + Send;

    /// Checks the action, does what comes before it is recorded, and gives its events, the action first.
    fn ready(
        &self,
        id: &str,
    ) -> impl Future<Output = Result<Vec<NewEvent>, Stop<Self::Refusal>>> + Send;

    /// Whether `ready` changes something itself, so that the action is recorded once it has run.
    fn acts_first(&self) -> bool {
        false
    }
}

/// `recordOperatorAction`: an action is recorded once for the id its page gave it, also when it is sent again
/// after a lost answer or twice at once.
pub async fn record<A: Action>(
    db: &Pool,
    action: &A,
    wish: &Wish,
    maker: &Maker,
) -> Result<Value, Stop<A::Refusal>> {
    let id = wish.id.clone().unwrap_or_else(|| create_id(A::KIND));
    let stream = action.stream();
    let told = |at: &str| json!({ "id": id, "recordedAt": at });
    if wish.id.is_none() && wish.seen.is_none() {
        let events = action.ready(&id).await?;
        let mut session = db.session().await.map_err(Failed::from)?;
        store(&mut session, &stream, Expected::Any, maker, &events).await?;
        return Ok(told(&at_of(&events)?));
    }
    let mut prepared = None;
    for _ in 0..TRIES {
        // Making it ready may ask other databases, so no connection is held meanwhile.
        let history = {
            let mut session = db.session().await.map_err(Failed::from)?;
            let history = read_stream(&mut session, &stream, MOST).await;
            history.map_err(Failed::from)?
        };
        if let Some(at) = wish.recorded(&history, &id, maker)? {
            return Ok(told(&at));
        }
        let is_done = prepared.is_some() && action.acts_first();
        if let Some(seen) = wish.seen.filter(|_| !is_done)
            && action.is_behind(&recorded(&history)?, seen).await?
        {
            return Err(Stop::Refused(Late::Outdated.into()));
        }
        // Checked and dated once, however often another writer is first.
        let events = match &prepared {
            Some(events) => events,
            None => prepared.insert(action.ready(&id).await?),
        };
        let expected = Expected::Version(history.len() as i64);
        let mut session = db.session().await.map_err(Failed::from)?;
        match store(&mut session, &stream, expected, maker, events).await {
            Err(StoreError::Conflict) => {}
            stored => {
                stored?;
                return Ok(told(&at_of(events)?));
            }
        }
    }
    Err(Failed("others were first each time an action was to be stored".into()).into())
}

impl Wish {
    /// When this action was recorded already. Its id may not name another one.
    fn recorded<R: From<Late>>(
        &self,
        history: &[Stored],
        id: &str,
        maker: &Maker,
    ) -> Result<Option<String>, Stop<R>> {
        let named = |event: &&Stored| event.payload["actionId"].as_str() == Some(id);
        let recorded: Vec<Stored> = history.iter().filter(named).cloned().collect();
        let Some(first) = recorded.first() else {
            return Ok(None);
        };
        let is = |name: &str, value: Option<&str>| match first.payload.get(name) {
            Some(Value::Null) => value.is_none(),
            Some(Value::String(text)) => value == Some(text),
            _ => false,
        };
        let is_same = is("action", Some(&self.action))
            && is("note", self.note.as_deref())
            && is("operatorUserId", Some(maker.operator()));
        if !is_same {
            return Err(Stop::Refused(Late::IdReused.into()));
        }
        let at = text_of(first, "recordedAt")?;
        // A read after a repeat waits for the first one too.
        maker.commits.record(NAME, &recorded);
        Ok(Some(at))
    }
}

fn recorded(history: &[Stored]) -> Result<Vec<Recorded>, Failed> {
    let actions = history.iter();
    let actions = actions.filter(|event| event.kind.ends_with(".action-recorded"));
    let actions = actions.map(|event| {
        Ok(Recorded {
            at: time_of(event, "recordedAt")?,
            position: event.position,
        })
    });
    actions.collect()
}

fn at_of(events: &[NewEvent]) -> Result<String, Failed> {
    let at = events
        .first()
        .and_then(|event| event.payload["recordedAt"].as_str());
    at.map(str::to_owned)
        .ok_or_else(|| Failed("an action has no time".into()))
}

/// `Date.parse`. None for what is no time.
pub fn moment(text: &str) -> Result<Option<i64>, Failed> {
    match time::parse(text) {
        time::Parsed::Ms(at) => Ok(Some(at)),
        time::Parsed::NaN => Ok(None),
        time::Parsed::Unknown => Err(Failed("a stored time is in no form anybody writes".into())),
    }
}

/// `Date.parse(String(event.payload.recordedAt))` and the like.
pub fn time_of(event: &Stored, name: &str) -> Result<Option<i64>, Failed> {
    match &event.payload[name] {
        Value::Null => Ok(None),
        Value::String(text) => moment(text),
        _ => Err(Failed("a stored time is no text".into())),
    }
}

pub fn text_of(event: &Stored, name: &str) -> Result<String, Failed> {
    let text = event.payload[name].as_str().map(str::to_owned);
    text.ok_or_else(|| Failed("a stored event lacks what it is asked for".into()))
}

pub async fn store(
    session: &mut Session,
    stream: &str,
    expected: Expected,
    maker: &Maker,
    events: &[NewEvent],
) -> Result<(), StoreError> {
    let appending = Append {
        stream,
        expected,
        context: &maker.context,
        events,
    };
    let stored = append(session, appending).await?;
    maker.commits.record(NAME, &stored);
    Ok(())
}

/// A page names an action in a way none does.
#[derive(Debug, PartialEq)]
pub struct Unnamed;

/// `readSeenAction`: when the latest action a page showed was recorded. A page that showed none saw what
/// is before every time.
pub fn seen(header: Option<&str>) -> Result<Option<i64>, Unnamed> {
    let Some(header) = header else {
        return Ok(None);
    };
    let inner = header.strip_prefix('"');
    let inner = inner.and_then(|rest| rest.strip_suffix('"'));
    match inner {
        Some("none") => Ok(Some(i64::MIN)),
        Some(text) if tells_seconds(text) => match time::parse(text) {
            time::Parsed::Ms(at) => Ok(Some(at)),
            _ => Err(Unnamed),
        },
        _ => Err(Unnamed),
    }
}

/// Whether a text begins like `2026-12-29T10:00:00`, with a space for the `T` or without.
fn tells_seconds(text: &str) -> bool {
    let shape = b"0000-00-00T00:00:00";
    let fits = |(wanted, given): (&u8, &u8)| match wanted {
        b'0' => given.is_ascii_digit(),
        b'T' => matches!(given, b'T' | b' '),
        mark => given == mark,
    };
    text.len() >= shape.len() && shape.iter().zip(text.as_bytes()).all(fits)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The expected times are Node 24's.
    #[test]
    fn a_page_names_the_action_it_showed() {
        for (header, at) in [
            ("\"none\"", i64::MIN),
            ("\"2026-12-29T10:00:00.123Z\"", 1_798_538_400_123),
            ("\"2026-12-29 10:00:00.123456+00\"", 1_798_538_400_123),
            ("\"2026-12-29 10:00:00+00\"", 1_798_538_400_000),
        ] {
            assert_eq!(seen(Some(header)), Ok(Some(at)), "{header}");
        }
        assert_eq!(seen(None), Ok(None));
        for header in [
            "",
            "none",
            "\"\"",
            "\"",
            "*",
            "W/\"none\"",
            "\"None\"",
            "\"2026-12-29\"",
            "\"2026-13-29T10:00:00Z\"",
            "\"2026-12-29T10:00:00Z\", \"none\"",
            "\"29 December 2026 10:00:00\"",
            "\"+002026-12-29T10:00:00Z\"",
            "\"2026-12-29t10:00:00Z\"",
        ] {
            assert_eq!(seen(Some(header)), Err(Unnamed), "{header}");
        }
    }
}
