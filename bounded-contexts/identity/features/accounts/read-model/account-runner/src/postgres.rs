use crate::{
    BADGES_READ_SQL, OWNED_TABLES, REPLAY, STREAM_PREFIXES, Statement, Step, Stop, TRUNCATE,
    badges_after, badges_write, plan,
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
use serde_json::Value;
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Accounts, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Accounts, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Accounts, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Accounts, endpoints, owner, stream).await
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
            Type::TEXT | Type::TIMESTAMPTZ | Type::BOOL | Type::JSONB | Type::INT4 | Type::INT8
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

struct Accounts;
impl Projection for Accounts {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let steps = match plan(row) {
            Ok(Some(steps)) => steps,
            Ok(None) => return Ok(()),
            // A throw in the incumbent quarantines the stream on both sides.
            Err(Stop::Poison(_)) => return Err(Error::Handler),
            // A row the incumbent stalls on itself (a non-object payload) or
            // applies in a form this port does not build (an array or object
            // bind, an unknown badge key): stall the group rather than
            // quarantine its stream.
            Err(Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) | Stop::BadgeKey) => {
                return Err(Error::State);
            }
        };
        for step in steps {
            match step {
                Step::Write(statement) => {
                    run(handler, &statement).await?;
                }
                Step::Badges {
                    account_id,
                    recorded_at,
                    change,
                } => {
                    let read = Statement {
                        sql: BADGES_READ_SQL,
                        values: vec![Some(account_id.clone())],
                    };
                    // The incumbent reads `result.rows[0]?.badges`.
                    let stored = match run(handler, &read).await?.first() {
                        Some(row) => badges(row)?,
                        None => None,
                    };
                    let next = badges_after(stored.as_ref(), &change);
                    run(handler, &badges_write(&account_id, next, &recorded_at)).await?;
                }
            }
        }
        Ok(())
    }
}

/// The stored badge set, parsed as node-postgres parses jsonb.
fn badges(row: &Row) -> Result<Option<Value>, Error> {
    row.try_get::<_, Option<Value>>("badges")
        .map_err(|_| Error::State)
}

/// Runs one planned statement and returns its rows (none for a write).
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("true"));
        assert!(matches!(bind.encode_format(&Type::BOOL), Format::Text));
        assert!(matches!(bind.to_sql(&Type::BOOL, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"true");
        assert!(matches!(
            TextBind(None).to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::BOOL,
            Type::JSONB,
            Type::INT4,
            Type::INT8,
        ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::JSON, Type::TEXT_ARRAY, Type::TIMESTAMP, Type::NUMERIC] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
