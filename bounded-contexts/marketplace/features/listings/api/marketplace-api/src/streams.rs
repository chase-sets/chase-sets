//! A stream of events that is read whole or not at all: `readCompleteStream` of `complete-stream.ts`.

use crate::{Row, text};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::Fact;
use serde_json::Value;

/// `EVENT_STORE_READ_PAGE_SIZE_MAX`
const PAGE: i64 = 500;

const EVENTS: &str = "SELECT event_id, stream_version, global_position, event_type, payload, metadata, \
    occurred_at, recorded_at, performed_by_user_id, for_account_id \
    FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version LIMIT $3";

/// Every event of a stream, in order, and beside each what is known of who made it.
#[derive(Default)]
pub struct History {
    pub facts: Vec<Fact>,
    pub origins: Vec<Origin>,
}

pub struct Origin {
    pub account: String,
    pub user: String,
    pub metadata: Value,
}

/// A stream with a gap is not read in part, and neither is one of more than `most` events.
pub async fn whole(db: &Pool, stream: &str, most: Option<usize>) -> Result<History, Failed> {
    let mut history = History::default();
    loop {
        let next = history.facts.len() as i64 + 1;
        let binds = [Bind::Text(stream), Bind::Whole(next), Bind::Whole(PAGE)];
        let page = rows::all(db, EVENTS, &binds).await?;
        let is_last = (page.len() as i64) < PAGE;
        for (row, version) in page.into_iter().zip(next..) {
            let (fact, origin) = event(stream, version, row)?;
            history.facts.push(fact);
            history.origins.push(origin);
        }
        if most.is_some_and(|most| history.facts.len() > most) {
            return Err(Failed("a stream has more events than are read".into()));
        }
        if is_last {
            return Ok(history);
        }
    }
}

fn event(stream: &str, version: i64, mut row: Row) -> Result<(Fact, Origin), Failed> {
    let payload = row.remove("payload").filter(Value::is_object);
    let metadata = row.remove("metadata").filter(Value::is_object);
    if text(&row, "stream_version")? != version.to_string() {
        return Err(Failed("a stream has a gap".into()));
    }
    let text = |column| text(&row, column).map(str::to_owned);
    let fact = Fact {
        id: text("event_id")?,
        stream: stream.to_owned(),
        version,
        position: text("global_position")?
            .parse()
            .map_err(|_| rows::unread())?,
        kind: text("event_type")?,
        payload: payload.ok_or_else(rows::unread)?,
        recorded_at: text("recorded_at")?,
        occurred_at: text("occurred_at")?,
        // No fold here reads it.
        trace_id: None,
    };
    let origin = Origin {
        account: text("for_account_id")?,
        user: text("performed_by_user_id")?,
        metadata: metadata.ok_or_else(rows::unread)?,
    };
    Ok((fact, origin))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(version: &str, payload: Value) -> Row {
        let row = json!({
            "event_id": "evt_1",
            "stream_version": version,
            "global_position": "71",
            "event_type": "marketplace.listing.created",
            "payload": payload,
            "metadata": {},
            "occurred_at": "2026-12-01T00:00:00.000Z",
            "recorded_at": "2026-12-01T00:00:01.000Z",
            "performed_by_user_id": "usr_1",
            "for_account_id": "acc_1",
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn an_event_is_read_at_the_version_that_comes_next() {
        let (fact, origin) = event("s", 3, row("3", json!({ "a": 1 }))).unwrap();
        assert_eq!((fact.version, fact.position), (3, 71));
        assert_eq!(fact.stream, "s");
        assert_eq!(origin.account, "acc_1");
        assert!(event("s", 3, row("4", json!({}))).is_err());
        assert!(event("s", 3, row("3", json!([]))).is_err());
    }
}
