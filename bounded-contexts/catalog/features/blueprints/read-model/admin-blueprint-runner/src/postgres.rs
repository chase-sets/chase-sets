use crate::{
    BLUEPRINT_SQL, BY_CHOICE_SQL, BY_COMPONENT_SQL, BY_DIMENSION_SQL, BY_FIELD_SQL, Blueprint,
    DELETE_SQL, Dependencies, REPLAY, Refresh, STREAM_PREFIXES, Stop, UPSERT_SQL, refresh,
    source_projection_key, subscribed,
};
use bytes::BytesMut;
pub use chase_sets_catalog_admin_component_runner::DEPENDENCIES_SQL;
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
    postgres::run_once(AdminBlueprints, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(AdminBlueprints, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(AdminBlueprints, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(AdminBlueprints, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

const ID_PARAMS: [Type; 1] = [Type::TEXT];
/// The incumbent's upsert binds every value as text: the blueprint's texts,
/// its jsonb maps and named lists as JSON text and its time as a JavaScript
/// `Date`, which this port reads back as text.
const UPSERT_PARAMS: [Type; 12] = [
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::JSONB,
    Type::JSONB,
    Type::JSONB,
    Type::TIMESTAMPTZ,
];
const DEPENDENCY_PARAMS: [Type; 4] = [
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
];
const CONTAINS_PARAMS: [Type; 1] = [Type::JSONB];
const DIMENSION_PARAMS: [Type; 3] = [Type::JSONB, Type::JSONB, Type::TEXT];

/// The placeholder types of a statement this port runs.
fn params(sql: &str) -> Option<&'static [Type]> {
    Some(match sql {
        BLUEPRINT_SQL | DELETE_SQL | BY_CHOICE_SQL => &ID_PARAMS,
        UPSERT_SQL => &UPSERT_PARAMS,
        DEPENDENCIES_SQL => &DEPENDENCY_PARAMS,
        BY_FIELD_SQL | BY_COMPONENT_SQL => &CONTAINS_PARAMS,
        BY_DIMENSION_SQL => &DIMENSION_PARAMS,
        _ => return None,
    })
}

/// One value sent in text format, as node-postgres sends every bind: text,
/// JSON text for jsonb and a time's text for timestamptz.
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
/// incumbent's page read refuses itself, or one this port does not bind or
/// assemble, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) | Stop::Rules => Error::State,
    }
}

struct AdminBlueprints;
impl Projection for AdminBlueprints {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // Catalog declares no group for this projection, so the runtime gives it
    // a local one with no owned tables and no reset of its own: a replay
    // re-applies each fact over the kept rows, as `replay-only` does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !subscribed(row).map_err(stopped)? {
            return Ok(());
        }
        // `afterCatalogSourceProjections`: wait for the projection that writes
        // this kind's table to have applied this fact, on this transaction,
        // before anything else. Until then the incumbent throws a dependency
        // wait, which its group retries as transient.
        let source = source_projection_key(&row.kind).ok_or(Error::State)?;
        if !handler.target_projection_applied(source).await? {
            return Err(Error::Waiting);
        }
        let Some(planned) = refresh(row).map_err(stopped)? else {
            return Ok(());
        };
        let blueprints = match &planned {
            Refresh::Blueprint(id) => return page(handler, id.as_deref()).await,
            Refresh::Component(contains) => {
                dependents(handler, BY_COMPONENT_SQL, &[&TextBind(Some(contains))]).await?
            }
            Refresh::Field(contains) => {
                dependents(handler, BY_FIELD_SQL, &[&TextBind(Some(contains))]).await?
            }
            Refresh::Dimension(contains, ordered, id) => {
                dependents(
                    handler,
                    BY_DIMENSION_SQL,
                    &[
                        &TextBind(Some(contains)),
                        &TextBind(Some(ordered)),
                        &TextBind(id.as_deref()),
                    ],
                )
                .await?
            }
            Refresh::Choice(id) => {
                dependents(handler, BY_CHOICE_SQL, &[&TextBind(id.as_deref())]).await?
            }
        };
        for blueprint in blueprints {
            page(handler, Some(&blueprint)).await?;
        }
        Ok(())
    }
}

/// Prepares a statement, refusing a placeholder of another type.
async fn prepared(
    handler: &Handler<'_>,
    sql: &'static str,
) -> Result<tokio_postgres::Statement, Error> {
    let stmt = handler.prepare(sql).await?;
    if Some(stmt.params()) != params(sql) {
        return Err(Error::State);
    }
    Ok(stmt)
}

