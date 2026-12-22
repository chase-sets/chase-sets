use crate::{
    ACCOUNT_SQL, ACCOUNTS_CHECKPOINT, Decision, OVERLAP_SQL, REPLAY, Stop, command, created,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Whether a group's checkpoint has reached a source position.
const REACHED: &str = "SELECT 1 FROM event_subscription_checkpoints WHERE checkpoint_key = $1 AND last_global_position >= $2::int8";

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(FoundersWindow, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(FoundersWindow, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(FoundersWindow, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(FoundersWindow, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // evaluate the second.
        Stop::Data | Stop::Unported => Error::State,
        Stop::Poison => Error::Handler,
    }
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One value sent in text format, as node-postgres sends every bind, so
/// PostgreSQL parses it for the placeholder's inferred type and refuses the
/// times it refuses of the incumbent.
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

/// Whether an incumbent statement finds a row.
async fn finds(
    handler: &mut Handler<'_>,
    sql: &'static str,
    values: &[Option<&str>],
) -> Result<bool, Error> {
    let statement = handler.prepare(sql).await?;
    if statement.params().len() != values.len()
        || !statement.params().iter().all(TextBind::accepts)
    {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|value| TextBind(*value)).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    Ok(!handler.query(&statement, &refs).await?.is_empty())
}

/// Public so the host's registry reads that this group is a reaction.
pub struct FoundersWindow;
impl Projection for FoundersWindow {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and an
    // agreement that already exists appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(command) = command(row).map_err(stopped)? else {
            return Ok(());
        };
        // Read before the account's page, so a page committed in between is
        // seen rather than taken for one that will never come.
        let reached = handler.prepare(REACHED).await?;
        let reached = !handler
            .query(&reached, &[&ACCOUNTS_CHECKPOINT, &row.position])
            .await?
            .is_empty();
        if !finds(handler, ACCOUNT_SQL, &[Some(&command.account)]).await? {
            return Err(if reached {
                Error::Handler
            } else {
                // The group retries until the account's own facts are applied.
                Error::Source
            });
        }
        let agreement = command.agreement_stream();
        let document = handler.target_stream(&agreement).await?;
        if created(&document).map_err(stopped)? {
            return Ok(());
        }
        let window = command.window_stream();
        let windows = handler.target_stream(&window).await?;
        let [from, until] = command.binds().map_err(stopped)?;
        let covering = [Some(command.policy_key.as_str()), from, until, None];
        if finds(handler, OVERLAP_SQL, &covering).await? {
            return Err(Error::Handler);
        }
        let context = handler.source_context().await?;
        let [recorded, opened] = command
            .decide(&windows, &context.audit.performed_by_user_id)
            .map_err(stopped)?;
        for (stream, history, event) in [
            (&window, &windows, recorded),
            (&agreement, &document, opened),
        ] {
            let Decision { kind, payload } = event;
            let loaded = i64::try_from(history.len()).map_err(|_| Error::State)?;
            handler
                .append(&context, stream, loaded, &[Decided { kind, payload }])
                .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("2026-12-01"));
        assert!(matches!(
            bind.encode_format(&Type::TIMESTAMPTZ),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TIMESTAMPTZ, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"2026-12-01");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::JSONB, Type::INT8, Type::UUID, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}