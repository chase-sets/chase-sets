use crate::{OFFLINE_SALE, REPLAY, Statement, Step, plan};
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
use tokio_postgres::{
    Row, Statement as PgStatement,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(InventoryInputs, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(InventoryInputs, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(InventoryInputs, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(InventoryInputs, endpoints, owner, stream).await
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
            Type::TEXT | Type::TIMESTAMPTZ | Type::NUMERIC | Type::INT4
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

struct InventoryInputs;
impl Projection for InventoryInputs {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // Only an offline sale reads the stored audit, as the incumbent's
        // `event.audit.forAccountId`; a non-object payload stalls before it.
        let audit = if row.kind == OFFLINE_SALE && row.payload.is_object() {
            Some(handler.source_audit().await?.for_account_id)
        } else {
            None
        };
        // A non-object payload the incumbent's page read refuses itself.
        let Some(steps) = plan(row, audit.as_deref()).map_err(|_| Error::State)? else {
            return Ok(());
        };
        // The handler's statements in its order. A throw after some ran
        // quarantines the stream on both sides and rolls the fact back; a bind
        // this port does not render stalls the group rather than quarantine
        // its stream.
        for step in &steps {
            match step {
                Step::Run(statement) => {
                    run(handler, statement).await?;
                }
                // Economics throws unless the one row's counts are all 1.
                Step::Lot(statement) => {
                    let rows = query(handler, statement).await?;
                    let counted = matches!(rows.as_slice(), [row] if (0..row.len())
                        .all(|i| matches!(row.try_get::<_, &str>(i), Ok("1"))));
                    if !counted {
                        return Err(Error::Handler);
                    }
                }
                Step::Throw(_) => return Err(Error::Handler),
                Step::Stall(_) => return Err(Error::State),
            }
        }
        Ok(())
    }
}

async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
    let stmt = prepare(handler, planned).await?;
    let binds = binds(planned);
    handler.execute(&stmt, &refs(&binds)).await
}

async fn query(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let stmt = prepare(handler, planned).await?;
    let binds = binds(planned);
    handler.query(&stmt, &refs(&binds)).await
}

async fn prepare(handler: &mut Handler<'_>, planned: &Statement) -> Result<PgStatement, Error> {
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

fn refs<'a>(binds: &'a [TextBind<'_>]) -> Vec<&'a (dyn ToSql + Sync)> {
    binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("itm_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"itm_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
        assert!(TextBind::accepts(&Type::NUMERIC));
        assert!(TextBind::accepts(&Type::INT4));
        for ty in [Type::JSONB, Type::INT8, Type::TEXT_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
