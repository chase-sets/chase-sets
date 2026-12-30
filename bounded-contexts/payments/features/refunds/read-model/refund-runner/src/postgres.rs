use crate::{
    FAILED_SQL, ISSUED_SQL, REPLAY, REQUESTED_SQL, STREAM_PREFIXES, Statement, Stop, plan,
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
    postgres::run_once(Refunds, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Refunds, endpoints, owner).await
}

/// One leased step of the group's replay-only recovery (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Refunds, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Refunds, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// Each statement's placeholder types as PostgreSQL infers them from
/// `payments_refund_pages`, in placeholder order.
fn placeholders(sql: &str) -> Option<&'static [Type]> {
    const REQUESTED: [Type; 16] = [
        Type::TEXT,
        Type::TEXT,
        Type::JSONB,
        Type::NUMERIC,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::NUMERIC,
        Type::NUMERIC,
        Type::TEXT,
        Type::TEXT,
        Type::TIMESTAMPTZ,
        Type::INT8,
    ];
    const ISSUED: [Type; 6] = [
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TIMESTAMPTZ,
        Type::INT8,
        Type::NUMERIC,
    ];
    const FAILED: [Type; 6] = [
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TEXT,
        Type::TIMESTAMPTZ,
        Type::INT8,
    ];
    match sql {
        REQUESTED_SQL => Some(&REQUESTED),
        ISSUED_SQL => Some(&ISSUED),
        FAILED_SQL => Some(&FAILED),
        _ => None,
    }
}

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        [
            Type::TEXT,
            Type::JSONB,
            Type::NUMERIC,
            Type::TIMESTAMPTZ,
            Type::INT8,
        ]
        .contains(ty)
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

/// Every stop stalls the group: the incumbent never throws over a parsed
/// object payload, so only PostgreSQL's rejection quarantines a stream.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) => Error::State,
    }
}

struct Refunds;
impl Projection for Refunds {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json declares no group for this projection, so the incumbent's
    // implicit group owns no table and resets by replay alone.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match plan(row).map_err(stopped)? {
            Some(statement) => run(handler, &statement).await,
            None => Ok(()),
        }
    }
}

/// Runs the planned statement in the pass's transaction.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let expected = placeholders(planned.sql).ok_or(Error::State)?;
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params() != expected || planned.values.len() != expected.len() {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("rfd_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"rfd_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for sql in [REQUESTED_SQL, ISSUED_SQL, FAILED_SQL] {
            assert!(placeholders(sql).unwrap().iter().all(TextBind::accepts));
        }
        assert!(placeholders("SELECT 1").is_none());
        for ty in [Type::BOOL, Type::INT4, Type::JSON, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn every_stop_stalls() {
        for stall in [
            Stop::Data,
            Stop::ArrayBind("amount"),
            Stop::ObjectBind("amount"),
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
