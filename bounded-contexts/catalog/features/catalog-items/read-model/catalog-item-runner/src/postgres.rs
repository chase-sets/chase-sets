use crate::{
    ARCHIVED_SQL, BLUEPRINT_ASSIGNED_SQL, CATEGORY_ASSIGNED_SQL, CATEGORY_REMOVED_SQL, CREATED_SQL,
    DRAFT_REMOVED_SQL, FIELD_VALUE_CLEARED_SQL, FIELD_VALUE_SET_SQL, GTIN_LINKED_SQL,
    GTIN_UNLINKED_SQL, IMAGE_FALLBACK_CLEARED_SQL, IMAGE_FALLBACK_SET_SQL, IMAGE_URLS_SET_SQL,
    ITEM_REFERENCE_LINKED_SQL, ITEM_REFERENCE_UNLINKED_SQL, METADATA_REVISED_SQL,
    PRODUCT_ASSET_SETS_SET_SQL, PRODUCT_REFERENCE_LINKED_SQL, PRODUCT_REFERENCE_UNLINKED_SQL,
    PUBLISHED_SQL, REPLAY, STREAM_PREFIXES, Statement, Stop, TAGS_SET_SQL, TOUCH_SQL, plan,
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

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Items, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Items, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Items, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Items, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// Created's upsert and the revision's update, as PostgreSQL infers their
/// placeholders from the table.
const TEXTS_PARAMS: [Type; 10] = [
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::TIMESTAMPTZ,
    Type::INT8,
];
/// An update of one text column (blueprint, cleared field, removed category).
const TEXT_PARAMS: [Type; 4] = [Type::TEXT, Type::TEXT, Type::TIMESTAMPTZ, Type::INT8];
/// An update of one jsonb column.
const JSONB_PARAMS: [Type; 4] = [Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ, Type::INT8];
/// A field value set: the replaced field's id, then its entry.
const FIELD_PARAMS: [Type; 5] = [
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TIMESTAMPTZ,
    Type::INT8,
];
/// A status change, a cleared fallback and the reference handlers' touch.
const STATUS_PARAMS: [Type; 3] = [Type::TEXT, Type::TIMESTAMPTZ, Type::INT8];
const PRODUCT_LINK_PARAMS: [Type; 5] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TIMESTAMPTZ,
];
/// An item reference link and a GTIN link.
const LINK_PARAMS: [Type; 4] = [Type::TEXT, Type::TEXT, Type::TEXT, Type::TIMESTAMPTZ];
const UNLINK_PARAMS: [Type; 2] = [Type::TEXT, Type::TEXT];
/// A GTIN unlink and a removed draft.
const KEY_PARAMS: [Type; 1] = [Type::TEXT];

/// The placeholder types of a planned statement.
fn params(sql: &str) -> Option<&'static [Type]> {
    Some(match sql {
        CREATED_SQL | METADATA_REVISED_SQL => &TEXTS_PARAMS,
        BLUEPRINT_ASSIGNED_SQL | FIELD_VALUE_CLEARED_SQL | CATEGORY_REMOVED_SQL => &TEXT_PARAMS,
        CATEGORY_ASSIGNED_SQL
        | TAGS_SET_SQL
        | IMAGE_URLS_SET_SQL
        | PRODUCT_ASSET_SETS_SET_SQL
        | IMAGE_FALLBACK_SET_SQL => &JSONB_PARAMS,
        FIELD_VALUE_SET_SQL => &FIELD_PARAMS,
        PUBLISHED_SQL | ARCHIVED_SQL | IMAGE_FALLBACK_CLEARED_SQL | TOUCH_SQL => &STATUS_PARAMS,
        PRODUCT_REFERENCE_LINKED_SQL => &PRODUCT_LINK_PARAMS,
        ITEM_REFERENCE_LINKED_SQL | GTIN_LINKED_SQL => &LINK_PARAMS,
        PRODUCT_REFERENCE_UNLINKED_SQL | ITEM_REFERENCE_UNLINKED_SQL => &UNLINK_PARAMS,
        GTIN_UNLINKED_SQL | DRAFT_REMOVED_SQL => &KEY_PARAMS,
        _ => return None,
    })
}

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's (a time it cannot parse fails on both sides).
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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or one this port does not build,
/// stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data
        | Stop::ArrayBind(_)
        | Stop::ObjectBind(_)
        | Stop::ForeignLocale
        | Stop::Unresolved(_) => Error::State,
    }
}

struct Items;
impl Projection for Items {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(planned) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        // In the incumbent's order, in the fact's transaction: a rejected
        // statement leaves the next unrun.
        for statement in &planned {
            run(handler, statement).await?;
        }
        Ok(())
    }
}

/// Runs a planned statement, refusing a placeholder of another type.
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
    use crate::{EVENT_TYPES, plan_data};
    use serde_json::{Map, json};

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
        for ty in [Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ, Type::INT8] {
            assert!(TextBind::accepts(&ty));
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

    /// Every statement a handler plans has its placeholder list, and that
    /// list has one type per placeholder.
    #[test]
    fn every_statement_has_its_placeholder_types() {
        let mut data = Map::new();
        for key in ["itemId", "gtin", "providerKey", "externalKey"] {
            data.insert(key.into(), json!("x"));
        }
        for kind in EVENT_TYPES {
            let planned = plan_data(kind, "catalog.item-i_1", 3, &data, "t").unwrap();
            for statement in planned {
                let count = (1..=12)
                    .filter(|n| statement.sql.contains(&format!("${n}")))
                    .count();
                assert_eq!(
                    params(statement.sql).map(<[Type]>::len),
                    Some(count),
                    "{kind}"
                );
                assert_eq!(statement.values.len(), count, "{kind}");
            }
        }
        assert_eq!(params("SELECT 1"), None);
    }

    #[test]
    fn only_a_poisoning_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::ArrayBind("gtin"),
            Stop::ObjectBind("gtin"),
            Stop::ForeignLocale,
            Stop::Unresolved("title"),
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
