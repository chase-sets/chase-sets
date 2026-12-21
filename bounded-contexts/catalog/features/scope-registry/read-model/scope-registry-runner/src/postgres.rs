use crate::{
    DEPENDENTS_SQL, OWNED_TABLES, PARENT_SQL, Parent, Plan, REPLAY, STATUS_SQL, STREAM_PREFIXES,
    Snapshot, Stop, TRUNCATE, UPSERT_SQL, build, dependent, dependents_filter, parent_ids, plan,
    scope_kind,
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
use std::collections::{HashMap, HashSet};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};
use tokio_postgres::{Row, Statement};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Scopes, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Scopes, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the
/// shared runner's `recover_fenced`). Catalog's merge candidates hold a
/// foreign key to the scope records, so the reset refuses and the group
/// stalls until a handback (see the README).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Scopes, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Scopes, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The upsert's placeholders as PostgreSQL infers them from the table: the
/// texts, the localized name, the release date cast, the three JSON
/// documents, the lifecycle status and the time.
const UPSERT_PARAMS: [Type; 18] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::DATE,
    Type::TEXT,
    Type::JSONB,
    Type::JSONB,
    Type::JSONB,
    Type::TEXT,
    Type::TIMESTAMPTZ,
];
/// A status update's.
const STATUS_PARAMS: [Type; 3] = [Type::TEXT, Type::TEXT, Type::TIMESTAMPTZ];
/// The dependents' containment filter.
const DEPENDENTS_PARAMS: [Type; 1] = [Type::JSONB];
/// The parent read's id list.
const PARENT_PARAMS: [Type; 1] = [Type::TEXT_ARRAY];

/// The placeholder types of a planned statement.
fn params(sql: &str) -> Option<&'static [Type]> {
    Some(match sql {
        UPSERT_SQL => &UPSERT_PARAMS,
        STATUS_SQL => &STATUS_PARAMS,
        DEPENDENTS_SQL => &DEPENDENTS_PARAMS,
        PARENT_SQL => &PARENT_PARAMS,
        _ => return None,
    })
}

/// One planned value sent in text format, as node-postgres sends every
/// scalar bind, so PostgreSQL parses it for the placeholder's inferred type
/// exactly as it parses the incumbent's (a date or time it cannot parse fails
/// on both sides).
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ | Type::DATE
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
        Stop::Data | Stop::ForeignLocale | Stop::Collation => Error::State,
    }
}

struct Scopes;
impl Projection for Scopes {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned table.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(planned) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        let mut db = Db::new(handler);
        match planned {
            Plan::Status([id, status, at]) => {
                let values = [Some(id), Some(status), Some(at)];
                db.run(STATUS_SQL, &values).await.map(drop)
            }
            Plan::Project {
                snapshot,
                lifecycle,
            } => project(&mut db, snapshot, lifecycle, &row.recorded_at).await,
        }
    }
}

/// A dependent record with the lifecycle status and time it is projected with.
struct Dependent {
    snapshot: Snapshot,
    status: String,
    updated_at: String,
}

/// `projectReferenceRecordSnapshot`: the record, then every record that
/// names it in a relationship, depth first in the read's order, each once
/// per fact.
async fn project(
    db: &mut Db<'_, '_>,
    snapshot: Snapshot,
    lifecycle: Option<&'static str>,
    recorded_at: &str,
) -> Result<(), Error> {
    let mut visited = HashSet::from([snapshot.id.clone()]);
    write(db, &snapshot, lifecycle, recorded_at).await?;
    let mut stack = vec![dependents(db, &snapshot.id).await?.into_iter()];
    while let Some(next) = stack.last_mut() {
        let Some(record) = next.next() else {
            stack.pop();
            continue;
        };
        if !visited.insert(record.snapshot.id.clone()) {
            continue;
        }
        write(
            db,
            &record.snapshot,
            Some(&record.status),
            &record.updated_at,
        )
        .await?;
        stack.push(dependents(db, &record.snapshot.id).await?.into_iter());
    }
    Ok(())
}

/// `buildScopeRecordProjection` and `upsertScopeRecord`. The parent is read
/// only for a record of a scope kind, as the incumbent does.
async fn write(
    db: &mut Db<'_, '_>,
    snapshot: &Snapshot,
    lifecycle: Option<&str>,
    updated_at: &str,
) -> Result<(), Error> {
    let Some(kind) = scope_kind(&snapshot.type_key) else {
        return Ok(());
    };
    let parent = parent(db, &parent_ids(&snapshot.relationships)).await?;
    match build(snapshot, kind, parent.as_ref(), lifecycle, updated_at).map_err(stopped)? {
        Some(values) => db.run(UPSERT_SQL, &values).await.map(drop),
        None => Ok(()),
    }
}

