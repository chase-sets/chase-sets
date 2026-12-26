//! The two Channels writers a claim and a settlement call that belong to other
//! runners: the connection's health (`readChannelHealthHold`) and the listing's
//! link (`createChannelListingPublicationOutcomeRecorder`).
use super::settles::Outcomes;
use super::{Bind, HealthHold, Operation, rows, text};
use crate::settle::Link;
use chase_sets_channels_connection_health_runner::postgres::Health;
use chase_sets_channels_desired_state_runner::link::Report;
use chase_sets_channels_desired_state_runner::postgres::record_outcome;
use chase_sets_projection_runner::postgres::append::Context;
use chase_sets_projection_runner::postgres::{Audit, Error, Handler};
use serde_json::{Map, Value};

/// `readSourceEventContext`.
pub(crate) const SOURCE_CONTEXT: &str = r#"SELECT source.tenant_id, source.performed_by_user_id, source.for_account_id,
            source.trace_id, source.span_id, source.parent_span_id, source.trace_state
     FROM event_store_events AS source
     JOIN channel_connections AS connection
       ON connection.connection_id = $2
      AND connection.account_id = source.for_account_id
     WHERE source.event_id = $1
       AND source.stream_id = $3
       AND source.stream_version = $4
       AND source.global_position = $5"#;

/// `readConnectionHealth(...).systemPaused` in the claim's transaction.
pub struct ConnectionHealth;

impl HealthHold for ConnectionHealth {
    async fn paused(
        &mut self,
        handler: &mut Handler<'_>,
        account: &str,
        connection: &str,
        now: &str,
    ) -> Result<bool, Error> {
        Health::system_paused(handler, account, connection, now).await
    }
}

/// `recordChannelListingPublicationOutcomeInTransaction` with the tenant, audit
/// and trace of the fact the operation came from.
pub struct LinkOutcomes;

impl Outcomes for LinkOutcomes {
    async fn record(
        &mut self,
        handler: &mut Handler<'_>,
        operation: &Operation,
        outcome: &Value,
    ) -> Result<Link, Error> {
        let Some(context) = source_context(handler, operation).await? else {
            return Ok(Link::Refused);
        };
        let report = Report {
            operation: operation.operation_id.clone(),
            channel_listing: operation.channel_listing_id.clone(),
            sequence: operation.source_desired_state_sequence,
            revision: operation.listing_revision,
            hash: operation.source_desired_state_hash.clone(),
            outcome: outcome.clone(),
        };
        let applied = record_outcome(handler, context, &operation.connection_id, &report).await?;
        Ok(if applied {
            Link::Applied
        } else {
            Link::Refused
        })
    }
}

/// The tenant, audit and trace of the operation's source fact, None unless it
/// is still the connection's account's.
async fn source_context(
    handler: &Handler<'_>,
    operation: &Operation,
) -> Result<Option<Context>, Error> {
    let binds = [
        Bind::text(&operation.source_event_id),
        Bind::text(&operation.connection_id),
        Bind::text(&operation.source_stream_id),
        Bind::int(operation.source_stream_version),
        Bind::text(&operation.source_global_position),
    ];
    let found = rows(handler, SOURCE_CONTEXT, &binds).await?;
    let [row] = found.as_slice() else {
        return Ok(None);
    };
    context_of(row).map(Some)
}

/// The tenant, audit and trace a stored fact was given. The incumbent leaves out
/// an empty trace member.
pub(super) fn context_of(row: &Map<String, Value>) -> Result<Context, Error> {
    let trace = |name: &str| Ok::<_, Error>(text(row, name)?.filter(|value| !value.is_empty()));
    Ok(Context {
        audit: Audit {
            performed_by_user_id: super::required(row, "performed_by_user_id")?,
            for_account_id: super::required(row, "for_account_id")?,
            tenant_id: super::required(row, "tenant_id")?,
        },
        trace_id: trace("trace_id")?,
        span_id: trace("span_id")?,
        parent_span_id: trace("parent_span_id")?,
        trace_state: trace("trace_state")?,
    })
}
