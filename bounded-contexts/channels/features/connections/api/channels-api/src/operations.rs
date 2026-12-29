//! What was sent to a channel, or waits to be, and how long it took: `outbound-sync/api/route.ts` over
//! `readOperationLog` and `readOperationSummary` of `runtime.ts`.

use crate::{Row, column, connections, count, cursor, iso, millis, refused, safe, text, told};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use serde_json::{Value, json};

pub const LOG: &str = "SELECT operation.operation_id, operation.connection_id, operation.channel_listing_id, operation.listing_id, operation.operation_kind, operation.operation_origin, operation.listing_revision, operation.source_desired_state_sequence, operation.payload, operation.payload_digest, operation.status, operation.revision, operation.attempt_id, operation.claim_generation, operation.claimant_kind, operation.claim_owner_id, operation.reservation_id, operation.claimed_until, operation.attempt_count, operation.next_attempt_at, operation.last_rejection_code, operation.terminal_reason, operation.link_write_state, operation.source_event_id, operation.source_stream_id, operation.source_stream_version, operation.source_global_position, operation.source_desired_state_hash, operation.source_occurred_at, operation.enqueued_at, operation.first_claimed_at, operation.terminal_at
       FROM channel_outbound_operations AS operation
       JOIN channel_connections AS connection ON connection.connection_id = operation.connection_id
       WHERE connection.account_id = $1 AND operation.connection_id = $2 
       ORDER BY operation.enqueued_at DESC, operation.operation_id DESC LIMIT $3";

pub const LOG_AFTER: &str = "SELECT operation.operation_id, operation.connection_id, operation.channel_listing_id, operation.listing_id, operation.operation_kind, operation.operation_origin, operation.listing_revision, operation.source_desired_state_sequence, operation.payload, operation.payload_digest, operation.status, operation.revision, operation.attempt_id, operation.claim_generation, operation.claimant_kind, operation.claim_owner_id, operation.reservation_id, operation.claimed_until, operation.attempt_count, operation.next_attempt_at, operation.last_rejection_code, operation.terminal_reason, operation.link_write_state, operation.source_event_id, operation.source_stream_id, operation.source_stream_version, operation.source_global_position, operation.source_desired_state_hash, operation.source_occurred_at, operation.enqueued_at, operation.first_claimed_at, operation.terminal_at
       FROM channel_outbound_operations AS operation
       JOIN channel_connections AS connection ON connection.connection_id = operation.connection_id
       WHERE connection.account_id = $1 AND operation.connection_id = $2 AND (operation.enqueued_at, operation.operation_id) < ($4::timestamptz, $5)
       ORDER BY operation.enqueued_at DESC, operation.operation_id DESC LIMIT $3";

pub const TOTAL: &str = "SELECT count(*)::integer AS total
       FROM channel_outbound_operations AS operation
       JOIN channel_connections AS connection ON connection.connection_id = operation.connection_id
       WHERE connection.account_id = $1 AND operation.connection_id = $2";

pub const SUMMARY: &str = "SELECT count(*)::integer AS total,
            count(*) FILTER (WHERE operation.status = 'succeeded')::integer AS succeeded,
            count(*) FILTER (WHERE operation.status = 'failed')::integer AS failed,
            count(*) FILTER (WHERE operation.status = 'pending')::integer AS pending,
            count(*) FILTER (WHERE operation.status = 'in-flight')::integer AS in_flight,
            count(DISTINCT lane.channel_listing_id) FILTER (WHERE lane.blocked_operation_id IS NOT NULL)::integer AS blocked,
            percentile_cont(0.50) WITHIN GROUP (ORDER BY extract(epoch FROM (operation.terminal_at - operation.source_occurred_at)) * 1000)
              FILTER (WHERE operation.claimant_kind = 'inline' AND operation.terminal_at IS NOT NULL) AS inline_p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (operation.terminal_at - operation.source_occurred_at)) * 1000)
              FILTER (WHERE operation.claimant_kind = 'inline' AND operation.terminal_at IS NOT NULL) AS inline_p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM (operation.terminal_at - operation.source_occurred_at)) * 1000)
              FILTER (WHERE operation.claimant_kind = 'inline' AND operation.terminal_at IS NOT NULL) AS inline_p99,
            percentile_cont(0.50) WITHIN GROUP (ORDER BY extract(epoch FROM (operation.terminal_at - operation.source_occurred_at)) * 1000)
              FILTER (WHERE operation.claimant_kind IN ('connector', 'manual') AND operation.terminal_at IS NOT NULL) AS claimed_p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (operation.terminal_at - operation.source_occurred_at)) * 1000)
              FILTER (WHERE operation.claimant_kind IN ('connector', 'manual') AND operation.terminal_at IS NOT NULL) AS claimed_p95,
            percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM (operation.terminal_at - operation.source_occurred_at)) * 1000)
              FILTER (WHERE operation.claimant_kind IN ('connector', 'manual') AND operation.terminal_at IS NOT NULL) AS claimed_p99
     FROM channel_outbound_operations AS operation
     JOIN channel_connections AS connection ON connection.connection_id = operation.connection_id
     LEFT JOIN channel_outbound_lanes AS lane
       ON lane.connection_id = operation.connection_id AND lane.channel_listing_id = operation.channel_listing_id
     WHERE connection.account_id = $1 AND operation.connection_id = $2
       AND operation.source_occurred_at >= $3::timestamptz AND operation.source_occurred_at < $4::timestamptz";

