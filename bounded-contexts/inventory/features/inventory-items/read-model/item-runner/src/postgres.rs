use crate::{
    REPLAY, RESET_CHILDREN, RESET_DELETE, RESET_LOCK, RESET_MISSING, STREAM_PREFIXES, statement,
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
    postgres::run_once(Items, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Items, endpoints, owner).await
}

/// One leased step of the group's reset and replay (see the shared runner's
/// `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Items, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Items, endpoints, owner, stream).await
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
            Type::TEXT | Type::INT4 | Type::INT8 | Type::NUMERIC | Type::JSONB | Type::TIMESTAMPTZ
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

struct Items;
impl Projection for Items {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: truncate-owned-tables, which Inventory's linked reset
    // replaces with a locked delete guarded by its dependents and the stored
    // creations' storage locations.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        let lock = handler.prepare(RESET_LOCK).await?;
        handler.execute(&lock, &[]).await?;
        let children = handler.prepare(RESET_CHILDREN).await?;
        let missing = handler.prepare(RESET_MISSING).await?;
        // The incumbent refuses this reset while a hold or restock decision
        // exists, or while a stored creation names a missing storage location;
        // the native recovery stalls without deleting.
        if !handler.query(&children, &[]).await?.is_empty()
            || !handler.query(&missing, &[]).await?.is_empty()
        {
            return Err(Error::State);
        }
        let delete = handler.prepare(RESET_DELETE).await?;
        handler.execute(&delete, &[]).await?;
        Ok(())
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // Each refusal is a row the incumbent either stalls on itself (a
        // non-object payload) or applies in a form this port does not build
        // (an array or object bind): stall the group rather than quarantine
        // its stream.
        let Some(planned) = statement(row).map_err(|_| Error::State)? else {
            return Ok(());
        };
        let stmt = handler.prepare(planned.sql).await?;
        if stmt.params().len() != planned.values.len()
            || !stmt.params().iter().all(TextBind::accepts)
        {
            return Err(Error::State);
        }
        let binds: Vec<TextBind<'_>> = planned
            .values
            .iter()
            .map(|v| TextBind(v.as_deref()))
            .collect();
        let refs: Vec<&(dyn ToSql + Sync)> =
            binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
        match planned.retry {
            // A creation whose storage location is missing waits for the location projection.
            Some(retry) => handler.execute_or_retry(&stmt, &refs, retry).await?,
            None => handler.execute(&stmt, &refs).await?,
        };
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("{}"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"{}");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::INT8));
        assert!(!TextBind::accepts(&Type::BOOL));
        assert!(TextBind::accepts(&Type::NUMERIC));
        assert!(!TextBind::accepts(&Type::FLOAT8));
    }
}
