use crate::{OWNED_TABLES, Plan, REPLAY, STREAM_PREFIXES, Statement, Step, Stop, TRUNCATE, plan};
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
use tokio_postgres::types::{Format, IsNull, Json, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(SharedPages, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(SharedPages, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(SharedPages, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(SharedPages, endpoints, owner, stream).await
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
            Type::TEXT | Type::TIMESTAMPTZ | Type::INT4 | Type::JSONB | Type::BOOL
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

struct SharedPages;
impl Projection for SharedPages {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its three owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let planned = match plan(row) {
            Ok(Some(planned)) => planned,
            Ok(None) => return Ok(()),
            // A row the incumbent stalls on itself (a non-object payload), or
            // a value this port does not render (an array or object bind):
            // stall the group rather than quarantine its stream.
            Err(Stop::Data | Stop::Bind(_)) => return Err(Error::State),
        };
        match planned {
            Plan::Steps(steps) => {
                for step in steps {
                    match step {
                        Step::Write(statement) => {
                            run(handler, &statement).await?;
                        }
                        // A throw in the incumbent quarantines the stream on
                        // both sides; the writes before it roll back with the fact.
                        Step::Throw => return Err(Error::Handler),
                    }
                }
            }
            Plan::Removal { delete, update } => {
                // `removed.rows.length > 0`: the delete returns each row it removed.
                let deleted = run(handler, &delete).await?;
                run(handler, &update.statement(deleted > 0)).await?;
            }
            Plan::Reorder { read, update } => {
                let rows = query(handler, &read).await?;
                let current = rows.first().map(ordered_line_ids).transpose()?;
                run(handler, &update.statement(current.as_ref())).await?;
            }
        }
        Ok(())
    }
}

/// The stored order as node-postgres parses the jsonb column.
fn ordered_line_ids(row: &Row) -> Result<Value, Error> {
    if row.len() != 1 || *row.columns()[0].type_() != Type::JSONB {
        return Err(Error::State);
    }
    row.try_get::<_, Json<Value>>(0)
        .map(|json| json.0)
        .map_err(|_| Error::State)
}

async fn prepared(
    handler: &Handler<'_>,
    planned: &Statement,
) -> Result<tokio_postgres::Statement, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    Ok(stmt)
}

fn binds(planned: &Statement) -> Vec<TextBind<'_>> {
    planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect()
}

async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
    let stmt = prepared(handler, planned).await?;
    let binds = binds(planned);
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await
}

async fn query(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let stmt = prepared(handler, planned).await?;
    let binds = binds(planned);
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("list_1"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"list_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::BOOL, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::INT4,
            Type::JSONB,
            Type::BOOL,
        ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::JSON, Type::INT8, Type::TEXT_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
