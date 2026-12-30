//! Whether a seller's TCGplayer sales are recorded by themselves, and what the seller answers of an order they
//! had to look at: the changes of `tcgplayer-orders/api/absorption-route.ts`, with `setSaleAbsorption` and
//! `answerOrderToCheck`. Neither has an event: the workers read the rows.

use crate::{
    Row, coded, iso, millis, read_on, refused,
    sales::{CUTOFF, read},
    sent, text, unkept,
};
use chase_sets_api_mounts::{Answer, Body, Caller, Failed};
use chase_sets_event_store::{Param, Pool, Session, Type, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// `lockSaleAbsorption`: the switch waits for what settles a connection's history, and that for the switch.
pub const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))";

pub const STATUS: &str = "SELECT status FROM channel_connections
       WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer'";

pub const OFF: &str = "UPDATE channel_order_absorption SET absorb_from=NULL,interval_from=NULL,snapshot_id=NULL,
         snapshot_captured_at=NULL,revision=revision+1,updated_at=$2::timestamptz WHERE connection_id=$1";

pub const EXPORTED: &str = "SELECT snapshot_id,captured_at FROM channel_inventory_snapshots
       WHERE connection_id=$1 AND surface='live' AND captured_at_source IN ('connector-captured','operator-declared')
       ORDER BY snapshot_generation DESC LIMIT 1";

pub const ON: &str = "INSERT INTO channel_order_absorption AS a
       (connection_id,account_id,absorb_from,interval_from,snapshot_id,snapshot_captured_at,revision,updated_at)
     VALUES ($1,$2,$3::timestamptz,$4::timestamptz,$5,$6::timestamptz,1,$7::timestamptz)
     ON CONFLICT (connection_id) DO UPDATE SET account_id=$2,absorb_from=$3::timestamptz,interval_from=$4::timestamptz,snapshot_id=$5,
       snapshot_captured_at=$6::timestamptz,revision=a.revision+1,updated_at=$7::timestamptz";

pub const AGAIN: &str = "UPDATE channel_order_history_members AS m SET recorded_signature=NULL
     FROM channel_order_history AS h
     WHERE m.connection_id=$1 AND h.account_id=$2 AND h.order_number=m.order_number AND h.sold_at>=$3::timestamptz";

/// A list read before now cannot show a sale made while they were off, so it is read again from its start.
pub const LISTED: &str = "UPDATE channel_order_history_scans SET new_orders_read=false,new_orders_due_at=NULL,new_orders_offset=0
     WHERE connection_id=$1 AND account_id=$2";

pub const OWNED: &str = "SELECT 1 FROM channel_connections WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer'";

/// What interprets an order holds this row while it says so.
pub const CONSUMER: &str = "SELECT 1 FROM channel_order_consumer WHERE connection_id=$1 FOR UPDATE";

pub const BUSY: &str = "SELECT 1 FROM channel_order_observations
     WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND state='processing' LIMIT 1";

pub const ANSWERED: &str =
    "UPDATE channel_order_attention SET answer=$4,resolved_at=$5::timestamptz
     WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND resolved_at IS NULL
       AND ($4='handled' OR reason='tcgplayer-order-in-snapshot-interval') RETURNING reason";

pub const RECORDED: &str = r#"UPDATE channel_order_observations SET state='pending'
       WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND state='completed'
         AND line_outcomes @> '[{"reason":"tcgplayer-order-in-snapshot-interval"}]'"#;

/// `snapshotIntervalLeadMs`: how long before an export was stamped nobody knows whether it has a sale.
pub const LEAD: i64 = 60_000 + 5 * 60_000;

const NOT_FOUND: &str = "connection-not-found";
const NOT_ACTIVE: &str = "connection-not-active";
const BUSY_NOW: &str = "order-busy";

/// What is now so, or the code that says why nothing was changed.
type Told<T> = Result<T, &'static str>;

/// What both routes ask for besides `channels.manage`.
fn may(caller: &Caller) -> bool {
    caller.may("orders.view") && caller.may("orders.manage")
}

fn answered(told: Told<Value>) -> Answer {
    let refusal = |code| match code {
        NOT_FOUND => coded(StatusCode::NOT_FOUND, code),
        code => coded(StatusCode::CONFLICT, code),
    };
    unkept(told.map_or_else(refusal, Answer::ok), "no-store")
}

fn invalid() -> Answer {
    unkept(coded(StatusCode::BAD_REQUEST, "invalid-input"), "no-store")
}

