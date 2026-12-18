use crate::{
    CONSENT_REPLAY, CONSENT_TABLES, CONSENT_TRUNCATE, CURRENT_REPLAY, CURRENT_TABLES,
    CURRENT_TRUNCATE, Group, STREAM_PREFIXES, Statement, Stop, plan,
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
        Group::Consent => postgres::run_once(Consents, endpoints, owner).await,
        Group::CurrentState => postgres::run_once(CurrentStates, endpoints, owner).await,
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
        Group::Consent => postgres::run_fenced(Consents, endpoints, owner).await,
        Group::CurrentState => postgres::run_fenced(CurrentStates, endpoints, owner).await,
    }
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    match group {
        Group::Consent => postgres::recover_fenced(Consents, endpoints, owner, request).await,
        Group::CurrentState => {
            postgres::recover_fenced(CurrentStates, endpoints, owner, request).await
        }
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
        Group::Consent => postgres::retry_fenced(Consents, endpoints, owner, stream).await,
        Group::CurrentState => {
            postgres::retry_fenced(CurrentStates, endpoints, owner, stream).await
        }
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
        matches!(*ty, Type::TEXT | Type::TIMESTAMPTZ | Type::INT8)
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

struct Consents;
impl Projection for Consents {
    const REPLAY: Replay = CONSENT_REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned table.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, CONSENT_TRUNCATE, CONSENT_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, Group::Consent, row).await
    }
}

struct CurrentStates;
impl Projection for CurrentStates {
    const REPLAY: Replay = CURRENT_REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned table.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, CURRENT_TRUNCATE, CURRENT_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, Group::CurrentState, row).await
    }
}

async fn apply(handler: &mut Handler<'_>, group: Group, row: &Fact) -> Result<(), Error> {
    match plan(group, row) {
        Ok(Some(statement)) => run(handler, &statement).await,
        Ok(None) => Ok(()),
        // A throw in the incumbent quarantines the stream on both sides.
        Err(Stop::Poison(_)) => Err(Error::Handler),
        // The incumbent's page read refuses a non-object payload itself:
        // stall the group rather than quarantine its stream.
        Err(Stop::Data) => Err(Error::State),
    }
}

/// Runs one planned write.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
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
    handler.query(&stmt, &refs).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("con_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"con_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
        assert!(TextBind::accepts(&Type::INT8));
        for ty in [
            Type::BOOL,
            Type::INT4,
            Type::JSON,
            Type::JSONB,
            Type::TEXT_ARRAY,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
