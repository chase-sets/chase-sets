use crate::{
    Bind, FULFILLMENT_REPLAY, Group, ORDERING_REPLAY, Refusal, SUPPORT_REPLAY, Statement, plan,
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

macro_rules! entry_points {
    ($($group:ident => $projection:ident $replay:ident),*) => {
        /// The replay contract the group's entry points run, from the same
        /// mapping they dispatch on, so a host can attest exactly what it runs.
        pub const fn replay(group: Group) -> &'static Replay {
            match group { $(Group::$group => &<$projection as Projection>::REPLAY),* }
        }
        pub async fn run_once(group: Group, endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
            match group { $(Group::$group => postgres::run_once($projection, endpoints, owner).await),* }
        }
        /// None means contention. The receipt is returned only once the drain
        /// and the lease release are confirmed (see the shared runner's `run_fenced`).
        pub async fn run_fenced(group: Group, endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
            match group { $(Group::$group => postgres::run_fenced($projection, endpoints, owner).await),* }
        }
        /// One leased step of the group's replay-only reset and replay (see the
        /// shared runner's `recover_fenced`).
        pub async fn recover_fenced(
            group: Group,
            endpoints: Endpoints<'_>,
            owner: &str,
            request: Request,
        ) -> Result<Option<Recovered>, Error> {
            match group { $(Group::$group => postgres::recover_fenced($projection, endpoints, owner, request).await),* }
        }
        /// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
        pub async fn retry_fenced(
            group: Group,
            endpoints: Endpoints<'_>,
            owner: &str,
            stream: &str,
        ) -> Result<Option<Retried>, Error> {
            match group { $(Group::$group => postgres::retry_fenced($projection, endpoints, owner, stream).await),* }
        }
        $(struct $projection;
        impl Projection for $projection {
            const REPLAY: Replay = $replay;
            // context.json: replay-only. A replay applies each report again over
            // the kept rows, which come out the same.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                match plan(Group::$group, row).map_err(stalled)? {
                    Some(statement) => write(handler, &statement).await,
                    None => Ok(()),
                }
            }
        })*
    };
}
entry_points!(
    Fulfillment => ShipmentHolds FULFILLMENT_REPLAY,
    Ordering => OrderDisputes ORDERING_REPLAY,
    Support => SupportDisputes SUPPORT_REPLAY
);

/// The incumbent stalls on the first kind itself, and this port does not follow it on the second:
/// the group stalls rather than quarantine the stream.
fn stalled(_: Refusal) -> Error {
    Error::State
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind, so PostgreSQL parses it
/// for the placeholder's type exactly as it parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::TIMESTAMPTZ | Type::NUMERIC)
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

/// Runs the write planned for a fact in the transaction it is applied in, refusing a placeholder of
/// another type.
pub async fn write(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let statement = handler.prepare(planned.sql).await?;
    if statement.params().len() != planned.values.len() {
        return Err(Error::State);
    }
    let mut params: Vec<Box<dyn ToSql + Sync + '_>> = Vec::new();
    for (value, ty) in planned.values.iter().zip(statement.params()) {
        params.push(match value {
            Bind::Text(text) if TextBind::accepts(ty) => Box::new(TextBind(text.as_deref())),
            Bind::Texts(texts) if *ty == Type::TEXT_ARRAY => Box::new(texts),
            _ => return Err(Error::State),
        });
    }
    let params: Vec<&(dyn ToSql + Sync)> = params.iter().map(|param| param.as_ref()).collect();
    handler.execute(&statement, &params).await?;
    Ok(())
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
        for ty in [Type::TEXT, Type::TIMESTAMPTZ, Type::NUMERIC] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::TEXT_ARRAY, Type::JSONB, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
