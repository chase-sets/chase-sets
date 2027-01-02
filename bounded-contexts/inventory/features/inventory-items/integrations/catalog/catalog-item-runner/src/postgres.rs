use crate::schema::{self, Choice};
use crate::sql::*;
use crate::{Op, REPLAY, plan};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{
        self, Handler, Projection,
        rewrite::{Pages, rewrite},
        row::node_row,
    },
    recovery::Reset,
};
use serde_json::Value;
use std::collections::HashMap;
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, Json, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(CatalogMirror, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(CatalogMirror, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(CatalogMirror, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(CatalogMirror, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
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

struct CatalogMirror;
impl Projection for CatalogMirror {
    const REPLAY: Replay = REPLAY;
    // context.json: the group resets by replay alone.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // A plain Error the incumbent throws quarantines the stream; every
        // other refusal is a row this port does not apply as the incumbent
        // would, which stalls the group.
        let ops = plan(row).map_err(|refusal| {
            if refusal.quarantines() {
                Error::Handler
            } else {
                Error::State
            }
        })?;
        for op in ops {
            match op {
                Op::Write(sql, binds) => {
                    write(handler, sql, &binds).await?;
                }
                Op::Evidence {
                    sql,
                    item,
                    value,
                    at,
                } => {
                    // Only an actual change reopens the item's channel SKU links.
                    if execute(handler, sql, &[Some(item.clone()), value]).await? > 0 {
                        write(handler, REOPEN, &[Some(item), Some(at)]).await?;
                    }
                }
                Op::RefreshItem(item) => refresh_item(handler, item).await?,
                Op::RefreshBlueprint(blueprint) => refresh(handler, vec![blueprint]).await?,
                Op::RefreshByDimension(binds) => {
                    let found = blueprint_ids(handler, BY_DIMENSION, &binds).await?;
                    refresh(handler, found).await?;
                }
                Op::RefreshByOption(option) => {
                    let found = blueprint_ids(handler, BY_OPTION, &[option]).await?;
                    refresh(handler, found).await?;
                }
            }
        }
        Ok(())
    }
}

/// The text binds, checked against the statement's parameters.
fn text_binds<'a>(
    params: &[Type],
    values: &'a [Option<String>],
) -> Result<Vec<TextBind<'a>>, Error> {
    if params.len() != values.len() || !params.iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    Ok(values.iter().map(|v| TextBind(v.as_deref())).collect())
}

async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<u64, Error> {
    let stmt = handler.prepare(sql).await?;
    let binds = text_binds(stmt.params(), values)?;
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await
}

/// `execute` for a write whose answer nobody needs.
async fn write(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<(), Error> {
    let stmt = handler.prepare(sql).await?;
    let binds = text_binds(stmt.params(), values)?;
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.write(&stmt, &refs).await
}

async fn query(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    let binds = text_binds(stmt.params(), values)?;
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

/// A `text[]` read over ids, which node-postgres sends as an array literal.
async fn query_ids(
    handler: &Handler<'_>,
    sql: &'static str,
    ids: &[String],
) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params() != [Type::TEXT_ARRAY] {
        return Err(Error::State);
    }
    handler.query(&stmt, &[&ids]).await
}

/// The blueprint ids a find reads, each refreshed once in its order.
async fn blueprint_ids(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<Vec<String>, Error> {
    let mut ids: Vec<String> = Vec::new();
    for row in query(handler, sql, values).await? {
        let id: String = row.try_get("blueprint_id").map_err(|_| Error::State)?;
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    Ok(ids)
}

/// `refreshCatalogMirrorItem`: the item's schema from its blueprint, with
/// its stored time written back as node-postgres's `Date` sends it.
async fn refresh_item(handler: &Handler<'_>, item: Option<String>) -> Result<(), Error> {
    let rows = query(handler, ITEM, std::slice::from_ref(&item)).await?;
    let Some(row) = rows.first() else {
        return Ok(());
    };
    let row = node_row(row)?;
    let updated_at = match row.get("updated_at") {
        Some(Value::String(at)) => at.clone(),
        _ => return Err(Error::State),
    };
    let schema = match row.get("blueprint_id") {
        Some(Value::String(blueprint)) if !blueprint.is_empty() => {
            version_schema(handler, blueprint).await?
        }
        _ => None,
    };
    write(
        handler,
        ITEM_SCHEMA,
        &[item, schema.as_ref().map(js::stringify), Some(updated_at)],
    )
    .await?;
    Ok(())
}

const PAGES: Pages = Pages {
    ids: PAGE_ITEMS,
    write: PAGE_SCHEMA,
};

/// `refreshCatalogMirrorItemsByBlueprint` for each of a fact's blueprints, in pages
/// (see `rewrite`). The schemas are built before the first page, from rows that only
/// this fact has changed since the last one was applied.
async fn refresh(handler: &mut Handler<'_>, blueprints: Vec<String>) -> Result<(), Error> {
    let mut parts = Vec::with_capacity(blueprints.len());
    for blueprint in blueprints {
        let schema = version_schema(handler, &blueprint).await?;
        parts.push((blueprint, schema.as_ref().map(js::stringify)));
    }
    rewrite(handler, &PAGES, &parts).await
}

/// `buildVersionSchema`: None without the blueprint row.
async fn version_schema(handler: &Handler<'_>, blueprint: &str) -> Result<Option<Value>, Error> {
    let rows = query(handler, BLUEPRINT, &[Some(blueprint.to_owned())]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    // The blueprint read selects every column; only the two rule columns are
    // read, as `buildVersionSchema` reads them.
    let jsonb = |name: &str| -> Result<Value, Error> {
        row.try_get::<_, Option<Json<Value>>>(name)
            .map(|v| v.map_or(Value::Null, |v| v.0))
            .map_err(|_| Error::State)
    };
    let rules = schema::rules(
        &jsonb("dimension_rules")?,
        &jsonb("canonical_dimension_order")?,
    )
    .map_err(|_| Error::State)?;
    let mut names = HashMap::new();
    let dimension_ids = rules.dimension_ids();
    if !dimension_ids.is_empty() {
        for row in query_ids(handler, NAMES, &dimension_ids).await? {
            let row = node_row(&row)?;
            if let (Some(Value::String(id)), Some(Value::String(name))) =
                (row.get("id"), row.get("name"))
            {
                names.insert(id.clone(), name.clone());
            }
        }
    }
    let mut choices = HashMap::new();
    let option_ids = rules.option_ids();
    if !option_ids.is_empty() {
        for row in query_ids(handler, CHOICES, &option_ids).await? {
            let row = node_row(&row)?;
            let text = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
            let Some(id) = text("option_id") else {
                return Err(Error::State);
            };
            choices.insert(
                id,
                Choice {
                    code: text("code"),
                    label_i18n: row.get("label_i18n").cloned().unwrap_or(Value::Null),
                    label: text("label"),
                    applies_when: schema::clauses(row.get("applies_when"))
                        .map_err(|_| Error::State)?,
                },
            );
        }
    }
    Ok(Some(schema::build(&rules, &names, &choices)))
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
        assert!(!TextBind::accepts(&Type::BOOL));
        assert!(!TextBind::accepts(&Type::TEXT_ARRAY));
    }
}