const VERSION: &str = "channels-outbound-log/v2";

/// How far back the summary looks unless it is told.
const DAYS_30: i64 = 30 * 24 * 60 * 60 * 1_000;

/// `decodeCursor`: where the page before ended, and how many there were.
#[derive(Debug, Eq, PartialEq)]
struct Cursor {
    enqueued_at: String,
    operation: String,
    total: i64,
    emitted: i64,
}

impl Cursor {
    fn text(&self, connection: &str) -> String {
        cursor::written(&json!({
            "version": VERSION,
            "connectionId": connection,
            "enqueuedAt": self.enqueued_at,
            "operationId": self.operation,
            "authoritativeTotal": self.total,
            "emittedCount": self.emitted,
        }))
    }

    fn read(text: &str, connection: &str) -> Option<Self> {
        let value = cursor::read(text).filter(|_| cursor::is_plain(text, 1_024))?;
        let names = [
            "version",
            "connectionId",
            "enqueuedAt",
            "operationId",
            "authoritativeTotal",
            "emittedCount",
        ];
        let row = cursor::members(&value, &names)?;
        let said = |name: &str| row[name].as_str().map(str::to_owned);
        let cursor = Self {
            enqueued_at: said("enqueuedAt")?,
            operation: said("operationId")?,
            total: cursor::number(row, "authoritativeTotal")?,
            emitted: cursor::number(row, "emittedCount")?,
        };
        let is_ours = row["version"] == VERSION
            && row["connectionId"] == connection
            && cursor::instant(&cursor.enqueued_at).is_some()
            && (1..=cursor.total).contains(&cursor.emitted);
        is_ours.then_some(cursor)
    }
}

/// What a caller asks of a connection's log, all of it readable.
#[derive(Debug, Eq, PartialEq)]
struct Asked {
    limit: i64,
    cursor: Option<Cursor>,
    from: String,
    to: String,
}

impl Asked {
    fn read(query: &Query, connection: &str, now: String) -> Option<Self> {
        let limit = query.get("limit").map_or(50.0, coerce::number_of);
        let limit = safe(limit).filter(|limit| (1..=100).contains(limit))?;
        let given = query.get("cursor").filter(|cursor| !cursor.is_empty());
        let cursor = given.map(|cursor| Cursor::read(cursor, connection).ok_or(()));
        let to = query.get("to").map_or(now, str::to_owned);
        let until = cursor::instant(&to)?;
        let from = match query.get("from") {
            Some(from) => from.to_owned(),
            None => iso(until - DAYS_30).ok()?,
        };
        (cursor::instant(&from)? < until).then_some(())?;
        Some(Self {
            limit,
            cursor: cursor.transpose().ok()?,
            from,
            to,
        })
    }
}

/// `GET /connections/{connectionId}/outbound-operations`
pub async fn told_of(db: &Pool, account: &str, id: &str, query: &Query) -> Result<Answer, Failed> {
    let Some(connection) = connections::projected(db, account, id).await? else {
        let code = "channel_connection_not_found";
        return Ok(refused(StatusCode::NOT_FOUND, code));
    };
    let Some(asked) = Asked::read(query, id, now()) else {
        return Ok(refused(StatusCode::BAD_REQUEST, "invalid_request"));
    };
    let log = log(db, account, id, &asked).await?;
    let summary = summary(db, account, id, &asked).await?;
    Ok(Answer::ok(json!({
        "connection": connection,
        "log": log,
        "summary": summary,
    })))
}

