use crate::{
    COUNT_CLAIMS_SQL, Group, LOCK_CAPACITY_SQL, ORDER_REPLAY, ORDER_STREAM_PREFIXES, Release,
    SEED_CAPACITY_SQL, SHIPMENT_REPLAY, Statement, Stop, plan, signal, signal_stream,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
};
use tokio_postgres::{
    Row,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Orders => postgres::run_once(Orders, endpoints, owner).await,
        Group::Shipments => postgres::run_once(Shipments, endpoints, owner).await,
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
        Group::Orders => postgres::run_fenced(Orders, endpoints, owner).await,
        Group::Shipments => postgres::run_fenced(Shipments, endpoints, owner).await,
    }
}

/// One leased step of the group's replay-only recovery (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    match group {
        Group::Orders => postgres::recover_fenced(Orders, endpoints, owner, request).await,
        Group::Shipments => postgres::recover_fenced(Shipments, endpoints, owner, request).await,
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
        Group::Orders => postgres::retry_fenced(Orders, endpoints, owner, stream).await,
        Group::Shipments => postgres::retry_fenced(Shipments, endpoints, owner, stream).await,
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
            Type::TEXT
                | Type::NUMERIC
                | Type::INT4
                | Type::INT8
                | Type::BOOL
                | Type::JSONB
                | Type::TIMESTAMPTZ
                | Type::TEXT_ARRAY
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

/// A throw in the incumbent quarantines the stream on both sides. A fact it
/// refuses to read, or a bind this port does not build, stalls the group.
pub fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Coercion(_) => Error::State,
    }
}

macro_rules! pages {
    ($name:ident, $replay:expr, $streams:expr) => {
        /// Public so the host's registry reads that this group signals.
        pub struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const STREAM_PREFIXES: &'static [&'static str] = $streams;
            // context.json: replay-only. A replay re-applies each fact over the
            // kept rows, and a claim already released signals nothing again.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            // The end of an Open Order appends the seller's signal.
            const SIGNALS: bool = true;
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, Group::$name, row).await
            }
        }
    };
}
pages!(Orders, ORDER_REPLAY, ORDER_STREAM_PREFIXES);
pages!(Shipments, SHIPMENT_REPLAY, &[]);

async fn apply(handler: &mut Handler<'_>, group: Group, row: &Fact) -> Result<(), Error> {
    let Some(plan) = plan(group, row).map_err(stopped)? else {
        return Ok(());
    };
    let mut rows = Vec::new();
    for statement in &plan.statements {
        rows = run(handler, statement).await?;
    }
    match plan.release {
        Some(release) => end_open_order(handler, &release, &rows).await,
        None => Ok(()),
    }
}

/// `releaseSellerOrderCapacityClaim`, then the signal of the seller whose claim
/// it released.
async fn end_open_order(
    handler: &mut Handler<'_>,
    release: &Release,
    ended: &[Row],
) -> Result<(), Error> {
    let Some(statement) = release.statement(first(ended)?) else {
        return Ok(());
    };
    let released = run(handler, &statement).await?;
    match first::<String>(&released)?.filter(|seller| !seller.is_empty()) {
        Some(seller) => reconcile_capacity(handler, &seller).await,
        None => Ok(()),
    }
}

/// `reconcileAndSignalSellerCapacity` with no governed source: the seller's
/// capacity row locked, its open claims counted, and the crossing appended when
/// its signal does not already say so.
pub async fn reconcile_capacity(handler: &mut Handler<'_>, seller: &str) -> Result<(), Error> {
    let seller_bind = |sql| Statement {
        sql,
        values: vec![Some(seller.to_owned())],
    };
    run(handler, &seller_bind(SEED_CAPACITY_SQL)).await?;
    let cap: Option<i32> = first(&run(handler, &seller_bind(LOCK_CAPACITY_SQL)).await?)?;
    let at_capacity = match cap {
        None => false,
        Some(cap) => {
            let open = first(&run(handler, &seller_bind(COUNT_CLAIMS_SQL)).await?)?;
            open.unwrap_or(0) >= cap
        }
    };
    let stream = signal_stream(seller);
    let history = handler.target_stream(&stream).await?;
    let Some((kind, payload)) = signal(&history, seller, at_capacity).map_err(stopped)? else {
        return Ok(());
    };
    let loaded = history.last().map_or(0, |event| event.version);
    let context = handler.source_context().await?;
    handler
        .append(&context, &stream, loaded, &[Decided { kind, payload }])
        .await
}

/// The first row's only column, `None` for no row or NULL.
fn first<T>(rows: &[Row]) -> Result<Option<T>, Error>
where
    T: for<'a> tokio_postgres::types::FromSql<'a>,
{
    rows.first()
        .map_or(Ok(None), |row| row.try_get(0).map_err(|_| Error::State))
}

/// Runs the planned statement in the pass's transaction.
pub async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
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

/// `run` for a write whose answer nothing here reads.
pub async fn write(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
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
    handler.write(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("4.50"));
        assert!(matches!(bind.encode_format(&Type::NUMERIC), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::NUMERIC, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"4.50");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [
            Type::TEXT,
            Type::NUMERIC,
            Type::INT4,
            Type::INT8,
            Type::BOOL,
            Type::JSONB,
            Type::TIMESTAMPTZ,
            Type::TEXT_ARRAY,
        ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::INT2, Type::JSON] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Coercion("orderId")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn both_groups_signal_and_neither_is_a_reaction() {
        const {
            assert!(Orders::SIGNALS && Shipments::SIGNALS);
            assert!(!Orders::REACTION && !Shipments::REACTION);
        }
        assert_eq!(Orders::STREAM_PREFIXES, ORDER_STREAM_PREFIXES);
        assert!(Shipments::STREAM_PREFIXES.is_empty());
    }
}