/// The blueprints a dependents lookup finds, in the order PostgreSQL returns
/// them. The order does not change the outcome: each refresh reads only its
/// own blueprint and the names it uses.
async fn dependents(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[&(dyn ToSql + Sync)],
) -> Result<Vec<String>, Error> {
    let rows = handler.query(&prepared(handler, sql).await?, binds).await?;
    rows.iter()
        .map(|row| row.try_get::<_, String>(0).map_err(|_| Error::Database))
        .collect()
}

/// `refreshCatalogAdminBlueprintDetailPage`: delete the page row when the
/// blueprint has none, otherwise read the names its lists use and upsert the
/// row from the blueprint's values.
async fn page(handler: &Handler<'_>, blueprint: Option<&str>) -> Result<(), Error> {
    let bind = TextBind(blueprint);
    let found = handler
        .query(&prepared(handler, BLUEPRINT_SQL).await?, &[&bind])
        .await?;
    let Some(row) = found.first() else {
        handler
            .execute(&prepared(handler, DELETE_SQL).await?, &[&bind])
            .await?;
        return Ok(());
    };
    // A time the incumbent's Date would not hold, or an output style it would
    // not parse, stalls the group.
    let flag = |column: &str| row.try_get::<_, bool>(column).map_err(|_| Error::State);
    if !flag("in_date_range")? || !flag("iso_dates")? {
        return Err(Error::State);
    }
    let mut values: [Option<String>; 12] = Default::default();
    for (i, value) in values.iter_mut().enumerate() {
        *value = row.try_get(i).map_err(|_| Error::Database)?;
    }
    let lists = Blueprint::read(
        values[7].as_deref(),
        values[8].as_deref(),
        values[9].as_deref(),
        values[10].as_deref(),
    )
    .map_err(stopped)?;
    let ids = lists.ids().map_err(stopped)?;
    let read = handler
        .query(
            &prepared(handler, DEPENDENCIES_SQL).await?,
            &[&ids.components, &ids.fields, &ids.dimensions, &ids.options],
        )
        .await?;
    let mut names = Dependencies::default();
    for row in &read {
        let text = |i| {
            row.try_get::<_, Option<String>>(i)
                .map_err(|_| Error::Database)
        };
        names.add(
            text(0)?.as_deref(),
            row.try_get(1).map_err(|_| Error::Database)?,
            text(2)?,
            text(3)?,
            row.try_get(4).map_err(|_| Error::Database)?,
            row.try_get(5).map_err(|_| Error::Database)?,
        );
    }
    let [components, fields, dimensions, canonical] = lists.named(&names).map_err(stopped)?;
    let [
        id,
        key,
        name_i18n,
        name,
        description_i18n,
        description,
        status,
        _,
        _,
        _,
        _,
        updated_at,
    ] = &values;
    let binds = [
        TextBind(id.as_deref()),
        TextBind(key.as_deref()),
        TextBind(name_i18n.as_deref()),
        TextBind(name.as_deref()),
        TextBind(description_i18n.as_deref()),
        TextBind(description.as_deref()),
        TextBind(status.as_deref()),
        TextBind(Some(&components)),
        TextBind(Some(&fields)),
        TextBind(Some(&dimensions)),
        TextBind(Some(&canonical)),
        TextBind(updated_at.as_deref()),
    ];
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as _).collect();
    handler
        .execute(&prepared(handler, UPSERT_SQL).await?, &refs)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("bp_a"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"bp_a");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::INT4, Type::TEXT_ARRAY, Type::JSON, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn every_statement_has_its_placeholder_types() {
        for (sql, count) in [
            (BLUEPRINT_SQL, 1),
            (DELETE_SQL, 1),
            (UPSERT_SQL, 12),
            (DEPENDENCIES_SQL, 4),
            (BY_FIELD_SQL, 1),
            (BY_COMPONENT_SQL, 1),
            (BY_DIMENSION_SQL, 3),
            (BY_CHOICE_SQL, 1),
        ] {
            let placeholders = params(sql).map(<[Type]>::len);
            assert_eq!(placeholders, Some(count), "{sql}");
            assert!(sql.contains(&format!("${count}")), "{sql}");
            assert!(!sql.contains(&format!("${}", count + 1)), "{sql}");
        }
        assert_eq!(params("SELECT 1"), None);
    }

    #[test]
    fn only_a_poisoning_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::ArrayBind("blueprintId"),
            Stop::ObjectBind("optionId"),
            Stop::Rules,
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
