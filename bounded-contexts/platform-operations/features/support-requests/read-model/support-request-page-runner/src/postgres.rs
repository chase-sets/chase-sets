use crate::{
    ATTENTION_SOURCE, ATTENTION_TOPIC, PROJECTION, Planned, REPLAY, STREAM_PREFIXES, Statement,
    Stop, attention_topic, invalidation, over, plan,
    sql::{LOAD_SQL, STATEMENTS},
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
        row::node_row,
    },
    recovery::Reset,
};
use tokio_postgres::{
    Row,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

pub mod deadlines;
pub mod place;

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Cases, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Cases, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Cases, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Cases, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The placeholder types PostgreSQL infers from the page: text ids and
/// statuses, booleans, timestamptz times and jsonb parts.
const ACCEPTED: [Type; 4] = [Type::TEXT, Type::BOOL, Type::TIMESTAMPTZ, Type::JSONB];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        ACCEPTED.contains(ty)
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

/// A throw in the incumbent quarantines the stream on both sides. A fact it
/// applies and this port does not stalls the group instead.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Coercion | Stop::Order | Stop::Collation | Stop::Time => Error::State,
    }
}

struct Cases;
impl Projection for Cases {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match plan(row).map_err(stopped)? {
            None => return Ok(()),
            Some(Planned::Nothing) => {}
            Some(Planned::Write(statement)) => {
                run(handler, &statement).await?;
            }
            Some(Planned::Page(id)) => {
                let load = Statement {
                    sql: LOAD_SQL,
                    values: vec![id],
                };
                if let Some(page) = run(handler, &load).await?.first() {
                    let page = node_row(page)?;
                    if let Some(statement) = over(row, &page).map_err(stopped)? {
                        run(handler, &statement).await?;
                    }
                }
            }
        }
        // The wrapper records its patch after the handler, in the same
        // transaction, whether or not the fact changed a page.
        let topics = [ATTENTION_TOPIC.to_owned()];
        realtime::record_with(
            handler,
            &Patch {
                source_global_position: row.position,
                projection_name: PROJECTION,
                patch_key: ATTENTION_SOURCE,
                topics: &topics,
                recorded_at: &row.recorded_at,
                patch: &invalidation(),
            },
            attention_topic,
        )
        .await
    }
}

/// Runs a planned statement in the pass's transaction.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let count = STATEMENTS
        .iter()
        .find(|(sql, _)| *sql == planned.sql)
        .map(|(_, count)| *count)
        .ok_or(Error::State)?;
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != count
        || planned.values.len() != count
        || !stmt.params().iter().all(TextBind::accepts)
    {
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
        let bind = TextBind(Some("sup_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"sup_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in ACCEPTED {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [
            Type::INT4,
            Type::INT8,
            Type::JSON,
            Type::TEXT_ARRAY,
            Type::NUMERIC,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::Coercion,
            Stop::Order,
            Stop::Collation,
            Stop::Time,
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
