use crate::{Bind, Context, STREAM_PREFIX, Statement, plan};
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
use std::marker::PhantomData;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Source and target are the context's own database; control holds the lease.
pub async fn run_once<C: Context>(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Documents::<C>::new(), endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced<C: Context>(
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Documents::<C>::new(), endpoints, owner).await
}

/// One leased step of the group's reset and replay (see `recover_fenced`).
pub async fn recover_fenced<C: Context>(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Documents::<C>::new(), endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`).
pub async fn retry_fenced<C: Context>(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Documents::<C>::new(), endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// A string the incumbent binds for a `timestamptz` or `::jsonb` placeholder.
/// Sent in text format, PostgreSQL parses it exactly as it parses the
/// incumbent's bind; no client-side parser can disagree.
#[derive(Debug)]
struct TextParameter<'a>(&'a str);

impl ToSql for TextParameter<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TIMESTAMPTZ | Type::JSONB)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        out.extend_from_slice(self.0.as_bytes());
        Ok(IsNull::No)
    }
    to_sql_checked!();
}

/// SQL NULL for any placeholder the incumbent binds null or undefined to.
#[derive(Debug)]
struct Null;

impl ToSql for Null {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::TIMESTAMPTZ | Type::JSONB)
    }
    fn to_sql(&self, _: &Type, _: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(IsNull::Yes)
    }
    to_sql_checked!();
}

type Param<'a> = Box<dyn ToSql + Sync + 'a>;

/// Binds a planned value to the type the server inferred for its placeholder.
/// Any other pairing is a plan the incumbent never issued.
fn bind<'a>(value: &'a Bind<'a>, ty: &Type) -> Result<Param<'a>, Error> {
    Ok(match (value, ty) {
        (Bind::Null, &Type::TEXT | &Type::TIMESTAMPTZ | &Type::JSONB) => Box::new(Null),
        (Bind::Text(s), &Type::TEXT) => Box::new(*s),
        (Bind::Text(s), &Type::TIMESTAMPTZ) => Box::new(TextParameter(s)),
        (Bind::Json(s), &Type::JSONB) => Box::new(TextParameter(s)),
        (Bind::Version(v), &Type::INT8) => Box::new(*v),
        _ => return Err(Error::State),
    })
}

struct Documents<C>(PhantomData<C>);
impl<C> Documents<C> {
    fn new() -> Self {
        Self(PhantomData)
    }
}

impl<C: Context> Projection for Documents<C> {
    const REPLAY: Replay = C::REPLAY;
    // context.json: platform-policy-document-projection resets by replay alone;
    // a document row moves only to a higher stream version.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const STREAM_PREFIXES: &'static [&'static str] = &[STREAM_PREFIX];
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // Every refusal is a fact the incumbent may apply or stalls on itself:
        // stall the group rather than quarantine its stream.
        let Some(statements) = plan(row).map_err(|_| Error::State)? else {
            return Ok(());
        };
        write(handler, &statements).await
    }
}

/// Runs the statements planned for a fact in the transaction it is applied in.
pub async fn write(handler: &Handler<'_>, statements: &[Statement<'_>]) -> Result<(), Error> {
    for planned in statements {
        let stmt = handler.prepare(planned.sql).await?;
        if stmt.params().len() != planned.values.len() {
            return Err(Error::State);
        }
        let params = planned
            .values
            .iter()
            .zip(stmt.params())
            .map(|(value, ty)| bind(value, ty))
            .collect::<Result<Vec<_>, _>>()?;
        let refs: Vec<&(dyn ToSql + Sync)> = params.iter().map(|p| p.as_ref()).collect();
        handler.execute(&stmt, &refs).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_only_the_pairings_the_incumbent_issues() {
        for (value, ty) in [
            (Bind::Null, Type::TEXT),
            (Bind::Null, Type::TIMESTAMPTZ),
            (Bind::Null, Type::JSONB),
            (Bind::Text("a"), Type::TEXT),
            (Bind::Text("2026-01-01T00:00:00.000Z"), Type::TIMESTAMPTZ),
            (Bind::Json("{}".into()), Type::JSONB),
            (Bind::Version(3), Type::INT8),
        ] {
            assert!(bind(&value, &ty).is_ok(), "{value:?} {ty}");
        }
        for (value, ty) in [
            (Bind::Null, Type::INT8),
            (Bind::Text("a"), Type::JSONB),
            (Bind::Text("3"), Type::INT8),
            (Bind::Json("1".into()), Type::TEXT),
            (Bind::Version(3), Type::INT4),
            (Bind::Version(3), Type::TEXT),
        ] {
            assert_eq!(
                bind(&value, &ty).err(),
                Some(Error::State),
                "{value:?} {ty}"
            );
        }
    }

    #[test]
    fn text_parameters_are_sent_as_the_incumbent_text() {
        let mut out = BytesMut::new();
        let p = TextParameter("2026-01-01 00:00:00+00");
        assert!(matches!(p.encode_format(&Type::TIMESTAMPTZ), Format::Text));
        assert!(matches!(
            p.to_sql(&Type::TIMESTAMPTZ, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"2026-01-01 00:00:00+00");
        assert!(!TextParameter::accepts(&Type::TEXT));
        assert!(matches!(
            Null.to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
    }
}
