use crate::{
    Bind, OWNED_TABLES, Plan, REPLAY, STREAM_PREFIXES, SUMMARY_SQL, Statement, Stop, TRUNCATE,
    Then, plan, sql, subjects,
};
use bytes::BytesMut;
use chase_sets_marketplace_review_hold_runner::postgres::SUMMARY_PARAMS;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Source and target are Marketplace's database, control the group lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Reviews, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Reviews, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Reviews, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Reviews, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

const T: Type = Type::TEXT;
const AT: Type = Type::TIMESTAMPTZ;
const N: Type = Type::INT4;
const POS: Type = Type::INT8;
const J: Type = Type::JSONB;

/// The parameter types PostgreSQL infers for a planned statement, in order. A
/// statement is refused unless the server infers exactly these, so a column
/// type change stalls the group instead of parsing a value differently.
pub fn params(statement: &str) -> Option<&'static [Type]> {
    Some(match statement {
        sql::SUBMITTED_SQL => &[T, T, T, T, T, N, T, AT, AT, T, T, T, J, T, POS],
        sql::UPDATED_SQL => &[T, N, T, AT, POS],
        sql::WITHDRAWN_SQL => &[T, AT, T, T, T, POS],
        sql::REDACTED_SQL => &[T, AT, T, T],
        sql::REPLIED_SQL => &[T, T, T, AT],
        sql::REPLY_WITHDRAWN_SQL => &[T, AT],
        sql::REVEALED_SQL => &[T, AT, T, POS],
        sql::SCORING_SQL | sql::SCORED_REVIEWS_SQL => &[T, T, T, T, T, T, J, T, POS, AT],
        SUMMARY_SQL => &SUMMARY_PARAMS,
        _ => return None,
    })
}

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's type exactly as it parses
/// the incumbent's (a malformed one fails on both sides).
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        [T, AT, N, POS, J].contains(ty)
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

/// A scoring fact the normalizer throws on quarantines its stream on both
/// sides. A row the incumbent's page read refuses itself, or a value this port
/// does not render, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Unrendered(_) => Error::State,
    }
}

struct Reviews;
impl Projection for Reviews {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(Plan { first, then }) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        let rows = run(handler, &first).await?;
        match then {
            Then::Nothing => Ok(()),
            Then::Refresh { subject, at } => refresh(handler, subject, at).await,
            Then::RefreshReturned { at } => match returned(&rows)?.into_iter().next().flatten() {
                // `!subjectAccountId` also ends on an empty subject.
                Some(subject) if !subject.is_empty() => refresh(handler, Some(subject), at).await,
                _ => Ok(()),
            },
            Then::Score { reviews, at } => {
                if rows.is_empty() {
                    return Ok(());
                }
                let scored = returned(&run(handler, &reviews).await?)?;
                for subject in subjects(scored) {
                    refresh(handler, subject, at.clone()).await?;
                }
                Ok(())
            }
        }
    }
}

/// The subjects a statement returned.
fn returned(rows: &[Row]) -> Result<Vec<Bind>, Error> {
    rows.iter()
        .map(|row| row.try_get(0).map_err(|_| Error::State))
        .collect()
}

/// `refreshReviewSummary`.
async fn refresh(handler: &mut Handler<'_>, subject: Bind, at: Bind) -> Result<(), Error> {
    let statement = Statement {
        sql: SUMMARY_SQL,
        values: vec![subject, at],
    };
    run(handler, &statement).await.map(drop)
}

/// Runs a statement with its planned binds, refusing a placeholder of another
/// type, and returns its rows.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if params(planned.sql) != Some(stmt.params()) || planned.values.len() != stmt.params().len() {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("4.5"));
        assert!(matches!(bind.encode_format(&N), Format::Text));
        assert!(matches!(bind.to_sql(&N, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"4.5");
        assert!(matches!(
            TextBind(None).to_sql(&T, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::NUMERIC, Type::BOOL, Type::JSON, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty), "{ty}");
        }
    }

    /// Every statement names each placeholder it uses once, in order, with a
    /// type a planned value can be sent as.
    #[test]
    fn every_statement_declares_its_placeholders() {
        for sql in [
            sql::SUBMITTED_SQL,
            sql::UPDATED_SQL,
            sql::WITHDRAWN_SQL,
            sql::REDACTED_SQL,
            sql::REPLIED_SQL,
            sql::REPLY_WITHDRAWN_SQL,
            sql::REVEALED_SQL,
            sql::SCORING_SQL,
            sql::SCORED_REVIEWS_SQL,
            SUMMARY_SQL,
        ] {
            let types = params(sql).unwrap();
            assert!(types.iter().all(TextBind::accepts), "{sql}");
            let highest = sql
                .split('$')
                .skip(1)
                .map(|rest| {
                    let digits = rest.len() - rest.trim_start_matches(char::is_numeric).len();
                    rest[..digits].parse::<usize>().unwrap()
                })
                .max();
            assert_eq!(highest, Some(types.len()), "{sql}");
        }
        assert_eq!(params("SELECT 1"), None);
    }

    #[test]
    fn only_a_refused_scoring_fact_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Unrendered("rating")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