async fn log(db: &Pool, account: &str, id: &str, asked: &Asked) -> Result<Value, Failed> {
    let (whose, which) = (Bind::Text(account), Bind::Text(id));
    let mut binds = vec![whose, which, Bind::Whole(asked.limit + 1)];
    let sql = match &asked.cursor {
        None => LOG,
        Some(cursor) => {
            binds.push(Bind::Text(&cursor.enqueued_at));
            binds.push(Bind::Text(&cursor.operation));
            LOG_AFTER
        }
    };
    let found = rows::all(db, sql, &binds).await?;
    let total = rows::all(db, TOTAL, &[whose, which]).await?;
    let total = count(total.first().ok_or_else(rows::unread)?, "total")?;
    page(&found, total, id, asked)
}

fn page(found: &[Row], count: i64, id: &str, asked: &Asked) -> Result<Value, Failed> {
    let limit = asked.limit as usize;
    let page = &found[..found.len().min(limit)];
    let items: Vec<Value> = page.iter().map(item).collect::<Result<_, _>>()?;
    let before = asked.cursor.as_ref();
    let total = before.map_or(count, |cursor| cursor.total);
    let emitted = before.map_or(0, |cursor| cursor.emitted) + page.len() as i64;
    let last = page.last().filter(|_| found.len() > limit);
    let mut told = json!({ "items": items });
    if let Some(last) = last {
        let next = Cursor {
            enqueued_at: text(last, "enqueued_at")?.to_owned(),
            operation: text(last, "operation_id")?.to_owned(),
            total,
            emitted,
        };
        told["nextCursor"] = next.text(id).into();
    }
    let missing = |reason: &str| json!({ "kind": "bounded-incomplete", "reason": reason });
    told["completeness"] = if count != total {
        missing("authoritative-total-changed")
    } else if last.is_none() && emitted != total {
        missing("page-reconciliation-failed")
    } else {
        json!({ "kind": "complete", "total": total })
    };
    Ok(told)
}

/// `toLogItem`
fn item(row: &Row) -> Result<Value, Failed> {
    let occurred = millis(text(row, "source_occurred_at")?)?;
    let enqueued = millis(text(row, "enqueued_at")?)?;
    let ended = column(row, "terminal_at")?.as_str();
    let ended = ended.map(millis).transpose()?;
    let code = column(row, "last_rejection_code")?.as_str();
    Ok(json!({
        "operationId": told(row, "operation_id")?,
        "channelListingId": told(row, "channel_listing_id")?,
        "listingId": told(row, "listing_id")?,
        "operationKind": told(row, "operation_kind")?,
        "status": told(row, "status")?,
        "terminalReason": told(row, "terminal_reason")?,
        "rejectionCode": code.filter(|code| !code.starts_with("staged-")),
        "attemptCount": count(row, "attempt_count")?,
        "linkWriteState": told(row, "link_write_state")?,
        "sourceOccurredAt": told(row, "source_occurred_at")?,
        "enqueuedAt": told(row, "enqueued_at")?,
        "terminalAt": told(row, "terminal_at")?,
        "eventToEnqueueMs": enqueued - occurred,
        "enqueueToTerminalMs": ended.map(|ended| ended - enqueued),
        "eventToProviderAckMs": ended.map(|ended| ended - occurred),
    }))
}

