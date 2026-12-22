use crate::{RECIPIENT_SQL, REPLAY, STREAM_PREFIXES, Statement, Stop, lookup, plan, recipient};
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
use chrono::{SecondsFormat, Utc};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Source and target are Payments' database, control the group lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Emails, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Emails, endpoints, owner).await
}

/// One leased step of the group's replay-only recovery (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Emails, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Emails, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The parameter types PostgreSQL infers for the enqueue, in order. The
/// statement is refused unless the server infers exactly these.
pub const PARAMS: [Type; 15] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::INT8,
    Type::TIMESTAMPTZ,
    Type::TEXT,
    Type::INT4,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
];

/// The type PostgreSQL infers for the recipient read's order ids.
pub const RECIPIENT_PARAMS: [Type; 1] = [Type::TEXT_ARRAY];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses the order ids, the position, the attempts and the
/// times exactly as it parses the incumbent's (a malformed time fails on both
/// sides).
#[derive(Debug)]
struct TextBind<'a>(&'a str);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        PARAMS.contains(ty) || RECIPIENT_PARAMS.contains(ty)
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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or a value this port does not
/// render, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::Unrendered(_) => Error::State,
    }
}

/// The outbox clock's `new Date().toISOString()`.
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

struct Emails;
impl Projection for Emails {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // Payments' context.json declares no group for this projection, so its
    // recovery replays without clearing anything. A replayed delivery upserts
    // the same outbox row, keeping a sent one's message and schedule.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(ids) = lookup(row).map_err(stopped)? else {
            return Ok(());
        };
        let (email, account) = read_recipient(handler, &ids).await?;
        let Some(email) = recipient(email.as_deref()) else {
            return Ok(());
        };
        let statement = plan(row, &email, account.as_deref(), &now()).map_err(stopped)?;
        run(handler, &statement).await.map(drop)
    }
}

/// The first order input with a buyer email, as the incumbent reads it inside
/// the handler's transaction: its email and account, or neither.
async fn read_recipient(
    handler: &mut Handler<'_>,
    ids: &str,
) -> Result<(Option<String>, Option<String>), Error> {
    let stmt = handler.prepare(RECIPIENT_SQL).await?;
    if stmt.params() != RECIPIENT_PARAMS
        || stmt.columns().len() != 2
        || stmt.columns().iter().any(|c| *c.type_() != Type::TEXT)
    {
        return Err(Error::State);
    }
    let rows = handler.query(&stmt, &[&TextBind(ids)]).await?;
    match rows.first() {
        None => Ok((None, None)),
        Some(row) => Ok((
            row.try_get(0).map_err(|_| Error::Database)?,
            row.try_get(1).map_err(|_| Error::Database)?,
        )),
    }
}

async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params() != PARAMS || planned.values.len() != PARAMS.len() {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned.values.iter().map(|v| TextBind(v)).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text() {
        let mut out = BytesMut::new();
        let bind = TextBind("2026-12-01T00:00:00.000Z");
        assert!(matches!(
            bind.encode_format(&Type::TIMESTAMPTZ),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TIMESTAMPTZ, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"2026-12-01T00:00:00.000Z");
        for ty in PARAMS.iter().chain(&RECIPIENT_PARAMS) {
            assert!(TextBind::accepts(ty));
        }
        for ty in [Type::JSONB, Type::NUMERIC, Type::BOOL, Type::INT8_ARRAY] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn the_clock_renders_as_to_iso_string() {
        let at = now();
        assert_eq!(at.len(), 24, "{at}");
        assert!(at.ends_with('Z'), "{at}");
        assert_eq!(&at[19..20], ".");
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("orderIds")), Error::Handler));
        for stall in [Stop::Data, Stop::Unrendered("orderIds")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
