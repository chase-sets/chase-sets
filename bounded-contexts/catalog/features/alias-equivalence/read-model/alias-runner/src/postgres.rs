use crate::{
    ITEM_ENQUEUE_SQL, ITEM_LOOKUP_SQL, ITEM_REVIEW_SQL, ITEM_UPSERT_SQL, PROJECTION, Plan,
    REFERENCE_ENQUEUE_SQL, REFERENCE_LOOKUP_SQL, REFERENCE_REVIEW_SQL, REFERENCE_UPSERT_SQL,
    REPLAY, STREAM_PREFIXES, Statement, Stop, Target, admin_topic, catalog_topic, enqueue,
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
    postgres::run_once(Aliases, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Aliases, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Aliases, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Aliases, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// An alias upsert's placeholder types as PostgreSQL infers them from the table.
const UPSERT_PARAMS: [Type; 21] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::TEXT,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
];
/// A review update's.
const REVIEW_PARAMS: [Type; 6] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TIMESTAMPTZ,
];
/// A route lookup's.
const LOOKUP_PARAMS: [Type; 1] = [Type::TEXT];
/// A recompute enqueue's.
const ENQUEUE_PARAMS: [Type; 5] = [
    Type::TEXT_ARRAY,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TIMESTAMPTZ,
];

/// None for a statement this port does not run, which stalls the group.
fn params(sql: &'static str) -> Option<&'static [Type]> {
    match sql {
        ITEM_UPSERT_SQL | REFERENCE_UPSERT_SQL => Some(&UPSERT_PARAMS),
        ITEM_REVIEW_SQL | REFERENCE_REVIEW_SQL => Some(&REVIEW_PARAMS),
        ITEM_LOOKUP_SQL | REFERENCE_LOOKUP_SQL => Some(&LOOKUP_PARAMS),
        ITEM_ENQUEUE_SQL | REFERENCE_ENQUEUE_SQL => Some(&ENQUEUE_PARAMS),
        _ => None,
    }
}

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's (a time it cannot parse fails on both sides). The
/// enqueue's id list is node-postgres's array literal text.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ | Type::TEXT_ARRAY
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
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) => Error::State,
    }
}

struct Aliases;
impl Projection for Aliases {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(planned) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        match planned {
            Plan::Proposed { upsert, enqueue } => {
                run(handler, &upsert).await?;
                if let Some(enqueue) = enqueue {
                    run(handler, &enqueue).await?;
                }
            }
            Plan::Reviewed {
                alias_hash,
                values,
                reason,
                stream,
                recorded_at,
            } => {
                for sql in [ITEM_REVIEW_SQL, REFERENCE_REVIEW_SQL] {
                    run(
                        handler,
                        &Statement {
                            sql,
                            values: values.clone(),
                        },
                    )
                    .await?;
                }
                if let Some(enqueue) =
                    route(handler, &alias_hash).await?.and_then(|(target, id)| {
                        enqueue(target, &id, reason, None, &stream, &recorded_at)
                    })
                {
                    run(handler, &enqueue).await?;
                }
            }
        }
        // The wrapper records its patch after the handler, in the same
        // transaction, whether or not a write matched a row.
        let (key, patch) = invalidation(row);
        let topics = [admin_topic()];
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

/// `enqueueAliasRecomputeForStream`'s route: the stored Catalog Item alias's
/// target when its id is truthy, otherwise the stored Reference Record
/// alias's when its id is.
async fn route(
    handler: &mut Handler<'_>,
    alias_hash: &str,
) -> Result<Option<(Target, String)>, Error> {
    for (sql, target) in [
        (ITEM_LOOKUP_SQL, Target::CatalogItem),
        (REFERENCE_LOOKUP_SQL, Target::ReferenceRecord),
    ] {
        let stmt = prepared(handler, sql, 1).await?;
        let rows = handler.query(&stmt, &[&TextBind(Some(alias_hash))]).await?;
        let id: Option<String> = match rows.first() {
            Some(row) => row.try_get(0).map_err(|_| Error::State)?,
            None => None,
        };
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            return Ok(Some((target, id)));
        }
    }
    Ok(None)
}

/// Prepares a statement, refusing an unknown statement or a placeholder of
/// another type.
async fn prepared(
    handler: &mut Handler<'_>,
    sql: &'static str,
    values: usize,
) -> Result<tokio_postgres::Statement, Error> {
    let expected = params(sql).ok_or(Error::State)?;
    let stmt = handler.prepare(sql).await?;
    if stmt.params() != expected || values != expected.len() {
        return Err(Error::State);
    }
    Ok(stmt)
}

/// Runs a planned statement.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let stmt = prepared(handler, planned.sql, planned.values.len()).await?;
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
        let bind = TextBind(Some("{\"x\"}"));
        assert!(matches!(
            bind.encode_format(&Type::TEXT_ARRAY),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TEXT_ARRAY, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"{\"x\"}");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in UPSERT_PARAMS
            .iter()
            .chain(&REVIEW_PARAMS)
            .chain(&LOOKUP_PARAMS)
            .chain(&ENQUEUE_PARAMS)
        {
            assert!(TextBind::accepts(ty));
        }
        for ty in [
            Type::BOOL,
            Type::INT4,
            Type::JSON,
            Type::INT4_ARRAY,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn each_statement_names_its_placeholders() {
        let len = |sql| params(sql).map(<[Type]>::len);
        assert_eq!(len(ITEM_UPSERT_SQL), Some(21));
        assert_eq!(len(REFERENCE_UPSERT_SQL), Some(21));
        assert_eq!(len(ITEM_REVIEW_SQL), Some(6));
        assert_eq!(len(REFERENCE_REVIEW_SQL), Some(6));
        assert_eq!(len(ITEM_LOOKUP_SQL), Some(1));
        assert_eq!(len(REFERENCE_LOOKUP_SQL), Some(1));
        assert_eq!(len(Target::CatalogItem.enqueue_sql()), Some(5));
        assert_eq!(len(Target::ReferenceRecord.enqueue_sql()), Some(5));
        assert_eq!(len("SELECT 1"), None);
    }

    #[test]
    fn only_a_poisoning_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::ArrayBind("key"), Stop::ObjectBind("key")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
