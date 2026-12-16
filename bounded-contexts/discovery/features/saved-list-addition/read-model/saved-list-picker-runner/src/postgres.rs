use crate::{
    REPLAY,
    envelope::{event, statement},
};
use bytes::BytesMut;
use chase_sets_discovery_saved_list_picker_projection::Bind;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, Receipt, Recovered,
    Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub struct Endpoints<'a> {
    pub collections: Endpoint<'a>,
    pub discovery: Endpoint<'a>,
    pub control: Endpoint<'a>,
}

impl<'a> From<Endpoints<'a>> for postgres::Endpoints<'a> {
    fn from(endpoints: Endpoints<'a>) -> Self {
        Self {
            source: endpoints.collections,
            target: endpoints.discovery,
            control: endpoints.control,
        }
    }
}

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Picker, endpoints.into(), owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Picker, endpoints.into(), owner).await
}

/// One leased step of the group's reset and replay (see `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Picker, endpoints.into(), owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Picker, endpoints.into(), owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// A timestamp the incumbent binds as the fact's own string. Sent in text
/// format, PostgreSQL parses it exactly as it parses the incumbent's bind;
/// no client-side parser can disagree. A string without an offset reads in the
/// session time zone, which neither runner sets (stored facts carry `Z`).
#[derive(Debug)]
struct TextTimestamp<'a>(&'a str);

impl ToSql for TextTimestamp<'_> {
    fn accepts(ty: &Type) -> bool {
        *ty == Type::TIMESTAMPTZ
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

type Param<'a> = Box<dyn ToSql + Sync + 'a>;

/// Binds a planned value to the type the server inferred for its placeholder.
/// Any other pairing is a plan the incumbent never issued.
fn bind<'a>(value: &Bind<'a>, ty: &Type) -> Result<Param<'a>, Error> {
    Ok(match (value, ty) {
        (Bind::Text(s), &Type::TEXT) => Box::new(*s),
        (Bind::Text(s), &Type::TIMESTAMPTZ) => Box::new(TextTimestamp(s)),
        (Bind::Int(i), &Type::INT4) => Box::new(*i),
        _ => return Err(Error::State),
    })
}

struct Picker;
impl Projection for Picker {
    const REPLAY: Replay = REPLAY;
    // context.json: discovery-saved-list-picker-projection resets by replay alone.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let event = event(row).map_err(|_| Error::Handler)?;
        let Some(planned) = statement(&event).map_err(|_| Error::Handler)? else {
            return Ok(());
        };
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
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_only_the_pairings_the_incumbent_issues() {
        assert!(bind(&Bind::Text("a"), &Type::TEXT).is_ok());
        assert!(bind(&Bind::Text("2026-01-01T00:00:00Z"), &Type::TIMESTAMPTZ).is_ok());
        assert!(bind(&Bind::Int(3), &Type::INT4).is_ok());
        for (value, ty) in [
            (Bind::Text("3"), Type::INT4),
            (Bind::Int(3), Type::TEXT),
            (Bind::Int(3), Type::TIMESTAMPTZ),
            (Bind::Text("a"), Type::JSONB),
        ] {
            assert_eq!(bind(&value, &ty).err(), Some(Error::State));
        }
    }

    #[test]
    fn a_timestamp_is_sent_as_the_fact_text() {
        let mut out = BytesMut::new();
        let ts = TextTimestamp("2026-01-01 00:00:00+00");
        assert!(matches!(ts.encode_format(&Type::TIMESTAMPTZ), Format::Text));
        assert!(matches!(
            ts.to_sql(&Type::TIMESTAMPTZ, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"2026-01-01 00:00:00+00");
        assert!(!TextTimestamp::accepts(&Type::TEXT));
    }
}
