use crate::{
    CATEGORY_SQL, CHILDREN_SQL, DELETE_DETAIL_SQL, DELETE_LIST_SQL, PROJECTION, REFRESH_DETAIL_SQL,
    REFRESH_LIST_SQL, REPLAY, SOURCE_PROJECTION_KEY, STREAM_PREFIXES, Stop, admin_topic,
    catalog_topic, invalidation, refresh, subscribed,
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
    postgres::run_once(AdminCategories, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(AdminCategories, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(AdminCategories, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(AdminCategories, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// Every statement here takes one category id, compared as text.
const ID_PARAMS: [Type; 1] = [Type::TEXT];

/// The placeholder types of a statement this port runs.
fn params(sql: &str) -> Option<&'static [Type]> {
    Some(match sql {
        CATEGORY_SQL | DELETE_LIST_SQL | DELETE_DETAIL_SQL | CHILDREN_SQL | REFRESH_LIST_SQL
        | REFRESH_DETAIL_SQL => &ID_PARAMS,
        _ => return None,
    })
}

/// One value sent in text format, as node-postgres sends every bind.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        *ty == Type::TEXT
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
/// incumbent's page read refuses itself, or one this port does not bind,
/// stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) => Error::State,
    }
}

struct AdminCategories;
impl Projection for AdminCategories {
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
        // `afterCatalogSourceProjections`: wait for the category projection
        // to have applied this fact, on this transaction, before anything
        // else. Until then the incumbent throws a dependency wait, which its
        // group retries as transient.
        if !handler
            .target_projection_applied(SOURCE_PROJECTION_KEY)
            .await?
        {
            return Err(Error::Source);
        }
        let Some(planned) = refresh(row).map_err(stopped)? else {
            return Ok(());
        };
        let category = planned.category.as_deref();
        pages(handler, category).await?;
        if planned.children {
            for child in children(handler, category).await? {
                pages(handler, Some(&child)).await?;
            }
        }
        // The wrapper records its patch after the handler, in the same
        // transaction, whatever the refresh found.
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

/// `refreshCatalogAdminCategoryPages`: delete both page rows when the
/// category has none, otherwise refresh the list page row, then the detail.
async fn pages(handler: &Handler<'_>, category: Option<&str>) -> Result<(), Error> {
    let bind = TextBind(category);
    let found = handler
        .query(&prepared(handler, CATEGORY_SQL).await?, &[&bind])
        .await?;
    let statements = if found.is_empty() {
        [DELETE_LIST_SQL, DELETE_DETAIL_SQL]
    } else {
        [REFRESH_LIST_SQL, REFRESH_DETAIL_SQL]
    };
    for sql in statements {
        handler
            .execute(&prepared(handler, sql).await?, &[&bind])
            .await?;
    }
    Ok(())
}

/// `findCategoryChildren`, in the order PostgreSQL returns them. The order
/// does not change the outcome: each child's refresh reads only its own row
/// and its parent's name.
async fn children(handler: &Handler<'_>, category: Option<&str>) -> Result<Vec<String>, Error> {
    let rows = handler
        .query(
            &prepared(handler, CHILDREN_SQL).await?,
            &[&TextBind(category)],
        )
        .await?;
    rows.iter()
        .map(|row| row.try_get::<_, String>(0).map_err(|_| Error::Database))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("c_a"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"c_a");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TEXT));
        for ty in [Type::JSONB, Type::INT4, Type::TEXT_ARRAY, Type::TIMESTAMPTZ] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn every_statement_has_its_placeholder_types() {
        for sql in [
            CATEGORY_SQL,
            DELETE_LIST_SQL,
            DELETE_DETAIL_SQL,
            CHILDREN_SQL,
            REFRESH_LIST_SQL,
            REFRESH_DETAIL_SQL,
        ] {
            assert!(sql.contains("$1") && !sql.contains("$2"), "{sql}");
            assert_eq!(params(sql).map(<[Type]>::len), Some(1), "{sql}");
        }
        assert_eq!(params("SELECT 1"), None);
    }

    #[test]
    fn only_a_poisoning_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::ArrayBind("categoryId"),
            Stop::ObjectBind("categoryId"),
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
