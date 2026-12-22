use crate::{
    CATALOG_REPLAY, Group, INVENTORY_REPLAY, MARKETPLACE_REPLAY, STATE_REPLAY, Statement, Stop, plan,
    state::OPERATION_BOUND_SQL,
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

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Catalog => postgres::run_once(Catalog, endpoints, owner).await,
        Group::Inventory => postgres::run_once(Inventory, endpoints, owner).await,
        Group::Marketplace => postgres::run_once(Marketplace, endpoints, owner).await,
        Group::State => postgres::run_once(State, endpoints, owner).await,
    }
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Option<Applied>, Error> {
    match group {
        Group::Catalog => postgres::run_fenced(Catalog, endpoints, owner).await,
        Group::Inventory => postgres::run_fenced(Inventory, endpoints, owner).await,
        Group::Marketplace => postgres::run_fenced(Marketplace, endpoints, owner).await,
        Group::State => postgres::run_fenced(State, endpoints, owner).await,
    }
}

/// One leased step of the group's replay-only reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    match group {
        Group::Catalog => postgres::recover_fenced(Catalog, endpoints, owner, request).await,
        Group::Inventory => postgres::recover_fenced(Inventory, endpoints, owner, request).await,
        Group::Marketplace => {
            postgres::recover_fenced(Marketplace, endpoints, owner, request).await
        }
        Group::State => postgres::recover_fenced(State, endpoints, owner, request).await,
    }
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    match group {
        Group::Catalog => postgres::retry_fenced(Catalog, endpoints, owner, stream).await,
        Group::Inventory => postgres::retry_fenced(Inventory, endpoints, owner, stream).await,
        Group::Marketplace => postgres::retry_fenced(Marketplace, endpoints, owner, stream).await,
        Group::State => postgres::retry_fenced(State, endpoints, owner, stream).await,
    }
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
            Type::TEXT | Type::BOOL | Type::INT4 | Type::INT8 | Type::TIMESTAMPTZ | Type::JSONB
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

macro_rules! facts {
    ($name:ident, $replay:expr) => {
        struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            // context.json: replay-only. The stream-version guards keep each
            // newer fact when a replay re-applies an older one over the kept rows.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, Group::$name, row).await
            }
        }
    };
}
facts!(Catalog, CATALOG_REPLAY);
facts!(Inventory, INVENTORY_REPLAY);
facts!(Marketplace, MARKETPLACE_REPLAY);
facts!(State, STATE_REPLAY);

async fn apply(handler: &mut Handler<'_>, group: Group, row: &Fact) -> Result<(), Error> {
    let statements = plan(group, row).map_err(|stop| match stop {
        // A throw in the incumbent quarantines the stream on both sides.
        Stop::Poison => Error::Handler,
        // A payload the incumbent's page read refuses itself, or a value this
        // port does not coerce: stall the group rather than quarantine its stream.
        Stop::Data | Stop::Coercion(_) => Error::State,
    })?;
    for statement in &statements {
        let rows = run(handler, statement).await?;
        // The incumbent throws unless the operation kept exactly this binding.
        if statement.sql == OPERATION_BOUND_SQL && rows != 1 {
            return Err(Error::Handler);
        }
    }
    Ok(())
}

/// Runs one planned statement and counts the rows it returned.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<usize, Error> {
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
    handler.query(&stmt, &refs).await.map(|rows| rows.len())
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
        for ty in [
            Type::BOOL,
            Type::INT4,
            Type::INT8,
            Type::TIMESTAMPTZ,
            Type::JSONB,
        ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::JSON, Type::NUMERIC, Type::TEXT_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
