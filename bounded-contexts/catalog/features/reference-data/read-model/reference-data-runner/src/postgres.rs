use crate::{
    PROJECTION, RECORD_CREATED_SQL, RECORD_REVISED_SQL, RECORD_STATUS_SQL, REPLAY, STREAM_PREFIXES,
    Statement, Stop, TYPE_CREATED_SQL, TYPE_REVISED_SQL, TYPE_STATUS_SQL, catalog_topic,
    invalidation, plan,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        realtime::{self, Patch},
    },
    recovery::Reset,
};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(ReferenceData, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ReferenceData, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ReferenceData, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ReferenceData, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// A reference type's upsert and update, as PostgreSQL infers their
/// placeholders from the table: id, key, texts, attribute keys and time.
const TYPE_PARAMS: [Type; 8] = [
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TIMESTAMPTZ,
];
/// A reference record's: id, type key, key, texts, attributes,
/// relationships and time.
const RECORD_PARAMS: [Type; 10] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::JSONB,
    Type::TIMESTAMPTZ,
];
/// A status update's.
const STATUS_PARAMS: [Type; 3] = [Type::TEXT, Type::TEXT, Type::TIMESTAMPTZ];

/// The placeholder types of a planned statement.
fn params(sql: &str) -> Option<&'static [Type]> {
    Some(match sql {
        TYPE_CREATED_SQL | TYPE_REVISED_SQL => &TYPE_PARAMS,
        RECORD_CREATED_SQL | RECORD_REVISED_SQL => &RECORD_PARAMS,
        TYPE_STATUS_SQL | RECORD_STATUS_SQL => &STATUS_PARAMS,
        _ => return None,
    })
}

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's (a boolean or time it cannot parse fails on both
/// sides).
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ)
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

struct ReferenceData;
impl Projection for ReferenceData {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // Catalog declares no group for this projection; the runtime's local
    // group has no owned tables or reset strategy, so its reset clears
    // nothing. Replay-only matches it: a replay re-applies each fact over the
    // kept rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(planned) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        run(handler, &planned).await?;
        // The fact's wrapper records its patch after the handler, in the
        // same transaction, whether or not the write matched a row.
        let (key, topic, patch) = invalidation(row);
        let topics = [topic];
        realtime::record_with(
            handler,
            &Patch {
                source_global_position: row.position,
                projection_name: PROJECTION,
                patch_key: &key,
                topics: &topics,
                recorded_at: &row.recorded_at,
                patch: &patch,
            },
            catalog_topic,
        )
        .await
    }
}

/// Runs the planned statement, refusing a placeholder of another type.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let stmt = handler.prepare(planned.sql).await?;
    let expected = params(planned.sql).ok_or(Error::State)?;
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

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("[\"c\"]"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"[\"c\"]");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in TYPE_PARAMS
            .iter()
            .chain(&RECORD_PARAMS)
            .chain(&STATUS_PARAMS)
        {
            assert!(TextBind::accepts(ty));
        }
        for ty in [
            Type::BOOL,
            Type::INT4,
            Type::INT8,
            Type::JSON,
            Type::TEXT_ARRAY,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn every_statement_has_its_placeholder_types() {
        for sql in [
            TYPE_CREATED_SQL,
            TYPE_REVISED_SQL,
            RECORD_CREATED_SQL,
            RECORD_REVISED_SQL,
            TYPE_STATUS_SQL,
            RECORD_STATUS_SQL,
        ] {
            let count = (1..=10).filter(|n| sql.contains(&format!("${n}"))).count();
            assert_eq!(params(sql).map(<[Type]>::len), Some(count), "{sql}");
        }
        assert_eq!(params("SELECT 1"), None);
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
