use crate::{
    CREATED_SQL, ESTIMATED_SQL, ESTIMATES, ESTIMATES_ORDER, LIFECYCLE_SQL, LINE_ADDED_SQL,
    LINE_CHANGED_SQL, LINE_REMOVED_SQL, LISTS, LISTS_ORDER, OWNED_TABLES, Statement, Stop,
    TRUNCATE, VISIBILITY_SQL, plan,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Collections, then Pricing under the group lease, each from its own source
/// endpoint. None means contention. The result is returned only once the
/// drain and the lease release are confirmed.
pub async fn run_group_fenced(
    lists: Endpoint<'_>,
    estimates: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Lists, Estimates),
        &[lists, estimates],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's truncating reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    lists: Endpoint<'_>,
    estimates: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Lists, Estimates),
        &[lists, estimates],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
#[allow(clippy::too_many_arguments)]
pub async fn retry_group_fenced(
    lists: Endpoint<'_>,
    estimates: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Lists, Estimates),
        &[lists, estimates],
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's (a time or count it cannot parse fails on both
/// sides).
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::INT4 | Type::TIMESTAMPTZ | Type::NUMERIC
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

/// A list's creation.
const CREATED_PARAMS: [Type; 5] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::INT4,
    Type::TIMESTAMPTZ,
];
/// `updateList`'s lifecycle or visibility.
const LIST_PARAMS: [Type; 4] = [Type::TEXT, Type::TEXT, Type::INT4, Type::TIMESTAMPTZ];
const LINE_ADDED_PARAMS: [Type; 7] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::INT4,
    Type::INT4,
    Type::TIMESTAMPTZ,
];
const LINE_CHANGED_PARAMS: [Type; 5] = [
    Type::TEXT,
    Type::TEXT,
    Type::INT4,
    Type::INT4,
    Type::TIMESTAMPTZ,
];
const LINE_REMOVED_PARAMS: [Type; 4] = [Type::TEXT, Type::TEXT, Type::INT4, Type::TIMESTAMPTZ];
const ESTIMATED_PARAMS: [Type; 15] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
    Type::NUMERIC,
    Type::TEXT,
    Type::NUMERIC,
    Type::NUMERIC,
    Type::TEXT,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
    Type::TEXT,
    Type::NUMERIC,
    Type::TIMESTAMPTZ,
];

/// The placeholder types PostgreSQL infers for a planned statement.
fn params(sql: &str) -> Option<&'static [Type]> {
    Some(match sql {
        CREATED_SQL => &CREATED_PARAMS,
        LIFECYCLE_SQL | VISIBILITY_SQL => &LIST_PARAMS,
        LINE_ADDED_SQL => &LINE_ADDED_PARAMS,
        LINE_CHANGED_SQL => &LINE_CHANGED_PARAMS,
        LINE_REMOVED_SQL => &LINE_REMOVED_PARAMS,
        ESTIMATED_SQL => &ESTIMATED_PARAMS,
        _ => return None,
    })
}

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or one this port does not build,
/// stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) | Stop::Unparsed(_) => Error::State,
    }
}

/// Runs a fact's planned statements in the incumbent's order, in the fact's
/// transaction.
async fn apply(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    let Some(planned) = plan(row).map_err(stopped)? else {
        return Ok(());
    };
    for statement in &planned {
        run(handler, statement).await?;
    }
    Ok(())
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

struct Lists;
impl Projection for Lists {
    const REPLAY: Replay = LISTS;
    const ORDER: u32 = LISTS_ORDER;
    // context.json: the group resets by truncating its three owned tables,
    // once for both subscriptions, from its first member.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Estimates;
impl Projection for Estimates {
    const REPLAY: Replay = ESTIMATES;
    const ORDER: u32 = ESTIMATES_ORDER;
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ESTIMATED, LISTS_EVENT_TYPES, plan_data};
    use serde_json::{Map, json};

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("12.50"));
        assert!(matches!(bind.encode_format(&Type::NUMERIC), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::NUMERIC, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"12.50");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::TEXT, Type::INT4, Type::TIMESTAMPTZ, Type::NUMERIC] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [
            Type::BOOL,
            Type::INT8,
            Type::JSONB,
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
        for key in ["listId", "lineId"] {
            data.insert(key.into(), json!("x"));
        }
        data.insert("product".into(), json!({}));
        let estimate = crate::tests::estimate_data();
        let planned = LISTS_EVENT_TYPES
            .iter()
            .flat_map(|kind| plan_data(kind, 3, 9, &data, "t").unwrap())
            .chain(plan_data(ESTIMATED, 3, 9, &estimate, "t").unwrap());
        for statement in planned {
            let count = (1..=20)
                .filter(|n| statement.sql.contains(&format!("${n}")))
                .count();
            assert_eq!(
                params(statement.sql).map(<[Type]>::len),
                Some(count),
                "{}",
                statement.sql
            );
            assert_eq!(statement.values.len(), count);
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::ArrayBind("x"),
            Stop::ObjectBind("x"),
            Stop::Unparsed("x"),
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
