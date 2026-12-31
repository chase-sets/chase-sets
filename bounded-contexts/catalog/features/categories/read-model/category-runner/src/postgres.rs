use crate::{REPLAY, STREAM_PREFIXES, Statement, Stop, plan};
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
    postgres::run_once(Categories, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Categories, endpoints, owner).await
}

/// One leased step of the group's reset and replay (see the shared runner's
/// `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Categories, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Categories, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The upsert's and the revised update's placeholder types as PostgreSQL
/// infers them from the table.
const CATEGORY_PARAMS: [Type; 10] = [
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::TEXT,
    Type::INT4,
    Type::JSONB,
    Type::TIMESTAMPTZ,
];
/// A status update's.
const STATUS_PARAMS: [Type; 2] = [Type::TEXT, Type::TIMESTAMPTZ];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's (an order or time it cannot parse fails on both
/// sides).
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::JSONB | Type::INT4 | Type::TIMESTAMPTZ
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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or one this port does not build,
/// stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) | Stop::ForeignLocale => Error::State,
    }
}

struct Categories;
impl Projection for Categories {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // Catalog lists no group for this projection: no owned tables and no
    // reset of its own, so a replay re-applies each fact over the kept rows,
    // as the incumbent's default reset does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(planned) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        run(handler, &planned).await
    }
}

/// Runs the planned statement, refusing a placeholder of another type.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let stmt = handler.prepare(planned.sql).await?;
    let expected: &[Type] = if planned.values.len() == CATEGORY_PARAMS.len() {
        &CATEGORY_PARAMS
    } else {
        &STATUS_PARAMS
    };
    if stmt.params() != expected || planned.values.len() != expected.len() {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CREATED_SQL, REVISED_SQL};

    #[test]
    fn every_placeholder_of_a_category_has_its_type() {
        let last = CATEGORY_PARAMS.len();
        for sql in [CREATED_SQL, REVISED_SQL] {
            assert!(sql.contains(&format!("${last}")));
            assert!(!sql.contains(&format!("${}", last + 1)));
        }
    }

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("3"));
        assert!(matches!(bind.encode_format(&Type::INT4), Format::Text));
        assert!(matches!(bind.to_sql(&Type::INT4, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"3");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in CATEGORY_PARAMS.iter().chain(&STATUS_PARAMS) {
            assert!(TextBind::accepts(ty));
        }
        for ty in [
            Type::BOOL,
            Type::INT8,
            Type::JSON,
            Type::TEXT_ARRAY,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_poisoning_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::ArrayBind("key"),
            Stop::ObjectBind("key"),
            Stop::ForeignLocale,
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
