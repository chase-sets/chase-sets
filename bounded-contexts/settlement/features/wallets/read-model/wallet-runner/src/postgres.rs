use crate::{
    POSTED, REPLAY, REVERSED, STREAM_PREFIXES, Statement, Stop,
    notice::{self, Adjustment, Notice},
    plan, sql,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{SecondsFormat, Utc};
use serde_json::Value;
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Source and target are Settlement's database, control the group lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Wallets, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Wallets, endpoints, owner).await
}

/// One leased step of the group's replay-only recovery (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Wallets, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Wallets, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT
                | Type::NUMERIC
                | Type::TIMESTAMPTZ
                | Type::INT8
                | Type::INT4
                | Type::BOOL
                | Type::JSONB
        )
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or a value this port does not
/// render, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::Unrendered(_) => Error::State,
    }
}

/// The outbox clock's `new Date().toISOString()`.
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

struct Wallets;
impl Projection for Wallets {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // Settlement's context.json declares no group for this projection, so its
    // recovery replays without clearing anything. Every statement that moves money
    // follows one that finds its own row already written on a replay.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        for statement in &plan(row).map_err(stopped)? {
            if matches!(row.kind.as_str(), POSTED | REVERSED) {
                let returned = query(handler, statement.sql, &statement.values).await?;
                if let Some(page) = returned.first()
                    && let Some(notice) = noticed(handler, row, page).await?
                {
                    enqueue(handler, row, &notice).await?;
                }
            } else if run(handler, statement).await? == 0 && statement.once {
                break;
            }
        }
        Ok(())
    }
}

/// The notice of an adjustment whose status this fact moved on. A reversal's own
/// entry has none: the adjustment it takes back gets the one that names both.
async fn noticed(
    handler: &mut Handler<'_>,
    row: &Fact,
    page: &Row,
) -> Result<Option<Notice>, Error> {
    let text = |at: usize| page.try_get::<_, String>(at).map_err(|_| Error::State);
    let optional = |at: usize| {
        let text = page.try_get::<_, Option<String>>(at);
        text.map_err(|_| Error::State)
    };
    let adjustment = Adjustment {
        account: text(0)?,
        direction: text(1)?,
        amount: text(2)?,
        currency: text(3)?,
    };
    if row.kind == REVERSED {
        let reversal = row
            .payload
            .get("reversalAdjustmentId")
            .and_then(Value::as_str);
        let after = first(handler, sql::BALANCE_AFTER, reversal).await?;
        let email = first(handler, sql::CONTACT, Some(&adjustment.account)).await?;
        return notice::reversed(row, &adjustment, after.as_deref(), email.as_deref())
            .map(Some)
            .map_err(stopped);
    }
    let reason = text(4)?;
    if optional(5)?.is_some_and(|reversal| !reversal.is_empty()) {
        return Ok(None);
    }
    let email = first(handler, sql::CONTACT, Some(&adjustment.account)).await?;
    notice::posted(row, &adjustment, &reason, email.as_deref())
        .map(Some)
        .map_err(stopped)
}

/// Each row commits with the adjustment's page, as the incumbent's outbox writes in
/// the projection's transaction.
async fn enqueue(handler: &mut Handler<'_>, row: &Fact, notice: &Notice) -> Result<(), Error> {
    let now = now();
    for delivery in &notice.deliveries {
        let statement = Statement {
            sql: sql::ENQUEUE,
            values: notice.values(delivery, row, &now),
            once: false,
        };
        run(handler, &statement).await?;
    }
    Ok(())
}

/// The one column of the row a text names, if there is one.
async fn first(
    handler: &mut Handler<'_>,
    sql: &'static str,
    key: Option<&str>,
) -> Result<Option<String>, Error> {
    let rows = query(handler, sql, &[key.map(str::to_owned)]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    row.try_get(0).map_err(|_| Error::State)
}

async fn query(
    handler: &mut Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    let binds = binds(stmt.params(), values)?;
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    let binds = binds(stmt.params(), &planned.values)?;
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await
}

fn binds<'a>(params: &[Type], values: &'a [Option<String>]) -> Result<Vec<TextBind<'a>>, Error> {
    if params.len() != values.len() || !params.iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    Ok(values.iter().map(|v| TextBind(v.as_deref())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("12.50"));
        assert!(matches!(bind.encode_format(&Type::NUMERIC), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::NUMERIC, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"12.50");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        let one = [Some("1".to_owned())];
        for ty in [Type::INT4, Type::INT8, Type::BOOL, Type::JSONB] {
            assert!(binds(&[ty], &one).is_ok());
        }
        for params in [vec![Type::TEXT_ARRAY], vec![Type::TIMESTAMP], Vec::new()] {
            assert!(matches!(binds(&params, &one), Err(Error::State)));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("amount")), Error::Handler));
        for stall in [Stop::Data, Stop::Unrendered("currencyCode")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn the_clock_renders_as_to_iso_string() {
        let at = now();
        assert_eq!(at.len(), 24, "{at}");
        assert!(at.ends_with('Z') && &at[19..20] == ".", "{at}");
    }
}