async fn summary(db: &Pool, account: &str, id: &str, asked: &Asked) -> Result<Value, Failed> {
    let binds = [
        Bind::Text(account),
        Bind::Text(id),
        Bind::Text(&asked.from),
        Bind::Text(&asked.to),
    ];
    let found = rows::all(db, SUMMARY, &binds).await?;
    let row = found.first().ok_or_else(rows::unread)?;
    let percentiles = |of: &str| -> Result<Value, Failed> {
        Ok(json!({
            "p50": told(row, &format!("{of}_p50"))?,
            "p95": told(row, &format!("{of}_p95"))?,
            "p99": told(row, &format!("{of}_p99"))?,
        }))
    };
    Ok(json!({
        "completeness": { "kind": "complete", "total": count(row, "total")? },
        "succeeded": count(row, "succeeded")?,
        "failed": count(row, "failed")?,
        "pending": count(row, "pending")?,
        "inFlight": count(row, "in_flight")?,
        "blocked": count(row, "blocked")?,
        "inlineEventToProviderAckMs": percentiles("inline")?,
        "claimedEventToProviderAckMs": percentiles("claimed")?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-28T12:00:00.000Z";

    fn asked(raw: &str) -> Option<Asked> {
        Asked::read(&Query::parse(Some(raw)), "chn_1", NOW.into())
    }

    fn cursor(total: i64, emitted: i64) -> Cursor {
        Cursor {
            enqueued_at: "2026-12-01T00:00:00.000Z".into(),
            operation: "cop_1".into(),
            total,
            emitted,
        }
    }

    #[test]
    fn a_log_is_asked_for_the_last_thirty_days_unless_it_says() {
        let usual = Asked {
            limit: 50,
            cursor: None,
            from: "2026-11-28T12:00:00.000Z".into(),
            to: NOW.into(),
        };
        assert_eq!(asked("").as_ref(), Some(&usual));
        assert_eq!(asked("cursor=").as_ref(), Some(&usual));
        let days = asked("to=2026-12-01T00:00:00%2B01:00&limit=1e1").unwrap();
        assert_eq!(
            (days.limit, days.from.as_str()),
            (10, "2026-10-31T23:00:00.000Z")
        );
        for raw in [
            "limit=0",
            "limit=101",
            "limit=1.5",
            "limit=ten",
            "limit=",
            "to=",
            "to=2026-12-01",
            "to=soon",
            "from=2026-12-01",
            "from=2026-12-28T12:00:00.000Z",
            "from=2027-01-01T00:00:00Z",
            "cursor=abc",
        ] {
            assert_eq!(asked(raw), None, "{raw}");
        }
    }

    #[test]
    fn a_cursor_belongs_to_its_connection_and_counts() {
        let text = cursor(3, 2).text("chn_1");
        assert_eq!(Cursor::read(&text, "chn_1"), Some(cursor(3, 2)));
        assert_eq!(Cursor::read(&text, "chn_2"), None);
        for (total, emitted) in [(3, 0), (3, 4), (0, 0), (-1, 1)] {
            let text = cursor(total, emitted).text("chn_1");
            assert_eq!(Cursor::read(&text, "chn_1"), None);
        }
    }

    fn row(id: &str) -> Row {
        let row = json!({
            "operation_id": id,
            "channel_listing_id": "chl_1",
            "listing_id": "lst_1",
            "operation_kind": "update",
            "status": "pending",
            "terminal_reason": null,
            "last_rejection_code": "staged-session",
            "attempt_count": 1,
            "link_write_state": "pending",
            "source_occurred_at": "2026-12-01T00:00:00.000Z",
            "enqueued_at": "2026-12-01T00:00:01.250Z",
            "terminal_at": null,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn an_operation_tells_how_long_it_took_and_not_why_it_waits() {
        let told = item(&row("cop_1")).unwrap();
        assert_eq!(told["rejectionCode"], Value::Null);
        assert_eq!(told["eventToEnqueueMs"], 1_250);
        assert_eq!(told["eventToProviderAckMs"], Value::Null);
        let mut ended = row("cop_1");
        ended["terminal_at"] = json!("2026-12-01T00:00:03.000Z");
        ended["last_rejection_code"] = json!("rate-limited");
        let told = item(&ended).unwrap();
        assert_eq!(told["rejectionCode"], "rate-limited");
        assert_eq!(told["enqueueToTerminalMs"], 1_750);
        assert_eq!(told["eventToProviderAckMs"], 3_000);
    }

    #[test]
    fn a_page_says_whether_it_is_the_whole() {
        let page = |rows: usize, count: i64, before: Option<Cursor>| {
            let rows: Vec<Row> = (0..rows).map(|at| row(&format!("cop_{at}"))).collect();
            let asked = Asked {
                limit: 2,
                cursor: before,
                ..asked("").unwrap()
            };
            page(&rows, count, "chn_1", &asked).unwrap()
        };
        let first = page(3, 5, None);
        assert_eq!(
            first["completeness"],
            json!({ "kind": "complete", "total": 5 })
        );
        let next = first["nextCursor"].as_str().unwrap();
        let next = Cursor::read(next, "chn_1").unwrap();
        assert_eq!(
            (next.operation.as_str(), next.total, next.emitted),
            ("cop_1", 5, 2)
        );
        let last = page(1, 5, Some(cursor(5, 4)));
        assert_eq!(last["completeness"]["kind"], "complete");
        assert_eq!(last.get("nextCursor"), None);
        let short = page(1, 5, Some(cursor(5, 3)));
        assert_eq!(
            short["completeness"]["reason"],
            "page-reconciliation-failed"
        );
        let grown = page(1, 6, Some(cursor(5, 4)));
        assert_eq!(
            grown["completeness"]["reason"],
            "authoritative-total-changed"
        );
    }
}
