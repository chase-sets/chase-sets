use crate::{
    Locator, OWNED_TABLES, REPLAY, STREAM_PREFIXES, TRUNCATE, UPSERT_SQL, locate, stream_ids,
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
    postgres::run_once(CleanupLocator, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(CleanupLocator, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(CleanupLocator, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(CleanupLocator, endpoints, owner, stream).await
}

/// The types PostgreSQL infers from the table for the statement's placeholders.
const PLACEHOLDERS: [Type; 7] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::INT4,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
];

/// A value sent in text format, as node-postgres sends every bind, so
/// PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        PLACEHOLDERS.contains(ty)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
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

struct CleanupLocator;
impl Projection for CleanupLocator {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned table.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some((request, operation)) = stream_ids(&row.stream) else {
            return Ok(());
        };
        let history = handler.source_stream().await?;
        let Some(locator) = locate(&history).map_err(|_| Error::State)? else {
            return Ok(());
        };
        let Locator {
            state,
            version,
            last_activity_at,
            eligible_at,
        } = &locator;
        let version = version.to_string();
        let binds = [
            Some(row.stream.as_str()),
            Some(request),
            Some(operation),
            Some(*state),
            Some(version.as_str()),
            Some(last_activity_at.as_str()),
            eligible_at.as_deref(),
        ]
        .map(TextBind);
        let statement = handler.prepare(UPSERT_SQL).await?;
        if statement.params() != PLACEHOLDERS {
            return Err(Error::State);
        }
        let params = binds.each_ref().map(|bind| bind as &(dyn ToSql + Sync));
        handler.execute(&statement, &params).await.map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("7"));
        assert!(matches!(bind.encode_format(&Type::INT4), Format::Text));
        assert!(matches!(bind.to_sql(&Type::INT4, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"7");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TIMESTAMPTZ, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in PLACEHOLDERS {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::INT8, Type::JSONB, Type::BOOL, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
