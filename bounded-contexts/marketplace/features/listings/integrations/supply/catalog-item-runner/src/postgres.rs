use crate::{CHECKPOINT, MIRROR, Op, REPLAY, Step, plan, sql};
use bytes::BytesMut;
use chase_sets_catalog_mirror::measures;
use chase_sets_catalog_mirror::schema::{self, Choice};
use chase_sets_catalog_mirror::sql::Statements;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{self, Handler, Projection, row::node_row},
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

/// One leased step of the group's replay-only reset, which clears the group's
/// staged measure parts, and replay (see the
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

/// Marketplace's mirror statements.
const SQL: Statements = MIRROR.statements;

/// One planned value sent in text format, as node-postgres sends every bind
/// (a stream version as its decimal text), so PostgreSQL parses it for the
/// placeholder's inferred type exactly as it parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ | Type::INT8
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

struct CatalogMirror;
impl Projection for CatalogMirror {
    const REPLAY: Replay = REPLAY;
    // context.json: the group resets by replay alone, and the incumbent's
    // group reset clears the parts it staged under this checkpoint key.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        write(handler, sql::RESET_PARTS, &[Some(CHECKPOINT.to_owned())]).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // A plain Error the incumbent throws quarantines the stream; every
        // other refusal is a row this port does not apply as the incumbent
        // would, which stalls the group.
        let steps = plan(row).map_err(|refusal| {
            if refusal.quarantines() {
                Error::Handler
            } else {
                Error::State
            }
        })?;
        for step in steps {
            match step {
                Step::Mirror(op) => mirror(handler, op).await?,
                Step::Write(sql, binds) => {
                    write(handler, sql, &binds).await?;
                }
                Step::Stage(payload) => {
                    let binds = [
                        Some(CHECKPOINT.to_owned()),
                        Some(row.stream.clone()),
                        Some(row.version.to_string()),
                        Some(payload),
                    ];
                    // "conflicting staged part"
                    if query(handler, sql::STAGE, &binds).await?.len() != 1 {
                        return Err(Error::Handler);
                    }
                }
                Step::Complete { item, part_count } => {
                    let binds = [
                        Some(CHECKPOINT.to_owned()),
                        Some(row.stream.clone()),
                        Some((row.version - part_count).to_string()),
                        Some(row.version.to_string()),
                    ];
                    let parts = query(handler, sql::TAKE, &binds)
                        .await?
                        .iter()
                        .map(|staged| {
                            Ok((staged.try_get(0)?, staged.try_get::<_, Json<Value>>(1)?.0))
                        })
                        .collect::<Result<Vec<(i64, Value)>, tokio_postgres::Error>>()
                        .map_err(|_| Error::State)?;
                    let products =
                        measures::assemble(&row.stream, row.version, &row.payload, &parts)
                            .map_err(|_| Error::Handler)?;
                    purge(handler, row).await?;
                    let products = js::stringify(&Value::Array(products));
                    replace(handler, row, Some(item), products).await?;
                }
                Step::Purge => purge(handler, row).await?,
                Step::Replace(item, products) => replace(handler, row, item, products).await?,
            }
        }
        Ok(())
    }
}

/// One shared mirror step.
async fn mirror(handler: &mut Handler<'_>, op: Op) -> Result<(), Error> {
    match op {
        Op::Write(sql, binds) => {
            write(handler, sql, &binds).await?;
        }
        Op::RefreshItem(item) => refresh_item(handler, item).await?,
        Op::RefreshBlueprint(blueprint) => refresh_blueprint(handler, &blueprint).await?,
        Op::RefreshByDimension(binds) => {
            for blueprint in blueprint_ids(handler, SQL.by_dimension, &binds).await? {
                refresh_blueprint(handler, &blueprint).await?;
            }
        }
        Op::RefreshByOption(option) => {
            for blueprint in blueprint_ids(handler, SQL.by_option, &[option]).await? {
                refresh_blueprint(handler, &blueprint).await?;
            }
        }
    }
    Ok(())
}

/// `purgeProductMeasurePublicationParts` for the fact's stream and version.
async fn purge(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let binds = [
        Some(CHECKPOINT.to_owned()),
        Some(row.stream.clone()),
        Some(row.version.to_string()),
    ];
    write(handler, sql::PURGE, &binds).await
}

/// Marketplace's replacement handler: the item's snapshots become the products.
async fn replace(
    handler: &Handler<'_>,
    row: &Fact,
    item: Option<String>,
    products: String,
) -> Result<(), Error> {
    let binds = [item, Some(products), Some(row.recorded_at.clone())];
    write(handler, sql::REPLACE_MEASURES, &binds).await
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
    let rows = query(handler, SQL.item, std::slice::from_ref(&item)).await?;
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
        SQL.item_schema,
        &[item, schema.as_ref().map(js::stringify), Some(updated_at)],
    )
    .await?;
    Ok(())
}

/// `refreshCatalogMirrorItemsByBlueprint`.
async fn refresh_blueprint(handler: &Handler<'_>, blueprint: &str) -> Result<(), Error> {
    let schema = version_schema(handler, blueprint).await?;
    // Not `write`: one that waits for the next event would share that one's time.
    execute(
        handler,
        SQL.blueprint_schema,
        &[
            Some(blueprint.to_owned()),
            schema.as_ref().map(js::stringify),
        ],
    )
    .await?;
    Ok(())
}

/// `buildVersionSchema`: None without the blueprint row.
async fn version_schema(handler: &Handler<'_>, blueprint: &str) -> Result<Option<Value>, Error> {
    let rows = query(handler, SQL.blueprint, &[Some(blueprint.to_owned())]).await?;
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
        for row in query_ids(handler, SQL.names, &dimension_ids).await? {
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
        for row in query_ids(handler, SQL.choices, &option_ids).await? {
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
        assert!(TextBind::accepts(&Type::INT8));
        assert!(!TextBind::accepts(&Type::BOOL));
        assert!(!TextBind::accepts(&Type::TEXT_ARRAY));
    }
}
