use crate::{
    OWNED_TABLES, Plan, REPLAY, STREAM_PREFIXES, Statement, Stop, TRUNCATE, Then, lookup, plan,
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
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(ApiKeys, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ApiKeys, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ApiKeys, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ApiKeys, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::TIMESTAMPTZ)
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

struct ApiKeys;
impl Projection for ApiKeys {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Plan { read, writes, then } = match plan(row) {
            Ok(Some(plan)) => plan,
            Ok(None) => return Ok(()),
            // A throw in the incumbent quarantines the stream on both sides.
            Err(Stop::Poison(_)) => return Err(Error::Handler),
            // A row the incumbent stalls on itself (a non-object payload) or
            // applies in a form this port does not build (an array or object
            // bind): stall the group rather than quarantine its stream.
            Err(Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_)) => {
                return Err(Error::State);
            }
        };
        let found = match &read {
            Some(statement) => run(handler, statement).await?,
            None => Vec::new(),
        };
        for statement in &writes {
            run(handler, statement).await?;
        }
        // The incumbent reads `existing.rows[0]`.
        let first = found.first();
        match then {
            Then::Nothing => {}
            Then::LookupForUser {
                key_prefix,
                api_key_id,
                recorded_at,
            } => {
                // `if (userId)`: a missing row or an empty user writes nothing.
                let user = match first {
                    Some(row) => text(row, "user_id")?,
                    None => None,
                };
                if let Some(user) = user.filter(|u| !u.is_empty()) {
                    let statement =
                        lookup(key_prefix, &api_key_id, Some(user), "active", &recorded_at);
                    run(handler, &statement).await?;
                }
            }
            Then::LookupForRow {
                api_key_id,
                recorded_at,
            } => {
                if let Some(row) = first {
                    let statement = lookup(
                        text(row, "key_prefix")?,
                        &api_key_id,
                        text(row, "user_id")?,
                        "revoked",
                        &recorded_at,
                    );
                    run(handler, &statement).await?;
                }
            }
        }
        Ok(())
    }
}

/// A text column of a read row, which the incumbent passes back as a bind.
fn text(row: &Row, column: &str) -> Result<Option<String>, Error> {
    row.try_get::<_, Option<String>>(column)
        .map_err(|_| Error::State)
}

/// Runs one planned statement and returns its rows (none for a write).
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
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
        let bind = TextBind(Some("ck_live"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"ck_live");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
        for ty in [
            Type::BOOL,
            Type::INT4,
            Type::INT8,
            Type::JSONB,
            Type::TEXT_ARRAY,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
