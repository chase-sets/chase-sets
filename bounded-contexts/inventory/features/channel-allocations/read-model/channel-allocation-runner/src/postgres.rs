use crate::{REPLAY, STREAM_PREFIXES, statement};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{Applied, Endpoint, Endpoints, Error, Receipt};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Allocation, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Allocation, endpoints, owner).await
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
            Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ | Type::INT8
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

struct Allocation;
impl Projection for Allocation {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // Each refusal is a row the incumbent either stalls on itself (a
        // non-object payload) or applies in a form this port does not build
        // (an array bind): stall the group rather than quarantine its stream.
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
        handler.execute(&stmt, &refs).await?;
        Ok(())
    }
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
        assert!(!TextBind::accepts(&Type::INT4));
    }
}
