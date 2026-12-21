use crate::{
    ATTENTION_SOURCE, ATTENTION_TOPIC, PROJECTION, REPLAY, STATEMENTS, STREAM_PREFIXES, Statement,
    Stop, attention_topic, invalidation, plan,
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
    postgres::run_once(Feedback, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Feedback, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Feedback, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Feedback, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The placeholder types PostgreSQL infers from the two tables: text ids,
/// topics, workflows and paths, the integer rating, the boolean follow-up
/// consent, timestamptz times and the jsonb related entities and notes.
const ACCEPTED: [Type; 5] = [
    Type::TEXT,
    Type::INT4,
    Type::BOOL,
    Type::TIMESTAMPTZ,
    Type::JSONB,
];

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

/// A row the incumbent's page read refuses itself, or a bind this port does
/// not build, stalls the group. PostgreSQL's own rejections quarantine the
/// stream through the shared runner, as they do the incumbent's.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) => Error::State,
    }
}

struct Feedback;
impl Projection for Feedback {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(statement) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        run(handler, &statement).await?;
        // The wrapper records its patch after the handler, in the same
        // transaction, whether or not the statement matched a row.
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
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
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
    handler.query(&stmt, &refs).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("pfb_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"pfb_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in ACCEPTED {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [
            Type::INT2,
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
    fn every_stop_stalls() {
        for stall in [
            Stop::Data,
            Stop::ArrayBind("feedbackId"),
            Stop::ObjectBind("feedbackId"),
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
