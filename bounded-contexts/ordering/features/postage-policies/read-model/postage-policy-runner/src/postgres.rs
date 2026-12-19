use crate::{EXISTING_SQL, Plan, REPLAY, STREAM_PREFIXES, Statement, Stop, plan};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, row::node_row},
    recovery::Reset,
};
use serde_json::Value;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Policies, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Policies, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Policies, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Policies, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ)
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

struct Policies;
impl Projection for Policies {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let planned = match plan(row) {
            Ok(Some(planned)) => planned,
            Ok(None) => return Ok(()),
            // A throw in the incumbent quarantines the stream on both sides.
            Err(Stop::Poison(_)) => return Err(Error::Handler),
            // A row the incumbent stalls on itself (a non-object payload), or
            // a bind this port does not render: stall the group rather than
            // quarantine its stream.
            Err(Stop::Data | Stop::Bind(_)) => return Err(Error::State),
        };
        match planned {
            Plan::Write(statements) => {
                for statement in &statements {
                    run(handler, statement).await?;
                }
            }
            Plan::Transition {
                policy,
                update,
                history,
            } => {
                let stmt = handler.prepare(EXISTING_SQL).await?;
                let rows = {
                    let bind = TextBind(policy.as_deref());
                    if stmt.params().len() != 1 || !TextBind::accepts(&stmt.params()[0]) {
                        return Err(Error::State);
                    }
                    handler.query(&stmt, &[&bind]).await?
                };
                // The read precedes the update, as the incumbent's does.
                run(handler, &update).await?;
                // policy_id is the page's key, so at most one row.
                let existing = match rows.as_slice() {
                    [] => None,
                    [row] => Some(node_row(row)?),
                    _ => return Err(Error::State),
                };
                if let Some(page) = existing {
                    let time = |key: &str| match page.get(key) {
                        Some(Value::String(at)) => Ok(Some(at.clone())),
                        Some(Value::Null) => Ok(None),
                        _ => Err(Error::State),
                    };
                    let payload = page.get("payload").ok_or(Error::State)?;
                    let statement = history
                        .history(payload, time("effective_from")?, time("effective_until")?)
                        .map_err(|_| Error::State)?;
                    run(handler, &statement).await?;
                }
            }
        }
        Ok(())
    }
}

async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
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
    handler.execute(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("2026-12-01T00:00:00.000Z"));
        assert!(matches!(
            bind.encode_format(&Type::TIMESTAMPTZ),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TIMESTAMPTZ, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"2026-12-01T00:00:00.000Z");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [
            Type::BOOL,
            Type::INT8,
            Type::INT4,
            Type::TEXT_ARRAY,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
