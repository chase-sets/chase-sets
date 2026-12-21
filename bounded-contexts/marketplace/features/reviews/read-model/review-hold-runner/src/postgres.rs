use crate::{
    HOLD_SQL, OWNED_TABLES, Plan, REPLAY, REVIEWS_SQL, STREAM_PREFIXES, SUMMARY_SQL, Stop,
    TRUNCATE, plan, subjects,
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

/// Source and target are Marketplace's database, control the group lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Holds, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Holds, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Holds, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Holds, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The parameter types PostgreSQL infers for each statement, in order. A
/// statement is refused unless the server infers exactly these.
pub const HOLD_PARAMS: [Type; 7] = [
    Type::TEXT,
    Type::TEXT_ARRAY,
    Type::TEXT_ARRAY,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
    Type::INT8,
    Type::TIMESTAMPTZ,
];
pub const REVIEWS_PARAMS: [Type; 4] = [Type::TEXT, Type::TEXT_ARRAY, Type::TIMESTAMPTZ, Type::INT8];
/// The summary's `$2` is in the select list of an `INSERT ... SELECT`, whose
/// unknown output PostgreSQL resolves to the target column's type.
pub const SUMMARY_PARAMS: [Type; 2] = [Type::TEXT, Type::TIMESTAMPTZ];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses each array literal, time and position exactly as it
/// parses the incumbent's (a malformed one fails on both sides).
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::TEXT_ARRAY | Type::TIMESTAMPTZ | Type::INT8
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

/// A row the incumbent's page read refuses itself, or a value this port does
/// not render, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Data | Stop::Unrendered(_) => Error::State,
    }
}

struct Holds;
impl Projection for Holds {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned table.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(Plan {
            hold,
            reviews,
            updated_at,
        }) = plan(row).map_err(stopped)?
        else {
            return Ok(());
        };
        if run(handler, HOLD_SQL, &HOLD_PARAMS, &hold)
            .await?
            .is_empty()
        {
            return Ok(());
        }
        let returned = run(handler, REVIEWS_SQL, &REVIEWS_PARAMS, &reviews)
            .await?
            .iter()
            .map(|row| {
                row.try_get::<_, Option<String>>(0)
                    .map_err(|_| Error::State)
            })
            .collect::<Result<Vec<_>, _>>()?;
        for subject in subjects(returned) {
            run(
                handler,
                SUMMARY_SQL,
                &SUMMARY_PARAMS,
                &[subject, updated_at.clone()],
            )
            .await?;
        }
        Ok(())
    }
}

/// Runs a statement with its planned binds, refusing a placeholder of another
/// type, and returns its rows.
async fn run(
    handler: &mut Handler<'_>,
    sql: &'static str,
    params: &[Type],
    values: &[Option<String>],
) -> Result<Vec<tokio_postgres::Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params() != params || values.len() != params.len() {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v.as_deref())).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("{\"buyer-to-seller\"}"));
        assert!(matches!(
            bind.encode_format(&Type::TEXT_ARRAY),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TEXT_ARRAY, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"{\"buyer-to-seller\"}");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in HOLD_PARAMS
            .iter()
            .chain(&REVIEWS_PARAMS)
            .chain(&SUMMARY_PARAMS)
        {
            assert!(TextBind::accepts(ty), "{ty}");
        }
        for ty in [Type::JSONB, Type::NUMERIC, Type::BOOL, Type::INT4] {
            assert!(!TextBind::accepts(&ty), "{ty}");
        }
    }

    #[test]
    fn only_a_refused_row_or_an_unrendered_value_stalls() {
        for stall in [Stop::Data, Stop::Unrendered("heldDirections")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
