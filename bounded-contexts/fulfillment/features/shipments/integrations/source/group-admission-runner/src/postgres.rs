use crate::{Decoded, EVENT_TYPES, REPLAY, anchor, decide, plan};
use chase_sets_fulfillment_order_source_runner::{
    Stop,
    postgres::{one_tenant, stopped},
    shipment,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        append::{Decided, now},
    },
    recovery::Reset,
};
use serde_json::json;

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(GroupAdmissions, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(GroupAdmissions, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(GroupAdmissions, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(GroupAdmissions, endpoints, owner, stream).await
}

/// Public so the host's registry reads that this group signals.
pub struct GroupAdmissions;
impl Projection for GroupAdmissions {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay meets the receipts the shipment
    // already holds and appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handlers also append, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !EVENT_TYPES.contains(&row.kind.as_str()) {
            return Ok(());
        }
        let fact = Decoded::of(row).map_err(stopped)?;
        let stream = shipment::stream(fact.text("anchorShipmentId"));
        let history = handler.target_stream(&stream).await?;
        let context = handler.source_context().await?;
        one_tenant(handler, &context, &stream, &history).await?;
        let mut shipment = anchor(&fact, &history).map_err(stopped)?;
        let prefix = if fact.needs_history() {
            handler.source_prefix().await?
        } else {
            Vec::new()
        };
        let plan = plan(&fact, &prefix).map_err(stopped)?;
        let mut version = history.last().map_or(0, |event| event.version);
        let clock = || now().map_err(|_| Stop::Time);
        let events = decide::decide(&plan, &mut shipment, version, clock).map_err(stopped)?;
        if !plan.writes {
            return Ok(());
        }
        let caused = json!({ "causationId": row.id });
        for event in events {
            let event = Decided {
                kind: event.kind,
                payload: event.payload,
            };
            // The incumbent issues a command for each, so each wakes the relay.
            handler
                .append_with(&context, &stream, version, &caused, &[event])
                .await?;
            version += 1;
        }
        if !plan.cancels || !decide::released(&shipment, &plan.identity) {
            return Ok(());
        }
        let cancelled = shipment.cancel_unsignalled(&now()?).map_err(stopped)?;
        let Some(cancelled) = cancelled else {
            return Ok(());
        };
        let event = Decided {
            kind: cancelled.kind,
            payload: cancelled.payload,
        };
        handler.append(&context, &stream, version, &[event]).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(GroupAdmissions::SIGNALS && !GroupAdmissions::REACTION) }
        assert!(GroupAdmissions::STREAM_PREFIXES.is_empty());
    }
}
