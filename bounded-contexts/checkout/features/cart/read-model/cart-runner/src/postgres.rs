use crate::{
    CLAIM, CLAIM_READ, OWNED_TABLES, Plan, REPLAY, STREAM_PREFIXES, Statement, TRUNCATE,
    plan,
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
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Cart, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Cart, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Cart, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Cart, endpoints, owner, stream).await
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
            Type::TEXT | Type::INT4 | Type::NUMERIC | Type::JSONB | Type::TIMESTAMPTZ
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

struct Cart;
impl Projection for Cart {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // A stall is a row the incumbent either stalls on itself (a non-object
        // payload) or applies in a form this port does not build (an array or
        // object bind): stall the group rather than quarantine its stream. A
        // throw is the incumbent's own, which quarantines the stream.
        let planned = match plan(row) {
            Ok(Some(planned)) => planned,
            Ok(None) => return Ok(()),
            Err(outcome) if outcome.stalls() => return Err(Error::State),
            Err(_) => return Err(Error::Handler),
        };
        match planned {
            Plan::Write(statement) => run(handler, &statement).await.map(drop),
            Plan::Claim { source, account } => {
                let source = Some(source);
                run(
                    handler,
                    &Statement {
                        sql: CLAIM,
                        values: vec![source.clone(), Some(account.clone())],
                    },
                )
                .await?;
                let read = prepared(handler, CLAIM_READ, 1).await?;
                let rows = handler
                    .query(
                        &read,
                        &[&TextBind(source.as_deref()) as &(dyn ToSql + Sync)],
                    )
                    .await?;
                // The incumbent throws when the alias was not stored or another
                // account holds it; the fact rolls back with the throw.
                match rows.first().map(|r| r.try_get::<_, String>(1)) {
                    Some(Ok(held)) if held == account => Ok(()),
                    Some(Err(_)) => Err(Error::State),
                    _ => Err(Error::Handler),
                }
            }
        }
    }
}

async fn prepared(
    handler: &mut Handler<'_>,
    sql: &'static str,
    binds: usize,
) -> Result<tokio_postgres::Statement, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params().len() != binds || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    Ok(stmt)
}

async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
    let stmt = prepared(handler, planned.sql, planned.values.len()).await?;
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("[]"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"[]");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::INT4, Type::NUMERIC, Type::TIMESTAMPTZ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::BOOL, Type::INT8, Type::JSON, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