fn text(row: &Row, column: &str) -> Result<String, Error> {
    row.try_get(column).map_err(|_| Error::State)
}

fn optional(row: &Row, column: &str) -> Result<Option<String>, Error> {
    row.try_get(column).map_err(|_| Error::State)
}

/// `resolveParentScopeRecord`: the first scope record among the part-of
/// references, a series before a product line.
async fn parent(db: &mut Db<'_, '_>, ids: &[String]) -> Result<Option<Parent>, Error> {
    if ids.is_empty() {
        return Ok(None);
    }
    let stmt = db.statement(PARENT_SQL).await?;
    let rows = db.handler.query(&stmt, &[&ids]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Parent {
        scope_record_id: text(row, "scope_record_id")?,
        product_domain: text(row, "product_domain")?,
        scope_kind: text(row, "scope_kind")?,
        product_line_scope_record_id: optional(row, "product_line_scope_record_id")?,
        series_scope_record_id: optional(row, "series_scope_record_id")?,
    }))
}

/// `refreshDependentScopeRecords`' read. A time the incumbent's Date would
/// not hold, or an output style it would not parse, stalls the group.
async fn dependents(db: &mut Db<'_, '_>, id: &str) -> Result<Vec<Dependent>, Error> {
    let filter = dependents_filter(id);
    let rows = db.run(DEPENDENTS_SQL, &[Some(filter)]).await?;
    rows.iter()
        .map(|row| {
            let flag = |column: &str| row.try_get::<_, bool>(column).map_err(|_| Error::State);
            if !flag("in_date_range")? || !flag("iso_dates")? {
                return Err(Error::State);
            }
            let snapshot = dependent(
                text(row, "reference_record_id")?,
                text(row, "type_key")?,
                text(row, "key")?,
                text(row, "name")?,
                &text(row, "attributes")?,
                &text(row, "relationships")?,
            )
            .ok_or(Error::State)?;
            Ok(Dependent {
                snapshot,
                status: text(row, "status")?,
                updated_at: text(row, "updated_at")?,
            })
        })
        .collect()
}

/// The handler's transaction with each statement prepared once per fact:
/// a refresh can visit many dependent records.
struct Db<'h, 'a> {
    handler: &'h mut Handler<'a>,
    prepared: HashMap<&'static str, Statement>,
}

impl<'h, 'a> Db<'h, 'a> {
    fn new(handler: &'h mut Handler<'a>) -> Self {
        Self {
            handler,
            prepared: HashMap::new(),
        }
    }

    /// The prepared statement, refusing a placeholder of another type.
    async fn statement(&mut self, sql: &'static str) -> Result<Statement, Error> {
        if let Some(stmt) = self.prepared.get(sql) {
            return Ok(stmt.clone());
        }
        let stmt = self.handler.prepare(sql).await?;
        if stmt.params() != params(sql).ok_or(Error::State)? {
            return Err(Error::State);
        }
        self.prepared.insert(sql, stmt.clone());
        Ok(stmt)
    }

    /// Runs a planned statement with its text binds.
    async fn run(
        &mut self,
        sql: &'static str,
        values: &[Option<String>],
    ) -> Result<Vec<Row>, Error> {
        let stmt = self.statement(sql).await?;
        if values.len() != stmt.params().len() {
            return Err(Error::State);
        }
        let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v.as_deref())).collect();
        let refs: Vec<&(dyn ToSql + Sync)> =
            binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
        self.handler.query(&stmt, &refs).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("2024-01-26"));
        assert!(matches!(bind.encode_format(&Type::DATE), Format::Text));
        assert!(matches!(bind.to_sql(&Type::DATE, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"2024-01-26");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in UPSERT_PARAMS
            .iter()
            .chain(&STATUS_PARAMS)
            .chain(&DEPENDENTS_PARAMS)
        {
            assert!(TextBind::accepts(ty));
        }
        for ty in [
            Type::BOOL,
            Type::INT4,
            Type::JSON,
            Type::TEXT_ARRAY,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn every_statement_has_its_placeholder_types() {
        for sql in [UPSERT_SQL, STATUS_SQL, DEPENDENTS_SQL, PARENT_SQL] {
            let count = (1..=18).filter(|n| sql.contains(&format!("${n}"))).count();
            assert_eq!(params(sql).map(<[Type]>::len), Some(count), "{sql}");
        }
        assert_eq!(params("SELECT 1"), None);
    }

    #[test]
    fn only_a_poisoning_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::ForeignLocale, Stop::Collation] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn the_projection_names_the_group() {
        assert_eq!(<Scopes as Projection>::REPLAY.projection, crate::PROJECTION);
    }
}
