use crate::page::{self, Schemas};
use crate::{Bind, REPLAY, Refresh, Refusal, UNHANDLED, plan, sql};
use bytes::BytesMut;
use chase_sets_discovery_search_projection::run::ItemFact;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Cursor, Handler, Projection},
    recovery::Reset,
};
use indexmap::IndexSet;
use serde_json::json;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio_postgres::types::{Format, IsNull, Json, ToSql, Type, to_sql_checked};
use tokio_postgres::{Row, Statement};

/// Source Catalog, target Discovery; control holds the lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Pages, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Pages, endpoints, owner).await
}

/// One leased step of the group's reset and replay (see `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Pages, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Pages, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// Sent in text format, so PostgreSQL parses each value for the type it
/// inferred for the placeholder, as it parses node-postgres's text binds.
impl ToSql for Bind {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::TIMESTAMPTZ | Type::NUMERIC | Type::JSONB | Type::INT4 | Type::BOOL
        )
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match self {
            Self::Null => IsNull::Yes,
            Self::Text(s) => {
                out.extend_from_slice(s.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// The handler's transaction with each fixed statement prepared once.
pub(crate) struct Db<'h, 'a> {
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

    async fn statement(&mut self, sql: &'static str) -> Result<Statement, Error> {
        if let Some(stmt) = self.prepared.get(sql) {
            return Ok(stmt.clone());
        }
        let stmt = self.handler.prepare(sql).await?;
        self.prepared.insert(sql, stmt.clone());
        Ok(stmt)
    }

    pub(crate) async fn query(
        &mut self,
        sql: &'static str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        let stmt = self.statement(sql).await?;
        if stmt.params().len() != params.len() {
            return Err(Error::State);
        }
        self.handler.query(&stmt, params).await
    }

    /// Planned binds. A placeholder type the incumbent never bound is refused.
    pub(crate) async fn run(
        &mut self,
        sql: &'static str,
        binds: &[Bind],
    ) -> Result<Vec<Row>, Error> {
        let stmt = self.planned(sql, binds).await?;
        self.handler.query(&stmt, &params(binds)).await
    }

    /// `run` for a write whose answer nobody needs.
    pub(crate) async fn write(&mut self, sql: &'static str, binds: &[Bind]) -> Result<(), Error> {
        let stmt = self.planned(sql, binds).await?;
        self.handler.write(&stmt, &params(binds)).await
    }

    async fn planned(&mut self, sql: &'static str, binds: &[Bind]) -> Result<Statement, Error> {
        let stmt = self.statement(sql).await?;
        if stmt.params().len() != binds.len() || !stmt.params().iter().all(<Bind as ToSql>::accepts)
        {
            return Err(Error::State);
        }
        Ok(stmt)
    }
}

fn params(binds: &[Bind]) -> Vec<&(dyn ToSql + Sync)> {
    binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect()
}

fn ids(rows: &[Row]) -> Result<Vec<String>, Error> {
    rows.iter()
        .map(|row| row.try_get(0).map_err(|_| Error::State))
        .collect()
}

/// `findReferenceRecordIdsByRelatedReferenceGraph` then
/// `findCatalogItemIdsByReferenceRecord` for the record and each related one.
async fn referencing(db: &mut Db<'_, '_>, id: &str) -> Result<Vec<String>, Error> {
    let mut visited = IndexSet::new();
    let mut frontier = vec![id.to_owned()];
    for _ in 0..4 {
        if frontier.is_empty() {
            break;
        }
        let rows = db.query(sql::RELATED, &[&frontier]).await?;
        frontier = ids(&rows)?
            .into_iter()
            .filter(|id| visited.insert(id.clone()))
            .collect();
    }
    let mut items = Vec::new();
    for record in std::iter::once(id.to_owned()).chain(visited) {
        items.extend(ids(&db.query(sql::BY_REFERENCE, &[&record]).await?)?);
    }
    Ok(items)
}

async fn affected(db: &mut Db<'_, '_>, scope: &Refresh) -> Result<Vec<String>, Error> {
    let json = |v: serde_json::Value| Bind::Text(chase_sets_projection_runner::js::stringify(&v));
    let rows = match scope {
        Refresh::Category(id) => db.run(sql::BY_CATEGORY, &[json(json!([id]))]).await?,
        Refresh::Field(id) => {
            db.run(sql::BY_FIELD, &[json(json!([{ "fieldId": id }]))])
                .await?
        }
        Refresh::Reference(id) => return referencing(db, id).await,
        _ => return Err(Error::State),
    };
    ids(&rows)
}

const CHUNK: usize = 200;

async fn refresh_all(db: &mut Db<'_, '_>, ids: &[String]) -> Result<(), Error> {
    let mut schemas = Schemas::new();
    for chunk in ids.chunks(CHUNK) {
        page::refresh(db, chunk, &mut schemas).await?;
    }
    Ok(())
}

/// `runBoundedProjectionCascade`: one cursor site per fan-out event. Without
/// a cascade budget (a retry), it refreshes the whole set.
async fn cascade(db: &mut Db<'_, '_>, ids: Vec<String>) -> Result<(), Error> {
    let ids: Vec<String> = ids
        .into_iter()
        .collect::<IndexSet<_>>()
        .into_iter()
        .collect();
    if db.handler.remaining().is_none() {
        return refresh_all(db, &ids).await;
    }
    let cursor = db.handler.next_cursor().await?;
    if cursor.completed {
        return Ok(());
    }
    let mut ids = ids;
    ids.sort_by(|a, b| plan::js_cmp(a, b));
    if let Some(after) = &cursor.id {
        ids.retain(|id| plan::js_cmp(id, after).is_gt());
    }
    if ids.is_empty() {
        let done = Cursor {
            id: cursor.id,
            completed: true,
        };
        return db.handler.save_cursor(done, 0).await;
    }
    let budget = db.handler.allowance().unwrap_or(0) as usize;
    if budget == 0 {
        // The site stays where it was; the event resumes on a later pass.
        let pending = Cursor {
            id: cursor.id,
            completed: false,
        };
        return db.handler.save_cursor(pending, 0).await;
    }
    let slice = &ids[..budget.min(ids.len())];
    refresh_all(db, slice).await?;
    let saved = Cursor {
        id: slice.last().cloned(),
        completed: slice.len() == ids.len(),
    };
    let count = u32::try_from(slice.len()).map_err(|_| Error::State)?;
    db.handler.save_cursor(saved, count).await
}

/// Pages one of the budget's items stands for where a page takes only what it shows of
/// its Blueprint, and those one statement writes.
const PAGES: usize = 10;
const PAGE_CHUNK: usize = 100;
/// A pass writes no further chunk of them after this long.
const PAGE_TIME: Duration = Duration::from_secs(10);

/// Whether an event that follows this one in its stream refreshes every item this one
/// would. Those events are stored, in order and sound, so each is applied after this one
/// by whichever runtime comes to it. An item that gets another Blueprint before then, or a
/// Blueprint that changes after an option, refreshes by its own event.
async fn is_left_to_later(
    db: &mut Db<'_, '_>,
    row: &Fact,
    scope: &Refresh,
    blueprints: &[String],
) -> Result<bool, Error> {
    let stream = match db.handler.source_stream().await {
        Ok(stream) => stream,
        // A stream with a gap. This event refreshes its items itself.
        Err(Error::Handler) => return Ok(false),
        Err(error) => return Err(error),
    };
    let mut following = stream.iter().filter(|fact| fact.version > row.version);
    if matches!(scope, Refresh::Blueprint(_)) {
        return Ok(following
            .find(|fact| REPLAY.event_types.contains(&fact.kind.as_str()))
            .is_some_and(plan::refreshes_blueprint));
    }
    let later: Vec<&str> = following.map_while(plan::stored_option).collect();
    if later.is_empty() {
        return Ok(false);
    }
    let dimension = row.stream.strip_prefix("catalog.dimension-");
    let covering = db
        .query(sql::COVERED, &[&blueprints, &later, &dimension])
        .await?;
    Ok(!covering.is_empty())
}

/// The Blueprints that show a Blueprint's, a Dimension's or an option's event.
async fn showing(db: &mut Db<'_, '_>, scope: &Refresh) -> Result<Vec<String>, Error> {
    match scope {
        Refresh::Blueprint(id) => Ok(vec![id.clone()]),
        Refresh::Dimension(id) => {
            let ordered = Json(json!([id]));
            ids(&db.query(sql::BY_DIMENSION, &[&ordered, id]).await?)
        }
        Refresh::Option(id) => {
            let allowed = Json(json!([{ "allowedOptionIds": [id] }]));
            ids(&db.query(sql::ALLOWING, &[&allowed]).await?)
        }
        _ => Err(Error::State),
    }
}

/// Gives the items of these Blueprints what their pages show of them, which is all that
/// such an event changes. It keeps the one cursor site and the order of `cascade`, so
/// either runtime goes on from the other's cursor.
async fn blueprints(db: &mut Db<'_, '_>, row: &Fact, scope: &Refresh) -> Result<(), Error> {
    let blueprints = showing(db, scope).await?;
    let is_bounded = db.handler.remaining().is_some();
    let mut done = None;
    if is_bounded {
        let cursor = db.handler.next_cursor().await?;
        if cursor.completed {
            return Ok(());
        }
        done = cursor.id;
        let has_later = !matches!(scope, Refresh::Dimension(_));
        if blueprints.is_empty()
            || has_later && is_left_to_later(db, row, scope, &blueprints).await?
        {
            let done = Cursor {
                id: done,
                completed: true,
            };
            return db.handler.save_cursor(done, 0).await;
        }
    }
    let mut items = Vec::new();
    for row in db.query(sql::BY_BLUEPRINTS, &[&blueprints]).await? {
        let id: String = row.try_get(0).map_err(|_| Error::State)?;
        let blueprint: String = row.try_get(1).map_err(|_| Error::State)?;
        if done
            .as_ref()
            .is_none_or(|done| plan::js_cmp(&id, done).is_gt())
        {
            items.push((id, blueprint));
        }
    }
    items.sort_by(|(a, _), (b, _)| plan::js_cmp(a, b));
    let room = match is_bounded {
        true => db.handler.allowance().unwrap_or(0) as usize * PAGES,
        false => items.len(),
    };
    let began = Instant::now();
    let mut shown = HashMap::new();
    let mut written = 0;
    for chunk in items[..room.min(items.len())].chunks(PAGE_CHUNK) {
        if is_bounded && began.elapsed() >= PAGE_TIME {
            break;
        }
        page::show_blueprints(db, chunk, &mut shown).await?;
        written += chunk.len();
        done = chunk.last().map(|(id, _)| id.clone());
    }
    if !is_bounded {
        return Ok(());
    }
    let saved = Cursor {
        id: done,
        completed: written == items.len(),
    };
    let count = u32::try_from(written.div_ceil(PAGES)).map_err(|_| Error::State)?;
    db.handler.save_cursor(saved, count).await
}

struct Pages;

impl Projection for Pages {
    const REPLAY: Replay = REPLAY;
    // context.json: discovery-item-detail-projection resets by replay alone,
    // and the incumbent's group has no reset of its own.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const UNHANDLED: &'static [&'static str] = &UNHANDLED;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let left = handler.left();
        match write(handler, row).await {
            // The page's refresh may have refused a value of a fact before this one. Each
            // then runs alone, where a rejection is its own.
            Err(Error::Handler) if !left.is_empty() => Err(Error::State),
            applied => applied,
        }
    }
    fn leaves(&self, event: &Fact, next: &Fact) -> bool {
        matches!((item(event), item(next)), (Some(event), Some(next)) if event.shares(&next))
    }
}

fn item(row: &Fact) -> Option<ItemFact<'_>> {
    ItemFact::read(&row.kind, &row.stream, &row.payload)
}

fn replaces(row: &Fact, earlier: &Fact) -> bool {
    matches!((item(row), item(earlier)), (Some(row), Some(earlier)) if row.replaces(&earlier))
}

async fn write(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    let planned = match plan(row) {
        Ok(planned) => planned,
        // The incumbent throws a plain error here, which quarantines the stream.
        Err(Refusal::WrongStream) => return Err(Error::Handler),
        // A fact the incumbent may apply: stall the group.
        Err(Refusal::Payload(_)) => return Err(Error::State),
    };
    let settles = handler.left().iter().any(|earlier| replaces(row, earlier));
    let leaves = handler.may_leave();
    let mut db = Db::new(handler);
    if settles && let Refresh::Item(id) = &planned.refresh {
        page::refresh(&mut db, std::slice::from_ref(id), &mut Schemas::new()).await?;
    }
    let previous: Option<String> = match &planned.redirect {
        Some(redirect) => match db
            .query(redirect.current, &[&redirect.entity_id])
            .await?
            .first()
        {
            Some(row) => row.try_get(0).map_err(|_| Error::State)?,
            None => None,
        },
        None => None,
    };
    for statement in &planned.statements {
        db.write(statement.sql, &statement.binds).await?;
    }
    if let Some(redirect) = &planned.redirect
        && let Some(previous) = previous.filter(|p| !p.is_empty() && *p != redirect.next_slug)
    {
        db.write(
            sql::REDIRECT,
            &[
                plan::text(redirect.entity_kind),
                Bind::Text(previous),
                plan::text(&redirect.entity_id),
                plan::text(&redirect.next_slug),
                plan::text(&planned.recorded_at),
            ],
        )
        .await?;
    }
    match &planned.refresh {
        Refresh::None => Ok(()),
        // The item's next fact refreshes its page.
        Refresh::Item(_) if leaves => Ok(()),
        Refresh::Item(id) => {
            page::refresh(&mut db, std::slice::from_ref(id), &mut Schemas::new()).await
        }
        scope @ (Refresh::Blueprint(_) | Refresh::Dimension(_) | Refresh::Option(_)) => {
            blueprints(&mut db, row, scope).await
        }
        scope => {
            let ids = affected(&mut db, scope).await?;
            cascade(&mut db, ids).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_binds_as_the_incumbent_text() {
        let mut out = BytesMut::new();
        let value = Bind::Text("12.50".into());
        assert!(matches!(value.encode_format(&Type::NUMERIC), Format::Text));
        assert!(matches!(
            value.to_sql(&Type::NUMERIC, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"12.50");
        assert!(matches!(
            Bind::Null.to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(!<Bind as ToSql>::accepts(&Type::TEXT_ARRAY));
        assert!(!<Bind as ToSql>::accepts(&Type::FLOAT8));
    }
}