/// An object that says nothing but what these name.
fn only<'a>(body: &'a Value, names: &[&str]) -> Option<&'a Row> {
    let row = body.as_object()?;
    let is_closed = row.keys().all(|key| names.contains(&key.as_str()));
    is_closed.then_some(row)
}

/// `POST /connections/{connectionId}/automatic-sales`
pub async fn switch(db: &Pool, caller: &Caller, id: &str, body: Body) -> Result<Answer, Failed> {
    if !may(caller) {
        return Ok(refused(StatusCode::FORBIDDEN, "authorization_forbidden"));
    }
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let enabled = only(&body, &["enabled"]).and_then(|row| row.get("enabled")?.as_bool());
    let Some(enabled) = enabled else {
        return Ok(invalid());
    };
    let mut session = db.session().await?;
    session.begin().await?;
    let told = switched(&mut session, &caller.account_id, id, enabled).await?;
    session.commit().await?;
    Ok(answered(told))
}

/// `setSaleAbsorption`, and what is then so, read before anybody else can change it.
async fn switched(
    session: &mut Session,
    account: &str,
    id: &str,
    enabled: bool,
) -> Result<Told<Value>, Failed> {
    let now = now();
    let key = js::stringify(&json!(["channels.order-absorption", id]));
    session.execute(LOCK, &[(&key, Type::TEXT)]).await?;
    let which: [Param<'_>; 2] = [(&id, Type::TEXT), (&account, Type::TEXT)];
    let found = read_on(session, STATUS, &which).await?;
    let Some(found) = found.first() else {
        return Ok(Err(NOT_FOUND));
    };
    let is_open = matches!(text(found, "status")?, "active" | "paused");
    let kept = read_on(session, CUTOFF, &which[..1]).await?;
    let is_on = kept
        .first()
        .is_some_and(|row| !row["absorb_from"].is_null());
    if is_on && !enabled {
        let binds: [Param<'_>; 2] = [(&id, Type::TEXT), (&now, Type::TEXT)];
        session.execute(OFF, &binds).await?;
    } else if !is_on && enabled {
        if !is_open {
            return Ok(Err(NOT_ACTIVE));
        }
        turn_on(session, account, id, &now).await?;
    }
    Ok(read(session, account, id).await?.ok_or(NOT_FOUND))
}

async fn turn_on(session: &mut Session, account: &str, id: &str, now: &str) -> Result<(), Failed> {
    let exported = read_on(session, EXPORTED, &[(&id, Type::TEXT)]).await?;
    let exported = exported.first();
    let snapshot = exported.map(|row| text(row, "snapshot_id")).transpose()?;
    let captured = exported.map(|row| text(row, "captured_at")).transpose()?;
    let Cutoff { from, interval } = Cutoff::of(now, captured)?;
    let binds: [Param<'_>; 7] = [
        (&id, Type::TEXT),
        (&account, Type::TEXT),
        (&from, Type::TEXT),
        (&interval, Type::TEXT),
        (&snapshot, Type::TEXT),
        (&captured, Type::TEXT),
        (&now, Type::TEXT),
    ];
    session.execute(ON, &binds).await?;
    // What was read before now was kept as history alone, and is read once more.
    let since = interval.as_ref().unwrap_or(&from);
    let binds: [Param<'_>; 3] = [
        (&id, Type::TEXT),
        (&account, Type::TEXT),
        (since, Type::TEXT),
    ];
    session.execute(AGAIN, &binds).await?;
    session.execute(LISTED, &binds[..2]).await?;
    Ok(())
}

/// From when a sale is recorded, and from when nobody knows whether the last export has it.
#[derive(Debug, PartialEq)]
struct Cutoff {
    from: String,
    interval: Option<String>,
}

impl Cutoff {
    /// `saleAbsorptionCutoff`
    fn of(now: &str, captured: Option<&str>) -> Result<Self, Failed> {
        let now = millis(now)?;
        let captured = captured.map(millis).transpose()?;
        Ok(Self {
            from: iso(captured.map_or(now, |captured| captured.max(now)))?,
            interval: captured.map(|captured| iso(captured - LEAD)).transpose()?,
        })
    }
}

/// `POST /connections/{connectionId}/orders-to-check`
pub async fn answer(db: &Pool, caller: &Caller, id: &str, body: Body) -> Result<Answer, Failed> {
    if !may(caller) {
        return Ok(refused(StatusCode::FORBIDDEN, "authorization_forbidden"));
    }
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let Some((order, outcome)) = asked(&body) else {
        return Ok(invalid());
    };
    let account = &caller.account_id;
    let mut session = db.session().await?;
    session.begin().await?;
    let settled = settle(&mut session, account, id, order, outcome).await?;
    session.commit().await?;
    if let Err(code) = settled {
        return Ok(answered(Err(code)));
    }
    let told = read(&mut session, account, id).await?;
    Ok(answered(told.ok_or(NOT_FOUND)))
}

/// `parseAnswer`
fn asked(body: &Value) -> Option<(&str, &str)> {
    let row = only(body, &["orderNumber", "outcome"])?;
    let order = row.get("orderNumber")?.as_str()?;
    let outcome = row.get("outcome")?.as_str()?;
    let is_known = matches!(outcome, "handled" | "record");
    (is_known && is_reference(order)).then_some((order, outcome))
}

/// `historyReference`
fn is_reference(text: &str) -> bool {
    let is_part = |byte: u8| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte);
    (1..=128).contains(&text.len())
        && text.as_bytes()[0].is_ascii_alphanumeric()
        && text.bytes().all(is_part)
}

/// `answerOrderToCheck`
async fn settle(
    session: &mut Session,
    account: &str,
    id: &str,
    order: &str,
    outcome: &str,
) -> Result<Told<()>, Failed> {
    let now = now();
    let which: [Param<'_>; 2] = [(&id, Type::TEXT), (&account, Type::TEXT)];
    if session.query(OWNED, &which).await?.is_empty() {
        return Ok(Err(NOT_FOUND));
    }
    session.query(CONSUMER, &which[..1]).await?;
    let binds: [Param<'_>; 5] = [
        (&account, Type::TEXT),
        (&id, Type::TEXT),
        (&order, Type::TEXT),
        (&outcome, Type::TEXT),
        (&now, Type::TEXT),
    ];
    let of_order = &binds[..3];
    if !session.query(BUSY, of_order).await?.is_empty() {
        return Ok(Err(BUSY_NOW));
    }
    let answered = session.query(ANSWERED, &binds).await?;
    if outcome == "record" && !answered.is_empty() {
        session.execute(RECORDED, of_order).await?;
    }
    Ok(Ok(()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-30T10:00:00.000Z";

    #[test]
    fn a_sale_counts_from_the_later_of_now_and_the_last_export() {
        for (captured, from, interval) in [
            (None, NOW, None),
            (
                Some("2026-12-30T09:00:00.000Z"),
                NOW,
                Some("2026-12-30T08:54:00.000Z"),
            ),
            (
                Some("2026-12-30T10:00:01.500Z"),
                "2026-12-30T10:00:01.500Z",
                Some("2026-12-30T09:54:01.500Z"),
            ),
        ] {
            let told = Cutoff::of(NOW, captured).unwrap();
            let told = (told.from.as_str(), told.interval.as_deref());
            assert_eq!(told, (from, interval));
        }
        assert!(Cutoff::of(NOW, Some("yesterday")).is_err());
    }

    #[test]
    fn an_answer_names_an_order_and_one_of_two_outcomes() {
        let of = |order: &str, outcome: &str| {
            let body = json!({ "orderNumber": order, "outcome": outcome });
            asked(&body).is_some()
        };
        let long = "a".repeat(128);
        for (order, outcome) in [("24A-1", "handled"), (&long, "record"), ("4.:_-", "record")] {
            assert!(of(order, outcome), "{order}");
        }
        let longer = format!("{long}a");
        for (order, outcome) in [
            (longer.as_str(), "record"),
            ("", "record"),
            ("-1", "record"),
            ("24A 1", "record"),
            ("24A1\n", "record"),
            ("24\u{e4}", "record"),
            ("24A1", "skip"),
        ] {
            assert!(!of(order, outcome), "{order} {outcome}");
        }
        for body in [
            json!({ "orderNumber": 24, "outcome": "record" }),
            json!({ "orderNumber": "24A1" }),
            json!({ "orderNumber": "24A1", "outcome": "record", "more": 1 }),
            json!([]),
            json!(null),
        ] {
            assert_eq!(asked(&body), None, "{body}");
        }
    }

    #[test]
    fn a_connection_that_is_not_there_is_no_conflict() {
        for (code, status) in [(NOT_FOUND, 404), (NOT_ACTIVE, 409), (BUSY_NOW, 409)] {
            let answer = answered(Err(code));
            assert_eq!((answer.status.as_u16(), answer.headers.len()), (status, 1));
            assert_eq!(answer.body["error"]["code"], code);
        }
    }
}
